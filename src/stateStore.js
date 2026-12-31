/**
 * stateStore.js  (v2 — granular Redis keys)
 *
 * Redis key scheme (thay cho blob guild:{id}):
 *
 *   guild:index                            → Set<guildId>   (danh sách guild)
 *   guild:{guildId}:economy:{userId}       → JSON user economy
 *   guild:{guildId}:levels:{userId}        → JSON user xp/level
 *   guild:{guildId}:warnings:{userId}      → JSON array warnings
 *   guild:{guildId}:tickets:nextNumber     → string number (INCR-safe)
 *   guild:{guildId}:game:{type}:{msgId}    → JSON game session
 *   guild:{guildId}:lolAccount:{userId}    → JSON riot account
 *   guild:{guildId}:tftAccount:{userId}    → JSON riot account
 *
 * Lợi ích so với blob guild:{id}:
 *   ✅ Không load toàn bộ data guild cho mỗi thao tác
 *   ✅ Concurrent reads không block nhau
 *   ✅ Pipeline saveGuild không cần serialize toàn bộ object
 *   ✅ Upstash free tier: mỗi key nhỏ, ít bị hit 1MB limit
 *   ✅ Dễ debug (redis-cli KEYS "guild:123:economy:*")
 *
 * Backward compat:
 *   - Nếu Redis chưa có granular key → fallback đọc blob cũ guild:{guildId}
 *   - File JSON local vẫn hoạt động như cũ (không đổi format)
 */

import crypto from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createMutexPool } from './asyncMutex.js';
import { withRedisLock }   from './distributedLock.js';
import { readJsonFile }    from './safeJson.js';
import { createUpstashFromEnv } from './upstash.js';
import {
  PRUNE_COMPLETED_ECON_OPS_LUA,
  ATOMIC_GAME_REFUND_LUA,
  ATOMIC_GAME_DEBIT_TX_LUA,
  ATOMIC_ACTIVATE_GAME_SESSION_LUA,
  ATOMIC_IN_GAME_WAGER_SESSION_LUA,
  ATOMIC_REFUND_TX_LUA,
  CAD_LUA,
  DEBIT_LUA,
  ADJUST_LUA,
  TRANSFER_LUA,
  SET_LUA,
  CLAIM_DAILY_LUA,
  RECONCILE_NEW_KEY_LUA,
} from './storage/economyLuaScripts.js';
import {
  ECONOMY_SCHEMA_VERSION,
  MIGRATED_BACKUP_TTL_S,
  GAME_SESSION_TTL_S,
  GAME_SESSION_STALE_MS,
  GAME_REFUND_CLAIM_TTL_S,
  GAME_TX_STALE_MS,
  ECON_OPS_MAX_KEYS,
  MAX_ECONOMY_AMOUNT,
  ALLOWED_CURRENCIES,
  DEFAULT_ECONOMY_USER,
  DEFAULT_LEVELS_USER,
  sanitizePublicBalance,
} from './storage/economyConstants.js';
import { gameSessionMethods } from './storage/gameSessionStore.js';
import { economyMigrationMethods } from './storage/economyMigration.js';

// ── Day helpers (cho daily reward) ────────────────────────────────────────────

const dayMs = 24 * 60 * 60 * 1000;

function dayKeyForOffset(timestamp, utcOffsetMinutes) {
  return Math.floor((timestamp + utcOffsetMinutes * 60 * 1000) / dayMs);
}

function nextDayStartForOffset(dayKey, utcOffsetMinutes) {
  return (dayKey + 1) * dayMs - utcOffsetMinutes * 60 * 1000;
}

function getDayKey(utcOffsetMinutes = 0) {
  const now = new Date();
  const utc = now.getTime() + now.getTimezoneOffset() * 60000;
  const local = new Date(utc + utcOffsetMinutes * 60000);
  return local.toISOString().split('T')[0];
}

function getPreviousDayKey(utcOffsetMinutes = 0) {
  const now = new Date();
  const utc = now.getTime() + now.getTimezoneOffset() * 60000;
  const local = new Date(utc + utcOffsetMinutes * 60000 - 24 * 60 * 60 * 1000);
  return local.toISOString().split('T')[0];
}

export const DEFAULT_TELEMETRY_FLUSH_INTERVAL_MS = 60_000;
const TELEMETRY_MAX_BUFFERED_BUCKETS = 200;
const TELEMETRY_SEEN_EXPIRE_MAX = 5_000;

// ── StateStore ─────────────────────────────────────────────────────────────────

export class StateStore {
  static ECONOMY_SCHEMA_VERSION = ECONOMY_SCHEMA_VERSION;
  static MIGRATED_BACKUP_TTL_S = MIGRATED_BACKUP_TTL_S;

  constructor(filePath, options = {}) {
    const opts = (options && typeof options === 'object') ? options : {};
    const redis = opts.redis !== undefined ? opts.redis : (opts.get ? opts : null);
    this.filePath = filePath ? path.resolve(filePath) : path.resolve(process.cwd(), 'data', 'state.json');

    // Local mutex pools (single-process fallback)
    this._economyMutex    = createMutexPool();
    this._gameSessionMutex = createMutexPool();
    this._warningsMutex   = createMutexPool();
    this._lolMutex        = createMutexPool();
    this._ticketMutex     = createMutexPool();

    this._metrics = {
      gc: {
        runs: 0,
        failures: 0,
        lastRunAt: 0,
        lastDurationMs: 0,
        lastPrunedOps: 0,
        lastRetainedOps: 0,
        lastScannedUsers: 0,
        lastError: null
      },
      migration: {
        migratedUsers: 0,
        migratedGuildBlobs: 0,
        rollbacks: 0,
        failures: 0,
        lastError: null
      },
      transfer: {
        attempts: 0,
        idempotentReplays: 0,
        failures: 0,
        recoveryAttempts: 0,
        lastError: null
      }
    };

    this._redis = redis ?? createUpstashFromEnv();
    this._xpCooldownCache = new Map();
    this._telemetryFlushIntervalMs = opts.telemetryFlushIntervalMs !== undefined
      ? Math.max(0, Number(opts.telemetryFlushIntervalMs) || 0)
      : process.env.TELEMETRY_FLUSH_INTERVAL_MS !== undefined
        ? Math.max(0, Number(process.env.TELEMETRY_FLUSH_INTERVAL_MS) || 0)
        : process.env.NODE_ENV === 'test'
          ? 0
          : DEFAULT_TELEMETRY_FLUSH_INTERVAL_MS;
    this._telemetryBuffer = {
      guildDaily: new Map(),
      globalDaily: new Map(),
      globalMonthly: new Map(),
      activeHours: new Map(),
    };
    this._telemetrySeenExpireKeys = new Set();
    this._telemetryFlushTimer = null;

    if (this._redis) {
      this._useRedis = true;
      console.log('[StateStore] Using Upstash Redis (granular key scheme).');
      this.ready = Promise.resolve();
    } else {
      this._useRedis = false;
      console.log('[StateStore] Upstash not configured — using local JSON file.');
      this.cache = { guilds: {} };
      this._saveQueue = Promise.resolve();
      this.ready = this._loadFile();
    }
  }

  // ════════════════════════════════════════════════════════════════════════════
  // Redis key builders  (tất cả key đều có prefix rõ ràng)
  // ════════════════════════════════════════════════════════════════════════════

  _k = {
    guildIndex:        ()                          => `guild:index`,
    economy:           (gId, uId)                  => `{guild:${gId}}:economy:${uId}`,
    economyMembers:    (gId)                       => `{guild:${gId}}:economy:_members`,
    levels:            (gId, uId)                  => `{guild:${gId}}:levels:${uId}`,
    levelsMembers:     (gId)                       => `{guild:${gId}}:levels:_members`,
    levelsZset:        (gId)                       => `{guild:${gId}}:levels:_zset`,
    levelsZsetReady:   (gId)                       => `{guild:${gId}}:levels:_zset_ready`,
    warnings:          (gId, uId)                  => `{guild:${gId}}:warnings:${uId}`,
    ticketCounter:     (gId)                       => `{guild:${gId}}:tickets:nextNumber`,
    game:              (gId, type, msgId)           => `{guild:${gId}}:game:${type}:${msgId}`,
    taixiuHistory:     (gId)                        => `{guild:${gId}}:taixiu:history`,
    gameRefundClaim:   (gId, type, msgId, uId)      => `{guild:${gId}}:game_refund:${type}:${msgId}:${uId}`,
    gameTx:            (gId, opId)                  => `{guild:${gId}}:game_tx:${opId}`,
    lolAccount:        (gId, uId)                  => `{guild:${gId}}:lolAccount:${uId}`,
    tftAccount:        (gId, uId)                  => `{guild:${gId}}:tftAccount:${uId}`,
    musicQueue:        (gId)                       => `{guild:${gId}}:music:queue`,
    economySchemaState: ()                         => `economy:schema_state`,
    economyGcCursor:   ()                          => `economy:gc_cursor`,
    // Compat: blob key cũ (đọc migrate, không ghi)
    legacyGuild:       (gId)                       => `guild:${gId}`,
  };

  // ── Redis helpers ────────────────────────────────────────────────────────────

  async _rGet(key) {
    const raw = await this._redis.get(key);
    return raw == null ? null : JSON.parse(raw);
  }

  async _rSet(key, value) {
    await this._redis.set(key, JSON.stringify(value));
  }

  async _rDel(key) {
    await this._redis.del(key);
  }

  /** Đăng ký guildId vào index (idempotent). */
  async _registerGuild(guildId) {
    await this._redis.sadd(this._k.guildIndex(), guildId);
  }

  async _listGuildIds() {
    return (await this._redis.smembers(this._k.guildIndex())) ?? [];
  }

  async _scanKeys(pattern, { count = 200, maxIterations = 5000 } = {}) {
    if (!this._redis) return [];
    if (typeof this._redis.scanKeys === 'function') {
      return (await this._redis.scanKeys(pattern, { count, maxIterations })) ?? [];
    }
    if (typeof this._redis.scan === 'function') {
      const found = new Set();
      let cursor = '0';
      let iterations = 0;
      do {
        const res = await this._redis.scan(cursor, { match: pattern, count });
        iterations += 1;
        const nextCursor = Array.isArray(res) ? String(res[0] ?? '0') : '0';
        const batch = Array.isArray(res) && Array.isArray(res[1]) ? res[1] : [];
        for (const k of batch) {
          if (k != null) found.add(String(k));
        }
        cursor = nextCursor;
      } while (cursor !== '0' && iterations < maxIterations);
      return Array.from(found);
    }
    if (typeof this._redis.keys === 'function') {
      return (await this._redis.keys(pattern)) ?? [];
    }
    return [];
  }

  async _mgetChunked(keys, chunkSize = 100) {
    if (!Array.isArray(keys) || keys.length === 0) return [];
    if (!this._redis) return keys.map(() => null);
    if (typeof this._redis.mget === 'function') {
      const out = [];
      for (let i = 0; i < keys.length; i += chunkSize) {
        const slice = keys.slice(i, i + chunkSize);
        const res = await this._redis.mget(...slice);
        if (Array.isArray(res)) {
          for (let j = 0; j < slice.length; j += 1) {
            out.push(res[j] ?? null);
          }
        } else {
          for (let j = 0; j < slice.length; j += 1) out.push(null);
        }
      }
      return out;
    }
    // Fallback for mocks without mget: bounded concurrency (10)
    const out = new Array(keys.length).fill(null);
    const concurrency = 10;
    for (let i = 0; i < keys.length; i += concurrency) {
      const slice = keys.slice(i, i + concurrency);
      const res = await Promise.all(slice.map((k) => this._redis.get(k).catch(() => null)));
      for (let j = 0; j < slice.length; j += 1) {
        out[i + j] = res[j] ?? null;
      }
    }
    return out;
  }

  _setXpCooldownEntry(cacheKey, entry) {
    if (!this._xpCooldownCache) this._xpCooldownCache = new Map();
    if (this._xpCooldownCache.size >= 20_000 && !this._xpCooldownCache.has(cacheKey)) {
      const oldestKey = this._xpCooldownCache.keys().next().value;
      if (oldestKey !== undefined) this._xpCooldownCache.delete(oldestKey);
    }
    this._xpCooldownCache.set(cacheKey, entry);
  }

  // ── Migration, Game Sessions & Economy GC composed via prototype ──────────

  // ════════════════════════════════════════════════════════════════════════════
  // File fallback (local dev / không có Redis)
  // ════════════════════════════════════════════════════════════════════════════

  async _loadFile() {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const loaded = await readJsonFile(this.filePath);
      this.cache = (loaded && typeof loaded === 'object') ? loaded : { guilds: {} };
      this.cache.guilds ??= {};
      this.cache.quizDaily ??= {};
      this.cache.telemetryGlobal ??= {};
    } catch (error) {
      if (error.code !== 'ENOENT') {
        if (/exceeds maximum size/i.test(String(error.message || ''))) {
          // Never silently wipe an oversized state file!
          throw error;
        }
        const backupPath = `${this.filePath}.corrupt.${Date.now()}.bak`;
        await rename(this.filePath, backupPath).catch(() => null);
        console.warn(`[StateStore] Could not read state file (backed up to ${backupPath}). Starting fresh. ${error.message}`);
      }
      this.cache = { guilds: {}, quizDaily: {}, telemetryGlobal: {} };
      await this._writeToDisk();
    }
  }

  async _writeToDisk() {
    const tmp = `${this.filePath}.tmp`;
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(tmp, `${JSON.stringify(this.cache, null, 2)}\n`, 'utf8');
    await rename(tmp, this.filePath);
  }

  _save() {
    if (this._useRedis) return Promise.resolve();
    this._saveQueue = this._saveQueue
      .then(() => this._writeToDisk())
      .catch(err => console.error('[StateStore] Save error:', err));
    return this._saveQueue;
  }

  _saveStrict() {
    if (this._useRedis) return Promise.resolve();
    const run = this._saveQueue
      .catch(() => null)
      .then(() => this._writeToDisk());
    this._saveQueue = run.catch(err => console.error('[StateStore] Save error:', err));
    return run;
  }

  // File: lấy guild object (unchanged từ v1)
  async _fileGetGuild(guildId) {
    await this.ready;
    this.cache.guilds[guildId] ??= {};
    const g = this.cache.guilds[guildId];
    g.warnings    ??= {};
    g.levels      ??= {};
    g.tickets     ??= { nextNumber: 1 };
    g.economy     ??= { users: {} };
    g.economy.users ??= {};
    g.gameSessions ??= { blackjack: {}, poker: {} };
    g.gameSessions.blackjack ??= {};
    g.gameSessions.poker     ??= {};
    g.refundedGameSessions ??= {};
    g.gameTransactions ??= {};
    g.lolAccounts ??= {};
    g.tftAccounts ??= {};
    g.quizPoints  ??= {};
    g.duolingo    ??= { stats: {}, history: {} };
    g.duolingo.stats   ??= {};
    g.duolingo.history ??= {};
    g.telemetry   ??= {};
    return g;
  }

  // ════════════════════════════════════════════════════════════════════════════
  // Lock helpers
  // ════════════════════════════════════════════════════════════════════════════

  async _withEconomyLock(guildId, userId, fn) {
    const lockKey = `lock:economy:${guildId}:${userId}`;
    if (this._useRedis) return withRedisLock(this._redis, lockKey, 15, fn);
    return this._economyMutex(lockKey, fn);
  }

  async withGameSessionLock(guildId, gameType, messageId, fn) {
    const lockKey = `lock:game:${gameType}:${guildId}:${messageId}`;
    if (this._useRedis) return withRedisLock(this._redis, lockKey, 30, fn);
    return this._gameSessionMutex(lockKey, fn);
  }

  async _withWarningsLock(guildId, userId, fn) {
    const lockKey = `lock:warnings:${guildId}:${userId}`;
    if (this._useRedis) return withRedisLock(this._redis, lockKey, 15, fn);
    return this._warningsMutex(lockKey, fn);
  }

  async _withTicketLock(guildId, fn) {
    const lockKey = `lock:ticket:${guildId}`;
    if (this._useRedis) return withRedisLock(this._redis, lockKey, 15, fn);
    return this._ticketMutex(guildId, fn);
  }

  async _withUserLock(scope, guildId, userId, fn) {
    const lockKey = `lock:${scope}:${guildId}:${userId}`;
    if (this._useRedis) return withRedisLock(this._redis, lockKey, 15, fn);
    return this._lolMutex(lockKey, fn);
  }

  // ════════════════════════════════════════════════════════════════════════════
  // Game Sessions
  // ════════════════════════════════════════════════════════════════════════════

  // ── Game Sessions & Economy Migration Static API ─────────────────────────────

  static GAME_SESSION_TTL_S = GAME_SESSION_TTL_S;
  static GAME_SESSION_STALE_MS = GAME_SESSION_STALE_MS;
  static GAME_REFUND_CLAIM_TTL_S = GAME_REFUND_CLAIM_TTL_S;
  static GAME_TX_STALE_MS = GAME_TX_STALE_MS;
  static ECON_OPS_MAX_KEYS = ECON_OPS_MAX_KEYS;

  static _sanitizePublicBalance = sanitizePublicBalance;

  static PRUNE_COMPLETED_ECON_OPS_LUA = PRUNE_COMPLETED_ECON_OPS_LUA;
  static ATOMIC_GAME_REFUND_LUA = ATOMIC_GAME_REFUND_LUA;
  static ATOMIC_GAME_DEBIT_TX_LUA = ATOMIC_GAME_DEBIT_TX_LUA;
  static ATOMIC_ACTIVATE_GAME_SESSION_LUA = ATOMIC_ACTIVATE_GAME_SESSION_LUA;
  static ATOMIC_IN_GAME_WAGER_SESSION_LUA = ATOMIC_IN_GAME_WAGER_SESSION_LUA;
  static ATOMIC_REFUND_TX_LUA = ATOMIC_REFUND_TX_LUA;
  static CAD_LUA = CAD_LUA;

  // ════════════════════════════════════════════════════════════════════════════
  // Economy
  // ════════════════════════════════════════════════════════════════════════════

  async getBalance(guildId, userId) {
    if (this._useRedis) {
      const user = await this._redisGetEconUser(guildId, userId);
      return StateStore._sanitizePublicBalance(user);
    }
    const guild = await this._fileGetGuild(guildId);
    guild.economy.users[userId] ??= DEFAULT_ECONOMY_USER();
    return StateStore._sanitizePublicBalance(guild.economy.users[userId]);
  }

  static DEBIT_LUA = DEBIT_LUA;

  static ADJUST_LUA = ADJUST_LUA;

  static RECONCILE_NEW_KEY_LUA = RECONCILE_NEW_KEY_LUA;

  async adjustBalance(guildId, userId, currency, amount, options = {}) {
    if (!ALLOWED_CURRENCIES.has(currency)) {
      throw new Error(`Invalid currency: ${currency}`);
    }
    const numAmount = Number(amount);
    if (!Number.isSafeInteger(numAmount) || Math.abs(numAmount) > MAX_ECONOMY_AMOUNT) {
      throw new Error(`INVALID_AMOUNT: adjustBalance must be a safe integer within ±${MAX_ECONOMY_AMOUNT}`);
    }
    await this._assertEconomyWriteAllowed();
    if (this._useRedis) {
      await this._registerGuild(guildId);
      await this._ensureEconUserKeyMigrated(guildId, userId);
      const memberIndexKey = this._k.economyMembers(guildId);
      const userKey = this._k.economy(guildId, userId);
      const opId = options?.opId ? String(options.opId) : crypto.randomUUID();
      if (typeof this._redis.eval === 'function') {
        let rawRes;
        try {
          rawRes = await this._redis.eval(
            StateStore.ADJUST_LUA,
            2,
            userKey,
            memberIndexKey,
            currency,
            String(amount),
            userId,
            opId,
            String(Date.now())
          );
        } catch (luaErr) {
          const msg = String(luaErr?.message ?? '');
          const isDeterministicUnsupported = /\b(?:NOSCRIPT|unknown command)\b/i.test(msg);
          if (!isDeterministicUnsupported) {
            throw luaErr;
          }
          rawRes = undefined;
        }
        if (rawRes !== undefined) {
          const parsed = typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
          if (parsed?.error === 'INVALID_AMOUNT') {
            throw new Error(`Invalid adjustBalance amount: ${amount}`);
          }
          if (parsed) return StateStore._sanitizePublicBalance(parsed);
          throw new Error('Invalid response from ADJUST_LUA');
        }
      }
    }

    return this._withEconomyLock(guildId, userId, async () => {
      if (this._useRedis) {
        await this._registerGuild(guildId);
        const memberIndexKey = this._k.economyMembers(guildId);
        const user = await this._redisGetEconUser(guildId, userId);
        user[currency] = Math.max(0, Math.floor((user[currency] ?? 0) + amount));
        await this._redis.pipeline([
          ['SADD', memberIndexKey, userId],
          ['SET', this._k.economy(guildId, userId), JSON.stringify(user)],
        ]);
        return StateStore._sanitizePublicBalance(user);
      }
      const guild = await this._fileGetGuild(guildId);
      guild.economy.users[userId] ??= DEFAULT_ECONOMY_USER();
      const user = guild.economy.users[userId];
      user[currency] = Math.max(0, Math.floor((user[currency] ?? 0) + amount));
      await this._save();
      return StateStore._sanitizePublicBalance(user);
    });
  }

  async tryDebitBalance(guildId, userId, currency, amount, options = {}) {
    const debit = Math.floor(amount);
    if (!ALLOWED_CURRENCIES.has(currency) || !Number.isSafeInteger(debit) || debit <= 0 || debit > MAX_ECONOMY_AMOUNT) {
      return { ok: false, balance: await this.getBalance(guildId, userId) };
    }
    await this._assertEconomyWriteAllowed();

    if (this._useRedis) {
      await this._registerGuild(guildId);
      await this._ensureEconUserKeyMigrated(guildId, userId);
      const memberIndexKey = this._k.economyMembers(guildId);
      const userKey = this._k.economy(guildId, userId);
      const opId = options?.opId ? String(options.opId) : crypto.randomUUID();
      if (typeof this._redis.eval === 'function') {
        let rawRes;
        try {
          rawRes = await this._redis.eval(
            StateStore.DEBIT_LUA,
            2,
            userKey,
            memberIndexKey,
            currency,
            String(debit),
            userId,
            opId,
            String(Date.now())
          );
        } catch (luaErr) {
          const msg = String(luaErr?.message ?? '');
          const isDeterministicUnsupported = /\b(?:NOSCRIPT|unknown command)\b/i.test(msg);
          if (!isDeterministicUnsupported) {
            throw luaErr;
          }
          rawRes = undefined;
        }
        if (rawRes !== undefined) {
          const parsed = typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
          if (parsed && typeof parsed.ok === 'boolean') {
            return { ok: parsed.ok, balance: StateStore._sanitizePublicBalance(parsed.user) };
          }
          throw new Error('Invalid response from DEBIT_LUA');
        }
      }
    }

    return this._withEconomyLock(guildId, userId, async () => {
      if (this._useRedis) {
        await this._registerGuild(guildId);
        const memberIndexKey = this._k.economyMembers(guildId);
        const user = await this._redisGetEconUser(guildId, userId);
        const current = user[currency] ?? 0;
        if (current < debit) return { ok: false, balance: StateStore._sanitizePublicBalance(user) };
        user[currency] = Math.max(0, Math.floor(current - debit));
        await this._redis.pipeline([
          ['SADD', memberIndexKey, userId],
          ['SET', this._k.economy(guildId, userId), JSON.stringify(user)],
        ]);
        return { ok: true, balance: StateStore._sanitizePublicBalance(user) };
      }
      const guild = await this._fileGetGuild(guildId);
      guild.economy.users[userId] ??= DEFAULT_ECONOMY_USER();
      const user = guild.economy.users[userId];
      const current = user[currency] ?? 0;
      if (current < debit) return { ok: false, balance: StateStore._sanitizePublicBalance(user) };
      user[currency] = Math.max(0, Math.floor(current - debit));
      await this._save();
      return { ok: true, balance: StateStore._sanitizePublicBalance(user) };
    });
  }

  static TRANSFER_LUA = TRANSFER_LUA;

  async transferBalance(guildId, fromUserId, toUserId, currency, amount, options = {}) {
    const val = Math.floor(Number(amount));
    if (!ALLOWED_CURRENCIES.has(currency)) {
      return { ok: false, error: 'INVALID_CURRENCY' };
    }
    if (!Number.isSafeInteger(val) || val <= 0 || val > MAX_ECONOMY_AMOUNT) {
      return { ok: false, error: 'INVALID_AMOUNT' };
    }
    if (fromUserId === toUserId) {
      return { ok: false, error: 'SELF_TRANSFER' };
    }

    await this._assertEconomyWriteAllowed();
    this._metrics.transfer.attempts += 1;
    const opId = options?.opId ? String(options.opId) : crypto.randomUUID();
    const now = Date.now();

    if (this._useRedis) {
      await this._registerGuild(guildId);
      await this._ensureEconUserKeyMigrated(guildId, fromUserId);
      await this._ensureEconUserKeyMigrated(guildId, toUserId);
      const memberIndexKey = this._k.economyMembers(guildId);
      const fromKey = this._k.economy(guildId, fromUserId);
      const toKey = this._k.economy(guildId, toUserId);

      if (typeof this._redis.eval === 'function') {
        let rawRes;
        try {
          rawRes = await this._redis.eval(
            StateStore.TRANSFER_LUA,
            3,
            fromKey,
            toKey,
            memberIndexKey,
            currency,
            String(val),
            fromUserId,
            toUserId,
            opId,
            String(now)
          );
        } catch (luaErr) {
          const msg = String(luaErr?.message ?? '');
          const isDeterministicUnsupported = /\b(?:NOSCRIPT|unknown command)\b/i.test(msg);
          if (!isDeterministicUnsupported) {
            // NEVER fall back to non-atomic writes on network timeout / OOM / runtime errors!
            this._metrics.transfer.failures += 1;
            this._metrics.transfer.lastError = msg;
            throw luaErr;
          }
          rawRes = 1;
        }

        if (rawRes !== 1 && rawRes !== true) {
          const parsed = typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
          if (!parsed || typeof parsed !== 'object' || typeof parsed.ok !== 'boolean') {
            this._metrics.transfer.failures += 1;
            throw new Error('Invalid response from TRANSFER_LUA');
          }
          if (!parsed.ok) {
            if (parsed.error === 'CRITICAL_ROLLBACK_FAILED') {
              console.error(`[stateStore] CRITICAL AUDIT: Compensation rollback failed between ${fromUserId} and ${toUserId} in guild ${guildId}:`, parsed);
            }
            if (!['INSUFFICIENT_FUNDS', 'INVALID_AMOUNT', 'SELF_TRANSFER'].includes(parsed.error)) {
              this._metrics.transfer.failures += 1;
              this._metrics.transfer.lastError = parsed.error || 'UNKNOWN';
            }
          } else if (parsed.alreadyApplied) {
            this._metrics.transfer.idempotentReplays += 1;
          }
          if (parsed.fromBalance) parsed.fromBalance = StateStore._sanitizePublicBalance(parsed.fromBalance);
          if (parsed.toBalance) parsed.toBalance = StateStore._sanitizePublicBalance(parsed.toBalance);
          if (parsed.balance) parsed.balance = StateStore._sanitizePublicBalance(parsed.balance);
          return parsed;
        }
      }
    }

    // Deterministic local file mode or non-Lua unit-test stub ONLY
    const [firstId, secondId] = [fromUserId, toUserId].sort();
    return this._withEconomyLock(guildId, firstId, () => {
      return this._withEconomyLock(guildId, secondId, async () => {
        const outOpKey = `tx_out:${opId}`;
        const inOpKey = `tx_in:${opId}`;

        if (this._useRedis) {
          const fromUser = await this._redisGetEconUser(guildId, fromUserId);
          const toUser = await this._redisGetEconUser(guildId, toUserId);
          if (fromUser?._ops?.[outOpKey] && toUser?._ops?.[inOpKey]) {
            this._metrics.transfer.idempotentReplays += 1;
            return {
              ok: true,
              alreadyApplied: true,
              fromBalance: StateStore._sanitizePublicBalance(fromUser),
              toBalance: StateStore._sanitizePublicBalance(toUser)
            };
          }
          const currentFrom = fromUser[currency] ?? 0;
          if (currentFrom < val) return { ok: false, error: 'INSUFFICIENT_FUNDS', balance: StateStore._sanitizePublicBalance(fromUser) };
          fromUser[currency] = Math.max(0, Math.floor(currentFrom - val));
          toUser[currency] = Math.max(0, Math.floor((toUser[currency] ?? 0) + val));
          fromUser._ops = { ...(fromUser._ops ?? {}), [outOpKey]: { d: -val, c: currency, t: now, to: toUserId } };
          toUser._ops = { ...(toUser._ops ?? {}), [inOpKey]: { d: val, c: currency, t: now, from: fromUserId } };
          const memberIndexKey = this._k.economyMembers(guildId);
          await this._redis.pipeline([
            ['MSET', this._k.economy(guildId, fromUserId), JSON.stringify(fromUser), this._k.economy(guildId, toUserId), JSON.stringify(toUser)],
            ['SADD', memberIndexKey, fromUserId],
            ['SADD', memberIndexKey, toUserId]
          ]);
          return {
            ok: true,
            alreadyApplied: false,
            fromBalance: StateStore._sanitizePublicBalance(fromUser),
            toBalance: StateStore._sanitizePublicBalance(toUser)
          };
        }

        const guild = await this._fileGetGuild(guildId);
        guild.economy.users[fromUserId] ??= DEFAULT_ECONOMY_USER();
        guild.economy.users[toUserId]   ??= DEFAULT_ECONOMY_USER();
        const fromUser = guild.economy.users[fromUserId];
        const toUser = guild.economy.users[toUserId];
        if (fromUser?._ops?.[outOpKey] && toUser?._ops?.[inOpKey]) {
          this._metrics.transfer.idempotentReplays += 1;
          return {
            ok: true,
            alreadyApplied: true,
            fromBalance: StateStore._sanitizePublicBalance(fromUser),
            toBalance: StateStore._sanitizePublicBalance(toUser)
          };
        }
        const currentFrom = fromUser[currency] ?? 0;
        if (currentFrom < val) return { ok: false, error: 'INSUFFICIENT_FUNDS', balance: StateStore._sanitizePublicBalance(fromUser) };
        const prevFrom = structuredClone(fromUser);
        const prevTo = structuredClone(toUser);
        fromUser[currency] = Math.max(0, Math.floor(currentFrom - val));
        toUser[currency] = Math.max(0, Math.floor((toUser[currency] ?? 0) + val));
        fromUser._ops = { ...(fromUser._ops ?? {}), [outOpKey]: { d: -val, c: currency, t: now, to: toUserId } };
        toUser._ops = { ...(toUser._ops ?? {}), [inOpKey]: { d: val, c: currency, t: now, from: fromUserId } };
        try {
          await this._saveStrict();
        } catch (err) {
          guild.economy.users[fromUserId] = prevFrom;
          guild.economy.users[toUserId] = prevTo;
          this._metrics.transfer.failures += 1;
          throw err;
        }
        return {
          ok: true,
          alreadyApplied: false,
          fromBalance: StateStore._sanitizePublicBalance(fromUser),
          toBalance: StateStore._sanitizePublicBalance(toUser)
        };
      });
    });
  }

  static SET_LUA = SET_LUA;

  static CLAIM_DAILY_LUA = CLAIM_DAILY_LUA;

  async setBalance(guildId, userId, currency, amount) {
    if (!ALLOWED_CURRENCIES.has(currency)) {
      throw new Error(`Invalid currency: ${currency}`);
    }
    const rawVal = Number(amount);
    if (!Number.isSafeInteger(rawVal) || rawVal < 0 || rawVal > MAX_ECONOMY_AMOUNT) {
      throw new Error(`INVALID_AMOUNT: setBalance must be a safe integer between 0 and ${MAX_ECONOMY_AMOUNT}`);
    }
    const val = rawVal;
    await this._assertEconomyWriteAllowed();

    if (this._useRedis) {
      await this._registerGuild(guildId);
      await this._ensureEconUserKeyMigrated(guildId, userId);
      const memberIndexKey = this._k.economyMembers(guildId);
      const userKey = this._k.economy(guildId, userId);
      if (typeof this._redis.eval === 'function') {
        let rawRes;
        try {
          rawRes = await this._redis.eval(
            StateStore.SET_LUA,
            2,
            userKey,
            memberIndexKey,
            currency,
            String(val),
            userId
          );
        } catch (luaErr) {
          const msg = String(luaErr?.message ?? '');
          const isDeterministicUnsupported = /\b(?:NOSCRIPT|unknown command)\b/i.test(msg);
          if (!isDeterministicUnsupported) {
            throw luaErr;
          }
          rawRes = undefined;
        }
        if (rawRes !== undefined) {
          const parsed = typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
          if (parsed) return StateStore._sanitizePublicBalance(parsed);
          throw new Error('Invalid response from SET_LUA');
        }
      }
    }

    return this._withEconomyLock(guildId, userId, async () => {
      if (this._useRedis) {
        await this._registerGuild(guildId);
        const memberIndexKey = this._k.economyMembers(guildId);
        const user = await this._redisGetEconUser(guildId, userId);
        user[currency] = val;
        await this._redis.pipeline([
          ['SADD', memberIndexKey, userId],
          ['SET', this._k.economy(guildId, userId), JSON.stringify(user)],
        ]);
        return StateStore._sanitizePublicBalance(user);
      }
      const guild = await this._fileGetGuild(guildId);
      guild.economy.users[userId] ??= DEFAULT_ECONOMY_USER();
      const user = guild.economy.users[userId];
      user[currency] = val;
      await this._save();
      return StateStore._sanitizePublicBalance(user);
    });
  }

  async claimDaily(guildId, userId, rewards, options = {}) {
    await this._assertEconomyWriteAllowed();
    const utcOffsetMinutes = Number.isFinite(options.utcOffsetMinutes)
      ? options.utcOffsetMinutes : 420;
    const now      = Date.now();
    const todayKey = dayKeyForOffset(now, utcOffsetMinutes);
    const nextAt   = nextDayStartForOffset(todayKey, utcOffsetMinutes);

    if (this._useRedis) {
      await this._registerGuild(guildId);
      await this._ensureEconUserKeyMigrated(guildId, userId);
      const memberIndexKey = this._k.economyMembers(guildId);
      const userKey = this._k.economy(guildId, userId);
      if (typeof this._redis.eval === 'function') {
        let rawRes;
        try {
          rawRes = await this._redis.eval(
            StateStore.CLAIM_DAILY_LUA,
            2,
            userKey,
            memberIndexKey,
            String(todayKey),
            String(now),
            String(rewards.silver ?? 0),
            String(rewards.gold ?? 0),
            String(rewards.diamond ?? 0),
            userId
          );
        } catch (luaErr) {
          const msg = String(luaErr?.message ?? '');
          const isDeterministicUnsupported = /\b(?:NOSCRIPT|unknown command)\b/i.test(msg);
          if (!isDeterministicUnsupported) {
            throw luaErr;
          }
          rawRes = undefined;
        }
        if (rawRes !== undefined) {
          const parsed = typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
          if (parsed && typeof parsed.claimed === 'boolean') {
            return { claimed: parsed.claimed, nextAt, balance: StateStore._sanitizePublicBalance(parsed.user) };
          }
          throw new Error('Invalid response from CLAIM_DAILY_LUA');
        }
      }
    }

    return this._withEconomyLock(guildId, userId, async () => {
      if (this._useRedis) {
        await this._registerGuild(guildId);
        const memberIndexKey = this._k.economyMembers(guildId);
        const user = await this._redisGetEconUser(guildId, userId);
        if (user.lastDailyDay === todayKey) {
          return { claimed: false, nextAt, balance: StateStore._sanitizePublicBalance(user) };
        }
        user.silver     += rewards.silver  ?? 0;
        user.gold       += rewards.gold    ?? 0;
        user.diamond    += rewards.diamond ?? 0;
        user.lastDailyAt  = now;
        user.lastDailyDay = todayKey;
        await this._redis.pipeline([
          ['SADD', memberIndexKey, userId],
          ['SET', this._k.economy(guildId, userId), JSON.stringify(user)],
        ]);
        return { claimed: true, nextAt, balance: StateStore._sanitizePublicBalance(user) };
      }
      const guild = await this._fileGetGuild(guildId);
      guild.economy.users[userId] ??= DEFAULT_ECONOMY_USER();
      const user = guild.economy.users[userId];
      if (user.lastDailyDay === todayKey) {
        return { claimed: false, nextAt, balance: StateStore._sanitizePublicBalance(user) };
      }
      user.silver     += rewards.silver  ?? 0;
      user.gold       += rewards.gold    ?? 0;
      user.diamond    += rewards.diamond ?? 0;
      user.lastDailyAt  = now;
      user.lastDailyDay = todayKey;
      await this._save();
      return { claimed: true, nextAt, balance: StateStore._sanitizePublicBalance(user) };
    });
  }

  async getEconomyLeaderboard(guildId, currency, limit = 10) {
    if (!this._useRedis) {
      const guild = await this._fileGetGuild(guildId);
      return Object.entries(guild.economy.users)
        .map(([userId, data]) => ({ userId, amount: data[currency] ?? 0 }))
        .filter(e => e.amount > 0)
        .sort((a, b) => b.amount - a.amount)
        .slice(0, limit);
    }

    // Ensure any unmigrated guild-level legacy blob (including inactive users) is migrated before reading leaderboard
    const legacyBlob = await this._redis.get(this._k.legacyGuild(guildId)).catch(() => null);
    if (legacyBlob != null) {
      await this._migrateGuildBlob(guildId);
    }

    // Redis: dùng guild member index + chunked MGET
    const memberIndexKey = this._k.economyMembers(guildId);
    let memberIds = (await this._redis.smembers(memberIndexKey)) ?? [];
    const legacyMemberKey = `guild:${guildId}:economy:_members`;
    const legacyMemberIds = (await this._redis.smembers(legacyMemberKey)) ?? [];
    if (legacyMemberIds.length) {
      await this._redis.sadd(memberIndexKey, ...legacyMemberIds).catch(() => null);
      await this._redis.del(legacyMemberKey).catch(() => null);
      memberIds = Array.from(new Set([...memberIds, ...legacyMemberIds]));
    }

    const raws = await this._mgetChunked(memberIds.map((userId) => this._k.economy(guildId, userId)));
    const entries = await Promise.all(
      memberIds.map(async (userId, idx) => {
        const raw = raws[idx];
        if (raw != null) {
          try {
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (parsed && typeof parsed === 'object') {
              return { userId, amount: Number(parsed[currency] ?? 0) || 0 };
            }
          } catch { /* fall through to migration reader */ }
        }
        const user = await this._redisGetEconUser(guildId, userId);
        return { userId, amount: user[currency] ?? 0 };
      })
    );

    return entries
      .filter(e => e.amount > 0)
      .sort((a, b) => b.amount - a.amount)
      .slice(0, limit);
  }

  // Ghi economy và đăng ký userId vào member index của guild
  async _redisSetEconUserWithIndex(guildId, userId, user) {
    const memberIndexKey = this._k.economyMembers(guildId);
    await this._redis.pipeline([
      ['SADD', `guild:index`, guildId],
      ['SADD', memberIndexKey, userId],
      ['SET', this._k.economy(guildId, userId), JSON.stringify(user)],
    ]);
  }

  // ════════════════════════════════════════════════════════════════════════════
  // Warnings
  // ════════════════════════════════════════════════════════════════════════════

  async addWarning(guildId, userId, moderatorId, reason) {
    return this._withWarningsLock(guildId, userId, async () => {
      const warning = {
        id: `${Date.now()}`,
        moderatorId,
        reason,
        createdAt: new Date().toISOString(),
      };

      if (this._useRedis) {
        await this._registerGuild(guildId);
        const list = (await this._rGet(this._k.warnings(guildId, userId))) ?? [];
        list.push(warning);
        await this._rSet(this._k.warnings(guildId, userId), list);
        return warning;
      }

      const guild = await this._fileGetGuild(guildId);
      guild.warnings[userId] ??= [];
      guild.warnings[userId].push(warning);
      await this._save();
      return warning;
    });
  }

  async getWarnings(guildId, userId) {
    if (this._useRedis) {
      return (await this._rGet(this._k.warnings(guildId, userId))) ?? [];
    }
    const guild = await this._fileGetGuild(guildId);
    return guild.warnings[userId] ?? [];
  }

  async clearWarnings(guildId, userId) {
    return this._withWarningsLock(guildId, userId, async () => {
      if (this._useRedis) {
        const list = (await this._rGet(this._k.warnings(guildId, userId))) ?? [];
        await this._rDel(this._k.warnings(guildId, userId));
        return list.length;
      }
      const guild = await this._fileGetGuild(guildId);
      const count = guild.warnings[userId]?.length ?? 0;
      guild.warnings[userId] = [];
      await this._save();
      return count;
    });
  }

  // ════════════════════════════════════════════════════════════════════════════
  // Levels / XP
  // ════════════════════════════════════════════════════════════════════════════

  async addXp(guildId, userId, amount, xpBase = 100, xpExponent = 2.0) {
    const now = Date.now();
    const base = xpBase > 0 ? xpBase : 100;
    const exponent = xpExponent > 0 ? xpExponent : 2.0;
    const cooldownKey = `${guildId}:${userId}`;
    const cached = this._xpCooldownCache?.get(cooldownKey);
    if (cached && now >= cached.lastMessageAt && (now - cached.lastMessageAt) < 60_000) {
      const level = Math.max(cached.level, Math.floor(Math.pow(cached.xp / base, 1 / exponent)));
      return { xp: cached.xp, level, lastMessageAt: cached.lastMessageAt, changed: false, leveledUp: false };
    }

    return this._withUserLock('levels', guildId, userId, async () => {
      const lockNow = Date.now();

      if (this._useRedis) {
        const memberIndexKey = this._k.levelsMembers(guildId);
        const zsetKey = this._k.levelsZset(guildId);
        const key  = this._k.levels(guildId, userId);
        let current = (await this._rGet(key)) ?? DEFAULT_LEVELS_USER();
        if (lockNow - current.lastMessageAt < 60_000) {
          this._setXpCooldownEntry(cooldownKey, {
            lastMessageAt: current.lastMessageAt,
            xp: current.xp,
            level: current.level,
          });
          return { ...current, changed: false, leveledUp: false };
        }
        current.lastMessageAt = lockNow;
        current.xp += amount;
        const nextLevel = Math.floor(Math.pow(current.xp / base, 1 / exponent));
        const leveledUp = nextLevel > current.level;
        current.level = Math.max(current.level, nextLevel);
        await this._redis.pipeline([
          ['SADD', 'guild:index', guildId],
          ['SADD', memberIndexKey, userId],
          ['ZADD', zsetKey, String(current.xp), userId],
          ['SET', key, JSON.stringify(current)],
        ]);
        this._setXpCooldownEntry(cooldownKey, {
          lastMessageAt: current.lastMessageAt,
          xp: current.xp,
          level: current.level,
        });
        return { ...current, changed: true, leveledUp };
      }

      const guild = await this._fileGetGuild(guildId);
      guild.levels[userId] ??= DEFAULT_LEVELS_USER();
      const current = guild.levels[userId];
      if (lockNow - current.lastMessageAt < 60_000) {
        this._setXpCooldownEntry(cooldownKey, {
          lastMessageAt: current.lastMessageAt,
          xp: current.xp,
          level: current.level,
        });
        return { ...current, changed: false, leveledUp: false };
      }
      current.lastMessageAt = lockNow;
      current.xp += amount;
      const nextLevel = Math.floor(Math.pow(current.xp / base, 1 / exponent));
      const leveledUp = nextLevel > current.level;
      current.level = Math.max(current.level, nextLevel);
      await this._save();
      this._setXpCooldownEntry(cooldownKey, {
        lastMessageAt: current.lastMessageAt,
        xp: current.xp,
        level: current.level,
      });
      return { ...current, changed: true, leveledUp };
    });
  }

  async getRankedUserCount(guildId) {
    if (!this._useRedis) {
      const guild = await this._fileGetGuild(guildId);
      return Object.keys(guild.levels ?? {}).length;
    }
    const memberIndexKey = this._k.levelsMembers(guildId);
    if (typeof this._redis.scard === 'function') {
      return Number(await this._redis.scard(memberIndexKey)) || 0;
    }
    const memberIds = (await this._redis.smembers(memberIndexKey)) ?? [];
    return memberIds.length;
  }

  async getRank(guildId, userId, xpBase = 100, xpExponent = 2.0) {
    let current;
    if (this._useRedis) {
      current = (await this._rGet(this._k.levels(guildId, userId))) ?? DEFAULT_LEVELS_USER();
    } else {
      const guild = await this._fileGetGuild(guildId);
      current = guild.levels[userId] ?? DEFAULT_LEVELS_USER();
    }
    const base = xpBase > 0 ? xpBase : 100;
    const exponent = xpExponent > 0 ? xpExponent : 2.0;
    current.level = Math.floor(Math.pow(current.xp / base, 1 / exponent));
    return current;
  }

  async getLeaderboard(guildId, limit = 10, xpBase = 100, xpExponent = 2.0) {
    const base = xpBase > 0 ? xpBase : 100;
    const exponent = xpExponent > 0 ? xpExponent : 2.0;
    const safeLimit = Math.max(0, Number(limit) || 0);
    if (safeLimit === 0) return [];

    let entries = [];
    if (!this._useRedis) {
      const guild = await this._fileGetGuild(guildId);
      entries = Object.entries(guild.levels)
        .map(([userId, data]) => ({ userId, ...data }));
    } else {
      const zsetKey = this._k.levelsZset(guildId);
      const readyKey = this._k.levelsZsetReady(guildId);
      let isZsetReady = false;
      let rawTop = [];

      if (typeof this._redis.zrevrange === 'function') {
        if (typeof this._redis.pipeline === 'function') {
          const pipeRes = await this._redis.pipeline([
            ['GET', readyKey],
            ['ZREVRANGE', zsetKey, '0', String(safeLimit - 1), 'WITHSCORES'],
          ]).catch(() => null);
          if (Array.isArray(pipeRes) && pipeRes.length >= 2) {
            const unwrap = (entry) => (entry && typeof entry === 'object' && !Array.isArray(entry) && 'result' in entry ? entry.result : entry);
            isZsetReady = String(unwrap(pipeRes[0]) ?? '') === '1';
            const topVal = unwrap(pipeRes[1]);
            rawTop = Array.isArray(topVal) ? topVal : [];
          }
        } else {
          const [readyRaw, topVal] = await Promise.all([
            this._redis.get(readyKey).catch(() => null),
            this._redis.zrevrange(zsetKey, 0, safeLimit - 1, true).catch(() => []),
          ]);
          isZsetReady = String(readyRaw ?? '') === '1';
          rawTop = Array.isArray(topVal) ? topVal : [];
        }
      }

      if (isZsetReady) {
        let zsetTop = [];
        if (rawTop.length > 0) {
          if (typeof rawTop[0] === 'object' && rawTop[0] !== null && 'member' in rawTop[0]) {
            zsetTop = rawTop.map((item) => ({ userId: String(item.member), score: Number(item.score ?? 0) || 0 }));
          } else {
            for (let i = 0; i + 1 < rawTop.length; i += 2) {
              zsetTop.push({ userId: String(rawTop[i]), score: Number(rawTop[i + 1] ?? 0) || 0 });
            }
          }
        }
        if (zsetTop.length === 0) return [];

        const raws = await this._mgetChunked(zsetTop.map((item) => this._k.levels(guildId, item.userId)));
        entries = zsetTop.map((item, idx) => {
          const raw = raws[idx];
          let parsed = null;
          if (raw != null) {
            try {
              parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            } catch { parsed = null; }
          }
          const data = parsed && typeof parsed === 'object' ? parsed : { ...DEFAULT_LEVELS_USER(), xp: item.score };
          return { userId: item.userId, ...data, xp: Number(data.xp ?? item.score) || 0 };
        });
        for (const entry of entries) {
          entry.level = Math.floor(Math.pow(entry.xp / base, 1 / exponent));
        }
        return entries;
      }

      // Lazy backfill for guilds without completed levels:_zset (avoids partial-ZSET shadowing)
      const memberIndexKey = this._k.levelsMembers(guildId);
      const memberIds = (await this._redis.smembers(memberIndexKey)) ?? [];
      const raws = await this._mgetChunked(memberIds.map((userId) => this._k.levels(guildId, userId)));
      entries = memberIds.map((userId, idx) => {
        const raw = raws[idx];
        let parsed = null;
        if (raw != null) {
          try {
            parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
          } catch { parsed = null; }
        }
        const data = parsed && typeof parsed === 'object' ? parsed : DEFAULT_LEVELS_USER();
        return { userId, ...data };
      });
      if (typeof this._redis.zrevrange === 'function') {
        let backfillOk = true;
        if (memberIds.length > 0) {
          if (typeof this._redis.pipeline === 'function') {
            const backfillCmds = entries.map((e) => ['ZADD', zsetKey, String(Number(e.xp) || 0), e.userId]);
            for (let i = 0; i < backfillCmds.length; i += 200) {
              try {
                await this._redis.pipeline(backfillCmds.slice(i, i + 200));
              } catch {
                backfillOk = false;
              }
            }
          } else {
            backfillOk = false;
          }
        }
        if (backfillOk) {
          await this._redis.set(readyKey, '1').catch(() => null);
        }
      }
    }

    for (const entry of entries) {
      entry.level = Math.floor(Math.pow(entry.xp / base, 1 / exponent));
    }

    return entries.sort((a, b) => b.xp - a.xp).slice(0, safeLimit);
  }

  // ════════════════════════════════════════════════════════════════════════════
  // Tickets
  // ════════════════════════════════════════════════════════════════════════════

  async nextTicketNumber(guildId) {
    return this._withTicketLock(guildId, async () => {
      if (this._useRedis) {
        await this._registerGuild(guildId);
        const key = this._k.ticketCounter(guildId);
        const current = await this._rGet(key);
        const number = current ? Number(current) : 1;
        await this._rSet(key, number + 1);
        return number;
      }
      const guild = await this._fileGetGuild(guildId);
      guild.tickets.nextNumber ??= 1;
      const number = guild.tickets.nextNumber;
      guild.tickets.nextNumber += 1;
      await this._save();
      return number;
    });
  }

  // ════════════════════════════════════════════════════════════════════════════
  // LoL / TFT Account Linking
  // ════════════════════════════════════════════════════════════════════════════

  async linkLolAccount(guildId, userId, data) {
    return this._lolMutex(`lol:${guildId}:${userId}`, async () => {
      const account = {
        riotId: data.riotId,
        puuid:  data.puuid,
        region: data.region,
        linkedAt: new Date().toISOString(),
      };
      if (this._useRedis) {
        await this._registerGuild(guildId);
        await this._rSet(this._k.lolAccount(guildId, userId), account);
        return;
      }
      const guild = await this._fileGetGuild(guildId);
      guild.lolAccounts[userId] = account;
      await this._save();
    });
  }

  async unlinkLolAccount(guildId, userId) {
    return this._lolMutex(`lol:${guildId}:${userId}`, async () => {
      if (this._useRedis) {
        await this._rDel(this._k.lolAccount(guildId, userId));
        return;
      }
      const guild = await this._fileGetGuild(guildId);
      delete guild.lolAccounts[userId];
      await this._save();
    });
  }

  async getLinkedLolAccount(guildId, userId) {
    if (this._useRedis) {
      return this._rGet(this._k.lolAccount(guildId, userId));
    }
    const guild = await this._fileGetGuild(guildId);
    return guild.lolAccounts?.[userId] ?? null;
  }

  async linkTftAccount(guildId, userId, data) {
    return this._lolMutex(`tft:${guildId}:${userId}`, async () => {
      const account = {
        riotId: data.riotId,
        puuid:  data.puuid,
        region: data.region,
        linkedAt: new Date().toISOString(),
      };
      if (this._useRedis) {
        await this._registerGuild(guildId);
        await this._rSet(this._k.tftAccount(guildId, userId), account);
        return;
      }
      const guild = await this._fileGetGuild(guildId);
      guild.tftAccounts[userId] = account;
      await this._save();
    });
  }

  async unlinkTftAccount(guildId, userId) {
    return this._lolMutex(`tft:${guildId}:${userId}`, async () => {
      if (this._useRedis) {
        await this._rDel(this._k.tftAccount(guildId, userId));
        return;
      }
      const guild = await this._fileGetGuild(guildId);
      delete guild.tftAccounts[userId];
      await this._save();
    });
  }

  async getLinkedTftAccount(guildId, userId) {
    if (this._useRedis) {
      return this._rGet(this._k.tftAccount(guildId, userId));
    }
    const guild = await this._fileGetGuild(guildId);
    return guild.tftAccounts?.[userId] ?? null;
  }

  // ── Quiz Daily tracking ──────────────────────────────────────────────────────
  async hasPlayedDailyQuiz(userId, mode, dayKey) {
    const key = `quiz:daily:${userId}:${mode}:${dayKey}`;
    if (this._useRedis) {
      return (await this._redis.get(key)) === 'true';
    }
    await this.ready;
    this.cache.quizDaily ??= {};
    return this.cache.quizDaily[`${userId}:${mode}:${dayKey}`] === true;
  }

  async setPlayedDailyQuiz(userId, mode, dayKey) {
    const key = `quiz:daily:${userId}:${mode}:${dayKey}`;
    if (this._useRedis) {
      await this._redis.set(key, 'true', 'EX', 36 * 60 * 60); // 36 hours TTL
      return;
    }
    await this.ready;
    this.cache.quizDaily ??= {};
    this.cache.quizDaily[`${userId}:${mode}:${dayKey}`] = true;
    await this._save();
  }

  // ── Quiz Leaderboard & Scoring ───────────────────────────────────────────────
  async getQuizPoints(guildId, userId) {
    const key = `quiz:points:${guildId}:${userId}`;
    if (this._useRedis) {
      const val = await this._redis.get(key);
      return val ? parseInt(val, 10) : 0;
    }
    const guild = await this._fileGetGuild(guildId);
    return guild.quizPoints[userId] || 0;
  }

  async adjustQuizPoints(guildId, userId, amount) {
    return this._withUserLock('quiz', guildId, userId, async () => {
      const key = `quiz:points:${guildId}:${userId}`;
      const memberIndexKey = `guild:${guildId}:quiz:_members`;
      if (this._useRedis) {
        const current = await this.getQuizPoints(guildId, userId);
        const newVal = Math.max(0, current + amount);
        await this._redis.pipeline([
          ['SADD', 'guild:index', guildId],
          ['SADD', memberIndexKey, userId],
          ['SET', key, String(newVal)]
        ]);
        return newVal;
      }
      const guild = await this._fileGetGuild(guildId);
      const current = guild.quizPoints[userId] || 0;
      const newVal = Math.max(0, current + amount);
      guild.quizPoints[userId] = newVal;
      await this._save();
      return newVal;
    });
  }

  async getQuizLeaderboard(guildId, limit = 10) {
    if (!this._useRedis) {
      const guild = await this._fileGetGuild(guildId);
      return Object.entries(guild.quizPoints)
        .map(([userId, points]) => ({ userId, points: points || 0 }))
        .sort((a, b) => b.points - a.points)
        .slice(0, limit);
    }

    const memberIndexKey = `guild:${guildId}:quiz:_members`;
    const memberIds = (await this._redis.smembers(memberIndexKey)) ?? [];
    const raws = await this._mgetChunked(memberIds.map((userId) => `quiz:points:${guildId}:${userId}`));
    const entries = memberIds.map((userId, idx) => ({
      userId,
      points: parseInt(raws[idx] ?? '0', 10) || 0,
    }));
    return entries.sort((a, b) => b.points - a.points).slice(0, limit);
  }

  // ── Duolingo Language Learning stats ─────────────────────────────────────────
  async getDuolingoStats(guildId, userId, utcOffsetMinutes = 0, options = {}) {
    const key = `duolingo:stats:${guildId}:${userId}`;
    let stats;
    if (this._useRedis) {
      const val = await this._redis.get(key);
      stats = val ? JSON.parse(val) : { xp: 0, streak: 0, lastActiveDate: null };
    } else {
      const guild = await this._fileGetGuild(guildId);
      const stored = guild.duolingo.stats[userId];
      stats = stored ? { ...stored } : { xp: 0, streak: 0, lastActiveDate: null };
    }

    // Normalize streak: if the user missed yesterday and today, streak resets to 0
    if (stats.lastActiveDate) {
      const today = getDayKey(utcOffsetMinutes);
      const yesterday = getPreviousDayKey(utcOffsetMinutes);
      if (stats.lastActiveDate !== today && stats.lastActiveDate !== yesterday) {
        const hadPositiveStreak = (Number(stats.streak) || 0) > 0;
        stats.streak = 0;
        // Persist reset only when streak actually drops from > 0 and caller permits writes
        if (hadPositiveStreak && options.persistReset !== false) {
          await this.saveDuolingoStats(guildId, userId, stats);
        }
      }
    } else {
      stats.streak = 0;
    }

    return stats;
  }

  async saveDuolingoStats(guildId, userId, stats) {
    const key = `duolingo:stats:${guildId}:${userId}`;
    const memberIndexKey = `guild:${guildId}:duolingo:_members`;
    if (this._useRedis) {
      await this._redis.pipeline([
        ['SADD', 'guild:index', guildId],
        ['SADD', memberIndexKey, userId],
        ['SET', key, JSON.stringify(stats)]
      ]);
      return stats;
    }
    const guild = await this._fileGetGuild(guildId);
    const copy = { ...stats };
    guild.duolingo.stats[userId] = copy;
    await this._save();
    return { ...copy };
  }

  async getDuolingoLeaderboard(guildId, limit = 10, utcOffsetMinutes = 0) {
    if (!this._useRedis) {
      const guild = await this._fileGetGuild(guildId);
      const memberIds = Object.keys(guild.duolingo.stats);
      const entries = [];
      for (const userId of memberIds) {
        const stats = await this.getDuolingoStats(guildId, userId, utcOffsetMinutes);
        entries.push({ userId, xp: stats.xp, streak: stats.streak });
      }
      return entries.sort((a, b) => b.xp - a.xp).slice(0, limit);
    }

    const memberIndexKey = `guild:${guildId}:duolingo:_members`;
    const memberIds = (await this._redis.smembers(memberIndexKey)) ?? [];
    const raws = await this._mgetChunked(memberIds.map((userId) => `duolingo:stats:${guildId}:${userId}`));
    const today = getDayKey(utcOffsetMinutes);
    const yesterday = getPreviousDayKey(utcOffsetMinutes);
    const entries = memberIds.map((userId, idx) => {
      const val = raws[idx];
      let stats;
      try {
        stats = val ? (typeof val === 'string' ? JSON.parse(val) : val) : { xp: 0, streak: 0, lastActiveDate: null };
      } catch {
        stats = { xp: 0, streak: 0, lastActiveDate: null };
      }
      // Read-only normalization: never write back during leaderboard reads
      const streak = (stats.lastActiveDate && (stats.lastActiveDate === today || stats.lastActiveDate === yesterday))
        ? (Number(stats.streak) || 0)
        : 0;
      return { userId, xp: Number(stats.xp) || 0, streak };
    });
    return entries.sort((a, b) => b.xp - a.xp).slice(0, limit);
  }

  // ── Duolingo history ──────────────────────────────────────────────────────────
  async getDuolingoHistory(guildId, userId) {
    const key = `duolingo:history:${guildId}:${userId}`;
    if (this._useRedis) {
      const val = await this._redis.get(key);
      return val ? JSON.parse(val) : [];
    }
    const guild = await this._fileGetGuild(guildId);
    return [...(guild.duolingo.history[userId] || [])];
  }

  async pushDuolingoHistory(guildId, userId, entry) {
    return this._withUserLock('duolingo_hist', guildId, userId, async () => {
      const key = `duolingo:history:${guildId}:${userId}`;
      const history = await this.getDuolingoHistory(guildId, userId);
      history.unshift(entry);
      const limited = history.slice(0, 10); // cap at last 10 lessons

      if (this._useRedis) {
        await this._redis.set(key, JSON.stringify(limited));
        return limited;
      }
      const guild = await this._fileGetGuild(guildId);
      guild.duolingo.history[userId] = limited;
      await this._save();
      return [...limited];
    });
  }

  // ── Duolingo questions database ────────────────────────────────────────────────
  async getDuolingoQuestions(lang, level) {
    const key = `duolingo:questions:${lang}:${level}`;
    if (this._useRedis) {
      const val = await this._redis.get(key).catch(() => null);
      if (val) {
        try {
          const parsed = JSON.parse(val);
          if (Array.isArray(parsed) && parsed.length > 0) {
            return parsed;
          }
        } catch (err) {
          console.error(`[StateStore] Failed to parse duolingo questions for ${lang}:${level}:`, err);
        }
      }
    }
    return [];
  }

  async setDuolingoQuestions(lang, level, questions) {
    const key = `duolingo:questions:${lang}:${level}`;
    if (this._useRedis) {
      await this._redis.set(key, JSON.stringify(questions));
    }
  }

  // ── Real-time Analytics & Telemetry Tracking ─────────────────────────────────
  async recordTelemetryEvent(guildId, userId, commandName, category = 'general') {
    if (!guildId) return;
    const now = new Date();
    const dateStr = now.toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
    const monthStr = now.toISOString().slice(0, 7); // YYYY-MM (UTC)
    const hourStr = `${String(now.getUTCHours()).padStart(2, '0')}:00`;

    const cat = String(category || '').toLowerCase();
    const cmd = String(commandName || '').toLowerCase();

    const isEconomy = ['economy', 'games', 'daily', 'balance', 'pay', 'blackjack', 'slots', 'poker'].includes(cat) ||
      ['balance', 'daily', 'pay', 'blackjack', 'slots', 'coinflip', 'poker'].includes(cmd);
    const isMod = ['moderation', 'ticket'].includes(cat) ||
      ['warn', 'kick', 'ban', 'mute', 'unmute', 'purge', 'ticket'].includes(cmd);

    if (this._useRedis) {
      try {
        const dailyKey = `telemetry:guild:${guildId}:daily:${dateStr}`;
        const globalDailyKey = `telemetry:global:daily:${dateStr}`;
        const globalMonthlyKey = `telemetry:global:monthly:${monthStr}`;
        const activeHoursKey = `telemetry:guild:${guildId}:active_hours`;
        const usersKey = `telemetry:guild:${guildId}:users:${dateStr}`;

        let gBucket = this._telemetryBuffer.guildDaily.get(dailyKey);
        if (!gBucket) {
          gBucket = { fields: new Map(), usersKey, users: new Set() };
          this._telemetryBuffer.guildDaily.set(dailyKey, gBucket);
        }
        gBucket.fields.set('commands', (gBucket.fields.get('commands') || 0) + 1);
        if (cmd) gBucket.fields.set(`cmd:${cmd}`, (gBucket.fields.get(`cmd:${cmd}`) || 0) + 1);
        if (isEconomy) gBucket.fields.set('economy', (gBucket.fields.get('economy') || 0) + 1);
        if (isMod) gBucket.fields.set('moderation', (gBucket.fields.get('moderation') || 0) + 1);
        if (userId) gBucket.users.add(String(userId));

        this._telemetryBuffer.globalDaily.set(
          globalDailyKey,
          (this._telemetryBuffer.globalDaily.get(globalDailyKey) || 0) + 1
        );
        this._telemetryBuffer.globalMonthly.set(
          globalMonthlyKey,
          (this._telemetryBuffer.globalMonthly.get(globalMonthlyKey) || 0) + 1
        );

        let ahBucket = this._telemetryBuffer.activeHours.get(activeHoursKey);
        if (!ahBucket) {
          ahBucket = new Map();
          this._telemetryBuffer.activeHours.set(activeHoursKey, ahBucket);
        }
        ahBucket.set(hourStr, (ahBucket.get(hourStr) || 0) + 1);

        const bucketCount =
          this._telemetryBuffer.guildDaily.size +
          this._telemetryBuffer.globalDaily.size +
          this._telemetryBuffer.globalMonthly.size +
          this._telemetryBuffer.activeHours.size;

        if (this._telemetryFlushIntervalMs === 0 || bucketCount >= TELEMETRY_MAX_BUFFERED_BUCKETS) {
          await this.flushTelemetry();
        } else if (!this._telemetryFlushTimer) {
          this._telemetryFlushTimer = setTimeout(() => {
            this._telemetryFlushTimer = null;
            this.flushTelemetry().catch(() => null);
          }, this._telemetryFlushIntervalMs);
          this._telemetryFlushTimer.unref?.();
        }
      } catch {
        /* non-fatal telemetry error */
      }
    } else {
      try {
        const guild = await this._fileGetGuild(guildId);
        guild.telemetry[dateStr] ??= { commands: 0, economy: 0, moderation: 0, commandsMap: {}, users: [] };
        const d = guild.telemetry[dateStr];
        d.commands = (d.commands || 0) + 1;
        if (cmd) {
          d.commandsMap ??= {};
          d.commandsMap[cmd] = (d.commandsMap[cmd] || 0) + 1;
        }
        if (isEconomy) d.economy = (d.economy || 0) + 1;
        if (isMod) d.moderation = (d.moderation || 0) + 1;
        if (userId) {
          d.users ??= [];
          const uid = String(userId);
          if (!d.users.includes(uid)) d.users.push(uid);
        }

        this.cache.telemetryGlobal ??= {};
        this.cache.telemetryGlobal[dateStr] = (this.cache.telemetryGlobal[dateStr] || 0) + 1;

        await this._save();
      } catch { /* non-fatal */ }
    }
  }

  async flushTelemetry() {
    if (!this._useRedis) return 0;
    const buf = this._telemetryBuffer;
    if (
      buf.guildDaily.size === 0 &&
      buf.globalDaily.size === 0 &&
      buf.globalMonthly.size === 0 &&
      buf.activeHours.size === 0
    ) {
      return 0;
    }

    // Snapshot and reset buffer BEFORE awaiting Redis
    this._telemetryBuffer = {
      guildDaily: new Map(),
      globalDaily: new Map(),
      globalMonthly: new Map(),
      activeHours: new Map(),
    };

    const DAILY_TTL_S = 95 * 86_400;    // 95 days (> max 90d analytics window)
    const MONTHLY_TTL_S = 400 * 86_400; // ~13 months
    const pipeline = [];
    const newExpireKeys = [];

    const maybeAddExpire = (key, ttlSeconds) => {
      if (!this._telemetrySeenExpireKeys.has(key)) {
        pipeline.push(['EXPIRE', key, ttlSeconds]);
        newExpireKeys.push(key);
      }
    };

    for (const [dailyKey, gBucket] of buf.guildDaily) {
      for (const [field, count] of gBucket.fields) {
        pipeline.push(['HINCRBY', dailyKey, field, count]);
      }
      maybeAddExpire(dailyKey, DAILY_TTL_S);
      if (gBucket.users.size > 0) {
        for (const uid of gBucket.users) {
          pipeline.push(['SADD', gBucket.usersKey, uid]);
        }
        maybeAddExpire(gBucket.usersKey, DAILY_TTL_S);
      }
    }

    for (const [globalDailyKey, count] of buf.globalDaily) {
      pipeline.push(['HINCRBY', globalDailyKey, 'commands', count]);
      maybeAddExpire(globalDailyKey, DAILY_TTL_S);
    }

    for (const [globalMonthlyKey, count] of buf.globalMonthly) {
      pipeline.push(['INCRBY', globalMonthlyKey, count]);
      maybeAddExpire(globalMonthlyKey, MONTHLY_TTL_S);
    }

    for (const [activeHoursKey, ahBucket] of buf.activeHours) {
      for (const [hourStr, count] of ahBucket) {
        pipeline.push(['HINCRBY', activeHoursKey, hourStr, count]);
      }
      maybeAddExpire(activeHoursKey, DAILY_TTL_S);
    }

    if (pipeline.length === 0) return 0;

    try {
      await this._redis.pipeline(pipeline);
      for (const key of newExpireKeys) {
        if (this._telemetrySeenExpireKeys.size >= TELEMETRY_SEEN_EXPIRE_MAX) {
          const oldest = this._telemetrySeenExpireKeys.values().next().value;
          if (oldest !== undefined) this._telemetrySeenExpireKeys.delete(oldest);
        }
        this._telemetrySeenExpireKeys.add(key);
      }
      return pipeline.length;
    } catch {
      /* non-fatal telemetry flush error */
      return 0;
    }
  }

  async stopTelemetryFlusher() {
    if (this._telemetryFlushTimer) {
      clearTimeout(this._telemetryFlushTimer);
      this._telemetryFlushTimer = null;
    }
    return this.flushTelemetry();
  }

  // ── Music Queue Persistence (TTL 2h) ─────────────────────────────────────────
  async saveMusicQueue(guildId, queueData) {
    if (!guildId) return;
    const key = this._k.musicQueue(guildId);
    if (this._useRedis) {
      if (!queueData || !queueData.tracks || queueData.tracks.length === 0) {
        await this._rDel(key);
      } else {
        await this._redis.set(key, JSON.stringify(queueData), 'EX', 7200); // 2 hours TTL
      }
      return;
    }
    const guild = await this._fileGetGuild(guildId);
    guild.musicQueue = queueData;
    await this._save();
  }

  async getMusicQueue(guildId) {
    if (!guildId) return null;
    if (this._useRedis) {
      return this._rGet(this._k.musicQueue(guildId));
    }
    const guild = await this._fileGetGuild(guildId);
    return guild.musicQueue ?? null;
  }

  async clearMusicQueue(guildId) {
    if (!guildId) return;
    if (this._useRedis) {
      await this._rDel(this._k.musicQueue(guildId));
      return;
    }
    const guild = await this._fileGetGuild(guildId);
    delete guild.musicQueue;
    await this._save();
  }

}

Object.assign(StateStore.prototype, gameSessionMethods, economyMigrationMethods);

// getGuild() đã bị xoá (deprecated từ v1.3, không còn caller nào).
// Dùng các method cụ thể: getEconomyUser, getLevels, getWarnings, ...
