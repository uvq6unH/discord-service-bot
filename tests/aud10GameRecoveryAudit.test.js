import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { StateStore } from '../src/stateStore.js';
import { defaultConfig } from '../src/configDefaults.js';
import { blackjackSessions, handleBlackjackButton } from '../src/bot/games.js';

/**
 * Simulates an atomic Redis + Lua server in memory.
 * Supports EVAL of StateStore.ATOMIC_GAME_REFUND_LUA, ADJUST_LUA, DEBIT_LUA, CAD_LUA
 * as single-threaded atomic server operations, with hooks to inject client timeouts
 * AFTER server execution or crashes AFTER specific Redis commands.
 */
function createLuaMockRedis({
  onSet,
  afterLuaEval,
  failKeysOnce = false,
  failEvalOnKey = null
} = {}) {
  const store = new Map();
  const sets = new Map();
  const expirations = new Map();
  let keysShouldFail = failKeysOnce;

  const redis = {
    store,
    sets,
    expirations,
    get: vi.fn(async (k) => store.get(k) ?? null),
    set: vi.fn(async (k, v, ...args) => {
      if (args.includes('NX') && store.has(k)) return null;
      const val = typeof v === 'string' ? v : JSON.stringify(v);
      store.set(k, val);
      const exIdx = args.indexOf('EX');
      if (exIdx !== -1 && args[exIdx + 1] !== undefined) {
        expirations.set(k, Number(args[exIdx + 1]));
      } else {
        expirations.delete(k);
      }
      if (onSet) await onSet(k, val, args);
      return 'OK';
    }),
    del: vi.fn(async (k) => {
      expirations.delete(k);
      return store.delete(k) ? 1 : 0;
    }),
    expire: vi.fn(async (k, sec) => {
      if (!store.has(k)) return 0;
      expirations.set(k, Number(sec));
      return 1;
    }),
    sadd: vi.fn(async (k, ...members) => {
      if (!sets.has(k)) sets.set(k, new Set());
      for (const m of members) sets.get(k).add(String(m));
      return members.length;
    }),
    keys: vi.fn(async (pattern) => {
      if (keysShouldFail) {
        keysShouldFail = false;
        throw new Error('ECONNREFUSED: Redis temporarily unavailable');
      }
      const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
      return [...store.keys()].filter((k) => re.test(k));
    }),
    pipeline: vi.fn(async (cmds) => {
      const results = [];
      for (const cmd of cmds) {
        const op = String(cmd[0]).toUpperCase();
        if (op === 'SET') {
          store.set(cmd[1], typeof cmd[2] === 'string' ? cmd[2] : JSON.stringify(cmd[2]));
          results.push('OK');
        } else if (op === 'SADD') {
          if (!sets.has(cmd[1])) sets.set(cmd[1], new Set());
          sets.get(cmd[1]).add(String(cmd[2]));
          results.push(1);
        }
      }
      return results;
    }),
    eval: vi.fn(async (script, numKeys, ...keysAndArgs) => {
      const keys = keysAndArgs.slice(0, numKeys);
      const argv = keysAndArgs.slice(numKeys);

      if (failEvalOnKey && failEvalOnKey(keys, argv)) {
        throw new Error('ECONNRESET: Redis node unreachable');
      }

      // CAD_LUA / lock release
      if (typeof script === 'string' && script.includes('return redis.call("del"')) {
        if (store.get(keys[0]) === argv[0]) {
          store.delete(keys[0]);
          return 1;
        }
        return 0;
      }

      // ATOMIC_GAME_REFUND_LUA (single-write aggregate econKey._ops + non-fatal SADD)
      if (typeof script === 'string' && script.includes('alreadyRefunded')) {
        const [econKey, memberIndexKey, claimKey] = keys;
        const [currency, amountStr, userId, operationId, nowStr] = argv;

        if (store.has(claimKey)) {
          const out = JSON.stringify({ ok: true, alreadyRefunded: true, applied: false });
          if (afterLuaEval) await afterLuaEval({ kind: 'ATOMIC_GAME_REFUND', keys, argv, out });
          return out;
        }

        const amount = Number(amountStr);
        if (!Number.isInteger(amount) || amount <= 0) {
          return JSON.stringify({ ok: false, error: 'INVALID_AMOUNT' });
        }

        const raw = store.get(econKey);
        let user = { silver: 0, gold: 0, diamond: 0 };
        if (raw) {
          user = JSON.parse(raw);
        }
        const ops = (user._ops && typeof user._ops === 'object') ? user._ops : {};
        if (operationId && ops[operationId]) {
          const out = JSON.stringify({ ok: true, alreadyRefunded: true, applied: false });
          if (afterLuaEval) await afterLuaEval({ kind: 'ATOMIC_GAME_REFUND', keys, argv, out });
          return out;
        }
        user[currency] = Math.max(0, Math.floor((user[currency] ?? 0) + amount));
        user._ops = { ...ops, ...(operationId ? { [operationId]: { d: amount, c: currency, t: Number(nowStr || Date.now()) } } : {}) };
        store.set(econKey, JSON.stringify(user));
        if (onSet) await onSet(econKey, JSON.stringify(user), []);
        if (!sets.has(memberIndexKey)) sets.set(memberIndexKey, new Set());
        sets.get(memberIndexKey).add(String(userId));

        const out = JSON.stringify({ ok: true, alreadyRefunded: false, applied: true, user });
        if (afterLuaEval) await afterLuaEval({ kind: 'ATOMIC_GAME_REFUND', keys, argv, out });
        return out;
      }

      // ADJUST_LUA fallback for non-game calls
      if (typeof script === 'string' && script.includes('math.floor(current + amount)')) {
        const [econKey, memberIndexKey] = keys;
        const [currency, deltaStr, userId] = argv;
        const raw = store.get(econKey);
        const user = raw ? JSON.parse(raw) : { silver: 0, gold: 0, diamond: 0 };
        user[currency] = Math.max(0, Math.floor((user[currency] ?? 0) + Number(deltaStr)));
        store.set(econKey, JSON.stringify(user));
        if (!sets.has(memberIndexKey)) sets.set(memberIndexKey, new Set());
        sets.get(memberIndexKey).add(String(userId));
        const out = JSON.stringify(user);
        if (afterLuaEval) await afterLuaEval({ kind: 'ADJUST_LUA', keys, argv, out });
        return out;
      }

      throw new Error('NOSCRIPT');
    })
  };

  return redis;
}

class SimulatedProcessCrash extends Error {
  constructor(msg = 'Simulated SIGKILL crash') {
    super(msg);
    this.name = 'SimulatedProcessCrash';
  }
}

describe('AUD-10 Post-Implementation Audit — 8 Mandatory Failure Scenarios', () => {
  afterEach(() => {
    blackjackSessions.clear();
    vi.restoreAllMocks();
  });

  it('Scenario 1: Crash immediately after claim creation (if separate) must NEVER suppress refund on restart', async () => {
    let crashAfterClaim = true;
    const mockRedis = createLuaMockRedis({
      onSet: async (k) => {
        if (crashAfterClaim && k.includes('game_refund')) {
          crashAfterClaim = false;
          throw new SimulatedProcessCrash('Crashed right after setting claim key before adjusting balance');
        }
      }
    });

    const storeBeforeCrash = new StateStore(null, { redis: mockRedis });
    await storeBeforeCrash.ready;
    mockRedis.store.set('{guild:g_s1}:economy:u_s1', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
    await storeBeforeCrash.setGameSession('g_s1', 'poker', 'msg_s1', {
      guildId: 'g_s1',
      userId: 'u_s1',
      currency: 'silver',
      bet: 100,
      status: 'active',
      createdAt: Date.now() - 3 * 60 * 60 * 1000
    });

    await storeBeforeCrash.refundAndDeleteGameSession('g_s1', 'poker', 'msg_s1').catch((err) => {
      if (!(err instanceof SimulatedProcessCrash)) throw err;
    });

    // Bot restarts cleanly after crash and runs recovery
    const storeAfterRestart = new StateStore(null, { redis: mockRedis });
    await storeAfterRestart.ready;
    await storeAfterRestart.purgeStaleGameSessions();

    expect((await storeAfterRestart.getBalance('g_s1', 'u_s1')).silver).toBe(1000);
    expect(mockRedis.store.has('{guild:g_s1}:game:poker:msg_s1')).toBe(false);
  });

  it('Scenario 2: Ambiguous client timeout AFTER Redis commits balance must NOT cause double refund on retry', async () => {
    let timedOutOnce = false;
    const mockRedis = createLuaMockRedis({
      afterLuaEval: async ({ kind }) => {
        if (!timedOutOnce && (kind === 'ATOMIC_GAME_REFUND' || kind === 'ADJUST_LUA')) {
          timedOutOnce = true;
          throw new Error('AbortError: The operation was aborted due to timeout');
        }
      }
    });

    const store = new StateStore(null, { redis: mockRedis });
    await store.ready;
    mockRedis.store.set('{guild:g_s2}:economy:u_s2', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
    await store.setGameSession('g_s2', 'poker', 'msg_s2', {
      guildId: 'g_s2',
      userId: 'u_s2',
      currency: 'silver',
      bet: 100,
      status: 'active',
      createdAt: Date.now() - 3 * 60 * 60 * 1000
    });

    // First attempt times out AFTER server committed balance!
    await store.purgeStaleGameSessions();
    // Retry recovery must detect already-completed refund atomically in Redis and NOT add another 100
    await store.purgeStaleGameSessions();

    expect((await store.getBalance('g_s2', 'u_s2')).silver).toBe(1000);
    expect(mockRedis.store.has('{guild:g_s2}:game:poker:msg_s2')).toBe(false);
  });

  it('Scenario 3: Crash after balance adjustment but before game session deletion preserves idempotency and completes cleanup on restart', async () => {
    let crashBeforeDelete = true;
    const mockRedis = createLuaMockRedis();
    const origDel = mockRedis.del;
    mockRedis.del = vi.fn(async (k) => {
      if (crashBeforeDelete && k === '{guild:g_s3}:game:poker:msg_s3') {
        crashBeforeDelete = false;
        throw new SimulatedProcessCrash('Crashed right before deleting session');
      }
      return origDel(k);
    });

    const store1 = new StateStore(null, { redis: mockRedis });
    await store1.ready;
    mockRedis.store.set('{guild:g_s3}:economy:u_s3', JSON.stringify({ silver: 850, gold: 0, diamond: 0 }));
    await store1.setGameSession('g_s3', 'poker', 'msg_s3', {
      guildId: 'g_s3',
      userId: 'u_s3',
      currency: 'silver',
      bet: 150,
      status: 'active',
      createdAt: Date.now() - 4 * 60 * 60 * 1000
    });

    await store1.refundAndDeleteGameSession('g_s3', 'poker', 'msg_s3').catch(() => null);
    expect((await store1.getBalance('g_s3', 'u_s3')).silver).toBe(1000);
    expect(mockRedis.store.has('{guild:g_s3}:game:poker:msg_s3')).toBe(true);

    // Restart and re-run recovery
    const store2 = new StateStore(null, { redis: mockRedis });
    await store2.ready;
    await store2.purgeStaleGameSessions();

    expect((await store2.getBalance('g_s3', 'u_s3')).silver).toBe(1000);
    expect(mockRedis.store.has('{guild:g_s3}:game:poker:msg_s3')).toBe(false);
    // Single-write idempotency op persists cleanly inside econKey._ops
    const rawEcon = JSON.parse(mockRedis.store.get('{guild:g_s3}:economy:u_s3'));
    expect(rawEcon._ops['settle:poker:msg_s3:u_s3']).toBeTruthy();
  });

  it('Scenario 4: Two concurrent workers refunding same session without lock contention still refund exactly once', async () => {
    const mockRedis = createLuaMockRedis();
    const workerA = new StateStore(null, { redis: mockRedis });
    const workerB = new StateStore(null, { redis: mockRedis });
    await Promise.all([workerA.ready, workerB.ready]);

    mockRedis.store.set('{guild:g_s4}:economy:u_s4', JSON.stringify({ silver: 750, gold: 0, diamond: 0 }));
    await workerA.setGameSession('g_s4', 'poker', 'msg_s4', {
      guildId: 'g_s4',
      userId: 'u_s4',
      currency: 'silver',
      bet: 250,
      status: 'active',
      createdAt: Date.now() - 3 * 60 * 60 * 1000
    });

    // Simulate even bypassing lock (e.g., lockHeld: true as worst-case lock expiry race)
    const [resA, resB] = await Promise.all([
      workerA.refundAndDeleteGameSession('g_s4', 'poker', 'msg_s4', { lockHeld: true }),
      workerB.refundAndDeleteGameSession('g_s4', 'poker', 'msg_s4', { lockHeld: true })
    ]);

    expect((await workerA.getBalance('g_s4', 'u_s4')).silver).toBe(1000);
    expect(resA.refunded || resB.refunded).toBe(true);
    expect(mockRedis.store.has('{guild:g_s4}:game:poker:msg_s4')).toBe(false);
  });

  it('Scenario 5: Partial multi-player failure settles p1 atomically, keeps session intact when p2 fails, and completes p2 on retry', async () => {
    let failP2 = true;
    const mockRedis = createLuaMockRedis({
      failEvalOnKey: (keys, argv) => failP2 && argv[2] === 'p2'
    });

    const store = new StateStore(null, { redis: mockRedis });
    await store.ready;
    mockRedis.store.set('{guild:g_s5}:economy:p1', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
    mockRedis.store.set('{guild:g_s5}:economy:p2', JSON.stringify({ silver: 800, gold: 0, diamond: 0 }));
    await store.setGameSession('g_s5', 'blackjack', 'msg_s5', {
      guildId: 'g_s5',
      currency: 'silver',
      bet: 100,
      status: 'active',
      createdAt: Date.now() - 3 * 60 * 60 * 1000,
      players: [
        { userId: 'p1', hands: [{ bet: 100 }] },
        { userId: 'p2', hands: [{ bet: 200 }] }
      ]
    });

    const first = await store.refundAndDeleteGameSession('g_s5', 'blackjack', 'msg_s5');
    expect(first.deleted).toBe(false);
    expect((await store.getBalance('g_s5', 'p1')).silver).toBe(1000);
    expect((await store.getBalance('g_s5', 'p2')).silver).toBe(800);
    expect(mockRedis.store.has('{guild:g_s5}:game:blackjack:msg_s5')).toBe(true);

    // Recover after p2 transient outage ends
    failP2 = false;
    const second = await store.refundAndDeleteGameSession('g_s5', 'blackjack', 'msg_s5');
    expect(second.deleted).toBe(true);
    expect((await store.getBalance('g_s5', 'p1')).silver).toBe(1000);
    expect((await store.getBalance('g_s5', 'p2')).silver).toBe(1000);
    expect(mockRedis.store.has('{guild:g_s5}:game:blackjack:msg_s5')).toBe(false);
  });

  it('Scenario 6 & 7: Multiple bot restarts during temporary Redis outage never lose session or duplicate refunds', async () => {
    let failP2 = true;
    const mockRedis = createLuaMockRedis({
      failKeysOnce: true,
      failEvalOnKey: (_keys, argv) => failP2 && argv[2] === 'p2'
    });

    // Seed pre-crash active session directly
    mockRedis.store.set('{guild:g_s6}:economy:p1', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
    mockRedis.store.set('{guild:g_s6}:economy:p2', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
    mockRedis.store.set('{guild:g_s6}:game:blackjack:msg_s6', JSON.stringify({
      guildId: 'g_s6',
      currency: 'silver',
      bet: 100,
      status: 'active',
      createdAt: Date.now() - 5 * 60 * 60 * 1000,
      players: [
        { userId: 'p1', hands: [{ bet: 100 }] },
        { userId: 'p2', hands: [{ bet: 100 }] }
      ]
    }));

    // Restart #1: Redis KEYS temporarily unavailable
    const boot1 = new StateStore(null, { redis: mockRedis });
    await boot1.ready;
    const res1 = await boot1.purgeStaleGameSessions();
    expect(res1?.failed).toBeGreaterThan(0);
    expect(mockRedis.store.has('{guild:g_s6}:game:blackjack:msg_s6')).toBe(true);

    // Restart #2: p1 succeeds, p2 fails
    const boot2 = new StateStore(null, { redis: mockRedis });
    await boot2.ready;
    const res2 = await boot2.purgeStaleGameSessions();
    expect(res2?.failed).toBeGreaterThan(0);
    expect((await boot2.getBalance('g_s6', 'p1')).silver).toBe(1000);
    expect((await boot2.getBalance('g_s6', 'p2')).silver).toBe(900);
    expect(mockRedis.store.has('{guild:g_s6}:game:blackjack:msg_s6')).toBe(true);

    // Restart #3: Redis healthy -> p2 completes, session cleaned up
    failP2 = false;
    const boot3 = new StateStore(null, { redis: mockRedis });
    await boot3.ready;
    const res3 = await boot3.purgeStaleGameSessions();
    expect(res3?.failed).toBe(0);
    expect((await boot3.getBalance('g_s6', 'p1')).silver).toBe(1000);
    expect((await boot3.getBalance('g_s6', 'p2')).silver).toBe(1000);
    expect(mockRedis.store.has('{guild:g_s6}:game:blackjack:msg_s6')).toBe(false);

    // Restart #4: Subsequent sweep is clean no-op
    const boot4 = new StateStore(null, { redis: mockRedis });
    await boot4.ready;
    await boot4.purgeStaleGameSessions();
    expect((await boot4.getBalance('g_s6', 'p1')).silver).toBe(1000);
    expect((await boot4.getBalance('g_s6', 'p2')).silver).toBe(1000);
  });

  it('Scenario 8: Active game sessions do NOT self-destruct via Redis EX TTL and remain recoverable even after 30 days', async () => {
    const mockRedis = createLuaMockRedis();
    const store = new StateStore(null, { redis: mockRedis });
    await store.ready;

    mockRedis.store.set('{guild:g_s8}:economy:u_s8', JSON.stringify({ silver: 500, gold: 0, diamond: 0 }));

    const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
    await store.setGameSession('g_s8', 'poker', 'msg_s8_old', {
      guildId: 'g_s8',
      userId: 'u_s8',
      currency: 'silver',
      bet: 500,
      status: 'active',
      createdAt: thirtyDaysAgo
    });

    // Unresolved session key MUST NOT be stored with Redis EX auto-expiry
    expect(mockRedis.expirations.has('{guild:g_s8}:game:poker:msg_s8_old')).toBe(false);

    // Also clicking a button on a session past logical TTL triggers atomic refund rather than playing
    const expiredInteractiveSession = {
      guildId: 'g_s8',
      currency: 'silver',
      bet: 200,
      deck: [{ rank: '5', suit: '♠' }, { rank: '6', suit: '♥' }],
      dealer: [{ rank: '9', suit: '♦' }, { rank: '7', suit: '♣' }],
      players: [{
        userId: 'u_s8_btn',
        username: 'LatePlayer',
        hands: [{ cards: [{ rank: '10', suit: '♠' }, { rank: '9', suit: '♣' }], bet: 200, done: false, didDouble: false }],
        activeHandIndex: 0
      }],
      activePlayerIndex: 0,
      status: 'active',
      createdAt: Date.now() - 3 * 60 * 60 * 1000
    };
    mockRedis.store.set('{guild:g_s8}:economy:u_s8_btn', JSON.stringify({ silver: 800, gold: 0, diamond: 0 }));
    await store.setGameSession('g_s8', 'blackjack', 'msg_s8_btn', expiredInteractiveSession);

    const btnReply = vi.fn(async () => null);
    await handleBlackjackButton({
      customId: 'bj:hit',
      guild: { id: 'g_s8' },
      message: { id: 'msg_s8_btn' },
      user: { id: 'u_s8_btn' },
      reply: btnReply,
      update: vi.fn()
    }, {
      client: { stateStore: store },
      config: { ...defaultConfig, economyEnabled: true }
    });

    expect(btnReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect((await store.getBalance('g_s8', 'u_s8_btn')).silver).toBe(1000);
    expect(mockRedis.store.has('{guild:g_s8}:game:blackjack:msg_s8_btn')).toBe(false);

    // 30-day old abandoned session still in store -> recovered & refunded atomically
    await store.purgeStaleGameSessions();
    expect((await store.getBalance('g_s8', 'u_s8')).silver).toBe(1000);
    expect(mockRedis.store.has('{guild:g_s8}:game:poker:msg_s8_old')).toBe(false);
  });

  it('File-mode crash consistency: claim and balance are committed together in one atomic rename and rolled back on disk error', async () => {
    const tmpFile = path.join(os.tmpdir(), `aud10-atomic-file-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
    const savedUrl = process.env.UPSTASH_REDIS_REST_URL;
    const savedTok = process.env.UPSTASH_REDIS_REST_TOKEN;
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;

    try {
      const store = new StateStore(tmpFile);
      await store.ready;
      await store.setBalance('g_f', 'u_f', 'silver', 900);
      await store.setGameSession('g_f', 'poker', 'msg_f1', {
        guildId: 'g_f',
        userId: 'u_f',
        currency: 'silver',
        bet: 100,
        status: 'active',
        createdAt: Date.now() - 3 * 60 * 60 * 1000
      });

      // Inject single disk write failure during refund
      const origWrite = store._writeToDisk.bind(store);
      let failWrite = true;
      vi.spyOn(store, '_writeToDisk').mockImplementation(async () => {
        if (failWrite) {
          failWrite = false;
          throw new Error('ENOSPC: disk full');
        }
        return origWrite();
      });

      const resFail = await store.refundAndDeleteGameSession('g_f', 'poker', 'msg_f1');
      expect(resFail.deleted).toBe(false);
      // In-memory & on-disk balance and claim must both be cleanly rolled back
      expect((await store.getBalance('g_f', 'u_f')).silver).toBe(900);

      // Recovery on restart/retry now succeeds cleanly and credits 1000
      const storeRestart = new StateStore(tmpFile);
      await storeRestart.ready;
      await storeRestart.purgeStaleGameSessions();
      expect((await storeRestart.getBalance('g_f', 'u_f')).silver).toBe(1000);
      expect(await storeRestart.getGameSession('g_f', 'poker', 'msg_f1')).toBeNull();
    } finally {
      if (savedUrl !== undefined) process.env.UPSTASH_REDIS_REST_URL = savedUrl;
      if (savedTok !== undefined) process.env.UPSTASH_REDIS_REST_TOKEN = savedTok;
      await fs.rm(tmpFile, { force: true }).catch(() => null);
    }
  });
});
