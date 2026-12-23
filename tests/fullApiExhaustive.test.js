import http from 'node:http';
import crypto from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer } from '../src/server.js';
import { ConfigStore } from '../src/configStore.js';
import { buildApiExplorerSpec } from '../src/routes/apiExplorerRoutes.js';
import cfWorker from '../cloudflare-worker/discord-proxy.js';

function createFullMemoryRedis() {
  const strings = new Map();
  const lists = new Map();
  const sets = new Map();
  const hashes = new Map();

  const redis = {
    strings,
    lists,
    sets,
    hashes,
    ping: vi.fn(async () => 'PONG'),
    get: vi.fn(async (k) => (strings.has(k) ? strings.get(k) : null)),
    mget: vi.fn(async (...keys) => keys.flat().map((k) => (strings.has(k) ? strings.get(k) : null))),
    set: vi.fn(async (k, v, ...args) => {
      if (args.includes('NX') && strings.has(k)) return null;
      strings.set(k, String(v));
      return 'OK';
    }),
    del: vi.fn(async (...keys) => {
      let count = 0;
      for (const k of keys.flat()) {
        if (strings.delete(k)) count += 1;
        if (lists.delete(k)) count += 1;
        if (sets.delete(k)) count += 1;
        if (hashes.delete(k)) count += 1;
      }
      return count;
    }),
    expire: vi.fn(async () => 1),
    incr: vi.fn(async (k) => {
      const n = (parseInt(strings.get(k) || '0', 10) || 0) + 1;
      strings.set(k, String(n));
      return n;
    }),
    rpush: vi.fn(async (k, ...vals) => {
      const arr = lists.get(k) || [];
      arr.push(...vals.map(String));
      lists.set(k, arr);
      return arr.length;
    }),
    lpush: vi.fn(async (k, ...vals) => {
      const arr = lists.get(k) || [];
      for (const v of vals) arr.unshift(String(v));
      lists.set(k, arr);
      return arr.length;
    }),
    lrange: vi.fn(async (k, start = 0, stop = -1) => {
      const arr = lists.get(k) || [];
      const end = stop < 0 ? arr.length + stop : stop;
      return arr.slice(Math.max(0, start), end + 1);
    }),
    ltrim: vi.fn(async (k, start, stop) => {
      const arr = lists.get(k) || [];
      const end = stop < 0 ? arr.length + stop : stop;
      lists.set(k, arr.slice(Math.max(0, start), end + 1));
      return 'OK';
    }),
    sadd: vi.fn(async (k, ...members) => {
      let s = sets.get(k);
      if (!s) {
        s = new Set();
        sets.set(k, s);
      }
      let added = 0;
      for (const m of members.flat()) {
        const sm = String(m);
        if (!s.has(sm)) {
          s.add(sm);
          added += 1;
        }
      }
      return added;
    }),
    srem: vi.fn(async (k, ...members) => {
      const s = sets.get(k);
      if (!s) return 0;
      let removed = 0;
      for (const m of members.flat()) {
        if (s.delete(String(m))) removed += 1;
      }
      return removed;
    }),
    smembers: vi.fn(async (k) => Array.from(sets.get(k) || [])),
    scard: vi.fn(async (k) => (sets.get(k)?.size || 0)),
    hgetall: vi.fn(async (k) => {
      const obj = hashes.get(k);
      if (!obj) return [];
      const flat = [];
      for (const [fk, fv] of Object.entries(obj)) {
        flat.push(fk, String(fv));
      }
      return flat;
    }),
    eval: vi.fn(async (script, numKeys, ...rest) => {
      const keys = rest.slice(0, numKeys);
      const args = rest.slice(numKeys);
      if (script.includes('hget", key, "version"')) {
        const key = keys[0];
        const [version, data, , fetchedAt] = args;
        const curr = hashes.get(key) || {};
        if (!curr.version || Number(version) > Number(curr.version)) {
          hashes.set(key, { version: String(version), data: String(data), fetchedAt: String(fetchedAt) });
          return 1;
        }
        return 0;
      }
      if (script.includes("redis.call('INCR', KEYS[1])")) {
        const key = keys[0];
        const next = (parseInt(strings.get(key) || '0', 10) || 0) + 1;
        strings.set(key, String(next));
        return next;
      }
      if (script.includes('ERR_CORRUPT_CONFIG_INDEX')) {
        const key = keys[0];
        const gid = String(args[0]);
        const raw = strings.get(key);
        const ids = raw ? JSON.parse(raw) : [];
        if (!ids.includes(gid)) ids.push(gid);
        const next = JSON.stringify(ids);
        strings.set(key, next);
        return next;
      }
      if (script.includes('"del"') && script.includes('KEYS[1]')) {
        const key = keys[0];
        if (strings.get(key) === String(args[0])) {
          strings.delete(key);
          return 1;
        }
        return 0;
      }
      if (script.includes('"expire"') && script.includes('KEYS[1]')) {
        return strings.get(keys[0]) === String(args[0]) ? 1 : 0;
      }
      throw new Error(`Unexpected Lua script in mock Redis: ${script.slice(0, 60)}`);
    }),
    scan: vi.fn(async (_cursor, opts = {}) => {
      const pattern = String(opts?.match || '*');
      const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
      const all = Array.from(strings.keys()).filter((k) => re.test(k));
      return ['0', all];
    }),
    pipeline: vi.fn(async (commands = []) => {
      const results = [];
      for (const cmd of commands) {
        const [opRaw, ...args] = cmd;
        const op = String(opRaw || '').toUpperCase();
        if (op === 'GET') results.push(await redis.get(args[0]));
        else if (op === 'SET') results.push(await redis.set(args[0], args[1], ...args.slice(2)));
        else if (op === 'DEL') results.push(await redis.del(args[0]));
        else if (op === 'HGETALL') results.push(await redis.hgetall(args[0]));
        else if (op === 'SCARD') results.push(await redis.scard(args[0]));
        else if (op === 'SMEMBERS') results.push(await redis.smembers(args[0]));
        else if (op === 'LRANGE') results.push(await redis.lrange(args[0], args[1], args[2]));
        else if (op === 'RPUSH') results.push(await redis.rpush(args[0], ...args.slice(1)));
        else if (op === 'LPUSH') results.push(await redis.lpush(args[0], ...args.slice(1)));
        else results.push(null);
      }
      return results;
    }),
  };

  return redis;
}

function makeSignedCookie(sessionId, secret) {
  const sig = crypto.createHmac('sha256', secret).update(sessionId).digest('base64').replace(/=+$/, '');
  return `dsession=s%3A${sessionId}.${sig}`;
}

function seedSession(redis, sessionId, userId, csrfToken = 'csrf_full_api_test_token') {
  redis.strings.set(
    `sess:${sessionId}`,
    JSON.stringify({
      cookie: {
        originalMaxAge: 86_400_000,
        expires: new Date(Date.now() + 86_400_000).toISOString(),
        httpOnly: true,
        path: '/',
      },
      user: {
        id: userId,
        username: `Admin_${userId}`,
        avatar: 'abc123',
        accessToken: 'oauth_tok_secret',
        expiresAt: Date.now() + 3_600_000,
      },
      csrfToken,
    })
  );
}

function findEndpoint(spec, id) {
  for (const g of spec.groups || []) {
    const found = (g.endpoints || []).find((e) => e.id === id);
    if (found) return found;
  }
  return null;
}

describe('Exhaustive Full-API End-to-End Test Suite', () => {
  const savedEnv = { ...process.env };
  const secret = 'exhaustive-api-test-session-secret-32-chars-min!';
  const slug = 'stealth_full_api_probe_01';
  const adminUserId = '900000000000000001';
  const guildId = '123456789012345678';
  const otherGuildId = '223456789012345678';
  const channelId = '333456789012345678';
  const adminRoleId = '444456789012345678';
  const safeRoleId = '555456789012345678';
  const csrfToken = 'csrf_full_api_test_token';

  let mockUpstream;
  let upstreamBase;
  let origFetch;

  beforeEach(async () => {
    origFetch = global.fetch;
    mockUpstream = http.createServer((req, res) => {
      const url = req.url || '/';
      if (url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', bot: 'TestBot#0001', guilds: 3, uptime: 42 }));
        return;
      }
      if (url === '/ready') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ready', botReady: true, shuttingDown: false, redis: 'ok' }));
        return;
      }
      if (url === '/api/v10/users/@me') {
        const providedSecret = req.headers['x-proxy-secret'];
        if (providedSecret === 'proxy_secret_never_leak') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: '401: Unauthorized', code: 0 }));
          return;
        }
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized: proxy secret missing or invalid' }));
        return;
      }
      if (url === '/api/v10/oauth2/token' && req.method === 'POST') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    });
    await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
    const { port } = mockUpstream.address();
    upstreamBase = `http://127.0.0.1:${port}`;

    process.env.SESSION_SECRET = secret;
    process.env.NODE_ENV = 'test';
    process.env.DISCORD_CLIENT_ID = '111111111111111111';
    process.env.DISCORD_CLIENT_SECRET = 'client_secret_never_leak';
    process.env.DISCORD_REDIRECT_URI = 'http://localhost/auth/callback';
    process.env.DISCORD_PROXY_SECRET = 'proxy_secret_never_leak';
    process.env.ADMIN_USER_IDS = `${adminUserId},900000000000000002`;
    process.env.API_CONSOLE_SECRET_PATH = slug;
    process.env.CONFIG_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.BOT_HEALTH_URL = upstreamBase;
    process.env.DISCORD_API_BASE_URL = `${upstreamBase}/api/v10`;
    process.env.KEEPALIVE_CHANNEL_ID = channelId;
  });

  afterEach(async () => {
    global.fetch = origFetch;
    process.env = { ...savedEnv };
    vi.restoreAllMocks();
    if (mockUpstream) {
      await new Promise((resolve) => mockUpstream.close(resolve));
      mockUpstream = null;
    }
  });

  it('exercises EVERY Dashboard Express endpoint, Private API Explorer route/spec, SSE stream, binary image, and all 5 server probes', async () => {
    const redis = createFullMemoryRedis();
    const configStore = new ConfigStore(null, { redis });
    await configStore.ready;

    // Seed authenticated Bot Admin session + second session for logout test
    seedSession(redis, 'sess_adm_main', adminUserId, csrfToken);
    seedSession(redis, 'sess_adm_logout', adminUserId, 'csrf_logout_token');
    const admCookie = makeSignedCookie('sess_adm_main', secret);
    const logoutCookie = makeSignedCookie('sess_adm_logout', secret);

    // Seed OAuth guilds cache (owner of guildId only, NOT otherGuildId) in Redis hash auth:guilds:{userId}
    const seedOAuthGuilds = () => {
      redis.hashes.set(`auth:guilds:${adminUserId}`, {
        version: String(Date.now()),
        data: JSON.stringify([{ id: guildId, name: 'Test Guild', icon: null, owner: true, permissions: '8' }]),
        fetchedAt: String(Date.now()),
      });
    };
    seedOAuthGuilds();

    // Seed Discord guild_cache (channels + roles + chunked members)
    redis.strings.set(
      `guild_cache:${guildId}`,
      JSON.stringify({
        id: guildId,
        name: 'Test Guild',
        ownerId: adminUserId,
        updatedAt: new Date().toISOString(),
        channels: [
          { id: channelId, name: 'general', type: 0 },
        ],
        roles: [
          { id: adminRoleId, name: 'SuperAdmin', permissions: String(0x8n) },
          { id: safeRoleId, name: 'Member', permissions: '0' },
        ],
      })
    );
    redis.strings.set(`guild_cache:${guildId}:members:meta`, JSON.stringify({ chunks: 1, total: 2, updatedAt: new Date().toISOString() }));
    redis.strings.set(
      `guild_cache:${guildId}:members:p:0`,
      JSON.stringify([
        { id: adminUserId, username: 'Alice', displayName: 'Alice Owner', bot: false, roles: [] },
        { id: '666456789012345678', username: 'Bob', displayName: 'Bob Member', bot: false, roles: [safeRoleId] },
      ])
    );

    // Seed bot heartbeat & telemetry
    redis.strings.set('heartbeat:bot', JSON.stringify({
      ts: new Date().toISOString(),
      uptimeS: 120,
      guilds: 1,
      ping: 42,
      riotApiKeyConfigured: true,
    }));
    const today = new Date().toISOString().slice(0, 10);
    redis.hashes.set(`telemetry:guild:${guildId}:daily:${today}`, { commands: '12', economy: '3', moderation: '1' });

    let shuttingDownFlag = false;
    const stateStore = {
      _useRedis: true,
      _k: { ticketCounter: (gid) => `{guild:${gid}}:tickets:nextNumber` },
      _rGet: async (k) => redis.get(k),
      getRankedUserCount: async () => 5,
      getAuditLogs: async () => [],
    };
    redis.strings.set(`{guild:${guildId}}:tickets:nextNumber`, '7');

    const app = createServer({
      configStore,
      stateStore,
      redis,
      isShuttingDown: () => shuttingDownFlag,
    });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    const spec = buildApiExplorerSpec(process.env);

    const api = async (method, urlPath, { cookie = admCookie, csrf = csrfToken, body, rawHeaders = {} } = {}) => {
      const headers = { ...rawHeaders };
      if (cookie) headers.Cookie = cookie;
      if (csrf && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) headers['X-CSRF-Token'] = csrf;
      const opts = { method, headers };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        opts.body = typeof body === 'string' ? body : JSON.stringify(body);
      }
      return origFetch(`${base}${urlPath}`, opts);
    };

    try {
      // ── 1. Health & Readiness ──────────────────────────────────────────────
      const hRes = await api('GET', '/health', { cookie: '' });
      expect(hRes.status).toBe(200);
      expect((await hRes.json()).status).toBe('ok');

      const rOk = await api('GET', '/ready', { cookie: '' });
      expect(rOk.status).toBe(200);
      expect(await rOk.json()).toEqual({ status: 'ready', redis: 'ok' });

      shuttingDownFlag = true;
      const rDrain = await api('GET', '/ready', { cookie: '' });
      expect(rDrain.status).toBe(503);
      expect((await rDrain.json()).reason).toBe('shutting_down');
      shuttingDownFlag = false;

      redis.ping.mockRejectedValueOnce(new Error('redis down'));
      const rErr = await api('GET', '/ready', { cookie: '' });
      expect(rErr.status).toBe(503);
      expect((await rErr.json()).redis).toBe('error');

      // ── 2. Auth, CSRF, Invite URL ─────────────────────────────────────────
      expect((await api('GET', '/api/guilds', { cookie: '' })).status).toBe(401);

      const meUnauth = await api('GET', '/auth/me', { cookie: '' });
      expect(meUnauth.status).toBe(401);
      expect(await meUnauth.json()).toMatchObject({ loggedIn: false });

      const meAuth = await api('GET', '/auth/me');
      expect(meAuth.status).toBe(200);
      expect(await meAuth.json()).toMatchObject({ loggedIn: true, id: adminUserId, isBotAdmin: true });

      const diagRes = await api('GET', '/auth/diag');
      expect(diagRes.status).toBe(200);
      expect((await diagRes.json()).ok).toBe(true);

      const csrfRes = await api('GET', '/api/csrf-token');
      expect(csrfRes.status).toBe(200);
      expect((await csrfRes.json()).csrfToken).toBe(csrfToken);

      expect((await api('GET', '/api/invite-url?guildId=not-a-snowflake')).status).toBe(400);
      const inviteRes = await api('GET', `/api/invite-url?guildId=${guildId}`);
      expect(inviteRes.status).toBe(200);
      expect((await inviteRes.json()).url).toContain(`guild_id=${guildId}`);

      expect((await api('GET', '/auth/logout')).status).toBe(405);
      expect((await api('POST', '/auth/logout', { cookie: logoutCookie, csrf: '' })).status).toBe(403);
      const logoutOk = await api('POST', '/auth/logout', { cookie: logoutCookie, csrf: 'csrf_logout_token' });
      expect(logoutOk.status).toBe(200);
      expect((await api('GET', '/auth/me', { cookie: logoutCookie })).status).toBe(401);

      // Restore OAuth guilds cache (cleared by logout of same userId)
      seedOAuthGuilds();

      // ── 3. Guilds, Role, State, Metadata, Members, Config OCC ────────────
      const guildsRes = await api('GET', '/api/guilds?refresh=0');
      expect(guildsRes.status).toBe(200);
      const guildsJson = await guildsRes.json();
      expect(guildsJson.status).toBe('ready');
      expect(guildsJson.guilds[0].id).toBe(guildId);

      const myRole = await api('GET', `/api/my-role?guildId=${guildId}`);
      expect(myRole.status).toBe(200);
      expect(await myRole.json()).toEqual({ role: 'owner' });
      expect((await api('GET', `/api/my-role?guildId=${otherGuildId}`)).status).toBe(403);

      const stateRes = await api('GET', `/api/state?guildId=${guildId}`);
      expect(stateRes.status).toBe(200);
      expect(await stateRes.json()).toEqual({ warnings: 0, rankedUsers: 5, nextTicketNumber: 7 });

      const gdRes = await api('GET', `/api/guild-data?guildId=${guildId}`);
      expect(gdRes.status).toBe(200);
      expect((await gdRes.json()).channels[0].id).toBe(channelId);

      const membersRes = await api('GET', `/api/members?guildId=${guildId}&page=1&limit=25&search=alice`);
      expect(membersRes.status).toBe(200);
      const membersJson = await membersRes.json();
      expect(membersJson.members).toHaveLength(1);
      expect(membersJson.members[0].username).toBe('Alice');

      const cfgGet = await api('GET', `/api/config?guildId=${guildId}`);
      expect(cfgGet.status).toBe(200);
      const cfg = await cfgGet.json();
      expect(cfg.configVersion).toBeGreaterThanOrEqual(1);
      expect(cfg.riotApiKey).toBe('');
      expect(cfg.riotApiKeyConfigured).toBe(true);

      expect((await api('PUT', `/api/config?guildId=${guildId}`, { csrf: '', body: { expectedConfigVersion: cfg.configVersion, prefix: '?' } })).status).toBe(403);
      expect((await api('PUT', `/api/config?guildId=${guildId}`, { body: { prefix: '?' } })).status).toBe(428);
      expect((await api('PUT', `/api/config?guildId=${guildId}`, { body: { expectedConfigVersion: cfg.configVersion + 99, prefix: '?' } })).status).toBe(409);

      // Dangerous Administrator role rejected
      const dangerRes = await api('PUT', `/api/config?guildId=${guildId}`, {
        body: {
          expectedConfigVersion: cfg.configVersion,
          selfRolePanels: [{ id: 'p_bad', title: 'Bad', channelId, roles: [{ roleId: adminRoleId, emoji: '🔥', label: 'Admin' }] }],
        },
      });
      expect(dangerRes.status).toBe(400);

      const cfgPut = await api('PUT', `/api/config?guildId=${guildId}`, {
        body: {
          expectedConfigVersion: cfg.configVersion,
          prefix: '?',
          esportsChannelId: channelId,
          selfRolePanels: [{ id: 'panel_ok', title: 'Roles', channelId, roles: [{ roleId: safeRoleId, emoji: '⭐', label: 'Member' }] }],
        },
      });
      expect(cfgPut.status).toBe(200);
      const { config: updatedCfg, slashSync } = await cfgPut.json();
      expect(updatedCfg.prefix).toBe('?');
      expect(updatedCfg.configVersion).toBe(cfg.configVersion + 1);
      expect(slashSync.queued).toBe(true);

      // ── 4. Guild Operations & Lifecycle ──────────────────────────────────
      expect((await api('POST', `/api/slash-sync?guildId=${guildId}`, { body: {} })).status).toBe(200);

      const cmdToggleSpec = findEndpoint(spec, 'cmd_toggle');
      const ctRes = await api('POST', `/api/guilds/${guildId}/command-toggle`, { body: cmdToggleSpec.sampleBody });
      expect(ctRes.status).toBe(200);
      expect((await ctRes.json()).success).toBe(true);

      const arcRes = await api('POST', `/api/guilds/${guildId}/archive`, { body: {} });
      expect(arcRes.status).toBe(200);
      expect((await arcRes.json()).archived).toBe(true);

      const restRes = await api('POST', `/api/guilds/${guildId}/restore`, { body: {} });
      expect(restRes.status).toBe(200);
      expect((await restRes.json()).archived).toBe(false);

      expect((await api('POST', `/api/guilds/${guildId}/reset`, { body: { confirmGuildId: 'wrong' } })).status).toBe(400);
      const resetRes = await api('POST', `/api/guilds/${guildId}/reset`, { body: { confirmGuildId: guildId } });
      expect(resetRes.status).toBe(200);
      expect((await resetRes.json()).success).toBe(true);

      // Re-seed panel & esportsChannelId after reset
      const afterResetCfg = await (await api('GET', `/api/config?guildId=${guildId}`)).json();
      expect((await api('PUT', `/api/config?guildId=${guildId}`, {
        body: {
          expectedConfigVersion: afterResetCfg.configVersion,
          esportsChannelId: channelId,
          selfRolePanels: [{ id: 'panel_ok', title: 'Roles', channelId, roles: [{ roleId: safeRoleId, emoji: '⭐', label: 'Member' }] }],
        },
      })).status).toBe(200);

      // Helper: clear per-user api-write rate limit bucket between test sections
      const resetWriteLimits = () => {
        for (const k of Array.from(redis.strings.keys())) {
          if (k.includes('api-write')) redis.strings.delete(k);
        }
      };

      // ── 5. Reminders & Reminder Images (using Explorer spec sampleBody!) ─
      resetWriteLimits();
      const remCreateSpec = findEndpoint(spec, 'rem_create');
      const remCreate = await api('POST', `/api/guilds/${guildId}/reminders`, { body: remCreateSpec.sampleBody });
      expect(remCreate.status).toBe(201);
      const createdRem = (await remCreate.json()).reminder;

      expect((await api('PATCH', `/api/guilds/${guildId}/reminders/${createdRem.id}`, { body: { enabled: true } })).status).toBe(428);
      expect((await api('PATCH', `/api/guilds/${guildId}/reminders/${createdRem.id}`, { body: { expectedVersion: 999, enabled: true } })).status).toBe(409);
      const remPatch = await api('PATCH', `/api/guilds/${guildId}/reminders/${createdRem.id}`, {
        body: { expectedVersion: createdRem.version, enabled: true },
      });
      expect(remPatch.status).toBe(200);
      const patchedRem = (await remPatch.json()).reminder;

      expect((await api('DELETE', `/api/guilds/${guildId}/reminders/${createdRem.id}`)).status).toBe(428);
      expect((await api('DELETE', `/api/guilds/${guildId}/reminders/${createdRem.id}?expectedVersion=999`)).status).toBe(409);
      const remDel = await api('DELETE', `/api/guilds/${guildId}/reminders/${createdRem.id}?expectedVersion=${patchedRem.version}`);
      expect(remDel.status).toBe(200);

      expect((await api('GET', `/api/guilds/${guildId}/reminder-images`)).status).toBe(200);
      const imgUploadSpec = findEndpoint(spec, 'rem_img_upload');
      const imgUp = await api('POST', `/api/guilds/${guildId}/reminder-images`, { body: imgUploadSpec.sampleBody });
      expect(imgUp.status).toBe(201);
      const { image } = await imgUp.json();

      const imgGet = await api('GET', `/api/guilds/${guildId}/reminder-images/${image.id}`);
      expect(imgGet.status).toBe(200);
      expect(imgGet.headers.get('content-type')).toContain('image/png');
      const pngBytes = new Uint8Array(await imgGet.arrayBuffer());
      expect(Array.from(pngBytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);

      const imgDel = await api('DELETE', `/api/guilds/${guildId}/reminder-images/${image.id}`);
      expect(imgDel.status).toBe(200);

      resetWriteLimits();

      // ── 6. Counters, VoiceMaster & Panels ────────────────────────────────
      expect((await api('GET', `/api/guilds/${guildId}/counters`)).status).toBe(200);
      const counterSaveSpec = findEndpoint(spec, 'counters_save');
      const cSave = await api('POST', `/api/guilds/${guildId}/counters`, { body: counterSaveSpec.sampleBody });
      expect(cSave.status).toBe(202);
      const savedCounterId = (await cSave.json()).counters[0].id;

      expect((await api('POST', `/api/guilds/${guildId}/counters/sync`, { body: {} })).status).toBe(202);
      expect((await api('DELETE', `/api/guilds/${guildId}/counters/${savedCounterId}`)).status).toBe(200);

      expect((await api('POST', `/api/guilds/${guildId}/temp-vc-setup`, { body: {} })).status).toBe(200);
      expect((await api('POST', `/api/guilds/${guildId}/temp-vc-reset`, { body: {} })).status).toBe(200);

      expect((await api('POST', `/api/config/post-selfrole-panel?guildId=${guildId}`, { body: { panelId: 'missing' } })).status).toBe(404);
      expect((await api('POST', `/api/config/post-selfrole-panel?guildId=${guildId}`, { body: { panelId: 'panel_ok' } })).status).toBe(200);

      const esportsSpec = findEndpoint(spec, 'esports_test');
      expect((await api('POST', `/api/esports/test-notify?guildId=${guildId}`, { body: esportsSpec.sampleBody })).status).toBe(200);

      // ── 7. Analytics & Audit Logs ────────────────────────────────────────
      for (const [range, expectedDays] of [['7d', 7], ['30d', 30], ['90d', 90]]) {
        const aRes = await api('GET', `/api/analytics?guildId=${guildId}&range=${range}`);
        expect(aRes.status).toBe(200);
        const aJson = await aRes.json();
        expect(aJson.summary).toBeDefined();
        expect(aJson.commandsChart).toHaveLength(expectedDays);
        expect(aJson.activeHours).toHaveLength(24);
      }
      expect((await api('GET', `/api/analytics?guildId=${guildId}&range=999d`)).status).toBe(400);

      const auditRes = await api('GET', `/api/guilds/${guildId}/audit-logs`);
      expect(auditRes.status).toBe(200);
      const auditJson = await auditRes.json();
      expect(auditJson.logs.length).toBeGreaterThan(0);

      // ── 8. System, SSE Live Console & Bot Profile ────────────────────────
      expect((await api('GET', '/api/status')).status).toBe(200);
      expect((await api('GET', '/api/keepalive-status')).status).toBe(200);
      expect((await api('GET', '/api/system/logs')).status).toBe(200);

      // SSE stream: read first chunk and close cleanly
      const sseController = new AbortController();
      const sseRes = await origFetch(`${base}/api/system/logs/stream`, {
        headers: { Cookie: admCookie },
        signal: sseController.signal,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
      const sseReader = sseRes.body.getReader();
      const firstChunk = await sseReader.read();
      const firstText = new TextDecoder().decode(firstChunk.value || new Uint8Array());
      expect(firstText).toContain('data:');
      sseController.abort();
      await sseReader.cancel().catch(() => null);

      const presenceSpec = findEndpoint(spec, 'sys_presence');
      expect((await api('POST', '/api/system/presence', { body: presenceSpec.sampleBody })).status).toBe(200);

      const presetsRes = await api('GET', '/api/system/bot-profile/presets');
      expect(presetsRes.status).toBe(200);
      expect(Array.isArray((await presetsRes.json()).presets)).toBe(true);

      const bpApplySpec = findEndpoint(spec, 'sys_profile_apply');
      const bpApplyRes = await api('POST', '/api/system/bot-profile', { body: bpApplySpec.sampleBody });
      expect(bpApplyRes.status).toBe(202);
      const { jobId } = await bpApplyRes.json();

      expect((await api('GET', '/api/system/bot-profile/jobs/bad!id')).status).toBe(400);
      const bpJobRes = await api('GET', `/api/system/bot-profile/jobs/${jobId}`);
      expect(bpJobRes.status).toBe(200);
      expect((await bpJobRes.json()).status).toBe('pending');

      resetWriteLimits();
      // ── 9. Private API Explorer + ALL 7 Probes ───────────────────────────
      const exHtml = await (await api('GET', `/${slug}`)).text();
      expect(exHtml).toContain('runSmokeBtn');
      const exJs = await (await api('GET', `/${slug}/app.js`)).text();
      expect(() => new Function(exJs)).not.toThrow();

      const exSpec = await (await api('GET', `/${slug}/spec.json`)).json();
      expect(exSpec.probes.map((p) => p.id)).toEqual([
        'dash_health',
        'redis_ping',
        'bot_health',
        'bot_ready',
        'cf_health',
        'cf_auth_reject',
        'cf_auth_valid',
      ]);

      for (const probeId of ['dash_health', 'redis_ping', 'bot_health', 'bot_ready', 'cf_health', 'cf_auth_reject', 'cf_auth_valid']) {
        const pRes = await api('POST', `/${slug}/probe`, { body: { target: probeId } });
        expect(pRes.status).toBe(200);
        const pText = await pRes.text();
        expect(pText).not.toContain('proxy_secret_never_leak');
        const pJson = JSON.parse(pText);
        expect(pJson.ok).toBe(true);
      }
      // Verify cf_auth_valid fails cleanly when DISCORD_PROXY_SECRET does not match Worker
      const savedProxySecret = process.env.DISCORD_PROXY_SECRET;
      process.env.DISCORD_PROXY_SECRET = 'wrong_secret_value';
      const badSecretProbe = await api('POST', `/${slug}/probe`, { body: { target: 'cf_auth_valid' } });
      process.env.DISCORD_PROXY_SECRET = savedProxySecret;
      expect(badSecretProbe.status).toBe(200);
      expect(await badSecretProbe.json()).toMatchObject({ target: 'cf_auth_valid', ok: false, status: 401, body: { verified: false } });

      expect((await api('POST', `/${slug}/probe`, { body: { target: 'evil_ssrf' } })).status).toBe(400);
    } finally {
      app.locals.stopBackgroundTasks?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('exercises /auth/diag returning 404 in NODE_ENV=production unless ENABLE_AUTH_DIAG=true', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.ENABLE_AUTH_DIAG;
    const redis = createFullMemoryRedis();
    seedSession(redis, 'sess_prod_adm', adminUserId, csrfToken);
    const app = createServer({
      configStore: { listGuildIds: vi.fn(async () => []), getGuildConfig: vi.fn(async () => ({})), ready: Promise.resolve() },
      stateStore: { _useRedis: true },
      redis,
    });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    try {
      const res = await origFetch(`http://127.0.0.1:${port}/auth/diag`, {
        headers: { Cookie: makeSignedCookie('sess_prod_adm', secret) },
      });
      expect(res.status).toBe(404);
    } finally {
      app.locals.stopBackgroundTasks?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('exercises EVERY Cloudflare Worker route, auth rejection, traversal block, and redirect:manual forwarding', async () => {
    const env = { PROXY_SECRET: 'cf_test_secret_123' };

    // Health & Diag
    for (const p of ['/health', '/diag', '/']) {
      const res = await cfWorker.fetch(new Request(`https://proxy.example.workers.dev${p}`), env);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: 'ok', authConfigured: true });
    }

    // Missing / wrong secret -> 401
    expect((await cfWorker.fetch(new Request('https://proxy.example.workers.dev/api/v10/users/@me'), env)).status).toBe(401);
    expect((await cfWorker.fetch(new Request('https://proxy.example.workers.dev/api/v10/users/@me', {
      headers: { 'x-proxy-secret': 'wrong' },
    }), env)).status).toBe(401);

    // Spy on fetch from the start so the worker test never hits real discord.com
    const seen = [];
    vi.spyOn(global, 'fetch').mockImplementation(async (targetUrl, init) => {
      seen.push({
        url: String(targetUrl),
        method: init.method,
        redirect: init.redirect,
        hasProxySecret: init.headers.has('x-proxy-secret'),
        hasCfIp: init.headers.has('cf-connecting-ip'),
      });
      return new Response(JSON.stringify({ forwarded: true }), { status: 200 });
    });

    // Double-encoded traversal & disallowed routes -> 403
    expect((await cfWorker.fetch(new Request('https://proxy.example.workers.dev/api/v10/%252e%252e/users/@me', {
      headers: { 'x-proxy-secret': env.PROXY_SECRET },
    }), env)).status).toBe(403);
    expect((await cfWorker.fetch(new Request('https://proxy.example.workers.dev/api/v10/applications', {
      headers: { 'x-proxy-secret': env.PROXY_SECRET },
    }), env)).status).toBe(403);
    expect(seen).toHaveLength(0);

    const cases = [
      { method: 'POST', path: '/api/v10/oauth2/token', headers: {} },
      { method: 'GET', path: '/api/v10/users/@me', headers: {} },
      { method: 'GET', path: '/api/v10/users/@me/guilds', headers: {} },
      { method: 'POST', path: '/api/v10/interactions/123456/tok_abc/callback', headers: {} },
      { method: 'GET', path: '/api/v10/webhooks/123456/tok_abc/messages/@original', headers: {} },
      { method: 'POST', path: '/api/v10/webhooks/123456/tok_abc', headers: {} },
      { method: 'PATCH', path: '/api/v10/webhooks/123456/tok_abc/messages/@original', headers: {} },
      { method: 'DELETE', path: '/api/v10/webhooks/123456/tok_abc/messages/@original', headers: {} },
      { method: 'GET', path: '/api/v10/guilds/123456789012345678', headers: { Authorization: 'Bot fake_token' } },
    ];

    for (const c of cases) {
      const res = await cfWorker.fetch(new Request(`https://proxy.example.workers.dev${c.path}`, {
        method: c.method,
        headers: {
          'x-proxy-secret': env.PROXY_SECRET,
          'cf-connecting-ip': '1.2.3.4',
          ...c.headers,
        },
      }), env);
      expect(res.status).toBe(200);
    }

    expect(seen).toHaveLength(cases.length);
    for (const s of seen) {
      expect(s.url.startsWith('https://discord.com/api/v10/')).toBe(true);
      expect(s.redirect).toBe('manual');
      expect(s.hasProxySecret).toBe(false);
      expect(s.hasCfIp).toBe(false);
    }
  });
});
