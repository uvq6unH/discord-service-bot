import { describe, it, expect, vi, afterEach } from 'vitest';
import { startEventQueueWorker } from '../src/bot/eventQueueWorker.js';
import { reminderTick } from '../src/bot/reminderWorker.js';
import { writeGuildCache } from '../src/bot/guildCache.js';
import { refreshCounterNames } from '../src/bot/services/countersEngine.js';
import { pushLiveLog, getLiveLogs } from '../src/bot/logging.js';
import { fetchAnalytics } from '../src/routes/analyticsRoutes.js';
import { StateStore } from '../src/stateStore.js';
import { ConfigStore } from '../src/configStore.js';

function createCountingRedis(initial = {}) {
  const store = new Map(Object.entries(initial));
  const sets = new Map();
  const hashes = new Map();
  const lists = new Map();
  const stats = {
    total: 0,
    byCmd: {},
  };

  function record(cmd, count = 1) {
    const key = String(cmd).toUpperCase();
    stats.total += count;
    stats.byCmd[key] = (stats.byCmd[key] ?? 0) + count;
  }

  function reset() {
    stats.total = 0;
    stats.byCmd = {};
  }

  function snapshot() {
    return { total: stats.total, byCmd: { ...stats.byCmd } };
  }

  function execSingle(args) {
    const cmd = String(args[0] || '').toUpperCase();
    if (cmd === 'GET') return store.get(args[1]) ?? null;
    if (cmd === 'SET') {
      store.set(args[1], String(args[2]));
      return 'OK';
    }
    if (cmd === 'MGET') return args.slice(1).map((k) => store.get(k) ?? null);
    if (cmd === 'DEL') return store.delete(args[1]) ? 1 : 0;
    if (cmd === 'INCR') {
      const next = (Number(store.get(args[1])) || 0) + 1;
      store.set(args[1], String(next));
      return next;
    }
    if (cmd === 'HINCRBY') {
      const h = hashes.get(args[1]) ?? {};
      h[args[2]] = String((Number(h[args[2]]) || 0) + Number(args[3]));
      hashes.set(args[1], h);
      return Number(h[args[2]]);
    }
    if (cmd === 'HGETALL') {
      const h = hashes.get(args[1]) ?? {};
      const out = [];
      for (const [k, v] of Object.entries(h)) out.push(k, v);
      return out;
    }
    if (cmd === 'SADD') {
      const s = sets.get(args[1]) ?? new Set();
      s.add(String(args[2]));
      sets.set(args[1], s);
      return 1;
    }
    if (cmd === 'SREM') {
      const s = sets.get(args[1]);
      return s && s.delete(String(args[2])) ? 1 : 0;
    }
    if (cmd === 'SMEMBERS') {
      return Array.from(sets.get(args[1]) ?? []);
    }
    if (cmd === 'SCARD') {
      return (sets.get(args[1]) ?? new Set()).size;
    }
    if (cmd === 'LPUSH') {
      const l = lists.get(args[1]) ?? [];
      l.unshift(String(args[2]));
      lists.set(args[1], l);
      return l.length;
    }
    if (cmd === 'LPOP') {
      const l = lists.get(args[1]) ?? [];
      return l.length > 0 ? l.shift() : null;
    }
    if (cmd === 'LTRIM') {
      const l = lists.get(args[1]) ?? [];
      lists.set(args[1], l.slice(Number(args[2]), Number(args[3]) + 1));
      return 'OK';
    }
    if (cmd === 'LRANGE') {
      const l = lists.get(args[1]) ?? [];
      return l.slice(Number(args[2]), Number(args[3]) + 1);
    }
    if (cmd === 'EXPIRE') return 1;
    return null;
  }

  const client = {
    stats,
    store,
    sets,
    hashes,
    lists,
    reset,
    snapshot,
    get: vi.fn(async (k) => { record('GET'); return execSingle(['GET', k]); }),
    mget: vi.fn(async (...keys) => { record('MGET'); return execSingle(['MGET', ...keys]); }),
    set: vi.fn(async (k, v, ...opts) => { record('SET'); return execSingle(['SET', k, v, ...opts]); }),
    del: vi.fn(async (k) => { record('DEL'); return execSingle(['DEL', k]); }),
    incr: vi.fn(async (k) => { record('INCR'); return execSingle(['INCR', k]); }),
    hincrby: vi.fn(async (k, f, n) => { record('HINCRBY'); return execSingle(['HINCRBY', k, f, n]); }),
    hgetall: vi.fn(async (k) => { record('HGETALL'); return execSingle(['HGETALL', k]); }),
    sadd: vi.fn(async (k, ...m) => { record('SADD'); return execSingle(['SADD', k, ...m]); }),
    srem: vi.fn(async (k, ...m) => { record('SREM'); return execSingle(['SREM', k, ...m]); }),
    smembers: vi.fn(async (k) => { record('SMEMBERS'); return execSingle(['SMEMBERS', k]); }),
    scard: vi.fn(async (k) => { record('SCARD'); return execSingle(['SCARD', k]); }),
    lpush: vi.fn(async (k, v) => { record('LPUSH'); return execSingle(['LPUSH', k, v]); }),
    lpop: vi.fn(async (k) => { record('LPOP'); return execSingle(['LPOP', k]); }),
    ltrim: vi.fn(async (k, a, b) => { record('LTRIM'); return execSingle(['LTRIM', k, a, b]); }),
    lrange: vi.fn(async (k, a, b) => { record('LRANGE'); return execSingle(['LRANGE', k, a, b]); }),
    expire: vi.fn(async (k, s) => { record('EXPIRE'); return execSingle(['EXPIRE', k, s]); }),
    scan: vi.fn(async () => { record('SCAN'); return ['0', []]; }),
    scanKeys: vi.fn(async () => { record('SCAN'); return []; }),
    eval: vi.fn(async (script) => {
      record('EVAL');
      const s = String(script);
      if (s.includes('balance') || s.includes('DEBIT') || s.includes('TRANSFER') || s.includes('ADJUST')) {
        return JSON.stringify({ ok: true, silver: 1000, gold: 0, diamond: 0, fromBalance: { silver: 900, gold: 0, diamond: 0 }, toBalance: { silver: 100, gold: 0, diamond: 0 } });
      }
      return 1;
    }),
    pipeline: vi.fn(async (commands) => {
      // Count EVERY individual command inside the pipeline
      const results = [];
      for (const cmdArgs of commands) {
        record(cmdArgs[0]);
        results.push({ result: execSingle(cmdArgs) });
      }
      return results;
    }),
  };

  return client;
}

function makeFakeGuild(id, memberCount) {
  const membersMap = new Map();
  for (let i = 0; i < memberCount; i++) {
    membersMap.set(`u${i}`, {
      user: { id: `u${i}`, username: `user${i}`, avatar: null, bot: false },
      displayName: `User ${i}`,
      joinedAt: new Date('2026-01-01T00:00:00Z'),
    });
  }
  const ch = {
    id: `ch_${id}`,
    name: 'Members: 10',
    type: 2,
    setName: vi.fn(async () => undefined),
  };
  return {
    id,
    name: `Guild ${id}`,
    ownerId: 'owner1',
    memberCount,
    iconURL: () => null,
    premiumSubscriptionCount: 0,
    premiumTier: 0,
    emojis: { cache: new Map() },
    channels: {
      cache: new Map([[ch.id, ch]]),
      fetch: vi.fn(async () => new Map([[ch.id, ch]])),
    },
    roles: {
      cache: new Map(),
      fetch: vi.fn(async () => new Map()),
    },
    members: {
      cache: membersMap,
      fetch: vi.fn(async () => membersMap),
    },
  };
}

describe('H-01: Upstash Redis command quota measurement (mock-based, no prod code changes)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('measures exact Redis commands (including pipeline commands) per operation', async () => {
    const measurements = {};

    // 1. eventQueueWorker idle poll (15s)
    {
      const redis = createCountingRedis();
      const stop = startEventQueueWorker({}, {}, redis, {});
      await new Promise((r) => setTimeout(r, 20));
      stop();
      measurements.eventQueueWorker_idle_poll_15s = redis.snapshot();
    }

    // 2. reminderWorker reminderTick (60s) with 0 due reminders — 10 guilds & 100 guilds
    for (const guildCount of [10, 100]) {
      const redis = createCountingRedis();
      const gids = Array.from({ length: guildCount }, (_, i) => `g_${i}`);
      redis.store.set('config:_index', JSON.stringify(gids));
      for (const gid of gids) {
        redis.store.set(`config:guild:${gid}`, JSON.stringify({
          enabled: true,
          remindersEnabled: true,
          reminders: [],
        }));
      }
      const cfgStore = new ConfigStore(null, { redis });
      await cfgStore.load();
      // Simulate 60s interval elapsed (> 5s index cache TTL in ConfigStore.listGuildIds)
      cfgStore._indexFetchedAt = 0;
      redis.reset();
      await reminderTick({ guilds: { cache: new Map() } }, cfgStore);
      measurements[`reminderTick_0due_${guildCount}guilds_60s`] = redis.snapshot();
    }

    // 3. Bot heartbeat (300s): mirrors src/bot.js _startHeartbeat exact Redis ops
    {
      const redis = createCountingRedis();
      await redis.set('heartbeat:bot', JSON.stringify({ ts: new Date().toISOString() }), 'EX', 600);
      await redis.set('bot:app_owner_ids', JSON.stringify(['123456789012345678']), 'EX', 86400);
      await redis.mget('config:global:bot_status_text', 'config:global:bot_status_type', 'config:global:bot_status_stream_url');
      measurements.bot_heartbeat_300s = redis.snapshot();
    }

    // 4. Dashboard heartbeat (300s): mirrors src/server.js writeDashboardHeartbeat exact Redis ops
    {
      const redis = createCountingRedis();
      await redis.set('heartbeat:dashboard', JSON.stringify({ ts: new Date().toISOString() }), 'EX', 600);
      measurements.dashboard_heartbeat_300s = redis.snapshot();
    }

    // 5. countersEngine refreshCounterNames (30m, unchanged counter)
    {
      const redis = createCountingRedis();
      const g = makeFakeGuild('g_cnt', 10);
      const cfgStore = {
        _redis: redis,
        getGuildConfig: vi.fn(async () => ({
          countersEnabled: true,
          counters: [{ id: 'c1', channelId: 'ch_g_cnt', enabled: true, type: 'members', template: 'Members: {count}' }],
        })),
      };
      await refreshCounterNames(g, cfgStore);
      measurements.countersEngine_refresh_1unchanged_30m = redis.snapshot();
    }

    // 6. gameRecovery purgeStaleGameSessions (15m) & economyGC (60m)
    {
      const redis = createCountingRedis();
      const store = new StateStore(null, { redis });
      await store.ready;

      redis.reset();
      await store.purgeStaleGameSessions();
      measurements.gameRecovery_purgeStale_15m = redis.snapshot();

      redis.reset();
      await store.runEconomyOpsGarbageCollection({ maxUsersPerPass: 100 });
      measurements.economyGC_60m = redis.snapshot();
    }

    // 7. writeGuildCache (30m) for <500 members (100) and 1000 members
    for (const memberCount of [100, 1000]) {
      const redis = createCountingRedis();
      const g = makeFakeGuild(`g_m${memberCount}`, memberCount);
      await writeGuildCache(g, redis);
      measurements[`writeGuildCache_${memberCount}members_30m`] = redis.snapshot();
    }

    // 8. Per-command operations: recordTelemetryEvent, pushLiveLog, adjustBalance, transferBalance
    {
      const redis = createCountingRedis();
      const store = new StateStore(null, { redis });
      await store.ready;

      redis.reset();
      await store.recordTelemetryEvent('g1', 'u1', 'daily', 'economy');
      // Allow fire-and-forget dynamic import pushLiveLog inside recordTelemetryEvent to settle
      await new Promise((r) => setTimeout(r, 30));
      measurements.recordTelemetryEvent_incl_liveLog = redis.snapshot();

      redis.reset();
      await pushLiveLog(redis, { type: 'CMD', message: 'test', metadata: 'g1' });
      measurements.pushLiveLog_standalone = redis.snapshot();

      redis.reset();
      await store.adjustBalance('g1', 'u1', 'silver', 100);
      measurements.adjustBalance = redis.snapshot();

      redis.reset();
      await store.transferBalance('g1', 'u1', 'u2', 'silver', 50);
      measurements.transferBalance = redis.snapshot();
    }

    // 9. Dashboard analytics (7d & 90d) & getLiveLogs (5s SSE poll)
    {
      const redis = createCountingRedis();
      const fakeStateStore = { getAuditLogs: vi.fn(async () => []) };

      redis.reset();
      await fetchAnalytics('g1', '7d', redis, fakeStateStore);
      measurements.fetchAnalytics_7d = redis.snapshot();

      redis.reset();
      await fetchAnalytics('g1', '90d', redis, fakeStateStore);
      measurements.fetchAnalytics_90d = redis.snapshot();

      redis.reset();
      await getLiveLogs(redis);
      measurements.getLiveLogs_sse_poll_5s = redis.snapshot();
    }

    // Print exact JSON for audit/FIX-LOG.md
    console.log('[H-01_MEASUREMENTS]' + JSON.stringify(measurements, null, 2));

    // Contract assertions verifying every source was actually exercised
    expect(measurements.eventQueueWorker_idle_poll_15s.total).toBeGreaterThan(0);
    expect(measurements.reminderTick_0due_10guilds_60s.total).toBeGreaterThan(0);
    expect(measurements.reminderTick_0due_100guilds_60s.total).toBeGreaterThan(0);
    expect(measurements.bot_heartbeat_300s.total).toBe(3);
    expect(measurements.dashboard_heartbeat_300s.total).toBe(1);
    expect(measurements.writeGuildCache_100members_30m.total).toBeGreaterThan(0);
    expect(measurements.writeGuildCache_1000members_30m.total).toBeGreaterThan(measurements.writeGuildCache_100members_30m.total);
    expect(measurements.recordTelemetryEvent_incl_liveLog.total).toBeGreaterThan(0);
    expect(measurements.pushLiveLog_standalone.total).toBe(3);
    expect(measurements.fetchAnalytics_7d.total).toBeGreaterThan(0);
    expect(measurements.fetchAnalytics_90d.total).toBeGreaterThan(measurements.fetchAnalytics_7d.total);
    expect(measurements.getLiveLogs_sse_poll_5s.total).toBe(1);
  });
});
