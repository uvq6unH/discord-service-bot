import { describe, it, expect, vi, afterEach } from 'vitest';
import { StateStore } from '../src/stateStore.js';
import { startEconomyGcScheduler } from '../src/bot.js';

/**
 * High-fidelity Redis + Lua VM mock implementing:
 * - Single-command atomic MSET across same-slot `{guild:id}:*` keys
 * - Explicit TYPE checking
 * - No auto-rollback on errors mid-Lua
 * - Injection hooks for OOM, timeouts, partial errors, WRONGTYPE
 */
function createFinalValidationRedisMock({
  injectError = null
} = {}) {
  const store = new Map();
  const getType = (k) => store.get(k)?.type ?? 'none';

  const syncCall = (op, ...args) => {
    const cmd = String(op).toUpperCase();
    if (injectError) injectError(cmd, args);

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
      let ttl = -1;
      const exIdx = rest.indexOf('EX');
      if (exIdx !== -1 && rest[exIdx + 1] !== undefined) ttl = Number(rest[exIdx + 1]);
      store.set(k, { type: 'string', value: String(v), ttl });
      return 'OK';
    }
    if (cmd === 'MSET') {
      // Atomic all-or-nothing multi-key write in same hash-slot
      if (args.length % 2 !== 0) throw new Error('ERR wrong number of arguments for MSET');
      for (let i = 0; i < args.length; i += 2) {
        store.set(args[i], { type: 'string', value: String(args[i + 1]), ttl: -1 });
      }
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
    throw new Error(`Unsupported mock cmd: ${cmd}`);
  };

  function runLua(script, keys, argv) {
    // CAD_LUA
    if (script.includes('return redis.call("del"')) {
      if (syncCall('GET', keys[0]) === argv[0]) return syncCall('DEL', keys[0]);
      return 0;
    }

    // PRUNE_COMPLETED_ECON_OPS_LUA
    if (script.includes('WRONGTYPE_ECON_KEY') && script.includes('protectedCount')) {
      const [econKey] = keys;
      if (!['none', 'string'].includes(syncCall('TYPE', econKey))) {
        return JSON.stringify({ ok: false, error: 'WRONGTYPE_ECON_KEY' });
      }
      const cutoffMs = Number(argv[0]);
      const protectedCount = Number(argv[1] || 0);
      const protectedSet = new Set(argv.slice(2, 2 + protectedCount).map(String));
      const raw = syncCall('GET', econKey);
      if (!raw) return JSON.stringify({ ok: true, pruned: 0, retained: 0 });
      const user = JSON.parse(raw);
      if (!user?._ops || typeof user._ops !== 'object') {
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

    // TRANSFER_LUA (atomic MSET + durable idempotency)
    if (script.includes('INSUFFICIENT_FUNDS') && script.includes('fromBalance')) {
      const [fromKey, toKey, memberIndexKey] = keys;
      const [currency, amtStr, fromId, toId, opIdArg, nowStr] = argv;

      if (!script.includes('MSET')) {
        // Expose legacy two-SET behavior when MSET has not yet been implemented
        throw new Error('LEGACY_TWO_SET_TRANSFER_LUA');
      }

      if (!['none', 'string'].includes(syncCall('TYPE', fromKey)) ||
          !['none', 'string'].includes(syncCall('TYPE', toKey))) {
        return JSON.stringify({ ok: false, error: 'WRONGTYPE_ECON_KEY' });
      }
      if (!['none', 'set'].includes(syncCall('TYPE', memberIndexKey))) {
        return JSON.stringify({ ok: false, error: 'WRONGTYPE_INDEX_KEY' });
      }

      const amt = Number(amtStr);
      if (!Number.isInteger(amt) || amt <= 0) {
        return JSON.stringify({ ok: false, error: 'INVALID_AMOUNT' });
      }

      const rawFrom = syncCall('GET', fromKey);
      const rawTo = syncCall('GET', toKey);
      const userFrom = rawFrom ? JSON.parse(rawFrom) : { silver: 0, gold: 0, diamond: 0 };
      const userTo = rawTo ? JSON.parse(rawTo) : { silver: 0, gold: 0, diamond: 0 };

      const opId = opIdArg || '';
      const outKey = opId ? `tx_out:${opId}` : '';
      const inKey = opId ? `tx_in:${opId}` : '';
      const fromOps = (userFrom._ops && typeof userFrom._ops === 'object') ? userFrom._ops : {};
      const toOps = (userTo._ops && typeof userTo._ops === 'object') ? userTo._ops : {};

      if (opId && fromOps[outKey] && toOps[inKey]) {
        return JSON.stringify({ ok: true, alreadyApplied: true, fromBalance: userFrom, toBalance: userTo });
      }
      if (opId && (Boolean(fromOps[outKey]) !== Boolean(toOps[inKey]))) {
        return JSON.stringify({ ok: false, error: 'PARTIAL_TRANSFER_DETECTED' });
      }

      const curFrom = Number(userFrom[currency] ?? 0);
      if (curFrom < amt) {
        return JSON.stringify({ ok: false, error: 'INSUFFICIENT_FUNDS', balance: userFrom });
      }

      userFrom[currency] = Math.floor(curFrom - amt);
      userTo[currency] = Math.floor(Number(userTo[currency] ?? 0) + amt);
      const nowMs = Number(nowStr || Date.now());
      if (opId) {
        userFrom._ops = { ...fromOps, [outKey]: { d: -amt, c: currency, t: nowMs, to: toId } };
        userTo._ops = { ...toOps, [inKey]: { d: amt, c: currency, t: nowMs, from: fromId } };
      }

      try {
        syncCall('MSET', fromKey, JSON.stringify(userFrom), toKey, JSON.stringify(userTo));
      } catch (e) {
        return JSON.stringify({ ok: false, error: 'WRITE_FAILED_TRANSFER_MSET', details: e.message });
      }

      try {
        syncCall('SADD', memberIndexKey, fromId, toId);
      } catch {}

      return JSON.stringify({ ok: true, alreadyApplied: false, fromBalance: userFrom, toBalance: userTo });
    }

    // ADJUST_LUA
    if (script.includes('math.floor(current + amount)') && keys.length === 2) {
      const [econKey, memberIndexKey] = keys;
      const [currency, amtStr, userId] = argv;
      const raw = syncCall('GET', econKey);
      const user = raw ? JSON.parse(raw) : { silver: 0, gold: 0, diamond: 0 };
      user[currency] = Math.max(0, Math.floor((user[currency] ?? 0) + Number(amtStr)));
      syncCall('SET', econKey, JSON.stringify(user));
      syncCall('SADD', memberIndexKey, userId);
      return JSON.stringify(user);
    }

    // DEBIT_LUA
    if (script.includes('current < debit') && keys.length === 2) {
      const [econKey, memberIndexKey] = keys;
      const [currency, debitStr, userId] = argv;
      const raw = syncCall('GET', econKey);
      const user = raw ? JSON.parse(raw) : { silver: 0, gold: 0, diamond: 0 };
      const debit = Number(debitStr);
      if ((user[currency] ?? 0) < debit) return JSON.stringify({ ok: false, user });
      user[currency] = Math.floor((user[currency] ?? 0) - debit);
      syncCall('SET', econKey, JSON.stringify(user));
      syncCall('SADD', memberIndexKey, userId);
      return JSON.stringify({ ok: true, user });
    }

    throw new Error('NOSCRIPT');
  }

  return {
    store,
    setRaw: (k, v, type = 'string') => {
      if (type === 'set') store.set(k, { type: 'set', value: new Set(v), ttl: -1 });
      else store.set(k, { type: 'string', value: typeof v === 'string' ? v : JSON.stringify(v), ttl: -1 });
    },
    get: vi.fn(async (k) => syncCall('GET', k)),
    set: vi.fn(async (k, v, ...args) => syncCall('SET', k, v, ...args)),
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

describe('Economy Storage Final Validation — GC, Rollback, Cutover, Transfer Atomicity & Observability', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('TASK 1 — Periodic & Bounded Operation Ledger GC', () => {
    it('provides a scheduled/bounded runEconomyOpsGarbageCollection method with cursor rotation and preserves protected ops', async () => {
      const mockRedis = createFinalValidationRedisMock();
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      expect(typeof store.runEconomyOpsGarbageCollection).toBe('function');

      const tenDaysAgo = Date.now() - 10 * 24 * 60 * 60 * 1000;
      for (const u of ['u1', 'u2', 'u3']) {
        mockRedis.setRaw(`{guild:g_gc}:economy:${u}`, {
          silver: 500,
          _ops: {
            [`settle:poker:old_${u}:${u}`]: { d: 10, c: 'silver', t: tenDaysAgo },
            [`debit_tx:active_${u}`]: { d: -100, c: 'silver', t: tenDaysAgo }
          }
        });
      }
      // Protect only active_u2
      mockRedis.setRaw('{guild:g_gc}:game_tx:active_u2', {
        opId: 'active_u2', guildId: 'g_gc', type: 'poker', userId: 'u2', currency: 'silver', amount: 100, state: 'BET_DEBITED', createdAt: tenDaysAgo
      });

      // Bounded batch pass (maxUsersPerPass: 2) handles first 2 users cleanly without full unbounded scan block
      const pass1 = await store.runEconomyOpsGarbageCollection({ maxUsersPerPass: 2 });
      expect(pass1.scannedUsers).toBe(2);
      const pass2 = await store.runEconomyOpsGarbageCollection({ maxUsersPerPass: 2 });
      expect(pass2.scannedUsers).toBeGreaterThanOrEqual(1);

      // active_u2 MUST still exist in u2._ops; completed old ops were pruned
      const u2 = JSON.parse(mockRedis.store.get('{guild:g_gc}:economy:u2').value);
      expect(u2._ops['debit_tx:active_u2']).toBeTruthy();
      expect(u2._ops['settle:poker:old_u2:u2']).toBeUndefined();

      // GC metrics recorded
      const metrics = await store.getEconomyStorageMetrics();
      expect(metrics.gc.runs).toBeGreaterThanOrEqual(2);
      expect(metrics.gc.lastDurationMs).toBeGreaterThanOrEqual(0);

      // Verify bot.js scheduler executes runEconomyOpsGarbageCollection periodically and cleans up timer
      const timer = startEconomyGcScheduler(store, 15);
      await new Promise((r) => setTimeout(r, 40));
      clearInterval(timer);
      expect((await store.getEconomyStorageMetrics()).gc.runs).toBeGreaterThanOrEqual(3);
    });
  });

  describe('TASK 2 — Migration Rollback Safety (After Legacy Deletion)', () => {
    it('supports explicit non-destructive rollbackEconomyMigrationToLegacy restoring v1/v2 records after 48h+ and legacy deletion', async () => {
      const mockRedis = createFinalValidationRedisMock();
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      expect(typeof store.rollbackEconomyMigrationToLegacy).toBe('function');

      // 1. Simulate forward migration from Schema v1 blob & subsequent live gameplay
      mockRedis.setRaw('guild:g_rb', {
        economy: {
          users: {
            u_active: { silver: 500, gold: 2, diamond: 0 },
            u_inactive: { silver: 1200, gold: 0, diamond: 1 }
          }
        },
        warnings: { u_active: [{ id: 'w1', reason: 'test' }] }
      });

      // Active user gains +300 -> triggers forward migration & deletes guild:g_rb
      await store.adjustBalance('g_rb', 'u_active', 'silver', 300);
      expect(mockRedis.store.has('guild:g_rb')).toBe(false);

      // 2. Simulate >48h passing where backup key also disappeared
      mockRedis.store.delete('guild:g_rb:migrated_backup');

      // 3. Rollback deployment must restore live balances (u_active = 800, u_inactive = 1200) into BOTH v1 and v2 schemas WITHOUT losing post-migration earnings or leaking _ops
      const rb = await store.rollbackEconomyMigrationToLegacy('g_rb', { targetSchema: 'both' });
      expect(rb.ok).toBe(true);
      expect(rb.restoredUsers).toBe(2);

      const v1Blob = JSON.parse(mockRedis.store.get('guild:g_rb').value);
      expect(v1Blob.economy.users.u_active.silver).toBe(800);
      expect(v1Blob.economy.users.u_active._ops).toBeUndefined();
      expect(v1Blob.economy.users.u_inactive.silver).toBe(1200);

      const v2Active = JSON.parse(mockRedis.store.get('guild:g_rb:economy:u_active').value);
      const v2Inactive = JSON.parse(mockRedis.store.get('guild:g_rb:economy:u_inactive').value);
      expect(v2Active.silver).toBe(800);
      expect(v2Active._ops).toBeUndefined();
      expect(v2Inactive.silver).toBe(1200);
    });
  });

  describe('TASK 3 — Split-Mode Cutover & Version Fencing', () => {
    it('enforces schema version fencing and cutover DRAINING fence to reject stale writers', async () => {
      const mockRedis = createFinalValidationRedisMock();
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      expect(typeof store.getEconomySchemaState).toBe('function');
      expect(typeof store.setEconomySchemaState).toBe('function');

      mockRedis.setRaw('{guild:g_cut}:economy:u_cut', { silver: 500, gold: 0, diamond: 0 });

      // Entering DRAINING cutover fence blocks mutations cleanly without touching balance
      await store.setEconomySchemaState({ version: 3, state: 'DRAINING', minWriterVersion: 3 });
      await expect(store.tryDebitBalance('g_cut', 'u_cut', 'silver', 50)).rejects.toThrow(/DRAINING|FENCED/i);
      expect((await store.getBalance('g_cut', 'u_cut')).silver).toBe(500);

      // Stale writer fencing (minWriterVersion > instance schema version) blocks writes cleanly
      await store.setEconomySchemaState({ version: 4, state: 'CUTOVER_ACTIVE', minWriterVersion: 4 });
      await expect(store.adjustBalance('g_cut', 'u_cut', 'silver', 50)).rejects.toThrow(/FENCED/i);
      expect((await store.getBalance('g_cut', 'u_cut')).silver).toBe(500);
    });
  });

  describe('TASK 4 — Genuine Single-Command Atomic Transfer (`TRANSFER_LUA` MSET + Idempotency)', () => {
    it('commits both accounts atomically via MSET so OOM/write error cannot debit sender without crediting recipient', async () => {
      let failMset = true;
      const mockRedis = createFinalValidationRedisMock({
        injectError: (cmd) => {
          if (failMset && cmd === 'MSET') {
            throw new Error("OOM command not allowed when used memory > 'maxmemory'");
          }
        }
      });
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      expect(StateStore.TRANSFER_LUA).toContain('MSET');
      mockRedis.setRaw('{guild:g_tr1}:economy:alice', { silver: 1000, gold: 0, diamond: 0 });
      mockRedis.setRaw('{guild:g_tr1}:economy:bob', { silver: 200, gold: 0, diamond: 0 });

      const failed = await store.transferBalance('g_tr1', 'alice', 'bob', 'silver', 300, { opId: 'tr_oom_1' });
      expect(failed.ok).toBe(false);
      expect((await store.getBalance('g_tr1', 'alice')).silver).toBe(1000);
      expect((await store.getBalance('g_tr1', 'bob')).silver).toBe(200);

      // Retry after OOM clears succeeds atomically
      failMset = false;
      const succeeded = await store.transferBalance('g_tr1', 'alice', 'bob', 'silver', 300, { opId: 'tr_oom_1' });
      expect(succeeded.ok).toBe(true);
      expect((await store.getBalance('g_tr1', 'alice')).silver).toBe(700);
      expect((await store.getBalance('g_tr1', 'bob')).silver).toBe(500);
    });

    it('makes transferBalance idempotent across ambiguous client timeouts & duplicate opIds without fallback double-spend', async () => {
      const mockRedis = createFinalValidationRedisMock();
      const origEval = mockRedis.eval;
      let timeoutOnce = true;
      mockRedis.eval = vi.fn(async (...args) => {
        const res = await origEval(...args);
        if (timeoutOnce && typeof args[0] === 'string' && args[0].includes('MSET')) {
          timeoutOnce = false;
          // Server already committed MSET atomically, but client hits network timeout!
          throw new Error('ETIMEDOUT: Upstash request timed out');
        }
        return res;
      });

      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      mockRedis.setRaw('{guild:g_tr2}:economy:alice', { silver: 1000, gold: 0, diamond: 0 });
      mockRedis.setRaw('{guild:g_tr2}:economy:bob', { silver: 200, gold: 0, diamond: 0 });

      // First attempt throws network timeout (MUST NOT fall back to non-atomic pipeline!)
      await expect(
        store.transferBalance('g_tr2', 'alice', 'bob', 'silver', 250, { opId: 'tr_timeout_1' })
      ).rejects.toThrow(/ETIMEDOUT/i);

      // Server already applied 250 once
      expect((await store.getBalance('g_tr2', 'alice')).silver).toBe(750);
      expect((await store.getBalance('g_tr2', 'bob')).silver).toBe(450);

      // Retry after restart with same opId sees durable _ops tx_out/tx_in and returns alreadyApplied without double-debit!
      const retry = await store.transferBalance('g_tr2', 'alice', 'bob', 'silver', 250, { opId: 'tr_timeout_1' });
      expect(retry.ok).toBe(true);
      expect(retry.alreadyApplied).toBe(true);
      expect((await store.getBalance('g_tr2', 'alice')).silver).toBe(750);
      expect((await store.getBalance('g_tr2', 'bob')).silver).toBe(450);
    });

    it('rejects WRONGTYPE destination key before mutating sender and conserves total across concurrent transfers', async () => {
      const mockRedis = createFinalValidationRedisMock();
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      mockRedis.setRaw('{guild:g_wt}:economy:alice', { silver: 1000, gold: 0, diamond: 0 });
      mockRedis.setRaw('{guild:g_wt}:economy:bob', ['bad'], 'set');

      const wt = await store.transferBalance('g_wt', 'alice', 'bob', 'silver', 100, { opId: 'tr_wt' });
      expect(wt.ok).toBe(false);
      expect(wt.error).toBe('WRONGTYPE_ECON_KEY');
      expect((await store.getBalance('g_wt', 'alice')).silver).toBe(1000);

      // Concurrent transfers between valid accounts conserve total money
      mockRedis.setRaw('{guild:g_cc}:economy:u1', { silver: 1000, gold: 0, diamond: 0 });
      mockRedis.setRaw('{guild:g_cc}:economy:u2', { silver: 1000, gold: 0, diamond: 0 });
      await Promise.all([
        store.transferBalance('g_cc', 'u1', 'u2', 'silver', 100, { opId: 'cc_1' }),
        store.transferBalance('g_cc', 'u2', 'u1', 'silver', 40, { opId: 'cc_2' }),
        store.transferBalance('g_cc', 'u1', 'u2', 'silver', 60, { opId: 'cc_3' })
      ]);
      const b1 = await store.getBalance('g_cc', 'u1');
      const b2 = await store.getBalance('g_cc', 'u2');
      expect(b1.silver).toBe(880);
      expect(b2.silver).toBe(1120);
      expect(b1.silver + b2.silver).toBe(2000);
    });
  });

  describe('TASK 5 — Observability Metrics', () => {
    it('reports pendingGameTransactions, pendingSettlements, unresolvedEconomyOps, protectedOpsCount, gc, migration & transfer counters', async () => {
      const mockRedis = createFinalValidationRedisMock();
      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      expect(typeof store.getEconomyStorageMetrics).toBe('function');

      mockRedis.setRaw('{guild:g_obs}:economy:u1', {
        silver: 500,
        _ops: {
          'debit_tx:op_pend': { d: -100, c: 'silver', t: Date.now() },
          'settle:poker:msg_done:u1': { d: 50, c: 'silver', t: Date.now() }
        }
      });
      mockRedis.setRaw('{guild:g_obs}:game_tx:op_pend', {
        opId: 'op_pend', guildId: 'g_obs', type: 'poker', userId: 'u1', currency: 'silver', amount: 100, state: 'BET_DEBITED'
      });
      mockRedis.setRaw('{guild:g_obs}:game:blackjack:msg_sp', {
        guildId: 'g_obs', currency: 'silver', bet: 100, status: 'settlement_pending', settlementState: 'SETTLEMENT_PENDING', outcomes: [{ userId: 'u1', payout: 200 }]
      });

      const m = await store.getEconomyStorageMetrics('g_obs');
      expect(m.pendingGameTransactions).toBe(1);
      expect(m.pendingSettlements).toBe(1);
      expect(m.unresolvedEconomyOps).toBeGreaterThanOrEqual(2);
      expect(m.protectedOpsCount).toBeGreaterThanOrEqual(1);
      expect(m.gc).toEqual(expect.objectContaining({ runs: expect.any(Number), failures: expect.any(Number) }));
      expect(m.migration).toEqual(expect.objectContaining({ migratedUsers: expect.any(Number), failures: expect.any(Number) }));
      expect(m.transfer).toEqual(expect.objectContaining({ attempts: expect.any(Number), failures: expect.any(Number), idempotentReplays: expect.any(Number) }));
    });
  });
});
