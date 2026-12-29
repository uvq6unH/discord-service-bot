import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import http from 'node:http';
import { createServer } from '../src/server.js';

const ADMIN_A = '111111111111111111';
const ADMIN_B = '222222222222222222';
const SESS_A = 'sess_h02_admin_a';
const SESS_B = 'sess_h02_admin_b';

function signCookie(sessionId) {
  const secret = process.env.SESSION_SECRET;
  const hash = crypto.createHmac('sha256', secret).update(sessionId).digest('base64').replace(/\=+$/, '');
  return `dsession=s%3A${sessionId}.${hash}`;
}

function makeMockRedis(overrides = {}) {
  const store = new Map([
    [
      `sess:${SESS_A}`,
      JSON.stringify({
        cookie: { originalMaxAge: 3600000, expires: new Date(Date.now() + 3600000).toISOString(), httpOnly: true },
        user: { id: ADMIN_A, username: 'AdminA', accessToken: 'tokA', expiresAt: Date.now() + 3600000 },
      }),
    ],
    [
      `sess:${SESS_B}`,
      JSON.stringify({
        cookie: { originalMaxAge: 3600000, expires: new Date(Date.now() + 3600000).toISOString(), httpOnly: true },
        user: { id: ADMIN_B, username: 'AdminB', accessToken: 'tokB', expiresAt: Date.now() + 3600000 },
      }),
    ],
    ['bot:app_owner_ids', JSON.stringify([ADMIN_A, ADMIN_B])],
  ]);

  return {
    store,
    get: vi.fn(async (k) => (store.has(k) ? store.get(k) : null)),
    mget: vi.fn(async (...keys) => keys.map((k) => (store.has(k) ? store.get(k) : null))),
    set: vi.fn(async (k, v) => {
      store.set(k, typeof v === 'string' ? v : JSON.stringify(v));
      return 'OK';
    }),
    del: vi.fn(async (k) => (store.delete(k) ? 1 : 0)),
    expire: vi.fn(async () => 1),
    lrange: vi.fn(async () => []),
    lpush: vi.fn(async () => 1),
    ltrim: vi.fn(async () => 1),
    sadd: vi.fn(async () => 1),
    _request: vi.fn(async () => null),
    ...overrides,
  };
}

function openSse(baseUrl, cookie) {
  return new Promise((resolve, reject) => {
    const url = new URL(`${baseUrl}/api/system/logs/stream`);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'GET',
        headers: { Cookie: cookie, Accept: 'text/event-stream' },
      },
      (res) => {
        if (res.statusCode !== 200) {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => { body += chunk; });
          res.on('end', () => resolve({ req, res, status: res.statusCode, body }));
          return;
        }
        // Wait for first chunk (init or flushed headers)
        res.once('data', (chunk) => {
          resolve({ req, res, status: res.statusCode, firstChunk: chunk.toString('utf8') });
        });
        res.once('error', () => {});
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('H-02: SSE /api/system/logs/stream early-disconnect leak & stream caps', () => {
  let app;
  let server;
  let baseUrl;
  let openHandles = [];

  function track(handle) {
    openHandles.push(handle);
    return handle;
  }

  function closeHandle(handle) {
    return new Promise((resolve) => {
      if (!handle) return resolve();
      try { handle.res?.destroy(); } catch { /* ignore */ }
      try { handle.req?.destroy(); } catch { /* ignore */ }
      setTimeout(resolve, 25);
    });
  }

  async function bootServer(redis) {
    process.env.SESSION_SECRET = 'super_secret_session_key_that_is_at_least_32_characters_long';
    process.env.DISCORD_CLIENT_ID = '123456789012345678';
    process.env.DISCORD_CLIENT_SECRET = 'client_secret_xyz';
    process.env.DISCORD_REDIRECT_URI = 'http://localhost/callback';

    app = createServer({
      configStore: { _redis: redis, getGuildConfig: vi.fn(async () => ({ enabled: true })), updateGuildConfig: vi.fn(async (_g, p) => p) },
      stateStore: { getBalance: vi.fn(async () => ({ silver: 0, gold: 0 })) },
      redis,
    });
    app.locals.sseHeartbeatMs = 80;

    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  }

  beforeEach(() => {
    openHandles = [];
  });

  afterEach(async () => {
    for (const h of openHandles) {
      await closeHandle(h);
    }
    openHandles = [];
    app?.locals?.stopBackgroundTasks?.();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
      server = null;
    }
  });

  it('cleans up activeSseResponses and does not leak timers when client disconnects before getLiveLogs resolves', async () => {
    let resolveLrange;
    let lrangeEnteredResolve;
    const lrangeEntered = new Promise((r) => { lrangeEnteredResolve = r; });
    const lrangePromise = new Promise((r) => { resolveLrange = r; });

    const redis = makeMockRedis({
      lrange: vi.fn(() => {
        lrangeEnteredResolve();
        return lrangePromise;
      }),
    });
    await bootServer(redis);

    const url = new URL(`${baseUrl}/api/system/logs/stream`);
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'GET',
      headers: { Cookie: signCookie(SESS_A), Accept: 'text/event-stream' },
    });
    req.on('error', () => {});
    req.end();

    // Wait until server entered await getLiveLogs(redis)
    await lrangeEntered;
    expect(redis.lrange).toHaveBeenCalledTimes(1);

    // Client aborts BEFORE lrange resolves
    req.destroy();
    await new Promise((r) => setTimeout(r, 40));

    // Now resolve lrange and give server time to finish handler
    resolveLrange([JSON.stringify({ id: 'log1', type: 'INFO', message: 'late' })]);
    await new Promise((r) => setTimeout(r, 60));

    expect(app.locals._activeSseResponses.size).toBe(0);
    expect(redis.lrange).toHaveBeenCalledTimes(1);
  });

  it('enforces max 3 SSE streams per user (4th returns 429 SSE_USER_LIMIT) and frees slot on close', async () => {
    const redis = makeMockRedis();
    await bootServer(redis);

    const s1 = track(await openSse(baseUrl, signCookie(SESS_A)));
    const s2 = track(await openSse(baseUrl, signCookie(SESS_A)));
    const s3 = track(await openSse(baseUrl, signCookie(SESS_A)));
    expect(s1.status).toBe(200);
    expect(s2.status).toBe(200);
    expect(s3.status).toBe(200);

    const s4 = await openSse(baseUrl, signCookie(SESS_A));
    expect(s4.status).toBe(429);
    expect(JSON.parse(s4.body).code).toBe('SSE_USER_LIMIT');

    await closeHandle(s1);
    const s5 = track(await openSse(baseUrl, signCookie(SESS_A)));
    expect(s5.status).toBe(200);
  });

  it('enforces max 5 global SSE streams across users (6th returns 429 SSE_SERVER_LIMIT)', async () => {
    const redis = makeMockRedis();
    await bootServer(redis);

    const a1 = track(await openSse(baseUrl, signCookie(SESS_A)));
    const a2 = track(await openSse(baseUrl, signCookie(SESS_A)));
    const a3 = track(await openSse(baseUrl, signCookie(SESS_A)));
    const b1 = track(await openSse(baseUrl, signCookie(SESS_B)));
    const b2 = track(await openSse(baseUrl, signCookie(SESS_B)));
    expect([a1.status, a2.status, a3.status, b1.status, b2.status]).toEqual([200, 200, 200, 200, 200]);

    const b3 = await openSse(baseUrl, signCookie(SESS_B));
    expect(b3.status).toBe(429);
    expect(JSON.parse(b3.body).code).toBe('SSE_SERVER_LIMIT');
  });
});
