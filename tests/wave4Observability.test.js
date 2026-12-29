import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createLogger, redactLogValue } from '../src/logger.js';
import { computePercentDelta, fetchAnalytics } from '../src/routes/analyticsRoutes.js';
import { CommandCooldowns } from '../src/cooldowns.js';
import { createServer } from '../src/server.js';

describe('Wave 4 — Hygiene, Structured Observability, Analytics Deltas & Hybrid Cooldowns', () => {
  describe('Structured Logger & Redaction (src/logger.js)', () => {
    it('redacts secrets recursively, masks Bearer tokens, serializes Errors, and preserves boolean flags', () => {
      const err = new Error('Auth failed with Bearer eyJhbGciOi.secret123.sig');
      err.status = 401;

      const sanitized = redactLogValue({
        token: 'super-secret-token',
        nested: {
          apiKey: 'RGAPI-1234',
          authorization: 'Bearer abcdef.123',
        },
        riotApiKeyConfigured: true,
        tftApiKeyConfigured: false,
        err,
      });

      expect(sanitized.token).toBe('[REDACTED]');
      expect(sanitized.nested.apiKey).toBe('[REDACTED]');
      expect(sanitized.nested.authorization).toBe('[REDACTED]');
      expect(sanitized.riotApiKeyConfigured).toBe(true);
      expect(sanitized.tftApiKeyConfigured).toBe(false);
      expect(sanitized.err).toMatchObject({ name: 'Error', status: 401 });
      expect(sanitized.err.message).toContain('Bearer [REDACTED]');
      expect(sanitized.err.message).not.toContain('secret123');
    });

    it('emits structured JSON lines respecting level filters and child context', () => {
      const emitted = [];
      const logger = createLogger(
        'test-svc',
        { instanceId: 'w1' },
        {
          format: 'json',
          level: 'warn',
          sink: (level, line, entry) => emitted.push({ level, line, entry }),
        }
      );

      logger.info('ignored_info', { a: 1 });
      expect(emitted).toHaveLength(0);

      const child = logger.child({ requestId: 'req-42' });
      child.warn('rate_limited', { token: 'secret', route: '/guilds' });

      expect(emitted).toHaveLength(1);
      const parsed = JSON.parse(emitted[0].line);
      expect(parsed.level).toBe('warn');
      expect(parsed.service).toBe('test-svc');
      expect(parsed.event).toBe('rate_limited');
      expect(parsed.instanceId).toBe('w1');
      expect(parsed.requestId).toBe('req-42');
      expect(parsed.token).toBe('[REDACTED]');
      expect(parsed.route).toBe('/guilds');
      expect(parsed.ts).toBeTruthy();
    });
  });

  describe('Express Correlation ID Middleware (X-Request-Id)', () => {
    const prevSecret = process.env.SESSION_SECRET;
    const prevDevAuth = process.env.ALLOW_DEV_AUTH;
    const prevClientId = process.env.DISCORD_CLIENT_ID;
    const prevClientSecret = process.env.DISCORD_CLIENT_SECRET;
    const prevRedirect = process.env.DISCORD_REDIRECT_URI;
    let server = null;
    let app = null;

    beforeEach(() => {
      process.env.SESSION_SECRET = 'wave4-session-secret-1234567890';
      delete process.env.ALLOW_DEV_AUTH;
      process.env.DISCORD_CLIENT_ID = '123456789012345678';
      process.env.DISCORD_CLIENT_SECRET = 'test-oauth-secret-wave4';
      process.env.DISCORD_REDIRECT_URI = 'http://127.0.0.1/auth/callback';
    });

    afterEach(async () => {
      app?.locals?.stopBackgroundTasks?.();
      if (server) {
        await new Promise((resolve) => server.close(resolve));
        server = null;
      }
      app = null;
      if (prevSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSecret;
      if (prevDevAuth === undefined) delete process.env.ALLOW_DEV_AUTH;
      else process.env.ALLOW_DEV_AUTH = prevDevAuth;
      if (prevClientId === undefined) delete process.env.DISCORD_CLIENT_ID;
      else process.env.DISCORD_CLIENT_ID = prevClientId;
      if (prevClientSecret === undefined) delete process.env.DISCORD_CLIENT_SECRET;
      else process.env.DISCORD_CLIENT_SECRET = prevClientSecret;
      if (prevRedirect === undefined) delete process.env.DISCORD_REDIRECT_URI;
      else process.env.DISCORD_REDIRECT_URI = prevRedirect;
    });

    it('echoes valid incoming X-Request-Id and generates UUID when missing or invalid', async () => {
      const configStore = {
        listGuildIds: async () => [],
        getGuildConfig: async () => ({}),
      };
      app = createServer({ configStore, stateStore: {}, redis: null });
      server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      const baseUrl = `http://127.0.0.1:${server.address().port}`;

      const validRes = await fetch(`${baseUrl}/health`, {
        headers: { 'X-Request-Id': 'trace-abc_123.9' },
      });
      expect(validRes.status).toBe(200);
      expect(validRes.headers.get('x-request-id')).toBe('trace-abc_123.9');

      const missingRes = await fetch(`${baseUrl}/health`);
      const generated1 = missingRes.headers.get('x-request-id');
      expect(generated1).toMatch(/^[0-9a-f-]{36}$/i);

      const invalidRes = await fetch(`${baseUrl}/api/guilds`, {
        headers: { 'X-Request-Id': 'bad header value with spaces!' },
      });
      expect(invalidRes.status).toBe(401);
      const generated2 = invalidRes.headers.get('x-request-id');
      expect(generated2).toMatch(/^[0-9a-f-]{36}$/i);
    });
  });

  describe('Analytics Period-over-Period Deltas (src/routes/analyticsRoutes.js)', () => {
    it('computePercentDelta handles zero baselines, increases, and decreases accurately', () => {
      expect(computePercentDelta(0, 0)).toBe(0);
      expect(computePercentDelta(15, 0)).toBe(100);
      expect(computePercentDelta(150, 100)).toBe(50);
      expect(computePercentDelta(75, 100)).toBe(-25);
      expect(computePercentDelta(10, 30)).toBe(-66.7);
    });

    it('fetchAnalytics calculates deltas comparing current vs previous window in one pipeline', async () => {
      const days = 7;
      const mockPipeline = vi.fn(async (cmds) => {
        expect(cmds).toHaveLength(days * 4 + 1);
        const results = cmds.map(() => ({ result: [] }));
        // Current window: 120 cmds, avg active users (4+6)/2 = 5, 30 econ, 12 daily mod
        results[0] = { result: ['commands', '80', 'economy', '20', 'moderation', '8'] };
        results[1] = { result: 4 };
        results[2] = { result: ['commands', '40', 'economy', '10', 'moderation', '4'] };
        results[3] = { result: 6 };

        // Previous window (offset = days * 2 = 14): 80 cmds, avg active users 4, 40 econ, 12 mod
        results[14] = { result: ['commands', '80', 'economy', '40', 'moderation', '12'] };
        results[15] = { result: 4 };

        results[results.length - 1] = { result: ['10:00', '5'] };
        return results;
      });

      const data = await fetchAnalytics(
        '987654321098765432',
        '7d',
        { pipeline: mockPipeline },
        { getAuditLogs: async () => [{ id: 'a1' }, { id: 'a2' }] }
      );

      expect(mockPipeline).toHaveBeenCalledTimes(1);
      expect(data.summary.commandsExecuted).toEqual({ value: 120, delta: 50 });
      expect(data.summary.activeUsers).toEqual({ value: 5, delta: 25 });
      expect(data.summary.economyTransactions).toEqual({ value: 30, delta: -25 });
      expect(data.summary.moderationActions).toEqual({ value: 14, delta: 0 });
    });
  });

  describe('Hybrid Distributed Cooldowns (src/cooldowns.js)', () => {
    it('keeps lightweight commands in RAM while syncing Riot/Game cooldowns via Redis SET PX NX + PTTL', async () => {
      const store = new Map();
      const mockRedis = {
        set: vi.fn(async (key, val, ...args) => {
          if (args.includes('NX') && store.has(key)) return null;
          store.set(key, val);
          return 'OK';
        }),
        pttl: vi.fn(async () => 12_500),
      };

      const workerA = new CommandCooldowns({ redis: mockRedis, mode: 'heavy' });
      const workerB = new CommandCooldowns({ redis: mockRedis, mode: 'heavy' });

      try {
        // Lightweight command 'ping' stays in RAM (0 Redis calls)
        const ping1 = await workerA.checkAsync({ guildId: 'g1', userId: 'u1', commandType: 'ping' });
        expect(ping1.allowed).toBe(true);
        expect(mockRedis.set).not.toHaveBeenCalled();

        // Heavy Riot command acquires distributed lock on workerA and blocks workerB via PTTL
        const lsdA = await workerA.checkAsync({ guildId: 'g1', userId: 'u1', commandType: 'lsd' });
        expect(lsdA.allowed).toBe(true);
        expect(mockRedis.set).toHaveBeenCalledTimes(1);

        const lsdB = await workerB.checkAsync({ guildId: 'g1', userId: 'u1', commandType: 'lsd' });
        expect(lsdB.allowed).toBe(false);
        expect(lsdB.retryAfterMs).toBe(12_500);

        // Local fast-path on workerB avoids hitting Redis again while still within cached window
        mockRedis.set.mockClear();
        const lsdBSecond = await workerB.checkAsync({ guildId: 'g1', userId: 'u1', commandType: 'lsd' });
        expect(lsdBSecond.allowed).toBe(false);
        expect(mockRedis.set).not.toHaveBeenCalled();
      } finally {
        workerA.destroy();
        workerB.destroy();
      }
    });

    it('supports mode=all and fails open to local Map if Redis throws', async () => {
      const failingRedis = {
        set: vi.fn(async () => {
          throw new Error('Redis timeout');
        }),
      };

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const tracker = new CommandCooldowns({ redis: failingRedis, mode: 'all' });

      try {
        const first = await tracker.checkAsync({ guildId: 'g1', userId: 'u9', commandType: 'ping' });
        expect(first.allowed).toBe(true);
        expect(failingRedis.set).toHaveBeenCalledTimes(1);

        // Local Map still enforces the cooldown locally after Redis error
        const second = await tracker.checkAsync({ guildId: 'g1', userId: 'u9', commandType: 'ping' });
        expect(second.allowed).toBe(false);
        expect(second.retryAfterMs).toBeGreaterThan(0);
      } finally {
        tracker.destroy();
        warnSpy.mockRestore();
      }
    });
  });
});
