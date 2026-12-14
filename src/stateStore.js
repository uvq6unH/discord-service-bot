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

// ── Default values ─────────────────────────────────────────────────────────────

const DEFAULT_ECONOMY_USER = () => ({
  silver: 0, gold: 0, diamond: 0,
  lastDailyAt: 0, lastDailyDay: null,
});

const DEFAULT_LEVELS_USER = () => ({
  xp: 0, level: 0, lastMessageAt: 0,
});

// ── StateStore ─────────────────────────────────────────────────────────────────

export class StateStore {
  static ECONOMY_SCHEMA_VERSION = 3;
  static MIGRATED_BACKUP_TTL_S = 30 * 24 * 60 * 60; // Retain migrated legacy backup 30 days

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
    warnings:          (gId, uId)                  => `{guild:${gId}}:warnings:${uId}`,
    ticketCounter:     (gId)                       => `{guild:${gId}}:tickets:nextNumber`,
    game:              (gId, type, msgId)           => `{guild:${gId}}:game:${type}:${msgId}`,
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

  // ── Migration: đọc blob cũ nếu granular key chưa có ─────────────────────────

  async _migrateGuildBlob(guildId) {
    const legacyKey = this._k.legacyGuild(guildId);
    let rawBlob = await this._redis.get(legacyKey);
    if (!rawBlob) return;

    const lockKey = `{guild:${guildId}}:lock:migrate_blob`;
    const lockToken = `${Date.now()}:${crypto.randomBytes(8).toString('hex')}`;
    let locked = await this._redis.set(lockKey, lockToken, 'EX', 10, 'NX').catch(() => null);
    if (locked !== 'OK' && locked !== true && locked !== 1) {
      for (let attempt = 0; attempt < 4; attempt++) {
        await new Promise((r) => setTimeout(r, 40));
        rawBlob = await this._redis.get(legacyKey);
        if (!rawBlob) return;
      }
      locked = await this._redis.set(lockKey, lockToken, 'EX', 10, 'NX').catch(() => null);
      if (locked !== 'OK' && locked !== true && locked !== 1) {
        return;
      }
    }

    try {
      rawBlob = await this._redis.get(legacyKey);
      if (!rawBlob) return;
      let blob;
      try {
        blob = typeof rawBlob === 'string' ? JSON.parse(rawBlob) : rawBlob;
      } catch {
        return;
      }
      if (!blob || typeof blob !== 'object') return;

      console.log(`[StateStore] Migrating legacy blob for guild ${guildId}…`);
      let migratedCount = 0;
      const memberIndexKey = this._k.economyMembers(guildId);

      // Economy users: use SET NX per user so an active/already-migrated user balance is NEVER overwritten,
      // and ALWAYS register the userId into economy:_members (covers inactive users too).
      for (const [userId, data] of Object.entries(blob.economy?.users ?? {})) {
        const econPayload = JSON.stringify({ ...DEFAULT_ECONOMY_USER(), ...data });
        await this._redis.set(this._k.economy(guildId, userId), econPayload, 'NX');
        await this._redis.sadd(memberIndexKey, userId).catch(() => null);
        migratedCount++;
      }

      // Levels
      const levelsMembersKey = this._k.levelsMembers(guildId);
      for (const [userId, data] of Object.entries(blob.levels ?? {})) {
        await this._redis.set(this._k.levels(guildId, userId), JSON.stringify({ ...DEFAULT_LEVELS_USER(), ...data }), 'NX');
        await this._redis.sadd(levelsMembersKey, userId).catch(() => null);
        migratedCount++;
      }

      // Warnings
      for (const [userId, list] of Object.entries(blob.warnings ?? {})) {
        if (Array.isArray(list) && list.length) {
          await this._redis.set(this._k.warnings(guildId, userId), JSON.stringify(list), 'NX');
          migratedCount++;
        }
      }

      // Ticket counter
      if (blob.tickets?.nextNumber) {
        await this._redis.set(this._k.ticketCounter(guildId), String(blob.tickets.nextNumber), 'NX');
        migratedCount++;
      }

      // LoL / TFT accounts
      for (const [userId, data] of Object.entries(blob.lolAccounts ?? {})) {
        await this._redis.set(this._k.lolAccount(guildId, userId), JSON.stringify(data), 'NX');
        migratedCount++;
      }
      for (const [userId, data] of Object.entries(blob.tftAccounts ?? {})) {
        await this._redis.set(this._k.tftAccount(guildId, userId), JSON.stringify(data), 'NX');
        migratedCount++;
      }

      // Game sessions
      for (const type of ['blackjack', 'poker']) {
        for (const [msgId, session] of Object.entries(blob.gameSessions?.[type] ?? {})) {
          await this._redis.set(this._k.game(guildId, type, msgId), JSON.stringify(session), 'NX');
          migratedCount++;
        }
      }

      await this._registerGuild(guildId);

      // Backup 30 days then CAS delete legacy blob only if unchanged since read
      await this._redis.set(
        `${legacyKey}:migrated_backup`,
        typeof rawBlob === 'string' ? rawBlob : JSON.stringify(blob),
        'EX',
        StateStore.MIGRATED_BACKUP_TTL_S
      );
      await this._cadDelete(legacyKey, rawBlob);

      this._metrics.migration.migratedGuildBlobs += 1;
      this._metrics.migration.migratedUsers += Object.keys(blob.economy?.users ?? {}).length;

      console.log(`[StateStore] Migration done for guild ${guildId}. Keys ensured (NX): ${migratedCount}.`);
    } catch (migErr) {
      this._metrics.migration.failures += 1;
      this._metrics.migration.lastError = migErr?.message ?? String(migErr);
      throw migErr;
    } finally {
      await this._cadDelete(lockKey, lockToken).catch(() => null);
    }
  }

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
        console.warn(`[StateStore] Could not read state file. Starting fresh. ${error.message}`);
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

  async getGameSession(guildId, type, messageId) {
    if (this._useRedis) {
      return this._rGet(this._k.game(guildId, type, messageId));
    }
    const guild = await this._fileGetGuild(guildId);
    return guild.gameSessions?.[type]?.[messageId] ?? null;
  }

  // Ngưỡng stale hợp lệ để bot chủ động hoàn tiền (2 giờ, khớp GAME_SESSION_TTL_MS).
  // Session chưa xử lý KHÔNG bị Redis EX tự xóa nhằm tránh mất tiền cược khi downtime > TTL.
  static GAME_SESSION_TTL_S = 7 * 24 * 60 * 60; // Giữ hằng số tương thích API; không gắn EX phá hủy vào session chưa tất toán
  static GAME_SESSION_STALE_MS = 2 * 60 * 60 * 1000; // 2 giờ
  static GAME_REFUND_CLAIM_TTL_S = 7 * 24 * 60 * 60; // Chỉ gắn TTL cho tombstone SAU KHI session đã xóa sạch
  static GAME_TX_STALE_MS = 60 * 1000; // Giao dịch pending/bet_debited chưa thành session quá 60s sẽ được recover
  static ECON_OPS_MAX_KEYS = 64;

  static _sanitizePublicBalance(user) {
    if (!user || typeof user !== 'object') return DEFAULT_ECONOMY_USER();
    const { _ops, _legacyHash, _legacySnapshot, ...rest } = user;
    return { ...DEFAULT_ECONOMY_USER(), ...rest };
  }

  static PRUNE_COMPLETED_ECON_OPS_LUA = `
local function check_type(key, expected)
    local t = redis.call('TYPE', key)
    local name = (type(t) == 'table' and t.ok) or tostring(t)
    if name ~= 'none' and name ~= expected then
        return false
    end
    return true
end

if not check_type(KEYS[1], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_ECON_KEY' })
end

local raw = redis.call('GET', KEYS[1])
if not raw or raw == '' then
    return cjson.encode({ ok = true, pruned = 0, retained = 0 })
end

local ok, user = pcall(cjson.decode, raw)
if not ok or type(user) ~= 'table' or type(user._ops) ~= 'table' then
    return cjson.encode({ ok = true, pruned = 0, retained = 0 })
end

local cutoffMs = tonumber(ARGV[1]) or 0
local protectedCount = tonumber(ARGV[2]) or 0
local protected = {}
for i = 1, protectedCount do
    local opId = ARGV[2 + i]
    if opId and opId ~= '' then
        protected[tostring(opId)] = true
    end
end

local kept = {}
local keptCount = 0
local prunedCount = 0
for k, v in pairs(user._ops) do
    local keyStr = tostring(k)
    local ts = (type(v) == 'table' and tonumber(v.t)) or 0
    if protected[keyStr] or ts > cutoffMs then
        kept[keyStr] = v
        keptCount = keptCount + 1
    else
        prunedCount = prunedCount + 1
    end
end

if prunedCount == 0 then
    return cjson.encode({ ok = true, pruned = 0, retained = keptCount })
end

if keptCount == 0 then
    user._ops = nil
else
    user._ops = kept
end

local okEnc, updated = pcall(cjson.encode, user)
if not okEnc then
    return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' })
end

local okSet, errSet = pcall(redis.call, 'SET', KEYS[1], updated)
if not okSet then
    return cjson.encode({ ok = false, error = 'WRITE_FAILED_ECON', details = tostring(errSet) })
end

return cjson.encode({ ok = true, pruned = prunedCount, retained = keptCount })
`;

  static ATOMIC_GAME_REFUND_LUA = `
local function check_type(key, expected)
    local t = redis.call('TYPE', key)
    local name = (type(t) == 'table' and t.ok) or tostring(t)
    if name ~= 'none' and name ~= expected then
        return false
    end
    return true
end

if not check_type(KEYS[1], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_ECON_KEY' })
end
if not check_type(KEYS[2], 'set') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_INDEX_KEY' })
end
if not check_type(KEYS[3], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_CLAIM_KEY' })
end

local opId = tostring(ARGV[4] or '')
local nowMs = tonumber(ARGV[5]) or 0

local existingLegacyClaim = redis.call('GET', KEYS[3])
if existingLegacyClaim and existingLegacyClaim ~= '' then
    return cjson.encode({ ok = true, alreadyRefunded = true, applied = false })
end

local amount = tonumber(ARGV[2])
if not amount or amount <= 0 or amount ~= math.floor(amount) then
    return cjson.encode({ ok = false, error = 'INVALID_AMOUNT' })
end

local raw = redis.call('GET', KEYS[1])
local user = { silver = 0, gold = 0, diamond = 0 }
if raw and raw ~= '' then
    local ok, parsed = pcall(cjson.decode, raw)
    if not ok or type(parsed) ~= 'table' then
        return cjson.encode({ ok = false, error = 'CORRUPTED_USER_DATA' })
    end
    user = parsed
end

local ops = (type(user._ops) == 'table' and user._ops) or {}
if opId ~= '' and ops[opId] ~= nil then
    return cjson.encode({ ok = true, alreadyRefunded = true, applied = false })
end

local currency = ARGV[1]
local current = tonumber(user[currency] or 0)
if not current or current < 0 then
    return cjson.encode({ ok = false, error = 'CORRUPTED_USER_DATA' })
end
user[currency] = math.max(0, math.floor(current + amount))
-- Never prune _ops here; unresolved sessions/txs must retain idempotency forever until explicit safe GC
if opId ~= '' then
    ops[opId] = { d = math.floor(amount), c = currency, t = nowMs }
end
user._ops = ops

local okEnc, updated = pcall(cjson.encode, user)
if not okEnc then
    return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' })
end

-- Single authoritative aggregate write (balance + idempotency ledger)
local ok1, err1 = pcall(redis.call, 'SET', KEYS[1], updated)
if not ok1 then
    return cjson.encode({ ok = false, error = 'WRITE_FAILED_ECON', details = tostring(err1) })
end

-- Secondary leaderboard index is strictly best-effort & rebuildable via rebuildEconomyMemberIndex
local okIdx = pcall(redis.call, 'SADD', KEYS[2], ARGV[3])

return cjson.encode({
    ok = true,
    alreadyRefunded = false,
    applied = true,
    user = user,
    indexSkipped = not okIdx
})
`;

  static ATOMIC_GAME_DEBIT_TX_LUA = `
local function check_type(key, expected)
    local t = redis.call('TYPE', key)
    local name = (type(t) == 'table' and t.ok) or tostring(t)
    if name ~= 'none' and name ~= expected then
        return false
    end
    return true
end

if not check_type(KEYS[1], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_TX_KEY' })
end
if not check_type(KEYS[2], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_ECON_KEY' })
end
if not check_type(KEYS[3], 'set') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_INDEX_KEY' })
end

local rawTx = redis.call('GET', KEYS[1])
if not rawTx or rawTx == '' then
    return cjson.encode({ ok = false, error = 'TX_NOT_FOUND' })
end
local okTx, tx = pcall(cjson.decode, rawTx)
if not okTx or type(tx) ~= 'table' then
    return cjson.encode({ ok = false, error = 'CORRUPTED_TX_DATA' })
end

local rawEcon = redis.call('GET', KEYS[2])
local user = { silver = 0, gold = 0, diamond = 0 }
if rawEcon and rawEcon ~= '' then
    local okEcon, parsed = pcall(cjson.decode, rawEcon)
    if not okEcon or type(parsed) ~= 'table' then
        return cjson.encode({ ok = false, error = 'CORRUPTED_USER_DATA' })
    end
    user = parsed
end

local opId = tostring(tx.opId or ARGV[5] or '')
local debitOpId = 'debit_tx:' .. opId
local ops = (type(user._ops) == 'table' and user._ops) or {}
if (opId ~= '' and ops[debitOpId] ~= nil) or tx.state == 'BET_DEBITED' or tx.state == 'MESSAGE_CREATED' or tx.state == 'SESSION_ACTIVE' or tx.state == 'COMPLETED' then
    return cjson.encode({ ok = true, alreadyDebited = true, user = user, tx = tx })
end
if tx.state ~= 'PENDING' then
    return cjson.encode({ ok = false, error = 'INVALID_TX_STATE', state = tx.state })
end

local currency = ARGV[1]
local debit = tonumber(ARGV[2])
local nowMs = tonumber(ARGV[4]) or 0
local current = tonumber(user[currency] or 0)
if not debit or debit <= 0 or debit ~= math.floor(debit) then
    return cjson.encode({ ok = false, error = 'INVALID_AMOUNT' })
end
if not current or current < debit then
    return cjson.encode({ ok = false, error = 'INSUFFICIENT_FUNDS', user = user })
end

user[currency] = math.max(0, math.floor(current - debit))
-- Never prune _ops during live debit; protected safe GC handles completed ops separately
if opId ~= '' then
    ops[debitOpId] = { d = -math.floor(debit), c = currency, t = nowMs }
end
user._ops = ops

tx.state = 'BET_DEBITED'
tx.updatedAt = nowMs

local okEncUser, updatedEcon = pcall(cjson.encode, user)
local okEncTx, updatedTx = pcall(cjson.encode, tx)
if not okEncUser or not okEncTx then
    return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' })
end

-- Single authoritative aggregate write (balance + debit ledger inside econKey)
local ok1, err1 = pcall(redis.call, 'SET', KEYS[2], updatedEcon)
if not ok1 then
    return cjson.encode({ ok = false, error = 'WRITE_FAILED_ECON', details = tostring(err1) })
end

-- Best-effort txKey state transition & rebuildable index (recovery reconciles via econKey._ops)
pcall(redis.call, 'SET', KEYS[1], updatedTx)
pcall(redis.call, 'SADD', KEYS[3], ARGV[3])

return cjson.encode({ ok = true, alreadyDebited = false, user = user, tx = tx })
`;

  static ATOMIC_ACTIVATE_GAME_SESSION_LUA = `
local function check_type(key, expected)
    local t = redis.call('TYPE', key)
    local name = (type(t) == 'table' and t.ok) or tostring(t)
    if name ~= 'none' and name ~= expected then
        return false
    end
    return true
end

if not check_type(KEYS[1], 'string') or not check_type(KEYS[2], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_KEY' })
end

local rawTx = redis.call('GET', KEYS[1])
if not rawTx or rawTx == '' then
    return cjson.encode({ ok = false, error = 'TX_NOT_FOUND' })
end
local okTx, tx = pcall(cjson.decode, rawTx)
if not okTx or type(tx) ~= 'table' then
    return cjson.encode({ ok = false, error = 'CORRUPTED_TX_DATA' })
end

if tx.state == 'SESSION_ACTIVE' then
    return cjson.encode({ ok = true, alreadyActive = true, tx = tx })
end
if tx.state ~= 'BET_DEBITED' and tx.state ~= 'MESSAGE_CREATED' then
    return cjson.encode({ ok = false, error = 'INVALID_TX_STATE', state = tx.state })
end

local existingSess = redis.call('GET', KEYS[2])
if existingSess and existingSess ~= '' then
    -- GAME_SESSION_KEY_EXISTS guard: ensure tx marks SESSION_ACTIVE idempotently
    tx.state = 'SESSION_ACTIVE'
    tx.messageId = ARGV[2]
    tx.updatedAt = tonumber(ARGV[3]) or 0
    local okEnc, updatedTx = pcall(cjson.encode, tx)
    if okEnc then pcall(redis.call, 'SET', KEYS[1], updatedTx) end
    return cjson.encode({ ok = true, alreadyActive = true, tx = tx })
end

tx.state = 'SESSION_ACTIVE'
tx.messageId = ARGV[2]
tx.updatedAt = tonumber(ARGV[3]) or 0
local okEnc, updatedTx = pcall(cjson.encode, tx)
if not okEnc then
    return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' })
end

local ok1, err1 = pcall(redis.call, 'SET', KEYS[2], ARGV[1])
if not ok1 then
    return cjson.encode({ ok = false, error = 'WRITE_FAILED_SESSION', details = tostring(err1) })
end
pcall(redis.call, 'SET', KEYS[1], updatedTx)

return cjson.encode({ ok = true, alreadyActive = false, tx = tx })
`;

  static ATOMIC_IN_GAME_WAGER_SESSION_LUA = `
local function check_type(key, expected)
    local t = redis.call('TYPE', key)
    local name = (type(t) == 'table' and t.ok) or tostring(t)
    if name ~= 'none' and name ~= expected then
        return false
    end
    return true
end

if not check_type(KEYS[1], 'string') or not check_type(KEYS[2], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_KEY' })
end

local rawTx = redis.call('GET', KEYS[1])
if not rawTx or rawTx == '' then
    return cjson.encode({ ok = false, error = 'TX_NOT_FOUND' })
end
local okTx, tx = pcall(cjson.decode, rawTx)
if not okTx or type(tx) ~= 'table' then
    return cjson.encode({ ok = false, error = 'CORRUPTED_TX_DATA' })
end

local rawSess = redis.call('GET', KEYS[2])
if not rawSess or rawSess == '' then
    return cjson.encode({ ok = false, error = 'SESSION_NOT_FOUND' })
end
local okSess, sess = pcall(cjson.decode, rawSess)
if not okSess or type(sess) ~= 'table' then
    return cjson.encode({ ok = false, error = 'CORRUPTED_SESSION_DATA' })
end

local expectedVersion = tonumber(ARGV[1]) or 0
local opId = tostring(ARGV[3] or tx.opId or '')
local nowMs = tonumber(ARGV[4]) or 0

local ops = (type(sess.appliedWagerOps) == 'table' and sess.appliedWagerOps) or {}
for _, existingOp in ipairs(ops) do
    if tostring(existingOp) == opId and opId ~= '' then
        return cjson.encode({ ok = true, alreadyApplied = true, session = sess, tx = tx })
    end
end

local currentVersion = tonumber(sess.version or 0) or 0
if currentVersion ~= expectedVersion then
    return cjson.encode({ ok = false, error = 'VERSION_CONFLICT', version = currentVersion })
end

if tx.state ~= 'BET_DEBITED' and tx.state ~= 'MESSAGE_CREATED' then
    return cjson.encode({ ok = false, error = 'INVALID_TX_STATE', state = tx.state })
end

local okNext, nextSess = pcall(cjson.decode, ARGV[2])
if not okNext or type(nextSess) ~= 'table' then
    return cjson.encode({ ok = false, error = 'CORRUPTED_NEXT_SESSION' })
end
nextSess.version = currentVersion + 1
local nextOps = {}
for _, existingOp in ipairs(ops) do
    table.insert(nextOps, existingOp)
end
if opId ~= '' then
    table.insert(nextOps, opId)
end
nextSess.appliedWagerOps = nextOps

local okEncSess, updatedSess = pcall(cjson.encode, nextSess)
if not okEncSess then
    return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' })
end

local ok1, err1 = pcall(redis.call, 'SET', KEYS[2], updatedSess)
if not ok1 then
    return cjson.encode({ ok = false, error = 'WRITE_FAILED_SESSION', details = tostring(err1) })
end

tx.state = 'COMPLETED'
tx.updatedAt = nowMs
local okEncTx, updatedTx = pcall(cjson.encode, tx)
if okEncTx then
    pcall(redis.call, 'SET', KEYS[1], updatedTx)
end

return cjson.encode({ ok = true, alreadyApplied = false, session = nextSess, tx = tx })
`;

  static ATOMIC_REFUND_TX_LUA = `
local function check_type(key, expected)
    local t = redis.call('TYPE', key)
    local name = (type(t) == 'table' and t.ok) or tostring(t)
    if name ~= 'none' and name ~= expected then
        return false
    end
    return true
end

if not check_type(KEYS[1], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_TX_KEY' })
end
if not check_type(KEYS[2], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_ECON_KEY' })
end
if not check_type(KEYS[3], 'set') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_INDEX_KEY' })
end

local rawTx = redis.call('GET', KEYS[1])
if not rawTx or rawTx == '' then
    return cjson.encode({ ok = false, error = 'TX_NOT_FOUND' })
end
local okTx, tx = pcall(cjson.decode, rawTx)
if not okTx or type(tx) ~= 'table' then
    return cjson.encode({ ok = false, error = 'CORRUPTED_TX_DATA' })
end

local nowMs = tonumber(ARGV[1]) or 0
local opId = tostring(tx.opId or ARGV[2] or '')
local refundOpId = 'refund_tx:' .. opId
local debitOpId = 'debit_tx:' .. opId

local rawEcon = redis.call('GET', KEYS[2])
local user = { silver = 0, gold = 0, diamond = 0 }
if rawEcon and rawEcon ~= '' then
    local okEcon, parsed = pcall(cjson.decode, rawEcon)
    if not okEcon or type(parsed) ~= 'table' then
        return cjson.encode({ ok = false, error = 'CORRUPTED_USER_DATA' })
    end
    user = parsed
end
local ops = (type(user._ops) == 'table' and user._ops) or {}

if (opId ~= '' and ops[refundOpId] ~= nil) or tx.state == 'REFUNDED' or tx.state == 'REJECTED' then
    return cjson.encode({ ok = true, alreadyRefunded = true, applied = false, tx = tx })
end
if tx.state == 'SESSION_ACTIVE' or tx.state == 'COMPLETED' then
    return cjson.encode({ ok = false, error = 'OWNED_BY_SESSION', tx = tx })
end

local hasDebitLedger = (opId ~= '' and ops[debitOpId] ~= nil)
if tx.state == 'PENDING' and not hasDebitLedger then
    tx.state = 'REJECTED'
    tx.updatedAt = nowMs
    local okEnc, updatedTx = pcall(cjson.encode, tx)
    if not okEnc then return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' }) end
    local ok1, err1 = pcall(redis.call, 'SET', KEYS[1], updatedTx)
    if not ok1 then return cjson.encode({ ok = false, error = 'WRITE_FAILED_TX', details = tostring(err1) }) end
    return cjson.encode({ ok = true, alreadyRefunded = false, applied = false, rejectedPending = true, tx = tx })
end

if not hasDebitLedger and tx.state ~= 'BET_DEBITED' and tx.state ~= 'MESSAGE_CREATED' then
    return cjson.encode({ ok = false, error = 'INVALID_TX_STATE', state = tx.state })
end

local amount = tonumber(tx.amount)
local currency = tostring(tx.currency or '')
local userId = tostring(tx.userId or '')
if not amount or amount <= 0 or amount ~= math.floor(amount) or currency == '' or userId == '' then
    return cjson.encode({ ok = false, error = 'CORRUPTED_TX_DATA' })
end

local current = tonumber(user[currency] or 0)
if not current or current < 0 then
    return cjson.encode({ ok = false, error = 'CORRUPTED_USER_DATA' })
end

user[currency] = math.max(0, math.floor(current + amount))
-- Never prune _ops during live refund; unresolved settlements/txs retain idempotency safely
if opId ~= '' then
    ops[refundOpId] = { d = math.floor(amount), c = currency, t = nowMs }
end
user._ops = ops

tx.state = 'REFUNDED'
tx.refundedAt = nowMs
tx.updatedAt = nowMs

local okEncUser, updatedEcon = pcall(cjson.encode, user)
local okEncTx, updatedTx = pcall(cjson.encode, tx)
if not okEncUser or not okEncTx then
    return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' })
end

-- Single authoritative aggregate write (balance + refund ledger inside econKey)
local ok1, err1 = pcall(redis.call, 'SET', KEYS[2], updatedEcon)
if not ok1 then
    return cjson.encode({ ok = false, error = 'WRITE_FAILED_ECON', details = tostring(err1) })
end

pcall(redis.call, 'SET', KEYS[1], updatedTx)
pcall(redis.call, 'SADD', KEYS[3], userId)

return cjson.encode({ ok = true, alreadyRefunded = false, applied = true, user = user, tx = tx })
`;

  async getGameTransaction(guildId, opId) {
    if (this._useRedis) {
      return this._rGet(this._k.gameTx(guildId, opId));
    }
    const guild = await this._fileGetGuild(guildId);
    return guild.gameTransactions?.[opId] ?? null;
  }

  async createPendingGameTransaction({ guildId, opId, type, subAction = null, messageId = null, userId, currency, amount }) {
    const cleanAmount = Math.floor(Number(amount));
    if (!guildId || !opId || !type || !userId || !currency || !Number.isFinite(cleanAmount) || cleanAmount <= 0) {
      throw new Error('Invalid game transaction parameters');
    }
    await this._assertEconomyWriteAllowed();
    const existing = await this.getGameTransaction(guildId, opId);
    if (existing) return existing;

    const now = Date.now();
    const tx = {
      opId,
      guildId,
      type,
      ...(subAction ? { subAction } : {}),
      userId,
      currency,
      amount: cleanAmount,
      state: 'PENDING',
      messageId: messageId ? String(messageId) : null,
      createdAt: now,
      updatedAt: now
    };

    if (this._useRedis) {
      await this._registerGuild(guildId);
      const key = this._k.gameTx(guildId, opId);
      const setRes = await this._redis.set(key, JSON.stringify(tx), 'NX');
      if (setRes !== 'OK' && setRes !== true && setRes !== 1) {
        const raced = await this.getGameTransaction(guildId, opId);
        if (raced) return raced;
      }
      return tx;
    }

    const guild = await this._fileGetGuild(guildId);
    guild.gameTransactions[opId] ??= tx;
    await this._saveStrict();
    return guild.gameTransactions[opId];
  }

  async debitGameTransactionAtomic(guildId, opId) {
    await this._assertEconomyWriteAllowed();
    const tx = await this.getGameTransaction(guildId, opId);
    if (!tx) throw new Error(`Game transaction not found: ${opId}`);

    if (this._useRedis) {
      await this._registerGuild(guildId);
      await this._ensureEconUserKeyMigrated(guildId, tx.userId);
      const txKey = this._k.gameTx(guildId, opId);
      const econKey = this._k.economy(guildId, tx.userId);
      const memberIndexKey = this._k.economyMembers(guildId);
      const now = Date.now();

      if (typeof this._redis.eval === 'function') {
        let rawRes;
        try {
          rawRes = await this._redis.eval(
            StateStore.ATOMIC_GAME_DEBIT_TX_LUA,
            3,
            txKey,
            econKey,
            memberIndexKey,
            tx.currency,
            String(tx.amount),
            tx.userId,
            String(now),
            String(opId)
          );
        } catch (luaErr) {
          const msg = String(luaErr?.message ?? '');
          if (!/\b(?:NOSCRIPT|unknown command)\b/i.test(msg)) {
            throw luaErr;
          }
          rawRes = 1;
        }
        if (rawRes !== 1 && rawRes !== true) {
          const parsed = typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
          if (!parsed || typeof parsed !== 'object' || typeof parsed.ok !== 'boolean') {
            throw new Error('Invalid response from ATOMIC_GAME_DEBIT_TX_LUA');
          }
          return parsed.user ? { ...parsed, user: StateStore._sanitizePublicBalance(parsed.user) } : parsed;
        }
      }

      // Deterministic non-Lua mock fallback only
      return this._withEconomyLock(guildId, tx.userId, async () => {
        const freshTx = await this.getGameTransaction(guildId, opId);
        const user = await this._redisGetEconUser(guildId, tx.userId);
        const debitOpId = `debit_tx:${opId}`;
        if (user?._ops?.[debitOpId] || ['BET_DEBITED', 'MESSAGE_CREATED', 'SESSION_ACTIVE', 'COMPLETED'].includes(freshTx?.state)) {
          return { ok: true, alreadyDebited: true, user: StateStore._sanitizePublicBalance(user), tx: freshTx };
        }
        if (freshTx?.state !== 'PENDING') {
          return { ok: false, error: 'INVALID_TX_STATE', state: freshTx?.state };
        }
        const cur = Number(user[tx.currency] ?? 0);
        if (cur < tx.amount) {
          return { ok: false, error: 'INSUFFICIENT_FUNDS', user: StateStore._sanitizePublicBalance(user) };
        }
        user[tx.currency] = Math.max(0, Math.floor(cur - tx.amount));
        user._ops = { ...(user._ops ?? {}), [debitOpId]: { d: -tx.amount, c: tx.currency, t: now } };
        const nextTx = { ...freshTx, state: 'BET_DEBITED', updatedAt: now };
        await this._redis.set(econKey, JSON.stringify(user));
        await this._redis.set(txKey, JSON.stringify(nextTx)).catch(() => null);
        await this._redis.sadd(memberIndexKey, tx.userId).catch(() => null);
        return { ok: true, alreadyDebited: false, user: StateStore._sanitizePublicBalance(user), tx: nextTx };
      });
    }

    return this._withEconomyLock(guildId, tx.userId, async () => {
      const guild = await this._fileGetGuild(guildId);
      const curTx = guild.gameTransactions?.[opId];
      if (!curTx) throw new Error(`Game transaction not found: ${opId}`);
      guild.economy.users[tx.userId] ??= DEFAULT_ECONOMY_USER();
      const user = guild.economy.users[tx.userId];
      if (['BET_DEBITED', 'MESSAGE_CREATED', 'SESSION_ACTIVE'].includes(curTx.state)) {
        return { ok: true, alreadyDebited: true, user: { ...user }, tx: { ...curTx } };
      }
      if (curTx.state !== 'PENDING') {
        return { ok: false, error: 'INVALID_TX_STATE', state: curTx.state };
      }
      const cur = Number(user[curTx.currency] ?? 0);
      if (cur < curTx.amount) {
        return { ok: false, error: 'INSUFFICIENT_FUNDS', user: { ...user } };
      }
      const prevUser = { ...user };
      const prevTx = { ...curTx };
      user[curTx.currency] = Math.max(0, Math.floor(cur - curTx.amount));
      curTx.state = 'BET_DEBITED';
      curTx.updatedAt = Date.now();
      try {
        await this._saveStrict();
      } catch (err) {
        guild.economy.users[tx.userId] = prevUser;
        guild.gameTransactions[opId] = prevTx;
        throw err;
      }
      return { ok: true, alreadyDebited: false, user: { ...user }, tx: { ...curTx } };
    });
  }

  async markGameTransactionMessageCreated(guildId, opId, messageId) {
    if (!guildId || !opId || !messageId) return null;
    if (this._useRedis) {
      const tx = await this.getGameTransaction(guildId, opId);
      if (!tx || tx.state !== 'BET_DEBITED') return tx;
      const nextTx = { ...tx, state: 'MESSAGE_CREATED', messageId: String(messageId), updatedAt: Date.now() };
      await this._redis.set(this._k.gameTx(guildId, opId), JSON.stringify(nextTx));
      return nextTx;
    }
    const guild = await this._fileGetGuild(guildId);
    const curTx = guild.gameTransactions?.[opId];
    if (!curTx || curTx.state !== 'BET_DEBITED') return curTx ?? null;
    curTx.state = 'MESSAGE_CREATED';
    curTx.messageId = String(messageId);
    curTx.updatedAt = Date.now();
    await this._saveStrict();
    return { ...curTx };
  }

  async activateGameSessionFromTransaction(guildId, opId, type, messageId, session) {
    const payload = {
      ...session,
      opId,
      settlementState: session.settlementState || 'ACTIVE',
      expiresAt: session.expiresAt ?? ((Number(session.createdAt) || Date.now()) + StateStore.GAME_SESSION_STALE_MS)
    };

    if (this._useRedis) {
      await this._registerGuild(guildId);
      const txKey = this._k.gameTx(guildId, opId);
      const sessionKey = this._k.game(guildId, type, messageId);
      const sessionJson = JSON.stringify(payload);
      const now = Date.now();

      if (typeof this._redis.eval === 'function') {
        let rawRes;
        try {
          rawRes = await this._redis.eval(
            StateStore.ATOMIC_ACTIVATE_GAME_SESSION_LUA,
            2,
            txKey,
            sessionKey,
            sessionJson,
            String(messageId),
            String(now)
          );
        } catch (luaErr) {
          const msg = String(luaErr?.message ?? '');
          if (!/\b(?:NOSCRIPT|unknown command)\b/i.test(msg)) {
            throw luaErr;
          }
          rawRes = 1;
        }
        if (rawRes !== 1 && rawRes !== true) {
          const parsed = typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
          if (!parsed || typeof parsed !== 'object' || !parsed.ok) {
            throw new Error(`Failed to activate game session: ${parsed?.error || 'UNKNOWN'}`);
          }
          return payload;
        }
      }

      // Deterministic non-Lua mock fallback only
      const curTx = await this.getGameTransaction(guildId, opId);
      if (curTx && ['BET_DEBITED', 'MESSAGE_CREATED', 'SESSION_ACTIVE'].includes(curTx.state)) {
        await this._redis.set(sessionKey, sessionJson);
        const nextTx = { ...curTx, state: 'SESSION_ACTIVE', messageId: String(messageId), updatedAt: now };
        await this._redis.set(txKey, JSON.stringify(nextTx));
      }
      return payload;
    }

    const guild = await this._fileGetGuild(guildId);
    const curTx = guild.gameTransactions?.[opId];
    if (!curTx || !['BET_DEBITED', 'MESSAGE_CREATED', 'SESSION_ACTIVE'].includes(curTx.state)) {
      throw new Error(`Invalid game transaction state for activation: ${curTx?.state}`);
    }
    const prevTx = { ...curTx };
    guild.gameSessions[type] ??= {};
    guild.gameSessions[type][messageId] = payload;
    curTx.state = 'SESSION_ACTIVE';
    curTx.messageId = String(messageId);
    curTx.updatedAt = Date.now();
    try {
      await this._saveStrict();
    } catch (err) {
      delete guild.gameSessions[type][messageId];
      guild.gameTransactions[opId] = prevTx;
      throw err;
    }
    return payload;
  }

  async commitInGameWagerToSession(guildId, opId, type, messageId, expectedVersion, nextSession) {
    const now = Date.now();
    const expectedVer = Number.isFinite(Number(expectedVersion)) ? Number(expectedVersion) : 0;

    if (this._useRedis) {
      await this._registerGuild(guildId);
      const txKey = this._k.gameTx(guildId, opId);
      const sessionKey = this._k.game(guildId, type, messageId);
      const sessionJson = JSON.stringify(nextSession);

      if (typeof this._redis.eval === 'function') {
        let rawRes;
        try {
          rawRes = await this._redis.eval(
            StateStore.ATOMIC_IN_GAME_WAGER_SESSION_LUA,
            2,
            txKey,
            sessionKey,
            String(expectedVer),
            sessionJson,
            String(opId),
            String(now)
          );
        } catch (luaErr) {
          const msg = String(luaErr?.message ?? '');
          if (!/\b(?:NOSCRIPT|unknown command)\b/i.test(msg)) {
            throw luaErr;
          }
          rawRes = 1;
        }
        if (rawRes !== 1 && rawRes !== true) {
          const parsed = typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
          if (!parsed || typeof parsed !== 'object' || typeof parsed.ok !== 'boolean') {
            throw new Error('Invalid response from ATOMIC_IN_GAME_WAGER_SESSION_LUA');
          }
          if (!parsed.ok) {
            throw new Error(`Failed to commit in-game wager: ${parsed.error || 'UNKNOWN'}`);
          }
          return { alreadyApplied: Boolean(parsed.alreadyApplied), session: parsed.session, tx: parsed.tx };
        }
      }

      // Deterministic non-Lua mock fallback only
      return this.withGameSessionLock(guildId, type, messageId, async () => {
        const curTx = await this.getGameTransaction(guildId, opId);
        const curSess = await this.getGameSession(guildId, type, messageId);
        if (!curTx) throw new Error(`Failed to commit in-game wager: TX_NOT_FOUND`);
        if (!curSess) throw new Error(`Failed to commit in-game wager: SESSION_NOT_FOUND`);
        const existingOps = Array.isArray(curSess.appliedWagerOps) ? curSess.appliedWagerOps : [];
        if (existingOps.includes(opId)) {
          return { alreadyApplied: true, session: curSess, tx: curTx };
        }
        const curVer = Number(curSess.version ?? 0) || 0;
        if (curVer !== expectedVer) {
          throw new Error('Failed to commit in-game wager: VERSION_CONFLICT');
        }
        if (!['BET_DEBITED', 'MESSAGE_CREATED'].includes(curTx.state)) {
          throw new Error(`Failed to commit in-game wager: INVALID_TX_STATE:${curTx.state}`);
        }
        const committedSess = {
          ...nextSession,
          version: curVer + 1,
          appliedWagerOps: [...existingOps, opId]
        };
        await this._redis.set(sessionKey, JSON.stringify(committedSess));
        const nextTx = { ...curTx, state: 'COMPLETED', updatedAt: now };
        await this._redis.set(txKey, JSON.stringify(nextTx)).catch(() => null);
        return { alreadyApplied: false, session: committedSess, tx: nextTx };
      });
    }

    return this.withGameSessionLock(guildId, type, messageId, async () => {
      const guild = await this._fileGetGuild(guildId);
      const curTx = guild.gameTransactions?.[opId];
      const curSess = guild.gameSessions?.[type]?.[messageId];
      if (!curTx) throw new Error(`Failed to commit in-game wager: TX_NOT_FOUND`);
      if (!curSess) throw new Error(`Failed to commit in-game wager: SESSION_NOT_FOUND`);
      const existingOps = Array.isArray(curSess.appliedWagerOps) ? curSess.appliedWagerOps : [];
      if (existingOps.includes(opId)) {
        return { alreadyApplied: true, session: curSess, tx: curTx };
      }
      const curVer = Number(curSess.version ?? 0) || 0;
      if (curVer !== expectedVer) {
        throw new Error('Failed to commit in-game wager: VERSION_CONFLICT');
      }
      if (!['BET_DEBITED', 'MESSAGE_CREATED'].includes(curTx.state)) {
        throw new Error(`Failed to commit in-game wager: INVALID_TX_STATE:${curTx.state}`);
      }
      const prevSess = structuredClone(curSess);
      const prevTx = { ...curTx };
      const committedSess = {
        ...nextSession,
        version: curVer + 1,
        appliedWagerOps: [...existingOps, opId]
      };
      guild.gameSessions[type][messageId] = committedSess;
      curTx.state = 'COMPLETED';
      curTx.updatedAt = now;
      try {
        await this._saveStrict();
      } catch (err) {
        guild.gameSessions[type][messageId] = prevSess;
        guild.gameTransactions[opId] = prevTx;
        throw err;
      }
      return { alreadyApplied: false, session: committedSess, tx: { ...curTx } };
    });
  }

  async refundGameTransactionAtomic(guildId, opId) {
    const tx = await this.getGameTransaction(guildId, opId);
    if (!tx) return { refunded: false, alreadyRefunded: false };

    if (this._useRedis) {
      await this._registerGuild(guildId);
      await this._ensureEconUserKeyMigrated(guildId, tx.userId);
      const txKey = this._k.gameTx(guildId, opId);
      const econKey = this._k.economy(guildId, tx.userId);
      const memberIndexKey = this._k.economyMembers(guildId);
      const now = Date.now();

      if (typeof this._redis.eval === 'function') {
        let rawRes;
        try {
          rawRes = await this._redis.eval(
            StateStore.ATOMIC_REFUND_TX_LUA,
            3,
            txKey,
            econKey,
            memberIndexKey,
            String(now),
            String(opId)
          );
        } catch (luaErr) {
          const msg = String(luaErr?.message ?? '');
          if (!/\b(?:NOSCRIPT|unknown command)\b/i.test(msg)) {
            throw luaErr;
          }
          rawRes = 1;
        }
        if (rawRes !== 1 && rawRes !== true) {
          const parsed = typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
          if (!parsed || typeof parsed !== 'object' || typeof parsed.ok !== 'boolean') {
            throw new Error('Invalid response from ATOMIC_REFUND_TX_LUA');
          }
          if (!parsed.ok) {
            if (parsed.error === 'OWNED_BY_SESSION') {
              return { refunded: false, ownedBySession: true, tx: parsed.tx };
            }
            throw new Error(`Atomic tx refund failed: ${parsed.error}`);
          }
          if (typeof this._redis.expire === 'function') {
            await this._redis.expire(txKey, StateStore.GAME_REFUND_CLAIM_TTL_S).catch(() => null);
          }
          return {
            refunded: Boolean(parsed.applied),
            alreadyRefunded: Boolean(parsed.alreadyRefunded),
            rejectedPending: Boolean(parsed.rejectedPending),
            user: parsed.user ? StateStore._sanitizePublicBalance(parsed.user) : null
          };
        }
      }

      return this._withEconomyLock(guildId, tx.userId, async () => {
        const freshTx = await this.getGameTransaction(guildId, opId);
        const user = await this._redisGetEconUser(guildId, (freshTx ?? tx).userId);
        const refundOpId = `refund_tx:${opId}`;
        const debitOpId = `debit_tx:${opId}`;
        if (!freshTx || user?._ops?.[refundOpId] || ['REFUNDED', 'REJECTED'].includes(freshTx.state)) {
          return { refunded: false, alreadyRefunded: true };
        }
        if (['SESSION_ACTIVE', 'COMPLETED'].includes(freshTx.state)) {
          return { refunded: false, ownedBySession: true };
        }
        if (freshTx.state === 'PENDING' && !user?._ops?.[debitOpId]) {
          await this._redis.set(txKey, JSON.stringify({ ...freshTx, state: 'REJECTED', updatedAt: now }));
          return { refunded: false, rejectedPending: true };
        }
        user[freshTx.currency] = Math.max(0, Math.floor((user[freshTx.currency] ?? 0) + freshTx.amount));
        user._ops = { ...(user._ops ?? {}), [refundOpId]: { d: freshTx.amount, c: freshTx.currency, t: now } };
        const nextTx = { ...freshTx, state: 'REFUNDED', refundedAt: now, updatedAt: now };
        await this._redis.set(econKey, JSON.stringify(user));
        await this._redis.set(txKey, JSON.stringify(nextTx)).catch(() => null);
        await this._redis.sadd(memberIndexKey, freshTx.userId).catch(() => null);
        if (typeof this._redis.expire === 'function') {
          await this._redis.expire(txKey, StateStore.GAME_REFUND_CLAIM_TTL_S).catch(() => null);
        }
        return { refunded: true, alreadyRefunded: false, user: StateStore._sanitizePublicBalance(user) };
      });
    }

    return this._withEconomyLock(guildId, tx.userId, async () => {
      const guild = await this._fileGetGuild(guildId);
      const curTx = guild.gameTransactions?.[opId];
      if (!curTx || ['REFUNDED', 'REJECTED'].includes(curTx.state)) {
        return { refunded: false, alreadyRefunded: true };
      }
      if (['SESSION_ACTIVE', 'COMPLETED'].includes(curTx.state)) {
        return { refunded: false, ownedBySession: true };
      }
      const prevTx = { ...curTx };
      if (curTx.state === 'PENDING') {
        curTx.state = 'REJECTED';
        curTx.updatedAt = Date.now();
        try {
          await this._saveStrict();
        } catch (err) {
          guild.gameTransactions[opId] = prevTx;
          throw err;
        }
        return { refunded: false, rejectedPending: true };
      }
      const hadUser = Object.prototype.hasOwnProperty.call(guild.economy.users, curTx.userId);
      const prevUser = hadUser ? { ...guild.economy.users[curTx.userId] } : null;
      guild.economy.users[curTx.userId] ??= DEFAULT_ECONOMY_USER();
      const user = guild.economy.users[curTx.userId];
      user[curTx.currency] = Math.max(0, Math.floor((user[curTx.currency] ?? 0) + curTx.amount));
      curTx.state = 'REFUNDED';
      curTx.refundedAt = Date.now();
      curTx.updatedAt = Date.now();
      try {
        await this._saveStrict();
      } catch (err) {
        if (hadUser) guild.economy.users[curTx.userId] = prevUser;
        else delete guild.economy.users[curTx.userId];
        guild.gameTransactions[opId] = prevTx;
        throw err;
      }
      return { refunded: true, alreadyRefunded: false, user: { ...user } };
    });
  }

  async markGameSessionSettlement(guildId, type, messageId, settlementState, extra = {}) {
    if (!guildId || !type || !messageId || !settlementState) return null;
    const statusMap = {
      SETTLEMENT_PENDING: 'settlement_pending',
      SETTLED_WIN: 'settled_win',
      SETTLED_LOSS: 'settled_loss',
      SETTLED_CANCELLED: 'settled_cancelled'
    };
    const nextStatus = statusMap[settlementState] || settlementState.toLowerCase();

    const applyUpdate = async () => {
      const existing = await this.getGameSession(guildId, type, messageId);
      if (!existing) return null;
      const nextSession = {
        ...existing,
        status: nextStatus,
        settlementState,
        settledAt: existing.settledAt ?? Date.now(),
        ...(extra.outcomes !== undefined ? { outcomes: extra.outcomes } : {}),
        ...(extra.totalPayout !== undefined ? { totalPayout: extra.totalPayout } : {})
      };
      if (this._useRedis) {
        await this._redis.set(this._k.game(guildId, type, messageId), JSON.stringify(nextSession));
        return nextSession;
      }
      const guild = await this._fileGetGuild(guildId);
      guild.gameSessions[type] ??= {};
      guild.gameSessions[type][messageId] = nextSession;
      await this._saveStrict();
      return nextSession;
    };

    if (extra.lockHeld) {
      return applyUpdate();
    }
    return this.withGameSessionLock(guildId, type, messageId, applyUpdate);
  }

  async setGameSession(guildId, type, messageId, session) {
    const payload = {
      ...session,
      expiresAt: session.expiresAt ?? ((Number(session.createdAt) || Date.now()) + StateStore.GAME_SESSION_STALE_MS)
    };
    if (this._useRedis) {
      await this._registerGuild(guildId);
      // Persist durably without destructive EX auto-deletion while escrowed bets remain unresolved
      await this._redis.set(
        this._k.game(guildId, type, messageId),
        JSON.stringify(payload)
      );
      return payload;
    }
    const guild = await this._fileGetGuild(guildId);
    guild.gameSessions[type] ??= {};
    guild.gameSessions[type][messageId] = payload;
    await this._save();
    return payload;
  }

  async deleteGameSession(guildId, type, messageId, options = {}) {
    if (this._useRedis) {
      await this._rDel(this._k.game(guildId, type, messageId));
      return;
    }
    const guild = await this._fileGetGuild(guildId);
    if (guild.gameSessions?.[type]) {
      const existed = Object.prototype.hasOwnProperty.call(guild.gameSessions[type], messageId);
      const prev = guild.gameSessions[type][messageId];
      delete guild.gameSessions[type][messageId];
      try {
        if (options.strict) await this._saveStrict();
        else await this._save();
      } catch (err) {
        if (existed) guild.gameSessions[type][messageId] = prev;
        throw err;
      }
    }
  }

  _collectGameRefundEntries(type, session) {
    if (!session || session.status !== 'active' || !session.currency) return [];
    const perUser = new Map();

    if (type === 'blackjack' && Array.isArray(session.players)) {
      for (const player of session.players) {
        if (!player?.userId) continue;
        const totalBet = Array.isArray(player.hands)
          ? player.hands.reduce((sum, h) => sum + (Number(h?.bet) > 0 ? Number(h.bet) : 0), 0)
          : (Number(player.bet) > 0 ? Number(player.bet) : 0);
        if (totalBet > 0) {
          perUser.set(player.userId, (perUser.get(player.userId) ?? 0) + totalBet);
        }
      }
    }

    if (perUser.size === 0 && session.userId && Number(session.bet) > 0) {
      perUser.set(session.userId, Number(session.bet));
    }

    return [...perUser.entries()].map(([userId, amount]) => ({ userId, amount }));
  }

  async _lockedNonLuaMockRefundFallback(guildId, type, messageId, userId, currency, amount) {
    return this._withEconomyLock(guildId, userId, async () => {
      const claimKey = this._k.gameRefundClaim(guildId, type, messageId, userId);
      const existingClaim = await this._redis.get(claimKey).catch(() => null);
      const user = await this._redisGetEconUser(guildId, userId);
      const opId = `settle:${type}:${messageId}:${userId}`;
      const ops = (user._ops && typeof user._ops === 'object') ? user._ops : {};
      if (existingClaim || ops[opId]) {
        return { applied: false, alreadyRefunded: true };
      }
      const now = Date.now();
      user[currency] = Math.max(0, Math.floor((user[currency] ?? 0) + amount));
      user._ops = { ...ops, [opId]: { d: amount, c: currency, t: now } };
      const econKey = this._k.economy(guildId, userId);
      if (typeof this._redis.pipeline === 'function') {
        await this._redis.pipeline([['SET', econKey, JSON.stringify(user)]]);
      } else {
        await this._redis.set(econKey, JSON.stringify(user));
      }
      await this._redis.sadd(this._k.economyMembers(guildId), userId).catch(() => null);
      return { applied: true, alreadyRefunded: false, user: StateStore._sanitizePublicBalance(user) };
    });
  }

  async applyGameSettlementAtomic(guildId, type, messageId, userId, currency, rawAmount) {
    const amount = Math.floor(Number(rawAmount));
    if (!Number.isFinite(amount) || amount <= 0 || !userId || !currency) {
      return { applied: false, alreadyRefunded: false };
    }

    if (this._useRedis) {
      await this._registerGuild(guildId);
      await this._ensureEconUserKeyMigrated(guildId, userId);
      const econKey = this._k.economy(guildId, userId);
      const memberIndexKey = this._k.economyMembers(guildId);
      const claimKey = this._k.gameRefundClaim(guildId, type, messageId, userId);
      const opId = `settle:${type}:${messageId}:${userId}`;
      const now = Date.now();

      if (typeof this._redis.eval !== 'function') {
        return this._lockedNonLuaMockRefundFallback(guildId, type, messageId, userId, currency, amount);
      }

      let rawRes;
      try {
        rawRes = await this._redis.eval(
          StateStore.ATOMIC_GAME_REFUND_LUA,
          3,
          econKey,
          memberIndexKey,
          claimKey,
          currency,
          String(amount),
          userId,
          opId,
          String(now)
        );
      } catch (luaErr) {
        const msg = String(luaErr?.message ?? '');
        const isDeterministicUnsupported = /\b(?:NOSCRIPT|unknown command)\b/i.test(msg);
        if (isDeterministicUnsupported) {
          return this._lockedNonLuaMockRefundFallback(guildId, type, messageId, userId, currency, amount);
        }
        throw luaErr;
      }

      if (rawRes === 1 || rawRes === true) {
        // Test stub without Lua JSON support (e.g. generic eval returning literal 1)
        return this._lockedNonLuaMockRefundFallback(guildId, type, messageId, userId, currency, amount);
      }

      const parsed = typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
      if (!parsed || typeof parsed !== 'object' || typeof parsed.ok !== 'boolean') {
        throw new Error('Invalid response from ATOMIC_GAME_REFUND_LUA');
      }
      if (!parsed.ok) {
        throw new Error(`Atomic game refund failed: ${parsed.error || 'UNKNOWN'}`);
      }
      return {
        applied: Boolean(parsed.applied),
        alreadyRefunded: Boolean(parsed.alreadyRefunded),
        user: parsed.user ? StateStore._sanitizePublicBalance(parsed.user) : null
      };
    }

    // File fallback: commit both user balance AND refund claim atomically in one rename()
    return this._withEconomyLock(guildId, userId, async () => {
      const guild = await this._fileGetGuild(guildId);
      const claimId = `${type}:${messageId}:${userId}`;
      if (guild.refundedGameSessions[claimId]) {
        return { applied: false, alreadyRefunded: true };
      }

      const hadUser = Object.prototype.hasOwnProperty.call(guild.economy.users, userId);
      const prevUserSnapshot = hadUser ? { ...guild.economy.users[userId] } : null;

      guild.economy.users[userId] ??= DEFAULT_ECONOMY_USER();
      const user = guild.economy.users[userId];
      user[currency] = Math.max(0, Math.floor((user[currency] ?? 0) + amount));
      guild.refundedGameSessions[claimId] = Date.now();

      try {
        await this._saveStrict();
      } catch (err) {
        if (hadUser) guild.economy.users[userId] = prevUserSnapshot;
        else delete guild.economy.users[userId];
        delete guild.refundedGameSessions[claimId];
        throw err;
      }

      return { applied: true, alreadyRefunded: false, user: { ...user } };
    });
  }

  async _expireRefundClaimTombstones(guildId, type, messageId, entries, opId = null) {
    if (this._useRedis) {
      if (typeof this._redis.expire !== 'function') return;
      for (const entry of entries) {
        await this._redis
          .expire(this._k.gameRefundClaim(guildId, type, messageId, entry.userId), StateStore.GAME_REFUND_CLAIM_TTL_S)
          .catch(() => null);
      }
      if (opId) {
        await this._redis
          .expire(this._k.gameTx(guildId, opId), StateStore.GAME_REFUND_CLAIM_TTL_S)
          .catch(() => null);
      }
      return;
    }

    const guild = await this._fileGetGuild(guildId);
    const now = Date.now();
    const maxRetentionMs = StateStore.GAME_REFUND_CLAIM_TTL_S * 1000;
    let changed = false;
    for (const [k, ts] of Object.entries(guild.refundedGameSessions)) {
      if (!Number.isFinite(ts) || now - ts > maxRetentionMs) {
        const [kType, kMsgId] = k.split(':');
        if (!guild.gameSessions?.[kType]?.[kMsgId]) {
          delete guild.refundedGameSessions[k];
          changed = true;
        }
      }
    }
    for (const [k, tx] of Object.entries(guild.gameTransactions ?? {})) {
      const ts = Number(tx?.updatedAt ?? tx?.createdAt);
      const isTerminal = ['REFUNDED', 'REJECTED', 'SETTLED_WIN', 'SETTLED_LOSS', 'SETTLED_CANCELLED'].includes(tx?.state);
      const ownerGone = !tx?.messageId || !guild.gameSessions?.[tx?.type]?.[tx?.messageId];
      if (isTerminal && ownerGone && (!Number.isFinite(ts) || now - ts > maxRetentionMs)) {
        delete guild.gameTransactions[k];
        changed = true;
      }
    }
    if (changed) {
      await this._save().catch(() => null);
    }
  }

  async _refundAndDeleteGameSessionUnlocked(guildId, type, messageId, options = {}) {
    const session = await this.getGameSession(guildId, type, messageId);
    if (!session) return { refunded: false, deleted: false };

    const settlementState = String(session.settlementState || '').toUpperCase();
    const statusLower = String(session.status || '').toLowerCase();

    // Terminal already-settled sessions (loss, win, canceled) MUST NEVER be refunded as abandoned bets!
    if (
      ['SETTLED_LOSS', 'SETTLED_WIN', 'SETTLED_CANCELLED'].includes(settlementState) ||
      ['settled_loss', 'settled_win', 'settled_cancelled', 'finished'].includes(statusLower)
    ) {
      const entries = this._collectGameRefundEntries(type, { ...session, status: 'active' });
      await this.deleteGameSession(guildId, type, messageId, { strict: true });
      await this._expireRefundClaimTombstones(guildId, type, messageId, entries, session.opId);
      return { refunded: false, deleted: true, terminalState: settlementState || statusLower };
    }

    // Interrupted SETTLEMENT_PENDING: finish paying only positive outcomes (idempotently), zero refund for losses
    if (settlementState === 'SETTLEMENT_PENDING' || statusLower === 'settlement_pending') {
      const outcomes = Array.isArray(session.outcomes) ? session.outcomes : [];
      let settledAny = false;
      let hadFailure = false;
      for (const item of outcomes) {
        const payout = Math.floor(Number(item?.payout ?? 0));
        if (payout > 0 && item?.userId && session.currency) {
          try {
            const res = await this.applyGameSettlementAtomic(guildId, type, messageId, item.userId, session.currency, payout);
            if (res.applied) settledAny = true;
          } catch (err) {
            hadFailure = true;
            console.warn(`[StateStore] Pending settlement recovery failed for ${type}:${guildId}:${messageId}:${item.userId}: ${err.message}`);
          }
        }
      }
      if (hadFailure) {
        return { refunded: settledAny, deleted: false, partialFailure: true };
      }
      const entries = outcomes.map((o) => ({ userId: o.userId })).filter((o) => o.userId);
      await this.deleteGameSession(guildId, type, messageId, { strict: true });
      await this._expireRefundClaimTombstones(guildId, type, messageId, entries, session.opId);
      return { refunded: settledAny, deleted: true, terminalState: 'SETTLEMENT_PENDING_RECOVERED' };
    }

    if (statusLower !== 'active') {
      await this.deleteGameSession(guildId, type, messageId, { strict: true });
      await this._expireRefundClaimTombstones(guildId, type, messageId, [], session.opId);
      return { refunded: false, deleted: true };
    }

    if (Number.isFinite(options.onlyIfStaleAgeMs)) {
      const age = session.createdAt ? Date.now() - session.createdAt : options.onlyIfStaleAgeMs + 1;
      if (age < options.onlyIfStaleAgeMs) {
        return { refunded: false, deleted: false, skipped: true };
      }
    }

    const entries = this._collectGameRefundEntries(type, session);
    let refunded = false;
    let hadFailure = false;

    for (const entry of entries) {
      try {
        const res = await this.applyGameSettlementAtomic(
          guildId,
          type,
          messageId,
          entry.userId,
          session.currency,
          entry.amount
        );
        if (res.applied) refunded = true;
      } catch (err) {
        hadFailure = true;
        console.warn(`[StateStore] Atomic refund failed for ${type}:${guildId}:${messageId}:${entry.userId}: ${err.message}`);
      }
    }

    if (hadFailure) {
      return { refunded, deleted: false, partialFailure: true };
    }

    await this.deleteGameSession(guildId, type, messageId, { strict: true });
    await this._expireRefundClaimTombstones(guildId, type, messageId, entries, session.opId);
    return { refunded, deleted: true };
  }

  async refundAndDeleteGameSession(guildId, type, messageId, options = {}) {
    if (options.lockHeld) {
      return this._refundAndDeleteGameSessionUnlocked(guildId, type, messageId, options);
    }
    return this.withGameSessionLock(guildId, type, messageId, () =>
      this._refundAndDeleteGameSessionUnlocked(guildId, type, messageId, options)
    );
  }

  async purgeStaleGameSessions(maxAgeMs = StateStore.GAME_SESSION_STALE_MS, options = {}) {
    const stats = { totalScanned: 0, purged: 0, skipped: 0, failed: 0, txRecovered: 0, tombstonesExpired: 0 };
    const txStaleMs = Number.isFinite(options.recoverTxAgeMs)
      ? options.recoverTxAgeMs
      : (maxAgeMs === 0 ? 0 : StateStore.GAME_TX_STALE_MS);

    if (!this._useRedis) {
      await this.ready;
      // 1. Recover incomplete pre-session transactions in file mode
      const txTargets = [];
      for (const [guildId, guild] of Object.entries(this.cache.guilds ?? {})) {
        for (const opId of Object.keys(guild.gameTransactions ?? {})) {
          txTargets.push([guildId, opId]);
        }
      }
      for (const [guildId, opId] of txTargets) {
        try {
          const tx = await this.getGameTransaction(guildId, opId);
          if (!tx) continue;
          const age = tx.createdAt ? Date.now() - tx.createdAt : txStaleMs + 1;
          if (['PENDING', 'BET_DEBITED', 'MESSAGE_CREATED'].includes(tx.state) && age >= txStaleMs) {
            if (tx.messageId) {
              const sess = await this.getGameSession(guildId, tx.type, tx.messageId);
              const isInGameWager = Boolean(tx.subAction);
              const inGameApplied = Array.isArray(sess?.appliedWagerOps) && sess.appliedWagerOps.includes(opId);
              if (sess && (!isInGameWager || inGameApplied)) {
                const guildObj = await this._fileGetGuild(guildId);
                guildObj.gameTransactions[opId].state = isInGameWager ? 'COMPLETED' : 'SESSION_ACTIVE';
                guildObj.gameTransactions[opId].updatedAt = Date.now();
                await this._saveStrict();
                continue;
              }
            }
            const r = await this.refundGameTransactionAtomic(guildId, opId);
            if (r.refunded || r.rejectedPending) stats.txRecovered++;
          }
        } catch (err) {
          stats.failed++;
          console.warn(`[StateStore] purge file tx failed for ${guildId}:${opId}:`, err.message);
        }
      }

      // 2. Process game sessions
      const targets = [];
      for (const [guildId, guild] of Object.entries(this.cache.guilds ?? {})) {
        for (const type of ['blackjack', 'poker']) {
          for (const msgId of Object.keys(guild.gameSessions?.[type] ?? {})) {
            targets.push([guildId, type, msgId]);
          }
        }
      }
      stats.totalScanned = targets.length;
      for (const [guildId, type, msgId] of targets) {
        try {
          const res = await this.refundAndDeleteGameSession(guildId, type, msgId, { onlyIfStaleAgeMs: maxAgeMs });
          if (res.deleted) stats.purged++;
          else if (res.skipped) stats.skipped++;
          else if (res.partialFailure) stats.failed++;
        } catch (err) {
          stats.failed++;
          console.warn(`[StateStore] purge file session failed for ${type}:${guildId}:${msgId}:`, err.message);
        }
      }
      for (const guildId of Object.keys(this.cache.guilds ?? {})) {
        await this._expireRefundClaimTombstones(guildId, '', '', []);
      }
      return stats;
    }

    // 1. Recover incomplete pre-session transactions ({guild:*}:game_tx:*)
    try {
      const txKeys = await this._redis.keys('{guild:*}:game_tx:*');
      for (const txKey of (txKeys ?? [])) {
        const match = txKey.match(/^(?:\{guild:([^}]+)\}|guild:([^:]+)):game_tx:(.+)$/);
        if (!match) continue;
        const guildId = match[1] || match[2];
        const opId = match[3];
        try {
          const tx = await this.getGameTransaction(guildId, opId);
          if (!tx) continue;
          const age = tx.createdAt ? Date.now() - tx.createdAt : txStaleMs + 1;
          if (['PENDING', 'BET_DEBITED', 'MESSAGE_CREATED'].includes(tx.state)) {
            if (tx.messageId) {
              const existingSess = await this.getGameSession(guildId, tx.type, tx.messageId);
              const isInGameWager = Boolean(tx.subAction);
              const inGameApplied = Array.isArray(existingSess?.appliedWagerOps) && existingSess.appliedWagerOps.includes(opId);
              if (existingSess && (!isInGameWager || inGameApplied)) {
                await this._redis.set(
                  txKey,
                  JSON.stringify({ ...tx, state: isInGameWager ? 'COMPLETED' : 'SESSION_ACTIVE', updatedAt: Date.now() })
                );
                continue;
              }
            }
            if (age >= txStaleMs) {
              const r = await this.refundGameTransactionAtomic(guildId, opId);
              if (r.refunded || r.rejectedPending) stats.txRecovered++;
            }
          } else if (tx.state === 'SESSION_ACTIVE' || tx.state === 'COMPLETED') {
            const ownerExists = tx.messageId
              ? await this._redis.get(this._k.game(guildId, tx.type, tx.messageId)).catch(() => 'UNKNOWN')
              : null;
            if (!ownerExists && typeof this._redis.ttl === 'function' && typeof this._redis.expire === 'function') {
              const ttl = await this._redis.ttl(txKey).catch(() => null);
              if (ttl === -1) {
                await this._redis.expire(txKey, StateStore.GAME_REFUND_CLAIM_TTL_S).catch(() => null);
                stats.tombstonesExpired++;
              }
            }
          } else if (['REFUNDED', 'REJECTED', 'SETTLED_WIN', 'SETTLED_LOSS', 'SETTLED_CANCELLED'].includes(tx.state)) {
            if (typeof this._redis.ttl === 'function' && typeof this._redis.expire === 'function') {
              const ttl = await this._redis.ttl(txKey).catch(() => null);
              if (ttl === -1) {
                await this._redis.expire(txKey, StateStore.GAME_REFUND_CLAIM_TTL_S).catch(() => null);
                stats.tombstonesExpired++;
              }
            }
          }
        } catch (err) {
          stats.failed++;
          console.warn(`[StateStore] purge: tx failed for ${txKey}:`, err.message);
        }
      }
    } catch (err) {
      stats.failed++;
      console.warn('[StateStore] purge: KEYS failed for game_tx:', err.message);
    }

    // 2. Recover/cleanup game sessions ({guild:*}:game:{type}:*)
    for (const type of ['blackjack', 'poker']) {
      let keys;
      try {
        keys = await this._redis.keys(`{guild:*}:game:${type}:*`);
      } catch (err) {
        stats.failed++;
        console.warn(`[StateStore] purge: KEYS failed for ${type}:`, err.message);
        continue;
      }

      for (const key of (keys ?? [])) {
        stats.totalScanned++;
        try {
          const match = key.match(/^(?:\{guild:([^}]+)\}|guild:([^:]+)):game:[^:]+:(.+)$/);
          if (!match) {
            await this._rDel(key);
            stats.purged++;
            continue;
          }
          const guildId = match[1] || match[2];
          const messageId = match[3];
          const res = await this.refundAndDeleteGameSession(guildId, type, messageId, { onlyIfStaleAgeMs: maxAgeMs });
          if (res.deleted) stats.purged++;
          else if (res.skipped) stats.skipped++;
          else if (res.partialFailure) stats.failed++;
        } catch (err) {
          stats.failed++;
          console.warn(`[StateStore] purge: failed for key ${key}:`, err.message);
        }
      }
    }

    // 3. Tombstone GC sweep: expire orphaned {guild:*}:game_refund:* keys whose session is already gone
    if (typeof this._redis.ttl === 'function' && typeof this._redis.expire === 'function') {
      try {
        const claimKeys = await this._redis.keys('{guild:*}:game_refund:*');
        for (const claimKey of (claimKeys ?? [])) {
          const match = claimKey.match(/^(?:\{guild:([^}]+)\}|guild:([^:]+)):game_refund:([^:]+):([^:]+):(.+)$/);
          if (!match) continue;
          const guildId = match[1] || match[2];
          const type = match[3];
          const messageId = match[4];
          try {
            const ttl = await this._redis.ttl(claimKey);
            if (ttl !== -1) continue;
            const owningSession = await this._redis.get(this._k.game(guildId, type, messageId));
            if (!owningSession) {
              await this._redis.expire(claimKey, StateStore.GAME_REFUND_CLAIM_TTL_S);
              stats.tombstonesExpired++;
            }
          } catch (err) {
            stats.failed++;
            console.warn(`[StateStore] purge: tombstone GC failed for ${claimKey}:`, err.message);
          }
        }
      } catch (err) {
        stats.failed++;
        console.warn('[StateStore] purge: KEYS failed for game_refund:', err.message);
      }
    }

    if (stats.purged > 0) console.log(`[StateStore] Purged ${stats.purged} stale game session(s) from Redis.`);

    // 4. Safe completed-ledger GC: NEVER prune any op referenced by a live transaction or unresolved session
    if (options.pruneCompletedOps === true || stats.purged > 0 || stats.txRecovered > 0 || stats.tombstonesExpired > 0) {
      await this._pruneGuildCompletedOps(options).catch((err) => {
        stats.failed++;
        console.warn('[StateStore] purge: _pruneGuildCompletedOps failed:', err.message);
      });
    }

    return stats;
  }

  async _collectProtectedEconomyOpIds(guildId) {
    const protectedOps = new Set();

    if (this._useRedis) {
      const txKeys = (await this._redis.keys(`{guild:${guildId}}:game_tx:*`)) ?? [];
      for (const txKey of txKeys) {
        const tx = await this._rGet(txKey).catch(() => null);
        if (!tx?.opId) continue;
        // Retain all ids referenced by any existing game_tx (even recently terminal until tx TTL expires)
        protectedOps.add(`debit_tx:${tx.opId}`);
        protectedOps.add(`refund_tx:${tx.opId}`);
        if (tx.type && tx.messageId && tx.userId) {
          protectedOps.add(`settle:${tx.type}:${tx.messageId}:${tx.userId}`);
        }
      }

      for (const type of ['blackjack', 'poker']) {
        const sessKeys = (await this._redis.keys(`{guild:${guildId}}:game:${type}:*`)) ?? [];
        for (const sessKey of sessKeys) {
          const match = sessKey.match(/^(?:\{guild:[^}]+\}|guild:[^:]+):game:[^:]+:(.+)$/);
          const msgId = match?.[1];
          const sess = await this._rGet(sessKey).catch(() => null);
          if (!sess) continue;
          if (sess.opId) {
            protectedOps.add(`debit_tx:${sess.opId}`);
            protectedOps.add(`refund_tx:${sess.opId}`);
          }
          if (Array.isArray(sess.appliedWagerOps)) {
            for (const wop of sess.appliedWagerOps) {
              protectedOps.add(`debit_tx:${wop}`);
              protectedOps.add(`refund_tx:${wop}`);
            }
          }
          if (msgId) {
            if (sess.userId) protectedOps.add(`settle:${type}:${msgId}:${sess.userId}`);
            if (Array.isArray(sess.players)) {
              for (const p of sess.players) {
                if (p?.userId) protectedOps.add(`settle:${type}:${msgId}:${p.userId}`);
              }
            }
            if (Array.isArray(sess.outcomes)) {
              for (const o of sess.outcomes) {
                if (o?.userId) protectedOps.add(`settle:${type}:${msgId}:${o.userId}`);
              }
            }
          }
        }
      }
      return protectedOps;
    }

    const guild = await this._fileGetGuild(guildId);
    for (const tx of Object.values(guild.gameTransactions ?? {})) {
      if (!tx?.opId) continue;
      protectedOps.add(`debit_tx:${tx.opId}`);
      protectedOps.add(`refund_tx:${tx.opId}`);
      if (tx.type && tx.messageId && tx.userId) {
        protectedOps.add(`settle:${tx.type}:${tx.messageId}:${tx.userId}`);
      }
    }
    for (const type of ['blackjack', 'poker']) {
      for (const [msgId, sess] of Object.entries(guild.gameSessions?.[type] ?? {})) {
        if (!sess) continue;
        if (sess.opId) {
          protectedOps.add(`debit_tx:${sess.opId}`);
          protectedOps.add(`refund_tx:${sess.opId}`);
        }
        if (Array.isArray(sess.appliedWagerOps)) {
          for (const wop of sess.appliedWagerOps) {
            protectedOps.add(`debit_tx:${wop}`);
            protectedOps.add(`refund_tx:${wop}`);
          }
        }
        if (sess.userId) protectedOps.add(`settle:${type}:${msgId}:${sess.userId}`);
        for (const p of (sess.players ?? [])) {
          if (p?.userId) protectedOps.add(`settle:${type}:${msgId}:${p.userId}`);
        }
        for (const o of (sess.outcomes ?? [])) {
          if (o?.userId) protectedOps.add(`settle:${type}:${msgId}:${o.userId}`);
        }
      }
    }
    return protectedOps;
  }

  async pruneCompletedEconomyOps(guildId, userId, options = {}) {
    if (!guildId || !userId) return { ok: true, pruned: 0, retained: 0 };
    const now = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const retentionMs = Number.isFinite(options.retentionMs)
      ? options.retentionMs
      : StateStore.GAME_REFUND_CLAIM_TTL_S * 1000;
    const cutoffMs = now - retentionMs;

    return this._withEconomyLock(guildId, userId, async () => {
      const protectedSet = options.precomputedProtected instanceof Set
        ? new Set(options.precomputedProtected)
        : await this._collectProtectedEconomyOpIds(guildId);
      for (const extra of (options.extraProtectedOpIds ?? [])) {
        protectedSet.add(String(extra));
      }
      const protectedList = [...protectedSet];

      if (!this._useRedis) {
        const guild = await this._fileGetGuild(guildId);
        const user = guild.economy?.users?.[userId];
        if (!user?._ops || typeof user._ops !== 'object') {
          return { ok: true, pruned: 0, retained: 0 };
        }
        let pruned = 0;
        let retained = 0;
        for (const [k, entry] of Object.entries(user._ops)) {
          const ts = Number(entry?.t ?? 0);
          if (protectedSet.has(k) || ts > cutoffMs) {
            retained++;
          } else {
            delete user._ops[k];
            pruned++;
          }
        }
        if (retained === 0) delete user._ops;
        if (pruned > 0) await this._saveStrict();
        return { ok: true, pruned, retained };
      }

      const econKey = this._k.economy(guildId, userId);
      if (typeof this._redis.eval === 'function') {
        let rawRes;
        try {
          rawRes = await this._redis.eval(
            StateStore.PRUNE_COMPLETED_ECON_OPS_LUA,
            1,
            econKey,
            String(cutoffMs),
            String(protectedList.length),
            ...protectedList
          );
        } catch (luaErr) {
          const msg = String(luaErr?.message ?? '');
          if (!/\b(?:NOSCRIPT|unknown command)\b/i.test(msg)) {
            throw luaErr;
          }
          rawRes = 1;
        }
        if (rawRes !== 1 && rawRes !== true) {
          const parsed = typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
          if (!parsed || typeof parsed !== 'object' || typeof parsed.ok !== 'boolean') {
            throw new Error('Invalid response from PRUNE_COMPLETED_ECON_OPS_LUA');
          }
          return parsed;
        }
      }

      const raw = await this._redis.get(econKey);
      if (!raw) return { ok: true, pruned: 0, retained: 0 };
      const user = JSON.parse(raw);
      if (!user?._ops || typeof user._ops !== 'object') {
        return { ok: true, pruned: 0, retained: 0 };
      }
      let pruned = 0;
      let retained = 0;
      const nextOps = {};
      for (const [k, entry] of Object.entries(user._ops)) {
        const ts = Number(entry?.t ?? 0);
        if (protectedSet.has(k) || ts > cutoffMs) {
          nextOps[k] = entry;
          retained++;
        } else {
          pruned++;
        }
      }
      if (pruned > 0) {
        if (retained === 0) delete user._ops;
        else user._ops = nextOps;
        await this._redis.set(econKey, JSON.stringify(user));
      }
      return { ok: true, pruned, retained };
    });
  }

  async _pruneGuildCompletedOps(options = {}) {
    return this.runEconomyOpsGarbageCollection(options);
  }

  /**
   * Periodic, bounded garbage collection of completed _ops entries across economy records.
   * Uses a rotating cursor so each pass processes at most `maxUsersPerPass` records,
   * while strictly retaining any operation referenced by live game transactions or sessions.
   */
  async runEconomyOpsGarbageCollection(options = {}) {
    const startedAt = Date.now();
    const maxUsersPerPass = Number.isFinite(options.maxUsersPerPass)
      ? Math.max(1, Math.floor(options.maxUsersPerPass))
      : 100;
    const summary = { ok: true, scannedUsers: 0, prunedOps: 0, retainedOps: 0, errors: 0, durationMs: 0 };

    this._metrics.gc.runs += 1;
    this._metrics.gc.lastRunAt = startedAt;

    try {
      if (!this._useRedis) {
        await this.ready;
        const targets = [];
        for (const [guildId, guild] of Object.entries(this.cache.guilds ?? {})) {
          for (const userId of Object.keys(guild.economy?.users ?? {})) {
            targets.push([guildId, userId]);
          }
        }
        targets.sort((a, b) => `${a[0]}:${a[1]}`.localeCompare(`${b[0]}:${b[1]}`));
        const cursorKey = Number.isFinite(this._fileGcCursor) ? this._fileGcCursor : 0;
        const count = Math.min(maxUsersPerPass, targets.length);
        const protectedByGuild = new Map();
        for (let i = 0; i < count; i++) {
          const [guildId, userId] = targets[(cursorKey + i) % targets.length];
          try {
            if (!protectedByGuild.has(guildId)) {
              protectedByGuild.set(guildId, await this._collectProtectedEconomyOpIds(guildId));
            }
            const res = await this.pruneCompletedEconomyOps(guildId, userId, {
              ...options,
              precomputedProtected: protectedByGuild.get(guildId)
            });
            summary.scannedUsers += 1;
            summary.prunedOps += Number(res.pruned ?? 0);
            summary.retainedOps += Number(res.retained ?? 0);
          } catch (err) {
            summary.errors += 1;
            this._metrics.gc.failures += 1;
            this._metrics.gc.lastError = err?.message ?? String(err);
            console.warn(`[StateStore] Economy GC file failed for ${guildId}:${userId}: ${err.message}`);
          }
        }
        this._fileGcCursor = targets.length > 0 ? (cursorKey + count) % targets.length : 0;
        summary.durationMs = Math.max(0, Date.now() - startedAt);
        this._metrics.gc.lastDurationMs = summary.durationMs;
        this._metrics.gc.lastScannedUsers = summary.scannedUsers;
        this._metrics.gc.lastPrunedOps = summary.prunedOps;
        this._metrics.gc.lastRetainedOps = summary.retainedOps;
        return summary;
      }

      const rawKeys = (await this._redis.keys('{guild:*}:economy:*')) ?? [];
      const userTargets = [];
      for (const econKey of rawKeys) {
        const m = econKey.match(/^\{guild:([^}]+)\}:economy:(.+)$/);
        if (!m) continue;
        const guildId = m[1];
        const userId = m[2];
        if (!userId || userId === '_members') continue;
        userTargets.push([guildId, userId]);
      }
      userTargets.sort((a, b) => `${a[0]}:${a[1]}`.localeCompare(`${b[0]}:${b[1]}`));

      if (userTargets.length > 0) {
        const rawCursor = await this._redis.get(this._k.economyGcCursor()).catch(() => null);
        const startOffset = Math.max(0, Number.parseInt(rawCursor ?? '0', 10) || 0) % userTargets.length;
        const batchSize = Math.min(maxUsersPerPass, userTargets.length);
        const protectedByGuild = new Map();

        for (let i = 0; i < batchSize; i++) {
          const [guildId, userId] = userTargets[(startOffset + i) % userTargets.length];
          try {
            if (!protectedByGuild.has(guildId)) {
              protectedByGuild.set(guildId, await this._collectProtectedEconomyOpIds(guildId));
            }
            const res = await this.pruneCompletedEconomyOps(guildId, userId, {
              ...options,
              precomputedProtected: protectedByGuild.get(guildId)
            });
            summary.scannedUsers += 1;
            summary.prunedOps += Number(res.pruned ?? 0);
            summary.retainedOps += Number(res.retained ?? 0);
          } catch (err) {
            summary.errors += 1;
            this._metrics.gc.failures += 1;
            this._metrics.gc.lastError = err?.message ?? String(err);
            console.warn(`[StateStore] Economy GC failed for ${guildId}:${userId}: ${err.message}`);
          }
        }

        const nextOffset = (startOffset + batchSize) % userTargets.length;
        await this._redis.set(this._k.economyGcCursor(), String(nextOffset)).catch(() => null);
      }

      summary.durationMs = Math.max(0, Date.now() - startedAt);
      this._metrics.gc.lastDurationMs = summary.durationMs;
      this._metrics.gc.lastScannedUsers = summary.scannedUsers;
      this._metrics.gc.lastPrunedOps = summary.prunedOps;
      this._metrics.gc.lastRetainedOps = summary.retainedOps;
      if (summary.prunedOps > 0 || options.verbose) {
        console.log(
          `[StateStore] Economy GC complete: scanned=${summary.scannedUsers}, pruned=${summary.prunedOps}, retained=${summary.retainedOps}, errors=${summary.errors}, durationMs=${summary.durationMs}`
        );
      }
      return summary;
    } catch (err) {
      summary.ok = false;
      summary.errors += 1;
      summary.durationMs = Math.max(0, Date.now() - startedAt);
      this._metrics.gc.failures += 1;
      this._metrics.gc.lastDurationMs = summary.durationMs;
      this._metrics.gc.lastError = err?.message ?? String(err);
      console.warn('[StateStore] Economy GC pass error:', err.message);
      return summary;
    }
  }

  async getEconomySchemaState() {
    if (!this._useRedis) {
      await this.ready;
      return this.cache.economySchemaState ?? {
        version: StateStore.ECONOMY_SCHEMA_VERSION,
        state: 'ACTIVE',
        minWriterVersion: StateStore.ECONOMY_SCHEMA_VERSION,
        updatedAt: 0
      };
    }
    if (typeof this._redis?.get !== 'function') return null;
    const raw = await this._redis.get(this._k.economySchemaState()).catch(() => null);
    if (!raw) return null;
    try {
      return typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      return null;
    }
  }

  async setEconomySchemaState(nextState = {}) {
    const payload = {
      version: Number(nextState.version ?? StateStore.ECONOMY_SCHEMA_VERSION),
      state: String(nextState.state ?? 'ACTIVE').toUpperCase(),
      minWriterVersion: Number(nextState.minWriterVersion ?? StateStore.ECONOMY_SCHEMA_VERSION),
      updatedAt: Date.now(),
      ...(nextState.note ? { note: String(nextState.note) } : {})
    };
    if (!this._useRedis) {
      await this.ready;
      this.cache.economySchemaState = payload;
      await this._saveStrict();
      return payload;
    }
    await this._redis.set(this._k.economySchemaState(), JSON.stringify(payload));
    return payload;
  }

  async _assertEconomyWriteAllowed({ allowDuringDraining = false } = {}) {
    const schema = await this.getEconomySchemaState();
    if (!schema) return;
    const minVer = Number(schema.minWriterVersion ?? 0);
    if (Number.isFinite(minVer) && minVer > StateStore.ECONOMY_SCHEMA_VERSION) {
      throw new Error(
        `ECONOMY_SCHEMA_VERSION_FENCED: Process schema v${StateStore.ECONOMY_SCHEMA_VERSION} is below minWriterVersion v${minVer}`
      );
    }
    const state = String(schema.state || 'ACTIVE').toUpperCase();
    if (!allowDuringDraining && (state === 'DRAINING' || state === 'FENCED')) {
      throw new Error(`ECONOMY_SCHEMA_DRAINING: Economy writes fenced (${state})`);
    }
  }

  /**
   * Non-destructive reverse migration: exports live balances from `{guild:{id}}:economy:{userId}`
   * back into legacy Schema v1 (`guild:{id}`) and/or Schema v2 (`guild:{id}:economy:{userId}`),
   * stripping internal `_ops` / `_legacy*` metadata and preserving post-migration live balances.
   */
  async rollbackEconomyMigrationToLegacy(guildId, options = {}) {
    if (!guildId) throw new Error('guildId is required');
    const targetSchema = options.targetSchema || 'both'; // 'v1' | 'v2' | 'both'
    const dryRun = Boolean(options.dryRun);

    if (!this._useRedis) {
      await this.ready;
      const guild = await this._fileGetGuild(guildId);
      const restoredUsers = Object.keys(guild.economy?.users ?? {}).length;
      if (!dryRun) {
        this._metrics.migration.rollbacks += 1;
      }
      return { ok: true, guildId, restoredUsers, targetSchema, dryRun };
    }

    const lockKey = `{guild:${guildId}}:lock:migrate_blob`;
    const lockToken = `${Date.now()}:${crypto.randomBytes(8).toString('hex')}`;
    const locked = await this._redis.set(lockKey, lockToken, 'EX', 15, 'NX').catch(() => null);
    if (locked !== 'OK' && locked !== true && locked !== 1) {
      throw new Error(`MIGRATION_LOCK_BUSY: Could not acquire rollback lock for guild ${guildId}`);
    }

    try {
      const econKeys = (await this._redis.keys(`{guild:${guildId}}:economy:*`)) ?? [];
      const memberSet = new Set((await this._redis.smembers(this._k.economyMembers(guildId)).catch(() => [])) ?? []);
      for (const k of econKeys) {
        const m = k.match(/^\{guild:[^}]+\}:economy:(.+)$/);
        if (m?.[1] && m[1] !== '_members') memberSet.add(m[1]);
      }

      const cleanUsers = {};
      for (const userId of memberSet) {
        const raw = await this._redis.get(this._k.economy(guildId, userId));
        if (!raw) continue;
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch { continue; }
        if (!parsed || typeof parsed !== 'object') continue;
        cleanUsers[userId] = StateStore._sanitizePublicBalance(parsed);
      }

      const restoredUsers = Object.keys(cleanUsers).length;
      if (!dryRun) {
        if (targetSchema === 'v2' || targetSchema === 'both') {
          const legacyMemberKey = `guild:${guildId}:economy:_members`;
          for (const [userId, bal] of Object.entries(cleanUsers)) {
            await this._redis.set(`guild:${guildId}:economy:${userId}`, JSON.stringify(bal));
            await this._redis.sadd(legacyMemberKey, userId).catch(() => null);
          }
        }
        if (targetSchema === 'v1' || targetSchema === 'both') {
          const legacyKey = this._k.legacyGuild(guildId);
          const existingRaw = await this._redis.get(legacyKey).catch(() => null);
          const backupRaw = !existingRaw
            ? await this._redis.get(`${legacyKey}:migrated_backup`).catch(() => null)
            : null;
          let blob = { warnings: {}, levels: {}, tickets: { nextNumber: 1 }, economy: { users: {} } };
          const seedRaw = existingRaw || backupRaw;
          if (seedRaw) {
            try { blob = { ...blob, ...(typeof seedRaw === 'string' ? JSON.parse(seedRaw) : seedRaw) }; } catch {}
          }
          blob.economy = { ...(blob.economy ?? {}), users: { ...(blob.economy?.users ?? {}), ...cleanUsers } };
          await this._redis.set(legacyKey, JSON.stringify(blob));
        }
        this._metrics.migration.rollbacks += 1;
      }

      return { ok: true, guildId, restoredUsers, targetSchema, dryRun };
    } catch (err) {
      this._metrics.migration.failures += 1;
      this._metrics.migration.lastError = err?.message ?? String(err);
      throw err;
    } finally {
      await this._cadDelete(lockKey, lockToken).catch(() => null);
    }
  }

  async rollbackAllGuildsEconomyMigration(options = {}) {
    if (!this._useRedis) {
      await this.ready;
      const guildIds = Object.keys(this.cache.guilds ?? {});
      const results = [];
      for (const guildId of guildIds) {
        results.push(await this.rollbackEconomyMigrationToLegacy(guildId, options));
      }
      return { ok: true, results };
    }
    const guildIds = new Set((await this._listGuildIds().catch(() => [])) ?? []);
    const econKeys = (await this._redis.keys('{guild:*}:economy:*').catch(() => [])) ?? [];
    for (const k of econKeys) {
      const m = k.match(/^\{guild:([^}]+)\}:economy:/);
      if (m?.[1]) guildIds.add(m[1]);
    }
    const results = [];
    for (const guildId of guildIds) {
      results.push(await this.rollbackEconomyMigrationToLegacy(guildId, options));
    }
    return { ok: true, results };
  }

  async getEconomyStorageMetrics(guildId = null) {
    const schemaState = await this.getEconomySchemaState().catch(() => null);
    let pendingGameTransactions = 0;
    let pendingSettlements = 0;
    let activeGameSessions = 0;
    let pendingLegacyBlobs = 0;
    let pendingLegacyUsers = 0;
    const protectedOps = new Set();

    if (!this._useRedis) {
      await this.ready;
      const guilds = guildId
        ? [[guildId, this.cache.guilds?.[guildId] ?? {}]]
        : Object.entries(this.cache.guilds ?? {});
      for (const [gId, guild] of guilds) {
        for (const tx of Object.values(guild.gameTransactions ?? {})) {
          if (['PENDING', 'BET_DEBITED', 'MESSAGE_CREATED'].includes(tx?.state)) {
            pendingGameTransactions += 1;
          }
        }
        for (const type of ['blackjack', 'poker']) {
          for (const sess of Object.values(guild.gameSessions?.[type] ?? {})) {
            const st = String(sess?.settlementState || '').toUpperCase();
            if (st === 'SETTLEMENT_PENDING' || sess?.status === 'settlement_pending') {
              pendingSettlements += 1;
            } else if (sess?.status === 'active') {
              activeGameSessions += 1;
            }
          }
        }
        const gProtected = await this._collectProtectedEconomyOpIds(gId);
        for (const op of gProtected) protectedOps.add(op);
      }
    } else {
      const txPattern = guildId ? `{guild:${guildId}}:game_tx:*` : '{guild:*}:game_tx:*';
      const txKeys = (await this._redis.keys(txPattern).catch(() => [])) ?? [];
      for (const txKey of txKeys) {
        const tx = await this._rGet(txKey).catch(() => null);
        if (!tx) continue;
        if (['PENDING', 'BET_DEBITED', 'MESSAGE_CREATED'].includes(tx.state)) {
          pendingGameTransactions += 1;
        }
      }

      const guildSet = new Set(guildId ? [guildId] : []);
      for (const type of ['blackjack', 'poker']) {
        const sessPattern = guildId ? `{guild:${guildId}}:game:${type}:*` : `{guild:*}:game:${type}:*`;
        const sessKeys = (await this._redis.keys(sessPattern).catch(() => [])) ?? [];
        for (const sk of sessKeys) {
          const gm = sk.match(/^(?:\{guild:([^}]+)\}|guild:([^:]+)):game:/);
          if (gm?.[1] || gm?.[2]) guildSet.add(gm[1] || gm[2]);
          const sess = await this._rGet(sk).catch(() => null);
          if (!sess) continue;
          const st = String(sess.settlementState || '').toUpperCase();
          if (st === 'SETTLEMENT_PENDING' || sess.status === 'settlement_pending') {
            pendingSettlements += 1;
          } else if (sess.status === 'active') {
            activeGameSessions += 1;
          }
        }
      }
      for (const txKey of txKeys) {
        const gm = txKey.match(/^(?:\{guild:([^}]+)\}|guild:([^:]+)):game_tx:/);
        if (gm?.[1] || gm?.[2]) guildSet.add(gm[1] || gm[2]);
      }
      for (const gId of guildSet) {
        const gProtected = await this._collectProtectedEconomyOpIds(gId);
        for (const op of gProtected) protectedOps.add(op);
      }

      const legacyBlobKeys = (await this._redis.keys(guildId ? `guild:${guildId}` : 'guild:*').catch(() => [])) ?? [];
      for (const lk of legacyBlobKeys) {
        if (/^guild:[^:]+$/.test(lk) && lk !== 'guild:index') pendingLegacyBlobs += 1;
        else if (/^guild:[^:]+:economy:/.test(lk) && !lk.endsWith(':_members')) pendingLegacyUsers += 1;
      }
    }

    return {
      pendingGameTransactions,
      pendingSettlements,
      activeGameSessions,
      unresolvedEconomyOps: pendingGameTransactions + pendingSettlements + activeGameSessions,
      protectedOpsCount: protectedOps.size,
      schemaState,
      gc: { ...this._metrics.gc },
      migration: {
        ...this._metrics.migration,
        pendingLegacyBlobs,
        pendingLegacyUsers
      },
      transfer: { ...this._metrics.transfer }
    };
  }

  // ════════════════════════════════════════════════════════════════════════════
  // Economy
  // ════════════════════════════════════════════════════════════════════════════

  static CAD_LUA = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

  async _cadDelete(key, expectedVal) {
    if (typeof this._redis.eval === 'function') {
      try {
        const res = await this._redis.eval(StateStore.CAD_LUA, 1, key, expectedVal);
        return res === 1 || res === '1' ? 1 : 0;
      } catch (err) {
        console.warn(`[stateStore] CAD_LUA failed: ${err.message}`);
      }
    }
    const current = await this._redis.get(key);
    if (current === expectedVal) {
      await this._redis.del(key);
      return 1;
    }
    return 0;
  }

  async _reconcileLegacyDelta(guildId, userId, legacyKey, newKey, knownSnapshot = null) {
    const memberIndexKey = this._k.economyMembers(guildId);
    const maxRetries = 3;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const currentLegacyRaw = await this._redis.get(legacyKey);
      if (currentLegacyRaw == null) return; // Cleaned up

      let currentLegacy = null;
      try { currentLegacy = JSON.parse(currentLegacyRaw); } catch { currentLegacy = {}; }

      const currentNewRaw = await this._redis.get(newKey);
      let currentNew = null;
      try { currentNew = currentNewRaw ? JSON.parse(currentNewRaw) : null; } catch { currentNew = null; }

      if (!currentNew) {
        // newKey disappeared or invalid; establish it from legacy
        await this._redis.set(newKey, currentLegacyRaw);
        await this._cadDelete(legacyKey, currentLegacyRaw);
        await this._redis.sadd(memberIndexKey, userId).catch(() => null);
        return;
      }

      // Check if currentLegacy is identical to what was previously migrated
      const legacyHash = crypto.createHash('sha256').update(currentLegacyRaw).digest('hex');
      if (currentNew._legacyHash === legacyHash) {
        // Clean remnant from prior crash: legacyKey is identical to the snapshot migrated into newKey!
        const cad = await this._cadDelete(legacyKey, currentLegacyRaw);
        if (cad === 1) {
          await this._redis.sadd(memberIndexKey, userId).catch(() => null);
          return;
        }
        continue;
      }

      // Baseline snapshot to compare against
      const baseline = knownSnapshot || currentNew._legacySnapshot || currentNew;

      const deltaSilver = Math.max(0, (currentLegacy.silver ?? 0) - (baseline.silver ?? 0));
      const deltaGold = Math.max(0, (currentLegacy.gold ?? 0) - (baseline.gold ?? 0));
      const deltaDiamond = Math.max(0, (currentLegacy.diamond ?? 0) - (baseline.diamond ?? 0));

      if (deltaSilver > 0 || deltaGold > 0 || deltaDiamond > 0) {
        currentNew.silver = (currentNew.silver ?? 0) + deltaSilver;
        currentNew.gold = (currentNew.gold ?? 0) + deltaGold;
        currentNew.diamond = (currentNew.diamond ?? 0) + deltaDiamond;
        console.warn(`[stateStore] Reconciled unmerged legacy balance for ${userId}: +${deltaSilver}s, +${deltaGold}g, +${deltaDiamond}d`);
      }

      currentNew._legacyHash = legacyHash;
      currentNew._legacySnapshot = {
        silver: currentLegacy.silver ?? 0,
        gold: currentLegacy.gold ?? 0,
        diamond: currentLegacy.diamond ?? 0,
      };

      await this._redis.set(newKey, JSON.stringify(currentNew));
      const cad = await this._cadDelete(legacyKey, currentLegacyRaw);
      if (cad === 1) {
        await this._redis.sadd(memberIndexKey, userId).catch(() => null);
        return;
      }
    }
  }

  async _ensureEconUserKeyMigrated(guildId, userId) {
    if (!this._useRedis) return;
    const newKey = this._k.economy(guildId, userId);
    const legacyKey = `guild:${guildId}:economy:${userId}`;
    const memberIndexKey = this._k.economyMembers(guildId);

    try {
      // Check Schema v1 guild-level blob (`guild:{guildId}`) BEFORE initializing a new aggregate to 0
      const blobRaw = await this._redis.get(this._k.legacyGuild(guildId));
      if (blobRaw != null) {
        await this._migrateGuildBlob(guildId);
      }

      let legacyRaw = await this._redis.get(legacyKey);
      if (legacyRaw == null) return;

      const lockKey = `{guild:${guildId}}:lock:migrate:${userId}`;
      const lockToken = `${Date.now()}:${crypto.randomBytes(8).toString('hex')}`;
      let locked = await this._redis.set(lockKey, lockToken, 'EX', 5, 'NX').catch(() => null);

      if (locked !== 'OK' && locked !== true && locked !== 1) {
        for (let attempt = 0; attempt < 3; attempt++) {
          await new Promise((r) => setTimeout(r, 40));
          legacyRaw = await this._redis.get(legacyKey);
          if (legacyRaw == null) return;
        }
        locked = await this._redis.set(lockKey, lockToken, 'EX', 5, 'NX').catch(() => null);
        if (locked !== 'OK' && locked !== true && locked !== 1) {
          // Contention: defer destructive action to owner of active lock
          return;
        }
      }

      try {
        legacyRaw = await this._redis.get(legacyKey);
        if (legacyRaw == null) return;

        let legacyData = null;
        try { legacyData = JSON.parse(legacyRaw); } catch { legacyData = {}; }

        const newRaw = await this._redis.get(newKey);

        if (newRaw == null) {
          const legacyHash = crypto.createHash('sha256').update(legacyRaw).digest('hex');
          const payloadObj = {
            ...DEFAULT_ECONOMY_USER(),
            ...legacyData,
            _legacyHash: legacyHash,
            _legacySnapshot: {
              silver: legacyData.silver ?? 0,
              gold: legacyData.gold ?? 0,
              diamond: legacyData.diamond ?? 0,
            },
          };

          const setRes = await this._redis.set(newKey, JSON.stringify(payloadObj), 'NX');
          if (setRes === 'OK' || setRes === true || setRes === 1) {
            const cadRes = await this._cadDelete(legacyKey, legacyRaw);
            if (cadRes === 1) {
              await this._redis.sadd(memberIndexKey, userId).catch(() => null);
            } else {
              await this._reconcileLegacyDelta(guildId, userId, legacyKey, newKey, payloadObj._legacySnapshot);
            }
          } else {
            await this._reconcileLegacyDelta(guildId, userId, legacyKey, newKey, null);
          }
        } else {
          await this._reconcileLegacyDelta(guildId, userId, legacyKey, newKey, null);
        }
      } finally {
        const releaseLua = 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';
        await this._redis.eval(releaseLua, 1, lockKey, lockToken).catch(() => null);
      }
    } catch (err) {
      console.warn(`[stateStore] Warning: _ensureEconUserKeyMigrated failed for ${userId}: ${err.message}`);
    }
  }

  async _redisGetEconUser(guildId, userId) {
    await this._ensureEconUserKeyMigrated(guildId, userId);
    let data = await this._rGet(this._k.economy(guildId, userId));
    if (!data) {
      // Thử migrate từ blob cũ nếu có
      const legacy = await this._rGet(this._k.legacyGuild(guildId));
      if (legacy?.economy?.users?.[userId]) {
        await this._migrateGuildBlob(guildId);
        data = await this._rGet(this._k.economy(guildId, userId));
      }
    }
    return { ...DEFAULT_ECONOMY_USER(), ...(data ?? {}) };
  }

  async getBalance(guildId, userId) {
    if (this._useRedis) {
      const user = await this._redisGetEconUser(guildId, userId);
      return StateStore._sanitizePublicBalance(user);
    }
    const guild = await this._fileGetGuild(guildId);
    guild.economy.users[userId] ??= DEFAULT_ECONOMY_USER();
    return StateStore._sanitizePublicBalance(guild.economy.users[userId]);
  }

  static DEBIT_LUA = `
local raw = redis.call('GET', KEYS[1])
local user = { silver = 0, gold = 0, diamond = 0 }
if raw and raw ~= '' then
    local ok, parsed = pcall(cjson.decode, raw)
    if not ok or type(parsed) ~= 'table' then
        return cjson.encode({ ok = false, error = 'CORRUPTED_USER_DATA' })
    end
    user = parsed
end
local currency = ARGV[1]
local debit = tonumber(ARGV[2])
local current = tonumber(user[currency] or 0)

if current < debit then
    return cjson.encode({ ok = false, user = user })
end

user[currency] = math.max(0, math.floor(current - debit))
local updated = cjson.encode(user)
redis.call('SET', KEYS[1], updated)
redis.call('SADD', KEYS[2], ARGV[3])

return cjson.encode({ ok = true, user = user })
`;

  static ADJUST_LUA = `
local raw = redis.call('GET', KEYS[1])
local user = { silver = 0, gold = 0, diamond = 0 }
if raw and raw ~= '' then
    local ok, parsed = pcall(cjson.decode, raw)
    if not ok or type(parsed) ~= 'table' then
        return nil
    end
    user = parsed
end
local currency = ARGV[1]
local amount = tonumber(ARGV[2])
local current = tonumber(user[currency] or 0)

user[currency] = math.max(0, math.floor(current + amount))
local updated = cjson.encode(user)
redis.call('SET', KEYS[1], updated)
redis.call('SADD', KEYS[2], ARGV[3])

return updated
`;

  async adjustBalance(guildId, userId, currency, amount) {
    await this._assertEconomyWriteAllowed();
    if (this._useRedis) {
      await this._registerGuild(guildId);
      await this._ensureEconUserKeyMigrated(guildId, userId);
      const memberIndexKey = this._k.economyMembers(guildId);
      const userKey = this._k.economy(guildId, userId);
      try {
        const rawRes = await this._redis.eval(
          StateStore.ADJUST_LUA,
          2,
          userKey,
          memberIndexKey,
          currency,
          String(amount),
          userId
        );
        const parsed = typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
        if (parsed) return StateStore._sanitizePublicBalance(parsed);
      } catch (luaErr) {
        console.warn(`[stateStore] adjustBalance Lua fallback: ${luaErr.message}`);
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

  async tryDebitBalance(guildId, userId, currency, amount) {
    const debit = Math.floor(amount);
    if (!Number.isFinite(debit) || debit <= 0) {
      return { ok: false, balance: await this.getBalance(guildId, userId) };
    }
    await this._assertEconomyWriteAllowed();

    if (this._useRedis) {
      await this._registerGuild(guildId);
      await this._ensureEconUserKeyMigrated(guildId, userId);
      const memberIndexKey = this._k.economyMembers(guildId);
      const userKey = this._k.economy(guildId, userId);
      try {
        const rawRes = await this._redis.eval(
          StateStore.DEBIT_LUA,
          2,
          userKey,
          memberIndexKey,
          currency,
          String(debit),
          userId
        );
        const parsed = typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
        if (parsed && typeof parsed.ok === 'boolean') {
          return { ok: parsed.ok, balance: StateStore._sanitizePublicBalance(parsed.user) };
        }
      } catch (luaErr) {
        console.warn(`[stateStore] tryDebitBalance Lua fallback: ${luaErr.message}`);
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

  static TRANSFER_LUA = `
local function check_type(key, expected)
    local t = redis.call('TYPE', key)
    local name = (type(t) == 'table' and t.ok) or tostring(t)
    if name ~= 'none' and name ~= expected then
        return false
    end
    return true
end

local function parse_user(raw)
    if not raw or raw == '' then return { silver = 0, gold = 0, diamond = 0 } end
    local ok, parsed = pcall(cjson.decode, raw)
    if ok and type(parsed) == 'table' then return parsed end
    return nil
end

if not check_type(KEYS[1], 'string') or not check_type(KEYS[2], 'string') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_ECON_KEY' })
end
if not check_type(KEYS[3], 'set') then
    return cjson.encode({ ok = false, error = 'WRONGTYPE_INDEX_KEY' })
end

local rawFrom = redis.call('GET', KEYS[1])
local rawTo   = redis.call('GET', KEYS[2])
local userFrom = parse_user(rawFrom)
local userTo   = parse_user(rawTo)

if not userFrom or not userTo then
    return cjson.encode({ ok = false, error = 'CORRUPTED_USER_DATA' })
end

local currency = ARGV[1]
local amount = tonumber(ARGV[2])
local fromId = tostring(ARGV[3] or '')
local toId = tostring(ARGV[4] or '')
local opId = tostring(ARGV[5] or '')
local nowMs = tonumber(ARGV[6]) or 0

if not amount or amount <= 0 or amount ~= math.floor(amount) then
    return cjson.encode({ ok = false, error = 'INVALID_AMOUNT' })
end

local outKey = (opId ~= '' and ('tx_out:' .. opId)) or ''
local inKey = (opId ~= '' and ('tx_in:' .. opId)) or ''
local fromOps = (type(userFrom._ops) == 'table' and userFrom._ops) or {}
local toOps = (type(userTo._ops) == 'table' and userTo._ops) or {}

if opId ~= '' then
    local hasOut = fromOps[outKey] ~= nil
    local hasIn = toOps[inKey] ~= nil
    if hasOut and hasIn then
        return cjson.encode({ ok = true, alreadyApplied = true, fromBalance = userFrom, toBalance = userTo })
    end
    if hasOut ~= hasIn then
        return cjson.encode({ ok = false, error = 'PARTIAL_TRANSFER_DETECTED' })
    end
end

local currentFrom = tonumber(userFrom[currency] or 0)
if currentFrom < amount then
    return cjson.encode({ ok = false, error = 'INSUFFICIENT_FUNDS', balance = userFrom })
end

local currentTo = tonumber(userTo[currency] or 0)

userFrom[currency] = math.max(0, math.floor(currentFrom - amount))
userTo[currency]   = math.max(0, math.floor(currentTo + amount))

if opId ~= '' then
    fromOps[outKey] = { d = -math.floor(amount), c = currency, t = nowMs, to = toId }
    toOps[inKey] = { d = math.floor(amount), c = currency, t = nowMs, from = fromId }
    userFrom._ops = fromOps
    userTo._ops = toOps
end

local okFrom, encFrom = pcall(cjson.encode, userFrom)
local okTo, encTo     = pcall(cjson.encode, userTo)

if not okFrom or not okTo then
    return cjson.encode({ ok = false, error = 'ENCODE_FAILURE' })
end

-- Genuine single-command atomic commit across both same-slot user aggregates ({guild:id}:economy:*)
local okWrite, errWrite = pcall(redis.call, 'MSET', KEYS[1], encFrom, KEYS[2], encTo)
if not okWrite then
    return cjson.encode({ ok = false, error = 'WRITE_FAILED_TRANSFER_MSET', details = tostring(errWrite) })
end

-- Secondary leaderboard index is strictly non-fatal & rebuildable
pcall(redis.call, 'SADD', KEYS[3], fromId)
pcall(redis.call, 'SADD', KEYS[3], toId)

return cjson.encode({ ok = true, alreadyApplied = false, fromBalance = userFrom, toBalance = userTo })
`;

  async transferBalance(guildId, fromUserId, toUserId, currency, amount, options = {}) {
    const val = Math.floor(Number(amount));
    if (!Number.isFinite(val) || val <= 0) {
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

  static SET_LUA = `
local raw = redis.call('GET', KEYS[1])
local user = { silver = 0, gold = 0, diamond = 0 }
if raw and raw ~= '' then
    local ok, parsed = pcall(cjson.decode, raw)
    if not ok or type(parsed) ~= 'table' then
        return nil
    end
    user = parsed
end
local currency = ARGV[1]
local amount = tonumber(ARGV[2])
user[currency] = math.max(0, math.floor(amount))
local updated = cjson.encode(user)
redis.call('SET', KEYS[1], updated)
redis.call('SADD', KEYS[2], ARGV[3])
return updated
`;

  static CLAIM_DAILY_LUA = `
local raw = redis.call('GET', KEYS[1])
local user = { silver = 0, gold = 0, diamond = 0 }
if raw and raw ~= '' then
    local ok, parsed = pcall(cjson.decode, raw)
    if not ok or type(parsed) ~= 'table' then
        return cjson.encode({ claimed = false, error = 'CORRUPTED_USER_DATA' })
    end
    user = parsed
end
local todayKey = tonumber(ARGV[1])
local now = tonumber(ARGV[2])
local silver = tonumber(ARGV[3]) or 0
local gold = tonumber(ARGV[4]) or 0
local diamond = tonumber(ARGV[5]) or 0

if user.lastDailyDay == todayKey then
    return cjson.encode({ claimed = false, user = user })
end

user.silver = (user.silver or 0) + silver
user.gold = (user.gold or 0) + gold
user.diamond = (user.diamond or 0) + diamond
user.lastDailyAt = now
user.lastDailyDay = todayKey

local updated = cjson.encode(user)
redis.call('SET', KEYS[1], updated)
redis.call('SADD', KEYS[2], ARGV[6])

return cjson.encode({ claimed = true, user = user })
`;

  async setBalance(guildId, userId, currency, amount) {
    const val = Math.max(0, Math.floor(Number(amount)));
    if (!Number.isFinite(val)) {
      return this.getBalance(guildId, userId);
    }
    await this._assertEconomyWriteAllowed();

    if (this._useRedis) {
      await this._registerGuild(guildId);
      await this._ensureEconUserKeyMigrated(guildId, userId);
      const memberIndexKey = this._k.economyMembers(guildId);
      const userKey = this._k.economy(guildId, userId);
      try {
        const rawRes = await this._redis.eval(
          StateStore.SET_LUA,
          2,
          userKey,
          memberIndexKey,
          currency,
          String(val),
          userId
        );
        const parsed = typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
        if (parsed) return StateStore._sanitizePublicBalance(parsed);
      } catch (luaErr) {
        console.warn(`[stateStore] setBalance Lua fallback: ${luaErr.message}`);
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
      try {
        const rawRes = await this._redis.eval(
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
        const parsed = typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
        if (parsed && typeof parsed.claimed === 'boolean') {
          return { claimed: parsed.claimed, nextAt, balance: StateStore._sanitizePublicBalance(parsed.user) };
        }
      } catch (luaErr) {
        console.warn(`[stateStore] claimDaily Lua fallback: ${luaErr.message}`);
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

    // Redis: Upstash không support SCAN — leaderboard cần guild member index
    // Workaround: lưu danh sách userId đã từng có economy trong guild
    const memberIndexKey = this._k.economyMembers(guildId);
    let memberIds = (await this._redis.smembers(memberIndexKey)) ?? [];
    const legacyMemberKey = `guild:${guildId}:economy:_members`;
    const legacyMemberIds = (await this._redis.smembers(legacyMemberKey)) ?? [];
    if (legacyMemberIds.length) {
      await this._redis.sadd(memberIndexKey, ...legacyMemberIds).catch(() => null);
      await this._redis.del(legacyMemberKey).catch(() => null);
      memberIds = Array.from(new Set([...memberIds, ...legacyMemberIds]));
    }

    const entries = await Promise.all(
      memberIds.map(async (userId) => {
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

  /**
   * Rebuilds the non-fatal secondary `economy:_members` set for leaderboard queries
   * by scanning `{guild:${guildId}}:economy:*` keys.
   */
  async rebuildEconomyMemberIndex(guildId) {
    if (!guildId) return 0;
    if (!this._useRedis) {
      const guild = await this._fileGetGuild(guildId);
      return Object.keys(guild.economy?.users ?? {}).length;
    }
    const pattern = `{guild:${guildId}}:economy:*`;
    const keys = (await this._redis.keys(pattern)) ?? [];
    const memberIndexKey = this._k.economyMembers(guildId);
    let count = 0;
    for (const k of keys) {
      const match = k.match(/^\{guild:[^}]+\}:economy:(.+)$/);
      if (!match) continue;
      const userId = match[1];
      if (!userId || userId === '_members') continue;
      await this._redis.sadd(memberIndexKey, userId);
      count++;
    }
    return count;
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
    return this._withEconomyLock(guildId, userId, async () => {
      const now = Date.now();
      const base = xpBase > 0 ? xpBase : 100;
      const exponent = xpExponent > 0 ? xpExponent : 2.0;

      if (this._useRedis) {
        const memberIndexKey = this._k.levelsMembers(guildId);
        const key  = this._k.levels(guildId, userId);
        let current = (await this._rGet(key)) ?? DEFAULT_LEVELS_USER();
        if (now - current.lastMessageAt < 60_000) {
          return { ...current, changed: false, leveledUp: false };
        }
        current.lastMessageAt = now;
        current.xp += amount;
        const nextLevel = Math.floor(Math.pow(current.xp / base, 1 / exponent));
        const leveledUp = nextLevel > current.level;
        current.level = Math.max(current.level, nextLevel);
        await this._redis.pipeline([
          ['SADD', 'guild:index', guildId],
          ['SADD', memberIndexKey, userId],
          ['SET', key, JSON.stringify(current)],
        ]);
        return { ...current, changed: true, leveledUp };
      }

      const guild = await this._fileGetGuild(guildId);
      guild.levels[userId] ??= DEFAULT_LEVELS_USER();
      const current = guild.levels[userId];
      if (now - current.lastMessageAt < 60_000) {
        return { ...current, changed: false, leveledUp: false };
      }
      current.lastMessageAt = now;
      current.xp += amount;
      const nextLevel = Math.floor(Math.pow(current.xp / base, 1 / exponent));
      const leveledUp = nextLevel > current.level;
      current.level = Math.max(current.level, nextLevel);
      await this._save();
      return { ...current, changed: true, leveledUp };
    });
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
    let entries = [];
    if (!this._useRedis) {
      const guild = await this._fileGetGuild(guildId);
      entries = Object.entries(guild.levels)
        .map(([userId, data]) => ({ userId, ...data }));
    } else {
      // Tương tự economy — dùng member index
      const memberIndexKey = this._k.levelsMembers(guildId);
      const memberIds = (await this._redis.smembers(memberIndexKey)) ?? [];

      entries = await Promise.all(
        memberIds.map(async (userId) => {
          const data = (await this._rGet(this._k.levels(guildId, userId))) ?? DEFAULT_LEVELS_USER();
          return { userId, ...data };
        })
      );
    }

    const base = xpBase > 0 ? xpBase : 100;
    const exponent = xpExponent > 0 ? xpExponent : 2.0;
    for (const entry of entries) {
      entry.level = Math.floor(Math.pow(entry.xp / base, 1 / exponent));
    }

    return entries.sort((a, b) => b.xp - a.xp).slice(0, limit);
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
    const entries = await Promise.all(
      memberIds.map(async (userId) => {
        const points = await this.getQuizPoints(guildId, userId);
        return { userId, points };
      })
    );
    return entries.sort((a, b) => b.points - a.points).slice(0, limit);
  }

  // ── Duolingo Language Learning stats ─────────────────────────────────────────
  async getDuolingoStats(guildId, userId, utcOffsetMinutes = 0) {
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
        stats.streak = 0;
        // Save the reset streak back to the DB to avoid repeatedly evaluating it
        await this.saveDuolingoStats(guildId, userId, stats);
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
    const entries = await Promise.all(
      memberIds.map(async (userId) => {
        const stats = await this.getDuolingoStats(guildId, userId, utcOffsetMinutes);
        return { userId, xp: stats.xp, streak: stats.streak };
      })
    );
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
        const DAILY_TTL_S = 95 * 86_400;    // 95 days (> max 90d analytics window)
        const MONTHLY_TTL_S = 400 * 86_400; // ~13 months
        const dailyKey = `telemetry:guild:${guildId}:daily:${dateStr}`;
        const globalDailyKey = `telemetry:global:daily:${dateStr}`;
        const globalMonthlyKey = `telemetry:global:monthly:${monthStr}`;
        const activeHoursKey = `telemetry:guild:${guildId}:active_hours`;
        const usersKey = `telemetry:guild:${guildId}:users:${dateStr}`;

        const pipeline = [
          ['HINCRBY', dailyKey, 'commands', 1],
          ['EXPIRE', dailyKey, DAILY_TTL_S],
          ['HINCRBY', globalDailyKey, 'commands', 1],
          ['EXPIRE', globalDailyKey, DAILY_TTL_S],
          ['INCR', globalMonthlyKey],
          ['EXPIRE', globalMonthlyKey, MONTHLY_TTL_S],
          ['HINCRBY', activeHoursKey, hourStr, 1],
          ['EXPIRE', activeHoursKey, DAILY_TTL_S],
        ];
        if (cmd) {
          pipeline.push(['HINCRBY', dailyKey, `cmd:${cmd}`, 1]);
        }
        if (isEconomy) {
          pipeline.push(['HINCRBY', dailyKey, 'economy', 1]);
        }
        if (isMod) {
          pipeline.push(['HINCRBY', dailyKey, 'moderation', 1]);
        }
        if (userId) {
          pipeline.push(['SADD', usersKey, String(userId)]);
          pipeline.push(['EXPIRE', usersKey, DAILY_TTL_S]);
        }
        await this._redis.pipeline(pipeline);

        import('./bot/logging.js').then(({ pushLiveLog }) => {
          pushLiveLog(this._redis, {
            type: 'CMD',
            message: `Telemetry registered /${cmd || 'command'} (${cat || 'general'})`,
            metadata: guildId
          }).catch(() => null);
        }).catch(() => null);
      } catch (err) {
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
// getGuild() đã bị xoá (deprecated từ v1.3, không còn caller nào).
// Dùng các method cụ thể: getEconomyUser, getLevels, getWarnings, ...
