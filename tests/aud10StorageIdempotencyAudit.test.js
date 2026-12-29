import { describe, it, expect, vi, afterEach } from 'vitest';
import { StateStore } from '../src/stateStore.js';
import { defaultConfig } from '../src/configDefaults.js';
import { handleEconomy } from '../src/bot/commands/handlers/economy.js';
import { blackjackSessions } from '../src/bot/games.js';

/**
 * High-fidelity simulated Redis + Lua server supporting:
 * - Hash-tagged per-user aggregate `{guild:id}:economy:{userId}`
 * - Old Schema v1 guild blob `guild:{id}` & Schema v2 `guild:{id}:economy:{userId}`
 * - Lua scripts: PRUNE_COMPLETED_ECON_OPS_LUA, ATOMIC_GAME_REFUND_LUA,
 *   ATOMIC_GAME_DEBIT_TX_LUA, ATOMIC_REFUND_TX_LUA, ATOMIC_ACTIVATE_GAME_SESSION_LUA,
 *   ATOMIC_IN_GAME_WAGER_SESSION_LUA, DEBIT_LUA, ADJUST_LUA, SET_LUA,
 *   TRANSFER_LUA, CLAIM_DAILY_LUA, CAD_LUA
 */
function createAuditRedisMock({
  injectDelayOnCommand = null
} = {}) {
  const store = new Map();
  const getType = (k) => store.get(k)?.type ?? 'none';

  const syncCall = (op, ...args) => {
    const cmd = String(op).toUpperCase();
    if (cmd === 'TYPE') return getType(args[0]);
    if (cmd === 'GET') {
      const e = store.get(args[0]);
      if (!e) return null;
      if (e.type !== 'string') throw new Error(`WRONGTYPE on ${args[0]}`);
      return e.value;
    }
    if (cmd === 'SET') {
      const [k, v, ...rest] = args;
      if (rest.includes('NX') && store.has(k)) return null;
      store.set(k, { type: 'string', value: String(v), ttl: -1 });
      return 'OK';
    }
    if (cmd === 'DEL') return store.delete(args[0]) ? 1 : 0;
    if (cmd === 'SADD') {
      const [k, ...members] = args;
      const e = store.get(k);
      if (e && e.type !== 'set') throw new Error(`WRONGTYPE on ${k}`);
      if (!e) store.set(k, { type: 'set', value: new Set(), ttl: -1 });
      for (const m of members) store.get(k).value.add(String(m));
      return members.length;
    }
    throw new Error(`Unsupported mock Lua cmd: ${cmd}`);
  };

  function runLua(script, keys, argv) {
    // CAD_LUA / lock release
    if (script.includes('return redis.call("del"')) {
      if (syncCall('GET', keys[0]) === argv[0]) return syncCall('DEL', keys[0]);
      return 0;
    }

    // PRUNE_COMPLETED_ECON_OPS_LUA
    if (script.includes('WRONGTYPE_ECON_KEY') && script.includes('protectedCount')) {
      const [econKey] = keys;
      const cutoffMs = Number(argv[0]);
      const protectedCount = Number(argv[1] || 0);
      const protectedSet = new Set(argv.slice(2, 2 + protectedCount).map(String));
      const raw = syncCall('GET', econKey);
      if (!raw) return JSON.stringify({ ok: true, pruned: 0, retained: 0 });
      const user = JSON.parse(raw);
      if (!user?._ops || typeof user._ops !== 'table' && typeof user._ops !== 'object') {
        return JSON.stringify({ ok: true, pruned: 0, retained: 0 });
      }
      const nextOps = {};
      let pruned = 0;
      let retained = 0;
      for (const [k, v] of Object.entries(user._ops)) {
        const ts = Number(v?.t ?? 0);
        if (protectedSet.has(String(k)) || ts > cutoffMs) {
          nextOps[k] = v;
          retained++;
        } else {
          pruned++;
        }
      }
      if (pruned > 0) {
        if (retained === 0) delete user._ops;
        else user._ops = nextOps;
        syncCall('SET', econKey, JSON.stringify(user));
      }
      return JSON.stringify({ ok: true, pruned, retained });
    }

    // ATOMIC_GAME_DEBIT_TX_LUA
    if (script.includes('BET_DEBITED') && script.includes('alreadyDebited')) {
      const [txKey, econKey, memberIndexKey] = keys;
      const [currency, amountStr, userId, nowStr, opIdArg] = argv;
      const rawTx = syncCall('GET', txKey);
      if (!rawTx) return JSON.stringify({ ok: false, error: 'TX_NOT_FOUND' });
      const tx = JSON.parse(rawTx);
      const opId = tx.opId || opIdArg;
      const debitOpId = `debit_tx:${opId}`;
      const rawEcon = syncCall('GET', econKey);
      const user = rawEcon ? JSON.parse(rawEcon) : { silver: 0, gold: 0, diamond: 0 };
      const ops = (user._ops && typeof user._ops === 'object') ? user._ops : {};
      if (ops[debitOpId] || ['BET_DEBITED', 'MESSAGE_CREATED', 'SESSION_ACTIVE', 'COMPLETED'].includes(tx.state)) {
        return JSON.stringify({ ok: true, alreadyDebited: true, user, tx });
      }
      if (tx.state !== 'PENDING') return JSON.stringify({ ok: false, error: 'INVALID_TX_STATE', state: tx.state });
      const debit = Number(amountStr);
      const cur = Number(user[currency] ?? 0);
      if (cur < debit) return JSON.stringify({ ok: false, error: 'INSUFFICIENT_FUNDS', user });
      user[currency] = Math.floor(cur - debit);
      user._ops = { ...ops, [debitOpId]: { d: -debit, c: currency, t: Number(nowStr) } };
      syncCall('SET', econKey, JSON.stringify(user));
      tx.state = 'BET_DEBITED';
      tx.updatedAt = Number(nowStr);
      syncCall('SET', txKey, JSON.stringify(tx));
      syncCall('SADD', memberIndexKey, userId);
      return JSON.stringify({ ok: true, alreadyDebited: false, user, tx });
    }

    // ATOMIC_ACTIVATE_GAME_SESSION_LUA
    if (script.includes('GAME_SESSION_KEY_EXISTS') && script.includes('SESSION_ACTIVE')) {
      const [txKey, sessionKey] = keys;
      const [sessJson, msgId, nowStr] = argv;
      const tx = JSON.parse(syncCall('GET', txKey));
      if (tx.state === 'SESSION_ACTIVE') return JSON.stringify({ ok: true, alreadyActive: true, tx });
      syncCall('SET', sessionKey, sessJson);
      tx.state = 'SESSION_ACTIVE';
      tx.messageId = msgId;
      tx.updatedAt = Number(nowStr);
      syncCall('SET', txKey, JSON.stringify(tx));
      return JSON.stringify({ ok: true, alreadyActive: false, tx });
    }

    // ATOMIC_REFUND_TX_LUA
    if (script.includes('OWNED_BY_SESSION') && script.includes('rejectedPending')) {
      const [txKey, econKey, memberIndexKey] = keys;
      const [nowStr, opIdArg] = argv;
      const rawTx = syncCall('GET', txKey);
      if (!rawTx) return JSON.stringify({ ok: false, error: 'TX_NOT_FOUND' });
      const tx = JSON.parse(rawTx);
      const opId = tx.opId || opIdArg;
      const rawEcon = syncCall('GET', econKey);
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
        syncCall('SET', txKey, JSON.stringify(tx));
        return JSON.stringify({ ok: true, alreadyRefunded: false, applied: false, rejectedPending: true, tx });
      }
      user[tx.currency] = Math.max(0, Math.floor((user[tx.currency] ?? 0) + tx.amount));
      user._ops = { ...ops, [refundOpId]: { d: tx.amount, c: tx.currency, t: Number(nowStr) } };
      syncCall('SET', econKey, JSON.stringify(user));
      tx.state = 'REFUNDED';
      tx.refundedAt = Number(nowStr);
      tx.updatedAt = Number(nowStr);
      syncCall('SET', txKey, JSON.stringify(tx));
      syncCall('SADD', memberIndexKey, tx.userId);
      return JSON.stringify({ ok: true, alreadyRefunded: false, applied: true, user, tx });
    }

    // ATOMIC_GAME_REFUND_LUA
    if (script.includes('alreadyRefunded')) {
      const [econKey, memberIndexKey, claimKey] = keys;
      const [currency, amountStr, userId, opId, nowStr] = argv;
      const legacyClaim = claimKey ? syncCall('GET', claimKey) : null;
      if (legacyClaim) return JSON.stringify({ ok: true, alreadyRefunded: true, applied: false });
      const raw = syncCall('GET', econKey);
      const user = raw ? JSON.parse(raw) : { silver: 0, gold: 0, diamond: 0 };
      const ops = (user._ops && typeof user._ops === 'object') ? user._ops : {};
      if (opId && ops[opId]) return JSON.stringify({ ok: true, alreadyRefunded: true, applied: false });
      const amount = Number(amountStr);
      user[currency] = Math.max(0, Math.floor((user[currency] ?? 0) + amount));
      user._ops = { ...ops, ...(opId ? { [opId]: { d: amount, c: currency, t: Number(nowStr || Date.now()) } } : {}) };
      syncCall('SET', econKey, JSON.stringify(user));
      try { syncCall('SADD', memberIndexKey, userId); } catch {}
      return JSON.stringify({ ok: true, alreadyRefunded: false, applied: true, user });
    }

    // DEBIT_LUA
    if (script.includes('current < debit') && script.includes('KEYS[1]')) {
      const [econKey, memberIndexKey] = keys;
      const [currency, debitStr, userId] = argv;
      const raw = syncCall('GET', econKey);
      const user = raw ? JSON.parse(raw) : { silver: 0, gold: 0, diamond: 0 };
      const debit = Number(debitStr);
      if ((user[currency] ?? 0) < debit) return JSON.stringify({ ok: false, user });
      user[currency] = Math.max(0, Math.floor((user[currency] ?? 0) - debit));
      syncCall('SET', econKey, JSON.stringify(user));
      syncCall('SADD', memberIndexKey, userId);
      return JSON.stringify({ ok: true, user });
    }

    // ADJUST_LUA
    if (script.includes('math.floor(current + amount)') && keys.length === 2) {
      const [econKey, memberIndexKey] = keys;
      const [currency, amtStr, userId] = argv;
      const raw = syncCall('GET', econKey);
      const user = raw ? JSON.parse(raw) : { silver: 0, gold: 0, diamond: 0 };
      user[currency] = Math.max(0, Math.floor((user[currency] ?? 0) + Number(amtStr)));
      const updated = JSON.stringify(user);
      syncCall('SET', econKey, updated);
      syncCall('SADD', memberIndexKey, userId);
      return updated;
    }

    // SET_LUA
    if (script.includes('math.floor(amount)') && script.includes('user[currency] = math.max(0')) {
      const [econKey, memberIndexKey] = keys;
      const [currency, amtStr, userId] = argv;
      const raw = syncCall('GET', econKey);
      const user = raw ? JSON.parse(raw) : { silver: 0, gold: 0, diamond: 0 };
      user[currency] = Math.max(0, Math.floor(Number(amtStr)));
      const updated = JSON.stringify(user);
      syncCall('SET', econKey, updated);
      syncCall('SADD', memberIndexKey, userId);
      return updated;
    }

    // TRANSFER_LUA
    if (script.includes('INSUFFICIENT_FUNDS') && script.includes('fromBalance')) {
      const [fromKey, toKey, memberIndexKey] = keys;
      const [currency, amtStr, fromId, toId] = argv;
      const amt = Number(amtStr);
      const userFrom = syncCall('GET', fromKey) ? JSON.parse(syncCall('GET', fromKey)) : { silver: 0, gold: 0, diamond: 0 };
      const userTo = syncCall('GET', toKey) ? JSON.parse(syncCall('GET', toKey)) : { silver: 0, gold: 0, diamond: 0 };
      if ((userFrom[currency] ?? 0) < amt) return JSON.stringify({ ok: false, error: 'INSUFFICIENT_FUNDS', balance: userFrom });
      userFrom[currency] = Math.max(0, Math.floor((userFrom[currency] ?? 0) - amt));
      userTo[currency] = Math.max(0, Math.floor((userTo[currency] ?? 0) + amt));
      syncCall('SET', fromKey, JSON.stringify(userFrom));
      syncCall('SET', toKey, JSON.stringify(userTo));
      syncCall('SADD', memberIndexKey, fromId);
      syncCall('SADD', memberIndexKey, toId);
      return JSON.stringify({ ok: true, fromBalance: userFrom, toBalance: userTo });
    }

    // CLAIM_DAILY_LUA
    if (script.includes('lastDailyDay') && script.includes('claimed = true')) {
      const [econKey, memberIndexKey] = keys;
      const [todayStr, nowStr, sStr, gStr, dStr, userId] = argv;
      const raw = syncCall('GET', econKey);
      const user = raw ? JSON.parse(raw) : { silver: 0, gold: 0, diamond: 0 };
      if (user.lastDailyDay === Number(todayStr)) return JSON.stringify({ claimed: false, user });
      user.silver = (user.silver ?? 0) + Number(sStr);
      user.gold = (user.gold ?? 0) + Number(gStr);
      user.diamond = (user.diamond ?? 0) + Number(dStr);
      user.lastDailyAt = Number(nowStr);
      user.lastDailyDay = Number(todayStr);
      syncCall('SET', econKey, JSON.stringify(user));
      syncCall('SADD', memberIndexKey, userId);
      return JSON.stringify({ claimed: true, user });
    }

    throw new Error('NOSCRIPT');
  }

  return {
    store,
    setRaw: (k, objOrStr, type = 'string') => {
      if (type === 'set') {
        store.set(k, { type: 'set', value: new Set(objOrStr), ttl: -1 });
      } else {
        store.set(k, { type: 'string', value: typeof objOrStr === 'string' ? objOrStr : JSON.stringify(objOrStr), ttl: -1 });
      }
    },
    get: vi.fn(async (k) => {
      if (injectDelayOnCommand) await injectDelayOnCommand('GET', [k]);
      return syncCall('GET', k);
    }),
    set: vi.fn(async (k, v, ...args) => {
      if (injectDelayOnCommand) await injectDelayOnCommand('SET', [k, v, ...args]);
      return syncCall('SET', k, v, ...args);
    }),
    del: vi.fn(async (k) => syncCall('DEL', k)),
    ttl: vi.fn(async (k) => (store.has(k) ? store.get(k).ttl : -2)),
    expire: vi.fn(async (k, sec) => {
      const e = store.get(k);
      if (!e) return 0;
      e.ttl = Number(sec);
      return 1;
    }),
    sadd: vi.fn(async (k, ...members) => syncCall('SADD', k, ...members)),
    smembers: vi.fn(async (k) => {
      const e = store.get(k);
      return e?.type === 'set' ? [...e.value] : [];
    }),
    keys: vi.fn(async (pattern) => {
      const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
      return [...store.keys()].filter((k) => re.test(k));
    }),
    pipeline: vi.fn(async (cmds) => cmds.map((c) => syncCall(...c))),
    eval: vi.fn(async (script, numKeys, ...keysAndArgs) => {
      const keys = keysAndArgs.slice(0, numKeys);
      const argv = keysAndArgs.slice(numKeys);
      return runLua(script, keys, argv);
    })
  };
}

describe('AUD-10 Final Storage & Idempotency Audit (Tasks 1-3)', () => {
  afterEach(() => {
    blackjackSessions.clear();
    vi.restoreAllMocks();
  });

  describe('TASK 1 — Idempotency Ledger (_ops) Retention', () => {
    it('1.1: never prunes operations referenced by an active session older than 7 days even with 100+ newer ops', async () => {
      const mockRedis = createAuditRedisMock();
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      const tenDaysAgo = Date.now() - 10 * 24 * 60 * 60 * 1000;
      const oldOps = {};
      for (let i = 0; i < 80; i++) {
        oldOps[`settle:poker:old_completed_${i}:u_ret1`] = { d: 10, c: 'silver', t: tenDaysAgo - 5000 - i };
      }
      oldOps['debit_tx:op_active_old'] = { d: -200, c: 'silver', t: tenDaysAgo };

      mockRedis.setRaw('{guild:g_t1}:economy:u_ret1', {
        silver: 800,
        gold: 0,
        diamond: 0,
        _ops: oldOps
      });

      mockRedis.setRaw('{guild:g_t1}:game_tx:op_active_old', {
        opId: 'op_active_old',
        guildId: 'g_t1',
        type: 'poker',
        userId: 'u_ret1',
        currency: 'silver',
        amount: 200,
        state: 'SESSION_ACTIVE',
        messageId: 'msg_active_old',
        createdAt: tenDaysAgo,
        updatedAt: tenDaysAgo
      });

      mockRedis.setRaw('{guild:g_t1}:game:poker:msg_active_old', {
        guildId: 'g_t1',
        opId: 'op_active_old',
        userId: 'u_ret1',
        currency: 'silver',
        bet: 200,
        status: 'active',
        createdAt: tenDaysAgo
      });

      // Prune completed ops older than 7 days
      const pruneRes = await store.pruneCompletedEconomyOps('g_t1', 'u_ret1');
      expect(pruneRes.ok).toBe(true);
      expect(pruneRes.pruned).toBe(80); // 80 completed ops pruned

      // Active session op MUST be retained!
      const rawAfterPrune = JSON.parse(mockRedis.store.get('{guild:g_t1}:economy:u_ret1').value);
      expect(rawAfterPrune._ops['debit_tx:op_active_old']).toBeTruthy();

      // Recovery on restart refunds the 10-day-old abandoned session ONCE
      await store.purgeStaleGameSessions();
      expect((await store.getBalance('g_t1', 'u_ret1')).silver).toBe(1000);
      // Duplicate settlement retry even >7 days later CANNOT double-credit!
      const retry = await store.applyGameSettlementAtomic('g_t1', 'poker', 'msg_active_old', 'u_ret1', 'silver', 200);
      expect(retry.alreadyRefunded).toBe(true);
      expect((await store.getBalance('g_t1', 'u_ret1')).silver).toBe(1000);
    });

    it('1.2: retains pending debit older than 7 days and prevents duplicate debit or duplicate refund', async () => {
      const mockRedis = createAuditRedisMock();
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      const nineDaysAgo = Date.now() - 9 * 24 * 60 * 60 * 1000;
      const oldOps = {};
      for (let i = 0; i < 75; i++) {
        oldOps[`settle:blackjack:hist_${i}:u_pnd`] = { d: 5, c: 'silver', t: nineDaysAgo - i * 1000 };
      }

      mockRedis.setRaw('{guild:g_t1p}:economy:u_pnd', { silver: 1000, gold: 0, diamond: 0, _ops: oldOps });
      await store.createPendingGameTransaction({
        guildId: 'g_t1p', opId: 'op_pnd_old', type: 'poker', userId: 'u_pnd', currency: 'silver', amount: 150
      });
      await store.debitGameTransactionAtomic('g_t1p', 'op_pnd_old');

      // Age the debit op & tx beyond 7 days (simulating bot down for 9 days before recovery)
      const econ = JSON.parse(mockRedis.store.get('{guild:g_t1p}:economy:u_pnd').value);
      econ._ops['debit_tx:op_pnd_old'].t = nineDaysAgo;
      mockRedis.setRaw('{guild:g_t1p}:economy:u_pnd', econ);
      const txObj = JSON.parse(mockRedis.store.get('{guild:g_t1p}:game_tx:op_pnd_old').value);
      txObj.createdAt = nineDaysAgo;
      txObj.updatedAt = nineDaysAgo;
      // Even simulate txKey lagging as PENDING to ensure _ops cross-check catches it!
      txObj.state = 'PENDING';
      mockRedis.setRaw('{guild:g_t1p}:game_tx:op_pnd_old', txObj);

      await store.pruneCompletedEconomyOps('g_t1p', 'u_pnd');
      const econAfterPrune = JSON.parse(mockRedis.store.get('{guild:g_t1p}:economy:u_pnd').value);
      expect(econAfterPrune._ops['debit_tx:op_pnd_old']).toBeTruthy();

      // Debit retry after 7+ days MUST NOT debit a second time!
      const dupDebit = await store.debitGameTransactionAtomic('g_t1p', 'op_pnd_old');
      expect(dupDebit.alreadyDebited).toBe(true);
      expect((await store.getBalance('g_t1p', 'u_pnd')).silver).toBe(850);

      // Recovery refunds the 9-day-old debited tx cleanly once
      await store.purgeStaleGameSessions();
      expect((await store.getBalance('g_t1p', 'u_pnd')).silver).toBe(1000);

      // Simulate bot restarts & refund retry: never refunds twice!
      const dupRefund = await store.refundGameTransactionAtomic('g_t1p', 'op_pnd_old');
      expect(dupRefund.alreadyRefunded).toBe(true);
      expect((await store.getBalance('g_t1p', 'u_pnd')).silver).toBe(1000);
    });

    it('1.3: retains partial multi-player SETTLEMENT_PENDING ops >7 days old across pruning and completes second winner without double-paying first', async () => {
      const mockRedis = createAuditRedisMock();
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60 * 1000;
      const p1Ops = { 'settle:blackjack:msg_partial_old:p1': { d: 200, c: 'silver', t: eightDaysAgo } };
      for (let i = 0; i < 70; i++) {
        p1Ops[`settle:poker:legacy_${i}:p1`] = { d: 10, c: 'silver', t: eightDaysAgo - i * 1000 };
      }

      mockRedis.setRaw('{guild:g_part}:economy:p1', { silver: 1100, gold: 0, diamond: 0, _ops: p1Ops });
      mockRedis.setRaw('{guild:g_part}:economy:p2', { silver: 900, gold: 0, diamond: 0 });
      mockRedis.setRaw('{guild:g_part}:game:blackjack:msg_partial_old', {
        guildId: 'g_part',
        currency: 'silver',
        bet: 100,
        status: 'settlement_pending',
        settlementState: 'SETTLEMENT_PENDING',
        outcomes: [
          { userId: 'p1', payout: 200 },
          { userId: 'p2', payout: 200 }
        ],
        createdAt: eightDaysAgo
      });

      await store.pruneCompletedEconomyOps('g_part', 'p1');
      const p1AfterPrune = JSON.parse(mockRedis.store.get('{guild:g_part}:economy:p1').value);
      expect(p1AfterPrune._ops['settle:blackjack:msg_partial_old:p1']).toBeTruthy();

      // Recovery finishes p2 cleanly while skipping already-paid p1
      await store.purgeStaleGameSessions();
      expect((await store.getBalance('g_part', 'p1')).silver).toBe(1100);
      expect((await store.getBalance('g_part', 'p2')).silver).toBe(1100);
      expect(await store.getGameSession('g_part', 'blackjack', 'msg_partial_old')).toBeNull();
    });

    it('1.4 & 1.5: handles concurrent recovery + ledger cleanup and safely prunes only unreferenced expired ops', async () => {
      const mockRedis = createAuditRedisMock({
        injectDelayOnCommand: async (cmd) => {
          if (cmd === 'SET') await new Promise((r) => setTimeout(r, 2));
        }
      });
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      const tenDaysAgo = Date.now() - 10 * 24 * 60 * 60 * 1000;
      mockRedis.setRaw('{guild:g_conc}:economy:u_c', {
        silver: 900,
        gold: 0,
        diamond: 0,
        _ops: {
          'settle:poker:very_old_done:u_c': { d: 50, c: 'silver', t: tenDaysAgo },
          'settle:poker:msg_conc:u_c': { d: 100, c: 'silver', t: tenDaysAgo }
        }
      });
      mockRedis.setRaw('{guild:g_conc}:game:poker:msg_conc', {
        guildId: 'g_conc',
        userId: 'u_c',
        currency: 'silver',
        bet: 100,
        status: 'active',
        createdAt: tenDaysAgo
      });

      // Run concurrent prune + recovery (msg_conc already has settle op inside _ops -> must not credit twice!)
      await Promise.all([
        store.pruneCompletedEconomyOps('g_conc', 'u_c'),
        store.purgeStaleGameSessions(0)
      ]);

      expect((await store.getBalance('g_conc', 'u_c')).silver).toBe(900); // Already settled in _ops
      expect(await store.getGameSession('g_conc', 'poker', 'msg_conc')).toBeNull();

      // Repeated recovery + cleanup after session deletion never credits and prunes expired completed entries
      await store.pruneCompletedEconomyOps('g_conc', 'u_c');
      await store.purgeStaleGameSessions(0);
      expect((await store.getBalance('g_conc', 'u_c')).silver).toBe(900);
      const rawFinal = JSON.parse(mockRedis.store.get('{guild:g_conc}:economy:u_c').value);
      expect(rawFinal._ops).toBeUndefined(); // Empty _ops removed cleanly (never serialized as [])
    });
  });

  describe('TASK 2 — Economy Storage Migration (Legacy Schema -> Per-User Aggregate)', () => {
    it('2.1 & 2.2: migrates legacy guild blob + legacy scalar key without losing inactive users, idempotently across restarts', async () => {
      const mockRedis = createAuditRedisMock();
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      // Representative old Schema v1 guild blob with active + inactive users + legacy v2 user
      mockRedis.setRaw('guild:g_mig', {
        economy: {
          users: {
            u_active: { silver: 500, gold: 10, diamond: 1, lastDailyAt: 1000, lastDailyDay: 20 },
            u_inactive: { silver: 2500, gold: 5, diamond: 0, lastDailyAt: 0, lastDailyDay: null }
          }
        },
        warnings: {},
        levels: {}
      });
      mockRedis.setRaw('guild:g_mig:economy:u_v2', { silver: 777, gold: 3, diamond: 0 });

      // Never initializes to 0 on first operation for legacy user
      const debitRes = await store.tryDebitBalance('g_mig', 'u_active', 'silver', 100);
      expect(debitRes.ok).toBe(true);
      expect(debitRes.balance.silver).toBe(400);
      expect(debitRes.balance.gold).toBe(10);

      // Inactive user balance & v2 user balance preserved and visible in leaderboard!
      expect((await store.getBalance('g_mig', 'u_inactive')).silver).toBe(2500);
      expect((await store.getBalance('g_mig', 'u_v2')).silver).toBe(777);

      const top = await store.getEconomyLeaderboard('g_mig', 'silver', 10);
      expect(top).toEqual([
        { userId: 'u_inactive', amount: 2500 },
        { userId: 'u_v2', amount: 777 },
        { userId: 'u_active', amount: 400 }
      ]);

      // Legacy blob was moved to backup & deleted; repeated reads/migrations do NOT alter balances
      expect(mockRedis.store.has('guild:g_mig')).toBe(false);
      expect(mockRedis.store.has('guild:g_mig:migrated_backup')).toBe(true);
      await store._migrateGuildBlob('g_mig');
      expect((await store.getBalance('g_mig', 'u_active')).silver).toBe(400);
      expect((await store.getBalance('g_mig', 'u_inactive')).silver).toBe(2500);
    });

    it('2.3: handles partial migration followed by crash/restart without overwriting newer balances', async () => {
      const mockRedis = createAuditRedisMock();
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      // Partial migration left guild blob intact while u_1 already moved to new aggregate and earned +250
      mockRedis.setRaw('guild:g_partmig', {
        economy: {
          users: {
            u_1: { silver: 500, gold: 0, diamond: 0 },
            u_2_inactive: { silver: 1200, gold: 2, diamond: 0 }
          }
        }
      });
      mockRedis.setRaw('{guild:g_partmig}:economy:u_1', {
        silver: 750,
        gold: 0,
        diamond: 0,
        _ops: { 'debit_tx:prev': { d: -100, c: 'silver', t: Date.now() } }
      });

      await store._migrateGuildBlob('g_partmig');

      // u_1's newer balance (750) + _ops MUST NOT be clobbered by old blob (500)!
      expect((await store.getBalance('g_partmig', 'u_1')).silver).toBe(750);
      expect(JSON.parse(mockRedis.store.get('{guild:g_partmig}:economy:u_1').value)._ops['debit_tx:prev']).toBeTruthy();
      // u_2_inactive migrated cleanly
      expect((await store.getBalance('g_partmig', 'u_2_inactive')).silver).toBe(1200);
    });

    it('2.4: handles concurrent migration attempts across two workers without duplicating balances', async () => {
      const mockRedis = createAuditRedisMock({
        injectDelayOnCommand: async (cmd) => {
          if (cmd === 'GET') await new Promise((r) => setTimeout(r, 2));
        }
      });
      const workerA = new StateStore(null, { redis: mockRedis });
      const workerB = new StateStore(null, { redis: mockRedis });
      await Promise.all([workerA.ready, workerB.ready]);

      mockRedis.setRaw('guild:g_cmig:economy:u_cm', { silver: 1000, gold: 5, diamond: 0 });
      mockRedis.setRaw('guild:g_cmig', {
        economy: { users: { u_blob: { silver: 600, gold: 0, diamond: 0 } } }
      });

      const [bA, bB, blA, blB] = await Promise.all([
        workerA.getBalance('g_cmig', 'u_cm'),
        workerB.getBalance('g_cmig', 'u_cm'),
        workerA.getBalance('g_cmig', 'u_blob'),
        workerB.getBalance('g_cmig', 'u_blob')
      ]);

      expect(bA.silver).toBe(1000);
      expect(bB.silver).toBe(1000);
      expect(blA.silver).toBe(600);
      expect(blB.silver).toBe(600);
      expect(mockRedis.store.has('guild:g_cmig:economy:u_cm')).toBe(false);
      expect(mockRedis.store.has('guild:g_cmig')).toBe(false);
    });
  });

  describe('TASK 3 — Economy API Consistency & Zero Metadata Leakage', () => {
    it('routes all balance mutations/reads through unified aggregate and never leaks _ops or _legacy* fields', async () => {
      const mockRedis = createAuditRedisMock();
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      // Seed unmigrated legacy v2 user + aggregate user with _ops & migration metadata
      mockRedis.setRaw('guild:g_api:economy:u_a', { silver: 1000, gold: 10, diamond: 1 });
      mockRedis.setRaw('{guild:g_api}:economy:u_b', {
        silver: 500,
        gold: 0,
        diamond: 0,
        _ops: { 'settle:poker:x:u_b': { d: 50, c: 'silver', t: Date.now() } },
        _legacyHash: 'abc',
        _legacySnapshot: { silver: 450, gold: 0, diamond: 0 }
      });

      const balA = await store.getBalance('g_api', 'u_a');
      const balB = await store.getBalance('g_api', 'u_b');
      expect(balA._ops).toBeUndefined();
      expect(balA._legacyHash).toBeUndefined();
      expect(balA._legacySnapshot).toBeUndefined();
      expect(balB._ops).toBeUndefined();
      expect(balB._legacyHash).toBeUndefined();
      expect(balB._legacySnapshot).toBeUndefined();

      const txRes = await store.transferBalance('g_api', 'u_a', 'u_b', 'silver', 200);
      expect(txRes.ok).toBe(true);
      expect(txRes.fromBalance.silver).toBe(800);
      expect(txRes.toBalance.silver).toBe(700);
      expect(txRes.fromBalance._ops).toBeUndefined();
      expect(txRes.toBalance._ops).toBeUndefined();
      expect(txRes.toBalance._legacyHash).toBeUndefined();

      const dailyRes = await store.claimDaily('g_api', 'u_b', { silver: 100, gold: 1, diamond: 0 });
      expect(dailyRes.claimed).toBe(true);
      expect(dailyRes.balance.silver).toBe(800);
      expect(dailyRes.balance._ops).toBeUndefined();
      expect(dailyRes.balance._legacyHash).toBeUndefined();

      const debRes = await store.tryDebitBalance('g_api', 'u_b', 'silver', 50);
      expect(debRes.ok).toBe(true);
      expect(debRes.balance.silver).toBe(750);
      expect(debRes.balance._ops).toBeUndefined();

      const adjRes = await store.adjustBalance('g_api', 'u_b', 'silver', 25);
      expect(adjRes.silver).toBe(775);
      expect(adjRes._ops).toBeUndefined();

      const setRes = await store.setBalance('g_api', 'u_b', 'silver', 790);
      expect(setRes.silver).toBe(790);
      expect(setRes._ops).toBeUndefined();

      // Verify _ops was PRESERVED in storage across all non-game Economy operations!
      const storedB = JSON.parse(mockRedis.store.get('{guild:g_api}:economy:u_b').value);
      expect(storedB._ops['settle:poker:x:u_b']).toBeTruthy();

      // Verify Discord /balance, /daily, /economyleaderboard, and admin /ecoadd work cleanly against unified store
      const replies = [];
      const testGuild = { id: 'g_api', members: { fetch: async () => null } };
      await handleEconomy({
        command: { type: 'balance' },
        isInteraction: true,
        source: { options: { getUser: () => ({ id: 'u_b', username: 'UserB', displayAvatarURL: () => '' }) } },
        client: { stateStore: store },
        guild: testGuild,
        user: { id: 'u_b', username: 'UserB' },
        args: '',
        config: { ...defaultConfig, economyEnabled: true },
        reply: async (p) => replies.push(p)
      });
      await handleEconomy({
        command: { type: 'economyleaderboard' },
        isInteraction: true,
        source: { options: { getString: () => 'silver' } },
        client: { stateStore: store, users: { fetch: async (id) => ({ id, username: id }) } },
        guild: testGuild,
        user: { id: 'u_b', username: 'UserB' },
        args: '',
        config: { ...defaultConfig, economyEnabled: true },
        reply: async (p) => replies.push(p)
      });
      expect(JSON.stringify(replies)).toContain('790');
      expect(JSON.stringify(replies)).not.toContain('_ops');
      expect(JSON.stringify(replies)).not.toContain('_legacyHash');
    });
  });
});
