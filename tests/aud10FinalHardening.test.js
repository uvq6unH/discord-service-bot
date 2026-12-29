import { describe, it, expect, vi, afterEach } from 'vitest';
import { StateStore } from '../src/stateStore.js';
import { defaultConfig } from '../src/configDefaults.js';
import { handleEconomy } from '../src/bot/commands/handlers/economy.js';
import {
  blackjackSessions,
  pokerSessions,
  handleBlackjackButton,
  handlePokerButton
} from '../src/bot/games.js';

/**
 * High-fidelity Redis + Lua VM mock:
 * - Tracks key types ('string' | 'set'), TTLs (-1 = persistent), and JSON values.
 * - Executes Lua WITHOUT automatic rollback when a redis.call throws mid-script
 *   (faithfully modeling real Redis Lua semantics), and enforces explicit compensation
 *   when Lua scripts use pcall + rollback.
 */
function createStrictRedisLuaMock({
  injectWriteError = null,
  afterEval = null
} = {}) {
  const store = new Map(); // key -> { type: 'string'|'set', value: string|Set, ttl: number }
  const ensureKeyType = (k, expected) => {
    const entry = store.get(k);
    if (!entry) return true;
    if (entry.type !== expected) {
      throw new Error(`WRONGTYPE Operation against a key holding the wrong kind of value (expected ${expected}, got ${entry.type} at ${k})`);
    }
    return true;
  };

  const getType = (k) => store.get(k)?.type ?? 'none';

  const redisCall = (op, ...args) => {
    const cmd = String(op).toUpperCase();
    if (injectWriteError) {
      injectWriteError(cmd, args);
    }
    if (cmd === 'TYPE') {
      return getType(args[0]);
    }
    if (cmd === 'GET') {
      const entry = store.get(args[0]);
      if (!entry) return null;
      if (entry.type !== 'string') throw new Error(`WRONGTYPE Operation against ${args[0]}`);
      return entry.value;
    }
    if (cmd === 'SET') {
      const [k, v] = args;
      store.set(k, { type: 'string', value: String(v), ttl: -1 });
      return 'OK';
    }
    if (cmd === 'DEL') {
      return store.delete(args[0]) ? 1 : 0;
    }
    if (cmd === 'SISMEMBER') {
      const entry = store.get(args[0]);
      if (!entry) return 0;
      if (entry.type !== 'set') throw new Error(`WRONGTYPE Operation against ${args[0]}`);
      return entry.value.has(String(args[1])) ? 1 : 0;
    }
    if (cmd === 'SADD') {
      const [k, member] = args;
      ensureKeyType(k, 'set');
      if (!store.has(k)) store.set(k, { type: 'set', value: new Set(), ttl: -1 });
      const before = store.get(k).value.size;
      store.get(k).value.add(String(member));
      return store.get(k).value.size > before ? 1 : 0;
    }
    if (cmd === 'SREM') {
      const [k, member] = args;
      const entry = store.get(k);
      if (!entry || entry.type !== 'set') return 0;
      return entry.value.delete(String(member)) ? 1 : 0;
    }
    throw new Error(`Unsupported mock Lua cmd: ${cmd}`);
  };

  // Helper simulating Lua script respecting TYPE checks & pcall rollback ONLY if script itself validates/pcalls!
  function runLua(script, keys, argv) {
    // CAD_LUA
    if (script.includes('return redis.call("del"')) {
      if (redisCall('GET', keys[0]) === argv[0]) return redisCall('DEL', keys[0]);
      return 0;
    }

    // Check if script validates TYPE upfront (Task 3 requirement)
    const scriptValidatesTypes = script.includes("redis.call('TYPE'");
    const scriptUsesPcallRollback = script.includes('pcall(redis.call');

    // ATOMIC_REFUND_TX_LUA (check BEFORE generic alreadyRefunded matcher)
    if (script.includes('OWNED_BY_SESSION') && script.includes('rejectedPending')) {
      const [txKey, econKey, memberIndexKey] = keys;
      const [nowStr] = argv;
      if (!['none', 'string'].includes(redisCall('TYPE', txKey)) ||
          !['none', 'string'].includes(redisCall('TYPE', econKey)) ||
          !['none', 'set'].includes(redisCall('TYPE', memberIndexKey))) {
        return JSON.stringify({ ok: false, error: 'WRONGTYPE_KEY' });
      }
      const rawTx = redisCall('GET', txKey);
      if (!rawTx) return JSON.stringify({ ok: false, error: 'TX_NOT_FOUND' });
      const tx = JSON.parse(rawTx);
      if (tx.state === 'REFUNDED' || tx.state === 'REJECTED') {
        return JSON.stringify({ ok: true, alreadyRefunded: true, applied: false, tx });
      }
      if (tx.state === 'SESSION_ACTIVE') {
        return JSON.stringify({ ok: false, error: 'OWNED_BY_SESSION', tx });
      }
      if (tx.state === 'PENDING') {
        tx.state = 'REJECTED';
        tx.updatedAt = Number(nowStr);
        redisCall('SET', txKey, JSON.stringify(tx));
        return JSON.stringify({ ok: true, alreadyRefunded: false, applied: false, rejectedPending: true, tx });
      }
      const rawEcon = redisCall('GET', econKey);
      const user = rawEcon ? JSON.parse(rawEcon) : { silver: 0, gold: 0, diamond: 0 };
      user[tx.currency] = Math.max(0, Math.floor((user[tx.currency] ?? 0) + tx.amount));
      tx.state = 'REFUNDED';
      tx.refundedAt = Number(nowStr);
      tx.updatedAt = Number(nowStr);
      const updatedEcon = JSON.stringify(user);
      const updatedTx = JSON.stringify(tx);
      try { redisCall('SET', econKey, updatedEcon); } catch (e) { return JSON.stringify({ ok: false, error: 'WRITE_FAILED_ECON' }); }
      try { redisCall('SET', txKey, updatedTx); } catch (e) {
        if (rawEcon !== null) redisCall('SET', econKey, rawEcon); else redisCall('DEL', econKey);
        return JSON.stringify({ ok: false, error: 'WRITE_FAILED_TX_ROLLED_BACK' });
      }
      try { redisCall('SADD', memberIndexKey, tx.userId); } catch (e) {
        if (rawEcon !== null) redisCall('SET', econKey, rawEcon); else redisCall('DEL', econKey);
        redisCall('SET', txKey, rawTx);
        return JSON.stringify({ ok: false, error: 'WRITE_FAILED_INDEX_ROLLED_BACK' });
      }
      return JSON.stringify({ ok: true, alreadyRefunded: false, applied: true, user, tx });
    }

    // ATOMIC_GAME_REFUND_LUA (single-write aggregate econKey._ops + non-fatal secondary SADD)
    if (script.includes('alreadyRefunded')) {
      const [econKey, memberIndexKey, claimKey] = keys;
      const [currency, amountStr, userId, opId, nowStr] = argv;

      if (scriptValidatesTypes) {
        if (!['none', 'string'].includes(redisCall('TYPE', econKey))) {
          return JSON.stringify({ ok: false, error: 'WRONGTYPE_ECON_KEY' });
        }
        if (!['none', 'set'].includes(redisCall('TYPE', memberIndexKey))) {
          return JSON.stringify({ ok: false, error: 'WRONGTYPE_INDEX_KEY' });
        }
        if (!['none', 'string'].includes(redisCall('TYPE', claimKey))) {
          return JSON.stringify({ ok: false, error: 'WRONGTYPE_CLAIM_KEY' });
        }
      }

      const existingClaim = redisCall('GET', claimKey);
      if (existingClaim) {
        return JSON.stringify({ ok: true, alreadyRefunded: true, applied: false });
      }

      const amount = Number(amountStr);
      if (!Number.isInteger(amount) || amount <= 0) {
        return JSON.stringify({ ok: false, error: 'INVALID_AMOUNT' });
      }

      const raw = redisCall('GET', econKey);
      let user = { silver: 0, gold: 0, diamond: 0 };
      if (raw) {
        try { user = JSON.parse(raw); } catch { return JSON.stringify({ ok: false, error: 'CORRUPTED_USER_DATA' }); }
        if (!user || typeof user !== 'object' || Array.isArray(user)) {
          return JSON.stringify({ ok: false, error: 'CORRUPTED_USER_DATA' });
        }
      }
      const ops = (user._ops && typeof user._ops === 'object') ? user._ops : {};
      if (opId && ops[opId]) {
        return JSON.stringify({ ok: true, alreadyRefunded: true, applied: false });
      }
      const prevVal = Number(user[currency] ?? 0);
      if (!Number.isFinite(prevVal) || prevVal < 0) {
        return JSON.stringify({ ok: false, error: 'CORRUPTED_USER_DATA' });
      }
      user[currency] = Math.max(0, Math.floor(prevVal + amount));
      user._ops = { ...ops, ...(opId ? { [opId]: { d: amount, c: currency, t: Number(nowStr || Date.now()) } } : {}) };
      const updated = JSON.stringify(user);

      try {
        redisCall('SET', econKey, updated);
      } catch (e) {
        return JSON.stringify({ ok: false, error: 'WRITE_FAILED_ECON', details: e.message });
      }
      let indexSkipped = false;
      try {
        redisCall('SADD', memberIndexKey, userId);
      } catch {
        indexSkipped = true;
      }
      return JSON.stringify({ ok: true, alreadyRefunded: false, applied: true, user, indexSkipped });
    }

    // ATOMIC_GAME_DEBIT_TX_LUA
    if (script.includes('BET_DEBITED') && script.includes('alreadyDebited')) {
      const [txKey, econKey, memberIndexKey] = keys;
      const [currency, amountStr, userId] = argv;
      if (!['none', 'string'].includes(redisCall('TYPE', txKey))) {
        return JSON.stringify({ ok: false, error: 'WRONGTYPE_TX_KEY' });
      }
      if (!['none', 'string'].includes(redisCall('TYPE', econKey))) {
        return JSON.stringify({ ok: false, error: 'WRONGTYPE_ECON_KEY' });
      }
      if (!['none', 'set'].includes(redisCall('TYPE', memberIndexKey))) {
        return JSON.stringify({ ok: false, error: 'WRONGTYPE_INDEX_KEY' });
      }
      const rawTx = redisCall('GET', txKey);
      if (!rawTx) return JSON.stringify({ ok: false, error: 'TX_NOT_FOUND' });
      const tx = JSON.parse(rawTx);
      const rawEcon = redisCall('GET', econKey);
      const user = rawEcon ? JSON.parse(rawEcon) : { silver: 0, gold: 0, diamond: 0 };

      if (['BET_DEBITED', 'MESSAGE_CREATED', 'SESSION_ACTIVE'].includes(tx.state)) {
        return JSON.stringify({ ok: true, alreadyDebited: true, user, tx });
      }
      if (tx.state !== 'PENDING') {
        return JSON.stringify({ ok: false, error: 'INVALID_TX_STATE', state: tx.state });
      }
      const debit = Number(amountStr);
      const cur = Number(user[currency] ?? 0);
      if (!Number.isInteger(debit) || debit <= 0 || cur < debit) {
        return JSON.stringify({ ok: false, error: 'INSUFFICIENT_FUNDS', user });
      }
      user[currency] = Math.floor(cur - debit);
      tx.state = 'BET_DEBITED';
      tx.updatedAt = Date.now();
      const updatedEcon = JSON.stringify(user);
      const updatedTx = JSON.stringify(tx);

      try { redisCall('SET', econKey, updatedEcon); } catch (e) { return JSON.stringify({ ok: false, error: 'WRITE_FAILED_ECON', details: e.message }); }
      try { redisCall('SET', txKey, updatedTx); } catch (e) {
        if (rawEcon !== null) redisCall('SET', econKey, rawEcon); else redisCall('DEL', econKey);
        return JSON.stringify({ ok: false, error: 'WRITE_FAILED_TX_ROLLED_BACK', details: e.message });
      }
      try { redisCall('SADD', memberIndexKey, userId); } catch (e) {
        if (rawEcon !== null) redisCall('SET', econKey, rawEcon); else redisCall('DEL', econKey);
        redisCall('SET', txKey, rawTx);
        return JSON.stringify({ ok: false, error: 'WRITE_FAILED_INDEX_ROLLED_BACK', details: e.message });
      }
      return JSON.stringify({ ok: true, alreadyDebited: false, user, tx });
    }

    // ATOMIC_ACTIVATE_GAME_SESSION_LUA
    if (script.includes('SESSION_ACTIVE') && script.includes('GAME_SESSION_KEY_EXISTS')) {
      const [txKey, sessionKey] = keys;
      const [sessionJson] = argv;
      if (!['none', 'string'].includes(redisCall('TYPE', txKey)) || !['none', 'string'].includes(redisCall('TYPE', sessionKey))) {
        return JSON.stringify({ ok: false, error: 'WRONGTYPE_KEY' });
      }
      const rawTx = redisCall('GET', txKey);
      if (!rawTx) return JSON.stringify({ ok: false, error: 'TX_NOT_FOUND' });
      const tx = JSON.parse(rawTx);
      const parsedSess = JSON.parse(sessionJson);
      if (tx.state === 'SESSION_ACTIVE') {
        return JSON.stringify({ ok: true, alreadyActive: true, tx });
      }
      if (!['BET_DEBITED', 'MESSAGE_CREATED'].includes(tx.state)) {
        return JSON.stringify({ ok: false, error: 'INVALID_TX_STATE', state: tx.state });
      }
      tx.state = 'SESSION_ACTIVE';
      tx.messageId = parsedSess.messageId;
      tx.updatedAt = Date.now();
      const updatedTx = JSON.stringify(tx);
      try { redisCall('SET', sessionKey, sessionJson); } catch (e) { return JSON.stringify({ ok: false, error: 'WRITE_FAILED_SESSION' }); }
      try { redisCall('SET', txKey, updatedTx); } catch (e) {
        redisCall('DEL', sessionKey);
        return JSON.stringify({ ok: false, error: 'WRITE_FAILED_TX_ROLLED_BACK' });
      }
      return JSON.stringify({ ok: true, alreadyActive: false, tx });
    }

    throw new Error('NOSCRIPT');
  }

  return {
    store,
    setRawType: (k, type, value, ttl = -1) => store.set(k, { type, value, ttl }),
    getRaw: (k) => store.get(k),
    get: vi.fn(async (k) => {
      const e = store.get(k);
      if (!e) return null;
      if (e.type !== 'string') throw new Error(`WRONGTYPE on ${k}`);
      return e.value;
    }),
    set: vi.fn(async (k, v, ...args) => {
      if (args.includes('NX') && store.has(k)) return null;
      const exIdx = args.indexOf('EX');
      const ttl = exIdx !== -1 && args[exIdx + 1] !== undefined ? Number(args[exIdx + 1]) : -1;
      store.set(k, { type: 'string', value: typeof v === 'string' ? v : JSON.stringify(v), ttl });
      return 'OK';
    }),
    del: vi.fn(async (k) => (store.delete(k) ? 1 : 0)),
    ttl: vi.fn(async (k) => (store.has(k) ? store.get(k).ttl : -2)),
    expire: vi.fn(async (k, sec) => {
      const e = store.get(k);
      if (!e) return 0;
      e.ttl = Number(sec);
      return 1;
    }),
    sadd: vi.fn(async (k, ...members) => {
      ensureKeyType(k, 'set');
      if (!store.has(k)) store.set(k, { type: 'set', value: new Set(), ttl: -1 });
      for (const m of members) store.get(k).value.add(String(m));
      return members.length;
    }),
    keys: vi.fn(async (pattern) => {
      const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
      return [...store.keys()].filter((k) => re.test(k));
    }),
    eval: vi.fn(async (script, numKeys, ...keysAndArgs) => {
      const keys = keysAndArgs.slice(0, numKeys);
      const argv = keysAndArgs.slice(numKeys);
      const res = runLua(script, keys, argv);
      if (afterEval) await afterEval({ script, keys, argv, res });
      return res;
    })
  };
}

describe('AUD-10 Final Hardening — Remaining Crash Windows & Lua Safety', () => {
  afterEach(() => {
    blackjackSessions.clear();
    pokerSessions.clear();
    vi.restoreAllMocks();
  });

  describe('TASK 1 (AUD-10A): Pre-persistence Financial Safety', () => {
    it('creates durable PENDING -> BET_DEBITED intent before reply and recovers lost bet if process crashes before setGameSession', async () => {
      const mockRedis = createStrictRedisLuaMock();
      mockRedis.setRawType('{guild:g_t1}:economy:u_t1', 'string', JSON.stringify({ silver: 1000, gold: 0, diamond: 0 }));

      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      // Simulate Discord reply creating a message, THEN bot dying (SIGKILL / crash) BEFORE activateGameSessionFromTransaction runs!
      const crashErr = new Error('Simulated SIGKILL between reply() and activateGameSessionFromTransaction()');
      vi.spyOn(store, 'activateGameSessionFromTransaction').mockRejectedValueOnce(crashErr);

      await expect(
        handleEconomy({
          client: { stateStore: store },
          config: { ...defaultConfig, economyEnabled: true, blackjackEnabled: true },
          command: { type: 'blackjack', name: 'blackjack' },
          source: { id: 'interaction_t1_1' },
          args: '250',
          isInteraction: false,
          guild: { id: 'g_t1' },
          user: { id: 'u_t1', username: 'PrePersistUser' },
          reply: vi.fn(async () => ({ id: 'msg_created_but_not_persisted' }))
        })
      ).rejects.toThrow();

      // Even if immediate refund didn't finish OR simulating process death before cleanup:
      // Let's also test hard crash where adjustBalance/refund is NOT even called after reply!
      const mockRedisCrash = createStrictRedisLuaMock();
      mockRedisCrash.setRawType('{guild:g_t1b}:economy:u_t1b', 'string', JSON.stringify({ silver: 1000, gold: 0, diamond: 0 }));
      const storeCrash = new StateStore(null, { redis: mockRedisCrash });
      await storeCrash.ready;

      // Simulate reply throwing SimulatedHardDeath AND suppress any catch handler by racing directly via transaction API:
      // Ensure StateStore exposes transaction lifecycle APIs!
      expect(typeof storeCrash.createPendingGameTransaction).toBe('function');
      expect(typeof storeCrash.debitGameTransactionAtomic).toBe('function');

      const tx = await storeCrash.createPendingGameTransaction({
        guildId: 'g_t1b',
        opId: 'bj:inter_hard_crash_1',
        type: 'blackjack',
        userId: 'u_t1b',
        currency: 'silver',
        amount: 300
      });
      expect(tx.state).toBe('PENDING');

      const debitRes = await storeCrash.debitGameTransactionAtomic('g_t1b', 'bj:inter_hard_crash_1');
      expect(debitRes.ok).toBe(true);
      expect(debitRes.user.silver).toBe(700);

      // Idempotent retry of debitGameTransactionAtomic must NOT debit twice
      const debitRetry = await storeCrash.debitGameTransactionAtomic('g_t1b', 'bj:inter_hard_crash_1');
      expect(debitRetry.ok).toBe(true);
      expect(debitRetry.alreadyDebited).toBe(true);
      expect((await storeCrash.getBalance('g_t1b', 'u_t1b')).silver).toBe(700);

      // Process dies BEFORE reply() or setGameSession() -> Restart recovery finds BET_DEBITED tx & refunds ONCE!
      const storeRestart = new StateStore(null, { redis: mockRedisCrash });
      await storeRestart.ready;
      await storeRestart.purgeStaleGameSessions(0);

      expect((await storeRestart.getBalance('g_t1b', 'u_t1b')).silver).toBe(1000);
      // Re-running recovery is strictly idempotent
      await storeRestart.purgeStaleGameSessions(0);
      expect((await storeRestart.getBalance('g_t1b', 'u_t1b')).silver).toBe(1000);
    });

    it('recovers cleanly with 1000 balance when handleEconomy fails to get message.id and purgeStaleGameSessions later sweeps', async () => {
      const mockRedis = createStrictRedisLuaMock();
      mockRedis.setRawType('{guild:g_t1c}:economy:u_t1c', 'string', JSON.stringify({ silver: 1000, gold: 0, diamond: 0 }));
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      await handleEconomy({
        client: { stateStore: store },
        config: { ...defaultConfig, economyEnabled: true, pokerEnabled: true },
        command: { type: 'poker', name: 'poker' },
        source: { id: 'inter_t1c' },
        args: '200',
        isInteraction: false,
        guild: { id: 'g_t1c' },
        user: { id: 'u_t1c', username: 'FailMsgUser' },
        reply: vi.fn(async () => ({})) // missing message.id
      });

      expect((await store.getBalance('g_t1c', 'u_t1c')).silver).toBe(1000);
      await store.purgeStaleGameSessions(0);
      expect((await store.getBalance('g_t1c', 'u_t1c')).silver).toBe(1000);
    });
  });

  describe('TASK 2 (AUD-10B): Zero-Payout Settlement Safety (SETTLED_LOSS)', () => {
    it('records durable SETTLED_LOSS before cleanup on Blackjack loss so crash before delete never refunds losing bet', async () => {
      const mockRedis = createStrictRedisLuaMock();
      mockRedis.setRawType('{guild:g_loss_bj}:economy:u_loss', 'string', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      // Player has 12, hits and busts with King (22), dealer has 18 -> payout = 0 (SETTLED_LOSS)
      const sessionObj = {
        guildId: 'g_loss_bj',
        messageId: 'msg_loss_bj',
        currency: 'silver',
        bet: 100,
        deck: [{ rank: 'K', suit: '♠' }],
        dealer: [{ rank: '10', suit: '♥' }, { rank: '8', suit: '♣' }],
        players: [{
          userId: 'u_loss',
          username: 'Loser',
          hands: [{ cards: [{ rank: '7', suit: '♦' }, { rank: '5', suit: '♣' }], bet: 100, done: false, didDouble: false }],
          activeHandIndex: 0
        }],
        activePlayerIndex: 0,
        status: 'active',
        createdAt: Date.now() - 60_000
      };
      await store.setGameSession('g_loss_bj', 'blackjack', 'msg_loss_bj', sessionObj);

      // Simulate crash right before deleteGameSession completes AFTER settlement!
      vi.spyOn(store, 'deleteGameSession').mockRejectedValueOnce(new Error('SIGKILL before deletePersistedSession'));

      await handleBlackjackButton({
        customId: 'bj:hit',
        guild: { id: 'g_loss_bj' },
        message: { id: 'msg_loss_bj' },
        user: { id: 'u_loss' },
        reply: vi.fn(),
        update: vi.fn()
      }, {
        client: { stateStore: store },
        config: { ...defaultConfig, economyEnabled: true }
      });

      // Session still sits in Redis, MUST reflect terminal SETTLED_LOSS (not 'active'!)
      const stuckSession = await store.getGameSession('g_loss_bj', 'blackjack', 'msg_loss_bj');
      expect(stuckSession).not.toBeNull();
      expect(stuckSession.status).toBe('settled_loss');
      expect(stuckSession.settlementState).toBe('SETTLED_LOSS');

      // Restart recovery runs -> MUST NOT refund the losing bet! Balance stays 900, session cleaned up!
      const restartedStore = new StateStore(null, { redis: mockRedis });
      await restartedStore.ready;
      await restartedStore.purgeStaleGameSessions(0);

      expect((await restartedStore.getBalance('g_loss_bj', 'u_loss')).silver).toBe(900);
      expect(await restartedStore.getGameSession('g_loss_bj', 'blackjack', 'msg_loss_bj')).toBeNull();

      // Clicking old button after restart is cleanly rejected
      const staleReply = vi.fn(async () => null);
      await handleBlackjackButton({
        customId: 'bj:cancel',
        guild: { id: 'g_loss_bj' },
        message: { id: 'msg_loss_bj' },
        user: { id: 'u_loss' },
        reply: staleReply,
        update: vi.fn()
      }, {
        client: { stateStore: restartedStore },
        config: { ...defaultConfig, economyEnabled: true }
      });
      expect(staleReply).toHaveBeenCalledWith(expect.objectContaining({ content: 'Blackjack session expired.', ephemeral: true }));
      expect((await restartedStore.getBalance('g_loss_bj', 'u_loss')).silver).toBe(900);
    });

    it('records durable SETTLED_LOSS for Poker loss so crash before delete never refunds losing bet', async () => {
      const mockRedis = createStrictRedisLuaMock();
      mockRedis.setRawType('{guild:g_loss_vp}:economy:u_vp', 'string', JSON.stringify({ silver: 800, gold: 0, diamond: 0 }));
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      // Unconnected low cards -> multiplier 0 -> payout 0
      const sessionObj = {
        guildId: 'g_loss_vp',
        messageId: 'msg_loss_vp',
        userId: 'u_vp',
        currency: 'silver',
        bet: 200,
        deck: [{ rank: '2', suit: '♠' }, { rank: '4', suit: '♥' }, { rank: '7', suit: '♦' }, { rank: '9', suit: '♣' }, { rank: 'Q', suit: '♠' }],
        hand: [{ rank: '2', suit: '♥' }, { rank: '4', suit: '♦' }, { rank: '7', suit: '♣' }, { rank: '9', suit: '♠' }, { rank: 'J', suit: '♥' }],
        held: [0, 1, 2, 3, 4],
        status: 'active',
        createdAt: Date.now() - 60_000
      };
      await store.setGameSession('g_loss_vp', 'poker', 'msg_loss_vp', sessionObj);

      vi.spyOn(store, 'deleteGameSession').mockRejectedValueOnce(new Error('Crash before delete'));

      await handlePokerButton({
        customId: 'vp:draw:u_vp',
        guild: { id: 'g_loss_vp' },
        message: { id: 'msg_loss_vp' },
        user: { id: 'u_vp' },
        reply: vi.fn(),
        update: vi.fn()
      }, {
        client: { stateStore: store },
        config: { ...defaultConfig, economyEnabled: true }
      });

      const stuck = await store.getGameSession('g_loss_vp', 'poker', 'msg_loss_vp');
      expect(stuck.settlementState).toBe('SETTLED_LOSS');

      await store.purgeStaleGameSessions(0);
      expect((await store.getBalance('g_loss_vp', 'u_vp')).silver).toBe(800);
      expect(await store.getGameSession('g_loss_vp', 'poker', 'msg_loss_vp')).toBeNull();
    });

    it('handles multi-player Blackjack mixed win (p1) + loss (p2) with crash before delete without double-paying p1 or refunding p2', async () => {
      const mockRedis = createStrictRedisLuaMock();
      mockRedis.setRawType('{guild:g_mix}:economy:p1', 'string', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
      mockRedis.setRawType('{guild:g_mix}:economy:p2', 'string', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      // p1 has 20 (wins 200 vs dealer 18), p2 has 15 (loses 0 vs dealer 18)
      const sessionObj = {
        guildId: 'g_mix',
        messageId: 'msg_mix',
        currency: 'silver',
        bet: 100,
        deck: [],
        dealer: [{ rank: '10', suit: '♥' }, { rank: '8', suit: '♣' }],
        players: [
          { userId: 'p1', username: 'Winner', hands: [{ cards: [{ rank: '10', suit: '♠' }, { rank: 'K', suit: '♦' }], bet: 100, done: true, didDouble: false }], activeHandIndex: 1 },
          { userId: 'p2', username: 'Loser', hands: [{ cards: [{ rank: '10', suit: '♣' }, { rank: '5', suit: '♥' }], bet: 100, done: false, didDouble: false }], activeHandIndex: 0 }
        ],
        activePlayerIndex: 1,
        status: 'active',
        createdAt: Date.now() - 60_000
      };
      await store.setGameSession('g_mix', 'blackjack', 'msg_mix', sessionObj);

      vi.spyOn(store, 'deleteGameSession').mockRejectedValueOnce(new Error('Crash before cleanup'));

      await handleBlackjackButton({
        customId: 'bj:stand',
        guild: { id: 'g_mix' },
        message: { id: 'msg_mix' },
        user: { id: 'p2' },
        reply: vi.fn(),
        update: vi.fn()
      }, {
        client: { stateStore: store },
        config: { ...defaultConfig, economyEnabled: true }
      });

      expect((await store.getBalance('g_mix', 'p1')).silver).toBe(1100);
      expect((await store.getBalance('g_mix', 'p2')).silver).toBe(900);

      await store.purgeStaleGameSessions(0);
      expect((await store.getBalance('g_mix', 'p1')).silver).toBe(1100);
      expect((await store.getBalance('g_mix', 'p2')).silver).toBe(900);
      expect(await store.getGameSession('g_mix', 'blackjack', 'msg_mix')).toBeNull();
    });
  });

  describe('TASK 3: Redis Lua Partial-Write & Wrong-Type Safety', () => {
    it('aborts BEFORE mutating balance if any Lua key (e.g. economy:_members) has wrong Redis type', async () => {
      const mockRedis = createStrictRedisLuaMock();
      mockRedis.setRawType('{guild:g_wt}:economy:u_wt', 'string', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
      // Malformed Redis key type on economy:_members (string instead of set)
      mockRedis.setRawType('{guild:g_wt}:economy:_members', 'string', 'corrupted_scalar');

      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;
      await store.setGameSession('g_wt', 'poker', 'msg_wt', {
        guildId: 'g_wt',
        userId: 'u_wt',
        currency: 'silver',
        bet: 100,
        status: 'active',
        createdAt: Date.now() - 4 * 60 * 60 * 1000
      });

      const res = await store.refundAndDeleteGameSession('g_wt', 'poker', 'msg_wt');
      expect(res.deleted).toBe(false);
      // Critically: balance MUST remain untouched at 900 (no partial SET economy before SADD failed!)
      expect((await store.getBalance('g_wt', 'u_wt')).silver).toBe(900);
      expect(mockRedis.store.has('{guild:g_wt}:game:poker:msg_wt')).toBe(true);
    });

    it('aborts cleanly on OOM during primary aggregate SET econKey with zero partial mutation and succeeds on retry', async () => {
      let failEconSet = true;
      const mockRedis = createStrictRedisLuaMock({
        injectWriteError: (cmd, args) => {
          if (failEconSet && cmd === 'SET' && String(args[0]).includes('economy:u_oom')) {
            throw new Error("OOM command not allowed when used memory > 'maxmemory'");
          }
        }
      });
      mockRedis.setRawType('{guild:g_oom}:economy:u_oom', 'string', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));

      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;
      await store.setGameSession('g_oom', 'poker', 'msg_oom', {
        guildId: 'g_oom',
        userId: 'u_oom',
        currency: 'silver',
        bet: 100,
        status: 'active',
        createdAt: Date.now() - 4 * 60 * 60 * 1000
      });

      const res = await store.refundAndDeleteGameSession('g_oom', 'poker', 'msg_oom');
      expect(res.deleted).toBe(false);
      // Single-write SET econKey failed before any mutation -> balance stays 900 & zero _ops written!
      expect((await store.getBalance('g_oom', 'u_oom')).silver).toBe(900);
      expect(mockRedis.store.has('{guild:g_oom}:game_refund:poker:msg_oom:u_oom')).toBe(false);

      // Once OOM clears, retry refunds 1000 cleanly in single atomic SET econKey
      failEconSet = false;
      const resRetry = await store.refundAndDeleteGameSession('g_oom', 'poker', 'msg_oom');
      expect(resRetry.deleted).toBe(true);
      expect((await store.getBalance('g_oom', 'u_oom')).silver).toBe(1000);
    });
  });

  describe('TASK 4: Orphaned Tombstone Cleanup', () => {
    it('attaches GC TTL to orphaned refund tombstones and terminal tx records whose sessions were deleted before EXPIRE ran', async () => {
      const mockRedis = createStrictRedisLuaMock();
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      // Crash happened AFTER deleteGameSession and BEFORE EXPIRE: session gone, tombstone has ttl = -1
      mockRedis.setRawType('{guild:g_tomb}:game_refund:poker:msg_gone:u_gone', 'string', 'poker:msg_gone:u_gone:1', -1);
      mockRedis.setRawType('{guild:g_tomb}:game_tx:tx_gone', 'string', JSON.stringify({
        opId: 'tx_gone', guildId: 'g_tomb', type: 'poker', userId: 'u_gone', currency: 'silver', amount: 100,
        state: 'REFUNDED', updatedAt: Date.now()
      }), -1);

      // Also an unresolved session WITH partial claim MUST keep ttl = -1
      mockRedis.setRawType('{guild:g_tomb}:game:blackjack:msg_still_open', 'string', JSON.stringify({
        guildId: 'g_tomb', currency: 'silver', bet: 100, status: 'active',
        createdAt: Date.now(), players: [{ userId: 'u1', hands: [{ bet: 100 }] }]
      }), -1);
      mockRedis.setRawType('{guild:g_tomb}:game_refund:blackjack:msg_still_open:u1', 'string', 'op_open', -1);

      const stats = await store.purgeStaleGameSessions();
      expect(stats.tombstonesExpired).toBeGreaterThanOrEqual(2);

      expect(await mockRedis.ttl('{guild:g_tomb}:game_refund:poker:msg_gone:u_gone')).toBeGreaterThan(0);
      expect(await mockRedis.ttl('{guild:g_tomb}:game_tx:tx_gone')).toBeGreaterThan(0);
      // Active session tombstone MUST remain persistent (-1) until session resolves
      expect(await mockRedis.ttl('{guild:g_tomb}:game_refund:blackjack:msg_still_open:u1')).toBe(-1);
    });
  });

  describe('Additional Crash & Idempotency Edge Cases (Tasks 1-3)', () => {
    it('rejects crashed PENDING tx without debiting or minting free currency on recovery', async () => {
      const mockRedis = createStrictRedisLuaMock();
      mockRedis.setRawType('{guild:g_pend}:economy:u_pend', 'string', JSON.stringify({ silver: 500, gold: 0, diamond: 0 }));
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      await store.createPendingGameTransaction({
        guildId: 'g_pend', opId: 'tx_pend_only', type: 'poker', userId: 'u_pend', currency: 'silver', amount: 100
      });

      await store.purgeStaleGameSessions(0);
      expect((await store.getBalance('g_pend', 'u_pend')).silver).toBe(500);
      const txAfter = await store.getGameTransaction('g_pend', 'tx_pend_only');
      expect(txAfter.state).toBe('REJECTED');
    });

    it('recovers interrupted SETTLEMENT_PENDING deterministically without double-paying winners or refunding losers', async () => {
      const mockRedis = createStrictRedisLuaMock();
      mockRedis.setRawType('{guild:g_sp}:economy:p1', 'string', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
      mockRedis.setRawType('{guild:g_sp}:economy:p2', 'string', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      await store.setGameSession('g_sp', 'blackjack', 'msg_sp', {
        guildId: 'g_sp',
        messageId: 'msg_sp',
        currency: 'silver',
        bet: 100,
        status: 'settlement_pending',
        settlementState: 'SETTLEMENT_PENDING',
        outcomes: [{ userId: 'p1', payout: 200 }, { userId: 'p2', payout: 0 }],
        players: [{ userId: 'p1', hands: [{ bet: 100 }] }, { userId: 'p2', hands: [{ bet: 100 }] }],
        createdAt: Date.now()
      });

      // Run recovery twice: first pays p1 (+200 -> 1100) and leaves p2 at 900, deletes session; second is no-op
      await store.purgeStaleGameSessions();
      expect((await store.getBalance('g_sp', 'p1')).silver).toBe(1100);
      expect((await store.getBalance('g_sp', 'p2')).silver).toBe(900);
      expect(await store.getGameSession('g_sp', 'blackjack', 'msg_sp')).toBeNull();

      await store.purgeStaleGameSessions();
      expect((await store.getBalance('g_sp', 'p1')).silver).toBe(1100);
    });

    it('handles Blackjack bj:cancel settlement + crash before delete without double-refunding on recovery', async () => {
      const mockRedis = createStrictRedisLuaMock();
      mockRedis.setRawType('{guild:g_can}:economy:u_can', 'string', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      await store.setGameSession('g_can', 'blackjack', 'msg_can', {
        guildId: 'g_can',
        messageId: 'msg_can',
        currency: 'silver',
        bet: 100,
        deck: [{ rank: '3', suit: '♠' }, { rank: '4', suit: '♥' }],
        dealer: [{ rank: '9', suit: '♦' }, { rank: '7', suit: '♣' }],
        players: [{
          userId: 'u_can', username: 'Canceler',
          hands: [{ cards: [{ rank: '5', suit: '♠' }, { rank: '6', suit: '♥' }], bet: 100, done: false, didDouble: false }],
          activeHandIndex: 0
        }],
        activePlayerIndex: 0,
        status: 'active',
        createdAt: Date.now() - 60_000
      });

      vi.spyOn(store, 'deleteGameSession').mockRejectedValueOnce(new Error('Crash before cancel cleanup'));
      await handleBlackjackButton({
        customId: 'bj:cancel',
        guild: { id: 'g_can' },
        message: { id: 'msg_can' },
        user: { id: 'u_can' },
        reply: vi.fn(),
        update: vi.fn()
      }, {
        client: { stateStore: store },
        config: { ...defaultConfig, economyEnabled: true }
      });

      const stuck = await store.getGameSession('g_can', 'blackjack', 'msg_can');
      expect(stuck.settlementState).toBe('SETTLED_CANCELLED');
      // Surrender on initial 2-card hand refunds 50% (50 of 100 bet -> 950)
      expect((await store.getBalance('g_can', 'u_can')).silver).toBe(950);

      await store.purgeStaleGameSessions(0);
      expect((await store.getBalance('g_can', 'u_can')).silver).toBe(950);
      expect(await store.getGameSession('g_can', 'blackjack', 'msg_can')).toBeNull();
    });

    it('handles ambiguous client timeout during debitGameTransactionAtomic without double debiting on retry', async () => {
      let failOnce = true;
      const mockRedis = createStrictRedisLuaMock({
        afterEval: async ({ script }) => {
          if (failOnce && script.includes('BET_DEBITED') && script.includes('alreadyDebited')) {
            failOnce = false;
            throw new Error('AbortError: timeout after server committed debit');
          }
        }
      });
      mockRedis.setRawType('{guild:g_deb_to}:economy:u_deb', 'string', JSON.stringify({ silver: 1000, gold: 0, diamond: 0 }));
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      await store.createPendingGameTransaction({
        guildId: 'g_deb_to', opId: 'tx_deb_to', type: 'poker', userId: 'u_deb', currency: 'silver', amount: 250
      });

      await expect(store.debitGameTransactionAtomic('g_deb_to', 'tx_deb_to')).rejects.toThrow('AbortError');
      const retry = await store.debitGameTransactionAtomic('g_deb_to', 'tx_deb_to');
      expect(retry.ok).toBe(true);
      expect(retry.alreadyDebited).toBe(true);
      expect((await store.getBalance('g_deb_to', 'u_deb')).silver).toBe(750);
    });
  });
});
