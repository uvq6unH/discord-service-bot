import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { StateStore } from '../src/stateStore.js';
import { fetchAnalytics } from '../src/routes/analyticsRoutes.js';
import { createServer } from '../src/server.js';

function createCountingRedis(initial = {}) {
  const store = new Map(Object.entries(initial));
  const hashes = new Map();
  let cmdCount = 0;
  const pipelineCalls = [];

  const client = {
    store,
    hashes,
    pipelineCalls,
    getCommandCount: () => cmdCount,
    resetCounts: () => {
      cmdCount = 0;
      pipelineCalls.length = 0;
    },
    get: vi.fn(async (k) => {
      cmdCount += 1;
      return store.get(k) ?? null;
    }),
    mget: vi.fn(async (...keys) => {
      cmdCount += 1;
      return keys.map((k) => store.get(k) ?? null);
    }),
    set: vi.fn(async (k, v) => {
      cmdCount += 1;
      store.set(k, String(v));
      return 'OK';
    }),
    del: vi.fn(async (k) => {
      cmdCount += 1;
      return store.delete(k) ? 1 : 0;
    }),
    expire: vi.fn(async () => {
      cmdCount += 1;
      return 1;
    }),
    lpush: vi.fn(async () => {
      cmdCount += 1;
      return 1;
    }),
    ltrim: vi.fn(async () => {
      cmdCount += 1;
      return 'OK';
    }),
    lrange: vi.fn(async () => {
      cmdCount += 1;
      return [];
    }),
    sadd: vi.fn(async () => {
      cmdCount += 1;
      return 1;
    }),
    pipeline: vi.fn(async (cmds) => {
      pipelineCalls.push(cmds);
      cmdCount += cmds.length;
      return cmds.map((c) => {
        if (c[0] === 'HGETALL') return { result: [] };
        if (c[0] === 'SCARD') return { result: 0 };
        return { result: 'OK' };
      });
    }),
    _request: vi.fn(async (args) => {
      if (Array.isArray(args) && args[0] === 'HGETALL') {
        return hashes.get(args[1]) ?? null;
      }
      return null;
    }),
  };
  return client;
}

describe('H-01: Telemetry batching & analytics cache under production config', () => {
  const savedEnv = {};
  const ENV_KEYS = [
    'NODE_ENV',
    'TELEMETRY_FLUSH_INTERVAL_MS',
    'ANALYTICS_CACHE_TTL_MS',
    'SESSION_SECRET',
    'DISCORD_CLIENT_ID',
    'DISCORD_CLIENT_SECRET',
    'DISCORD_REDIRECT_URI',
  ];

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }
    process.env.NODE_ENV = 'production';
    delete process.env.TELEMETRY_FLUSH_INTERVAL_MS;
    delete process.env.ANALYTICS_CACHE_TTL_MS;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('batches telemetry every 60s, detaches pushLiveLog, skips redundant EXPIRE, and flushes on shutdown', async () => {
    vi.useFakeTimers();
    const redis = createCountingRedis();
    // NO telemetryFlushIntervalMs override — verifies true NODE_ENV=production default
    const store = new StateStore(null, { redis });
    await store.ready;
    redis.resetCounts();

    for (let i = 0; i < 8; i++) {
      const cmd = i % 2 === 0 ? 'ping' : 'daily';
      await store.recordTelemetryEvent('g_prod', `u${i % 2}`, cmd, cmd === 'daily' ? 'economy' : 'general');
    }

    expect(redis.pipeline).not.toHaveBeenCalled();
    expect(redis.lpush).not.toHaveBeenCalled();
    expect(redis.ltrim).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(59_000);
    expect(redis.pipeline).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000); // 60_000 ms reached
    expect(redis.pipeline).toHaveBeenCalledTimes(1);
    const flush1 = redis.pipelineCalls[0];
    expect(flush1.some((c) => c[0] === 'LPUSH' || c[0] === 'LTRIM')).toBe(false);
    const guildCmds = flush1.find((c) => c[0] === 'HINCRBY' && String(c[1]).includes(':guild:g_prod:daily:') && c[2] === 'commands');
    expect(guildCmds[3]).toBe(8);
    const monthlyIncr = flush1.find((c) => c[0] === 'INCRBY' && String(c[1]).startsWith('telemetry:global:monthly:'));
    expect(monthlyIncr[2]).toBe(8);
    expect(flush1.filter((c) => c[0] === 'EXPIRE').length).toBeGreaterThan(0);

    // Second window: 4 events, zero redundant EXPIRE commands
    for (let i = 0; i < 4; i++) {
      await store.recordTelemetryEvent('g_prod', 'u0', 'ping', 'general');
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(redis.pipeline).toHaveBeenCalledTimes(2);
    const flush2 = redis.pipelineCalls[1];
    expect(flush2.filter((c) => c[0] === 'EXPIRE')).toHaveLength(0);

    // Graceful shutdown flushes remaining buffered events immediately
    await store.recordTelemetryEvent('g_prod', 'u1', 'daily', 'economy');
    await store.recordTelemetryEvent('g_prod', 'u1', 'daily', 'economy');
    expect(redis.pipeline).toHaveBeenCalledTimes(2);
    await store.stopTelemetryFlusher();
    expect(redis.pipeline).toHaveBeenCalledTimes(3);
    const flush3 = redis.pipelineCalls[2];
    const shutdownCmds = flush3.find((c) => c[0] === 'HINCRBY' && String(c[1]).includes(':guild:g_prod:daily:') && c[2] === 'commands');
    expect(shutdownCmds[3]).toBe(2);
  });

  it('caches fetchAnalytics(90d) for exactly 5 minutes (300_000 ms) by default in production', async () => {
    vi.useFakeTimers();
    const redis = createCountingRedis();

    await fetchAnalytics('g_prod_ttl', '90d', redis, null);
    expect(redis.pipeline).toHaveBeenCalledTimes(1);
    const afterFirst = redis.getCommandCount();
    expect(afterFirst).toBe(361);

    // 4m59s later: still cached (0 extra Redis commands)
    await vi.advanceTimersByTimeAsync(299_000);
    await fetchAnalytics('g_prod_ttl', '90d', redis, null);
    expect(redis.pipeline).toHaveBeenCalledTimes(1);
    expect(redis.getCommandCount()).toBe(afterFirst);

    // 5m01s total: expired, executes 2nd pipeline
    await vi.advanceTimersByTimeAsync(2_000);
    await fetchAnalytics('g_prod_ttl', '90d', redis, null);
    expect(redis.pipeline).toHaveBeenCalledTimes(2);
    expect(redis.getCommandCount()).toBe(722);
  });

  it('serves repeated GET /api/analytics HTTP requests from the 5-minute production cache', async () => {
    process.env.SESSION_SECRET = 'prod_config_test_session_secret_at_least_32_chars_long';
    process.env.DISCORD_CLIENT_ID = '123456789012345678';
    process.env.DISCORD_CLIENT_SECRET = 'client_secret_prod_test';
    process.env.DISCORD_REDIRECT_URI = 'http://127.0.0.1/callback';

    const sessionId = 'sess_h01_prod_cfg';
    const userId = '123456789012345678';
    const guildId = '987654321098765432';
    const hash = crypto.createHmac('sha256', process.env.SESSION_SECRET).update(sessionId).digest('base64').replace(/=+$/, '');
    const cookie = `dsession=s%3A${sessionId}.${hash}`;

    const redis = createCountingRedis({
      [`sess:${sessionId}`]: JSON.stringify({
        cookie: { originalMaxAge: 3600000, expires: new Date(Date.now() + 3600000).toISOString(), httpOnly: true },
        user: { id: userId, username: 'ProdAdmin', accessToken: 'tok', expiresAt: Date.now() + 3600000 },
      }),
    });
    redis.hashes.set(`auth:guilds:${userId}`, [
      'data', JSON.stringify([{ id: guildId, name: 'Prod Guild', owner: true, permissions: '8' }]),
      'version', '1',
      'fetchedAt', String(Date.now()),
    ]);

    const app = createServer({
      configStore: { _redis: redis, getGuildConfig: vi.fn(async () => ({ enabled: true })), updateGuildConfig: vi.fn(async (_g, p) => p) },
      stateStore: { getAuditLogs: vi.fn(async () => []) },
      redis,
    });

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      const r1 = await fetch(`${baseUrl}/api/analytics?guildId=${guildId}&range=7d`, { headers: { Cookie: cookie } });
      expect(r1.status).toBe(200);
      expect(redis.pipeline).toHaveBeenCalledTimes(1);

      const r2 = await fetch(`${baseUrl}/api/analytics?guildId=${guildId}&range=7d`, { headers: { Cookie: cookie } });
      expect(r2.status).toBe(200);
      expect(redis.pipeline).toHaveBeenCalledTimes(1);
    } finally {
      app.locals.stopBackgroundTasks?.();
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
    }
  });
});
