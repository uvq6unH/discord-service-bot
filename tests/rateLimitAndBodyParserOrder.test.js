import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer } from '../src/server.js';

function createCountingRedis() {
  const counts = new Map();
  const kv = new Map();
  return {
    counts,
    kv,
    get: async (k) => kv.get(k) ?? null,
    set: async (k, v) => { kv.set(k, String(v)); return 'OK'; },
    del: async (k) => { kv.delete(k); return 1; },
    expire: async () => 1,
    incr: async (k) => {
      const next = (counts.get(k) || 0) + 1;
      counts.set(k, next);
      return next;
    },
    hgetall: async () => null,
    eval: async (_script, _numKeys, key, ...args) => {
      // Rate limiter Lua: incr + expire, returns current count
      if (String(key).includes('ratelimit') || String(key).includes('api-')) {
        const next = (counts.get(key) || 0) + 1;
        counts.set(key, next);
        return next;
      }
      void args;
      return 1;
    },
  };
}

describe('Item 7: Rate limiting & auth strictly before large JSON body parsers (1x per limiter)', () => {
  const prevEnv = {};
  const keys = ['DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET', 'DISCORD_REDIRECT_URI', 'SESSION_SECRET', 'NODE_ENV', 'ALLOW_DEV_AUTH', 'DEV_USER_ID', 'DEV_USERNAME', 'ADMIN_USER_IDS'];

  beforeEach(() => {
    for (const k of keys) prevEnv[k] = process.env[k];
    process.env.DISCORD_CLIENT_ID = '111111111111111111';
    process.env.DISCORD_CLIENT_SECRET = 'test-client-secret-placeholder';
    process.env.DISCORD_REDIRECT_URI = 'http://127.0.0.1/auth/callback';
    process.env.SESSION_SECRET = 'test-session-secret-min-32-characters-long';
    process.env.NODE_ENV = 'test';
    delete process.env.ALLOW_DEV_AUTH;
    delete process.env.ADMIN_USER_IDS;
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  async function withServer(redis, run) {
    const configStore = {
      listGuildIds: async () => ['111111111111111101'],
      getGuildConfig: async () => ({ archived: false }),
    };
    const app = createServer({ configStore, stateStore: null, redis });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      await run(base);
    } finally {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
    }
  }

  it('rejects unauthenticated large (>128KB) POSTs to reminder-images and bot-profile with 401 before body parsing', async () => {
    const redis = createCountingRedis();
    const bigPayload = JSON.stringify({ dataUri: 'data:image/png;base64,' + 'A'.repeat(400_000) });

    await withServer(redis, async (base) => {
      const r1 = await fetch(`${base}/api/guilds/111111111111111101/reminder-images`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bigPayload,
      });
      expect(r1.status).toBe(401);

      const r2 = await fetch(`${base}/api/system/bot-profile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bigPayload,
      });
      expect(r2.status).toBe(401);
    });
  });

  it('counts each /api request against preAuthApiRateLimit strictly once (exact threshold 240 -> 429 at 241)', async () => {
    const redis = createCountingRedis();
    await withServer(redis, async (base) => {
      // Single request increments preAuthApiRateLimit by exactly 1
      const rFirst = await fetch(`${base}/api/invite-url?guildId=111111111111111101`);
      expect(rFirst.status).toBe(401);
      const preAuthKeys = [...redis.counts.keys()].filter((k) => k.includes('api-preauth-ip'));
      expect(preAuthKeys).toHaveLength(1);
      expect(redis.counts.get(preAuthKeys[0])).toBe(1);

      // Set counter to 239 -> next request (240th) still passes limiter (gets 401), 241st hits 429
      redis.counts.set(preAuthKeys[0], 239);
      const r240 = await fetch(`${base}/api/invite-url?guildId=111111111111111101`);
      expect(r240.status).toBe(401);
      expect(redis.counts.get(preAuthKeys[0])).toBe(240);

      // 241st with invalid huge JSON body MUST return 429 BEFORE express.json parses it!
      const r241 = await fetch(`${base}/api/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid-json-' + 'x'.repeat(200_000),
      });
      expect(r241.status).toBe(429);
    });
  });

  it('counts authenticated writeRateLimit strictly once per request on reminder-images', async () => {
    delete process.env.DISCORD_CLIENT_SECRET;
    delete process.env.DISCORD_REDIRECT_URI;
    process.env.ALLOW_DEV_AUTH = 'true';
    process.env.DEV_USER_ID = '222222222222222201';
    process.env.DEV_USERNAME = 'RateTester';

    const redis = createCountingRedis();
    await withServer(redis, async (base) => {
      const r = await fetch(`${base}/api/guilds/111111111111111101/reminder-images`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      // Missing CSRF token -> 403, but writeRateLimit ran exactly once before csrf/body parser
      expect(r.status).toBe(403);
      const writeKeys = [...redis.counts.keys()].filter((k) => k.includes('api-write'));
      expect(writeKeys).toHaveLength(1);
      expect(redis.counts.get(writeKeys[0])).toBe(1);
    });
  });
});
