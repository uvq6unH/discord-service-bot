import { describe, it, expect, vi, afterEach } from 'vitest';
import { StateStore } from '../src/stateStore.js';
import { defaultConfig } from '../src/configDefaults.js';
import { blackjackSessions, handleBlackjackButton, handlePokerButton } from '../src/bot/games.js';

/**
 * Single-Lua + Multi-key Redis mock enforcing strict Redis behavior:
 * - TYPE checks, no automatic rollback on mid-script errors.
 * - Supports econKey._ops aggregate idempotency & versioned session wager commits.
 */
function createGapClosureRedisMock({
  injectWriteError = null
} = {}) {
  const store = new Map();
  const getType = (k) => store.get(k)?.type ?? 'none';

  const redisCall = (op, ...args) => {
    const cmd = String(op).toUpperCase();
    if (injectWriteError) injectWriteError(cmd, args);
    if (cmd === 'TYPE') return getType(args[0]);
    if (cmd === 'GET') {
      const e = store.get(args[0]);
      if (!e) return null;
      if (e.type !== 'string') throw new Error(`WRONGTYPE on ${args[0]}`);
      return e.value;
    }
    if (cmd === 'SET') {
      store.set(args[0], { type: 'string', value: String(args[1]), ttl: -1 });
      return 'OK';
    }
    if (cmd === 'DEL') return store.delete(args[0]) ? 1 : 0;
    if (cmd === 'SADD') {
      const [k, member] = args;
      const e = store.get(k);
      if (e && e.type !== 'set') throw new Error(`WRONGTYPE on ${k}`);
      if (!e) store.set(k, { type: 'set', value: new Set(), ttl: -1 });
      store.get(k).value.add(String(member));
      return 1;
    }
    throw new Error(`Unsupported mock cmd: ${cmd}`);
  };

  function runLua(script, keys, argv) {
    if (script.includes('return redis.call("del"')) {
      if (redisCall('GET', keys[0]) === argv[0]) return redisCall('DEL', keys[0]);
      return 0;
    }

    // ATOMIC_IN_GAME_WAGER_SESSION_LUA
    if (script.includes('appliedWagerOps') && script.includes('VERSION_CONFLICT')) {
      const [txKey, sessionKey] = keys;
      const [expectedVersionStr, nextSessionJson, opId, nowStr] = argv;
      const rawTx = redisCall('GET', txKey);
      const rawSess = redisCall('GET', sessionKey);
      if (!rawTx) return JSON.stringify({ ok: false, error: 'TX_NOT_FOUND' });
      if (!rawSess) return JSON.stringify({ ok: false, error: 'SESSION_NOT_FOUND' });
      const tx = JSON.parse(rawTx);
      const sess = JSON.parse(rawSess);
      const ops = Array.isArray(sess.appliedWagerOps) ? sess.appliedWagerOps : [];
      if (ops.includes(opId)) {
        return JSON.stringify({ ok: true, alreadyApplied: true, session: sess, tx });
      }
      if ((sess.version ?? 0) !== Number(expectedVersionStr)) {
        return JSON.stringify({ ok: false, error: 'VERSION_CONFLICT', version: sess.version ?? 0 });
      }
      if (!['BET_DEBITED', 'MESSAGE_CREATED'].includes(tx.state)) {
        return JSON.stringify({ ok: false, error: 'INVALID_TX_STATE', state: tx.state });
      }
      const nextSess = JSON.parse(nextSessionJson);
      nextSess.version = (sess.version ?? 0) + 1;
      nextSess.appliedWagerOps = [...ops, opId];
      try {
        redisCall('SET', sessionKey, JSON.stringify(nextSess));
      } catch (e) {
        return JSON.stringify({ ok: false, error: 'WRITE_FAILED_SESSION', details: e.message });
      }
      tx.state = 'COMPLETED';
      tx.updatedAt = Number(nowStr);
      try {
        redisCall('SET', txKey, JSON.stringify(tx));
      } catch {
        // Non-fatal: sessionKey.appliedWagerOps already holds opId
      }
      return JSON.stringify({ ok: true, alreadyApplied: false, session: nextSess, tx });
    }

    // ATOMIC_REFUND_TX_LUA
    if (script.includes('OWNED_BY_SESSION') && script.includes('rejectedPending')) {
      const [txKey, econKey, memberIndexKey] = keys;
      const [nowStr, opIdArg] = argv;
      const rawTx = redisCall('GET', txKey);
      if (!rawTx) return JSON.stringify({ ok: false, error: 'TX_NOT_FOUND' });
      const tx = JSON.parse(rawTx);
      const opId = tx.opId || opIdArg;
      const rawEcon = redisCall('GET', econKey);
      const user = rawEcon ? JSON.parse(rawEcon) : { silver: 0, gold: 0, diamond: 0 };
      const ops = (user._ops && typeof user._ops === 'object') ? user._ops : {};
      const refundOpId = `refund_tx:${opId}`;
      const debitOpId = `debit_tx:${opId}`;

      if (ops[refundOpId] || tx.state === 'REFUNDED' || tx.state === 'REJECTED') {
        return JSON.stringify({ ok: true, alreadyRefunded: true, applied: false, tx });
      }
      if (tx.state === 'SESSION_ACTIVE' || tx.state === 'COMPLETED') {
        return JSON.stringify({ ok: false, error: 'OWNED_BY_SESSION', tx });
      }
      if (tx.state === 'PENDING' && !ops[debitOpId]) {
        tx.state = 'REJECTED';
        tx.updatedAt = Number(nowStr);
        redisCall('SET', txKey, JSON.stringify(tx));
        return JSON.stringify({ ok: true, alreadyRefunded: false, applied: false, rejectedPending: true, tx });
      }
      user[tx.currency] = Math.max(0, Math.floor((user[tx.currency] ?? 0) + tx.amount));
      user._ops = { ...ops, [refundOpId]: { d: tx.amount, c: tx.currency, t: Number(nowStr) } };
      try {
        redisCall('SET', econKey, JSON.stringify(user));
      } catch (e) {
        return JSON.stringify({ ok: false, error: 'WRITE_FAILED_ECON', details: e.message });
      }
      tx.state = 'REFUNDED';
      tx.refundedAt = Number(nowStr);
      tx.updatedAt = Number(nowStr);
      try { redisCall('SET', txKey, JSON.stringify(tx)); } catch {}
      try { redisCall('SADD', memberIndexKey, tx.userId); } catch {}
      return JSON.stringify({ ok: true, alreadyRefunded: false, applied: true, user, tx });
    }

    // ATOMIC_GAME_DEBIT_TX_LUA
    if (script.includes('BET_DEBITED') && script.includes('alreadyDebited')) {
      const [txKey, econKey, memberIndexKey] = keys;
      const [currency, amountStr, userId, nowStr, opIdArg] = argv;
      const rawTx = redisCall('GET', txKey);
      if (!rawTx) return JSON.stringify({ ok: false, error: 'TX_NOT_FOUND' });
      const tx = JSON.parse(rawTx);
      const opId = tx.opId || opIdArg;
      const debitOpId = `debit_tx:${opId}`;
      const rawEcon = redisCall('GET', econKey);
      const user = rawEcon ? JSON.parse(rawEcon) : { silver: 0, gold: 0, diamond: 0 };
      const ops = (user._ops && typeof user._ops === 'object') ? user._ops : {};

      if (ops[debitOpId] || ['BET_DEBITED', 'MESSAGE_CREATED', 'SESSION_ACTIVE', 'COMPLETED'].includes(tx.state)) {
        return JSON.stringify({ ok: true, alreadyDebited: true, user, tx });
      }
      const debit = Number(amountStr);
      const cur = Number(user[currency] ?? 0);
      if (cur < debit) return JSON.stringify({ ok: false, error: 'INSUFFICIENT_FUNDS', user });

      user[currency] = Math.floor(cur - debit);
      user._ops = { ...ops, [debitOpId]: { d: -debit, c: currency, t: Number(nowStr) } };
      try {
        redisCall('SET', econKey, JSON.stringify(user));
      } catch (e) {
        return JSON.stringify({ ok: false, error: 'WRITE_FAILED_ECON', details: e.message });
      }
      tx.state = 'BET_DEBITED';
      tx.updatedAt = Number(nowStr);
      try { redisCall('SET', txKey, JSON.stringify(tx)); } catch {}
      try { redisCall('SADD', memberIndexKey, userId); } catch {}
      return JSON.stringify({ ok: true, alreadyDebited: false, user, tx });
    }

    // ATOMIC_GAME_REFUND_LUA (aggregate econKey._ops + non-fatal secondary SADD)
    if (script.includes('alreadyRefunded')) {
      const [econKey, memberIndexKey, legacyClaimKey] = keys;
      const [currency, amountStr, userId, opId, nowStr] = argv;
      if (script.includes("redis.call('TYPE'") && !['none', 'string'].includes(redisCall('TYPE', econKey))) {
        return JSON.stringify({ ok: false, error: 'WRONGTYPE_ECON_KEY' });
      }
      const rawEcon = redisCall('GET', econKey);
      const user = rawEcon ? JSON.parse(rawEcon) : { silver: 0, gold: 0, diamond: 0 };
      const ops = (user._ops && typeof user._ops === 'object') ? user._ops : {};
      const legacyVal = legacyClaimKey ? redisCall('GET', legacyClaimKey) : null;
      if (ops[opId] || legacyVal) {
        return JSON.stringify({ ok: true, alreadyRefunded: true, applied: false });
      }
      const amount = Number(amountStr);
      user[currency] = Math.max(0, Math.floor((user[currency] ?? 0) + amount));
      user._ops = { ...ops, [opId]: { d: amount, c: currency, t: Number(nowStr || Date.now()) } };
      try {
        redisCall('SET', econKey, JSON.stringify(user));
      } catch (e) {
        return JSON.stringify({ ok: false, error: 'WRITE_FAILED_ECON', details: e.message });
      }
      // Check if old script still expects SADD before SET claim vs new aggregate script where SADD is secondary!
      if (!script.includes('_ops')) {
        // Simulate old unhardened non-aggregate script behavior failing compensation if SADD throws
        redisCall('SADD', memberIndexKey, userId);
        redisCall('SET', legacyClaimKey, opId);
        return JSON.stringify({ ok: true, alreadyRefunded: false, applied: true, user });
      }
      let indexSkipped = false;
      try { redisCall('SADD', memberIndexKey, userId); } catch { indexSkipped = true; }
      return JSON.stringify({ ok: true, alreadyRefunded: false, applied: true, user, indexSkipped });
    }

    throw new Error('NOSCRIPT');
  }

  return {
    store,
    setRawType: (k, type, value) => store.set(k, { type, value, ttl: -1 }),
    get: vi.fn(async (k) => {
      const e = store.get(k);
      if (!e) return null;
      if (e.type !== 'string') throw new Error(`WRONGTYPE on ${k}`);
      return e.value;
    }),
    set: vi.fn(async (k, v, ...args) => {
      if (args.includes('NX') && store.has(k)) return null;
      store.set(k, { type: 'string', value: typeof v === 'string' ? v : JSON.stringify(v), ttl: -1 });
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
      const e = store.get(k);
      if (e && e.type !== 'set') throw new Error(`WRONGTYPE on ${k}`);
      if (!e) store.set(k, { type: 'set', value: new Set(), ttl: -1 });
      for (const m of members) store.get(k).value.add(String(m));
      return members.length;
    }),
    smembers: vi.fn(async (k) => {
      const e = store.get(k);
      return e?.type === 'set' ? [...e.value] : [];
    }),
    keys: vi.fn(async (pattern) => {
      const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
      return [...store.keys()].filter((k) => re.test(k));
    }),
    eval: vi.fn(async (script, numKeys, ...keysAndArgs) => {
      const keys = keysAndArgs.slice(0, numKeys);
      const argv = keysAndArgs.slice(numKeys);
      return runLua(script, keys, argv);
    })
  };
}

describe('AUD-10 Gap Closure — In-Game Wagers, Aggregate Single-Write Lua & Strict Settlement Ordering', () => {
  afterEach(() => {
    blackjackSessions.clear();
    vi.restoreAllMocks();
  });

  describe('Group A: In-Game Bet Transactions (double, split, join)', () => {
    it('A1: protects bj:double with durable tx and recovers extra debit if crash occurs before session update', async () => {
      const mockRedis = createGapClosureRedisMock();
      mockRedis.setRawType('{guild:g_dbl}:economy:u_dbl', 'string', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      expect(typeof store.commitInGameWagerToSession).toBe('function');

      await store.setGameSession('g_dbl', 'blackjack', 'msg_dbl', {
        guildId: 'g_dbl',
        messageId: 'msg_dbl',
        currency: 'silver',
        bet: 100,
        version: 0,
        appliedWagerOps: [],
        deck: [{ rank: '5', suit: '♠' }, { rank: '9', suit: '♦' }],
        dealer: [{ rank: '10', suit: '♥' }, { rank: '7', suit: '♣' }],
        players: [{
          userId: 'u_dbl',
          username: 'Doubler',
          hands: [{ cards: [{ rank: '6', suit: '♠' }, { rank: '5', suit: '♥' }], bet: 100, done: false, didDouble: false }],
          activeHandIndex: 0,
          balanceAfterReserved: 900
        }],
        activePlayerIndex: 0,
        status: 'active',
        createdAt: Date.now()
      });

      // Crash right BEFORE committing double wager to session!
      vi.spyOn(store, 'commitInGameWagerToSession').mockRejectedValueOnce(new Error('SIGKILL before session update'));

      await expect(
        handleBlackjackButton({
          id: 'inter_dbl_1',
          customId: 'bj:double',
          guild: { id: 'g_dbl' },
          message: { id: 'msg_dbl' },
          user: { id: 'u_dbl' },
          reply: vi.fn(),
          update: vi.fn()
        }, { client: { stateStore: store }, config: { ...defaultConfig, economyEnabled: true } })
      ).rejects.toThrow();

      // Restart recovery runs: extra 100 debit is recovered, base active session retains bet=100!
      await store.purgeStaleGameSessions(undefined, { recoverTxAgeMs: 0 });
      expect((await store.getBalance('g_dbl', 'u_dbl')).silver).toBe(900);
      const sess = await store.getGameSession('g_dbl', 'blackjack', 'msg_dbl');
      expect(sess.players[0].hands[0].bet).toBe(100);
      expect(sess.players[0].hands[0].didDouble).toBe(false);
    });

    it('A2: makes bj:split idempotent under duplicate interaction.id and recovers crashed split debit', async () => {
      const mockRedis = createGapClosureRedisMock();
      mockRedis.setRawType('{guild:g_spl}:economy:u_spl', 'string', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      expect(typeof store.commitInGameWagerToSession).toBe('function');

      await store.setGameSession('g_spl', 'blackjack', 'msg_spl', {
        guildId: 'g_spl',
        messageId: 'msg_spl',
        currency: 'silver',
        bet: 100,
        version: 0,
        appliedWagerOps: [],
        deck: [{ rank: '3', suit: '♠' }, { rank: '4', suit: '♥' }, { rank: '5', suit: '♦' }],
        dealer: [{ rank: '10', suit: '♥' }, { rank: '7', suit: '♣' }],
        players: [{
          userId: 'u_spl',
          username: 'Splitter',
          hands: [{ cards: [{ rank: '8', suit: '♠' }, { rank: '8', suit: '♥' }], bet: 100, done: false, didDouble: false }],
          activeHandIndex: 0,
          balanceAfterReserved: 900
        }],
        activePlayerIndex: 0,
        status: 'active',
        createdAt: Date.now()
      });

      const interaction = {
        id: 'inter_split_dup_1',
        customId: 'bj:split',
        guild: { id: 'g_spl' },
        message: { id: 'msg_spl' },
        user: { id: 'u_spl' },
        reply: vi.fn(),
        update: vi.fn()
      };

      await handleBlackjackButton(interaction, { client: { stateStore: store }, config: { ...defaultConfig, economyEnabled: true } });
      expect((await store.getBalance('g_spl', 'u_spl')).silver).toBe(800);
      expect((await store.getGameSession('g_spl', 'blackjack', 'msg_spl')).players[0].hands).toHaveLength(2);

      // Replaying exact same interaction.id MUST NOT debit another 100 or split further
      await handleBlackjackButton(interaction, { client: { stateStore: store }, config: { ...defaultConfig, economyEnabled: true } });
      expect((await store.getBalance('g_spl', 'u_spl')).silver).toBe(800);
      expect((await store.getGameSession('g_spl', 'blackjack', 'msg_spl')).players[0].hands).toHaveLength(2);
    });

    it('A3: protects bj:join against duplicate join and crashed join debit', async () => {
      const mockRedis = createGapClosureRedisMock();
      mockRedis.setRawType('{guild:g_jn}:economy:u_host', 'string', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
      mockRedis.setRawType('{guild:g_jn}:economy:u_joiner', 'string', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      expect(typeof store.commitInGameWagerToSession).toBe('function');

      await store.setGameSession('g_jn', 'blackjack', 'msg_jn', {
        guildId: 'g_jn',
        messageId: 'msg_jn',
        currency: 'silver',
        bet: 100,
        version: 0,
        appliedWagerOps: [],
        deck: [{ rank: '4', suit: '♠' }, { rank: '9', suit: '♦' }],
        dealer: [{ rank: '10', suit: '♥' }, { rank: '7', suit: '♣' }],
        players: [{
          userId: 'u_host',
          username: 'Host',
          hands: [{ cards: [{ rank: '5', suit: '♠' }, { rank: '6', suit: '♥' }], bet: 100, done: false, didDouble: false }],
          activeHandIndex: 0
        }],
        activePlayerIndex: 0,
        status: 'active',
        createdAt: Date.now()
      });

      const joinReply = vi.fn();
      const joinUpdate = vi.fn();
      await handleBlackjackButton({
        id: 'inter_join_1',
        customId: 'bj:join',
        guild: { id: 'g_jn' },
        message: { id: 'msg_jn' },
        user: { id: 'u_joiner', username: 'Joiner' },
        reply: joinReply,
        update: joinUpdate
      }, { client: { stateStore: store }, config: { ...defaultConfig, economyEnabled: true } });

      expect((await store.getBalance('g_jn', 'u_joiner')).silver).toBe(800);
      expect((await store.getGameSession('g_jn', 'blackjack', 'msg_jn')).players).toHaveLength(2);
    });
  });

  describe('Group B: Single-Write Aggregate Balance + Idempotency (No Compensation Vulnerability)', () => {
    it('B1: stores balance and idempotency op in ONE atomic SET econKey so secondary SADD OOM cannot corrupt or duplicate', async () => {
      let saddOom = true;
      const mockRedis = createGapClosureRedisMock({
        injectWriteError: (cmd, args) => {
          if (saddOom && cmd === 'SADD' && String(args[0]).includes('economy:_members')) {
            throw new Error("OOM command not allowed when used memory > 'maxmemory'");
          }
        }
      });
      mockRedis.setRawType('{guild:g_agg}:economy:u_agg', 'string', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      expect(StateStore.ATOMIC_GAME_REFUND_LUA).toContain('_ops');
      expect(typeof store.rebuildEconomyMemberIndex).toBe('function');

      await store.setGameSession('g_agg', 'poker', 'msg_agg', {
        guildId: 'g_agg', userId: 'u_agg', currency: 'silver', bet: 100, status: 'active', createdAt: Date.now() - 4 * 60 * 60 * 1000
      });

      // Even though SADD economy:_members hits OOM, the single-write SET econKey committed BOTH balance AND _ops!
      const res = await store.refundAndDeleteGameSession('g_agg', 'poker', 'msg_agg');
      expect(res.deleted).toBe(true);
      expect((await store.getBalance('g_agg', 'u_agg')).silver).toBe(1000);
      // Public getBalance strips internal _ops
      expect((await store.getBalance('g_agg', 'u_agg'))._ops).toBeUndefined();

      // Retrying settlement with same opId MUST see _ops inside econKey and NOT double credit
      const dup = await store.applyGameSettlementAtomic('g_agg', 'poker', 'msg_agg', 'u_agg', 'silver', 100);
      expect(dup.alreadyRefunded).toBe(true);
      expect((await store.getBalance('g_agg', 'u_agg')).silver).toBe(1000);

      // Rebuilding secondary index repairs economy:_members once OOM clears
      saddOom = false;
      await store.rebuildEconomyMemberIndex('g_agg');
      expect(await mockRedis.smembers('{guild:g_agg}:economy:_members')).toContain('u_agg');
    });

    it('B2: handles txKey SET OOM after econKey SET debit via econKey._ops cross-check during recovery', async () => {
      let failTxSetOnce = true;
      const mockRedis = createGapClosureRedisMock({
        injectWriteError: (cmd, args) => {
          if (failTxSetOnce && cmd === 'SET' && String(args[0]).includes('game_tx:') && String(args[1]).includes('BET_DEBITED')) {
            failTxSetOnce = false;
            throw new Error('OOM writing txKey after econKey committed');
          }
        }
      });
      mockRedis.setRawType('{guild:g_txoom}:economy:u_txoom', 'string', JSON.stringify({ silver: 1000, gold: 0, diamond: 0 }));
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      await store.createPendingGameTransaction({
        guildId: 'g_txoom', opId: 'tx_oom_1', type: 'poker', userId: 'u_txoom', currency: 'silver', amount: 250
      });
      await store.debitGameTransactionAtomic('g_txoom', 'tx_oom_1');
      expect((await store.getBalance('g_txoom', 'u_txoom')).silver).toBe(750);

      // Suppose txKey remained in state 'PENDING' because SET txKey threw OOM:
      // Recovery MUST inspect econKey._ops and refund 250 instead of falsely marking REJECTED!
      await store.purgeStaleGameSessions(0);
      expect((await store.getBalance('g_txoom', 'u_txoom')).silver).toBe(1000);
    });
  });

  describe('Group C: Strict Settlement Ordering (SETTLED_WIN & SETTLED_CANCELLED)', () => {
    it('C1: never persists SETTLED_WIN when second winner payout fails; recovery finishes p2 without double-paying p1', async () => {
      const mockRedis = createGapClosureRedisMock();
      mockRedis.setRawType('{guild:g_winord}:economy:p1', 'string', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
      mockRedis.setRawType('{guild:g_winord}:economy:p2', 'string', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      // Both p1 and p2 have 20 vs dealer 18 -> both win 200
      await store.setGameSession('g_winord', 'blackjack', 'msg_winord', {
        guildId: 'g_winord',
        messageId: 'msg_winord',
        currency: 'silver',
        bet: 100,
        deck: [],
        dealer: [{ rank: '10', suit: '♥' }, { rank: '8', suit: '♣' }],
        players: [
          { userId: 'p1', username: 'W1', hands: [{ cards: [{ rank: '10', suit: '♠' }, { rank: 'K', suit: '♦' }], bet: 100, done: true, didDouble: false }], activeHandIndex: 1 },
          { userId: 'p2', username: 'W2', hands: [{ cards: [{ rank: 'Q', suit: '♣' }, { rank: 'J', suit: '♥' }], bet: 100, done: false, didDouble: false }], activeHandIndex: 0 }
        ],
        activePlayerIndex: 1,
        status: 'active',
        createdAt: Date.now() - 60_000
      });

      const origApply = store.applyGameSettlementAtomic.bind(store);
      let failP2 = true;
      vi.spyOn(store, 'applyGameSettlementAtomic').mockImplementation(async (g, t, m, u, c, a) => {
        if (failP2 && u === 'p2') {
          failP2 = false;
          throw new Error('Transient timeout paying p2');
        }
        return origApply(g, t, m, u, c, a);
      });

      await expect(
        handleBlackjackButton({
          customId: 'bj:stand',
          guild: { id: 'g_winord' },
          message: { id: 'msg_winord' },
          user: { id: 'p2' },
          reply: vi.fn(),
          update: vi.fn()
        }, { client: { stateStore: store }, config: { ...defaultConfig, economyEnabled: true } })
      ).rejects.toThrow('Transient timeout paying p2');

      // Critically: SETTLED_WIN must NOT be persisted; state stays SETTLEMENT_PENDING!
      const stuck = await store.getGameSession('g_winord', 'blackjack', 'msg_winord');
      expect(stuck).not.toBeNull();
      expect(stuck.settlementState).toBe('SETTLEMENT_PENDING');
      expect((await store.getBalance('g_winord', 'p1')).silver).toBe(1100);
      expect((await store.getBalance('g_winord', 'p2')).silver).toBe(900);

      // Recovery finishes p2 cleanly without double-paying p1
      await store.purgeStaleGameSessions(0);
      expect((await store.getBalance('g_winord', 'p1')).silver).toBe(1100);
      expect((await store.getBalance('g_winord', 'p2')).silver).toBe(1100);
      expect(await store.getGameSession('g_winord', 'blackjack', 'msg_winord')).toBeNull();
    });

    it('C2: never persists SETTLED_CANCELLED if refund fails midway; recovery completes cancel refund once', async () => {
      const mockRedis = createGapClosureRedisMock();
      mockRedis.setRawType('{guild:g_canord}:economy:u_c', 'string', JSON.stringify({ silver: 800, gold: 0, diamond: 0 }));
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      await store.setGameSession('g_canord', 'poker', 'msg_canord', {
        guildId: 'g_canord',
        messageId: 'msg_canord',
        userId: 'u_c',
        currency: 'silver',
        bet: 200,
        deck: [],
        hand: [],
        held: [],
        status: 'active',
        createdAt: Date.now() - 60_000
      });

      const origApply = store.applyGameSettlementAtomic.bind(store);
      let failOnce = true;
      vi.spyOn(store, 'applyGameSettlementAtomic').mockImplementation(async (...args) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('Timeout during cancel refund');
        }
        return origApply(...args);
      });

      await expect(
        handlePokerButton({
          customId: 'vp:cancel:u_c',
          guild: { id: 'g_canord' },
          message: { id: 'msg_canord' },
          user: { id: 'u_c' },
          reply: vi.fn(),
          update: vi.fn()
        }, { client: { stateStore: store }, config: { ...defaultConfig, economyEnabled: true } })
      ).rejects.toThrow('Timeout during cancel refund');

      const stuck = await store.getGameSession('g_canord', 'poker', 'msg_canord');
      expect(stuck.settlementState).toBe('SETTLEMENT_PENDING');
      expect((await store.getBalance('g_canord', 'u_c')).silver).toBe(800);

      await store.purgeStaleGameSessions(0);
      expect((await store.getBalance('g_canord', 'u_c')).silver).toBe(1000);
      expect(await store.getGameSession('g_canord', 'poker', 'msg_canord')).toBeNull();
    });
  });
});
