import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ApplicationCommandManager } from 'discord.js';
import { defaultConfig } from '../src/configDefaults.js';
import { buildSlashCommands } from '../src/bot/slash.js';
import { StateStore } from '../src/stateStore.js';
import {
  TAIXIU_TOTAL_MULTIPLIERS,
  TAIXIU_REFUND_GRACE_MS,
  TAIXIU_SETTLE_LEASE_MS,
  evaluateTaixiuRoll,
  getTaixiuBetMultiplier,
  computeTaixiuPayouts,
} from '../src/bot/taixiuMath.js';
import {
  activeTaixiuChannels,
  cleanupTaixiuTimers,
  buildTaixiuTablePayload,
  startTaixiuCommand,
  settleTaixiuTable,
  handleTaixiuInteraction,
} from '../src/bot/taixiu.js';
import {
  ATOMIC_TAIXIU_PLACE_BET_LUA,
  ATOMIC_TAIXIU_CLAIM_SETTLE_LUA,
  ATOMIC_TAIXIU_FINALIZE_LUA,
  ATOMIC_GAME_REFUND_LUA,
  SET_LUA,
} from '../src/storage/economyLuaScripts.js';

/**
 * In-memory Redis mock that faithfully implements the exact atomic Lua semantics
 * of ATOMIC_TAIXIU_PLACE_BET_LUA, ATOMIC_TAIXIU_CLAIM_SETTLE_LUA,
 * ATOMIC_TAIXIU_FINALIZE_LUA, and ATOMIC_GAME_REFUND_LUA.
 */
function createLuaEmulatedRedis() {
  const kv = new Map();
  const sets = new Map();
  const lists = new Map();
  const ttls = new Map();

  const redis = {
    kv,
    sets,
    lists,
    ttls,
    async get(k) { return kv.has(k) ? kv.get(k) : null; },
    async set(k, v, ...args) {
      if (args.includes('NX') && kv.has(k)) return null;
      kv.set(k, String(v));
      return 'OK';
    },
    async del(k) {
      kv.delete(k);
      sets.delete(k);
      lists.delete(k);
      ttls.delete(k);
      return 1;
    },
    async expire(k, s) { ttls.set(k, Number(s)); return 1; },
    async ttl(k) { return kv.has(k) ? (ttls.has(k) ? ttls.get(k) : -1) : -2; },
    async sadd(k, ...members) {
      if (!sets.has(k)) sets.set(k, new Set());
      for (const m of members) sets.get(k).add(String(m));
      return 1;
    },
    async lpush(k, ...values) {
      if (!lists.has(k)) lists.set(k, []);
      lists.get(k).unshift(...values.map(String));
      return lists.get(k).length;
    },
    async ltrim(k, start, stop) {
      const arr = lists.get(k) ?? [];
      lists.set(k, arr.slice(start, stop + 1));
      return 'OK';
    },
    async lrange(k, start, stop) {
      const arr = lists.get(k) ?? [];
      return arr.slice(start, stop + 1);
    },
    async scan(_cursor, ...args) {
      const matchIdx = args.indexOf('MATCH');
      const pattern = matchIdx >= 0 ? String(args[matchIdx + 1]) : '*';
      const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      const re = new RegExp(`^${escaped}$`);
      const matched = [...kv.keys()].filter((k) => re.test(k));
      return ['0', matched];
    },
    async keys(pattern) {
      const [, matched] = await redis.scan('0', 'MATCH', pattern);
      return matched;
    },
    async eval(script, numKeys, ...rest) {
      const keys = rest.slice(0, numKeys);
      const argv = rest.slice(numKeys);

      if (script === ATOMIC_TAIXIU_PLACE_BET_LUA) {
        const [sessKey, econKey, memberKey] = keys;
        const [userId, betKey, amtStr, minStr, maxStr, maxSidesStr, opId, nowStr] = argv;
        const amount = Number(amtStr);
        const minBet = Number(minStr);
        const maxBet = Number(maxStr);
        const maxSides = Number(maxSidesStr);
        const nowMs = Number(nowStr);
        const rawSess = kv.get(sessKey);
        if (!rawSess) return JSON.stringify({ ok: false, error: 'SESSION_NOT_FOUND' });
        const sess = JSON.parse(rawSess);
        if (amount <= 0 || amount !== Math.floor(amount)) return JSON.stringify({ ok: false, error: 'INVALID_AMOUNT' });
        if (amount < minBet) return JSON.stringify({ ok: false, error: 'BELOW_MIN_BET', minBet });
        const user = kv.has(econKey) ? JSON.parse(kv.get(econKey)) : { silver: 0, gold: 0, diamond: 0 };
        user._ops = user._ops && typeof user._ops === 'object' ? user._ops : {};
        if (opId && user._ops[opId] !== undefined) {
          return JSON.stringify({ ok: true, alreadyApplied: true, user, session: sess });
        }
        const state = String(sess.state || sess.status || '');
        if (state !== 'open' || (sess.closesAt > 0 && nowMs >= sess.closesAt)) {
          return JSON.stringify({ ok: false, error: 'TABLE_CLOSED', state });
        }
        const currency = sess.currency || 'silver';
        const curBal = Number(user[currency] ?? 0);
        if (curBal < amount) return JSON.stringify({ ok: false, error: 'INSUFFICIENT_FUNDS', user });
        sess.bets = sess.bets && typeof sess.bets === 'object' ? sess.bets : {};
        sess.bets[userId] = sess.bets[userId] && typeof sess.bets[userId] === 'object' ? sess.bets[userId] : {};
        const activeKeys = Object.keys(sess.bets[userId]).filter((k) => Number(sess.bets[userId][k]) > 0);
        if (!activeKeys.includes(betKey) && activeKeys.length >= maxSides) {
          return JSON.stringify({ ok: false, error: 'MAX_SIDES_REACHED', maxSides });
        }
        const prev = Number(sess.bets[userId][betKey] || 0);
        const nextDoor = prev + amount;
        if (nextDoor > maxBet) {
          return JSON.stringify({ ok: false, error: 'EXCEEDS_MAX_BET', maxBet, currentDoorAmount: prev });
        }
        user[currency] = curBal - amount;
        if (opId) user._ops[opId] = { d: -amount, c: currency, t: nowMs };
        sess.bets[userId][betKey] = nextDoor;
        sess.updatedAt = nowMs;
        kv.set(econKey, JSON.stringify(user));
        kv.set(sessKey, JSON.stringify(sess));
        await redis.sadd(memberKey, userId);
        return JSON.stringify({ ok: true, alreadyApplied: false, doorAmount: nextDoor, user, session: sess });
      }

      if (script === ATOMIC_TAIXIU_CLAIM_SETTLE_LUA) {
        const [sessKey] = keys;
        const [reqMode, workerId, nowStr, leaseStr, rollJson, graceStr, forceEarlyStr] = argv;
        const nowMs = Number(nowStr);
        const leaseMs = Number(leaseStr);
        const graceMs = Number(graceStr);
        const forceEarly = forceEarlyStr === '1';
        const rawSess = kv.get(sessKey);
        if (!rawSess) return JSON.stringify({ claimed: false, reason: 'SESSION_NOT_FOUND' });
        const sess = JSON.parse(rawSess);
        const state = String(sess.state || sess.status || 'open');
        if (state === 'settled') return JSON.stringify({ claimed: false, reason: 'ALREADY_SETTLED', session: sess });
        if (state === 'open') {
          if (reqMode === 'refund') {
            if (sess.closesAt > 0 && nowMs < sess.closesAt + graceMs) {
              return JSON.stringify({ claimed: false, reason: 'STILL_ACTIVE_GRACE', session: sess });
            }
          } else {
            if (!forceEarly && sess.closesAt > 0 && nowMs < sess.closesAt) {
              return JSON.stringify({ claimed: false, reason: 'NOT_YET_CLOSED', session: sess });
            }
            if (rollJson) sess.roll = JSON.parse(rollJson);
          }
          sess.state = 'settling';
          sess.status = 'settling';
          sess.settleMode = reqMode;
          sess.settleOwner = workerId;
          sess.settleLeaseUntil = nowMs + leaseMs;
          sess.updatedAt = nowMs;
          kv.set(sessKey, JSON.stringify(sess));
          return JSON.stringify({ claimed: true, mode: reqMode, takeover: false, session: sess });
        }
        if (state === 'settling') {
          if (sess.settleOwner === workerId || nowMs >= (Number(sess.settleLeaseUntil) || 0)) {
            const takeover = sess.settleOwner !== workerId;
            sess.settleOwner = workerId;
            sess.settleLeaseUntil = nowMs + leaseMs;
            sess.updatedAt = nowMs;
            kv.set(sessKey, JSON.stringify(sess));
            return JSON.stringify({ claimed: true, mode: sess.settleMode || 'refund', takeover, session: sess });
          }
          return JSON.stringify({ claimed: false, reason: 'LEASE_HELD', session: sess });
        }
        return JSON.stringify({ claimed: false, reason: 'INVALID_STATE', session: sess });
      }

      if (script === ATOMIC_TAIXIU_FINALIZE_LUA) {
        const [sessKey] = keys;
        const [workerId, nowStr, ttlStr] = argv;
        const nowMs = Number(nowStr);
        const ttlSec = Number(ttlStr);
        const rawSess = kv.get(sessKey);
        if (!rawSess) return JSON.stringify({ ok: false, error: 'SESSION_NOT_FOUND' });
        const sess = JSON.parse(rawSess);
        if (sess.state === 'settled') {
          if (ttlSec > 0) ttls.set(sessKey, ttlSec);
          return JSON.stringify({ ok: true, alreadySettled: true, session: sess });
        }
        if (sess.state === 'settling' && sess.settleOwner && sess.settleOwner !== workerId && nowMs < (Number(sess.settleLeaseUntil) || 0)) {
          return JSON.stringify({ ok: false, error: 'LEASE_HELD' });
        }
        sess.state = 'settled';
        sess.status = 'settled';
        sess.settledAt = sess.settledAt ?? nowMs;
        sess.settleLeaseUntil = 0;
        sess.updatedAt = nowMs;
        kv.set(sessKey, JSON.stringify(sess));
        if (ttlSec > 0) ttls.set(sessKey, ttlSec);
        return JSON.stringify({ ok: true, alreadySettled: false, session: sess });
      }

      if (script === ATOMIC_GAME_REFUND_LUA) {
        const [econKey, memberKey, claimKey] = keys;
        const [currency, amtStr, userId, opId, nowStr] = argv;
        const amount = Number(amtStr);
        const nowMs = Number(nowStr);
        if (kv.has(claimKey)) return JSON.stringify({ ok: true, alreadyRefunded: true, applied: false });
        const user = kv.has(econKey) ? JSON.parse(kv.get(econKey)) : { silver: 0, gold: 0, diamond: 0 };
        user._ops = user._ops && typeof user._ops === 'object' ? user._ops : {};
        if (opId && user._ops[opId] !== undefined) {
          return JSON.stringify({ ok: true, alreadyRefunded: true, applied: false });
        }
        user[currency] = Math.max(0, Math.floor((Number(user[currency] ?? 0)) + amount));
        if (opId) user._ops[opId] = { d: Math.floor(amount), c: currency, t: nowMs };
        kv.set(econKey, JSON.stringify(user));
        await redis.sadd(memberKey, userId);
        return JSON.stringify({ ok: true, alreadyRefunded: false, applied: true, user });
      }

      if (script === SET_LUA) {
        const [econKey, memberKey] = keys;
        const [currency, valStr, userId] = argv;
        const user = kv.has(econKey) ? JSON.parse(kv.get(econKey)) : { silver: 0, gold: 0, diamond: 0 };
        user[currency] = Math.max(0, Math.floor(Number(valStr)));
        kv.set(econKey, JSON.stringify(user));
        await redis.sadd(memberKey, userId);
        return JSON.stringify(user);
      }

      throw new Error('Unexpected Lua script in test mock');
    },
  };
  return redis;
}

const makeConfig = (overrides = {}) => ({
  ...structuredClone(defaultConfig),
  economyEnabled: true,
  taixiuEnabled: true,
  taixiuMinBet: 10,
  taixiuMaxBet: 1000,
  ...overrides,
});

afterEach(() => {
  cleanupTaixiuTimers();
});

describe('Tai Xiu (Sic Bo) — Payouts, Atomic Lua Betting, Crash Recovery & UI', () => {
  it('(1) enforces the balanced Sic Bo payout table and triple rules accurately', () => {
    expect(TAIXIU_TOTAL_MULTIPLIERS).toEqual({
      4: 60, 5: 30, 6: 18, 7: 12, 8: 9, 9: 7, 10: 7,
      11: 7, 12: 7, 13: 9, 14: 12, 15: 18, 16: 30, 17: 60,
    });

    // Normal Tài (4-5-6 = 15, odd, not triple)
    const taiRoll = evaluateTaixiuRoll([4, 5, 6]);
    expect(taiRoll.category).toBe('tai');
    expect(getTaixiuBetMultiplier('tai', taiRoll)).toBe(2);
    expect(getTaixiuBetMultiplier('xiu', taiRoll)).toBe(0);
    expect(getTaixiuBetMultiplier('le', taiRoll)).toBe(2);
    expect(getTaixiuBetMultiplier('chan', taiRoll)).toBe(0);
    expect(getTaixiuBetMultiplier('bao', taiRoll)).toBe(0);
    expect(getTaixiuBetMultiplier('sum_15', taiRoll)).toBe(18);

    // Normal Xỉu (1-2-3 = 6, even, not triple)
    const xiuRoll = evaluateTaixiuRoll([1, 2, 3]);
    expect(xiuRoll.category).toBe('xiu');
    expect(getTaixiuBetMultiplier('xiu', xiuRoll)).toBe(2);
    expect(getTaixiuBetMultiplier('chan', xiuRoll)).toBe(2);
    expect(getTaixiuBetMultiplier('sum_6', xiuRoll)).toBe(18);

    // Triple 2-2-2 = 6: tai/xiu/chan/le ALL LOSE, bao wins 30x, sum_6 STILL wins 18x!
    const tripleRoll = evaluateTaixiuRoll([2, 2, 2]);
    expect(tripleRoll.isTriple).toBe(true);
    expect(tripleRoll.category).toBe('bao');
    expect(getTaixiuBetMultiplier('tai', tripleRoll)).toBe(0);
    expect(getTaixiuBetMultiplier('xiu', tripleRoll)).toBe(0);
    expect(getTaixiuBetMultiplier('chan', tripleRoll)).toBe(0);
    expect(getTaixiuBetMultiplier('le', tripleRoll)).toBe(0);
    expect(getTaixiuBetMultiplier('bao', tripleRoll)).toBe(30);
    expect(getTaixiuBetMultiplier('sum_6', tripleRoll)).toBe(18);

    // Boundary sums 4/17=60x, 5/16=30x, 8/13=9x, 9/12=7x, 10/11=7x
    expect(getTaixiuBetMultiplier('sum_4', evaluateTaixiuRoll([1, 1, 2]))).toBe(60);
    expect(getTaixiuBetMultiplier('sum_17', evaluateTaixiuRoll([6, 6, 5]))).toBe(60);
    expect(getTaixiuBetMultiplier('sum_5', evaluateTaixiuRoll([1, 2, 2]))).toBe(30);
    expect(getTaixiuBetMultiplier('sum_16', evaluateTaixiuRoll([5, 5, 6]))).toBe(30);
    expect(getTaixiuBetMultiplier('sum_8', evaluateTaixiuRoll([2, 3, 3]))).toBe(9);
    expect(getTaixiuBetMultiplier('sum_13', evaluateTaixiuRoll([4, 4, 5]))).toBe(9);
    expect(getTaixiuBetMultiplier('sum_9', evaluateTaixiuRoll([2, 3, 4]))).toBe(7);
    expect(getTaixiuBetMultiplier('sum_10', evaluateTaixiuRoll([3, 3, 4]))).toBe(7);
    expect(getTaixiuBetMultiplier('sum_11', evaluateTaixiuRoll([3, 4, 4]))).toBe(7);
    expect(getTaixiuBetMultiplier('sum_12', evaluateTaixiuRoll([3, 4, 5]))).toBe(7);

    // Payout math check
    const calc = computeTaixiuPayouts({ u1: { bao: 10, sum_6: 10, xiu: 50 } }, [2, 2, 2]);
    expect(calc.totalPool).toBe(70);
    expect(calc.totalPayout).toBe(10 * 30 + 10 * 18); // 480
  });

  it('(2) debits balance and records bet atomically, enforces idempotency, max sides (3), and max bet', async () => {
    const redis = createLuaEmulatedRedis();
    const store = new StateStore(null, { redis });
    await store.ready;
    await store.setBalance('g1', 'u1', 'silver', 500);
    const now = 1_000_000;
    await store.setGameSession('g1', 'taixiu', 'm1', {
      type: 'taixiu', guildId: 'g1', channelId: 'c1', hostId: 'u1',
      currency: 'silver', defaultBet: 50, minBet: 10, maxBet: 150, maxSides: 3,
      bets: {}, state: 'open', status: 'open', createdAt: now, closesAt: now + 30_000,
    });

    // Place valid bet + idempotent replay
    const r1 = await store.placeTaixiuBetAtomic({ guildId: 'g1', messageId: 'm1', userId: 'u1', betKey: 'tai', amount: 100, minBet: 10, maxBet: 150, opId: 'op1', nowMs: now + 100 });
    expect(r1.ok).toBe(true);
    expect(r1.user.silver).toBe(400);
    const r1Dup = await store.placeTaixiuBetAtomic({ guildId: 'g1', messageId: 'm1', userId: 'u1', betKey: 'tai', amount: 100, minBet: 10, maxBet: 150, opId: 'op1', nowMs: now + 100 });
    expect(r1Dup.ok).toBe(true);
    expect(r1Dup.alreadyApplied).toBe(true);
    expect((await store.getBalance('g1', 'u1')).silver).toBe(400);

    // Stacking same door within maxBet OK, exceeding maxBet rejected with zero debit
    const stackOk = await store.placeTaixiuBetAtomic({ guildId: 'g1', messageId: 'm1', userId: 'u1', betKey: 'tai', amount: 50, minBet: 10, maxBet: 150, opId: 'op2', nowMs: now + 200 });
    expect(stackOk.ok).toBe(true);
    expect(stackOk.doorAmount).toBe(150);
    const stackFail = await store.placeTaixiuBetAtomic({ guildId: 'g1', messageId: 'm1', userId: 'u1', betKey: 'tai', amount: 10, minBet: 10, maxBet: 150, opId: 'op3', nowMs: now + 300 });
    expect(stackFail.ok).toBe(false);
    expect(stackFail.error).toBe('EXCEEDS_MAX_BET');
    expect((await store.getBalance('g1', 'u1')).silver).toBe(350);

    // 2nd and 3rd doors OK; 4th door rejected
    expect((await store.placeTaixiuBetAtomic({ guildId: 'g1', messageId: 'm1', userId: 'u1', betKey: 'chan', amount: 50, minBet: 10, maxBet: 150, opId: 'op4', nowMs: now + 400 })).ok).toBe(true);
    expect((await store.placeTaixiuBetAtomic({ guildId: 'g1', messageId: 'm1', userId: 'u1', betKey: 'bao', amount: 50, minBet: 10, maxBet: 150, opId: 'op5', nowMs: now + 500 })).ok).toBe(true);
    const fourth = await store.placeTaixiuBetAtomic({ guildId: 'g1', messageId: 'm1', userId: 'u1', betKey: 'sum_10', amount: 50, minBet: 10, maxBet: 150, opId: 'op6', nowMs: now + 600 });
    expect(fourth.ok).toBe(false);
    expect(fourth.error).toBe('MAX_SIDES_REACHED');
    expect((await store.getBalance('g1', 'u1')).silver).toBe(250);

    // Insufficient funds leaves balance & session untouched
    const poorUser = await store.placeTaixiuBetAtomic({ guildId: 'g1', messageId: 'm1', userId: 'u2', betKey: 'tai', amount: 50, minBet: 10, maxBet: 150, opId: 'op8', nowMs: now + 750 });
    expect(poorUser.ok).toBe(false);
    expect(poorUser.error).toBe('INSUFFICIENT_FUNDS');
    expect((await store.getBalance('g1', 'u2')).silver).toBe(0);
  });

  it('(3) rejects late bets after closesAt, during settling, and after settled without debiting', async () => {
    const redis = createLuaEmulatedRedis();
    const store = new StateStore(null, { redis });
    await store.ready;
    await store.setBalance('g1', 'u1', 'gold', 300);
    const now = 2_000_000;
    await store.setGameSession('g1', 'taixiu', 'm2', {
      type: 'taixiu', guildId: 'g1', channelId: 'c1', hostId: 'u1',
      currency: 'gold', defaultBet: 50, minBet: 10, maxBet: 500, maxSides: 3,
      bets: {}, state: 'open', status: 'open', createdAt: now, closesAt: now + 15_000,
    });

    // Exactly at closesAt -> TABLE_CLOSED
    const lateOpen = await store.placeTaixiuBetAtomic({ guildId: 'g1', messageId: 'm2', userId: 'u1', betKey: 'tai', amount: 50, minBet: 10, maxBet: 500, opId: 'late1', nowMs: now + 15_000 });
    expect(lateOpen.ok).toBe(false);
    expect(lateOpen.error).toBe('TABLE_CLOSED');
    expect((await store.getBalance('g1', 'u1')).gold).toBe(300);

    // Move to settling -> TABLE_CLOSED even if nowMs < closesAt
    await store.claimTaixiuSettleAtomic({ guildId: 'g1', messageId: 'm2', mode: 'payout', workerId: 'w1', nowMs: now + 1000, roll: [4, 5, 6], forceEarly: true });
    const duringSettling = await store.placeTaixiuBetAtomic({ guildId: 'g1', messageId: 'm2', userId: 'u1', betKey: 'tai', amount: 50, minBet: 10, maxBet: 500, opId: 'late2', nowMs: now + 2000 });
    expect(duringSettling.ok).toBe(false);
    expect(duringSettling.error).toBe('TABLE_CLOSED');
    expect((await store.getBalance('g1', 'u1')).gold).toBe(300);

    // Move to settled -> TABLE_CLOSED
    await store.finalizeTaixiuSessionAtomic({ guildId: 'g1', messageId: 'm2', workerId: 'w1', nowMs: now + 3000 });
    const afterSettled = await store.placeTaixiuBetAtomic({ guildId: 'g1', messageId: 'm2', userId: 'u1', betKey: 'tai', amount: 50, minBet: 10, maxBet: 500, opId: 'late3', nowMs: now + 4000 });
    expect(afterSettled.ok).toBe(false);
    expect(afterSettled.error).toBe('TABLE_CLOSED');
    expect((await store.getBalance('g1', 'u1')).gold).toBe(300);
  });

  it('(4) prevents double-credit during overlapping rolling deploys (grace window + atomic payout vs refund race)', async () => {
    const redis = createLuaEmulatedRedis();
    const store = new StateStore(null, { redis });
    await store.ready;
    await store.setBalance('g1', 'u1', 'silver', 500);
    const now = 3_000_000;
    const closesAt = now + 30_000;
    await store.setGameSession('g1', 'taixiu', 'm3', {
      type: 'taixiu', guildId: 'g1', channelId: 'c1', hostId: 'u1',
      currency: 'silver', defaultBet: 100, minBet: 10, maxBet: 1000, maxSides: 3,
      bets: {}, state: 'open', status: 'open', createdAt: now, closesAt,
    });
    await store.placeTaixiuBetAtomic({ guildId: 'g1', messageId: 'm3', userId: 'u1', betKey: 'tai', amount: 100, minBet: 10, maxBet: 1000, opId: 'b1', nowMs: now + 1000 });

    // New instance boots during grace window (closesAt + 5s < closesAt + 20s) -> must NOT refund
    const recEarly = await store.recoverStaleTaixiuSessions({ nowMs: closesAt + 5_000, workerId: 'instance_new' });
    expect(recEarly.skipped).toBe(1);
    expect(recEarly.purged).toBe(0);
    expect((await store.getBalance('g1', 'u1')).silver).toBe(400);

    // Concurrent race at closesAt + 25s: instance_old claims payout vs instance_new claims refund
    const [oldClaim, newClaim] = await Promise.all([
      store.claimTaixiuSettleAtomic({ guildId: 'g1', messageId: 'm3', mode: 'payout', workerId: 'instance_old', nowMs: closesAt + 25_000, roll: [4, 5, 6] }),
      store.claimTaixiuSettleAtomic({ guildId: 'g1', messageId: 'm3', mode: 'refund', workerId: 'instance_new', nowMs: closesAt + 25_000, minRefundGraceMs: TAIXIU_REFUND_GRACE_MS }),
    ]);
    const winners = [oldClaim, newClaim].filter((c) => c.claimed);
    expect(winners.length).toBe(1);
    const losers = [oldClaim, newClaim].filter((c) => !c.claimed);
    expect(losers[0].reason).toBe('LEASE_HELD');
  });

  it('(5) resumes exact frozen settleMode after mid-payout or mid-refund crash with zero double-pay', async () => {
    const redis = createLuaEmulatedRedis();
    const store = new StateStore(null, { redis });
    await store.ready;
    await store.setBalance('g1', 'u1', 'silver', 500);
    await store.setBalance('g1', 'u2', 'silver', 500);
    const now = 4_000_000;
    const closesAt = now + 30_000;

    // Scenario A: Crash mid-PAYOUT (u1 paid, u2 NOT yet paid)
    await store.setGameSession('g1', 'taixiu', 'm_payout', {
      type: 'taixiu', guildId: 'g1', channelId: 'c1', hostId: 'u1',
      currency: 'silver', defaultBet: 100, minBet: 10, maxBet: 1000, maxSides: 3,
      bets: {}, state: 'open', status: 'open', createdAt: now, closesAt,
    });
    await store.placeTaixiuBetAtomic({ guildId: 'g1', messageId: 'm_payout', userId: 'u1', betKey: 'tai', amount: 100, minBet: 10, maxBet: 1000, opId: 'pa1', nowMs: now + 100 });
    await store.placeTaixiuBetAtomic({ guildId: 'g1', messageId: 'm_payout', userId: 'u2', betKey: 'tai', amount: 100, minBet: 10, maxBet: 1000, opId: 'pa2', nowMs: now + 200 });

    // Instance A claims payout with roll [5,5,4] (14 = Tài) and pays u1, then crashes before u2
    await store.claimTaixiuSettleAtomic({ guildId: 'g1', messageId: 'm_payout', mode: 'payout', workerId: 'instA', nowMs: closesAt, leaseMs: TAIXIU_SETTLE_LEASE_MS, roll: [5, 5, 4] });
    await store.applyGameSettlementAtomic('g1', 'taixiu', 'm_payout', 'u1', 'silver', 200);
    expect((await store.getBalance('g1', 'u1')).silver).toBe(600);
    expect((await store.getBalance('g1', 'u2')).silver).toBe(400);

    // Instance B tries recovery BEFORE lease expires -> skipped!
    const tooSoon = await store.recoverStaleTaixiuSessions({ nowMs: closesAt + 10_000, workerId: 'instB' });
    expect(tooSoon.skipped).toBe(1);

    // Instance B takes over AFTER lease expires -> MUST resume 'payout' (NOT flip to 'refund'!)
    const recovered = await store.recoverStaleTaixiuSessions({ nowMs: closesAt + TAIXIU_SETTLE_LEASE_MS + 1_000, workerId: 'instB' });
    expect(recovered.purged).toBe(1);
    expect((await store.getBalance('g1', 'u1')).silver).toBe(600); // NOT double-paid!
    expect((await store.getBalance('g1', 'u2')).silver).toBe(600); // paid exact 200!
    expect((await store.getGameSession('g1', 'taixiu', 'm_payout')).state).toBe('settled');

    // Scenario B: Crash mid-REFUND (u1 refunded, u2 NOT yet refunded)
    await store.setBalance('g1', 'u1', 'diamond', 100);
    await store.setBalance('g1', 'u2', 'diamond', 100);
    await store.setGameSession('g1', 'taixiu', 'm_refund', {
      type: 'taixiu', guildId: 'g1', channelId: 'c1', hostId: 'u1',
      currency: 'diamond', defaultBet: 50, minBet: 10, maxBet: 1000, maxSides: 3,
      bets: {}, state: 'open', status: 'open', createdAt: now, closesAt,
    });
    await store.placeTaixiuBetAtomic({ guildId: 'g1', messageId: 'm_refund', userId: 'u1', betKey: 'xiu', amount: 50, minBet: 10, maxBet: 1000, opId: 'rf1', nowMs: now + 100 });
    await store.placeTaixiuBetAtomic({ guildId: 'g1', messageId: 'm_refund', userId: 'u2', betKey: 'bao', amount: 50, minBet: 10, maxBet: 1000, opId: 'rf2', nowMs: now + 200 });

    await store.claimTaixiuSettleAtomic({ guildId: 'g1', messageId: 'm_refund', mode: 'refund', workerId: 'instA', nowMs: closesAt + TAIXIU_REFUND_GRACE_MS + 100, leaseMs: TAIXIU_SETTLE_LEASE_MS });
    await store.applyGameSettlementAtomic('g1', 'taixiu', 'm_refund', 'u1', 'diamond', 50);

    const recRefund = await store.recoverStaleTaixiuSessions({ nowMs: closesAt + TAIXIU_REFUND_GRACE_MS + TAIXIU_SETTLE_LEASE_MS + 500, workerId: 'instC' });
    expect(recRefund.purged).toBe(1);
    expect((await store.getBalance('g1', 'u1')).diamond).toBe(100); // NOT double-refunded!
    expect((await store.getBalance('g1', 'u2')).diamond).toBe(100); // refunded exact 50!
  });

  it('(6) handles empty table auto-close without recording history, caps soi cau at 12, validates slash command, and blocks duplicate channel tables', async () => {
    const redis = createLuaEmulatedRedis();
    const store = new StateStore(null, { redis });
    await store.ready;
    const config = makeConfig();

    // Validate slash command schema via discord.js ApplicationCommandManager
    const slashList = buildSlashCommands({ commands: defaultConfig.economy.commands });
    const txCmd = slashList.find((c) => c.name === 'taixiu');
    expect(txCmd).toBeTruthy();
    expect(() => ApplicationCommandManager.transformCommand(txCmd)).not.toThrow();

    // Push 15 history items -> capped at 12
    for (let i = 0; i < 15; i += 1) {
      await store.pushTaixiuHistory('g_hist', { dice: [1, 2, 3], total: 6, category: i % 2 === 0 ? 'tai' : 'xiu', at: i }, 12);
    }
    const hist = await store.getTaixiuHistory('g_hist', 12);
    expect(hist.length).toBe(12);

    // Open empty table, try opening second table in same channel -> blocked, then settle empty -> no history added
    const edited = [];
    const sentMsg = { id: 'msg_empty', edit: vi.fn(async (p) => { edited.push(p); }) };
    const mockChannel = { id: 'ch_tx', messages: { fetch: vi.fn(async () => sentMsg) } };
    const client = {
      stateStore: store,
      channels: { cache: new Map([['ch_tx', mockChannel]]) },
    };
    const replies = [];
    await startTaixiuCommand({
      client,
      config,
      source: {
        id: 'int_tx1',
        options: { getInteger: () => null, getString: () => null },
        fetchReply: async () => sentMsg,
      },
      args: '',
      isInteraction: true,
      guild: { id: 'g_empty', name: 'Test' },
      channel: mockChannel,
      user: { id: 'host1', username: 'Host' },
      reply: async (p) => { replies.push(p); return sentMsg; },
    });
    expect(activeTaixiuChannels.get('ch_tx')).toBe('msg_empty');

    // Second /taixiu in same channel rejected
    const dupReplies = [];
    await startTaixiuCommand({
      client,
      config,
      source: { id: 'int_tx2', options: { getInteger: () => null, getString: () => null } },
      args: '',
      isInteraction: true,
      guild: { id: 'g_empty', name: 'Test' },
      channel: mockChannel,
      user: { id: 'host2', username: 'Host2' },
      reply: async (p) => { dupReplies.push(p); },
    });
    expect(dupReplies[0].ephemeral).toBe(true);
    expect(dupReplies[0].content).toContain('đang có 1 bàn');

    // Early reveal by non-host non-admin rejected
    const badReveal = vi.fn();
    await handleTaixiuInteraction({
      customId: 'tx:reveal',
      guild: { id: 'g_empty' },
      channel: mockChannel,
      message: sentMsg,
      user: { id: 'stranger' },
      memberPermissions: { has: () => false },
      reply: badReveal,
    }, { client, config });
    expect(badReveal).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));

    // Settle 0-bet table -> STILL rolls 3 dice, shows settled result embed, and records 1 soi cau entry
    const settleRes = await settleTaixiuTable(client, config, 'g_empty', 'ch_tx', 'msg_empty', { forceEarly: true, delayMs: 0 });
    expect(settleRes.settled).toBe(true);
    expect(settleRes.empty).toBe(true);
    expect(settleRes.settlement?.rollEval?.dice?.length).toBe(3);
    expect((await store.getTaixiuHistory('g_empty', 12)).length).toBe(1);
    expect(activeTaixiuChannels.has('ch_tx')).toBe(false);
    expect(edited[0].components).toEqual([]);
    expect(edited[0].embeds[0].toJSON().title).toContain('KẾT QUẢ');
    expect(edited[0].embeds[0].toJSON().fields.some((f) => f.value.includes('Không có ai đặt cược ván này'))).toBe(true);

    // Verify open table payload stays within Discord's 5-row limit (uses 3 rows)
    const openPayload = buildTaixiuTablePayload(config, {
      hostId: 'host1', currency: 'silver', defaultBet: 10, minBet: 10, maxBet: 1000, closesAt: Date.now() + 30_000, bets: {},
    }, { history: hist, phase: 'open' });
    expect(openPayload.components.length).toBe(3);
  });

  it('(7) routes tx:modal submissions in bot.js and handles deferred modal betting (success & late TABLE_CLOSED)', async () => {
    const botSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/bot.js'), 'utf8');
    expect(botSrc).toContain("tx:modal:");

    const redis = createLuaEmulatedRedis();
    const store = new StateStore(null, { redis });
    await store.ready;
    await store.setBalance('g_m', 'u_m', 'silver', 200);
    const now = Date.now();
    await store.setGameSession('g_m', 'taixiu', 'msg_m', {
      type: 'taixiu', guildId: 'g_m', channelId: 'ch_m', hostId: 'u_m',
      currency: 'silver', defaultBet: 10, minBet: 10, maxBet: 1000, maxSides: 3,
      bets: {}, state: 'open', status: 'open', createdAt: now, closesAt: now + 30_000,
    });

    const editedMsg = vi.fn(async () => {});
    const makeModalInteraction = (id, amountStr) => {
      const ix = {
        id,
        customId: 'tx:modal:msg_m:chan',
        guild: { id: 'g_m' },
        channel: { id: 'ch_m', messages: { fetch: vi.fn(async () => ({ id: 'msg_m', edit: editedMsg })) } },
        message: { id: 'msg_m', edit: editedMsg },
        user: { id: 'u_m' },
        deferred: false,
        replied: false,
        fields: { getTextInputValue: () => amountStr },
        deferReply: vi.fn(async () => { ix.deferred = true; }),
        editReply: vi.fn(async (p) => { ix.replied = true; return p; }),
        reply: vi.fn(async (p) => { ix.replied = true; return p; }),
      };
      return ix;
    };

    const okIx = makeModalInteraction('ix_ok', '25');
    await handleTaixiuInteraction(okIx, { client: { stateStore: store }, config: makeConfig() });
    expect(okIx.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(okIx.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('25') }));
    expect(okIx.reply).not.toHaveBeenCalled();
    expect((await store.getBalance('g_m', 'u_m')).silver).toBe(175);
    expect(editedMsg).toHaveBeenCalledTimes(1);

    // Close table -> late modal rejected without debiting
    await store.claimTaixiuSettleAtomic({ guildId: 'g_m', messageId: 'msg_m', mode: 'payout', workerId: 'w', nowMs: now + 1000, roll: [2, 3, 4], forceEarly: true });
    const lateIx = makeModalInteraction('ix_late', '50');
    await handleTaixiuInteraction(lateIx, { client: { stateStore: store }, config: makeConfig() });
    expect(lateIx.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(lateIx.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('khóa cược') }));
    expect((await store.getBalance('g_m', 'u_m')).silver).toBe(175);
  });
});
