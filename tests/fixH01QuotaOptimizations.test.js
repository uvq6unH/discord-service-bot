import { describe, it, expect, vi, afterEach } from 'vitest';
import * as eventQueueWorker from '../src/bot/eventQueueWorker.js';
import * as guildCache from '../src/bot/guildCache.js';
import { StateStore, DEFAULT_TELEMETRY_FLUSH_INTERVAL_MS } from '../src/stateStore.js';
import { ConfigStore, CONFIG_INDEX_CACHE_TTL_MS } from '../src/configStore.js';
import * as reminderWorker from '../src/bot/reminderWorker.js';
import { SSE_LOGS_POLL_INTERVAL_MS } from '../src/routes/systemRoutes.js';
import { fetchAnalytics, ANALYTICS_DEFAULT_CACHE_TTL_MS } from '../src/routes/analyticsRoutes.js';

function makePipelineRedis() {
  const store = new Map();
  const pipelineCalls = [];
  let commandCount = 0;

  const client = {
    store,
    pipelineCalls,
    getCommandCount: () => commandCount,
    resetCount: () => { commandCount = 0; pipelineCalls.length = 0; },
    get: vi.fn(async (k) => { commandCount += 1; return store.get(k) ?? null; }),
    mget: vi.fn(async (...keys) => { commandCount += 1; return keys.map((k) => store.get(k) ?? null); }),
    set: vi.fn(async (k, v) => { commandCount += 1; store.set(k, String(v)); return 'OK'; }),
    sadd: vi.fn(async () => { commandCount += 1; return 1; }),
    lpush: vi.fn(async () => { commandCount += 1; return 1; }),
    ltrim: vi.fn(async () => { commandCount += 1; return 'OK'; }),
    expire: vi.fn(async () => { commandCount += 1; return 1; }),
    pipeline: vi.fn(async (cmds) => {
      pipelineCalls.push(cmds);
      commandCount += cmds.length;
      return cmds.map((c) => {
        if (c[0] === 'HGETALL') return { result: [] };
        if (c[0] === 'SCARD') return { result: 0 };
        return { result: 'OK' };
      });
    }),
  };
  return client;
}

describe('H-01: Upstash Redis quota optimizations (Options A–F)', () => {
  afterEach(async () => {
    await reminderWorker.stopReminderWorker().catch(() => null);
    reminderWorker._resetWorkerStateForTest?.();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('Option A: exports EVENT_QUEUE_SLOW_POLL_MS = 60_000 and EVENT_QUEUE_FAST_POLL_MS = 2_000', () => {
    expect(eventQueueWorker.EVENT_QUEUE_SLOW_POLL_MS).toBe(60_000);
    expect(eventQueueWorker.EVENT_QUEUE_FAST_POLL_MS).toBe(2_000);
  });

  it('Option B: exports GUILD_CACHE_REFRESH_MS = 4h and GUILD_CACHE_TTL_S = 5h', () => {
    expect(guildCache.GUILD_CACHE_REFRESH_MS).toBe(4 * 60 * 60_000);
    expect(guildCache.GUILD_CACHE_TTL_S).toBe(5 * 3600);
  });

  it('Option C: batches recordTelemetryEvent, detaches pushLiveLog, and skips redundant EXPIRE commands', async () => {
    expect(DEFAULT_TELEMETRY_FLUSH_INTERVAL_MS).toBe(60_000);

    const redis = makePipelineRedis();
    const store = new StateStore(null, { redis, telemetryFlushIntervalMs: 60_000 });
    await store.ready;
    redis.resetCount();

    for (let i = 0; i < 10; i++) {
      await store.recordTelemetryEvent('g1', `u${i % 3}`, 'daily', 'economy');
    }

    // Nothing flushed before flushTelemetry()
    expect(redis.pipeline).not.toHaveBeenCalled();
    expect(redis.lpush).not.toHaveBeenCalled();
    expect(redis.ltrim).not.toHaveBeenCalled();
    expect(redis.expire).not.toHaveBeenCalled();

    // Flush #1: single pipeline, aggregated HINCRBY = 10, zero pushLiveLog LPUSH/LTRIM
    await store.flushTelemetry();
    expect(redis.pipeline).toHaveBeenCalledTimes(1);
    const cmds1 = redis.pipelineCalls[0];
    expect(cmds1.some((c) => c[0] === 'LPUSH' || c[0] === 'LTRIM')).toBe(false);
    const guildCmds = cmds1.find((c) => c[0] === 'HINCRBY' && String(c[1]).includes(':guild:g1:daily:') && c[2] === 'commands');
    expect(guildCmds[3]).toBe(10);
    const expireCount1 = cmds1.filter((c) => c[0] === 'EXPIRE').length;
    expect(expireCount1).toBeGreaterThan(0);

    // Flush #2 for the same day/keys: skips redundant EXPIRE commands
    for (let i = 0; i < 5; i++) {
      await store.recordTelemetryEvent('g1', `u${i % 3}`, 'daily', 'economy');
    }
    await store.flushTelemetry();
    expect(redis.pipeline).toHaveBeenCalledTimes(2);
    const cmds2 = redis.pipelineCalls[1];
    const expireCount2 = cmds2.filter((c) => c[0] === 'EXPIRE').length;
    expect(expireCount2).toBe(0);
    expect(cmds2.length).toBeLessThan(cmds1.length);

    await store.stopTelemetryFlusher?.();
  });

  it('Option D1: caches ConfigStore config:_index for 5 minutes (300_000 ms)', async () => {
    expect(CONFIG_INDEX_CACHE_TTL_MS).toBe(5 * 60_000);

    const redis = makePipelineRedis();
    redis.store.set('config:_index', JSON.stringify(['g1']));
    redis.store.set('config:guild:g1', JSON.stringify({ enabled: true }));
    const cfgStore = new ConfigStore(null, { redis });
    await cfgStore.ready;
    redis.resetCount();
    redis.get.mockClear();

    // 60 seconds elapsed (< 5 min TTL): no Redis GET
    cfgStore._indexFetchedAt = Date.now() - 60_000;
    await cfgStore.listGuildIds();
    expect(redis.get).not.toHaveBeenCalled();

    // 5m + 1s elapsed (> 5 min TTL): refreshes config:_index once
    cfgStore._indexFetchedAt = Date.now() - (5 * 60_000 + 1000);
    await cfgStore.listGuildIds();
    expect(redis.get).toHaveBeenCalledTimes(1);
    expect(redis.get).toHaveBeenCalledWith('config:_index');
  });

  it('Option D2: skips every other 60s reminderWorker tick when no reminder is due within 10 minutes', async () => {
    expect(reminderWorker.REMINDER_IDLE_BACKOFF_WINDOW_MS).toBe(10 * 60_000);
    vi.useFakeTimers();

    const peekIdle = vi.fn(async () => [{ guildId: 'g1', enabled: true, remindersEnabled: true, archived: false, reminders: [] }]);
    const storeIdle = { listGuildIds: vi.fn(async () => ['g1']), peekGuildReminderConfigs: peekIdle };

    reminderWorker.startReminderWorker({ guilds: { cache: new Map() } }, storeIdle);
    await vi.advanceTimersByTimeAsync(0); // tick #1 at t=0
    expect(peekIdle).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000); // skipped
    expect(peekIdle).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000); // tick #2 at t=120s
    expect(peekIdle).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(240_000); // t=360s: tick #3 at 240s, tick #4 at 360s
    expect(peekIdle).toHaveBeenCalledTimes(4);

    await reminderWorker.stopReminderWorker();

    // When a reminder IS upcoming within 5 minutes, do NOT skip the next 60s tick
    const soonTime = new Date(Date.now() + 5 * 60_000).toISOString();
    const peekSoon = vi.fn(async () => [{
      guildId: 'g1',
      enabled: true,
      remindersEnabled: true,
      archived: false,
      reminders: [{ id: 'r1', enabled: true, time: soonTime }],
    }]);
    const storeSoon = { listGuildIds: vi.fn(async () => ['g1']), peekGuildReminderConfigs: peekSoon };
    reminderWorker.startReminderWorker({ guilds: { cache: new Map() } }, storeSoon);
    await vi.advanceTimersByTimeAsync(0);
    expect(peekSoon).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(peekSoon).toHaveBeenCalledTimes(2);
  });

  it('Option E: exports SSE_LOGS_POLL_INTERVAL_MS = 15_000', () => {
    expect(SSE_LOGS_POLL_INTERVAL_MS).toBe(15_000);
  });

  it('Option F: caches fetchAnalytics for 5 minutes (300_000 ms) by default outside test env', async () => {
    expect(ANALYTICS_DEFAULT_CACHE_TTL_MS).toBe(300_000);

    const prevNodeEnv = process.env.NODE_ENV;
    const prevTtlEnv = process.env.ANALYTICS_CACHE_TTL_MS;
    process.env.NODE_ENV = 'production';
    delete process.env.ANALYTICS_CACHE_TTL_MS;
    try {
      const redis = makePipelineRedis();
      await fetchAnalytics('g_opt_f', '90d', redis, null);
      const countAfterFirst = redis.getCommandCount();
      expect(countAfterFirst).toBeGreaterThan(0);

      await fetchAnalytics('g_opt_f', '90d', redis, null);
      expect(redis.getCommandCount()).toBe(countAfterFirst);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevTtlEnv !== undefined) process.env.ANALYTICS_CACHE_TTL_MS = prevTtlEnv;
    }
  });
});
