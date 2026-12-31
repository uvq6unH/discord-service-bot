/**
 * gameSessionStore.js — Durable game transaction & session recovery prototype methods for StateStore.
 */

import {
  DEFAULT_ECONOMY_USER,
  GAME_SESSION_STALE_MS,
  GAME_REFUND_CLAIM_TTL_S,
  GAME_TX_STALE_MS,
  sanitizePublicBalance,
} from './economyConstants.js';
import {
  ATOMIC_GAME_REFUND_LUA,
  ATOMIC_GAME_DEBIT_TX_LUA,
  ATOMIC_ACTIVATE_GAME_SESSION_LUA,
  ATOMIC_IN_GAME_WAGER_SESSION_LUA,
  ATOMIC_REFUND_TX_LUA,
  ATOMIC_TAIXIU_PLACE_BET_LUA,
  ATOMIC_TAIXIU_CLAIM_SETTLE_LUA,
  ATOMIC_TAIXIU_FINALIZE_LUA,
} from './economyLuaScripts.js';
import {
  TAIXIU_REFUND_GRACE_MS,
  TAIXIU_SETTLE_LEASE_MS,
  TAIXIU_MAX_SIDES_PER_USER,
  TAIXIU_HISTORY_LIMIT,
  computeTaixiuPayouts,
  computeTaixiuTotalStakes,
} from '../bot/taixiuMath.js';

export const gameSessionMethods = {
  async getGameSession(guildId, type, messageId) {
    if (this._useRedis) {
      return this._rGet(this._k.game(guildId, type, messageId));
    }
    const guild = await this._fileGetGuild(guildId);
    return guild.gameSessions?.[type]?.[messageId] ?? null;
  },

  async getGameTransaction(guildId, opId) {
    if (this._useRedis) {
      return this._rGet(this._k.gameTx(guildId, opId));
    }
    const guild = await this._fileGetGuild(guildId);
    return guild.gameTransactions?.[opId] ?? null;
  },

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
      updatedAt: now,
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
  },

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
            this.constructor?.ATOMIC_GAME_DEBIT_TX_LUA ?? ATOMIC_GAME_DEBIT_TX_LUA,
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
          return parsed.user ? { ...parsed, user: sanitizePublicBalance(parsed.user) } : parsed;
        }
      }

      return this._withEconomyLock(guildId, tx.userId, async () => {
        const freshTx = await this.getGameTransaction(guildId, opId);
        const user = await this._redisGetEconUser(guildId, tx.userId);
        const debitOpId = `debit_tx:${opId}`;
        if (user?._ops?.[debitOpId] || ['BET_DEBITED', 'MESSAGE_CREATED', 'SESSION_ACTIVE', 'COMPLETED'].includes(freshTx?.state)) {
          return { ok: true, alreadyDebited: true, user: sanitizePublicBalance(user), tx: freshTx };
        }
        if (freshTx?.state !== 'PENDING') {
          return { ok: false, error: 'INVALID_TX_STATE', state: freshTx?.state };
        }
        const cur = Number(user[tx.currency] ?? 0);
        if (cur < tx.amount) {
          return { ok: false, error: 'INSUFFICIENT_FUNDS', user: sanitizePublicBalance(user) };
        }
        user[tx.currency] = Math.max(0, Math.floor(cur - tx.amount));
        user._ops = { ...(user._ops ?? {}), [debitOpId]: { d: -tx.amount, c: tx.currency, t: now } };
        const nextTx = { ...freshTx, state: 'BET_DEBITED', updatedAt: now };
        await this._redis.set(econKey, JSON.stringify(user));
        await this._redis.set(txKey, JSON.stringify(nextTx)).catch(() => null);
        await this._redis.sadd(memberIndexKey, tx.userId).catch(() => null);
        return { ok: true, alreadyDebited: false, user: sanitizePublicBalance(user), tx: nextTx };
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
  },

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
  },

  async activateGameSessionFromTransaction(guildId, opId, type, messageId, session) {
    const staleMs = this.constructor?.GAME_SESSION_STALE_MS ?? GAME_SESSION_STALE_MS;
    const payload = {
      ...session,
      opId,
      settlementState: session.settlementState || 'ACTIVE',
      expiresAt: session.expiresAt ?? ((Number(session.createdAt) || Date.now()) + staleMs),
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
            this.constructor?.ATOMIC_ACTIVATE_GAME_SESSION_LUA ?? ATOMIC_ACTIVATE_GAME_SESSION_LUA,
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
  },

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
            this.constructor?.ATOMIC_IN_GAME_WAGER_SESSION_LUA ?? ATOMIC_IN_GAME_WAGER_SESSION_LUA,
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

      return this.withGameSessionLock(guildId, type, messageId, async () => {
        const curTx = await this.getGameTransaction(guildId, opId);
        const curSess = await this.getGameSession(guildId, type, messageId);
        if (!curTx) throw new Error('Failed to commit in-game wager: TX_NOT_FOUND');
        if (!curSess) throw new Error('Failed to commit in-game wager: SESSION_NOT_FOUND');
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
          appliedWagerOps: [...existingOps, opId],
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
      if (!curTx) throw new Error('Failed to commit in-game wager: TX_NOT_FOUND');
      if (!curSess) throw new Error('Failed to commit in-game wager: SESSION_NOT_FOUND');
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
        appliedWagerOps: [...existingOps, opId],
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
  },

  async refundGameTransactionAtomic(guildId, opId) {
    const tx = await this.getGameTransaction(guildId, opId);
    if (!tx) return { refunded: false, alreadyRefunded: false };
    const claimTtlS = this.constructor?.GAME_REFUND_CLAIM_TTL_S ?? GAME_REFUND_CLAIM_TTL_S;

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
            this.constructor?.ATOMIC_REFUND_TX_LUA ?? ATOMIC_REFUND_TX_LUA,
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
            await this._redis.expire(txKey, claimTtlS).catch(() => null);
          }
          return {
            refunded: Boolean(parsed.applied),
            alreadyRefunded: Boolean(parsed.alreadyRefunded),
            rejectedPending: Boolean(parsed.rejectedPending),
            user: parsed.user ? sanitizePublicBalance(parsed.user) : null,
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
          await this._redis.expire(txKey, claimTtlS).catch(() => null);
        }
        return { refunded: true, alreadyRefunded: false, user: sanitizePublicBalance(user) };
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
  },

  async markGameSessionSettlement(guildId, type, messageId, settlementState, extra = {}) {
    if (!guildId || !type || !messageId || !settlementState) return null;
    const statusMap = {
      SETTLEMENT_PENDING: 'settlement_pending',
      SETTLED_WIN: 'settled_win',
      SETTLED_LOSS: 'settled_loss',
      SETTLED_CANCELLED: 'settled_cancelled',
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
        ...(extra.totalPayout !== undefined ? { totalPayout: extra.totalPayout } : {}),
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
  },

  async setGameSession(guildId, type, messageId, session) {
    const staleMs = this.constructor?.GAME_SESSION_STALE_MS ?? GAME_SESSION_STALE_MS;
    const payload = {
      ...session,
      expiresAt: session.expiresAt ?? ((Number(session.createdAt) || Date.now()) + staleMs),
    };
    if (this._useRedis) {
      await this._registerGuild(guildId);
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
  },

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
  },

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
  },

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
      return { applied: true, alreadyRefunded: false, user: sanitizePublicBalance(user) };
    });
  },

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
          this.constructor?.ATOMIC_GAME_REFUND_LUA ?? ATOMIC_GAME_REFUND_LUA,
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
        user: parsed.user ? sanitizePublicBalance(parsed.user) : null,
      };
    }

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
  },

  async _expireRefundClaimTombstones(guildId, type, messageId, entries, opId = null) {
    const claimTtlS = this.constructor?.GAME_REFUND_CLAIM_TTL_S ?? GAME_REFUND_CLAIM_TTL_S;
    if (this._useRedis) {
      if (typeof this._redis.expire !== 'function') return;
      for (const entry of entries) {
        await this._redis
          .expire(this._k.gameRefundClaim(guildId, type, messageId, entry.userId), claimTtlS)
          .catch(() => null);
      }
      if (opId) {
        await this._redis
          .expire(this._k.gameTx(guildId, opId), claimTtlS)
          .catch(() => null);
      }
      return;
    }

    const guild = await this._fileGetGuild(guildId);
    const now = Date.now();
    const maxRetentionMs = claimTtlS * 1000;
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
  },

  async _refundAndDeleteGameSessionUnlocked(guildId, type, messageId, options = {}) {
    const session = await this.getGameSession(guildId, type, messageId);
    if (!session) return { refunded: false, deleted: false };

    const settlementState = String(session.settlementState || '').toUpperCase();
    const statusLower = String(session.status || '').toLowerCase();

    if (
      ['SETTLED_LOSS', 'SETTLED_WIN', 'SETTLED_CANCELLED'].includes(settlementState) ||
      ['settled_loss', 'settled_win', 'settled_cancelled', 'finished'].includes(statusLower)
    ) {
      const entries = this._collectGameRefundEntries(type, { ...session, status: 'active' });
      await this.deleteGameSession(guildId, type, messageId, { strict: true });
      await this._expireRefundClaimTombstones(guildId, type, messageId, entries, session.opId);
      return { refunded: false, deleted: true, terminalState: settlementState || statusLower };
    }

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
  },

  async refundAndDeleteGameSession(guildId, type, messageId, options = {}) {
    if (options.lockHeld) {
      return this._refundAndDeleteGameSessionUnlocked(guildId, type, messageId, options);
    }
    return this.withGameSessionLock(guildId, type, messageId, () =>
      this._refundAndDeleteGameSessionUnlocked(guildId, type, messageId, options)
    );
  },

  async purgeStaleGameSessions(maxAgeMs = GAME_SESSION_STALE_MS, options = {}) {
    const stats = { totalScanned: 0, purged: 0, skipped: 0, failed: 0, txRecovered: 0, tombstonesExpired: 0 };
    const defaultTxStaleMs = this.constructor?.GAME_TX_STALE_MS ?? GAME_TX_STALE_MS;
    const claimTtlS = this.constructor?.GAME_REFUND_CLAIM_TTL_S ?? GAME_REFUND_CLAIM_TTL_S;
    const txStaleMs = Number.isFinite(options.recoverTxAgeMs)
      ? options.recoverTxAgeMs
      : (maxAgeMs === 0 ? 0 : defaultTxStaleMs);

    if (!this._useRedis) {
      await this.ready;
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
      const txRecFile = await this.recoverStaleTaixiuSessions({ nowMs: Date.now() }).catch(() => ({ purged: 0, skipped: 0, failed: 1 }));
      stats.purged += txRecFile.purged;
      stats.skipped += txRecFile.skipped;
      stats.failed += txRecFile.failed;
      return stats;
    }

    try {
      const txKeys = await this._scanKeys('{guild:*}:game_tx:*');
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
                await this._redis.expire(txKey, claimTtlS).catch(() => null);
                stats.tombstonesExpired++;
              }
            }
          } else if (['REFUNDED', 'REJECTED', 'SETTLED_WIN', 'SETTLED_LOSS', 'SETTLED_CANCELLED'].includes(tx.state)) {
            if (typeof this._redis.ttl === 'function' && typeof this._redis.expire === 'function') {
              const ttl = await this._redis.ttl(txKey).catch(() => null);
              if (ttl === -1) {
                await this._redis.expire(txKey, claimTtlS).catch(() => null);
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

    for (const type of ['blackjack', 'poker']) {
      let keys;
      try {
        keys = await this._scanKeys(`{guild:*}:game:${type}:*`);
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

    if (typeof this._redis.ttl === 'function' && typeof this._redis.expire === 'function') {
      try {
        const claimKeys = await this._scanKeys('{guild:*}:game_refund:*');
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
              await this._redis.expire(claimKey, claimTtlS);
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

    const txRecRedis = await this.recoverStaleTaixiuSessions({ nowMs: Date.now() }).catch(() => ({ purged: 0, skipped: 0, failed: 1 }));
    stats.purged += txRecRedis.purged;
    stats.skipped += txRecRedis.skipped;
    stats.failed += txRecRedis.failed;

    if (stats.purged > 0) console.log(`[StateStore] Purged ${stats.purged} stale game session(s) from Redis.`);

    if (options.pruneCompletedOps === true || stats.purged > 0 || stats.txRecovered > 0 || stats.tombstonesExpired > 0) {
      await this._pruneGuildCompletedOps(options).catch((err) => {
        stats.failed++;
        console.warn('[StateStore] purge: _pruneGuildCompletedOps failed:', err.message);
      });
    }

    return stats;
  },

  async placeTaixiuBetAtomic({
    guildId,
    messageId,
    userId,
    betKey,
    amount,
    minBet = 1,
    maxBet = 1_000_000,
    maxSides = TAIXIU_MAX_SIDES_PER_USER,
    opId = '',
    nowMs = Date.now(),
  }) {
    const cleanAmount = Math.floor(Number(amount));
    if (!guildId || !messageId || !userId || !betKey || !Number.isFinite(cleanAmount) || cleanAmount <= 0) {
      return { ok: false, error: 'INVALID_AMOUNT' };
    }
    if (cleanAmount < minBet) {
      return { ok: false, error: 'BELOW_MIN_BET', minBet };
    }
    await this._assertEconomyWriteAllowed();

    if (this._useRedis) {
      await this._registerGuild(guildId);
      await this._ensureEconUserKeyMigrated(guildId, userId);
      const sessKey = this._k.game(guildId, 'taixiu', messageId);
      const econKey = this._k.economy(guildId, userId);
      const memberIndexKey = this._k.economyMembers(guildId);
      if (typeof this._redis.eval === 'function') {
        const rawRes = await this._redis.eval(
          ATOMIC_TAIXIU_PLACE_BET_LUA,
          3,
          sessKey,
          econKey,
          memberIndexKey,
          String(userId),
          String(betKey),
          String(cleanAmount),
          String(minBet),
          String(maxBet),
          String(maxSides),
          String(opId || ''),
          String(nowMs)
        );
        const parsed = typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
        if (!parsed || typeof parsed !== 'object') {
          throw new Error('Invalid response from ATOMIC_TAIXIU_PLACE_BET_LUA');
        }
        return parsed.user ? { ...parsed, user: sanitizePublicBalance(parsed.user) } : parsed;
      }
      // Fallback for minimal mock Redis without eval (uses in-process lock)
      return this.withGameSessionLock(guildId, 'taixiu', messageId, async () => {
        const sess = await this.getGameSession(guildId, 'taixiu', messageId);
        if (!sess) return { ok: false, error: 'SESSION_NOT_FOUND' };
        const user = await this._redisGetEconUser(guildId, userId);
        user._ops = (user._ops && typeof user._ops === 'object') ? user._ops : {};
        if (opId && user._ops[opId] !== undefined) {
          return { ok: true, alreadyApplied: true, user: sanitizePublicBalance(user), session: sess };
        }
        const state = String(sess.state || sess.status || '');
        if (state !== 'open' || (sess.closesAt > 0 && nowMs >= sess.closesAt)) {
          return { ok: false, error: 'TABLE_CLOSED', state };
        }
        const currency = sess.currency || 'silver';
        const curBal = Number(user[currency] ?? 0);
        if (curBal < cleanAmount) return { ok: false, error: 'INSUFFICIENT_FUNDS', user: sanitizePublicBalance(user) };
        const bets = sess.bets && typeof sess.bets === 'object' ? { ...sess.bets } : {};
        const userBets = bets[userId] && typeof bets[userId] === 'object' ? { ...bets[userId] } : {};
        const activeKeys = Object.keys(userBets).filter((k) => Number(userBets[k]) > 0);
        if (!activeKeys.includes(betKey) && activeKeys.length >= maxSides) {
          return { ok: false, error: 'MAX_SIDES_REACHED', maxSides };
        }
        const nextDoorAmt = Math.floor((Number(userBets[betKey]) || 0) + cleanAmount);
        if (nextDoorAmt > maxBet) {
          return { ok: false, error: 'EXCEEDS_MAX_BET', maxBet, currentDoorAmount: Number(userBets[betKey]) || 0 };
        }
        user[currency] = Math.max(0, Math.floor(curBal - cleanAmount));
        if (opId) user._ops[opId] = { d: -cleanAmount, c: currency, t: nowMs };
        userBets[betKey] = nextDoorAmt;
        bets[userId] = userBets;
        const nextSess = { ...sess, bets, updatedAt: nowMs };
        await this._redis.set(econKey, JSON.stringify(user));
        await this._redis.set(sessKey, JSON.stringify(nextSess));
        await this._redis.sadd(memberIndexKey, userId).catch(() => null);
        return { ok: true, alreadyApplied: false, doorAmount: nextDoorAmt, user: sanitizePublicBalance(user), session: nextSess };
      });
    }

    return this.withGameSessionLock(guildId, 'taixiu', messageId, async () => {
      return this._withEconomyLock(guildId, userId, async () => {
        const guild = await this._fileGetGuild(guildId);
        const sess = guild.gameSessions?.taixiu?.[messageId];
        if (!sess) return { ok: false, error: 'SESSION_NOT_FOUND' };
        guild.economy.users[userId] ??= DEFAULT_ECONOMY_USER();
        const user = guild.economy.users[userId];
        user._ops = (user._ops && typeof user._ops === 'object') ? user._ops : {};
        if (opId && user._ops[opId] !== undefined) {
          return { ok: true, alreadyApplied: true, user: sanitizePublicBalance(user), session: structuredClone(sess) };
        }
        const state = String(sess.state || sess.status || '');
        if (state !== 'open' || (sess.closesAt > 0 && nowMs >= sess.closesAt)) {
          return { ok: false, error: 'TABLE_CLOSED', state };
        }
        const currency = sess.currency || 'silver';
        const curBal = Number(user[currency] ?? 0);
        if (curBal < cleanAmount) return { ok: false, error: 'INSUFFICIENT_FUNDS', user: sanitizePublicBalance(user) };
        sess.bets = sess.bets && typeof sess.bets === 'object' ? sess.bets : {};
        sess.bets[userId] = sess.bets[userId] && typeof sess.bets[userId] === 'object' ? sess.bets[userId] : {};
        const activeKeys = Object.keys(sess.bets[userId]).filter((k) => Number(sess.bets[userId][k]) > 0);
        if (!activeKeys.includes(betKey) && activeKeys.length >= maxSides) {
          return { ok: false, error: 'MAX_SIDES_REACHED', maxSides };
        }
        const nextDoorAmt = Math.floor((Number(sess.bets[userId][betKey]) || 0) + cleanAmount);
        if (nextDoorAmt > maxBet) {
          return { ok: false, error: 'EXCEEDS_MAX_BET', maxBet, currentDoorAmount: Number(sess.bets[userId][betKey]) || 0 };
        }
        user[currency] = Math.max(0, Math.floor(curBal - cleanAmount));
        if (opId) user._ops[opId] = { d: -cleanAmount, c: currency, t: nowMs };
        sess.bets[userId][betKey] = nextDoorAmt;
        sess.updatedAt = nowMs;
        await this._saveStrict();
        return { ok: true, alreadyApplied: false, doorAmount: nextDoorAmt, user: sanitizePublicBalance(user), session: structuredClone(sess) };
      });
    });
  },

  async claimTaixiuSettleAtomic({
    guildId,
    messageId,
    mode = 'payout',
    workerId = 'worker',
    nowMs = Date.now(),
    leaseMs = TAIXIU_SETTLE_LEASE_MS,
    roll = null,
    minRefundGraceMs = TAIXIU_REFUND_GRACE_MS,
    forceEarly = false,
  }) {
    if (this._useRedis) {
      const sessKey = this._k.game(guildId, 'taixiu', messageId);
      if (typeof this._redis.eval === 'function') {
        const rawRes = await this._redis.eval(
          ATOMIC_TAIXIU_CLAIM_SETTLE_LUA,
          1,
          sessKey,
          String(mode),
          String(workerId),
          String(nowMs),
          String(leaseMs),
          roll ? JSON.stringify(roll) : '',
          String(minRefundGraceMs),
          forceEarly ? '1' : '0'
        );
        return typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
      }
      return this.withGameSessionLock(guildId, 'taixiu', messageId, async () => {
        const sess = await this.getGameSession(guildId, 'taixiu', messageId);
        if (!sess) return { claimed: false, reason: 'SESSION_NOT_FOUND' };
        const state = String(sess.state || sess.status || 'open');
        if (state === 'settled') return { claimed: false, reason: 'ALREADY_SETTLED', session: sess };
        if (state === 'open') {
          if (mode === 'refund' && sess.closesAt > 0 && nowMs < sess.closesAt + minRefundGraceMs) {
            return { claimed: false, reason: 'STILL_ACTIVE_GRACE', session: sess };
          }
          if (mode !== 'refund' && !forceEarly && sess.closesAt > 0 && nowMs < sess.closesAt) {
            return { claimed: false, reason: 'NOT_YET_CLOSED', session: sess };
          }
          const next = {
            ...sess,
            ...(mode !== 'refund' && Array.isArray(roll) ? { roll } : {}),
            state: 'settling',
            status: 'settling',
            settleMode: mode,
            settleOwner: workerId,
            settleLeaseUntil: nowMs + leaseMs,
            updatedAt: nowMs,
          };
          await this._redis.set(sessKey, JSON.stringify(next));
          return { claimed: true, mode, takeover: false, session: next };
        }
        if (state === 'settling') {
          if (sess.settleOwner === workerId || nowMs >= (Number(sess.settleLeaseUntil) || 0)) {
            const next = { ...sess, settleOwner: workerId, settleLeaseUntil: nowMs + leaseMs, updatedAt: nowMs };
            await this._redis.set(sessKey, JSON.stringify(next));
            return { claimed: true, mode: next.settleMode || 'refund', takeover: sess.settleOwner !== workerId, session: next };
          }
          return { claimed: false, reason: 'LEASE_HELD', session: sess };
        }
        return { claimed: false, reason: 'INVALID_STATE', session: sess };
      });
    }

    return this.withGameSessionLock(guildId, 'taixiu', messageId, async () => {
      const guild = await this._fileGetGuild(guildId);
      const sess = guild.gameSessions?.taixiu?.[messageId];
      if (!sess) return { claimed: false, reason: 'SESSION_NOT_FOUND' };
      const state = String(sess.state || sess.status || 'open');
      if (state === 'settled') return { claimed: false, reason: 'ALREADY_SETTLED', session: structuredClone(sess) };
      if (state === 'open') {
        if (mode === 'refund' && sess.closesAt > 0 && nowMs < sess.closesAt + minRefundGraceMs) {
          return { claimed: false, reason: 'STILL_ACTIVE_GRACE', session: structuredClone(sess) };
        }
        if (mode !== 'refund' && !forceEarly && sess.closesAt > 0 && nowMs < sess.closesAt) {
          return { claimed: false, reason: 'NOT_YET_CLOSED', session: structuredClone(sess) };
        }
        if (mode !== 'refund' && Array.isArray(roll)) sess.roll = roll;
        sess.state = 'settling';
        sess.status = 'settling';
        sess.settleMode = mode;
        sess.settleOwner = workerId;
        sess.settleLeaseUntil = nowMs + leaseMs;
        sess.updatedAt = nowMs;
        await this._saveStrict();
        return { claimed: true, mode, takeover: false, session: structuredClone(sess) };
      }
      if (state === 'settling') {
        if (sess.settleOwner === workerId || nowMs >= (Number(sess.settleLeaseUntil) || 0)) {
          const takeover = sess.settleOwner !== workerId;
          sess.settleOwner = workerId;
          sess.settleLeaseUntil = nowMs + leaseMs;
          sess.updatedAt = nowMs;
          await this._saveStrict();
          return { claimed: true, mode: sess.settleMode || 'refund', takeover, session: structuredClone(sess) };
        }
        return { claimed: false, reason: 'LEASE_HELD', session: structuredClone(sess) };
      }
      return { claimed: false, reason: 'INVALID_STATE', session: structuredClone(sess) };
    });
  },

  async finalizeTaixiuSessionAtomic({ guildId, messageId, workerId = '', nowMs = Date.now(), ttlSeconds = 86_400 }) {
    if (this._useRedis) {
      const sessKey = this._k.game(guildId, 'taixiu', messageId);
      if (typeof this._redis.eval === 'function') {
        const rawRes = await this._redis.eval(
          ATOMIC_TAIXIU_FINALIZE_LUA,
          1,
          sessKey,
          String(workerId),
          String(nowMs),
          String(ttlSeconds)
        );
        return typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
      }
      return this.withGameSessionLock(guildId, 'taixiu', messageId, async () => {
        const sess = await this.getGameSession(guildId, 'taixiu', messageId);
        if (!sess) return { ok: false, error: 'SESSION_NOT_FOUND' };
        const next = { ...sess, state: 'settled', status: 'settled', settledAt: sess.settledAt ?? nowMs, settleLeaseUntil: 0, updatedAt: nowMs };
        await this._redis.set(sessKey, JSON.stringify(next));
        if (ttlSeconds > 0 && typeof this._redis.expire === 'function') {
          await this._redis.expire(sessKey, ttlSeconds).catch(() => null);
        }
        return { ok: true, alreadySettled: sess.state === 'settled', session: next };
      });
    }

    return this.withGameSessionLock(guildId, 'taixiu', messageId, async () => {
      const guild = await this._fileGetGuild(guildId);
      const sess = guild.gameSessions?.taixiu?.[messageId];
      if (!sess) return { ok: false, error: 'SESSION_NOT_FOUND' };
      const alreadySettled = sess.state === 'settled';
      sess.state = 'settled';
      sess.status = 'settled';
      sess.settledAt = sess.settledAt ?? nowMs;
      sess.settleLeaseUntil = 0;
      sess.updatedAt = nowMs;
      await this._saveStrict();
      return { ok: true, alreadySettled, session: structuredClone(sess) };
    });
  },

  async pushTaixiuHistory(guildId, entry, limit = TAIXIU_HISTORY_LIMIT) {
    if (!guildId || !entry) return [];
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || TAIXIU_HISTORY_LIMIT));
    if (this._useRedis) {
      const key = this._k.taixiuHistory(guildId);
      await this._redis.lpush(key, JSON.stringify(entry));
      await this._redis.ltrim(key, 0, safeLimit - 1);
      if (typeof this._redis.expire === 'function') {
        await this._redis.expire(key, 30 * 86_400).catch(() => null);
      }
      return this.getTaixiuHistory(guildId, safeLimit);
    }
    const guild = await this._fileGetGuild(guildId);
    guild.taixiuHistory = [entry, ...(Array.isArray(guild.taixiuHistory) ? guild.taixiuHistory : [])].slice(0, safeLimit);
    await this._save();
    return guild.taixiuHistory;
  },

  async getTaixiuHistory(guildId, limit = TAIXIU_HISTORY_LIMIT) {
    if (!guildId) return [];
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || TAIXIU_HISTORY_LIMIT));
    if (this._useRedis) {
      const key = this._k.taixiuHistory(guildId);
      if (typeof this._redis.lrange !== 'function') return [];
      const raw = await this._redis.lrange(key, 0, safeLimit - 1).catch(() => []);
      if (!Array.isArray(raw)) return [];
      return raw.map((item) => {
        if (item && typeof item === 'object') return item;
        try { return JSON.parse(item); } catch { return null; }
      }).filter(Boolean);
    }
    const guild = await this._fileGetGuild(guildId);
    return (Array.isArray(guild.taixiuHistory) ? guild.taixiuHistory : []).slice(0, safeLimit);
  },

  async recoverStaleTaixiuSessions({
    nowMs = Date.now(),
    workerId = 'taixiu_recovery',
    minRefundGraceMs = TAIXIU_REFUND_GRACE_MS,
    leaseMs = TAIXIU_SETTLE_LEASE_MS,
  } = {}) {
    const stats = { purged: 0, skipped: 0, failed: 0 };
    const targets = [];

    if (!this._useRedis) {
      await this.ready;
      for (const [guildId, guild] of Object.entries(this.cache.guilds ?? {})) {
        for (const msgId of Object.keys(guild.gameSessions?.taixiu ?? {})) {
          targets.push([guildId, msgId]);
        }
      }
    } else {
      const keys = await this._scanKeys('{guild:*}:game:taixiu:*').catch(() => []);
      for (const key of (keys ?? [])) {
        const match = key.match(/^(?:\{guild:([^}]+)\}|guild:([^:]+)):game:taixiu:(.+)$/);
        if (!match) continue;
        targets.push([match[1] || match[2], match[3]]);
      }
    }

    for (const [guildId, messageId] of targets) {
      try {
        const existing = await this.getGameSession(guildId, 'taixiu', messageId);
        if (!existing) continue;
        if (String(existing.state || '') === 'settled') {
          if (this._useRedis && typeof this._redis.ttl === 'function' && typeof this._redis.expire === 'function') {
            const key = this._k.game(guildId, 'taixiu', messageId);
            const ttl = await this._redis.ttl(key).catch(() => null);
            if (ttl === -1) await this._redis.expire(key, 86_400).catch(() => null);
          }
          stats.skipped += 1;
          continue;
        }

        const claim = await this.claimTaixiuSettleAtomic({
          guildId,
          messageId,
          mode: 'refund',
          workerId,
          nowMs,
          leaseMs,
          minRefundGraceMs,
        });
        if (!claim?.claimed) {
          stats.skipped += 1;
          continue;
        }

        const sess = claim.session;
        const currency = sess.currency || 'silver';
        let hadFailure = false;

        if (claim.mode === 'payout' && Array.isArray(sess.roll)) {
          const calc = computeTaixiuPayouts(sess.bets, sess.roll);
          for (const u of calc.users) {
            if (u.totalPayout <= 0) continue;
            try {
              await this.applyGameSettlementAtomic(guildId, 'taixiu', messageId, u.userId, currency, u.totalPayout);
            } catch (err) {
              hadFailure = true;
              console.warn(`[StateStore] taixiu recovery payout failed ${guildId}:${messageId}:${u.userId}:`, err.message);
            }
          }
        } else {
          const refunds = computeTaixiuTotalStakes(sess.bets);
          for (const r of refunds) {
            try {
              await this.applyGameSettlementAtomic(guildId, 'taixiu', messageId, r.userId, currency, r.amount);
            } catch (err) {
              hadFailure = true;
              console.warn(`[StateStore] taixiu recovery refund failed ${guildId}:${messageId}:${r.userId}:`, err.message);
            }
          }
        }

        if (hadFailure) {
          stats.failed += 1;
          continue;
        }

        await this.finalizeTaixiuSessionAtomic({ guildId, messageId, workerId, nowMs, ttlSeconds: 86_400 });
        stats.purged += 1;
      } catch (err) {
        stats.failed += 1;
        console.warn(`[StateStore] taixiu recovery failed for ${guildId}:${messageId}:`, err.message);
      }
    }

    return stats;
  },
};
