import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { ConfigStore } from '../src/configStore.js';
import { createServer } from '../src/server.js';
import { createAuthRouter } from '../src/auth.js';
import { computeConfigSavePlan } from '../dashboard/src/app/providers/configDiff.js';

function createFullRedisMock() {
  const store = new Map();
  const lists = new Map();
  const hashes = new Map();

  const redis = {
    store,
    lists,
    hashes,
    failNextSetKey: null,
    failNextRpush: false,
    get: vi.fn(async (key) => store.get(key) ?? null),
    set: vi.fn(async (key, val, ...args) => {
      if (redis.failNextSetKey && (redis.failNextSetKey === '*' || key.includes(redis.failNextSetKey))) {
        const match = redis.failNextSetKey;
        redis.failNextSetKey = null;
        throw new Error(`Simulated Redis SET failure on ${match}`);
      }
      if (args.includes('NX') && store.has(key)) {
        return null;
      }
      store.set(key, typeof val === 'string' ? val : JSON.stringify(val));
      return 'OK';
    }),
    del: vi.fn(async (key) => {
      const existed = store.delete(key) || lists.delete(key) || hashes.delete(key);
      return existed ? 1 : 0;
    }),
    expire: vi.fn(async () => 1),
    incr: vi.fn(async (key) => {
      const next = (parseInt(store.get(key) || '0', 10) || 0) + 1;
      store.set(key, String(next));
      return next;
    }),
    ttl: vi.fn(async () => 45),
    rpush: vi.fn(async (key, ...vals) => {
      if (redis.failNextRpush) {
        redis.failNextRpush = false;
        throw new Error('Simulated Redis RPUSH failure');
      }
      if (!lists.has(key)) lists.set(key, []);
      lists.get(key).push(...vals);
      return lists.get(key).length;
    }),
    lpush: vi.fn(async (key, ...vals) => {
      if (!lists.has(key)) lists.set(key, []);
      lists.get(key).unshift(...vals);
      return lists.get(key).length;
    }),
    ltrim: vi.fn(async (key, start, stop) => {
      const list = lists.get(key) || [];
      lists.set(key, list.slice(start, stop + 1));
      return 'OK';
    }),
    lrange: vi.fn(async (key, start, stop) => {
      const list = lists.get(key) || [];
      return list.slice(start, stop + 1);
    }),
    llen: vi.fn(async (key) => (lists.get(key) || []).length),
    eval: vi.fn(async (script, _numKeys, ...args) => {
      if (typeof script === 'string' && script.includes('del') && args.length >= 2) {
        if (store.get(args[0]) === args[1]) {
          store.delete(args[0]);
          return 1;
        }
        return 0;
      }
      if (typeof script === 'string' && script.includes('INCR') && args.length >= 1) {
        const key = args[0];
        const next = (parseInt(store.get(key) || '0', 10) || 0) + 1;
        store.set(key, String(next));
        return next;
      }
      return 1;
    }),
    _request: vi.fn(async (args) => {
      if (Array.isArray(args) && args[0] === 'HGETALL') {
        const key = args[1];
        const h = hashes.get(key);
        if (!h) return null;
        const out = [];
        for (const [k, v] of Object.entries(h)) {
          out.push(k, v);
        }
        return out;
      }
      return null;
    }),
  };

  return redis;
}

describe('AUD-14 — Config Consistency, Dashboard Concurrency, Validation, Auth, Audit Logging & Error Handling', () => {
  let serverInstance = null;
  let baseUrl = '';
  let redis = null;
  let configStore = null;

  const GUILD_ID = '987654321098765432';
  const OTHER_GUILD_ID = '888888888888888888';
  const CHANNEL_ID = '111222333444555666';
  const ADMIN_A = { id: '100000000000000001', username: 'AdminAlpha', sessId: 'sess_admin_a' };
  const ADMIN_B = { id: '100000000000000002', username: 'AdminBeta', sessId: 'sess_admin_b' };
  const NON_ADMIN = { id: '100000000000000003', username: 'RegularViewer', sessId: 'sess_viewer' };

  function makeCookie(sessId) {
    const secret = process.env.SESSION_SECRET;
    const hash = crypto.createHmac('sha256', secret).update(sessId).digest('base64').replace(/=+$/, '');
    return `dsession=s%3A${sessId}.${hash}`;
  }

  function seedUser(user, guilds) {
    redis.store.set(`sess:${user.sessId}`, JSON.stringify({
      cookie: {
        originalMaxAge: 3600000,
        expires: new Date(Date.now() + 3600000).toISOString(),
        httpOnly: true,
      },
      user: {
        id: user.id,
        username: user.username,
        accessToken: `tok_${user.id}`,
        expiresAt: Date.now() + 3600000,
      },
    }));
    redis.hashes.set(`auth:guilds:${user.id}`, {
      data: JSON.stringify(guilds),
      version: '1',
      fetchedAt: String(Date.now()),
    });
  }

  async function getCsrf(user) {
    const res = await fetch(`${baseUrl}/api/csrf-token`, {
      headers: { Cookie: makeCookie(user.sessId) },
    });
    const body = await res.json();
    return body.csrfToken;
  }

  async function authedFetch(user, urlPath, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const headers = {
      Cookie: makeCookie(user.sessId),
      ...(options.headers || {}),
    };
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      headers['X-CSRF-Token'] = await getCsrf(user);
    }
    if (options.body && typeof options.body === 'object') {
      headers['Content-Type'] = 'application/json';
      options = { ...options, body: JSON.stringify(options.body) };
    }
    return fetch(`${baseUrl}${urlPath}`, { ...options, method, headers });
  }

  beforeEach(async () => {
    process.env.SESSION_SECRET = 'aud14_super_secret_session_key_that_is_32_plus_chars';
    process.env.DISCORD_CLIENT_ID = '123456789012345678';
    process.env.DISCORD_CLIENT_SECRET = 'client_secret_aud14';
    process.env.DISCORD_REDIRECT_URI = 'http://localhost/callback';
    process.env.KEEPALIVE_CHANNEL_ID = '777777777777777777';
    delete process.env.ADMIN_USER_IDS;

    redis = createFullRedisMock();
    configStore = new ConfigStore(null, redis);
    await configStore.ready;

    seedUser(ADMIN_A, [{ id: GUILD_ID, name: 'Audit Guild', owner: true, permissions: '8' }]);
    seedUser(ADMIN_B, [{ id: GUILD_ID, name: 'Audit Guild', owner: false, permissions: '32' }]);
    seedUser(NON_ADMIN, [{ id: GUILD_ID, name: 'Audit Guild', owner: false, permissions: '0' }]);

    const app = createServer({
      configStore,
      stateStore: { getLeaderboard: vi.fn(async () => []), _useRedis: false },
      redis,
    });

    await new Promise((resolve) => {
      serverInstance = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${serverInstance.address().port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    if (serverInstance) {
      await new Promise((resolve) => serverInstance.close(resolve));
      serverInstance = null;
    }
  });

  // ── AUD-14A: Error Handling — Never Return Success on Redis Write Failure ──
  it('AUD-14A: ConfigStore.save rejects and rolls back cache when Redis SET fails, and PUT /api/config returns non-200', async () => {
    const seeded = await configStore.updateGuildConfig(GUILD_ID, { prefix: '!' });
    const beforeCachePrefix = (await configStore.getGuildConfig(GUILD_ID)).prefix;
    expect(beforeCachePrefix).toBe('!');

    // Inject Redis write failure on config key
    redis.failNextSetKey = `config:guild:${GUILD_ID}`;

    const res = await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`, {
      method: 'PUT',
      body: { prefix: '?', expectedConfigVersion: seeded.configVersion },
    });

    // Must NOT return 200 OK when Redis write failed!
    expect(res.status).toBeGreaterThanOrEqual(500);

    // Local cache must NOT hold unpersisted state
    const afterCache = await configStore.getGuildConfig(GUILD_ID);
    expect(afterCache.prefix).toBe('!');
  });

  it('AUD-14A: Queue-dependent endpoints (counters/sync, slash-sync) fail with 503 when Redis RPUSH fails', async () => {
    redis.failNextRpush = true;
    const syncRes = await authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/counters/sync`, {
      method: 'POST',
    });
    expect(syncRes.status).toBe(503);

    redis.failNextRpush = true;
    const slashRes = await authedFetch(ADMIN_A, `/api/slash-sync?guildId=${GUILD_ID}`, {
      method: 'POST',
    });
    expect(slashRes.status).toBe(503);
  });

  // ── AUD-14B: Split Mode Index Freshness ────────────────────────────────────
  it('AUD-14B: Bot ConfigStore listGuildIds discovers newly configured guild added by Dashboard in Split Mode', async () => {
    const botStore = new ConfigStore(null, redis);
    const dashStore = new ConfigStore(null, redis);
    await botStore.ready;
    await dashStore.ready;

    await botStore.updateGuildConfig(GUILD_ID, { prefix: '!' });
    expect(await botStore.listGuildIds()).toContain(GUILD_ID);

    // Dashboard configures a brand new guild
    await dashStore.updateGuildConfig(OTHER_GUILD_ID, { prefix: '?' });

    // Bot refreshes guild list (fresh: true or after TTL) without restarting
    const discovered = await botStore.listGuildIds({ fresh: true });
    expect(discovered).toContain(GUILD_ID);
    expect(discovered).toContain(OTHER_GUILD_ID);
  });

  // ── AUD-14C: Dashboard vs Dashboard Lost Update (OCC + Per-Reminder CRUD) ──
  it('AUD-14C: PUT /api/config enforces configVersion OCC and returns 409 Conflict instead of overwriting concurrent admin edits', async () => {
    await configStore.updateGuildConfig(GUILD_ID, { prefix: '!', welcomeMessage: 'Hello' });

    // Both Admin A and Admin B read initial config (same configVersion)
    const cfgA = await (await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`)).json();
    const cfgB = await (await authedFetch(ADMIN_B, `/api/config?guildId=${GUILD_ID}`)).json();
    expect(typeof cfgA.configVersion).toBe('number');
    expect(cfgA.configVersion).toBe(cfgB.configVersion);

    // Admin A saves first -> succeeds and bumps configVersion
    const resA = await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`, {
      method: 'PUT',
      body: { prefix: '$', expectedConfigVersion: cfgA.configVersion },
    });
    expect(resA.status).toBe(200);
    const bodyA = await resA.json();
    expect(bodyA.config.configVersion).toBe(cfgA.configVersion + 1);

    // Admin B saves with stale expectedConfigVersion -> 409 Conflict!
    const resB = await authedFetch(ADMIN_B, `/api/config?guildId=${GUILD_ID}`, {
      method: 'PUT',
      body: { welcomeMessage: 'Stale write', expectedConfigVersion: cfgB.configVersion },
    });
    expect(resB.status).toBe(409);
    const bodyB = await resB.json();
    expect(bodyB.code).toBe('CONFIG_VERSION_CONFLICT');
    expect(bodyB.currentVersion).toBe(bodyA.config.configVersion);
    expect(bodyB.serverConfig.prefix).toBe('$');

    // Admin A's edit is intact
    const latest = await configStore.getGuildConfig(GUILD_ID, { fresh: true });
    expect(latest.prefix).toBe('$');
    expect(latest.welcomeMessage).toBe('Hello');
  });

  it('AUD-14C: Per-reminder CRUD API prevents Dashboard-vs-Dashboard Lost Update across tabs and blocks same-reminder overwrite with 409', async () => {
    const t1 = new Date(Date.now() + 3600_000).toISOString();
    const t2 = new Date(Date.now() + 7200_000).toISOString();
    const t3 = new Date(Date.now() + 10800_000).toISOString();

    await configStore.updateGuildConfig(GUILD_ID, {
      remindersEnabled: true,
      reminders: [
        { id: 'rem_1', channelId: CHANNEL_ID, message: 'Original 1', time: t1, repeat: 'daily' },
        { id: 'rem_2', channelId: CHANNEL_ID, message: 'Original 2', time: t2, repeat: 'weekly' },
      ],
    });

    // Tab A edits rem_1 while Tab B edits rem_2 concurrently -> BOTH preserved!
    const [res1, res2] = await Promise.all([
      authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/reminders/rem_1`, {
        method: 'PATCH',
        body: { message: 'Edited by Admin A', expectedVersion: 1 },
      }),
      authedFetch(ADMIN_B, `/api/guilds/${GUILD_ID}/reminders/rem_2`, {
        method: 'PATCH',
        body: { message: 'Edited by Admin B', expectedVersion: 1 },
      }),
    ]);

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);

    // Tab B tries to edit rem_1 with stale expectedVersion: 1 -> 409 Conflict!
    const conflictRes = await authedFetch(ADMIN_B, `/api/guilds/${GUILD_ID}/reminders/rem_1`, {
      method: 'PATCH',
      body: { message: 'Stale overwrite by B', expectedVersion: 1 },
    });
    expect(conflictRes.status).toBe(409);

    // Tab A creates rem_3 via POST while Tab B deletes rem_2 via DELETE
    const [createRes, deleteRes] = await Promise.all([
      authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/reminders`, {
        method: 'POST',
        body: { id: 'rem_3', channelId: CHANNEL_ID, message: 'Created by A', time: t3, repeat: 'none' },
      }),
      authedFetch(ADMIN_B, `/api/guilds/${GUILD_ID}/reminders/rem_2?expectedVersion=2`, {
        method: 'DELETE',
      }),
    ]);

    expect(createRes.status).toBe(201);
    expect(deleteRes.status).toBe(200);

    const finalCfg = await configStore.getGuildConfig(GUILD_ID, { fresh: true });
    expect(finalCfg.reminders.map((r) => r.id).sort()).toEqual(['rem_1', 'rem_3']);
    expect(finalCfg.reminders.find((r) => r.id === 'rem_1').message).toBe('Edited by Admin A');
    expect(finalCfg.reminders.find((r) => r.id === 'rem_3').message).toBe('Created by A');
  });

  // ── AUD-14D: Atomic Command Toggle & Counters Endpoints ────────────────────
  it('AUD-14D: Concurrent command-toggle and counters endpoints do not lose updates and countersEnabled: false is preserved', async () => {
    const [t1, t2] = await Promise.all([
      authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/command-toggle`, {
        method: 'POST',
        body: { commandName: 'ping', enabled: false },
      }),
      authedFetch(ADMIN_B, `/api/guilds/${GUILD_ID}/command-toggle`, {
        method: 'POST',
        body: { commandName: 'help', enabled: false },
      }),
    ]);
    expect(t1.status).toBe(200);
    expect(t2.status).toBe(200);

    const afterToggle = await configStore.getGuildConfig(GUILD_ID, { fresh: true });
    expect(afterToggle.disabledCommands).toContain('ping');
    expect(afterToggle.disabledCommands).toContain('help');

    // Concurrent counter upserts
    const [c1, c2] = await Promise.all([
      authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/counters`, {
        method: 'POST',
        body: { counter: { id: 'cnt_1', type: 'members', channelNameTemplate: 'Members: {count}' } },
      }),
      authedFetch(ADMIN_B, `/api/guilds/${GUILD_ID}/counters`, {
        method: 'POST',
        body: { counter: { id: 'cnt_2', type: 'bots', channelNameTemplate: 'Bots: {count}' } },
      }),
    ]);
    expect([200, 202]).toContain(c1.status);
    expect([200, 202]).toContain(c2.status);

    const afterCounters = await configStore.getGuildConfig(GUILD_ID, { fresh: true });
    expect(afterCounters.counters.map((c) => c.id).sort()).toEqual(['cnt_1', 'cnt_2']);

    // Explicitly disabling countersEnabled must NOT be forced back to true!
    const disableRes = await authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/counters`, {
      method: 'POST',
      body: { countersEnabled: false },
    });
    expect([200, 202]).toContain(disableRes.status);
    const afterDisable = await configStore.getGuildConfig(GUILD_ID, { fresh: true });
    expect(afterDisable.countersEnabled).toBe(false);
  });

  // ── AUD-14E: Standardized API Validation ───────────────────────────────────
  it('AUD-14E: Enforces strict API validation across PUT /api/config, invite-url, counters, analytics, and guildId mismatch', async () => {
    // 1. strLimits max length actually enforced (prefix max 5)
    const badPrefix = await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`, {
      method: 'PUT',
      body: { prefix: 'toolongprefix' },
    });
    expect(badPrefix.status).toBe(400);

    // 2. Reminders > 50 rejected (aligned with ConfigStore max 50)
    const tooManyReminders = Array.from({ length: 51 }, (_, i) => ({
      id: `r_${i}`,
      channelId: CHANNEL_ID,
      message: `Msg ${i}`,
      time: new Date(Date.now() + 60_000 * (i + 1)).toISOString(),
      repeat: 'none',
    }));
    const badRemCount = await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`, {
      method: 'PUT',
      body: { reminders: tooManyReminders },
    });
    expect(badRemCount.status).toBe(400);

    // 3. Invalid imageUrl scheme rejected
    const badImg = await authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/reminders`, {
      method: 'POST',
      body: {
        channelId: CHANNEL_ID,
        message: 'XSS attempt',
        time: new Date(Date.now() + 60_000).toISOString(),
        imageUrl: 'javascript:alert(1)',
      },
    });
    expect(badImg.status).toBe(400);

    // 4. Min bet > Max bet rejected
    const badBet = await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`, {
      method: 'PUT',
      body: { blackjackMinBet: 500, blackjackMaxBet: 100 },
    });
    expect(badBet.status).toBe(400);

    // 5. Invalid snowflake channel ID rejected
    const badChannel = await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`, {
      method: 'PUT',
      body: { welcomeChannelId: 'not-a-snowflake' },
    });
    expect(badChannel.status).toBe(400);

    // 6. guildId mismatch between query and body rejected
    const mismatch = await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`, {
      method: 'PUT',
      body: { guildId: OTHER_GUILD_ID, prefix: '!' },
    });
    expect(mismatch.status).toBe(400);

    // 7. Invalid invite-url guildId rejected
    const badInvite = await authedFetch(ADMIN_A, '/api/invite-url?guildId=bad_id');
    expect(badInvite.status).toBe(400);

    // 8. Invalid counter type rejected
    const badCounter = await authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/counters`, {
      method: 'POST',
      body: { counter: { type: 'not_a_real_counter_type' } },
    });
    expect(badCounter.status).toBe(400);

    // 9. Invalid analytics range rejected
    const badAnalytics = await authedFetch(ADMIN_A, `/api/analytics?guildId=${GUILD_ID}&range=999d`);
    expect(badAnalytics.status).toBe(400);
  });

  // ── AUD-14F: Authorization & Fail-Closed Guards ────────────────────────────
  it('AUD-14F: Rejects non-admin users on reminder/config write routes, fails closed in requireGuildAccess, and hides keepalive channel from non-bot-admins', async () => {
    const resCreate = await authedFetch(NON_ADMIN, `/api/guilds/${GUILD_ID}/reminders`, {
      method: 'POST',
      body: { channelId: CHANNEL_ID, message: 'Unauthorized', time: new Date(Date.now() + 60_000).toISOString() },
    });
    expect(resCreate.status).toBe(403);

    // Unauthenticated rejected
    const unauth = await fetch(`${baseUrl}/api/guilds/${GUILD_ID}/reminders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channelId: CHANNEL_ID, message: 'No auth', time: new Date().toISOString() }),
    });
    expect([401, 403]).toContain(unauth.status);

    // keepalive-status hides internal channel ID from non-bot-admin
    const kaRes = await authedFetch(ADMIN_A, '/api/keepalive-status');
    expect(kaRes.status).toBe(200);
    const kaBody = await kaRes.json();
    expect(kaBody.enabled).toBe(true);
    expect(kaBody.channelName).toBeNull();

    // requireGuildAccess must fail closed (400) if guildId is missing
    const auth = createAuthRouter(redis, { fetchAndCacheUserGuilds: vi.fn() });
    const req = { session: { user: { id: ADMIN_A.id, accessToken: 'tok' } }, params: {}, query: {}, body: {} };
    let statusCode = null;
    let nextCalled = false;
    const res = {
      status: (code) => {
        statusCode = code;
        return { json: () => {} };
      },
    };
    await auth.requireGuildAccess(req, res, () => { nextCalled = true; });
    expect(nextCalled).toBe(false);
    expect(statusCode).toBe(400);
  });

  // ── AUD-14G: Complete Audit Logging & Secret Redaction ─────────────────────
  it('AUD-14G: Records awaited structured audit logs (with userId) on all write endpoints and never leaks API keys', async () => {
    const initial = await (await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`)).json();
    await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`, {
      method: 'PUT',
      body: { prefix: '&', riotApiKey: 'RGAPI-super-secret-value-12345', expectedConfigVersion: initial.configVersion },
    });
    await authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/temp-vc-setup`, { method: 'POST' });
    await authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/temp-vc-reset`, { method: 'POST' });
    await authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/counters`, {
      method: 'POST',
      body: { counter: { id: 'cnt_audit', type: 'members', channelNameTemplate: 'M: {count}' } },
    });
    await authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/counters/cnt_audit`, { method: 'DELETE' });
    await authedFetch(ADMIN_A, `/api/slash-sync?guildId=${GUILD_ID}`, { method: 'POST' });
    await authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/reminders`, {
      method: 'POST',
      body: { id: 'rem_audit', channelId: CHANNEL_ID, message: 'Audit check', time: new Date(Date.now() + 60_000).toISOString() },
    });

    const logsRes = await authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/audit-logs`);
    expect(logsRes.status).toBe(200);
    const { logs } = await logsRes.json();

    const actions = logs.map((l) => l.action);
    expect(actions).toContain('UPDATE_GUILD_CONFIG');
    expect(actions).toContain('TEMP_VC_SETUP');
    expect(actions).toContain('TEMP_VC_RESET');
    expect(actions).toContain('UPSERT_COUNTER');
    expect(actions).toContain('DELETE_COUNTER');
    expect(actions).toContain('SLASH_SYNC');
    expect(actions).toContain('CREATE_REMINDER');

    // Every log entry carries userId and never leaks secret key material
    for (const entry of logs) {
      expect(entry.userId).toBe(ADMIN_A.id);
      expect(JSON.stringify(entry)).not.toContain('RGAPI-super-secret-value-12345');
    }
  });

  // ── AUD-14H: Split Mode Fresh Read on GET /api/config ──────────────────────
  it('AUD-14H: GET /api/config returns fresh Redis state immediately after Bot process mutates reminder in Split Mode', async () => {
    const t1 = new Date(Date.now() + 3600_000).toISOString();
    const t2 = new Date(Date.now() + 90_000_000).toISOString();

    await configStore.updateGuildConfig(GUILD_ID, {
      remindersEnabled: true,
      reminders: [{ id: 'rem_split_read', channelId: CHANNEL_ID, message: 'Ping', time: t1, repeat: 'daily' }],
    });

    // Warm Dashboard ConfigStore cache
    const firstRead = await (await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`)).json();
    expect(firstRead.reminders[0].time).toBe(t1);

    // Separate Bot process mutates reminder directly in shared Redis
    const botStore = new ConfigStore(null, redis);
    await botStore.ready;
    await botStore.mutateReminder(GUILD_ID, 'rem_split_read', {
      mode: 'worker_schedule',
      expectedScheduledTime: t1,
      nextTime: t2,
    });

    // Immediately (within < 5s cache window), Dashboard GET /api/config must observe t2
    const secondRead = await (await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`)).json();
    expect(secondRead.reminders[0].time).toBe(t2);
  });

  // ── AUD-14I: End-to-End Dashboard Two-Tab Save Plan Simulation ─────────────
  it('AUD-14I: Dashboard computeConfigSavePlan routes per-reminder diffs cleanly so two tabs editing different reminders never lose updates', async () => {
    const t1 = new Date(Date.now() + 3600_000).toISOString();
    const t2 = new Date(Date.now() + 7200_000).toISOString();
    const t3 = new Date(Date.now() + 10800_000).toISOString();

    await configStore.updateGuildConfig(GUILD_ID, {
      prefix: '!',
      remindersEnabled: true,
      reminders: [
        { id: 'rem_tab_1', channelId: CHANNEL_ID, message: 'Tab 1 orig', time: t1, repeat: 'daily' },
        { id: 'rem_tab_2', channelId: CHANNEL_ID, message: 'Tab 2 orig', time: t2, repeat: 'weekly' },
      ],
    });

    // Both Admin A (Tab 1) and Admin B (Tab 2) fetch the same snapshot
    const snapA = await (await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`)).json();
    const snapB = await (await authedFetch(ADMIN_B, `/api/config?guildId=${GUILD_ID}`)).json();

    // Tab A edits rem_tab_1 and adds rem_tab_3
    const draftA = structuredClone(snapA);
    draftA.reminders[0].message = 'Tab 1 updated by A';
    draftA.reminders.push({ id: 'rem_tab_3', channelId: CHANNEL_ID, message: 'Added by A', time: t3, repeat: 'none' });

    // Tab B (stale snapshot) edits rem_tab_2 only
    const draftB = structuredClone(snapB);
    draftB.reminders[1].message = 'Tab 2 updated by B';

    const planA = computeConfigSavePlan(snapA, draftA);
    const planB = computeConfigSavePlan(snapB, draftB);

    // Neither plan sends the full reminders array via PUT /api/config!
    expect(planA.configPatch).toEqual({});
    expect(planB.configPatch).toEqual({});
    expect(planA.reminderOps.updates).toHaveLength(1);
    expect(planA.reminderOps.creates).toHaveLength(1);
    expect(planB.reminderOps.updates).toHaveLength(1);

    // Execute Plan A then Plan B against the real Express server
    for (const u of planA.reminderOps.updates) {
      const r = await authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/reminders/${u.id}`, {
        method: 'PATCH',
        body: { ...u.patch, expectedVersion: u.expectedVersion },
      });
      expect(r.status).toBe(200);
    }
    for (const c of planA.reminderOps.creates) {
      const r = await authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/reminders`, {
        method: 'POST',
        body: c,
      });
      expect(r.status).toBe(201);
    }
    for (const u of planB.reminderOps.updates) {
      const r = await authedFetch(ADMIN_B, `/api/guilds/${GUILD_ID}/reminders/${u.id}`, {
        method: 'PATCH',
        body: { ...u.patch, expectedVersion: u.expectedVersion },
      });
      expect(r.status).toBe(200);
    }

    // All three changes (A's edit, A's create, B's edit) are preserved!
    const finalCfg = await (await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`)).json();
    expect(finalCfg.reminders.map((r) => r.id).sort()).toEqual(['rem_tab_1', 'rem_tab_2', 'rem_tab_3']);
    expect(finalCfg.reminders.find((r) => r.id === 'rem_tab_1').message).toBe('Tab 1 updated by A');
    expect(finalCfg.reminders.find((r) => r.id === 'rem_tab_2').message).toBe('Tab 2 updated by B');
    expect(finalCfg.reminders.find((r) => r.id === 'rem_tab_3').message).toBe('Added by A');
  });
});
