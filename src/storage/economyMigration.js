/**
 * economyMigration.js — Economy v3 migration, rollback, schema fencing,
 * _ops idempotency GC, index rebuild, and storage metrics methods for StateStore.
 */

import crypto from 'node:crypto';
import {
  DEFAULT_ECONOMY_USER,
  DEFAULT_LEVELS_USER,
  ECONOMY_SCHEMA_VERSION,
  MIGRATED_BACKUP_TTL_S,
  GAME_REFUND_CLAIM_TTL_S,
  sanitizePublicBalance,
} from './economyConstants.js';
import { PRUNE_COMPLETED_ECON_OPS_LUA, CAD_LUA } from './economyLuaScripts.js';

export const economyMigrationMethods = {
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

      for (const [userId, data] of Object.entries(blob.economy?.users ?? {})) {
        const econPayload = JSON.stringify({ ...DEFAULT_ECONOMY_USER(), ...data });
        await this._redis.set(this._k.economy(guildId, userId), econPayload, 'NX');
        await this._redis.sadd(memberIndexKey, userId).catch(() => null);
        migratedCount++;
      }

      const levelsMembersKey = this._k.levelsMembers(guildId);
      for (const [userId, data] of Object.entries(blob.levels ?? {})) {
        await this._redis.set(this._k.levels(guildId, userId), JSON.stringify({ ...DEFAULT_LEVELS_USER(), ...data }), 'NX');
        await this._redis.sadd(levelsMembersKey, userId).catch(() => null);
        migratedCount++;
      }

      for (const [userId, list] of Object.entries(blob.warnings ?? {})) {
        if (Array.isArray(list) && list.length) {
          await this._redis.set(this._k.warnings(guildId, userId), JSON.stringify(list), 'NX');
          migratedCount++;
        }
      }

      if (blob.tickets?.nextNumber) {
        await this._redis.set(this._k.ticketCounter(guildId), String(blob.tickets.nextNumber), 'NX');
        migratedCount++;
      }

      for (const [userId, data] of Object.entries(blob.lolAccounts ?? {})) {
        await this._redis.set(this._k.lolAccount(guildId, userId), JSON.stringify(data), 'NX');
        migratedCount++;
      }
      for (const [userId, data] of Object.entries(blob.tftAccounts ?? {})) {
        await this._redis.set(this._k.tftAccount(guildId, userId), JSON.stringify(data), 'NX');
        migratedCount++;
      }

      for (const type of ['blackjack', 'poker']) {
        for (const [msgId, session] of Object.entries(blob.gameSessions?.[type] ?? {})) {
          await this._redis.set(this._k.game(guildId, type, msgId), JSON.stringify(session), 'NX');
          migratedCount++;
        }
      }

      await this._registerGuild(guildId);

      const backupTtlS = this.constructor?.MIGRATED_BACKUP_TTL_S ?? MIGRATED_BACKUP_TTL_S;
      await this._redis.set(
        `${legacyKey}:migrated_backup`,
        typeof rawBlob === 'string' ? rawBlob : JSON.stringify(blob),
        'EX',
        backupTtlS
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
  },

  async _collectProtectedEconomyOpIds(guildId) {
    const protectedOps = new Set();

    if (this._useRedis) {
      const txKeys = (await this._scanKeys(`{guild:${guildId}}:game_tx:*`)) ?? [];
      for (const txKey of txKeys) {
        const tx = await this._rGet(txKey).catch(() => null);
        if (!tx?.opId) continue;
        protectedOps.add(`debit_tx:${tx.opId}`);
        protectedOps.add(`refund_tx:${tx.opId}`);
        if (tx.type && tx.messageId && tx.userId) {
          protectedOps.add(`settle:${tx.type}:${tx.messageId}:${tx.userId}`);
        }
      }

      for (const type of ['blackjack', 'poker', 'taixiu']) {
        const sessKeys = (await this._scanKeys(`{guild:${guildId}}:game:${type}:*`)) ?? [];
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
            if (sess.bets && typeof sess.bets === 'object') {
              for (const uid of Object.keys(sess.bets)) {
                protectedOps.add(`settle:${type}:${msgId}:${uid}`);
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
    for (const type of ['blackjack', 'poker', 'taixiu']) {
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
        if (sess.bets && typeof sess.bets === 'object') {
          for (const uid of Object.keys(sess.bets)) {
            protectedOps.add(`settle:${type}:${msgId}:${uid}`);
          }
        }
        for (const o of (sess.outcomes ?? [])) {
          if (o?.userId) protectedOps.add(`settle:${type}:${msgId}:${o.userId}`);
        }
      }
    }
    return protectedOps;
  },

  async pruneCompletedEconomyOps(guildId, userId, options = {}) {
    if (!guildId || !userId) return { ok: true, pruned: 0, retained: 0 };
    const now = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const defaultRetentionS = this.constructor?.GAME_REFUND_CLAIM_TTL_S ?? GAME_REFUND_CLAIM_TTL_S;
    const retentionMs = Number.isFinite(options.retentionMs)
      ? options.retentionMs
      : defaultRetentionS * 1000;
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
            this.constructor?.PRUNE_COMPLETED_ECON_OPS_LUA ?? PRUNE_COMPLETED_ECON_OPS_LUA,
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
  },

  async _pruneGuildCompletedOps(options = {}) {
    return this.runEconomyOpsGarbageCollection(options);
  },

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
              precomputedProtected: protectedByGuild.get(guildId),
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

      const rawKeys = (await this._scanKeys('{guild:*}:economy:*')) ?? [];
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
              precomputedProtected: protectedByGuild.get(guildId),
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
  },

  async getEconomySchemaState() {
    const schemaVer = this.constructor?.ECONOMY_SCHEMA_VERSION ?? ECONOMY_SCHEMA_VERSION;
    if (!this._useRedis) {
      await this.ready;
      return this.cache.economySchemaState ?? {
        version: schemaVer,
        state: 'ACTIVE',
        minWriterVersion: schemaVer,
        updatedAt: 0,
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
  },

  async setEconomySchemaState(nextState = {}) {
    const schemaVer = this.constructor?.ECONOMY_SCHEMA_VERSION ?? ECONOMY_SCHEMA_VERSION;
    const payload = {
      version: Number(nextState.version ?? schemaVer),
      state: String(nextState.state ?? 'ACTIVE').toUpperCase(),
      minWriterVersion: Number(nextState.minWriterVersion ?? schemaVer),
      updatedAt: Date.now(),
      ...(nextState.note ? { note: String(nextState.note) } : {}),
    };
    if (!this._useRedis) {
      await this.ready;
      this.cache.economySchemaState = payload;
      await this._saveStrict();
      return payload;
    }
    await this._redis.set(this._k.economySchemaState(), JSON.stringify(payload));
    return payload;
  },

  async _assertEconomyWriteAllowed({ allowDuringDraining = false } = {}) {
    const schemaVer = this.constructor?.ECONOMY_SCHEMA_VERSION ?? ECONOMY_SCHEMA_VERSION;
    const schema = await this.getEconomySchemaState();
    if (!schema) return;
    const minVer = Number(schema.minWriterVersion ?? 0);
    if (Number.isFinite(minVer) && minVer > schemaVer) {
      throw new Error(
        `ECONOMY_SCHEMA_VERSION_FENCED: Process schema v${schemaVer} is below minWriterVersion v${minVer}`
      );
    }
    const state = String(schema.state || 'ACTIVE').toUpperCase();
    if (!allowDuringDraining && (state === 'DRAINING' || state === 'FENCED')) {
      throw new Error(`ECONOMY_SCHEMA_DRAINING: Economy writes fenced (${state})`);
    }
  },

  async rollbackEconomyMigrationToLegacy(guildId, options = {}) {
    if (!guildId) throw new Error('guildId is required');
    const targetSchema = options.targetSchema || 'both';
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
      const econKeys = (await this._scanKeys(`{guild:${guildId}}:economy:*`)) ?? [];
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
        cleanUsers[userId] = sanitizePublicBalance(parsed);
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
  },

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
    const econKeys = (await this._scanKeys('{guild:*}:economy:*').catch(() => [])) ?? [];
    for (const k of econKeys) {
      const m = k.match(/^\{guild:([^}]+)\}:economy:/);
      if (m?.[1]) guildIds.add(m[1]);
    }
    const results = [];
    for (const guildId of guildIds) {
      results.push(await this.rollbackEconomyMigrationToLegacy(guildId, options));
    }
    return { ok: true, results };
  },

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
        for (const type of ['blackjack', 'poker', 'taixiu']) {
          for (const sess of Object.values(guild.gameSessions?.[type] ?? {})) {
            const st = String(sess?.settlementState || sess?.state || '').toUpperCase();
            if (st === 'SETTLEMENT_PENDING' || st === 'SETTLING' || sess?.status === 'settlement_pending' || sess?.status === 'settling') {
              pendingSettlements += 1;
            } else if (sess?.status === 'active' || sess?.state === 'open') {
              activeGameSessions += 1;
            }
          }
        }
        const gProtected = await this._collectProtectedEconomyOpIds(gId);
        for (const op of gProtected) protectedOps.add(op);
      }
    } else {
      const txPattern = guildId ? `{guild:${guildId}}:game_tx:*` : '{guild:*}:game_tx:*';
      const txKeys = (await this._scanKeys(txPattern).catch(() => [])) ?? [];
      for (const txKey of txKeys) {
        const tx = await this._rGet(txKey).catch(() => null);
        if (!tx) continue;
        if (['PENDING', 'BET_DEBITED', 'MESSAGE_CREATED'].includes(tx.state)) {
          pendingGameTransactions += 1;
        }
      }

      const guildSet = new Set(guildId ? [guildId] : []);
      for (const type of ['blackjack', 'poker', 'taixiu']) {
        const sessPattern = guildId ? `{guild:${guildId}}:game:${type}:*` : `{guild:*}:game:${type}:*`;
        const sessKeys = (await this._scanKeys(sessPattern).catch(() => [])) ?? [];
        for (const sk of sessKeys) {
          const gm = sk.match(/^(?:\{guild:([^}]+)\}|guild:([^:]+)):game:/);
          if (gm?.[1] || gm?.[2]) guildSet.add(gm[1] || gm[2]);
          const sess = await this._rGet(sk).catch(() => null);
          if (!sess) continue;
          const st = String(sess.settlementState || sess.state || '').toUpperCase();
          if (st === 'SETTLEMENT_PENDING' || st === 'SETTLING' || sess.status === 'settlement_pending' || sess.status === 'settling') {
            pendingSettlements += 1;
          } else if (sess.status === 'active' || sess.state === 'open') {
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

      const legacyBlobKeys = (await this._scanKeys(guildId ? `guild:${guildId}` : 'guild:*').catch(() => [])) ?? [];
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
        pendingLegacyUsers,
      },
      transfer: { ...this._metrics.transfer },
    };
  },

  async _cadDelete(key, expectedVal) {
    if (typeof this._redis.eval === 'function') {
      try {
        const res = await this._redis.eval(this.constructor?.CAD_LUA ?? CAD_LUA, 1, key, expectedVal);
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
  },

  async _reconcileLegacyDelta(guildId, userId, legacyKey, newKey, knownSnapshot = null) {
    const memberIndexKey = this._k.economyMembers(guildId);
    const maxRetries = 3;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const currentLegacyRaw = await this._redis.get(legacyKey);
      if (currentLegacyRaw == null) return;

      let currentLegacy = null;
      try { currentLegacy = JSON.parse(currentLegacyRaw); } catch { currentLegacy = {}; }

      const legacyHash = crypto.createHash('sha256').update(currentLegacyRaw).digest('hex');

      // Prefer single-slot atomic Lua CAS so concurrent TRANSFER_LUA/DEBIT_LUA/_ops writes are never overwritten.
      if (typeof this._redis.eval === 'function' && this.constructor?.RECONCILE_NEW_KEY_LUA) {
        const hasBase = Boolean(knownSnapshot && typeof knownSnapshot === 'object');
        const rawRes = await this._redis.eval(
          this.constructor.RECONCILE_NEW_KEY_LUA,
          2,
          newKey,
          memberIndexKey,
          legacyHash,
          String(currentLegacy.silver ?? 0),
          String(currentLegacy.gold ?? 0),
          String(currentLegacy.diamond ?? 0),
          hasBase ? '1' : '0',
          String(knownSnapshot?.silver ?? 0),
          String(knownSnapshot?.gold ?? 0),
          String(knownSnapshot?.diamond ?? 0),
          userId,
          currentLegacyRaw
        );
        const parsed = typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
        if (!parsed?.ok) {
          throw new Error(`RECONCILE_NEW_KEY_LUA failed: ${parsed?.error || 'UNKNOWN'}`);
        }
        if ((parsed.deltaSilver ?? 0) > 0 || (parsed.deltaGold ?? 0) > 0 || (parsed.deltaDiamond ?? 0) > 0) {
          console.warn(`[stateStore] Reconciled unmerged legacy balance for ${userId}: +${parsed.deltaSilver}s, +${parsed.deltaGold}g, +${parsed.deltaDiamond}d`);
        }
        const cad = await this._cadDelete(legacyKey, currentLegacyRaw);
        if (cad === 1) {
          return;
        }
        continue;
      }

      const currentNewRaw = await this._redis.get(newKey);
      let currentNew = null;
      try { currentNew = currentNewRaw ? JSON.parse(currentNewRaw) : null; } catch { currentNew = null; }

      if (!currentNew) {
        await this._redis.set(newKey, currentLegacyRaw);
        await this._cadDelete(legacyKey, currentLegacyRaw);
        await this._redis.sadd(memberIndexKey, userId).catch(() => null);
        return;
      }

      if (currentNew._legacyHash === legacyHash) {
        const cad = await this._cadDelete(legacyKey, currentLegacyRaw);
        if (cad === 1) {
          await this._redis.sadd(memberIndexKey, userId).catch(() => null);
          return;
        }
        continue;
      }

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
  },

  async _ensureEconUserKeyMigrated(guildId, userId) {
    if (!this._useRedis) return;
    const newKey = this._k.economy(guildId, userId);
    const legacyKey = `guild:${guildId}:economy:${userId}`;
    const memberIndexKey = this._k.economyMembers(guildId);

    try {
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
        for (const delayMs of [150, 300]) {
          await new Promise((r) => setTimeout(r, delayMs));
          legacyRaw = await this._redis.get(legacyKey);
          if (legacyRaw == null) return;
          locked = await this._redis.set(lockKey, lockToken, 'EX', 5, 'NX').catch(() => null);
          if (locked === 'OK' || locked === true || locked === 1) break;
        }
        if (locked !== 'OK' && locked !== true && locked !== 1) {
          const busyErr = new Error(`MIGRATION_IN_PROGRESS for ${userId}`);
          busyErr.code = 'MIGRATION_IN_PROGRESS';
          throw busyErr;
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
      if (err?.code === 'MIGRATION_IN_PROGRESS') throw err;
      console.warn(`[stateStore] Warning: _ensureEconUserKeyMigrated failed for ${userId}: ${err.message}`);
    }
  },

  async _redisGetEconUser(guildId, userId) {
    await this._ensureEconUserKeyMigrated(guildId, userId);
    let data = await this._rGet(this._k.economy(guildId, userId));
    if (!data) {
      const legacy = await this._rGet(this._k.legacyGuild(guildId));
      if (legacy?.economy?.users?.[userId]) {
        await this._migrateGuildBlob(guildId);
        data = await this._rGet(this._k.economy(guildId, userId));
      }
    }
    return { ...DEFAULT_ECONOMY_USER(), ...(data ?? {}) };
  },

  async rebuildEconomyMemberIndex(guildId) {
    if (!guildId) return 0;
    if (!this._useRedis) {
      const guild = await this._fileGetGuild(guildId);
      return Object.keys(guild.economy?.users ?? {}).length;
    }
    const pattern = `{guild:${guildId}}:economy:*`;
    const keys = (await this._scanKeys(pattern)) ?? [];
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
  },
};
