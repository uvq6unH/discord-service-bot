import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { ConfigStore } from '../src/configStore.js';
import { createServer, sanitizeAuditValue } from '../src/server.js';
import * as configDiff from '../dashboard/src/app/providers/configDiff.js';

function createMockRedis() {
  const store = new Map();
  const lists = new Map();
  const hashes = new Map();

  const redis = {
    store,
    lists,
    hashes,
    failNextSetKey: null,
    failNextLpushKey: null,
    get: vi.fn(async (key) => store.get(key) ?? null),
    set: vi.fn(async (key, val, ...args) => {
      if (redis.failNextSetKey && (redis.failNextSetKey === '*' || key.includes(redis.failNextSetKey))) {
        const m = redis.failNextSetKey;
        redis.failNextSetKey = null;
        throw new Error(`Simulated Redis SET failure on ${m}`);
      }
      if (args.includes('NX') && store.has(key)) return null;
      store.set(key, typeof val === 'string' ? val : JSON.stringify(val));
      return 'OK';
    }),
    del: vi.fn(async (key) => (store.delete(key) || lists.delete(key) || hashes.delete(key) ? 1 : 0)),
    expire: vi.fn(async () => 1),
    incr: vi.fn(async (key) => {
      const next = (parseInt(store.get(key) || '0', 10) || 0) + 1;
      store.set(key, String(next));
      return next;
    }),
    ttl: vi.fn(async () => 45),
    rpush: vi.fn(async (key, ...vals) => {
      if (!lists.has(key)) lists.set(key, []);
      lists.get(key).push(...vals);
      return lists.get(key).length;
    }),
    lpush: vi.fn(async (key, ...vals) => {
      if (redis.failNextLpushKey && (redis.failNextLpushKey === '*' || key.includes(redis.failNextLpushKey))) {
        const m = redis.failNextLpushKey;
        redis.failNextLpushKey = null;
        throw new Error(`Simulated Redis LPUSH failure on ${m}`);
      }
      if (!lists.has(key)) lists.set(key, []);
      lists.get(key).unshift(...vals);
      return lists.get(key).length;
    }),
    ltrim: vi.fn(async (key, start, stop) => {
      const list = lists.get(key) || [];
      lists.set(key, list.slice(start, stop + 1));
      return 'OK';
    }),
    lrange: vi.fn(async (key, start, stop) => (lists.get(key) || []).slice(start, stop + 1)),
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
        const h = hashes.get(args[1]);
        if (!h) return null;
        const out = [];
        for (const [k, v] of Object.entries(h)) out.push(k, v);
        return out;
      }
      return null;
    }),
  };

  return redis;
}

describe('AUD-14 Pre-Staging Final Verification (Tests 1–4)', () => {
  let serverInstance = null;
  let app = null;
  let baseUrl = '';
  let redis = null;
  let configStore = null;

  const GUILD_ID = '987654321098765432';
  const CHANNEL_ID = '111222333444555666';
  const ADMIN_A = { id: '200000000000000001', username: 'AdminOne', sessId: 'sess_pre_a' };
  const ADMIN_B = { id: '200000000000000002', username: 'AdminTwo', sessId: 'sess_pre_b' };

  function makeCookie(sessId) {
    const hash = crypto.createHmac('sha256', process.env.SESSION_SECRET).update(sessId).digest('base64').replace(/=+$/, '');
    return `dsession=s%3A${sessId}.${hash}`;
  }

  function seedUser(user) {
    redis.store.set(`sess:${user.sessId}`, JSON.stringify({
      cookie: { originalMaxAge: 3600000, expires: new Date(Date.now() + 3600000).toISOString(), httpOnly: true },
      user: { id: user.id, username: user.username, accessToken: `tok_${user.id}`, expiresAt: Date.now() + 3600000 },
    }));
    redis.hashes.set(`auth:guilds:${user.id}`, {
      data: JSON.stringify([{ id: GUILD_ID, name: 'PreStaging Guild', owner: true, permissions: '8' }]),
      version: '1',
      fetchedAt: String(Date.now()),
    });
  }

  async function authedFetch(user, urlPath, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const headers = { Cookie: makeCookie(user.sessId), ...(options.headers || {}) };
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      const csrfRes = await fetch(`${baseUrl}/api/csrf-token`, { headers: { Cookie: makeCookie(user.sessId) } });
      const { csrfToken } = await csrfRes.json();
      headers['X-CSRF-Token'] = csrfToken;
    }
    if (options.body && typeof options.body === 'object') {
      headers['Content-Type'] = 'application/json';
      options = { ...options, body: JSON.stringify(options.body) };
    }
    return fetch(`${baseUrl}${urlPath}`, { ...options, method, headers });
  }

  beforeEach(async () => {
    process.env.SESSION_SECRET = 'prestaging_aud14_secret_key_that_is_at_least_32_characters';
    process.env.DISCORD_CLIENT_ID = '123456789012345678';
    process.env.DISCORD_CLIENT_SECRET = 'client_secret_prestaging';
    process.env.DISCORD_REDIRECT_URI = 'http://localhost/callback';

    redis = createMockRedis();
    configStore = new ConfigStore(null, redis);
    await configStore.ready;

    seedUser(ADMIN_A);
    seedUser(ADMIN_B);

    app = createServer({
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

  // ── TEST 1 — PUT /api/config OCC BYPASS ────────────────────────────────────
  it('TEST 1: Legacy or stale client CANNOT bypass per-reminder OCC by submitting full reminders array via PUT /api/config (with or without expectedConfigVersion)', async () => {
    const t1 = new Date(Date.now() + 3600_000).toISOString();
    await configStore.updateGuildConfig(GUILD_ID, {
      remindersEnabled: true,
      reminders: [
        { id: 'rem_A', channelId: CHANNEL_ID, message: 'Original A', time: t1, repeat: 'daily' },
      ],
    });

    // 1. Dashboard A reads current config (version V)
    const snapA = await (await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`)).json();

    // 2. Dashboard B updates rem_A via per-reminder CRUD (bumps rem_A.version -> 2 and configVersion -> V+1)
    const patchB = await authedFetch(ADMIN_B, `/api/guilds/${GUILD_ID}/reminders/rem_A`, {
      method: 'PATCH',
      body: { message: 'Updated by B', expectedVersion: 1 },
    });
    expect(patchB.status).toBe(200);

    // 3a. Dashboard A submits stale full reminders array WITH stale expectedConfigVersion -> 409 Conflict
    const staleWithVersion = await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`, {
      method: 'PUT',
      body: {
        reminders: snapA.reminders,
        expectedConfigVersion: snapA.configVersion,
      },
    });
    expect(staleWithVersion.status).toBe(409);

    // 3b. Legacy client tries to bypass OCC by omitting expectedConfigVersion altogether -> MUST BE REJECTED (428)
    const legacyNoVersion = await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`, {
      method: 'PUT',
      body: {
        reminders: snapA.reminders,
      },
    });
    expect(legacyNoVersion.status).toBe(428);
    const legacyBody = await legacyNoVersion.json();
    expect(legacyBody.code).toBe('VERSION_REQUIRED');

    // 3c. Even if a client fetches latest configVersion (V+1) but sends stale per-reminder version (1 < 2) -> 409 REMINDER_VERSION_CONFLICT
    const latestAfterB = await (await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`)).json();
    const stalePerRemVersion = await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`, {
      method: 'PUT',
      body: {
        reminders: [{ ...snapA.reminders[0], message: 'Bypass attempt', version: 1 }],
        expectedConfigVersion: latestAfterB.configVersion,
      },
    });
    expect(stalePerRemVersion.status).toBe(409);
    const perRemBody = await stalePerRemVersion.json();
    expect(perRemBody.code).toBe('REMINDER_VERSION_CONFLICT');

    // Verify B's edit was NEVER overwritten
    const finalCfg = await configStore.getGuildConfig(GUILD_ID, { fresh: true });
    expect(finalCfg.reminders.find((r) => r.id === 'rem_A').message).toBe('Updated by B');
  });

  // ── TEST 2 — PARTIAL SAVE RECOVERY ─────────────────────────────────────────
  it('TEST 2: Partial save failure (reminder ops succeed, final PUT fails with 409) tracks completed ops cleanly so retry never duplicates creates, resurrects deletes, or self-conflicts', async () => {
    expect(typeof configDiff.executeConfigSavePlan).toBe('function');

    const t1 = new Date(Date.now() + 3600_000).toISOString();
    const t2 = new Date(Date.now() + 7200_000).toISOString();
    const t3 = new Date(Date.now() + 10800_000).toISOString();

    await configStore.updateGuildConfig(GUILD_ID, {
      prefix: '!',
      welcomeMessage: 'Initial welcome',
      remindersEnabled: true,
      reminders: [
        { id: 'rem_keep', channelId: CHANNEL_ID, message: 'Keep v1', time: t1, repeat: 'daily' },
        { id: 'rem_del', channelId: CHANNEL_ID, message: 'Delete me', time: t2, repeat: 'none' },
      ],
    });

    const initialSnap = await (await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`)).json();

    // User drafts: delete rem_del, update rem_keep, create rem_new, AND edit welcomeMessage
    const draft = structuredClone(initialSnap);
    draft.reminders = [
      { ...draft.reminders[0], message: 'Keep updated to v2' },
      { id: 'rem_new', channelId: CHANNEL_ID, message: 'Newly created', time: t3, repeat: 'weekly' },
    ];
    draft.welcomeMessage = 'User new welcome';

    // Fault injection: right before PUT /api/config runs, Admin B concurrently updates prefix -> triggers 409 on PUT!
    let injectedConflict = false;
    const apiClient = {
      config: async (gid) => (await authedFetch(ADMIN_A, `/api/config?guildId=${gid}`)).json(),
      deleteReminder: async (gid, rid, expectedVersion) => {
        const res = await authedFetch(ADMIN_A, `/api/guilds/${gid}/reminders/${rid}?expectedVersion=${expectedVersion}`, { method: 'DELETE' });
        const body = await res.json();
        if (!res.ok) throw Object.assign(new Error(body.error), { status: res.status, code: body.code, data: body });
        return body;
      },
      updateReminder: async (gid, rid, patch, expectedVersion) => {
        const res = await authedFetch(ADMIN_A, `/api/guilds/${gid}/reminders/${rid}`, {
          method: 'PATCH',
          body: { ...patch, expectedVersion },
        });
        const body = await res.json();
        if (!res.ok) throw Object.assign(new Error(body.error), { status: res.status, code: body.code, data: body });
        return body;
      },
      createReminder: async (gid, rem) => {
        const res = await authedFetch(ADMIN_A, `/api/guilds/${gid}/reminders`, {
          method: 'POST',
          body: rem,
        });
        const body = await res.json();
        if (!res.ok) throw Object.assign(new Error(body.error), { status: res.status, code: body.code, data: body });
        return body;
      },
      saveConfig: async (gid, patch) => {
        if (!injectedConflict) {
          injectedConflict = true;
          // Admin B sneaks in a concurrent prefix change right before final PUT
          const cur = await (await authedFetch(ADMIN_B, `/api/config?guildId=${gid}`)).json();
          const bRes = await authedFetch(ADMIN_B, `/api/config?guildId=${gid}`, {
            method: 'PUT',
            body: { prefix: '$', expectedConfigVersion: cur.configVersion },
          });
          expect(bRes.status).toBe(200);
        }
        const res = await authedFetch(ADMIN_A, `/api/config?guildId=${gid}`, {
          method: 'PUT',
          body: patch,
        });
        const body = await res.json();
        if (!res.ok) throw Object.assign(new Error(body.error), { status: res.status, code: body.code, data: body });
        return body.config ?? body;
      },
    };

    const createSpy = vi.spyOn(apiClient, 'createReminder');
    const updateSpy = vi.spyOn(apiClient, 'updateReminder');
    const deleteSpy = vi.spyOn(apiClient, 'deleteReminder');

    // Attempt 1: deletes rem_del (OK), updates rem_keep (OK), creates rem_new (OK), PUT fails with 409!
    let partialErr = null;
    try {
      await configDiff.executeConfigSavePlan({
        guildId: GUILD_ID,
        serverSnapshot: initialSnap,
        currentDraft: draft,
        api: apiClient,
      });
    } catch (err) {
      partialErr = err;
    }

    expect(partialErr).toBeTruthy();
    expect(partialErr.status).toBe(409);
    expect(partialErr.completedOps).toHaveLength(3);
    expect(partialErr.failedStep).toBe('config_patch');
    // Synced snapshot reflects all 3 completed reminder ops + Admin B's prefix='$'
    expect(partialErr.syncedSnapshot.prefix).toBe('$');
    expect(partialErr.syncedSnapshot.reminders.map((r) => r.id).sort()).toEqual(['rem_keep', 'rem_new']);
    // Synced draft preserves user's unsaved welcomeMessage while syncing committed reminders + non-conflicting remote prefix
    expect(partialErr.syncedDraft.welcomeMessage).toBe('User new welcome');
    expect(partialErr.syncedDraft.prefix).toBe('$');

    // Attempt 2 (Retry): ONLY retries the failed config patch (welcomeMessage); ZERO duplicate reminder calls!
    createSpy.mockClear();
    updateSpy.mockClear();
    deleteSpy.mockClear();

    const retryResult = await configDiff.executeConfigSavePlan({
      guildId: GUILD_ID,
      serverSnapshot: partialErr.syncedSnapshot,
      currentDraft: partialErr.syncedDraft,
      api: apiClient,
    });

    expect(deleteSpy).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();

    // Final server state has EVERYTHING: Admin B's prefix, Admin A's welcomeMessage, updated rem_keep, created rem_new (no duplicates), deleted rem_del stays gone!
    expect(retryResult.prefix).toBe('$');
    expect(retryResult.welcomeMessage).toBe('User new welcome');
    expect(retryResult.reminders.map((r) => r.id).sort()).toEqual(['rem_keep', 'rem_new']);
    expect(retryResult.reminders.find((r) => r.id === 'rem_keep').message).toBe('Keep updated to v2');
    expect(retryResult.reminders.find((r) => r.id === 'rem_new').message).toBe('Newly created');
  });

  it('TEST 2b: Partial save failure caused by transient 500 Redis error on final PUT also retries cleanly with zero duplicate reminder ops', async () => {
    const t1 = new Date(Date.now() + 3600_000).toISOString();
    const t2 = new Date(Date.now() + 7200_000).toISOString();

    await configStore.updateGuildConfig(GUILD_ID, {
      prefix: '!',
      remindersEnabled: true,
      reminders: [{ id: 'rem_base', channelId: CHANNEL_ID, message: 'Base v1', time: t1, repeat: 'daily' }],
    });

    const snap = await (await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`)).json();
    const draft = structuredClone(snap);
    draft.reminders.push({ id: 'rem_added_500', channelId: CHANNEL_ID, message: 'Added before 500', time: t2, repeat: 'none' });
    draft.prefix = '!'; // unchanged
    draft.welcomeMessage = 'Welcome after 500 recovery';

    let injectRedis500 = true;
    const apiClient = {
      config: async (gid) => (await authedFetch(ADMIN_A, `/api/config?guildId=${gid}`)).json(),
      deleteReminder: vi.fn(),
      updateReminder: vi.fn(),
      createReminder: vi.fn(async (gid, rem) => {
        const res = await authedFetch(ADMIN_A, `/api/guilds/${gid}/reminders`, { method: 'POST', body: rem });
        const body = await res.json();
        if (!res.ok) throw Object.assign(new Error(body.error), { status: res.status, code: body.code, data: body });
        return body;
      }),
      saveConfig: vi.fn(async (gid, patch) => {
        if (injectRedis500) {
          injectRedis500 = false;
          redis.failNextSetKey = `config:guild:${gid}`;
        }
        const res = await authedFetch(ADMIN_A, `/api/config?guildId=${gid}`, { method: 'PUT', body: patch });
        const body = await res.json();
        if (!res.ok) throw Object.assign(new Error(body.error), { status: res.status, code: body.code, data: body });
        return body.config ?? body;
      }),
    };

    let err500 = null;
    try {
      await configDiff.executeConfigSavePlan({ guildId: GUILD_ID, serverSnapshot: snap, currentDraft: draft, api: apiClient });
    } catch (e) {
      err500 = e;
    }
    expect(err500?.status).toBe(500);
    expect(err500?.completedOps).toHaveLength(1);
    expect(err500?.failedStep).toBe('config_patch');

    apiClient.createReminder.mockClear();
    const recovered = await configDiff.executeConfigSavePlan({
      guildId: GUILD_ID,
      serverSnapshot: err500.syncedSnapshot,
      currentDraft: err500.syncedDraft,
      api: apiClient,
    });

    // createReminder must NOT run again (zero duplicate creation!)
    expect(apiClient.createReminder).not.toHaveBeenCalled();
    expect(recovered.welcomeMessage).toBe('Welcome after 500 recovery');
    expect(recovered.reminders.filter((r) => r.id === 'rem_added_500')).toHaveLength(1);
  });

  // ── TEST 3 — REQUIRED OCC VERSION ACROSS WRITE ENDPOINTS ───────────────────
  it('TEST 3: Requires expectedVersion on PATCH /reminders/:id and expectedConfigVersion on PUT /api/config without breaking internal ConfigStore updates', async () => {
    const t1 = new Date(Date.now() + 3600_000).toISOString();
    await configStore.updateGuildConfig(GUILD_ID, {
      remindersEnabled: true,
      reminders: [{ id: 'rem_occ', channelId: CHANNEL_ID, message: 'V1', time: t1, repeat: 'none' }],
    });

    // PATCH /reminders/:id WITHOUT expectedVersion -> 428 VERSION_REQUIRED
    const patchNoVer = await authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/reminders/rem_occ`, {
      method: 'PATCH',
      body: { message: 'Unversioned overwrite' },
    });
    expect(patchNoVer.status).toBe(428);
    expect((await patchNoVer.json()).code).toBe('VERSION_REQUIRED');

    // PUT /api/config WITHOUT expectedConfigVersion -> 428 VERSION_REQUIRED
    const putNoVer = await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`, {
      method: 'PUT',
      body: { prefix: '?' },
    });
    expect(putNoVer.status).toBe(428);
    expect((await putNoVer.json()).code).toBe('VERSION_REQUIRED');

    // Legitimate internal bot/worker mutation still works without HTTP expectedConfigVersion
    const workerRes = await configStore.mutateReminder(GUILD_ID, 'rem_occ', {
      mode: 'worker_schedule',
      expectedScheduledTime: t1,
      nextTime: new Date(Date.now() + 7200_000).toISOString(),
    });
    expect(workerRes.ok).toBe(true);
  });

  // ── TEST 4 — AUDIT LOG RELIABILITY & RECURSIVE SECRET REDACTION ────────────
  it('TEST 4: Failed Redis writes emit zero false audit logs, successful writes record guildId + userId + recursive redaction, and audit log failures are observable', async () => {
    const initial = await (await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`)).json();

    // 1. Failed Redis config write must NOT emit any audit log entry
    redis.failNextSetKey = `config:guild:${GUILD_ID}`;
    const failedRes = await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`, {
      method: 'PUT',
      body: { prefix: '?', expectedConfigVersion: initial.configVersion },
    });
    expect(failedRes.status).toBeGreaterThanOrEqual(500);
    const logsAfterFailure = await (await authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/audit-logs`)).json();
    expect(logsAfterFailure.logs).toHaveLength(0);

    // 2. Successful mutation records guildId, userId, user, action, changed fields, and recursively redacts nested secrets
    const okRes = await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`, {
      method: 'PUT',
      body: {
        prefix: '$',
        riotApiKey: 'RGAPI-top-secret-999',
        expectedConfigVersion: initial.configVersion,
      },
    });
    expect(okRes.status).toBe(200);

    const logsAfterSuccess = await (await authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/audit-logs`)).json();
    expect(logsAfterSuccess.logs).toHaveLength(1);
    const entry = logsAfterSuccess.logs[0];
    expect(entry.guildId).toBe(GUILD_ID);
    expect(entry.userId).toBe(ADMIN_A.id);
    expect(entry.user).toBe(ADMIN_A.username);
    expect(entry.action).toBe('UPDATE_GUILD_CONFIG');
    expect(entry.details.fields).toContain('prefix');
    expect(JSON.stringify(entry)).not.toContain('RGAPI-top-secret-999');

    // 3. Audit log write failure is observable via app.locals.auditLogMetrics (without failing the already-committed config write)
    const afterOk = await (await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`)).json();
    redis.failNextLpushKey = `guild:${GUILD_ID}:audit_logs`;
    const auditFailRes = await authedFetch(ADMIN_A, `/api/config?guildId=${GUILD_ID}`, {
      method: 'PUT',
      body: { prefix: '%', expectedConfigVersion: afterOk.configVersion },
    });
    expect(auditFailRes.status).toBe(200);
    expect(app.locals.auditLogMetrics).toBeDefined();
    expect(app.locals.auditLogMetrics.deliverySemantics).toBe('best-effort');
    expect(app.locals.auditLogMetrics.failed).toBeGreaterThanOrEqual(1);
    expect(app.locals.auditLogMetrics.lastError).toMatch(/Simulated Redis LPUSH failure/);

    // 4. Recursive secret redaction catches arbitrary nested secrets while preserving safe boolean metadata flags
    const redacted = sanitizeAuditValue({
      fields: ['prefix'],
      riotApiKeyUpdated: true,
      nested: {
        webhookSecret: 'whsec_12345',
        deep: {
          oauthToken: 'oauth_tok_abc',
          custom_api_key: 'key_xyz',
          safeLabel: 'keep_me',
        },
      },
    });
    expect(redacted.riotApiKeyUpdated).toBe(true);
    expect(redacted.nested.webhookSecret).toBe('[REDACTED]');
    expect(redacted.nested.deep.oauthToken).toBe('[REDACTED]');
    expect(redacted.nested.deep.custom_api_key).toBe('[REDACTED]');
    expect(redacted.nested.deep.safeLabel).toBe('keep_me');
  });

  // ── TASK 1 — DELETE REMINDER OCC (FINAL CLOSURE) ───────────────────────────
  it('TASK 1: DELETE /api/guilds/:guildId/reminders/:id enforces required OCC version (428 missing, 409 stale, 404 retry) without breaking internal worker deletion', async () => {
    const t1 = new Date(Date.now() + 3600_000).toISOString();
    const t2 = new Date(Date.now() + 7200_000).toISOString();
    await configStore.updateGuildConfig(GUILD_ID, {
      remindersEnabled: true,
      reminders: [
        { id: 'rem_del_occ', channelId: CHANNEL_ID, message: 'Original v1', time: t1, repeat: 'daily' },
        { id: 'rem_oneshot', channelId: CHANNEL_ID, message: 'One shot worker', time: t2, repeat: 'none' },
      ],
    });

    // 1. Missing expectedVersion & If-Match -> 428 VERSION_REQUIRED
    const missingVer = await authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/reminders/rem_del_occ`, {
      method: 'DELETE',
    });
    expect(missingVer.status).toBe(428);
    expect((await missingVer.json()).code).toBe('VERSION_REQUIRED');

    // 2. Admin B updates rem_del_occ (v1 -> v2)
    const editB = await authedFetch(ADMIN_B, `/api/guilds/${GUILD_ID}/reminders/rem_del_occ`, {
      method: 'PATCH',
      body: { message: 'Edited by Admin B', expectedVersion: 1 },
    });
    expect(editB.status).toBe(200);

    // 3. Admin A tries to delete with stale expectedVersion=1 -> 409 REMINDER_VERSION_CONFLICT
    const staleDel = await authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/reminders/rem_del_occ?expectedVersion=1`, {
      method: 'DELETE',
    });
    expect(staleDel.status).toBe(409);
    const staleBody = await staleDel.json();
    expect(staleBody.code).toBe('REMINDER_VERSION_CONFLICT');
    expect(staleBody.currentVersion).toBe(2);

    // Reminder is still intact on server!
    const midCfg = await configStore.getGuildConfig(GUILD_ID, { fresh: true });
    expect(midCfg.reminders.find((r) => r.id === 'rem_del_occ')?.message).toBe('Edited by Admin B');

    // 4. Delete with current If-Match version (2) -> 200 OK
    const validDel = await authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/reminders/rem_del_occ`, {
      method: 'DELETE',
      headers: { 'If-Match': '"2"' },
    });
    expect(validDel.status).toBe(200);

    // 5. Stale retry after successful delete -> 404 NOT_FOUND
    const retryDel = await authedFetch(ADMIN_A, `/api/guilds/${GUILD_ID}/reminders/rem_del_occ?expectedVersion=2`, {
      method: 'DELETE',
    });
    expect(retryDel.status).toBe(404);
    expect((await retryDel.json()).code).toBe('NOT_FOUND');

    // 6. Dashboard computeReminderDiffOps always supplies integer expectedVersion
    const diff = configDiff.computeReminderDiffOps(
      [{ id: 'legacy_rem', channelId: CHANNEL_ID, message: 'No version field', time: t1 }],
      []
    );
    expect(diff.deletes).toEqual([{ id: 'legacy_rem', expectedVersion: 1 }]);

    // 7. Internal worker one-shot deletion via mutateReminder still succeeds seamlessly
    const workerDel = await configStore.mutateReminder(GUILD_ID, 'rem_oneshot', {
      mode: 'worker_schedule',
      expectedScheduledTime: t2,
      nextTime: null,
    });
    expect(workerDel.ok).toBe(true);
    expect(workerDel.action).toBe('deleted');
  });
});
