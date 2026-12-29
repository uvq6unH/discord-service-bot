import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createServer } from '../src/server.js';
import { buildApiExplorerSpec } from '../src/routes/apiExplorerRoutes.js';

function createMemoryRedis() {
  const store = new Map();
  return {
    store,
    get: vi.fn(async (k) => (store.has(k) ? store.get(k) : null)),
    set: vi.fn(async (k, v) => {
      store.set(k, String(v));
      return 'OK';
    }),
    del: vi.fn(async (k) => (store.delete(k) ? 1 : 0)),
    expire: vi.fn(async () => 1),
    incr: vi.fn(async (k) => {
      const n = (parseInt(store.get(k) || '0', 10) || 0) + 1;
      store.set(k, String(n));
      return n;
    }),
    ping: vi.fn(async () => 'PONG'),
  };
}

function makeSignedCookie(sessionId, secret) {
  const sig = crypto.createHmac('sha256', secret).update(sessionId).digest('base64').replace(/=+$/, '');
  return `dsession=s%3A${sessionId}.${sig}`;
}

function seedSession(redis, sessionId, userId, csrfToken = 'csrf_explorer_token_123') {
  redis.store.set(
    `sess:${sessionId}`,
    JSON.stringify({
      cookie: { originalMaxAge: 86_400_000, expires: new Date(Date.now() + 86_400_000).toISOString(), httpOnly: true, path: '/' },
      user: { id: userId, username: 'User_' + userId, accessToken: 'tok_secret_value', expiresAt: Date.now() + 3_600_000 },
      csrfToken,
    })
  );
}

describe('Stealth Private API Explorer (apiExplorerRoutes.js)', () => {
  const savedEnv = { ...process.env };
  const secret = 'api-explorer-test-session-secret-32-chars-minimum!';
  const slug = 'stealth_console_9f8e7d6c5b4a3210';

  afterEach(() => {
    process.env = { ...savedEnv };
    vi.restoreAllMocks();
  });

  function setupEnv(extra = {}) {
    process.env.SESSION_SECRET = secret;
    process.env.DISCORD_CLIENT_ID = '111111111111111111';
    process.env.DISCORD_CLIENT_SECRET = 'client_secret_never_leak';
    process.env.DISCORD_REDIRECT_URI = 'http://localhost/auth/callback';
    process.env.DISCORD_PROXY_SECRET = 'proxy_secret_never_leak';
    process.env.ADMIN_USER_IDS = '900000000000000001';
    process.env.BOT_HEALTH_URL = 'https://bot-test.example.internal';
    process.env.DISCORD_API_BASE_URL = 'https://proxy-test.example.workers.dev/api/v10';
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  it('mounts nothing when API_CONSOLE_SECRET_PATH is missing or too short', async () => {
    setupEnv({ API_CONSOLE_SECRET_PATH: 'ab' });
    const redis = createMemoryRedis();
    const app = createServer({
      configStore: { listGuildIds: vi.fn(async () => []), getGuildConfig: vi.fn(async () => ({})), ready: Promise.resolve() },
      stateStore: { _useRedis: true },
      redis,
    });
    const server = app.listen(0);
    const { port } = server.address();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/ab/spec.json`);
      // Falls through to SPA catch-all (never serves explorer JSON spec)
      expect(res.headers.get('content-type') || '').not.toContain('application/json');
    } finally {
      server.close();
    }
  });

  it('supports short memorable slugs (e.g. /short_ops) with zero existence oracle for non-admins', async () => {
    setupEnv({ API_CONSOLE_SECRET_PATH: 'short_ops' });
    const redis = createMemoryRedis();
    seedSession(redis, 'sess_adm_short', '900000000000000001', 'csrf_short_123');
    const app = createServer({
      configStore: { listGuildIds: vi.fn(async () => []), getGuildConfig: vi.fn(async () => ({})), ready: Promise.resolve() },
      stateStore: { _useRedis: true },
      redis,
    });
    const server = app.listen(0);
    const { port } = server.address();
    try {
      const unauthSecret = await fetch(`http://127.0.0.1:${port}/short_ops`);
      const unauthRandom = await fetch(`http://127.0.0.1:${port}/nonexistent_random_slug`);
      expect(unauthSecret.status).toBe(unauthRandom.status);
      expect(unauthSecret.headers.get('content-type')).toBe(unauthRandom.headers.get('content-type'));
      expect(unauthSecret.headers.get('x-robots-tag')).toBeNull();
      expect(unauthSecret.headers.get('x-robots-tag')).toBe(unauthRandom.headers.get('x-robots-tag'));
      expect(unauthSecret.headers.get('cache-control')).toBe(unauthRandom.headers.get('cache-control'));
      expect(await unauthSecret.text()).toBe(await unauthRandom.text());

      const adm = await fetch(`http://127.0.0.1:${port}/short_ops`, {
        headers: { Cookie: makeSignedCookie('sess_adm_short', secret) },
      });
      expect(adm.status).toBe(200);
      expect(adm.headers.get('x-robots-tag')).toContain('noindex');
      expect(await adm.text()).toContain('PRIVATE API EXPLORER');
    } finally {
      server.close();
    }
  });

  it('returns byte-for-byte identical response to unknown paths for unauthenticated & non-admin callers, serves full explorer to Bot Admin, and enforces anti-SSRF + CSRF on /probe', async () => {
    setupEnv({ API_CONSOLE_SECRET_PATH: slug });
    const redis = createMemoryRedis();
    seedSession(redis, 'sess_regular', '200000000000000002', 'csrf_reg_123');
    seedSession(redis, 'sess_admin', '900000000000000001', 'csrf_adm_123');

    const app = createServer({
      configStore: { listGuildIds: vi.fn(async () => []), getGuildConfig: vi.fn(async () => ({})), ready: Promise.resolve() },
      stateStore: { _useRedis: true },
      redis,
    });
    const server = app.listen(0);
    const { port } = server.address();

    const origFetch = global.fetch;
    try {
      const fakeSlug = 'random_unknown_slug_xyz';
      const assertIdenticalGet = async (sub, headers = {}) => {
        const resSecret = await origFetch(`http://127.0.0.1:${port}/${slug}${sub}`, { headers });
        const resRandom = await origFetch(`http://127.0.0.1:${port}/${fakeSlug}${sub}`, { headers });
        expect(resSecret.status).toBe(resRandom.status);
        expect(resSecret.headers.get('content-type')).toBe(resRandom.headers.get('content-type'));
        expect(resSecret.headers.get('x-robots-tag')).toBeNull();
        expect(resSecret.headers.get('x-robots-tag')).toBe(resRandom.headers.get('x-robots-tag'));
        expect(resSecret.headers.get('cache-control')).toBe(resRandom.headers.get('cache-control'));
        expect(await resSecret.text()).toBe(await resRandom.text());
      };

      // 1. Unauthenticated -> byte-for-byte identical to unknown paths (zero existence oracle)
      for (const sub of ['', '/spec.json', '/app.js']) {
        await assertIdenticalGet(sub);
      }
      const unauthProbe = await origFetch(`http://127.0.0.1:${port}/${slug}/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'redis_ping' }),
      });
      const unauthFakeProbe = await origFetch(`http://127.0.0.1:${port}/${fakeSlug}/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'redis_ping' }),
      });
      expect(unauthProbe.status).toBe(404);
      expect(unauthProbe.status).toBe(unauthFakeProbe.status);
      expect(unauthProbe.headers.get('content-type')).toBe(unauthFakeProbe.headers.get('content-type'));
      expect(unauthProbe.headers.get('x-robots-tag')).toBeNull();
      expect(unauthProbe.headers.get('cache-control')).toBe(unauthFakeProbe.headers.get('cache-control'));

      // 2. Logged-in non-Bot-Admin -> byte-for-byte identical to unknown paths (zero existence oracle)
      const regCookie = makeSignedCookie('sess_regular', secret);
      for (const sub of ['', '/spec.json', '/app.js']) {
        await assertIdenticalGet(sub, { Cookie: regCookie });
      }
      const regProbe = await origFetch(`http://127.0.0.1:${port}/${slug}/probe`, {
        method: 'POST',
        headers: { Cookie: regCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'redis_ping' }),
      });
      const regFakeProbe = await origFetch(`http://127.0.0.1:${port}/${fakeSlug}/probe`, {
        method: 'POST',
        headers: { Cookie: regCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'redis_ping' }),
      });
      expect(regProbe.status).toBe(404);
      expect(regProbe.status).toBe(regFakeProbe.status);
      expect(regProbe.headers.get('content-type')).toBe(regFakeProbe.headers.get('content-type'));
      expect(regProbe.headers.get('x-robots-tag')).toBeNull();
      expect(regProbe.headers.get('cache-control')).toBe(regFakeProbe.headers.get('cache-control'));
      expect(redis.ping).not.toHaveBeenCalled();

      // 3. Bot Admin -> 200 HTML (no inline script), JS, and Spec (no leaked secrets)
      const admCookie = makeSignedCookie('sess_admin', secret);
      const htmlRes = await origFetch(`http://127.0.0.1:${port}/${slug}`, { headers: { Cookie: admCookie } });
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get('x-robots-tag')).toContain('noindex');
      expect(htmlRes.headers.get('cache-control')).toContain('no-store');
      const html = await htmlRes.text();
      expect(html).toContain(`<script src="/${slug}/app.js" defer></script>`);
      expect(html).not.toMatch(/<script>(?!\s*<\/script>)/i);

      const jsRes = await origFetch(`http://127.0.0.1:${port}/${slug}/app.js`, { headers: { Cookie: admCookie } });
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get('content-type')).toContain('application/javascript');
      const jsText = await jsRes.text();
      expect(() => new Function(jsText)).not.toThrow();
      expect(jsText).toContain('formatQueryParams');
      expect(jsText).toContain('%7BguildId%7D');
      expect(jsText).toContain('text/event-stream');
      expect(jsText).toContain('arrayBuffer');
      expect(jsText).toContain('runSafeSmokeTest');

      const specRes = await origFetch(`http://127.0.0.1:${port}/${slug}/spec.json`, { headers: { Cookie: admCookie } });
      expect(specRes.status).toBe(200);
      const specText = await specRes.text();
      expect(specText).not.toContain('proxy_secret_never_leak');
      expect(specText).not.toContain('client_secret_never_leak');
      const spec = JSON.parse(specText);
      const services = new Set(spec.groups.map((g) => g.service));
      expect(services.has('dashboard')).toBe(true);
      expect(services.has('bot')).toBe(true);
      expect(services.has('cloudflare')).toBe(true);

      // 4. POST /probe requires CSRF (403 without token)
      const noCsrfProbe = await origFetch(`http://127.0.0.1:${port}/${slug}/probe`, {
        method: 'POST',
        headers: { Cookie: admCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'redis_ping' }),
      });
      expect(noCsrfProbe.status).toBe(403);

      // 5. POST /probe rejects arbitrary/unknown target (anti-SSRF)
      const badTarget = await origFetch(`http://127.0.0.1:${port}/${slug}/probe`, {
        method: 'POST',
        headers: { Cookie: admCookie, 'X-CSRF-Token': 'csrf_adm_123', 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'http://169.254.169.254/latest/meta-data/' }),
      });
      expect(badTarget.status).toBe(400);

      // 6. POST /probe dash_health & redis_ping succeed
      const dashHealthProbe = await origFetch(`http://127.0.0.1:${port}/${slug}/probe`, {
        method: 'POST',
        headers: { Cookie: admCookie, 'X-CSRF-Token': 'csrf_adm_123', 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'dash_health' }),
      });
      expect(dashHealthProbe.status).toBe(200);
      expect(await dashHealthProbe.json()).toMatchObject({ target: 'dash_health', ok: true, status: 200, body: { status: 'ok', via: 'server_probe' } });

      const pingRes = await origFetch(`http://127.0.0.1:${port}/${slug}/probe`, {
        method: 'POST',
        headers: { Cookie: admCookie, 'X-CSRF-Token': 'csrf_adm_123', 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'redis_ping' }),
      });
      expect(pingRes.status).toBe(200);
      expect(await pingRes.json()).toMatchObject({ target: 'redis_ping', ok: true, status: 200, body: { result: 'PONG' } });

      // 7. POST /probe bot_health & cf_auth_reject use redirect: 'manual' and leak no proxy secret
      const spyFetch = vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
        if (String(url).startsWith('https://bot-test.example.internal/health')) {
          expect(init.redirect).toBe('manual');
          return new Response(JSON.stringify({ status: 'ok', bot: 'Bot#0001' }), { status: 200 });
        }
        if (String(url).startsWith('https://proxy-test.example.workers.dev/api/v10/users/@me')) {
          expect(init.redirect).toBe('manual');
          expect(init.headers).toBeUndefined();
          return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
        }
        return origFetch(url, init);
      });

      const botProbe = await origFetch(`http://127.0.0.1:${port}/${slug}/probe`, {
        method: 'POST',
        headers: { Cookie: admCookie, 'X-CSRF-Token': 'csrf_adm_123', 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'bot_health' }),
      });
      expect(botProbe.status).toBe(200);
      expect(await botProbe.json()).toMatchObject({ target: 'bot_health', ok: true, status: 200 });

      const cfProbe = await origFetch(`http://127.0.0.1:${port}/${slug}/probe`, {
        method: 'POST',
        headers: { Cookie: admCookie, 'X-CSRF-Token': 'csrf_adm_123', 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'cf_auth_reject' }),
      });
      expect(cfProbe.status).toBe(200);
      expect(await cfProbe.json()).toMatchObject({ target: 'cf_auth_reject', ok: true, status: 401, body: { verified: true } });
      expect(spyFetch).toHaveBeenCalled();
    } finally {
      server.close();
    }
  });

  it('has zero references inside dashboard/src/ (cannot be discovered from web SPA)', () => {
    const walk = (dir) => {
      const out = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(full));
        else if (/\.(js|jsx|ts|tsx|css|html)$/.test(entry.name)) out.push(full);
      }
      return out;
    };
    const files = walk(path.join(process.cwd(), 'dashboard/src'));
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content).not.toContain('API_CONSOLE_SECRET_PATH');
      expect(content).not.toContain('apiExplorer');
    }
    expect(buildApiExplorerSpec({}).meta.botHealthConfigured).toBe(false);
  });
});
