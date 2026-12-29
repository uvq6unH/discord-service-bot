import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { ConfigStore } from '../src/configStore.js';
import {
  reminderTick,
  processOneReminder,
  _resetWorkerStateForTest,
  LEASE_TTL_SEC
} from '../src/bot/reminderWorker.js';

/** Deterministic promise barrier for race reproduction (zero arbitrary sleeps). */
function createBarrier() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, release: resolve };
}

/**
 * Simulated Upstash Redis supporting:
 * - ConfigStore Redis keys (`config:guild:*`, `config:guild:index`, `lock:config:*`)
 * - ReminderWorker Lua scripts (`ACQUIRE_LEASE`, `MARK_DISPATCHING`, `COMMIT_DISPATCHED`, `SET_UNCERTAIN`, `SET_TERMINAL`, `RELEASE_LEASE`)
 * - Distributed lock Lua scripts (`LUA_RELEASE`, `FENCED_SET_LUA`, `LUA_RENEW`)
 */
function createReminderRedisMock() {
  const store = new Map();
  const sets = new Map();
  const ttls = new Map();

  const redis = {
    store,
    sets,
    ttls,
    get: vi.fn(async (k) => (store.has(k) ? store.get(k) : null)),
    mget: vi.fn(async (...keys) => keys.map((k) => (store.has(k) ? store.get(k) : null))),
    set: vi.fn(async (k, v, ...args) => {
      if (args.includes('NX') && store.has(k)) return null;
      store.set(k, typeof v === 'string' ? v : JSON.stringify(v));
      const exIdx = args.indexOf('EX');
      if (exIdx !== -1 && args[exIdx + 1] !== undefined) ttls.set(k, Number(args[exIdx + 1]));
      return 'OK';
    }),
    del: vi.fn(async (k) => {
      ttls.delete(k);
      return store.delete(k) ? 1 : 0;
    }),
    sadd: vi.fn(async (k, ...members) => {
      if (!sets.has(k)) sets.set(k, new Set());
      for (const m of members) sets.get(k).add(String(m));
      return members.length;
    }),
    srem: vi.fn(async (k, ...members) => {
      const s = sets.get(k);
      if (!s) return 0;
      let removed = 0;
      for (const m of members) if (s.delete(String(m))) removed++;
      return removed;
    }),
    smembers: vi.fn(async (k) => (sets.has(k) ? [...sets.get(k)] : [])),
    pipeline: vi.fn(async (cmds) => {
      const out = [];
      for (const cmd of cmds) {
        const op = String(cmd[0]).toUpperCase();
        if (op === 'SET') {
          store.set(cmd[1], typeof cmd[2] === 'string' ? cmd[2] : JSON.stringify(cmd[2]));
          out.push({ result: 'OK' });
        } else if (op === 'SADD') {
          if (!sets.has(cmd[1])) sets.set(cmd[1], new Set());
          sets.get(cmd[1]).add(String(cmd[2]));
          out.push({ result: 1 });
        } else if (op === 'DEL') {
          out.push({ result: store.delete(cmd[1]) ? 1 : 0 });
        }
      }
      return out;
    }),
    eval: vi.fn(async (script, numKeys, ...keysAndArgs) => {
      const keys = keysAndArgs.slice(0, numKeys);
      const argv = keysAndArgs.slice(numKeys);

      // Distributed lock release
      if (script.includes('redis.call("del",KEYS[1])') || script.includes('redis.call("del", KEYS[1])')) {
        if (store.get(keys[0]) === argv[0]) {
          store.delete(keys[0]);
          return 1;
        }
        return 0;
      }

      // Distributed lock renew
      if (script.includes('expire",KEYS[1]') || script.includes('EXPIRE')) {
        if (store.get(keys[0]) === argv[0]) {
          ttls.set(keys[0], Number(argv[1]));
          return 1;
        }
        return 0;
      }

      // ACQUIRE_LEASE_LUA
      if (script.includes('SCRIPT: ACQUIRE_LEASE')) {
        const [claimKey] = keys;
        const [newToken, nowStr, ttlStr] = argv;
        const now = Number(nowStr);
        const leaseExpiresAt = now + Number(ttlStr) * 1000;
        const raw = store.get(claimKey);
        if (!raw) {
          store.set(claimKey, JSON.stringify({
            status: 'pending',
            token: newToken,
            acquiredAt: now,
            leaseExpiresAt,
            retries: 0,
            dispatchAttempts: 0,
            windowStart: now
          }));
          return 1;
        }
        const claim = JSON.parse(raw);
        if (['dispatched', 'permanent_failure', 'dead_letter'].includes(claim.status)) return -1;
        if (claim.status === 'dispatching') {
          if (now > Number(claim.leaseExpiresAt || 0)) {
            claim.status = 'reconciling';
            claim.token = newToken;
            claim.acquiredAt = now;
            claim.leaseExpiresAt = leaseExpiresAt;
            store.set(claimKey, JSON.stringify(claim));
            return 2;
          }
          return -2;
        }
        if (claim.status === 'pending') {
          if (now < Number(claim.leaseExpiresAt || 0)) return 0;
          claim.token = newToken;
          claim.acquiredAt = now;
          claim.leaseExpiresAt = leaseExpiresAt;
          store.set(claimKey, JSON.stringify(claim));
          return 1;
        }
        if (claim.status === 'uncertain') {
          if (now < Number(claim.backoffUntil || 0)) return 0;
          claim.status = 'reconciling';
          claim.token = newToken;
          claim.acquiredAt = now;
          claim.leaseExpiresAt = leaseExpiresAt;
          store.set(claimKey, JSON.stringify(claim));
          return 2;
        }
        if (claim.status === 'reconciling') {
          if (now < Number(claim.leaseExpiresAt || 0)) return 0;
          claim.token = newToken;
          claim.acquiredAt = now;
          claim.leaseExpiresAt = leaseExpiresAt;
          store.set(claimKey, JSON.stringify(claim));
          return 2;
        }
        return 0;
      }

      // MARK_DISPATCHING_LUA
      if (script.includes('SCRIPT: MARK_DISPATCHING')) {
        const [claimKey] = keys;
        const [token, nowStr, maxStr, winStr] = argv;
        const raw = store.get(claimKey);
        if (!raw) return -10;
        const claim = JSON.parse(raw);
        if (claim.token !== token) return -12;
        if (claim.status !== 'pending') return -13;
        const now = Number(nowStr);
        const maxAttempts = Number(maxStr || 3);
        const windowMs = Number(winStr || 60000);
        let windowStart = Number(claim.windowStart || 0);
        let attempts = 0;
        if (windowStart > 0 && now - windowStart <= windowMs) {
          attempts = (claim.dispatchAttempts || 0) + 1;
        } else {
          windowStart = now;
          attempts = 1;
        }
        claim.windowStart = windowStart;
        claim.dispatchAttempts = attempts;
        if (attempts > maxAttempts) {
          claim.status = 'dead_letter';
          claim.reason = 'EMERGENCY_CIRCUIT_BREAKER_TRIPPED';
          store.set(claimKey, JSON.stringify(claim));
          return -20;
        }
        claim.status = 'dispatching';
        claim.dispatchedAt = now;
        store.set(claimKey, JSON.stringify(claim));
        return 1;
      }

      // COMMIT_DISPATCHED_LUA
      if (script.includes('SCRIPT: COMMIT_DISPATCHED')) {
        const [claimKey] = keys;
        const [token, completedAtStr] = argv;
        const raw = store.get(claimKey);
        if (!raw) return -10;
        const claim = JSON.parse(raw);
        if (claim.token !== token) return -12;
        if (!['dispatching', 'pending', 'reconciling'].includes(claim.status)) return -13;
        claim.status = 'dispatched';
        claim.completedAt = Number(completedAtStr);
        store.set(claimKey, JSON.stringify(claim));
        return 1;
      }

      // SET_UNCERTAIN_LUA
      if (script.includes('SCRIPT: SET_UNCERTAIN')) {
        const [claimKey] = keys;
        const [token, maxStr, nowStr, backoffStr] = argv;
        const raw = store.get(claimKey);
        if (!raw) return -10;
        const claim = JSON.parse(raw);
        if (claim.token !== token) return -12;
        const retries = (claim.retries || 0) + 1;
        claim.retries = retries;
        if (retries >= Number(maxStr || 2)) {
          claim.status = 'dead_letter';
          claim.reason = 'MAX_UNCERTAIN_RETRIES_EXCEEDED';
          store.set(claimKey, JSON.stringify(claim));
          return -1;
        }
        claim.status = 'uncertain';
        claim.backoffUntil = Number(nowStr) + Number(backoffStr || 300000);
        store.set(claimKey, JSON.stringify(claim));
        return retries;
      }

      // SET_TERMINAL_LUA
      if (script.includes('SCRIPT: SET_TERMINAL')) {
        const [claimKey] = keys;
        const [token, status, reason, extra] = argv;
        const raw = store.get(claimKey);
        if (!raw) return -10;
        const claim = JSON.parse(raw);
        if (claim.token !== token) return -12;
        claim.status = status;
        claim.reason = reason || '';
        claim.extra = extra || '';
        store.set(claimKey, JSON.stringify(claim));
        return 1;
      }

      // RELEASE_LEASE_LUA
      if (script.includes('SCRIPT: RELEASE_LEASE')) {
        const [claimKey] = keys;
        const [token] = argv;
        const raw = store.get(claimKey);
        if (!raw) return 1;
        const claim = JSON.parse(raw);
        if (claim?.token === token && claim?.status === 'pending') {
          store.delete(claimKey);
          return 1;
        }
        return 0;
      }

      throw new Error(`Unsupported Lua script in mock: ${String(script).slice(0, 60)}`);
    })
  };

  return redis;
}

function createMockDiscord({ guildId, channelId, onSend = null, onFetchChannel = null }) {
  const sentMessages = [];
  const channel = {
    id: channelId,
    name: 'reminders',
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => true }),
    guild: { id: guildId, members: { me: { id: 'bot_1' } } },
    client: { user: { id: 'bot_1' } },
    messages: {
      fetch: vi.fn(async () => {
        const m = new Map();
        sentMessages.forEach((msg, idx) => m.set(`m_${idx}`, msg));
        return m;
      })
    },
    send: vi.fn(async (payload) => {
      if (onSend) await onSend(payload, sentMessages);
      const content = typeof payload === 'string' ? payload : payload.content;
      const msg = { id: `m_${sentMessages.length + 1}`, content, author: { id: 'bot_1' }, createdTimestamp: Date.now() };
      sentMessages.push(msg);
      return msg;
    })
  };

  const guild = {
    id: guildId,
    name: 'Audit Guild',
    channels: {
      fetch: vi.fn(async (id) => {
        if (onFetchChannel) return onFetchChannel(id, channel);
        return id === channelId ? channel : null;
      })
    }
  };

  const client = {
    user: { id: 'bot_1' },
    guilds: {
      cache: new Map([[guildId, guild]]),
      fetch: vi.fn(async (id) => (id === guildId ? guild : null))
    }
  };

  return { client, guild, channel, sentMessages };
}

describe('AUD-12 — Reminder Worker Concurrency & Data Integrity (Scenarios A–H)', () => {
  beforeEach(() => {
    _resetWorkerStateForTest();
  });

  afterEach(() => {
    _resetWorkerStateForTest();
    vi.restoreAllMocks();
  });

  it('Scenario A — Concurrent Creation: reminder added by Dashboard while worker is mid-tick must NOT disappear', async () => {
    const redis = createReminderRedisMock();
    const configStore = new ConfigStore(null, redis);
    await configStore.ready;

    const guildId = '111111111111111111';
    const chId = '222222222222222222';
    const dueTime = new Date(Date.now() - 10_000).toISOString();
    const futureTime = new Date(Date.now() + 3_600_000).toISOString();

    await configStore.updateGuildConfig(guildId, {
      enabled: true,
      remindersEnabled: true,
      reminders: [
        { id: 'rem_A', channelId: chId, message: 'Due reminder A', time: dueTime, repeat: 'daily' }
      ]
    });

    const sendEntered = createBarrier();
    const allowSendFinish = createBarrier();
    const { client } = createMockDiscord({
      guildId,
      channelId: chId,
      onSend: async () => {
        sendEntered.release();
        await allowSendFinish.promise;
      }
    });

    // 1. Worker starts tick and pauses mid-Discord API call
    const tickPromise = reminderTick(client, configStore);
    await sendEntered.promise;

    // 2. Dashboard (separate ConfigStore instance in Split Mode) creates Reminder B while worker is paused
    const dashConfigStore = new ConfigStore(null, redis);
    await dashConfigStore.ready;
    const current = await dashConfigStore.getGuildConfig(guildId, { fresh: true });
    await dashConfigStore.updateGuildConfig(guildId, {
      reminders: [
        ...current.reminders,
        { id: 'rem_B_new', channelId: chId, message: 'Created concurrently by Dashboard', time: futureTime, repeat: 'none' }
      ]
    });

    // 3. Worker finishes send and commits its scheduling result
    allowSendFinish.release();
    await tickPromise;

    // Expected: rem_B_new MUST still exist AND rem_A advanced to next day
    const finalCfg = await configStore.getGuildConfig(guildId, { fresh: true });
    const ids = finalCfg.reminders.map((r) => r.id);
    expect(ids).toContain('rem_B_new');
    expect(ids).toContain('rem_A');
    expect(new Date(finalCfg.reminders.find((r) => r.id === 'rem_A').time).getTime()).toBeGreaterThan(Date.now());
  });

  it('Scenario B — Concurrent Update: Dashboard edits to reminder A must NOT be overwritten by stale worker snapshot', async () => {
    const redis = createReminderRedisMock();
    const configStore = new ConfigStore(null, redis);
    await configStore.ready;

    const guildId = '111111111111111112';
    const chId = '222222222222222222';
    const dueTime = new Date(Date.now() - 10_000).toISOString();

    await configStore.updateGuildConfig(guildId, {
      enabled: true,
      remindersEnabled: true,
      reminders: [
        { id: 'rem_edit', channelId: chId, message: 'Original message', time: dueTime, repeat: 'daily' }
      ]
    });

    const sendEntered = createBarrier();
    const allowSendFinish = createBarrier();
    const { client } = createMockDiscord({
      guildId,
      channelId: chId,
      onSend: async () => {
        sendEntered.release();
        await allowSendFinish.promise;
      }
    });

    const tickPromise = reminderTick(client, configStore);
    await sendEntered.promise;

    // Dashboard modifies message, repeat (daily -> weekly) & imageUrl while worker is sending!
    const dashConfigStore = new ConfigStore(null, redis);
    await dashConfigStore.ready;
    const cur = await dashConfigStore.getGuildConfig(guildId, { fresh: true });
    await dashConfigStore.updateGuildConfig(guildId, {
      reminders: cur.reminders.map((r) => (r.id === 'rem_edit'
        ? { ...r, message: 'Updated by Admin', repeat: 'weekly', imageUrl: 'https://example.com/banner.png' }
        : r))
    });

    allowSendFinish.release();
    await tickPromise;

    const finalCfg = await configStore.getGuildConfig(guildId, { fresh: true });
    const rem = finalCfg.reminders.find((r) => r.id === 'rem_edit');
    expect(rem).toBeTruthy();
    expect(rem.message).toBe('Updated by Admin');
    expect(rem.repeat).toBe('weekly');
    expect(rem.imageUrl).toBe('https://example.com/banner.png');
    // Scheduled next run must advance ~7 days (weekly), not ~1 day (stale daily)!
    const deltaDays = (new Date(rem.time).getTime() - new Date(dueTime).getTime()) / (24 * 60 * 60 * 1000);
    expect(deltaDays).toBeGreaterThanOrEqual(6.9);
  });

  it('Scenario C — Concurrent Deletion: reminder deleted by Dashboard must NOT be resurrected by worker', async () => {
    const redis = createReminderRedisMock();
    const configStore = new ConfigStore(null, redis);
    await configStore.ready;

    const guildId = '111111111111111113';
    const chId = '222222222222222222';
    const dueTime = new Date(Date.now() - 10_000).toISOString();

    await configStore.updateGuildConfig(guildId, {
      enabled: true,
      remindersEnabled: true,
      reminders: [
        { id: 'rem_del', channelId: chId, message: 'Will be deleted', time: dueTime, repeat: 'daily' }
      ]
    });

    const sendEntered = createBarrier();
    const allowSendFinish = createBarrier();
    const { client } = createMockDiscord({
      guildId,
      channelId: chId,
      onSend: async () => {
        sendEntered.release();
        await allowSendFinish.promise;
      }
    });

    const tickPromise = reminderTick(client, configStore);
    await sendEntered.promise;

    // Dashboard deletes rem_del while worker is in-flight
    const dashConfigStore = new ConfigStore(null, redis);
    await dashConfigStore.ready;
    await dashConfigStore.updateGuildConfig(guildId, { reminders: [] });

    allowSendFinish.release();
    await tickPromise;

    const finalCfg = await configStore.getGuildConfig(guildId, { fresh: true });
    expect(finalCfg.reminders.find((r) => r.id === 'rem_del')).toBeUndefined();
    expect(finalCfg.reminders).toHaveLength(0);
  });

  it('Scenario D — Concurrent Disable: reminder disabled before channel.send() must NOT be delivered or re-enabled', async () => {
    const redis = createReminderRedisMock();
    const configStore = new ConfigStore(null, redis);
    await configStore.ready;

    const guildId = '111111111111111114';
    const chId = '222222222222222222';
    const dueTime = new Date(Date.now() - 10_000).toISOString();

    await configStore.updateGuildConfig(guildId, {
      enabled: true,
      remindersEnabled: true,
      reminders: [
        { id: 'rem_dis', channelId: chId, message: 'Disable me', time: dueTime, repeat: 'daily', enabled: true }
      ]
    });

    const fetchEntered = createBarrier();
    const allowFetchFinish = createBarrier();
    const { client, channel } = createMockDiscord({
      guildId,
      channelId: chId,
      onFetchChannel: async (id, ch) => {
        fetchEntered.release();
        await allowFetchFinish.promise;
        return id === chId ? ch : null;
      }
    });

    // Pause right after worker read snapshot & entered channel fetch (BEFORE channel.send)
    const tickPromise = reminderTick(client, configStore);
    await fetchEntered.promise;

    // Dashboard disables rem_dis individually!
    const dashConfigStore = new ConfigStore(null, redis);
    await dashConfigStore.ready;
    const cur = await dashConfigStore.getGuildConfig(guildId, { fresh: true });
    await dashConfigStore.updateGuildConfig(guildId, {
      reminders: cur.reminders.map((r) => (r.id === 'rem_dis' ? { ...r, enabled: false } : r))
    });

    allowFetchFinish.release();
    await tickPromise;

    // Worker MUST NOT have delivered the disabled reminder, and enabled MUST remain false!
    expect(channel.send).not.toHaveBeenCalled();
    const finalCfg = await configStore.getGuildConfig(guildId, { fresh: true });
    const rem = finalCfg.reminders.find((r) => r.id === 'rem_dis');
    expect(rem).toBeTruthy();
    expect(rem.enabled).toBe(false);
  });

  it('Scenario E — Multiple Workers & Stale Lease Fencing: only one worker delivers and stale worker cannot overwrite newer state', async () => {
    const redis = createReminderRedisMock();
    const configStore = new ConfigStore(null, redis);
    await configStore.ready;

    const guildId = '111111111111111115';
    const chId = '222222222222222222';
    const dueTime = new Date(Date.now() - 10_000).toISOString();
    const reminder = { id: 'rem_multi', channelId: chId, message: 'Multi-worker check', time: dueTime, repeat: 'daily' };

    await configStore.updateGuildConfig(guildId, {
      enabled: true,
      remindersEnabled: true,
      reminders: [reminder]
    });

    const { guild, channel } = createMockDiscord({ guildId, channelId: chId });
    const refNow = Date.now();

    // Two concurrent workers call processOneReminder simultaneously for the exact same occurrence
    const [r1, r2] = await Promise.all([
      processOneReminder(reminder, guild, refNow, redis, configStore),
      processOneReminder(reminder, guild, refNow, redis, configStore)
    ]);

    expect(channel.send).toHaveBeenCalledTimes(1);
    const advancedCount = [r1, r2].filter((r) => r && r.time !== dueTime).length;
    expect(advancedCount).toBe(1);

    // Stale worker attempting mutateReminder with outdated scheduledTime MUST be rejected!
    expect(typeof configStore.mutateReminder).toBe('function');
    const nextRun = new Date(refNow + 86_400_000).toISOString();
    const firstCommit = await configStore.mutateReminder(guildId, 'rem_multi', {
      expectedScheduledTime: dueTime,
      mode: 'worker_schedule',
      nextTime: nextRun
    });
    expect(firstCommit.ok).toBe(true);

    const staleCommit = await configStore.mutateReminder(guildId, 'rem_multi', {
      expectedScheduledTime: dueTime,
      mode: 'worker_schedule',
      nextTime: nextRun
    });
    expect(staleCommit.ok).toBe(false);
    expect(staleCommit.reason).toBe('SCHEDULE_CHANGED');
  });

  it('Scenario F — Discord Delivery Ambiguity: timeout after Discord received message triggers Oracle without duplicate send on restart', async () => {
    const redis = createReminderRedisMock();
    const configStore = new ConfigStore(null, redis);
    await configStore.ready;

    const guildId = '111111111111111116';
    const chId = '222222222222222222';
    const dueTime = new Date(Date.now() - 10_000).toISOString();
    const reminder = { id: 'rem_ambig', channelId: chId, message: 'Ambiguous delivery', time: dueTime, repeat: 'daily' };

    await configStore.updateGuildConfig(guildId, {
      enabled: true,
      remindersEnabled: true,
      reminders: [reminder]
    });

    const { client, channel } = createMockDiscord({
      guildId,
      channelId: chId,
      onSend: async (payload, sent) => {
        // Discord ACTUALLY persists the message, then client socket times out before HTTP 200!
        const content = typeof payload === 'string' ? payload : payload.content;
        sent.push({ id: 'discord_real_1', content, author: { id: 'bot_1' }, createdTimestamp: Date.now() });
        throw new Error('ETIMEDOUT: socket hang up after server posted');
      }
    });

    await reminderTick(client, configStore);

    // Oracle verified sent -> advanced schedule without re-sending!
    expect(channel.send).toHaveBeenCalledTimes(1);
    const cfg = await configStore.getGuildConfig(guildId, { fresh: true });
    expect(new Date(cfg.reminders[0].time).getTime()).toBeGreaterThan(Date.now());
  });

  it('Scenario G — Partial Multi-Reminder Failure: reminder 1 commit survives when reminder 2 fails mid-tick', async () => {
    const redis = createReminderRedisMock();
    const configStore = new ConfigStore(null, redis);
    await configStore.ready;

    const guildId = '111111111111111117';
    const chOk = '222222222222222222';
    const chBoom = '333333333333333333';
    const dueTime = new Date(Date.now() - 10_000).toISOString();

    await configStore.updateGuildConfig(guildId, {
      enabled: true,
      remindersEnabled: true,
      reminders: [
        { id: 'rem_ok_1', channelId: chOk, message: 'Reminder 1 succeeds', time: dueTime, repeat: 'none' },
        { id: 'rem_boom_2', channelId: chBoom, message: 'Reminder 2 crashes', time: dueTime, repeat: 'daily' }
      ]
    });

    const { client } = createMockDiscord({
      guildId,
      channelId: chOk,
      onFetchChannel: async (id, ch) => {
        if (id === chBoom) throw new Error('Unexpected fatal crash on reminder 2');
        return id === chOk ? ch : null;
      }
    });

    // Even if reminder 2 throws unexpectedly inside guild processing, reminder 1 was committed atomically already!
    await reminderTick(client, configStore);

    const cfg = await configStore.getGuildConfig(guildId, { fresh: true });
    expect(cfg.reminders.find((r) => r.id === 'rem_ok_1')).toBeUndefined(); // One-shot consumed durably!
    expect(cfg.reminders.find((r) => r.id === 'rem_boom_2')).toBeTruthy(); // Failed one preserved for retry
  });

  it('Scenario H — Restart & Recovery (Redis + Local File-Mode ConfigStore): crash after delivery before config commit recovers cleanly without duplicate send', async () => {
    // 1. Redis mode crash between Redis COMMIT_DISPATCHED and ConfigStore mutation
    const redis = createReminderRedisMock();
    const configStore1 = new ConfigStore(null, redis);
    await configStore1.ready;

    const guildId = '111111111111111118';
    const chId = '222222222222222222';
    const dueTime = new Date(Date.now() - 10_000).toISOString();

    await configStore1.updateGuildConfig(guildId, {
      enabled: true,
      remindersEnabled: true,
      reminders: [
        { id: 'rem_rec_1', channelId: chId, message: 'Crash before config commit', time: dueTime, repeat: 'daily' }
      ]
    });

    const { client, channel } = createMockDiscord({ guildId, channelId: chId });
    vi.spyOn(configStore1, 'mutateReminder').mockRejectedValueOnce(new Error('Simulated SIGKILL before config commit'));
    vi.spyOn(configStore1, 'updateGuildConfig').mockRejectedValueOnce(new Error('Simulated SIGKILL before config commit'));

    await reminderTick(client, configStore1);
    expect(channel.send).toHaveBeenCalledTimes(1);

    // Restart with fresh worker state & fresh ConfigStore; expire 55s cooldown key to simulate next tick after restart
    _resetWorkerStateForTest();
    redis.store.delete('reminder:cooldown:rem_rec_1');
    const configStore2 = new ConfigStore(null, redis);
    await configStore2.ready;

    await reminderTick(client, configStore2);
    // MUST NOT resend because claimKey is already 'dispatched' in Redis, and MUST now advance schedule!
    expect(channel.send).toHaveBeenCalledTimes(1);
    const cfgAfterRestart = await configStore2.getGuildConfig(guildId, { fresh: true });
    expect(new Date(cfgAfterRestart.reminders[0].time).getTime()).toBeGreaterThan(Date.now());

    // 2. Single-process / local in-memory claim fallback (`redis = null`) preserves concurrent additions
    let memReminders = [
      { id: 'rem_local_1', channelId: chId, message: 'Local mode due', time: dueTime, repeat: 'none' }
    ];
    const localStore = {
      _redis: null,
      listGuildIds: vi.fn(async () => [guildId]),
      getGuildConfig: vi.fn(async () => ({ enabled: true, remindersEnabled: true, reminders: [...memReminders] })),
      updateGuildConfig: vi.fn(async (_gId, patch) => {
        if (Array.isArray(patch.reminders)) memReminders = [...patch.reminders];
        return { enabled: true, remindersEnabled: true, reminders: [...memReminders] };
      })
    };

    const fEntered = createBarrier();
    const fRelease = createBarrier();
    const { client: localClient } = createMockDiscord({
      guildId,
      channelId: chId,
      onSend: async () => {
        fEntered.release();
        await fRelease.promise;
      }
    });

    _resetWorkerStateForTest();
    const localTick = reminderTick(localClient, localStore);
    await fEntered.promise;
    // Concurrent creation while single-process worker is sending
    await localStore.updateGuildConfig(guildId, {
      reminders: [
        ...memReminders,
        { id: 'rem_local_new', channelId: chId, message: 'Added in local mode', time: new Date(Date.now() + 3600_000).toISOString(), repeat: 'none' }
      ]
    });
    fRelease.release();
    await localTick;

    expect(memReminders.map((r) => r.id)).toEqual(['rem_local_new']);
  });

  it('Scenario B2 & E2 — Stale worker fencing token rejected and Dashboard reschedule preserved', async () => {
    const redis = createReminderRedisMock();
    const configStore = new ConfigStore(null, redis);
    await configStore.ready;

    const guildId = '111111111111111119';
    const chId = '222222222222222222';
    const dueTime = new Date(Date.now() - 10_000).toISOString();
    const adminNewTime = new Date(Date.now() + 5 * 3_600_000).toISOString();

    await configStore.updateGuildConfig(guildId, {
      enabled: true,
      remindersEnabled: true,
      reminders: [
        { id: 'rem_fence', channelId: chId, message: 'Fence check', time: dueTime, repeat: 'daily' }
      ]
    });

    // Claim taken over by worker2 with newer fencing token
    const claimKey = `reminder:claim:rem_fence:${new Date(dueTime).getTime()}`;
    await redis.set(claimKey, JSON.stringify({ status: 'dispatching', token: 'worker2_fresh_token' }));

    const rejectedByToken = await configStore.mutateReminder(guildId, 'rem_fence', {
      mode: 'worker_schedule',
      expectedScheduledTime: dueTime,
      claimKey,
      expectedFencingToken: 'worker1_stale_token',
      nextTime: new Date(Date.now() + 86_400_000).toISOString()
    });
    expect(rejectedByToken.ok).toBe(false);
    expect(rejectedByToken.reason).toBe('FENCING_TOKEN_MISMATCH');

    // Admin manually reschedules reminder to +5h -> worker commit for old dueTime is rejected (SCHEDULE_CHANGED)
    const cur = await configStore.getGuildConfig(guildId, { fresh: true });
    await configStore.updateGuildConfig(guildId, {
      reminders: cur.reminders.map((r) => ({ ...r, time: adminNewTime }))
    });

    const rejectedBySchedule = await configStore.mutateReminder(guildId, 'rem_fence', {
      mode: 'worker_schedule',
      expectedScheduledTime: dueTime,
      claimKey,
      expectedFencingToken: 'worker2_fresh_token',
      nextTime: new Date(Date.now() + 86_400_000).toISOString()
    });
    expect(rejectedBySchedule.ok).toBe(false);
    expect(rejectedBySchedule.reason).toBe('SCHEDULE_CHANGED');
    expect((await configStore.getGuildConfig(guildId, { fresh: true })).reminders[0].time).toBe(adminNewTime);
  });

  it('Scenario D2 & H2 — Guild-level disable aborts pre-send and expired dispatching lease reconciles via Oracle without resend', async () => {
    const redis = createReminderRedisMock();
    const configStore = new ConfigStore(null, redis);
    await configStore.ready;

    const guildId = '111111111111111120';
    const chId = '222222222222222222';
    const dueTime = new Date(Date.now() - 10_000).toISOString();

    await configStore.updateGuildConfig(guildId, {
      enabled: true,
      remindersEnabled: true,
      reminders: [
        { id: 'rem_gdis', channelId: chId, message: 'Guild disable test', time: dueTime, repeat: 'daily' }
      ]
    });

    const fetchEntered = createBarrier();
    const allowFetch = createBarrier();
    const { client, channel, sentMessages } = createMockDiscord({
      guildId,
      channelId: chId,
      onFetchChannel: async (id, ch) => {
        fetchEntered.release();
        await allowFetch.promise;
        return id === chId ? ch : null;
      }
    });

    const tickP = reminderTick(client, configStore);
    await fetchEntered.promise;
    await configStore.updateGuildConfig(guildId, { remindersEnabled: false });
    allowFetch.release();
    await tickP;
    expect(channel.send).not.toHaveBeenCalled();

    // H2: Crash during delivery (expired 'dispatching' lease in Redis, message already landed in Discord)
    _resetWorkerStateForTest();
    redis.store.delete('reminder:cooldown:rem_gdis');
    await configStore.updateGuildConfig(guildId, { remindersEnabled: true });
    const scheduledMs = new Date(dueTime).getTime();
    const claimKey = `reminder:claim:rem_gdis:${scheduledMs}`;
    await redis.set(claimKey, JSON.stringify({
      status: 'dispatching',
      token: 'crashed_worker_tok',
      acquiredAt: Date.now() - (LEASE_TTL_SEC + 30) * 1000,
      leaseExpiresAt: Date.now() - 30_000,
      retries: 0
    }));
    sentMessages.push({
      id: 'm_prior_crash',
      content: `Guild disable test \u200B[rid:rem_gdis:${scheduledMs}]\u200B`,
      author: { id: 'bot_1' },
      createdTimestamp: Date.now() - 10_000
    });

    const { client: client2, channel: ch2 } = createMockDiscord({ guildId, channelId: chId });
    // Share the channel history containing the prior crashed send
    ch2.messages.fetch = vi.fn(async () => new Map([['m0', sentMessages[0]]]));

    await reminderTick(client2, configStore);
    // Reconciliation Oracle detected prior delivery -> zero duplicate send & schedule advanced!
    expect(ch2.send).not.toHaveBeenCalled();
    const finalCfg = await configStore.getGuildConfig(guildId, { fresh: true });
    expect(new Date(finalCfg.reminders[0].time).getTime()).toBeGreaterThan(Date.now());
  });

  it('Split Mode: stale Dashboard updateGuildConfig cannot roll back a reminder time just advanced by Bot mutateReminder', async () => {
    const guildId = '100000000000000010';
    const chId = '200000000000000010';
    const dueTime = new Date(Date.now() - 60_000).toISOString();
    const futureTime = new Date(Date.now() + 3600_000).toISOString();

    // Separate ConfigStore instances sharing the same Redis (Bot process vs Dashboard process)
    const redis = createReminderRedisMock();
    const botStore = new ConfigStore(null, redis);
    const dashboardStore = new ConfigStore(null, redis);
    await botStore.ready;
    await dashboardStore.ready;

    await dashboardStore.updateGuildConfig(guildId, {
      enabled: true,
      remindersEnabled: true,
      reminders: [
        { id: 'rem_split_a', channelId: chId, message: 'Recurring A', time: dueTime, repeat: 'daily' },
        { id: 'rem_split_b', channelId: chId, message: 'Original B', time: futureTime, repeat: 'none' }
      ]
    });

    // Dashboard reads snapshot BEFORE bot fires rem_split_a
    const dashSnapshot = await dashboardStore.getGuildConfig(guildId, { fresh: true });

    // Bot fires rem_split_a and advances its time (+1 day) with lastOccurrenceMs = dueTime
    const { client } = createMockDiscord({ guildId, channelId: chId });
    await reminderTick(client, botStore);

    const afterBot = await botStore.getGuildConfig(guildId, { fresh: true });
    const botAdvancedTime = afterBot.reminders.find((r) => r.id === 'rem_split_a').time;
    expect(new Date(botAdvancedTime).getTime()).toBeGreaterThan(Date.now());

    // Dashboard commits stale full-array update editing rem_split_b while carrying stale rem_split_a.time
    const stalePayload = dashSnapshot.reminders.map((r) =>
      r.id === 'rem_split_b' ? { ...r, message: 'Edited B from Dashboard' } : r
    );
    await dashboardStore.updateGuildConfig(guildId, { reminders: stalePayload });

    const finalCfg = await botStore.getGuildConfig(guildId, { fresh: true });
    const finalA = finalCfg.reminders.find((r) => r.id === 'rem_split_a');
    const finalB = finalCfg.reminders.find((r) => r.id === 'rem_split_b');

    // Dashboard's edit to B is preserved AND Bot's advanced schedule for A is NOT rolled back
    expect(finalB.message).toBe('Edited B from Dashboard');
    expect(finalA.time).toBe(botAdvancedTime);
  });
});
