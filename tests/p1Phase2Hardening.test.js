import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { pushLiveLog, getLiveLogs } from '../src/bot/logging.js';
import { runBuiltInCommand } from '../src/bot/commands/index.js';
import { handleComponentInteraction } from '../src/bot/interactions.js';
import { createRateLimiter } from '../src/rateLimit.js';
import { createGuildService } from '../src/guildService.js';
import { UpstashClient } from '../src/upstash.js';
import { withRedisLock } from '../src/distributedLock.js';
import { readJsonFile } from '../src/safeJson.js';
import { ConfigStore } from '../src/configStore.js';
import { StateStore } from '../src/stateStore.js';
import { createAuthRouter } from '../src/auth.js';
import { createServer } from '../src/server.js';

function createMockRedis(initial = {}) {
  const store = new Map(Object.entries(initial));
  const lists = new Map();
  const sets = new Map();
  const hashes = new Map();

  const redis = {
    store,
    lists,
    sets,
    hashes,
    get: vi.fn(async (k) => store.get(k) ?? null),
    set: vi.fn(async (k, v, ...args) => {
      if (args.includes('NX') && store.has(k)) return null;
      store.set(k, typeof v === 'string' ? v : JSON.stringify(v));
      return 'OK';
    }),
    del: vi.fn(async (k) => (store.delete(k) || hashes.delete(k) || lists.delete(k) ? 1 : 0)),
    incr: vi.fn(async (k) => {
      const next = (parseInt(store.get(k) || '0', 10) || 0) + 1;
      store.set(k, String(next));
      return next;
    }),
    expire: vi.fn(async () => 1),
    ttl: vi.fn(async () => 45),
    keys: vi.fn(async (pattern) => {
      const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
      return [...store.keys()].filter((k) => re.test(k));
    }),
    sadd: vi.fn(async (k, ...members) => {
      if (!sets.has(k)) sets.set(k, new Set());
      for (const m of members) sets.get(k).add(String(m));
      return members.length;
    }),
    smembers: vi.fn(async (k) => [...(sets.get(k) || [])]),
    hgetall: vi.fn(async (k) => {
      const h = hashes.get(k);
      if (!h) return [];
      const arr = [];
      for (const [f, v] of h.entries()) arr.push(f, v);
      return arr;
    }),
    lpush: vi.fn(async (k, ...vals) => {
      if (!lists.has(k)) lists.set(k, []);
      lists.get(k).unshift(...vals);
      return lists.get(k).length;
    }),
    rpush: vi.fn(async (k, ...vals) => {
      if (!lists.has(k)) lists.set(k, []);
      lists.get(k).push(...vals);
      return lists.get(k).length;
    }),
    lrange: vi.fn(async (k, start, stop) => {
      const list = lists.get(k) || [];
      return list.slice(start, stop + 1);
    }),
    ltrim: vi.fn(async (k, start, stop) => {
      const list = lists.get(k) || [];
      lists.set(k, list.slice(start, stop + 1));
      return 'OK';
    }),
    llen: vi.fn(async (k) => (lists.get(k) || []).length),
    dbsize: vi.fn(async () => store.size),
    info: vi.fn(async () => 'total_commands_processed:100\n'),
    eval: vi.fn(async (script, _numKeys, ...args) => {
      if (typeof script === 'string' && script.includes('del') && args.length >= 2) {
        if (store.get(args[0]) === args[1]) {
          store.delete(args[0]);
          return 1;
        }
        return 0;
      }
      if (typeof script === 'string' && script.includes('INCR')) {
        const key = args[0];
        const next = (parseInt(store.get(key) || '0', 10) || 0) + 1;
        store.set(key, String(next));
        return next;
      }
      return 1;
    }),
    pipeline: vi.fn(async (cmds) => {
      const out = [];
      for (const cmd of cmds) {
        const op = String(cmd[0]).toUpperCase();
        if (op === 'LPUSH') {
          await redis.lpush(cmd[1], ...cmd.slice(2));
          out.push({ result: 1 });
        } else if (op === 'LTRIM') {
          await redis.ltrim(cmd[1], Number(cmd[2]), Number(cmd[3]));
          out.push({ result: 'OK' });
        } else if (op === 'SADD') {
          await redis.sadd(cmd[1], ...cmd.slice(2));
          out.push({ result: 1 });
        } else if (op === 'SET') {
          await redis.set(cmd[1], cmd[2]);
          out.push({ result: 'OK' });
        } else if (op === 'EXPIRE' || op === 'HINCRBY' || op === 'INCR') {
          out.push({ result: 1 });
        } else {
          out.push({ result: 'OK' });
        }
      }
      return out;
    }),
  };
  return redis;
}

describe('Phase 2 Hardening Regression Suite (P1-1..P1-8, P1-15, P2-1)', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    process.env.SESSION_SECRET = 'super_secret_session_key_that_is_at_least_32_characters_long';
    process.env.DISCORD_CLIENT_ID = '111111111111111111';
    process.env.DISCORD_CLIENT_SECRET = 'client_secret_xyz';
    process.env.DISCORD_REDIRECT_URI = 'http://localhost/auth/callback';
    process.env.ADMIN_USER_IDS = 'admin_1';
    delete process.env.CONFIG_ENCRYPTION_KEY;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    delete process.env.UPSTASH_EMAIL;
    delete process.env.UPSTASH_API_KEY;
    delete process.env.ALLOW_DEV_AUTH;
    process.env.NODE_ENV = 'test';
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    vi.restoreAllMocks();
  });

  it('P1-1: shares live logs and encrypted API secrets across Split-Mode ConfigStore instances via Redis', async () => {
    const mockRedis = createMockRedis();

    await pushLiveLog(mockRedis, { type: 'CMD', message: 'Bot worker executed /ping', metadata: 'g_split' });
    const logs = await getLiveLogs(mockRedis);
    expect(logs[0].message).toBe('Bot worker executed /ping');
    expect(logs[0].metadata).toBe('g_split');

    process.env.CONFIG_ENCRYPTION_KEY = 'shared_split_mode_encryption_key_32_bytes';
    const dashboardStore = new ConfigStore(null, mockRedis);
    await dashboardStore.ready;

    await dashboardStore.updateGuildConfig('g_sec', {
      riotApiKey: 'RGAPI-secret-1234',
      tftApiKey: 'RGAPI-tft-5678',
    });

    // Stored guild config JSON must NOT contain plaintext secrets
    const rawStored = JSON.parse(mockRedis.store.get('config:guild:g_sec'));
    expect(rawStored.riotApiKey).toBeUndefined();
    expect(rawStored.tftApiKey).toBeUndefined();
    expect(rawStored.riotApiKeyConfigured).toBe(true);

    // Separate encrypted secrets key must exist and NOT contain plaintext
    const rawSecret = mockRedis.store.get('config:secrets:g_sec');
    expect(rawSecret).toMatch(/^v1:/);
    expect(rawSecret).not.toContain('RGAPI-secret-1234');

    // Separate bot-worker ConfigStore instance must decrypt the keys transparently
    const botStore = new ConfigStore(null, mockRedis);
    await botStore.ready;
    const botConfig = await botStore.getGuildConfig('g_sec', { fresh: true });
    expect(botConfig.riotApiKey).toBe('RGAPI-secret-1234');
    expect(botConfig.tftApiKey).toBe('RGAPI-tft-5678');
  });

  it('P1-2: records telemetry with ctx.user.id and logs component interactions via client.redis', async () => {
    const mockRedis = createMockRedis();
    const mockStateStore = { recordTelemetryEvent: vi.fn(async () => {}) };

    await runBuiltInCommand({
      client: { ws: { ping: 20 } },
      config: { prefix: '!', commands: [] },
      configStore: {},
      stateStore: mockStateStore,
      redis: mockRedis,
      command: { type: 'ping', name: 'ping', response: 'Pong!' },
      source: {
        guild: { id: 'g1', name: 'Guild1' },
        channel: {
          id: 'c1',
          guild: { members: { me: { id: 'bot_1' } } },
          permissionsFor: () => ({ has: () => true }),
        },
        author: { id: 'user_42', username: 'Alice', tag: 'Alice#0001' },
        member: { permissions: { has: () => true }, roles: { cache: new Map() } },
        reply: vi.fn(async () => {}),
      },
      args: '',
    });

    expect(mockStateStore.recordTelemetryEvent).toHaveBeenCalledWith('g1', 'user_42', 'ping', 'ping');
    await new Promise((r) => setTimeout(r, 20));
    const logs = await getLiveLogs(mockRedis);
    expect(logs.some((l) => l.message.includes('Alice#0001') && l.message.includes('/ping'))).toBe(true);

    const helpUpdate = vi.fn(async () => {});
    await handleComponentInteraction(
      {
        customId: 'config:help',
        user: { id: 'user_42', tag: 'Alice#0001' },
        guild: { id: 'g1', name: 'Guild1', iconURL: () => null, commands: { fetch: async () => new Map() } },
        isModalSubmit: () => false,
        isStringSelectMenu: () => false,
        isButton: () => true,
        reply: helpUpdate,
      },
      {
        client: {
          redis: mockRedis,
          user: { displayAvatarURL: () => 'https://cdn.example.com/bot.png' },
          guilds: { cache: new Map() },
        },
        config: { prefix: '!', commands: [] },
        stateStore: {},
      }
    );
    await new Promise((r) => setTimeout(r, 20));
    const afterInteraction = await getLiveLogs(mockRedis);
    expect(afterInteraction.some((l) => l.message.includes('Interaction config:help'))).toBe(true);
  });

  it('P1-3 & P1-7: lavalink.js uses client.stateStore and bot.js event queue calls local writeGuildCache without stateStore import', async () => {
    const lavalinkSrc = await fs.readFile(path.resolve('src/bot/music/lavalink.js'), 'utf8');
    expect(lavalinkSrc).not.toContain('_stateStore');
    expect(lavalinkSrc).toContain('client.stateStore');

    const botSrc = await fs.readFile(path.resolve('src/bot.js'), 'utf8');
    expect(botSrc).not.toContain("import('./stateStore.js')");
    expect(botSrc).toContain('await writeGuildCache(guild, redis)');
  });

  it('P1-4: createRateLimiter uses Redis eval when redis is provided and falls back on Redis errors', async () => {
    const mockRedis = createMockRedis();
    const limiter = createRateLimiter({ windowMs: 60_000, max: 2, keyPrefix: 'test-rl', redis: mockRedis });

    const runReq = async () => {
      const res = {
        statusCode: 200,
        headers: {},
        body: null,
        set: (k, v) => { res.headers[k] = v; },
        status: (code) => { res.statusCode = code; return res; },
        json: (b) => { res.body = b; return res; },
      };
      let nextCalled = false;
      await limiter({ ip: '1.2.3.4', session: { user: { id: 'u1' } } }, res, () => { nextCalled = true; });
      return { res, nextCalled };
    };

    expect((await runReq()).nextCalled).toBe(true);
    expect((await runReq()).nextCalled).toBe(true);
    const third = await runReq();
    expect(third.nextCalled).toBe(false);
    expect(third.res.statusCode).toBe(429);
    expect(third.res.headers['Retry-After']).toBe('45');
    expect(mockRedis.eval).toHaveBeenCalledTimes(3);

    // Fallback to memory on Redis failure without throwing 500
    mockRedis.eval.mockRejectedValueOnce(new Error('Redis offline'));
    const fallbackRun = await runReq();
    expect(fallbackRun.nextCalled).toBe(true);
  });

  it('P1-5: guildService uses hgetall and invalidates auth:guilds:{userId}', async () => {
    const mockRedis = createMockRedis();
    mockRedis.hashes.set(
      'auth:guilds:u_gs',
      new Map([
        ['data', JSON.stringify([{ id: '123', name: 'G' }])],
        ['version', '1'],
        ['fetchedAt', String(Date.now())],
      ])
    );

    const svc = createGuildService(mockRedis);
    const cached = await svc.getCachedGuilds('u_gs');
    expect(cached?.guilds).toEqual([{ id: '123', name: 'G' }]);
    expect(mockRedis.hgetall).toHaveBeenCalledWith('auth:guilds:u_gs');

    await svc.invalidateUserGuildsCache('u_gs');
    expect(mockRedis.del).toHaveBeenCalledWith('auth:guilds:u_gs');
    expect(await svc.getCachedGuilds('u_gs')).toBeNull();
  });

  it('P1-8: StateStore fixes hash-tags, Lua pcall, tryDebitBalance SADD, telemetry UTC+TTLs, and quiz locking', async () => {
    const mockRedis = createMockRedis();
    const store = new StateStore(null, { redis: mockRedis });
    await store.ready;

    // 1. purgeStaleGameSessions scans {guild:*}:game:* and refunds parsed guildId
    mockRedis.store.set(
      '{guild:g_stale}:game:blackjack:msg_1',
      JSON.stringify({ status: 'active', userId: 'u_stale', bet: 100, currency: 'silver', createdAt: Date.now() - 999_999 })
    );
    await store.purgeStaleGameSessions(60_000);
    expect(mockRedis.keys).toHaveBeenCalledWith('{guild:*}:game:blackjack:*');
    expect(mockRedis.store.has('{guild:g_stale}:game:blackjack:msg_1')).toBe(false);

    // 2. addXp and getLeaderboard use {guild:id}:levels:_members
    await store.addXp('g_lvl', 'u_lvl', 50);
    expect(mockRedis.sets.get('{guild:g_lvl}:levels:_members')?.has('u_lvl')).toBe(true);
    const lb = await store.getLeaderboard('g_lvl');
    expect(lb[0]?.userId).toBe('u_lvl');

    // 3. tryDebitBalance fallback executes SADD + SET pipeline
    mockRedis.store.set('{guild:g_econ}:economy:u_econ', JSON.stringify({ silver: 200, gold: 0, diamond: 0 }));
    mockRedis.eval.mockImplementationOnce(async () => {
      throw new Error('NOSCRIPT');
    });
    const debited = await store.tryDebitBalance('g_econ', 'u_econ', 'silver', 50);
    expect(debited.ok).toBe(true);
    expect(debited.balance.silver).toBe(150);
    expect(mockRedis.sets.get('{guild:g_econ}:economy:_members')?.has('u_econ')).toBe(true);

    // 4. Lua scripts include pcall(cjson.decode, ...)
    expect(StateStore.DEBIT_LUA).toContain('pcall(cjson.decode');
    expect(StateStore.ADJUST_LUA).toContain('pcall(cjson.decode');
    expect(StateStore.SET_LUA).toContain('pcall(cjson.decode');
    expect(StateStore.CLAIM_DAILY_LUA).toContain('pcall(cjson.decode');

    // 5. recordTelemetryEvent includes EXPIRE TTLs and UTC hour
    await store.recordTelemetryEvent('g_tel', 'u_tel', 'ping', 'core');
    const lastPipeline = mockRedis.pipeline.mock.calls.at(-1)[0];
    expect(lastPipeline.some((cmd) => cmd[0] === 'EXPIRE')).toBe(true);
    const expectedUtcHour = `${String(new Date().getUTCHours()).padStart(2, '0')}:00`;
    const activeHoursCmd = lastPipeline.find((cmd) => cmd[0] === 'HINCRBY' && String(cmd[1]).endsWith(':active_hours'));
    expect(activeHoursCmd[2]).toBe(expectedUtcHour);
  });

  it('P1-6, P1-15 & P2-1: server caches Upstash stats with dynamic quotas, enforces CSRF on POST /auth/logout, validates audit-logs & counters, and supports ALLOW_DEV_AUTH in Split Mode', async () => {
    const mockRedis = createMockRedis();
    const sessionId = 'sess_p2';
    const hash = crypto
      .createHmac('sha256', process.env.SESSION_SECRET)
      .update(sessionId)
      .digest('base64')
      .replace(/=+$/, '');
    const cookie = `dsession=s%3A${sessionId}.${hash}`;
    mockRedis.store.set(
      `sess:${sessionId}`,
      JSON.stringify({
        cookie: { originalMaxAge: 3600000, expires: new Date(Date.now() + 3600000).toISOString(), httpOnly: true },
        user: { id: 'admin_1', username: 'Admin', accessToken: 'tok', expiresAt: Date.now() + 3600000 },
      })
    );
    mockRedis.hashes.set(
      'auth:guilds:admin_1',
      new Map([
        ['data', JSON.stringify([{ id: '987654321098765432', name: 'Test Guild', owner: true, permissions: '8' }])],
        ['version', '1'],
        ['fetchedAt', String(Date.now())],
      ])
    );

    process.env.UPSTASH_EMAIL = 'ops@example.com';
    process.env.UPSTASH_API_KEY = 'upstash_key';
    let upstashStatsCalls = 0;
    const realFetch = global.fetch;
    global.fetch = vi.fn(async (url, init) => {
      const sUrl = String(url);
      if (sUrl === 'https://api.upstash.com/v2/redis/databases') {
        return new Response(
          JSON.stringify([
            {
              database_id: 'db_1',
              endpoint: 'test.upstash.io',
              region: 'ap-southeast-1',
              database_type: 'payg',
              db_request_limit: 1_000_000,
              db_disk_threshold: 512 * 1024 * 1024,
              db_monthly_bandwidth_limit: 100,
              user_key_count: 12,
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (sUrl.startsWith('https://api.upstash.com/v2/redis/database/')) {
        return new Response(
          JSON.stringify({
            region: 'ap-southeast-1',
            database_type: 'payg',
            db_request_limit: 1_000_000,
            db_disk_threshold: 512 * 1024 * 1024,
            db_monthly_bandwidth_limit: 100,
            user_key_count: 12,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (sUrl === 'https://api.upstash.com/v2/redis/stats/db_1') {
        upstashStatsCalls++;
        return new Response(
          JSON.stringify({
            total_monthly_requests: 2000,
            total_monthly_read_requests: 1500,
            total_monthly_write_requests: 500,
            current_storage: 1024,
            dailyrequests: [{ y: 123 }],
            dailybandwidth: 2048,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return realFetch(url, init);
    });

    const configStore = new ConfigStore(null, mockRedis);
    await configStore.ready;
    const app = createServer({ configStore, stateStore: {}, redis: mockRedis });

    let serverInstance = null;
    try {
      await new Promise((resolve) => {
        serverInstance = app.listen(0, '127.0.0.1', resolve);
      });
      const baseUrl = `http://127.0.0.1:${serverInstance.address().port}`;

      // P1-6: First status fetches Upstash API, second hits 60s cache, dynamic quotas rendered
      const st1 = await (await fetch(`${baseUrl}/api/status`, { headers: { Cookie: cookie } })).json();
      const st2 = await (await fetch(`${baseUrl}/api/status`, { headers: { Cookie: cookie } })).json();
      expect(upstashStatsCalls).toBe(1);
      expect(st1.upstash.commands.formatted).toBe('2K / 1000k per month');
      expect(st1.upstash.storage.formatted).toContain('/ 512 MB');
      expect(st1.upstash.bandwidth.formatted).toContain('/ 100 GB');
      expect(st2.upstash.dailyCommands).toBe(123);

      // P2-1: audit-logs requires valid snowflake
      const badAudit = await fetch(`${baseUrl}/api/guilds/bad-id/audit-logs`, { headers: { Cookie: cookie } });
      expect(badAudit.status).toBe(400);

      // P2-1: malformed JSON counter string returns 400; valid counter in Split Mode returns 202 queued
      const csrfRes = await fetch(`${baseUrl}/api/csrf-token`, { headers: { Cookie: cookie } });
      const { csrfToken } = await csrfRes.json();

      const badCounter = await fetch(`${baseUrl}/api/guilds/987654321098765432/counters`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ counter: '{not-valid-json' }),
      });
      expect(badCounter.status).toBe(400);

      const goodCounter = await fetch(`${baseUrl}/api/guilds/987654321098765432/counters`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ counter: { type: 'members', channelNameTemplate: 'Members: {count}' } }),
      });
      expect(goodCounter.status).toBe(202);
      const gcBody = await goodCounter.json();
      expect(gcBody.queued).toBe(true);

      // P1-15: GET /auth/logout rejected (405); POST /auth/logout requires CSRF (403 -> 200)
      const getLogout = await fetch(`${baseUrl}/auth/logout`, { headers: { Cookie: cookie } });
      expect(getLogout.status).toBe(405);

      const postNoCsrf = await fetch(`${baseUrl}/auth/logout`, { method: 'POST', headers: { Cookie: cookie } });
      expect(postNoCsrf.status).toBe(403);

      const postWithCsrf = await fetch(`${baseUrl}/auth/logout`, {
        method: 'POST',
        headers: { Cookie: cookie, 'X-CSRF-Token': csrfToken },
      });
      expect(postWithCsrf.status).toBe(200);
    } finally {
      global.fetch = realFetch;
      if (serverInstance) await new Promise((resolve) => serverInstance.close(resolve));
    }

    // P1-15: ALLOW_DEV_AUTH in Split Mode does not throw
    delete process.env.DISCORD_CLIENT_ID;
    delete process.env.DISCORD_CLIENT_SECRET;
    delete process.env.DISCORD_REDIRECT_URI;
    process.env.ALLOW_DEV_AUTH = 'true';
    expect(() => createAuthRouter(mockRedis, null)).not.toThrow();
  });

  it('P2-1: UpstashClient skips retries on deterministic Redis errors, distributedLock sets leaseLost after TTL error window, and readJsonFile uses handle.readFile', async () => {
    const realFetch = global.fetch;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: 'WRONGTYPE Operation against wrong key' }), { status: 400 }));
    global.fetch = fetchMock;

    try {
      const client = new UpstashClient('https://example.upstash.io', 'tok');
      await expect(client.get('k1')).rejects.toThrow(/WRONGTYPE/);
      expect(fetchMock).toHaveBeenCalledTimes(1); // zero retries on deterministic error
    } finally {
      global.fetch = realFetch;
    }

    // distributedLock marks leaseLost when autoRenew failures outlast TTL
    const lockStore = new Map();
    const flakyRedis = {
      set: vi.fn(async (k, v) => { lockStore.set(k, v); return 'OK'; }),
      eval: vi.fn(async (script) => {
        if (script.includes('expire')) throw new Error('Upstash timeout');
        return 1;
      }),
    };
    await withRedisLock(
      flakyRedis,
      'lock:flaky',
      2,
      async (ctx) => {
        // Wait > ttlSec (2000ms) while renew throws every 1000ms
        await new Promise((r) => setTimeout(r, 2200));
        expect(flakyRedis.eval).toHaveBeenCalled();
        expect(ctx.isLeaseValid()).toBe(false);
        expect(() => ctx.assertLeaseValid()).toThrow(/Fencing violation/);
      },
      { autoRenew: true }
    );

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'safejson-p2-'));
    try {
      const fp = path.join(tmpDir, 'test.json');
      await fs.writeFile(fp, JSON.stringify({ hello: 'world' }), 'utf8');
      expect(await readJsonFile(fp)).toEqual({ hello: 'world' });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
