#!/usr/bin/env node
/**
 * Real Redis / Upstash Staging Integration Verification Harness
 *
 * Strictly executes against an ACTUAL Upstash REST / Redis staging instance.
 * NEVER falls back to mocks or Lua simulation, and NEVER uses production credentials.
 *
 * Covers the complete Staging Release Gate in one run:
 *   1. AUD-10 Economy: All 11 Lua scripts, balance, MSET transfer, v1/v2->v3 migration,
 *      reverse rollback, idempotency, crash recovery, GC & observability.
 *   2. AUD-12 Reminder: Real 2-process worker lease race, stale fencing token rejection,
 *      Delivery Oracle ambiguous timeout reconciliation, and restart recovery.
 *   3. AUD-14 ConfigStore & API: Config OCC (428/409), per-reminder CRUD, DELETE OCC
 *      (428/409/404), partial-save recovery (executeConfigSavePlan), and Split-Mode index sync.
 *   4. Split Mode: Two independent OS processes (Bot & Dashboard) sharing real staging Redis.
 *   5. Authorization & Security: Auth, CSRF, guild RBAC, cross-guild isolation, rate limiting,
 *      and CONFIG_ENCRYPTION_KEY cross-process secret encryption.
 *   6. Audit Logging: Actor/guild/action/fields, recursive redaction, zero false logs on failed
 *      writes, and explicit best-effort failure metrics.
 *
 * Required environment variables:
 *   STAGING_UPSTASH_REDIS_REST_URL   — Dedicated staging Upstash REST URL
 *   STAGING_UPSTASH_REDIS_REST_TOKEN — Dedicated staging Upstash REST token
 *   STAGING_INTEGRATION_ALLOW_WRITE  — Must be literally "true"
 *
 * Optional:
 *   STAGING_CONFIG_ENCRYPTION_KEY    — Dedicated staging encryption key for Split-Mode config test
 *   STAGING_REPORT_PATH              — Optional file path to save structured JSON report
 */

import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';

import { UpstashClient } from '../src/upstash.js';
import { StateStore } from '../src/stateStore.js';
import { ConfigStore, REGISTER_CONFIG_INDEX_LUA } from '../src/configStore.js';
import { collectRedisBackupSnapshot } from './backup-redis.mjs';
import { restoreRedisBackupSnapshot } from './restore-redis.mjs';
import { withRedisLock } from '../src/distributedLock.js';
import { createServer, sanitizeAuditValue } from '../src/server.js';
import {
  processOneReminder,
  _resetWorkerStateForTest,
  LEASE_TTL_SEC
} from '../src/bot/reminderWorker.js';
import { executeConfigSavePlan } from '../dashboard/src/app/providers/configDiff.js';

const execFileAsync = promisify(execFile);

function normalizeEndpoint(raw) {
  return String(raw ?? '').trim().replace(/\/+$/, '').toLowerCase();
}

function generateSyntheticSnowflake(suffixNum) {
  // 19-digit Discord-compatible synthetic snowflake in 990... range (never collides with real guilds)
  const tsPart = String(Date.now()).slice(-10);
  const randPart = String(crypto.randomInt(1000, 9999));
  const suffix = String(suffixNum).padStart(2, '0').slice(-2);
  return `990${tsPart}${randPart}${suffix}`;
}

function requireStagingEnv() {
  const url = process.env.STAGING_UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.STAGING_UPSTASH_REDIS_REST_TOKEN?.trim();
  const allowWrite = process.env.STAGING_INTEGRATION_ALLOW_WRITE?.trim();

  const missing = [];
  if (!url) missing.push('STAGING_UPSTASH_REDIS_REST_URL');
  if (!token) missing.push('STAGING_UPSTASH_REDIS_REST_TOKEN');
  if (allowWrite !== 'true') missing.push('STAGING_INTEGRATION_ALLOW_WRITE=true');

  if (missing.length > 0) {
    console.error('[staging-integration] ABORTED — Staging Redis credentials not configured.');
    console.error(`[staging-integration] Missing required env vars: ${missing.join(', ')}`);
    console.error('[staging-integration] This harness NEVER falls back to mocks or production credentials.');
    console.error('[staging-integration] See docs/staging-redis-integration.md for setup instructions.');
    process.exit(2);
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      throw new Error('URL must use http or https');
    }
  } catch (err) {
    console.error(`[staging-integration] SAFETY ABORT — Invalid STAGING_UPSTASH_REDIS_REST_URL: ${err.message}`);
    process.exit(3);
  }

  // Hard guards against accidental production credential reuse
  if (process.env.UPSTASH_REDIS_REST_URL && normalizeEndpoint(url) === normalizeEndpoint(process.env.UPSTASH_REDIS_REST_URL)) {
    console.error('[staging-integration] SAFETY ABORT — STAGING_UPSTASH_REDIS_REST_URL matches UPSTASH_REDIS_REST_URL.');
    console.error('[staging-integration] Refusing to run against a potential production database.');
    process.exit(3);
  }
  if (process.env.UPSTASH_REDIS_REST_TOKEN && token === process.env.UPSTASH_REDIS_REST_TOKEN.trim()) {
    console.error('[staging-integration] SAFETY ABORT — STAGING_UPSTASH_REDIS_REST_TOKEN matches UPSTASH_REDIS_REST_TOKEN.');
    console.error('[staging-integration] Refusing to run with a potential production token.');
    process.exit(3);
  }
  if (process.env.NODE_ENV === 'production') {
    console.error('[staging-integration] SAFETY ABORT — Refusing to run staging integration harness with NODE_ENV=production.');
    process.exit(3);
  }

  return {
    url,
    token,
    encryptionKey: process.env.STAGING_CONFIG_ENCRYPTION_KEY?.trim() || `stg-key-${crypto.randomBytes(16).toString('hex')}`
  };
}

function summarizeLatencies(samples) {
  if (!samples.length) return { count: 0, minMs: 0, avgMs: 0, p95Ms: 0, maxMs: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  return {
    count: sorted.length,
    minMs: Number(sorted[0].toFixed(2)),
    avgMs: Number((sum / sorted.length).toFixed(2)),
    p95Ms: Number(sorted[p95Idx].toFixed(2)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2))
  };
}

async function timeCall(bucket, fn) {
  const t0 = performance.now();
  try {
    return await fn();
  } finally {
    bucket.push(performance.now() - t0);
  }
}

function makeSignedSessionCookie(sessId, sessionSecret) {
  const hash = crypto.createHmac('sha256', sessionSecret).update(sessId).digest('base64').replace(/=+$/, '');
  return `dsession=s%3A${sessId}.${hash}`;
}

async function seedAuthSession(redis, { sessId, userId, username, guilds }) {
  await redis.set(`sess:${sessId}`, JSON.stringify({
    cookie: {
      originalMaxAge: 3600000,
      expires: new Date(Date.now() + 3600000).toISOString(),
      httpOnly: true,
    },
    user: {
      id: userId,
      username,
      accessToken: `stg_tok_${userId}`,
      expiresAt: Date.now() + 3600000,
    },
  }), 'EX', 600);

  await redis._request([
    'HSET',
    `auth:guilds:${userId}`,
    'data', JSON.stringify(guilds),
    'version', '1',
    'fetchedAt', String(Date.now())
  ]);
  await redis.expire(`auth:guilds:${userId}`, 600);
}

async function main() {
  const cfg = requireStagingEnv();

  // Set staging-only runtime env vars for in-process ConfigStore / Express server verification.
  // Production UPSTASH_REDIS_REST_URL/TOKEN are never read by this harness.
  const prevConfigEncKey = process.env.CONFIG_ENCRYPTION_KEY;
  const prevSessionSecret = process.env.SESSION_SECRET;
  const prevClientId = process.env.DISCORD_CLIENT_ID;
  const prevClientSecret = process.env.DISCORD_CLIENT_SECRET;
  const prevRedirectUri = process.env.DISCORD_REDIRECT_URI;

  const stagingSessionSecret = `stg_sess_secret_${crypto.randomBytes(24).toString('hex')}`;
  process.env.CONFIG_ENCRYPTION_KEY = cfg.encryptionKey;
  process.env.SESSION_SECRET = stagingSessionSecret;
  process.env.DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID || '990000000000000001';
  process.env.DISCORD_CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET || 'stg_oauth_secret_placeholder';
  process.env.DISCORD_REDIRECT_URI = process.env.DISCORD_REDIRECT_URI || 'http://127.0.0.1/auth/callback';

  const runId = `stg_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const gLua = `${runId}_lua`;
  const gMig = `${runId}_mig`;
  const gTr = `${runId}_tr`;
  const gSplit = `${runId}_split`;
  const gPerf = `${runId}_perf`;

  // Synthetic 19-digit Discord snowflakes for Reminder, ConfigStore, API, Auth & Split-Mode checks
  const gRem = generateSyntheticSnowflake(11);
  const gCfg = generateSyntheticSnowflake(22);
  const gCfgOther = generateSyntheticSnowflake(33);
  const gSplitNew = generateSyntheticSnowflake(44);
  const gHardening = generateSyntheticSnowflake(46);
  const chSynthetic = generateSyntheticSnowflake(55);

  const allEconomyGuilds = [gLua, gMig, gTr, gSplit, gPerf];
  const allConfigGuilds = [gSplit, gRem, gCfg, gCfgOther, gSplitNew, gHardening];
  const allTestGuilds = Array.from(new Set([...allEconomyGuilds, ...allConfigGuilds]));

  const trackedReminderIds = new Set();
  const trackedExactKeys = new Set();
  let allSyntheticUsers = [];
  let serverInstance = null;

  const redis = new UpstashClient(cfg.url, cfg.token);
  const report = {
    runId,
    startedAt: new Date().toISOString(),
    environment: {
      stagingEndpointHost: new URL(cfg.url).host,
      mockFallbackUsed: false,
      productionGuardsPassed: true
    },
    sections: {
      connectivity: [],
      economy: [],
      reminder: [],
      configStoreAndApi: [],
      splitMode: [],
      authorizationAndSecurity: [],
      auditLogging: [],
      phase1To5Hardening: [],
      cleanup: []
    },
    knownLimitations: [
      'Discord REST API has no idempotency key or 2PC with Redis: Delivery Oracle scans the last 100-200 channel messages for hidden footprint \\u200B[rid:<id>:<ms>]\\u200B; if >200 messages arrive during an ambiguous timeout window before reconciliation, strictly exactly-once delivery cannot be guaranteed externally.',
      'Audit logging uses explicit best-effort (non-transactional) delivery semantics: config mutations succeed independently of Redis LPUSH audit log failures, with failures surfaced via auditLogMetrics and structured WRITE_FAILED logs.'
    ],
    releaseGate: {},
    failures: [],
    performance: {}
  };

  const latencies = {
    rawRedisCmd: [],
    luaEval: [],
    economyRead: [],
    economyWrite: [],
    transfer: [],
    gcPass: [],
    migration: [],
    recovery: [],
    reminderLeaseAndCommit: [],
    configOccApi: []
  };

  // Snapshot global keys we temporarily touch so cleanup restores them verbatim
  const prevSchemaStateRaw = await redis.get('economy:schema_state').catch(() => null);
  const prevGcCursorRaw = await redis.get('economy:gc_cursor').catch(() => null);
  const prevConfigIndexRaw = await redis.get('config:_index').catch(() => null);
  const preExistingIndexGuilds = new Set(
    (() => {
      try {
        const parsed = prevConfigIndexRaw ? JSON.parse(prevConfigIndexRaw) : [];
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    })()
  );

  async function runStep(section, name, fn) {
    report.sections[section] ??= [];
    const t0 = performance.now();
    try {
      const details = await fn();
      report.sections[section].push({
        name,
        status: 'PASS',
        durationMs: Number((performance.now() - t0).toFixed(2)),
        details: details ?? null
      });
      console.log(`  [PASS] ${section} :: ${name}`);
      return true;
    } catch (err) {
      const failure = {
        section,
        name,
        status: 'FAIL',
        durationMs: Number((performance.now() - t0).toFixed(2)),
        error: err?.message ?? String(err)
      };
      report.sections[section].push(failure);
      report.failures.push(failure);
      console.error(`  [FAIL] ${section} :: ${name} -> ${failure.error}`);
      return false;
    }
  }

  try {
    console.log(`[staging-integration] Starting FULL real Redis/Upstash staging suite runId=${runId}`);

    // ═════════════════════════════════════════════════════════════════════════
    // SECTION 1: CONNECTIVITY
    // ═════════════════════════════════════════════════════════════════════════
    await runStep('connectivity', 'PING / raw GET-SET roundtrip on real staging Redis', async () => {
      const pingKey = `{guild:${gLua}}:ping`;
      trackedExactKeys.add(pingKey);
      await timeCall(latencies.rawRedisCmd, () => redis.set(pingKey, 'pong', 'EX', 60));
      const val = await timeCall(latencies.rawRedisCmd, () => redis.get(pingKey));
      assert.equal(val, 'pong');
      await redis.del(pingKey);
      return { verified: true };
    });

    const store = new StateStore(null, { redis });
    await store.ready;

    // ═════════════════════════════════════════════════════════════════════════
    // SECTION 2: AUD-10 ECONOMY — ALL 11 LUA SCRIPTS, MIGRATION, ROLLBACK, TRANSFER & GC
    // ═════════════════════════════════════════════════════════════════════════
    await runStep('economy', 'Lua scripts (1-4): DEBIT_LUA, ADJUST_LUA, SET_LUA, CLAIM_DAILY_LUA', async () => {
      const u = 'u_basic';
      const setRes = await timeCall(latencies.economyWrite, () => store.setBalance(gLua, u, 'silver', 500));
      assert.equal(setRes.silver, 500);
      assert.equal(setRes._ops, undefined);

      const adjRes = await timeCall(latencies.economyWrite, () => store.adjustBalance(gLua, u, 'silver', 250));
      assert.equal(adjRes.silver, 750);

      const debOk = await timeCall(latencies.economyWrite, () => store.tryDebitBalance(gLua, u, 'silver', 200));
      assert.equal(debOk.ok, true);
      assert.equal(debOk.balance.silver, 550);

      const debFail = await store.tryDebitBalance(gLua, u, 'silver', 9999);
      assert.equal(debFail.ok, false);
      assert.equal(debFail.balance.silver, 550);

      const daily1 = await timeCall(latencies.economyWrite, () => store.claimDaily(gLua, u, { silver: 100, gold: 2, diamond: 1 }));
      assert.equal(daily1.claimed, true);
      assert.equal(daily1.balance.silver, 650);
      assert.equal(daily1.balance.gold, 2);

      const daily2 = await store.claimDaily(gLua, u, { silver: 100, gold: 2, diamond: 1 });
      assert.equal(daily2.claimed, false);
      assert.equal(daily2.balance.silver, 650);

      const bal = await timeCall(latencies.economyRead, () => store.getBalance(gLua, u));
      assert.equal(bal.silver, 650);
      assert.equal(bal.gold, 2);
      assert.equal(bal.diamond, 1);
      return { finalBalance: bal };
    });

    await runStep('economy', 'Lua scripts (5-9): GAME_DEBIT_TX, ACTIVATE_SESSION, IN_GAME_WAGER, GAME_REFUND, REFUND_TX', async () => {
      const u = 'u_game';
      await store.setBalance(gLua, u, 'silver', 1000);

      const op1 = `${runId}_init_1`;
      await store.createPendingGameTransaction({ guildId: gLua, opId: op1, type: 'blackjack', userId: u, currency: 'silver', amount: 200 });
      const d1 = await timeCall(latencies.luaEval, () => store.debitGameTransactionAtomic(gLua, op1));
      assert.equal(d1.ok, true);
      assert.equal(d1.alreadyDebited, false);
      assert.equal(d1.user.silver, 800);

      const d1Dup = await store.debitGameTransactionAtomic(gLua, op1);
      assert.equal(d1Dup.ok, true);
      assert.equal(d1Dup.alreadyDebited, true);
      assert.equal((await store.getBalance(gLua, u)).silver, 800);

      const msgId = `${runId}_msg_1`;
      await timeCall(latencies.luaEval, () => store.activateGameSessionFromTransaction(gLua, op1, 'blackjack', msgId, {
        guildId: gLua,
        messageId: msgId,
        currency: 'silver',
        bet: 200,
        version: 0,
        appliedWagerOps: [],
        players: [{ userId: u, hands: [{ bet: 200 }] }],
        status: 'active',
        createdAt: Date.now()
      }));

      const opDbl = `bj:double:${runId}_i1`;
      await store.createPendingGameTransaction({ guildId: gLua, opId: opDbl, type: 'blackjack', subAction: 'double', messageId: msgId, userId: u, currency: 'silver', amount: 200 });
      const d2 = await store.debitGameTransactionAtomic(gLua, opDbl);
      assert.equal(d2.ok, true);
      assert.equal((await store.getBalance(gLua, u)).silver, 600);

      await assert.rejects(
        () => store.commitInGameWagerToSession(gLua, opDbl, 'blackjack', msgId, 99, { status: 'active' }),
        /VERSION_CONFLICT/
      );

      const committed = await timeCall(latencies.luaEval, () => store.commitInGameWagerToSession(gLua, opDbl, 'blackjack', msgId, 0, {
        guildId: gLua,
        messageId: msgId,
        currency: 'silver',
        bet: 200,
        players: [{ userId: u, hands: [{ bet: 400, didDouble: true }] }],
        status: 'active',
        createdAt: Date.now()
      }));
      assert.equal(committed.alreadyApplied, false);
      assert.equal(committed.session.version, 1);
      assert.ok(committed.session.appliedWagerOps.includes(opDbl));

      const committedReplay = await store.commitInGameWagerToSession(gLua, opDbl, 'blackjack', msgId, 0, {
        guildId: gLua,
        status: 'active'
      });
      assert.equal(committedReplay.alreadyApplied, true);

      const settle1 = await timeCall(latencies.luaEval, () => store.applyGameSettlementAtomic(gLua, 'blackjack', msgId, u, 'silver', 400));
      assert.equal(settle1.applied, true);
      assert.equal((await store.getBalance(gLua, u)).silver, 1000);

      const settleDup = await store.applyGameSettlementAtomic(gLua, 'blackjack', msgId, u, 'silver', 400);
      assert.equal(settleDup.alreadyRefunded, true);
      assert.equal((await store.getBalance(gLua, u)).silver, 1000);
      await store.deleteGameSession(gLua, 'blackjack', msgId);

      const opCrash = `${runId}_crash_tx`;
      await store.createPendingGameTransaction({ guildId: gLua, opId: opCrash, type: 'poker', userId: u, currency: 'silver', amount: 150 });
      await store.debitGameTransactionAtomic(gLua, opCrash);
      assert.equal((await store.getBalance(gLua, u)).silver, 850);

      const rf1 = await timeCall(latencies.luaEval, () => store.refundGameTransactionAtomic(gLua, opCrash));
      assert.equal(rf1.refunded, true);
      assert.equal((await store.getBalance(gLua, u)).silver, 1000);

      const rf2 = await store.refundGameTransactionAtomic(gLua, opCrash);
      assert.equal(rf2.alreadyRefunded, true);
      assert.equal((await store.getBalance(gLua, u)).silver, 1000);

      return { finalSilver: 1000 };
    });

    await runStep('economy', 'Lua script (10): PRUNE_COMPLETED_ECON_OPS_LUA & WRONGTYPE guard + post-EVAL timeout idempotency', async () => {
      const u = 'u_prune';
      const oldTs = Date.now() - 10 * 24 * 60 * 60 * 1000;
      const econKey = `{guild:${gLua}}:economy:${u}`;
      await redis.set(econKey, JSON.stringify({
        silver: 300,
        gold: 0,
        diamond: 0,
        _ops: { 'settle:poker:old1:u_prune': { d: 50, c: 'silver', t: oldTs } }
      }));

      const pRes = await timeCall(latencies.luaEval, () => store.pruneCompletedEconomyOps(gLua, u));
      assert.equal(pRes.ok, true);
      assert.equal(pRes.pruned, 1);
      assert.equal(pRes.retained, 0);

      const rawAfter = JSON.parse(await redis.get(econKey));
      assert.equal(rawAfter._ops, undefined);
      assert.equal(rawAfter.silver, 300);

      const wtUser = 'u_wrongtype';
      const wtKey = `{guild:${gLua}}:economy:${wtUser}`;
      await redis.sadd(wtKey, 'not_a_string');
      await assert.rejects(
        () => store.applyGameSettlementAtomic(gLua, 'poker', `${runId}_wt`, wtUser, 'silver', 50),
        /WRONGTYPE_ECON_KEY/
      );
      await redis.del(wtKey);

      // Ambiguous client timeout after real Redis EVAL commit
      const uTimeout = 'u_timeout';
      await store.setBalance(gLua, uTimeout, 'silver', 500);
      const opId = `${runId}_timeout_op`;
      await store.createPendingGameTransaction({ guildId: gLua, opId, type: 'poker', userId: uTimeout, currency: 'silver', amount: 120 });

      let throwOnce = true;
      const flakyRedis = Object.create(redis);
      flakyRedis.eval = async (...args) => {
        const res = await redis.eval(...args);
        if (throwOnce) {
          throwOnce = false;
          throw new Error('ETIMEDOUT: Simulated client read timeout after real Redis commit');
        }
        return res;
      };
      const flakyStore = new StateStore(null, { redis: flakyRedis });
      await flakyStore.ready;
      await assert.rejects(() => flakyStore.debitGameTransactionAtomic(gLua, opId), /ETIMEDOUT/);

      assert.equal((await store.getBalance(gLua, uTimeout)).silver, 380);
      const retry = await store.debitGameTransactionAtomic(gLua, opId);
      assert.equal(retry.alreadyDebited, true);
      assert.equal((await store.getBalance(gLua, uTimeout)).silver, 380);

      return { prunedEmptyOpsCleanly: true, wrongTypeBlocked: true, balanceAfterTimeoutRetry: 380 };
    });

    await runStep('economy', 'Lua script (11): TRANSFER_LUA MSET atomicity, concurrent A<->B, duplicate opId, post-MSET timeout & index rebuild', async () => {
      await store.setBalance(gTr, 'alice', 'silver', 1000);
      await store.setBalance(gTr, 'bob', 'silver', 1000);

      const results = await timeCall(latencies.transfer, () => Promise.all([
        store.transferBalance(gTr, 'alice', 'bob', 'silver', 100, { opId: `${runId}_c1` }),
        store.transferBalance(gTr, 'bob', 'alice', 'silver', 60, { opId: `${runId}_c2` }),
        store.transferBalance(gTr, 'alice', 'bob', 'silver', 50, { opId: `${runId}_c3` }),
        store.transferBalance(gTr, 'bob', 'alice', 'silver', 25, { opId: `${runId}_c4` })
      ]));
      assert.ok(results.every((r) => r.ok));
      assert.equal((await store.getBalance(gTr, 'alice')).silver, 935);
      assert.equal((await store.getBalance(gTr, 'bob')).silver, 1065);

      const dup = await store.transferBalance(gTr, 'alice', 'bob', 'silver', 100, { opId: `${runId}_c1` });
      assert.equal(dup.ok, true);
      assert.equal(dup.alreadyApplied, true);
      assert.equal((await store.getBalance(gTr, 'alice')).silver, 935);
      assert.equal((await store.getBalance(gTr, 'bob')).silver, 1065);

      let timeoutOnce = true;
      const timeoutRedis = Object.create(redis);
      timeoutRedis.eval = async (...args) => {
        const res = await redis.eval(...args);
        if (timeoutOnce) {
          timeoutOnce = false;
          throw new Error('ETIMEDOUT: Simulated post-MSET timeout');
        }
        return res;
      };
      const storeFlaky = new StateStore(null, { redis: timeoutRedis });
      await storeFlaky.ready;
      const tOp = `${runId}_mset_timeout`;
      await assert.rejects(() => storeFlaky.transferBalance(gTr, 'alice', 'bob', 'silver', 35, { opId: tOp }), /ETIMEDOUT/);
      assert.equal((await store.getBalance(gTr, 'alice')).silver, 900);
      assert.equal((await store.getBalance(gTr, 'bob')).silver, 1100);

      const restartedStore = new StateStore(null, { redis });
      await restartedStore.ready;
      const retry = await restartedStore.transferBalance(gTr, 'alice', 'bob', 'silver', 35, { opId: tOp });
      assert.equal(retry.ok, true);
      assert.equal(retry.alreadyApplied, true);
      assert.equal((await restartedStore.getBalance(gTr, 'alice')).silver, 900);
      assert.equal((await restartedStore.getBalance(gTr, 'bob')).silver, 1100);

      await redis.sadd(`{guild:${gTr}}:economy:bad_dest`, 'set_member');
      const wtRes = await store.transferBalance(gTr, 'alice', 'bad_dest', 'silver', 100, { opId: `${runId}_wt_tr` });
      assert.equal(wtRes.ok, false);
      assert.equal(wtRes.error, 'WRONGTYPE_ECON_KEY');
      assert.equal((await store.getBalance(gTr, 'alice')).silver, 900);
      await redis.del(`{guild:${gTr}}:economy:bad_dest`);

      await redis.del(`{guild:${gTr}}:economy:_members`);
      assert.deepEqual(await store.getEconomyLeaderboard(gTr, 'silver', 10), []);
      const rebuilt = await store.rebuildEconomyMemberIndex(gTr);
      assert.equal(rebuilt, 2);
      const lbAfter = await store.getEconomyLeaderboard(gTr, 'silver', 10);
      assert.equal(lbAfter[0].userId, 'bob');
      assert.equal(lbAfter[0].amount, 1100);
      assert.equal(lbAfter[1].userId, 'alice');
      assert.equal(lbAfter[1].amount, 900);

      return { alice: 900, bob: 1100, totalConserved: 2000, rebuiltMembers: rebuilt };
    });

    await runStep('economy', 'Schema v1/v2 -> v3 migration, concurrent/inactive users & reverse migration rollback', async () => {
      await redis.set(`guild:${gMig}`, JSON.stringify({
        economy: {
          users: {
            u_v1_active: { silver: 500, gold: 4, diamond: 1, lastDailyAt: 1700000000000, lastDailyDay: 19675 },
            u_v1_inactive: { silver: 1800, gold: 9, diamond: 0, lastDailyAt: 0, lastDailyDay: null },
            u_already_v3: { silver: 100, gold: 0, diamond: 0 }
          }
        },
        warnings: { u_v1_active: [{ id: 'w1', reason: 'legacy_warn' }] },
        levels: { u_v1_active: { xp: 450, level: 2, lastMessageAt: 0 } }
      }));
      await redis.set(`guild:${gMig}:economy:u_v2_only`, JSON.stringify({ silver: 750, gold: 2, diamond: 0 }));
      await redis.set(`{guild:${gMig}}:economy:u_already_v3`, JSON.stringify({ silver: 999, gold: 5, diamond: 2 }));

      const workerA = new StateStore(null, { redis });
      const workerB = new StateStore(null, { redis });
      await Promise.all([workerA.ready, workerB.ready]);

      const [bA, bB, bV2] = await timeCall(latencies.migration, () => Promise.all([
        workerA.getBalance(gMig, 'u_v1_active'),
        workerB.getBalance(gMig, 'u_v1_active'),
        workerA.getBalance(gMig, 'u_v2_only')
      ]));
      assert.equal(bA.silver, 500);
      assert.equal(bB.silver, 500);
      assert.equal(bV2.silver, 750);

      const bExisting = await workerA.getBalance(gMig, 'u_already_v3');
      assert.equal(bExisting.silver, 999);
      assert.equal(bExisting.gold, 5);

      const lb = await workerA.getEconomyLeaderboard(gMig, 'silver', 10);
      assert.equal(lb[0].userId, 'u_v1_inactive');
      assert.equal(lb[0].amount, 1800);

      await workerA._migrateGuildBlob(gMig);
      assert.equal((await workerA.getBalance(gMig, 'u_v1_active')).silver, 500);

      const tr = await workerA.transferBalance(gMig, 'u_v1_active', 'u_v2_only', 'silver', 150, { opId: `${runId}_mig_tr` });
      assert.equal(tr.ok, true);
      assert.equal((await workerA.getBalance(gMig, 'u_v1_active')).silver, 350);
      assert.equal((await workerA.getBalance(gMig, 'u_v2_only')).silver, 900);

      await redis.del(`guild:${gMig}:migrated_backup`);
      assert.equal(await redis.get(`guild:${gMig}`), null);

      const rb = await workerA.rollbackEconomyMigrationToLegacy(gMig, { targetSchema: 'both' });
      assert.equal(rb.ok, true);
      assert.equal(rb.restoredUsers, 4);

      const v1Restored = JSON.parse(await redis.get(`guild:${gMig}`));
      assert.equal(v1Restored.economy.users.u_v1_active.silver, 350);
      assert.equal(v1Restored.economy.users.u_v1_active.gold, 4);
      assert.equal(v1Restored.economy.users.u_v1_active.lastDailyDay, 19675);
      assert.equal(v1Restored.economy.users.u_v1_active._ops, undefined);
      assert.equal(v1Restored.economy.users.u_v1_inactive.silver, 1800);
      assert.equal(v1Restored.economy.users.u_v2_only.silver, 900);
      assert.equal(v1Restored.economy.users.u_already_v3.silver, 999);

      const v2Active = JSON.parse(await redis.get(`guild:${gMig}:economy:u_v1_active`));
      assert.equal(v2Active.silver, 350);
      assert.equal(v2Active._ops, undefined);
      const v2Members = await redis.smembers(`guild:${gMig}:economy:_members`);
      assert.ok(v2Members.includes('u_v1_inactive'));
      return { restoredUsers: rb.restoredUsers };
    });

    await runStep('economy', 'GC duration, _ops memory reclamation & Economy observability metrics', async () => {
      const u = 'u_perf';
      const oldTs = Date.now() - 10 * 24 * 60 * 60 * 1000;
      const ops = {};
      for (let i = 0; i < 25; i++) {
        ops[`settle:poker:p_${i}:${u}`] = { d: 10, c: 'silver', t: oldTs - i };
      }
      await redis.set(`{guild:${gPerf}}:economy:${u}`, JSON.stringify({ silver: 500, gold: 0, diamond: 0, _ops: ops }));
      const bytesBeforeGc = Buffer.byteLength(await redis.get(`{guild:${gPerf}}:economy:${u}`), 'utf8');

      const gcSummary = await timeCall(latencies.gcPass, () => store.runEconomyOpsGarbageCollection({ maxUsersPerPass: 100 }));
      const bytesAfterGc = Buffer.byteLength(await redis.get(`{guild:${gPerf}}:economy:${u}`), 'utf8');
      const metrics = await store.getEconomyStorageMetrics(gPerf);

      report.performance.opsMemoryBytes = { with25OldOps: bytesBeforeGc, afterGcPrune: bytesAfterGc };
      report.performance.gcSummary = gcSummary;
      report.performance.metricsSnapshot = metrics;
      return { bytesBeforeGc, bytesAfterGc, gcDurationMs: gcSummary.durationMs };
    });

    // ═════════════════════════════════════════════════════════════════════════
    // SECTION 3: AUD-12 REMINDER — TWO INDEPENDENT OS WORKERS, FENCING, ORACLE & RECOVERY
    // ═════════════════════════════════════════════════════════════════════════
    const configStore = new ConfigStore(null, redis);
    await configStore.ready;

    await runStep('reminder', 'Two independent OS worker processes race on the same due reminder -> exactly 1 wins lease & delivers', async () => {
      const remId = `rem_${runId}_race`;
      trackedReminderIds.add(remId);
      const dueTime = new Date(Date.now() - 15_000).toISOString();

      await configStore.updateGuildConfig(gRem, {
        enabled: true,
        remindersEnabled: true,
        reminders: [
          { id: remId, channelId: chSynthetic, message: 'Two-process race check', time: dueTime, repeat: 'daily', enabled: true }
        ]
      });

      const workerScript = `
        import { UpstashClient } from './src/upstash.js';
        import { ConfigStore } from './src/configStore.js';
        import { processOneReminder } from './src/bot/reminderWorker.js';
        const r = new UpstashClient(process.env.STAGING_UPSTASH_REDIS_REST_URL, process.env.STAGING_UPSTASH_REDIS_REST_TOKEN);
        const cs = new ConfigStore(null, r);
        await cs.ready;
        const cfg = await cs.getGuildConfig(process.env.STG_GUILD_ID, { fresh: true });
        const rem = cfg.reminders.find((x) => x.id === process.env.STG_REM_ID);
        let sendCount = 0;
        const ch = {
          id: process.env.STG_CH_ID,
          name: 'staging-reminders',
          isTextBased: () => true,
          send: async () => {
            sendCount += 1;
            await new Promise((res) => setTimeout(res, 150));
            return { id: 'msg_' + process.pid };
          },
          messages: { fetch: async () => new Map() },
          permissionsFor: () => ({ has: () => true })
        };
        const guild = {
          id: process.env.STG_GUILD_ID,
          name: 'Staging Guild',
          members: { me: { id: 'bot_stg' } },
          channels: { cache: new Map([[ch.id, ch]]), fetch: async () => ch }
        };
        const ctx = {};
        const nowMs = Date.now();
        const updated = await processOneReminder(rem, guild, nowMs, r, cs, ctx);
        let mutated = null;
        if (!ctx.abortedReason && updated !== rem) {
          mutated = await cs.mutateReminder(process.env.STG_GUILD_ID, rem.id, {
            mode: 'worker_schedule',
            expectedScheduledTime: rem.time,
            expectedFencingToken: ctx.leaseToken ?? null,
            claimKey: ctx.claimKey ?? null,
            nextTime: updated ? updated.time : null
          });
        }
        console.log(JSON.stringify({ pid: process.pid, sendCount, claimKey: ctx.claimKey ?? null, mutatedOk: Boolean(mutated?.ok), reason: mutated?.reason ?? ctx.abortedReason ?? null }));
      `;

      const childEnv = {
        ...process.env,
        CONFIG_ENCRYPTION_KEY: cfg.encryptionKey,
        STG_GUILD_ID: gRem,
        STG_REM_ID: remId,
        STG_CH_ID: chSynthetic
      };

      const [resA, resB] = await timeCall(latencies.reminderLeaseAndCommit, () => Promise.all([
        execFileAsync(process.execPath, ['--input-type=module', '-e', workerScript], { env: childEnv }),
        execFileAsync(process.execPath, ['--input-type=module', '-e', workerScript], { env: childEnv })
      ]));

      const outA = JSON.parse(resA.stdout.trim().split('\n').pop());
      const outB = JSON.parse(resB.stdout.trim().split('\n').pop());
      assert.notEqual(outA.pid, outB.pid, 'Must execute in two distinct OS processes');
      assert.equal(outA.sendCount + outB.sendCount, 1, `Expected total sends === 1 across 2 processes, got A=${outA.sendCount}, B=${outB.sendCount}`);

      const afterCfg = await configStore.getGuildConfig(gRem, { fresh: true });
      const advanced = afterCfg.reminders.find((x) => x.id === remId);
      assert.ok(advanced, 'Recurring reminder must still exist');
      assert.ok(new Date(advanced.time).getTime() > Date.now(), 'Schedule must advance to future');
      return { workerPids: [outA.pid, outB.pid], totalSends: outA.sendCount + outB.sendCount };
    });

    await runStep('reminder', 'Stale worker fencing token rejected by ConfigStore.mutateReminder on real Redis', async () => {
      const remId = `rem_${runId}_fence`;
      trackedReminderIds.add(remId);
      const dueTime = new Date(Date.now() - 20_000).toISOString();
      const scheduledMs = new Date(dueTime).getTime();
      const claimKey = `reminder:claim:${remId}:${scheduledMs}`;
      trackedExactKeys.add(claimKey);

      await configStore.createReminder(gRem, {
        id: remId,
        channelId: chSynthetic,
        message: 'Fencing check',
        time: dueTime,
        repeat: 'daily',
        enabled: true
      });

      // Simulate Worker 2 already holding newer lease token in real Redis
      await redis.set(claimKey, JSON.stringify({
        status: 'dispatching',
        token: 'fresh_worker2_token',
        acquiredAt: Date.now(),
        leaseExpiresAt: Date.now() + 60_000,
        retries: 0
      }), 'EX', 300);

      // Stale Worker 1 attempts to commit schedule with expired token_1 -> MUST FAIL with FENCING_TOKEN_MISMATCH
      const staleCommit = await configStore.mutateReminder(gRem, remId, {
        mode: 'worker_schedule',
        expectedScheduledTime: dueTime,
        expectedFencingToken: 'expired_worker1_token',
        claimKey,
        nextTime: new Date(Date.now() + 86_400_000).toISOString()
      });
      assert.equal(staleCommit.ok, false);
      assert.equal(staleCommit.reason, 'FENCING_TOKEN_MISMATCH');

      // Reminder time untouched
      const after = await configStore.getGuildConfig(gRem, { fresh: true });
      assert.equal(after.reminders.find((x) => x.id === remId).time, dueTime);
      return { rejectedReason: staleCommit.reason };
    });

    await runStep('reminder', 'Delivery Oracle ambiguous timeout reconciliation & restart recovery on real Redis (zero duplicate sends)', async () => {
      _resetWorkerStateForTest();
      const remOracleId = `rem_${runId}_oracle`;
      const remRestartId = `rem_${runId}_restart`;
      trackedReminderIds.add(remOracleId);
      trackedReminderIds.add(remRestartId);

      const dueTime1 = new Date(Date.now() - 25_000).toISOString();
      const dueMs1 = new Date(dueTime1).getTime();
      const claimOracleKey = `reminder:claim:${remOracleId}:${dueMs1}`;
      trackedExactKeys.add(claimOracleKey);

      const dueTime2 = new Date(Date.now() - 30_000).toISOString();
      const dueMs2 = new Date(dueTime2).getTime();
      const claimRestartKey = `reminder:claim:${remRestartId}:${dueMs2}`;
      trackedExactKeys.add(claimRestartKey);

      await configStore.createReminder(gRem, {
        id: remOracleId,
        channelId: chSynthetic,
        message: 'Oracle timeout recovery',
        time: dueTime1,
        repeat: 'daily',
        enabled: true
      });
      await configStore.createReminder(gRem, {
        id: remRestartId,
        channelId: chSynthetic,
        message: 'Crash after commit recovery',
        time: dueTime2,
        repeat: 'daily',
        enabled: true
      });

      // 1. Seed expired 'dispatching' lease (simulates ambiguous Discord timeout / SIGKILL mid-send)
      await redis.set(claimOracleKey, JSON.stringify({
        status: 'dispatching',
        token: 'crashed_before_commit_tok',
        acquiredAt: Date.now() - (LEASE_TTL_SEC + 30) * 1000,
        leaseExpiresAt: Date.now() - 30_000,
        retries: 0
      }), 'EX', 600);

      let oracleSends = 0;
      const oracleHistory = new Map([[
        'm_prior',
        {
          id: 'm_prior',
          content: `Oracle timeout recovery \u200B[rid:${remOracleId}:${dueMs1}]\u200B`,
          author: { id: 'bot_stg' },
          createdTimestamp: Date.now() - 10_000
        }
      ]]);
      const chOracle = {
        id: chSynthetic,
        name: 'staging-oracle',
        isTextBased: () => true,
        client: { user: { id: 'bot_stg' } },
        guild: { id: gRem, members: { me: { id: 'bot_stg' } } },
        send: async () => { oracleSends += 1; return { id: 'dup_should_not_happen' }; },
        messages: { fetch: async () => oracleHistory },
        permissionsFor: () => ({ has: () => true })
      };
      const guildOracle = {
        id: gRem,
        name: 'Staging Guild',
        members: { me: { id: 'bot_stg' } },
        channels: { cache: new Map([[chSynthetic, chOracle]]), fetch: async () => chOracle }
      };

      const cfgRem = await configStore.getGuildConfig(gRem, { fresh: true });
      const remOracle = cfgRem.reminders.find((x) => x.id === remOracleId);
      const ctx1 = {};
      const resOracle = await processOneReminder(remOracle, guildOracle, Date.now(), redis, configStore, ctx1);
      assert.equal(oracleSends, 0, 'Delivery Oracle must detect footprint and avoid duplicate send');
      assert.ok(resOracle && resOracle.time !== dueTime1, 'Oracle recovery must advance schedule');
      await configStore.mutateReminder(gRem, remOracleId, {
        mode: 'worker_schedule',
        expectedScheduledTime: dueTime1,
        nextTime: resOracle.time
      });

      // Verify real Redis claim transitioned to terminal dispatched
      const claimAfterOracle = JSON.parse(await redis.get(claimOracleKey));
      assert.equal(claimAfterOracle.status, 'dispatched');

      // 2. Seed terminal 'dispatched' claim (simulates crash AFTER COMMIT_DISPATCHED_LUA, BEFORE mutateReminder)
      await redis.set(claimRestartKey, JSON.stringify({
        status: 'dispatched',
        token: 'prior_committed_tok',
        acquiredAt: Date.now() - 20_000,
        dispatchedAt: Date.now() - 15_000,
        retries: 0
      }), 'EX', 600);

      let restartSends = 0;
      const chRestart = {
        id: chSynthetic,
        name: 'staging-restart',
        isTextBased: () => true,
        client: { user: { id: 'bot_stg' } },
        guild: { id: gRem, members: { me: { id: 'bot_stg' } } },
        send: async () => { restartSends += 1; return { id: 'dup_restart' }; },
        messages: { fetch: async () => new Map() },
        permissionsFor: () => ({ has: () => true })
      };
      const guildRestart = {
        id: gRem,
        name: 'Staging Guild',
        members: { me: { id: 'bot_stg' } },
        channels: { cache: new Map([[chSynthetic, chRestart]]), fetch: async () => chRestart }
      };
      const remRestart = (await configStore.getGuildConfig(gRem, { fresh: true })).reminders.find((x) => x.id === remRestartId);
      const resRestart = await processOneReminder(remRestart, guildRestart, Date.now(), redis, configStore, {});
      assert.equal(restartSends, 0, 'Restart recovery on dispatched claim must send 0 duplicates');
      assert.ok(resRestart && resRestart.time !== dueTime2);
      await configStore.mutateReminder(gRem, remRestartId, {
        mode: 'worker_schedule',
        expectedScheduledTime: dueTime2,
        nextTime: resRestart.time
      });

      return {
        oracleDuplicateSends: oracleSends,
        restartDuplicateSends: restartSends,
        oracleExternalBoundaryNote: 'Bounded to 100-200 channel message history window; not strictly exactly-once if >200 messages intervene.'
      };
    });

    // ═════════════════════════════════════════════════════════════════════════
    // SECTION 4: AUD-14 CONFIGSTORE, API OCC, PER-REMINDER CRUD, DELETE OCC,
    //            PARTIAL-SAVE RECOVERY, AUTH, RATE LIMIT & AUDIT LOGGING
    // ═════════════════════════════════════════════════════════════════════════
    const adminA = { id: generateSyntheticSnowflake(61), username: 'StagingAdminA', sessId: `stg_sess_a_${runId}` };
    const adminB = { id: generateSyntheticSnowflake(62), username: 'StagingAdminB', sessId: `stg_sess_b_${runId}` };
    const viewer = { id: generateSyntheticSnowflake(63), username: 'StagingViewer', sessId: `stg_sess_v_${runId}` };
    const rlUser = { id: generateSyntheticSnowflake(64), username: 'StagingRateLimit', sessId: `stg_sess_rl_${runId}` };
    allSyntheticUsers = [adminA, adminB, viewer, rlUser];

    for (const u of allSyntheticUsers) {
      trackedExactKeys.add(`sess:${u.sessId}`);
      trackedExactKeys.add(`auth:guilds:${u.id}`);
    }

    await seedAuthSession(redis, {
      sessId: adminA.sessId,
      userId: adminA.id,
      username: adminA.username,
      guilds: [{ id: gCfg, name: 'Staging Config Guild', owner: true, permissions: '8' }]
    });
    await seedAuthSession(redis, {
      sessId: adminB.sessId,
      userId: adminB.id,
      username: adminB.username,
      guilds: [{ id: gCfg, name: 'Staging Config Guild', owner: false, permissions: '32' }]
    });
    await seedAuthSession(redis, {
      sessId: viewer.sessId,
      userId: viewer.id,
      username: viewer.username,
      guilds: [{ id: gCfg, name: 'Staging Config Guild', owner: false, permissions: '0' }]
    });
    await seedAuthSession(redis, {
      sessId: rlUser.sessId,
      userId: rlUser.id,
      username: rlUser.username,
      guilds: [{ id: gCfg, name: 'Staging Config Guild', owner: true, permissions: '8' }]
    });

    const app = createServer({ configStore, stateStore: store, redis });
    let baseUrl = '';
    await new Promise((resolve) => {
      serverInstance = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${serverInstance.address().port}`;
        resolve();
      });
    });

    async function authedFetch(user, urlPath, options = {}) {
      const method = (options.method || 'GET').toUpperCase();
      const cookie = makeSignedSessionCookie(user.sessId, stagingSessionSecret);
      const headers = { Cookie: cookie, ...(options.headers || {}) };
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && !options.skipCsrf) {
        const csrfRes = await fetch(`${baseUrl}/api/csrf-token`, { headers: { Cookie: cookie } });
        assert.equal(csrfRes.status, 200, `CSRF token fetch failed (${csrfRes.status})`);
        const { csrfToken } = await csrfRes.json();
        headers['X-CSRF-Token'] = csrfToken;
      }
      let body = options.body;
      if (body && typeof body === 'object') {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(body);
      }
      return fetch(`${baseUrl}${urlPath}`, { method, headers, body });
    }

    await runStep('configStoreAndApi', 'Config OCC (428 missing / 409 cross-process conflict) & per-reminder CRUD + DELETE OCC (428/409/200/404)', async () => {
      const t1 = new Date(Date.now() + 3600_000).toISOString();
      const t2 = new Date(Date.now() + 7200_000).toISOString();
      const t3 = new Date(Date.now() + 10800_000).toISOString();
      const r1 = `rem_${runId}_c1`;
      const r2 = `rem_${runId}_c2`;
      const r3 = `rem_${runId}_c3`;
      trackedReminderIds.add(r1);
      trackedReminderIds.add(r2);
      trackedReminderIds.add(r3);

      await configStore.updateGuildConfig(gCfg, {
        prefix: '!',
        welcomeMessage: 'Initial Staging Welcome',
        remindersEnabled: true,
        reminders: [
          { id: r1, channelId: chSynthetic, message: 'R1 v1', time: t1, repeat: 'daily' },
          { id: r2, channelId: chSynthetic, message: 'R2 v1', time: t2, repeat: 'weekly' }
        ]
      });

      const snapA = await timeCall(latencies.configOccApi, async () =>
        (await authedFetch(adminA, `/api/config?guildId=${gCfg}`)).json()
      );
      assert.ok(Number.isInteger(snapA.configVersion));

      // 1. PUT /api/config without expectedConfigVersion -> 428 VERSION_REQUIRED
      const putNoVer = await authedFetch(adminA, `/api/config?guildId=${gCfg}`, {
        method: 'PUT',
        body: { prefix: '?' }
      });
      assert.equal(putNoVer.status, 428);
      assert.equal((await putNoVer.json()).code, 'VERSION_REQUIRED');

      // 2. Concurrent edits on DIFFERENT reminders via PATCH succeed without Lost Update
      const [p1, p2] = await Promise.all([
        authedFetch(adminA, `/api/guilds/${gCfg}/reminders/${r1}`, {
          method: 'PATCH',
          body: { message: 'R1 updated by A', expectedVersion: 1 }
        }),
        authedFetch(adminB, `/api/guilds/${gCfg}/reminders/${r2}`, {
          method: 'PATCH',
          body: { message: 'R2 updated by B', expectedVersion: 1 }
        })
      ]);
      assert.equal(p1.status, 200);
      assert.equal(p2.status, 200);

      // 3. PATCH without expectedVersion -> 428; PATCH with stale expectedVersion=1 -> 409
      const patchNoVer = await authedFetch(adminB, `/api/guilds/${gCfg}/reminders/${r1}`, {
        method: 'PATCH',
        body: { message: 'Missing version' }
      });
      assert.equal(patchNoVer.status, 428);
      const patchStale = await authedFetch(adminB, `/api/guilds/${gCfg}/reminders/${r1}`, {
        method: 'PATCH',
        body: { message: 'Stale overwrite', expectedVersion: 1 }
      });
      assert.equal(patchStale.status, 409);

      // 4. Stale PUT /api/config carrying old configVersion -> 409 CONFIG_VERSION_CONFLICT
      const stalePut = await authedFetch(adminA, `/api/config?guildId=${gCfg}`, {
        method: 'PUT',
        body: { prefix: 'old', expectedConfigVersion: snapA.configVersion }
      });
      assert.equal(stalePut.status, 409);
      const stalePutBody = await stalePut.json();
      assert.equal(stalePutBody.code, 'CONFIG_VERSION_CONFLICT');
      assert.ok(stalePutBody.serverConfig);

      // 5. POST create r3 -> 201
      const createRes = await authedFetch(adminA, `/api/guilds/${gCfg}/reminders`, {
        method: 'POST',
        body: { id: r3, channelId: chSynthetic, message: 'R3 created', time: t3, repeat: 'none' }
      });
      assert.equal(createRes.status, 201);

      // 6. DELETE OCC: missing -> 428, stale version -> 409 REMINDER_VERSION_CONFLICT, valid If-Match -> 200, retry -> 404
      const delNoVer = await authedFetch(adminA, `/api/guilds/${gCfg}/reminders/${r2}`, { method: 'DELETE' });
      assert.equal(delNoVer.status, 428);
      assert.equal((await delNoVer.json()).code, 'VERSION_REQUIRED');

      const delStale = await authedFetch(adminA, `/api/guilds/${gCfg}/reminders/${r2}?expectedVersion=1`, { method: 'DELETE' });
      assert.equal(delStale.status, 409);
      assert.equal((await delStale.json()).code, 'REMINDER_VERSION_CONFLICT');

      const delValid = await authedFetch(adminA, `/api/guilds/${gCfg}/reminders/${r2}`, {
        method: 'DELETE',
        headers: { 'If-Match': '"2"' }
      });
      assert.equal(delValid.status, 200);

      const delRetry = await authedFetch(adminA, `/api/guilds/${gCfg}/reminders/${r2}?expectedVersion=2`, { method: 'DELETE' });
      assert.equal(delRetry.status, 404);
      assert.equal((await delRetry.json()).code, 'NOT_FOUND');

      return { occ428And409Verified: true, deleteOccVerified: true };
    });

    await runStep('configStoreAndApi', 'Partial-save recovery (reminder ops succeed, final PUT hits real 409 from 2nd process -> retry creates 0 duplicates)', async () => {
      const tNew = new Date(Date.now() + 14_400_000).toISOString();
      const rPartialNew = `rem_${runId}_partial_new`;
      trackedReminderIds.add(rPartialNew);

      const snapBefore = await (await authedFetch(adminA, `/api/config?guildId=${gCfg}`)).json();
      const existingKeep = snapBefore.reminders[0];
      assert.ok(existingKeep, 'Expected at least 1 reminder before partial save test');

      const draft = structuredClone(snapBefore);
      draft.reminders = [
        { ...existingKeep, message: 'Updated before partial 409' },
        ...draft.reminders.slice(1),
        { id: rPartialNew, channelId: chSynthetic, message: 'Created before partial 409', time: tNew, repeat: 'none' }
      ];
      draft.welcomeMessage = 'Welcome saved on retry after 409';

      let triggerRemoteProcessEdit = true;
      let createCalls = 0;
      let updateCalls = 0;

      const apiAdapter = {
        config: async (gid) => (await authedFetch(adminA, `/api/config?guildId=${gid}`)).json(),
        deleteReminder: async (gid, rid, expectedVersion) => {
          const res = await authedFetch(adminA, `/api/guilds/${gid}/reminders/${rid}?expectedVersion=${expectedVersion}`, { method: 'DELETE' });
          const body = await res.json();
          if (!res.ok) throw Object.assign(new Error(body.error), { status: res.status, code: body.code, data: body });
          return body;
        },
        updateReminder: async (gid, rid, patch, expectedVersion) => {
          updateCalls += 1;
          const res = await authedFetch(adminA, `/api/guilds/${gid}/reminders/${rid}`, {
            method: 'PATCH',
            body: { ...patch, expectedVersion }
          });
          const body = await res.json();
          if (!res.ok) throw Object.assign(new Error(body.error), { status: res.status, code: body.code, data: body });
          return body;
        },
        createReminder: async (gid, rem) => {
          createCalls += 1;
          const res = await authedFetch(adminA, `/api/guilds/${gid}/reminders`, { method: 'POST', body: rem });
          const body = await res.json();
          if (!res.ok) throw Object.assign(new Error(body.error), { status: res.status, code: body.code, data: body });
          return body;
        },
        saveConfig: async (gid, patch) => {
          if (triggerRemoteProcessEdit) {
            triggerRemoteProcessEdit = false;
            // Spawn a separate OS child process modifying prefix in real Redis -> forces genuine cross-process 409!
            const bumpScript = `
              import { UpstashClient } from './src/upstash.js';
              import { ConfigStore } from './src/configStore.js';
              const r = new UpstashClient(process.env.STAGING_UPSTASH_REDIS_REST_URL, process.env.STAGING_UPSTASH_REDIS_REST_TOKEN);
              const cs = new ConfigStore(null, r);
              await cs.ready;
              await cs.updateGuildConfig(process.env.STG_GUILD_ID, { prefix: '$' });
            `;
            await execFileAsync(process.execPath, ['--input-type=module', '-e', bumpScript], {
              env: { ...process.env, CONFIG_ENCRYPTION_KEY: cfg.encryptionKey, STG_GUILD_ID: gid }
            });
          }
          const res = await authedFetch(adminA, `/api/config?guildId=${gid}`, { method: 'PUT', body: patch });
          const body = await res.json();
          if (!res.ok) throw Object.assign(new Error(body.error), { status: res.status, code: body.code, data: body });
          return body.config ?? body;
        }
      };

      let partialErr = null;
      try {
        await executeConfigSavePlan({ guildId: gCfg, serverSnapshot: snapBefore, currentDraft: draft, api: apiAdapter });
      } catch (e) {
        partialErr = e;
      }

      assert.ok(partialErr, 'Expected partial save to fail at final PUT with 409');
      assert.equal(partialErr.status, 409);
      assert.equal(partialErr.failedStep, 'config_patch');
      assert.equal(partialErr.completedOps.length, 2);
      assert.equal(partialErr.syncedSnapshot.prefix, '$');

      // Retry with syncedSnapshot & syncedDraft -> MUST NOT replay create or update reminder!
      const createsBeforeRetry = createCalls;
      const updatesBeforeRetry = updateCalls;
      const recovered = await executeConfigSavePlan({
        guildId: gCfg,
        serverSnapshot: partialErr.syncedSnapshot,
        currentDraft: partialErr.syncedDraft,
        api: apiAdapter
      });

      assert.equal(createCalls, createsBeforeRetry, 'Retry must NOT duplicate reminder creation');
      assert.equal(updateCalls, updatesBeforeRetry, 'Retry must NOT replay already-committed reminder update');
      assert.equal(recovered.prefix, '$');
      assert.equal(recovered.welcomeMessage, 'Welcome saved on retry after 409');
      assert.equal(recovered.reminders.filter((x) => x.id === rPartialNew).length, 1);

      return { partialCompletedOps: partialErr.completedOps.length, duplicateReminderOpsOnRetry: 0 };
    });

    // ═════════════════════════════════════════════════════════════════════════
    // SECTION 5: SPLIT-MODE INTEGRATION (2 INDEPENDENT OS PROCESSES)
    // ═════════════════════════════════════════════════════════════════════════
    await runStep('splitMode', 'Economy Schema Fencing + Encrypted Config Secrets + New Guild Index Discovery across 2 independent OS processes', async () => {
      const botStore = new StateStore(null, { redis });
      const dashStore = new StateStore(null, { redis });
      await Promise.all([botStore.ready, dashStore.ready]);

      await botStore.setBalance(gSplit, 'u_fence', 'silver', 400);
      const drainOp = `${runId}_drain_op`;
      await botStore.createPendingGameTransaction({ guildId: gSplit, opId: drainOp, type: 'poker', userId: 'u_fence', currency: 'silver', amount: 100 });
      await botStore.debitGameTransactionAtomic(gSplit, drainOp);
      assert.equal((await botStore.getBalance(gSplit, 'u_fence')).silver, 300);

      // Dashboard process configures a brand-new guild gSplitNew (tests Split-Mode config:_index discovery!)
      const remSplitId = `rem_${runId}_split`;
      trackedReminderIds.add(remSplitId);
      const splitTime1 = new Date(Date.now() + 3600_000).toISOString();
      const splitTime2 = new Date(Date.now() + 90_000_000).toISOString();
      await configStore.updateGuildConfig(gSplitNew, {
        riotApiKey: 'RGAPI-split-secret-verified',
        remindersEnabled: true,
        reminders: [{ id: remSplitId, channelId: chSynthetic, message: 'Split sync', time: splitTime1, repeat: 'daily' }]
      });

      // Enter DRAINING cutover fence
      await dashStore.setEconomySchemaState({ version: 3, state: 'DRAINING', minWriterVersion: 3 });

      const childScript = `
        import { UpstashClient } from './src/upstash.js';
        import { StateStore } from './src/stateStore.js';
        import { ConfigStore } from './src/configStore.js';
        const r = new UpstashClient(process.env.STAGING_UPSTASH_REDIS_REST_URL, process.env.STAGING_UPSTASH_REDIS_REST_TOKEN);
        const s = new StateStore(null, { redis: r });
        const c = new ConfigStore(null, r);
        await Promise.all([s.ready, c.ready]);
        const ids = await c.listGuildIds({ fresh: true });
        const discoveredNewGuild = ids.includes(process.env.STG_SPLIT_NEW);
        const loaded = await c.getGuildConfig(process.env.STG_SPLIT_NEW, { fresh: true });
        const mutRes = await c.mutateReminder(process.env.STG_SPLIT_NEW, process.env.STG_SPLIT_REM, {
          mode: 'worker_schedule',
          expectedScheduledTime: process.env.STG_SPLIT_T1,
          nextTime: process.env.STG_SPLIT_T2
        });
        const b = await s.getBalance(process.env.STG_SPLIT_ECON, 'u_fence');
        let drainBlocked = false;
        try { await s.tryDebitBalance(process.env.STG_SPLIT_ECON, 'u_fence', 'silver', 50); } catch (e) { drainBlocked = /DRAINING|FENCED/i.test(e.message); }
        console.log(JSON.stringify({
          pid: process.pid,
          silver: b.silver,
          drainBlocked,
          discoveredNewGuild,
          decryptedKeyMatches: loaded.riotApiKey === 'RGAPI-split-secret-verified',
          reminderMutated: Boolean(mutRes?.ok)
        }));
      `;

      const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', childScript], {
        env: {
          ...process.env,
          CONFIG_ENCRYPTION_KEY: cfg.encryptionKey,
          STG_SPLIT_ECON: gSplit,
          STG_SPLIT_NEW: gSplitNew,
          STG_SPLIT_REM: remSplitId,
          STG_SPLIT_T1: splitTime1,
          STG_SPLIT_T2: splitTime2
        }
      });
      const childOut = JSON.parse(stdout.trim().split('\n').pop());
      assert.notEqual(childOut.pid, process.pid);
      assert.equal(childOut.silver, 300);
      assert.equal(childOut.drainBlocked, true);
      assert.equal(childOut.discoveredNewGuild, true);
      assert.equal(childOut.decryptedKeyMatches, true);
      assert.equal(childOut.reminderMutated, true);

      // Dashboard process immediately observes Bot child process's reminder advancement
      const dashFresh = await configStore.getGuildConfig(gSplitNew, { fresh: true });
      assert.equal(dashFresh.reminders.find((x) => x.id === remSplitId).time, splitTime2);

      // Recovery/refund STILL succeeds during DRAINING!
      const rec = await timeCall(latencies.recovery, () => botStore.refundGameTransactionAtomic(gSplit, drainOp));
      assert.equal(rec.refunded, true);
      assert.equal((await botStore.getBalance(gSplit, 'u_fence')).silver, 400);

      // Outdated writer version rejected when minWriterVersion > 3
      await dashStore.setEconomySchemaState({ version: 4, state: 'ACTIVE', minWriterVersion: 4 });
      await assert.rejects(() => botStore.adjustBalance(gSplit, 'u_fence', 'silver', 10), /SCHEMA_VERSION_FENCED/);

      // Transition back to ACTIVE v3 restores writes
      await dashStore.setEconomySchemaState({ version: 3, state: 'ACTIVE', minWriterVersion: 3 });
      const resumed = await botStore.adjustBalance(gSplit, 'u_fence', 'silver', 50);
      assert.equal(resumed.silver, 450);

      return childOut;
    });

    // ═════════════════════════════════════════════════════════════════════════
    // SECTION 6: AUTHORIZATION, CSRF & SECURITY
    // ═════════════════════════════════════════════════════════════════════════
    await runStep('authorizationAndSecurity', 'Enforces auth (401), CSRF (403), guild RBAC (403), cross-guild isolation (403) & secret redaction on GET /api/config', async () => {
      const t = new Date(Date.now() + 3600_000).toISOString();

      // 1. Unauthenticated blocked
      const unauth = await fetch(`${baseUrl}/api/guilds/${gCfg}/reminders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channelId: chSynthetic, message: 'No auth', time: t })
      });
      assert.ok([401, 403].includes(unauth.status), `Expected 401/403 unauthenticated, got ${unauth.status}`);

      // 2. Missing CSRF token blocked with 403
      const noCsrf = await authedFetch(adminA, `/api/guilds/${gCfg}/reminders`, {
        method: 'POST',
        skipCsrf: true,
        body: { channelId: chSynthetic, message: 'No CSRF', time: t }
      });
      assert.equal(noCsrf.status, 403);

      // 3. Regular viewer without ManageGuild/Admin blocked with 403
      const viewerWrite = await authedFetch(viewer, `/api/guilds/${gCfg}/reminders`, {
        method: 'POST',
        body: { channelId: chSynthetic, message: 'Viewer write', time: t }
      });
      assert.equal(viewerWrite.status, 403);

      // 4. Cross-guild access denied (adminA only owns gCfg, NOT gCfgOther)
      const crossGuild = await authedFetch(adminA, `/api/guilds/${gCfgOther}/reminders`, {
        method: 'POST',
        body: { channelId: chSynthetic, message: 'Cross guild', time: t }
      });
      assert.equal(crossGuild.status, 403);

      // 5. GET /api/config never returns raw Riot API key
      const curCfg = await (await authedFetch(adminA, `/api/config?guildId=${gCfg}`)).json();
      const setSecretRes = await authedFetch(adminA, `/api/config?guildId=${gCfg}`, {
        method: 'PUT',
        body: { riotApiKey: 'RGAPI-staging-secret-never-expose', expectedConfigVersion: curCfg.configVersion }
      });
      assert.equal(setSecretRes.status, 200);
      const getAfter = await (await authedFetch(adminA, `/api/config?guildId=${gCfg}`)).json();
      assert.equal(getAfter.riotApiKey, '');
      assert.equal(getAfter.riotApiKeyConfigured, true);

      // 6. Real Redis Lua rate limiting (writeRateLimit max=20/min -> 21st request returns 429 + Retry-After)
      const rlCookie = makeSignedSessionCookie(rlUser.sessId, stagingSessionSecret);
      const rlCsrf = (await (await fetch(`${baseUrl}/api/csrf-token`, { headers: { Cookie: rlCookie } })).json()).csrfToken;
      let hit429 = false;
      let retryAfterHeader = null;
      for (let i = 0; i < 22; i++) {
        const r = await fetch(`${baseUrl}/api/guilds/${gCfg}/reminders`, {
          method: 'POST',
          headers: { Cookie: rlCookie, 'X-CSRF-Token': rlCsrf, 'Content-Type': 'application/json' },
          body: JSON.stringify({}) // fast 400 after rate-limit middleware
        });
        if (r.status === 429) {
          hit429 = true;
          retryAfterHeader = r.headers.get('retry-after');
          break;
        }
      }
      assert.equal(hit429, true, 'Expected real Redis writeRateLimit to return HTTP 429 after 20 requests');
      assert.ok(Number(retryAfterHeader) >= 1, 'Expected Retry-After header on 429 response');

      return {
        unauthBlocked: true,
        csrfBlocked: true,
        rbacBlocked: true,
        crossGuildBlocked: true,
        secretHidden: true,
        rateLimit429Verified: true
      };
    });

    // ═════════════════════════════════════════════════════════════════════════
    // SECTION 7: AUDIT LOGGING (ACTOR, GUILD, ACTION, REDACTION, BEST-EFFORT)
    // ═════════════════════════════════════════════════════════════════════════
    await runStep('auditLogging', 'Records actor/guild/action/fields, recursively redacts secrets, emits 0 false logs on failed write & exposes best-effort failure metrics', async () => {
      const logsRes = await authedFetch(adminA, `/api/guilds/${gCfg}/audit-logs`);
      assert.equal(logsRes.status, 200);
      const { logs } = await logsRes.json();
      assert.ok(logs.length >= 4, `Expected audit log entries, found ${logs.length}`);

      const actions = logs.map((l) => l.action);
      assert.ok(actions.includes('UPDATE_GUILD_CONFIG'));
      assert.ok(actions.includes('CREATE_REMINDER'));
      assert.ok(actions.includes('UPDATE_REMINDER'));
      assert.ok(actions.includes('DELETE_REMINDER'));

      for (const entry of logs) {
        assert.equal(entry.guildId, gCfg);
        assert.ok(entry.userId, 'Audit entry must include actor userId');
        assert.ok(entry.user, 'Audit entry must include actor username');
        assert.ok(!JSON.stringify(entry).includes('RGAPI-staging-secret-never-expose'), 'Audit log must NEVER leak secret values');
      }

      // Recursive redaction check
      const nestedRedacted = sanitizeAuditValue({
        riotApiKeyUpdated: true,
        nested: { webhookSecret: 'whsec_stg', deep: { oauthToken: 'tok_stg', safe: 'ok' } }
      });
      assert.equal(nestedRedacted.riotApiKeyUpdated, true);
      assert.equal(nestedRedacted.nested.webhookSecret, '[REDACTED]');
      assert.equal(nestedRedacted.nested.deep.oauthToken, '[REDACTED]');
      assert.equal(nestedRedacted.nested.deep.safe, 'ok');

      // Best-effort semantics check on isolated server instance:
      // 1) Failed Redis config SET produces 0 false audit logs
      // 2) Failed Redis audit LPUSH keeps config committed and increments auditLogMetrics.failed
      const failRedis = Object.create(redis);
      let failSet = true;
      let failAuditLpush = false;
      failRedis.set = async (k, ...rest) => {
        if (failSet && k === `config:guild:${gCfg}`) {
          failSet = false;
          throw new Error('Simulated staging SET failure');
        }
        return redis.set(k, ...rest);
      };
      failRedis.lpush = async (k, ...rest) => {
        if (failAuditLpush && k === `guild:${gCfg}:audit_logs`) {
          failAuditLpush = false;
          throw new Error('Simulated staging audit LPUSH failure');
        }
        return redis.lpush(k, ...rest);
      };
      const csFail = new ConfigStore(null, failRedis);
      await csFail.ready;
      const appBestEffort = createServer({ configStore: csFail, stateStore: store, redis: failRedis });
      let beServer = null;
      let beUrl = '';
      await new Promise((resolve) => {
        beServer = appBestEffort.listen(0, '127.0.0.1', () => {
          beUrl = `http://127.0.0.1:${beServer.address().port}`;
          resolve();
        });
      });

      try {
        const cookie = makeSignedSessionCookie(adminA.sessId, stagingSessionSecret);
        const getCsrfBe = async () => {
          const r = await fetch(`${beUrl}/api/csrf-token`, { headers: { Cookie: cookie } });
          return (await r.json()).csrfToken;
        };
        const cur = await (await fetch(`${beUrl}/api/config?guildId=${gCfg}`, { headers: { Cookie: cookie } })).json();
        const countBefore = (await redis.lrange(`guild:${gCfg}:audit_logs`, 0, 99)).length;

        // Failed SET -> 500 + 0 false audit log entries
        const failedPut = await fetch(`${beUrl}/api/config?guildId=${gCfg}`, {
          method: 'PUT',
          headers: { Cookie: cookie, 'X-CSRF-Token': await getCsrfBe(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ prefix: '!', expectedConfigVersion: cur.configVersion })
        });
        assert.ok(failedPut.status >= 500);
        const countAfterFailedSet = (await redis.lrange(`guild:${gCfg}:audit_logs`, 0, 99)).length;
        assert.equal(countAfterFailedSet, countBefore, 'Failed config write must emit 0 false audit logs');

        // Succeeding SET + failing audit LPUSH -> 200 (best-effort) + observable failure metric
        failAuditLpush = true;
        const okPutAuditFail = await fetch(`${beUrl}/api/config?guildId=${gCfg}`, {
          method: 'PUT',
          headers: { Cookie: cookie, 'X-CSRF-Token': await getCsrfBe(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ prefix: '!', expectedConfigVersion: cur.configVersion })
        });
        assert.equal(okPutAuditFail.status, 200);
        assert.equal(appBestEffort.locals.auditLogMetrics.deliverySemantics, 'best-effort');
        assert.ok(appBestEffort.locals.auditLogMetrics.failed >= 1);
        assert.match(appBestEffort.locals.auditLogMetrics.lastError, /Simulated staging audit LPUSH failure/);
      } finally {
        if (beServer) await new Promise((resolve) => beServer.close(resolve));
      }

      return {
        entriesVerified: logs.length,
        deliverySemantics: app.locals.auditLogMetrics.deliverySemantics,
        bestEffortFailureObservable: true
      };
    });

    // ═════════════════════════════════════════════════════════════════════════
    // SECTION 7: PHASE 1–5 HARDENING ON REAL REDIS (LUA 5.1, ZSET, BACKUP/RESTORE)
    // ═════════════════════════════════════════════════════════════════════════
    await runStep('phase1To5Hardening', 'Verify REGISTER_CONFIG_INDEX_LUA idempotency on real Lua 5.1', async () => {
      const firstRaw = await redis.eval(REGISTER_CONFIG_INDEX_LUA, 1, 'config:_index', gHardening);
      const secondRaw = await redis.eval(REGISTER_CONFIG_INDEX_LUA, 1, 'config:_index', gHardening);
      const first = JSON.parse(firstRaw);
      const second = JSON.parse(secondRaw);
      assert.ok(Array.isArray(first) && Array.isArray(second));
      assert.equal(second.filter((id) => String(id) === gHardening).length, 1);
      for (const preId of preExistingIndexGuilds) {
        assert.ok(second.map(String).includes(String(preId)), `Pre-existing guild ${preId} missing`);
      }
      return { indexSize: second.length, idempotent: true };
    });

    await runStep('phase1To5Hardening', 'Verify levels:_zset_ready prevents Partial-ZSET shadowing & SCARD count matches', async () => {
      const storeHardening = new StateStore(null, { redis });
      await redis.sadd(`{guild:${gHardening}}:levels:_members`, 'u1', 'u2');
      await redis.set(`{guild:${gHardening}}:levels:u1`, JSON.stringify({ xp: 500, level: 2, lastMessageAt: 0 }));
      await redis.set(`{guild:${gHardening}}:levels:u2`, JSON.stringify({ xp: 300, level: 1, lastMessageAt: 0 }));

      // New user sends message before backfill -> creates partial ZSET
      await storeHardening.addXp(gHardening, 'u3', 15);
      const readyBefore = await redis.get(`{guild:${gHardening}}:levels:_zset_ready`);
      assert.equal(readyBefore, null);

      const board1 = await storeHardening.getLeaderboard(gHardening, 10);
      assert.deepEqual(board1.map((e) => [e.userId, e.xp]), [['u1', 500], ['u2', 300], ['u3', 15]]);
      const readyAfter = await redis.get(`{guild:${gHardening}}:levels:_zset_ready`);
      assert.equal(readyAfter, '1');

      const board2 = await storeHardening.getLeaderboard(gHardening, 10);
      assert.deepEqual(board2.map((e) => [e.userId, e.xp]), [['u1', 500], ['u2', 300], ['u3', 15]]);
      assert.equal(await storeHardening.getRankedUserCount(gHardening), 3);
      return { rankedUsers: 3, readyMarker: readyAfter };
    });

    await runStep('phase1To5Hardening', 'Verify SCAN backup -> delete -> restore round-trip (string/set/zset & sess:* excluded)', async () => {
      const cfgKey = `config:guild:${gHardening}`;
      const ownedKey = `bot:owned_channels:${gHardening}`;
      const zsetKey = `{guild:${gHardening}}:levels:_zset`;
      const sessKey = `sess:staging_backup_${runId}`;
      trackedExactKeys.add(sessKey);

      const cfgPayload = JSON.stringify({ prefix: '!', archived: false, configVersion: 1 });
      await redis.set(cfgKey, cfgPayload);
      await redis.sadd(ownedKey, chSynthetic);
      await redis.set(sessKey, JSON.stringify({ user: { id: 'secret' } }), 'EX', 120);

      const snapshot = await collectRedisBackupSnapshot(redis, {
        patterns: [cfgKey, `{guild:${gHardening}}:*`, ownedKey, sessKey],
      });
      assert.equal(snapshot.version, 2);
      assert.equal(sessKey in snapshot.keys, false, 'sess:* must never appear in backup snapshot');
      assert.equal(snapshot.types[cfgKey], 'string');
      assert.equal(snapshot.types[ownedKey], 'set');
      assert.equal(snapshot.types[zsetKey], 'zset');

      await redis.del(cfgKey);
      await redis.del(ownedKey);
      await redis.del(zsetKey);

      const restoreRes = await restoreRedisBackupSnapshot(redis, snapshot, { dryRun: false });
      assert.ok(restoreRes.restoredCount >= 3);
      assert.equal(await redis.get(cfgKey), cfgPayload);
      assert.equal(await redis.type(ownedKey), 'set');
      assert.equal(await redis.type(zsetKey), 'zset');
      assert.ok((await redis.smembers(ownedKey)).includes(chSynthetic));
      return {
        restoredKeys: restoreRes.restoredCount,
        sessExcluded: true,
      };
    });

    // Finalize latency summary
    report.performance.latencies = Object.fromEntries(
      Object.entries(latencies).map(([k, v]) => [k, summarizeLatencies(v)])
    );
    report.performance.keyspaceProportionalOps = [
      'purgeStaleGameSessions (SCAN {guild:*}:game_tx:*, game:*, game_refund:*)',
      'runEconomyOpsGarbageCollection (SCAN {guild:*}:economy:*)',
      'getEconomyStorageMetrics (SCAN {guild:*}:game_tx:*, game:*, guild:*)',
      'rebuildEconomyMemberIndex (SCAN {guild:${guildId}}:economy:*)'
    ];
  } finally {
    if (serverInstance) {
      await new Promise((resolve) => serverInstance.close(resolve));
      serverInstance = null;
    }

    // ═════════════════════════════════════════════════════════════════════════
    // SECTION 8: STRICT NAMESPACE-SCOPED CLEANUP
    // ═════════════════════════════════════════════════════════════════════════
    try {
      await runStep('cleanup', 'Remove ONLY disposable staging namespace keys & preserve pre-existing config:_index entries', async () => {
        const res = await runStagingCleanup({
          redis,
          allTestGuilds,
          trackedReminderIds,
          trackedExactKeys,
          allSyntheticUsers,
          preExistingIndexGuilds,
          prevConfigIndexRaw,
          prevSchemaStateRaw,
          prevGcCursorRaw
        });
        if (res.cleanupErrors.length > 0) {
          const summary = res.cleanupErrors.map((e) => `${e.step}: ${e.error}`).join('; ');
          throw new Error(`One or more cleanup steps failed (${summary})`);
        }
        return res;
      });
    } finally {
      // Restore env vars even if cleanup fails
      if (prevConfigEncKey === undefined) delete process.env.CONFIG_ENCRYPTION_KEY; else process.env.CONFIG_ENCRYPTION_KEY = prevConfigEncKey;
      if (prevSessionSecret === undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET = prevSessionSecret;
      if (prevClientId === undefined) delete process.env.DISCORD_CLIENT_ID; else process.env.DISCORD_CLIENT_ID = prevClientId;
      if (prevClientSecret === undefined) delete process.env.DISCORD_CLIENT_SECRET; else process.env.DISCORD_CLIENT_SECRET = prevClientSecret;
      if (prevRedirectUri === undefined) delete process.env.DISCORD_REDIRECT_URI; else process.env.DISCORD_REDIRECT_URI = prevRedirectUri;
    }
  }

  const sectionPassed = (sec) =>
    Array.isArray(report.sections[sec]) &&
    report.sections[sec].length > 0 &&
    report.sections[sec].every((s) => s.status === 'PASS');

  report.releaseGate = {
    economyBalancesConservedAndMigrated: sectionPassed('economy'),
    reminderMultiProcessLeaseFencingAndOracle: sectionPassed('reminder'),
    configOccPerReminderCrudAndPartialSaveRecovery: sectionPassed('configStoreAndApi'),
    splitModeTwoIndependentProcesses: sectionPassed('splitMode'),
    authorizationCsrfAndSecretEncryption: sectionPassed('authorizationAndSecurity'),
    auditLogRedactionAndBestEffortMetrics: sectionPassed('auditLogging'),
    phase1To5Hardening: sectionPassed('phase1To5Hardening'),
    namespaceIsolatedCleanup: sectionPassed('cleanup')
  };

  report.finishedAt = new Date().toISOString();
  report.passed = report.failures.length === 0 && Object.values(report.releaseGate).every(Boolean);

  if (process.env.STAGING_REPORT_PATH) {
    await fs.writeFile(process.env.STAGING_REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`[staging-integration] Saved structured JSON report to ${process.env.STAGING_REPORT_PATH}`);
  }

  console.log('\n[staging-integration] Summary:');
  console.log(JSON.stringify({
    runId: report.runId,
    passed: report.passed,
    failureCount: report.failures.length,
    releaseGate: report.releaseGate,
    latencies: report.performance?.latencies ?? {}
  }, null, 2));

  process.exit(report.passed ? 0 : 1);
}

export async function runStagingCleanup({
  redis,
  allTestGuilds = [],
  trackedReminderIds = [],
  trackedExactKeys = [],
  allSyntheticUsers = [],
  preExistingIndexGuilds = new Set(),
  prevConfigIndexRaw = null,
  prevSchemaStateRaw = null,
  prevGcCursorRaw = null
}) {
  let deletedCount = 0;
  let removedQueueItems = 0;
  let preExistingIndexPreserved = false;
  const cleanupErrors = [];
  const testGuildSet = new Set(allTestGuilds);

  async function runIsolated(step, fn) {
    try {
      await fn();
    } catch (err) {
      cleanupErrors.push({ step, error: err?.message ?? String(err) });
    }
  }

  await runIsolated('guildKeys', async () => {
    for (const gId of testGuildSet) {
      const patterns = [
        `{guild:${gId}}:*`,
        `guild:${gId}`,
        `guild:${gId}:*`,
        `config:guild:${gId}`,
        `config:secrets:${gId}`,
        `lock:config:${gId}`,
        `guild_cache:${gId}*`,
        `bot:owned_channels:${gId}`,
        `guild:lifecycle:${gId}`
      ];
      for (const pat of patterns) {
        const keys = typeof redis.scanKeys === 'function'
          ? ((await redis.scanKeys(pat)) ?? [])
          : ((await redis.keys(pat)) ?? []);
        for (const k of keys) {
          await redis.del(k);
          deletedCount += 1;
        }
      }
      await redis.srem('guild:index', gId);
      await redis.srem('config:guild:index', gId);
    }
  });

  await runIsolated('reminderKeys', async () => {
    for (const remId of trackedReminderIds) {
      const patterns = [`reminder:claim:${remId}:*`, `reminder:cooldown:${remId}`];
      for (const pat of patterns) {
        const keys = (await redis.keys(pat)) ?? [];
        for (const k of keys) {
          await redis.del(k);
          deletedCount += 1;
        }
      }
    }
  });

  await runIsolated('exactKeys', async () => {
    for (const exactKey of trackedExactKeys) {
      await redis.del(exactKey);
      deletedCount += 1;
    }
  });

  await runIsolated('rateLimitKeys', async () => {
    const users = Array.isArray(allSyntheticUsers) ? allSyntheticUsers : [];
    for (const u of users) {
      if (!u?.id) continue;
      const rlKeys = (await redis.keys(`ratelimit:*:*:${u.id}`)) ?? [];
      for (const k of rlKeys) {
        await redis.del(k);
        deletedCount += 1;
      }
    }
  });

  await runIsolated('eventQueue', async () => {
    const qItems = (await redis.lrange('event_queue', 0, -1)) ?? [];
    const rawTargets = new Set();
    for (const rawItem of qItems) {
      try {
        const parsed = typeof rawItem === 'string' ? JSON.parse(rawItem) : rawItem;
        if (parsed?.guildId && testGuildSet.has(parsed.guildId)) {
          rawTargets.add(typeof rawItem === 'string' ? rawItem : JSON.stringify(rawItem));
        }
      } catch {
        // Ignore non-JSON entries
      }
    }
    for (const rawStr of rawTargets) {
      const removed = await redis._request(['LREM', 'event_queue', '0', rawStr]);
      removedQueueItems += Number(removed) || 0;
    }
  });

  await runIsolated('configIndex', async () => {
    await withRedisLock(redis, 'lock:config:_index', 5, async () => {
      const rawIdxNow = await redis.get('config:_index');
      if (!rawIdxNow) {
        for (const preId of preExistingIndexGuilds) {
          if (!testGuildSet.has(preId)) {
            assert.fail(`Pre-existing guild ${preId} missing from config:_index after cleanup`);
          }
        }
        preExistingIndexPreserved = true;
        return;
      }

      const parsed = typeof rawIdxNow === 'string' ? JSON.parse(rawIdxNow) : rawIdxNow;
      if (!Array.isArray(parsed)) {
        throw new Error('config:_index is not a JSON array during cleanup');
      }

      const cleaned = parsed.filter((id) => !testGuildSet.has(id));
      for (const preId of preExistingIndexGuilds) {
        if (!testGuildSet.has(preId)) {
          assert.ok(cleaned.includes(preId), `Pre-existing guild ${preId} missing from config:_index after cleanup`);
        }
      }

      if (cleaned.length === 0 && prevConfigIndexRaw == null) {
        await redis.del('config:_index');
      } else {
        await redis.set('config:_index', JSON.stringify(cleaned));
      }
      preExistingIndexPreserved = true;
    }, { waitMs: 3000 });
  });

  await runIsolated('economySchemaState', async () => {
    if (prevSchemaStateRaw == null) await redis.del('economy:schema_state');
    else await redis.set('economy:schema_state', prevSchemaStateRaw);
  });

  await runIsolated('economyGcCursor', async () => {
    if (prevGcCursorRaw == null) await redis.del('economy:gc_cursor');
    else await redis.set('economy:gc_cursor', prevGcCursorRaw);
  });

  return {
    deletedKeys: deletedCount,
    removedQueueItems,
    preExistingIndexPreserved,
    cleanupErrors
  };
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  const entryPath = path.resolve(process.argv[1]);
  return process.platform === 'win32'
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
})();

if (isDirectRun) {
  main().catch((err) => {
    console.error('[staging-integration] Fatal error:', err);
    process.exit(1);
  });
}
