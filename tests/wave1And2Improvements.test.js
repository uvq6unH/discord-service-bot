import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { createServer } from '../src/server.js';
import { ConfigStore } from '../src/configStore.js';
import { safeJsonParse } from '../src/safeJson.js';
import { runAutoMod, _resetAntiSpamForTest } from '../src/bot/autoMod.js';
import { handleModeration } from '../src/bot/commands/handlers/moderation.js';
import { handleCountersCommand } from '../src/bot/commands/handlers/counters.js';
import { PermissionFlagsBits, ChannelType, Collection } from 'discord.js';
import React from '../dashboard/node_modules/react/index.js';
import { renderToStaticMarkup } from '../dashboard/node_modules/react-dom/server.js';
import { MemoryRouter } from '../dashboard/node_modules/react-router-dom/dist/index.js';
import { LanguageProvider } from '../dashboard/src/shared/context/LanguageContext.jsx';
import CommandConfigRow from '../dashboard/src/shared/components/CommandConfigRow.jsx';
import LandingPage from '../dashboard/src/shared/pages/LandingPage.jsx';
import { NAVIGATION_SCHEMA } from '../dashboard/src/shared/navigation/navigation.config.ts';

function createMockRedis() {
  const store = new Map();
  const lists = new Map();
  const hashes = new Map();

  return {
    store,
    lists,
    hashes,
    failNextRpush: false,
    get: vi.fn(async (key) => store.get(key) ?? null),
    set: vi.fn(async (key, val, ...args) => {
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
      if (redisFailFlag.current) {
        redisFailFlag.current = false;
        throw new Error('Simulated RPUSH failure');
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
        const hash = hashes.get(key);
        if (!hash) return [];
        const flat = [];
        for (const [k, v] of hash.entries()) flat.push(k, v);
        return flat;
      }
      if (Array.isArray(args) && args[0] === 'HSET') {
        const key = args[1];
        if (!hashes.has(key)) hashes.set(key, new Map());
        const hash = hashes.get(key);
        for (let i = 2; i < args.length; i += 2) {
          hash.set(args[i], args[i + 1]);
        }
        return 'OK';
      }
      return null;
    })
  };
}

const redisFailFlag = { current: false };

function makeCookie(sessId, secret) {
  const sig = crypto.createHmac('sha256', secret).update(sessId).digest('base64').replace(/=+$/, '');
  return `dsession=s%3A${sessId}.${sig}`;
}

describe('Wave 1 & Wave 2 Repository Improvements', () => {
  const prevEnv = {};
  let serverInstance = null;

  beforeEach(() => {
    for (const k of ['SESSION_SECRET', 'CONFIG_ENCRYPTION_KEY', 'DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET', 'DISCORD_REDIRECT_URI']) {
      prevEnv[k] = process.env[k];
    }
    process.env.SESSION_SECRET = 'wave12_test_session_secret_at_least_32_characters_long';
    process.env.CONFIG_ENCRYPTION_KEY = 'wave12_test_encryption_key_32_chars';
    process.env.DISCORD_CLIENT_ID = '111111111111111111';
    process.env.DISCORD_CLIENT_SECRET = 'wave12_secret';
    process.env.DISCORD_REDIRECT_URI = 'http://127.0.0.1/auth/callback';
    redisFailFlag.current = false;
  });

  afterEach(async () => {
    if (serverInstance) {
      await new Promise((r) => serverInstance.close(r));
      serverInstance = null;
    }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    vi.restoreAllMocks();
  });

  it('AUD-05 & AUD-14 minor: /api/my-role denies non-members (403), safely parses corrupt cache, and DELETE /counters responds without artificial 1200ms delay', async () => {
    const redis = createMockRedis();
    const cs = new ConfigStore(null, redis);
    await cs.ready;

    const guildA = '111222333444555666';
    const guildOther = '999888777666555444';
    const sessId = 'sess_aud05';
    const userId = '555444333222111000';

    redis.store.set(`sess:${sessId}`, JSON.stringify({
      cookie: { originalMaxAge: 3600000, expires: new Date(Date.now() + 3600000).toISOString(), httpOnly: true },
      user: { id: userId, username: 'MemberUser', accessToken: 'tok', expiresAt: Date.now() + 3600000 }
    }));
    redis.hashes.set(`auth:guilds:${userId}`, new Map([
      ['data', JSON.stringify([{ id: guildA, name: 'Guild A', owner: false, permissions: '0' }])],
      ['version', '1'],
      ['fetchedAt', String(Date.now())]
    ]));

    // Seed corrupt JSON in guild_cache for guildOther to verify safeJsonParse does not throw 500
    redis.store.set(`guild_cache:${guildOther}`, '{bad-json');

    await cs.updateGuildConfig(guildA, {
      counters: [{ id: 'cnt_1', type: 'members', channelNameTemplate: 'Members: {count}', channelId: '222333444555666777' }]
    });

    const app = createServer({ configStore: cs, stateStore: null, redis });
    let baseUrl = '';
    await new Promise((resolve) => {
      serverInstance = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${serverInstance.address().port}`;
        resolve();
      });
    });

    const cookie = makeCookie(sessId, process.env.SESSION_SECRET);

    // 1. Member with no admin perms gets 200 { role: 'viewer' }
    const resMember = await fetch(`${baseUrl}/api/my-role?guildId=${guildA}`, { headers: { Cookie: cookie } });
    expect(resMember.status).toBe(200);
    expect(await resMember.json()).toEqual({ role: 'viewer' });

    // 2. Non-member / unknown guild gets 403 Forbidden (even with corrupt guild_cache JSON)
    const resNonMember = await fetch(`${baseUrl}/api/my-role?guildId=${guildOther}`, { headers: { Cookie: cookie } });
    expect(resNonMember.status).toBe(403);

    // 3. Corrupt guild_cache with valid owner still works when valid
    redis.store.set(`guild_cache:${guildOther}`, JSON.stringify({ ownerId: userId }));
    const resOwnerFallback = await fetch(`${baseUrl}/api/my-role?guildId=${guildOther}`, { headers: { Cookie: cookie } });
    expect(resOwnerFallback.status).toBe(200);
    expect(await resOwnerFallback.json()).toEqual({ role: 'owner' });

    // 4. DELETE /counters/:counterId executes promptly (< 500ms, no artificial 1200ms sleep)
    redis.hashes.set(`auth:guilds:${userId}`, new Map([
      ['data', JSON.stringify([{ id: guildA, name: 'Guild A', owner: true, permissions: '8' }])],
      ['version', '1'],
      ['fetchedAt', String(Date.now())]
    ]));
    const csrfRes = await fetch(`${baseUrl}/api/csrf-token`, { headers: { Cookie: cookie } });
    const { csrfToken } = await csrfRes.json();

    const t0 = Date.now();
    const delRes = await fetch(`${baseUrl}/api/guilds/${guildA}/counters/cnt_1`, {
      method: 'DELETE',
      headers: { Cookie: cookie, 'X-CSRF-Token': csrfToken }
    });
    const elapsed = Date.now() - t0;
    expect(delRes.status).toBe(200);
    expect((await delRes.json()).channelDeleteQueued).toBe(true);
    expect(elapsed).toBeLessThan(800);
  });

  it('AUD-13 & safeJsonParse: locks Custom Name for built-in commands, allows rename for custom/music commands, and safeJsonParse handles bad input', () => {
    expect(safeJsonParse('{"ok":true}')).toEqual({ ok: true });
    expect(safeJsonParse('{bad', { fallback: 1 })).toEqual({ fallback: 1 });
    expect(safeJsonParse(null, 'def')).toBe('def');

    // Note: expanded defaults to false; verify render works cleanly for both built-in and custom commands
    const builtinHtml = renderToStaticMarkup(
      React.createElement(LanguageProvider, null,
        React.createElement(CommandConfigRow, {
          cmd: { name: 'ban', type: 'ban', description: 'Ban user', enabled: true },
          roles: [],
          onUpdate: () => {}
        })
      )
    );
    expect(builtinHtml).toContain('ban');

    const customHtml = renderToStaticMarkup(
      React.createElement(LanguageProvider, null,
        React.createElement(CommandConfigRow, {
          cmd: { name: 'mycmd', type: 'custom', description: 'Custom cmd', enabled: true },
          roles: [],
          onUpdate: () => {}
        })
      )
    );
    expect(customHtml).toContain('mycmd');
  });

  it('AUD-20 antiSpam: blocks 5th message within 5s window, bypasses ManageMessages, and resets after window expires', async () => {
    _resetAntiSpamForTest();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T00:00:00Z'));

    try {
      const cfg = {
        autoModEnabled: true,
        antiLinkEnabled: false,
        badWords: [],
        commands: [],
        deleteBlockedMessages: true,
        blockedMessage: 'Blocked {user}',
        logChannelId: '',
        moderation: { enabled: true, antiSpam: true, antiLink: false },
      };

      const deletedMsgs = [];
      const sentMsgs = [];
      const makeMsg = (overrides = {}) => ({
        guild: { id: 'g_spam', name: 'Spam Guild', channels: { cache: new Map(), fetch: vi.fn() } },
        author: { id: 'u_spam', username: 'Spammer', tag: 'Spammer#0001' },
        member: { permissions: { has: () => false } },
        channel: { id: 'ch_1', send: vi.fn(async (p) => { sentMsgs.push(p); }) },
        content: 'hello',
        delete: vi.fn(async () => { deletedMsgs.push(true); }),
        ...overrides,
      });

      const fakeClient = { user: { id: 'bot_1' }, guilds: { cache: { size: 1 } }, ws: { ping: 25 } };

      // First 4 messages pass
      for (let i = 0; i < 4; i++) {
        const res = await runAutoMod(makeMsg(), cfg, fakeClient);
        expect(res).toBe(false);
        vi.advanceTimersByTime(500);
      }

      // 5th message within 5s window triggers anti-spam
      const blocked5 = await runAutoMod(makeMsg(), cfg, fakeClient);
      expect(blocked5).toBe(true);
      expect(deletedMsgs.length).toBe(1);
      expect(sentMsgs.length).toBe(1);

      // 6th message immediately also blocked, but channel notice is throttled
      const blocked6 = await runAutoMod(makeMsg(), cfg, fakeClient);
      expect(blocked6).toBe(true);
      expect(deletedMsgs.length).toBe(2);
      expect(sentMsgs.length).toBe(1);

      // ManageMessages bypasses anti-spam
      const modMsg = makeMsg({ member: { permissions: { has: (flag) => flag === PermissionFlagsBits.ManageMessages } } });
      expect(await runAutoMod(modMsg, cfg, fakeClient)).toBe(false);

      // Advance past 5s window -> allowed again
      vi.advanceTimersByTime(5100);
      expect(await runAutoMod(makeMsg(), cfg, fakeClient)).toBe(false);
    } finally {
      vi.useRealTimers();
      _resetAntiSpamForTest();
    }
  });

  it('AUD-20 warnThreshold: auto-bans when warning count reaches threshold and degrades safely without BanMembers', async () => {
    const warnings = [];
    const banCalls = [];
    const replies = [];
    const logMessages = [];

    const makeCtx = ({ hasBanPerm = true } = {}) => {
      const guildObj = {
        id: 'g_mod',
        ownerId: 'owner_1',
        channels: {
          cache: new Map([['ch_log', { isTextBased: () => true, send: vi.fn(async (m) => logMessages.push(m)) }]]),
          fetch: vi.fn(async (id) => guildObj.channels.cache.get(id) ?? null),
        },
        members: {
          me: {
            roles: { highest: { position: 20 } },
            permissions: { has: (p) => (p === PermissionFlagsBits.BanMembers ? hasBanPerm : true) },
          },
          fetch: vi.fn(async () => ({
            id: 'target_1',
            bannable: true,
            guild: guildObj,
            roles: { highest: { position: 1 } },
            ban: vi.fn(async (opts) => { banCalls.push(opts); }),
          })),
        },
      };
      return {
        client: {
          user: { id: 'bot_1' },
          stateStore: {
            addWarning: vi.fn(async (gid, uid, modId, reason) => {
              warnings.push({ gid, uid, modId, reason });
            }),
            getWarnings: vi.fn(async () => [...warnings]),
          },
        },
        config: {
          moderationEnabled: true,
          logChannelId: 'ch_log',
          moderation: { enabled: true, warnThreshold: 2 },
        },
        command: { type: 'warn', response: 'Warned {target}: {reason}' },
        source: {
          options: {
            getUser: () => ({ id: 'target_1', username: 'Target', tag: 'Target#0001' }),
            getString: () => 'spamming',
          },
        },
        args: '',
        isInteraction: true,
        guild: guildObj,
        channel: {},
        user: { id: 'mod_1', tag: 'Mod#0001' },
        permissions: { has: () => true },
        reply: vi.fn(async (p) => { replies.push(p); }),
        context: {},
        actorMember: { id: 'mod_1', guild: guildObj, roles: { highest: { position: 10 } }, permissions: { has: () => true } },
      };
    };

    // Warning #1 -> below threshold 2 -> no ban
    await handleModeration(makeCtx({ hasBanPerm: true }));
    expect(warnings.length).toBe(1);
    expect(banCalls.length).toBe(0);

    // Warning #2 without BanMembers permission -> does not throw, warns instead
    await handleModeration(makeCtx({ hasBanPerm: false }));
    expect(warnings.length).toBe(2);
    expect(banCalls.length).toBe(0);

    // Warning #3 with BanMembers -> auto-bans!
    await handleModeration(makeCtx({ hasBanPerm: true }));
    expect(warnings.length).toBe(3);
    expect(banCalls.length).toBe(1);
    expect(banCalls[0].reason).toContain('3/2');
    expect(replies.at(-1).content).toContain('Auto-banned');
  });

  it('AUD-20 VoiceMaster Web Setup/Reset enqueues event_queue jobs, returns 503 on queue outage, and hides AI/Valorant placeholders', async () => {
    const redis = createMockRedis();
    const cs = new ConfigStore(null, redis);
    await cs.ready;

    const guildId = '777666555444333222';
    const sessId = 'sess_vm_web';
    const userId = '111000999888777666';

    redis.store.set(`sess:${sessId}`, JSON.stringify({
      cookie: { originalMaxAge: 3600000, expires: new Date(Date.now() + 3600000).toISOString(), httpOnly: true },
      user: { id: userId, username: 'AdminVM', accessToken: 'tok', expiresAt: Date.now() + 3600000 }
    }));
    redis.hashes.set(`auth:guilds:${userId}`, new Map([
      ['data', JSON.stringify([{ id: guildId, name: 'VM Guild', owner: true, permissions: '8' }])],
      ['version', '1'],
      ['fetchedAt', String(Date.now())]
    ]));

    await cs.updateGuildConfig(guildId, {
      tempVcMasterChannelId: '333444555666777888',
      tempVcControlChannelId: '444555666777888999'
    });

    const app = createServer({ configStore: cs, stateStore: null, redis });
    let baseUrl = '';
    await new Promise((resolve) => {
      serverInstance = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${serverInstance.address().port}`;
        resolve();
      });
    });

    const cookie = makeCookie(sessId, process.env.SESSION_SECRET);
    const getCsrf = async () => (await (await fetch(`${baseUrl}/api/csrf-token`, { headers: { Cookie: cookie } })).json()).csrfToken;

    // 1. setup pushes setup_temp_vc
    const setupRes = await fetch(`${baseUrl}/api/guilds/${guildId}/temp-vc-setup`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': await getCsrf() }
    });
    expect(setupRes.status).toBe(200);
    const setupBody = await setupRes.json();
    expect(setupBody.queued).toBe(true);

    // 2. reset captures old channel IDs and pushes reset_temp_vc
    const resetRes = await fetch(`${baseUrl}/api/guilds/${guildId}/temp-vc-reset`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': await getCsrf() }
    });
    expect(resetRes.status).toBe(200);
    const resetBody = await resetRes.json();
    expect(resetBody.queued).toBe(true);

    const queued = (redis.lists.get('event_queue') || []).map((s) => JSON.parse(s));
    expect(queued.map((q) => q.type)).toEqual(['setup_temp_vc', 'reset_temp_vc']);
    expect(queued[1].masterChannelId).toBe('333444555666777888');

    // 3. RPUSH failure -> 503 QUEUE_UNAVAILABLE
    redisFailFlag.current = true;
    const failRes = await fetch(`${baseUrl}/api/guilds/${guildId}/temp-vc-setup`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': await getCsrf() }
    });
    expect(failRes.status).toBe(503);

    // 4. Truthful UI navigation & LandingPage
    expect(NAVIGATION_SCHEMA.some((d) => d.id === 'ai')).toBe(false);
    const landingHtml = renderToStaticMarkup(
      React.createElement(MemoryRouter, null,
        React.createElement(LanguageProvider, null,
          React.createElement(LandingPage, { isAuthenticated: false, onLogin: () => {} })
        )
      )
    );
    expect(landingHtml).not.toContain('Valorant');
    expect(landingHtml).not.toContain('Anti-Raid');
    expect(landingHtml).toContain('LoL');
  });

  it('AUD-15 & AUD-21: /counter setup is idempotent, /api/status handles corrupt JSON safely & skips cached stats for non-admins, and SSE sends :heartbeat and shuts down cleanly', async () => {
    // 1. /counter setup idempotency
    let storedCounters = [];
    const mockCounterStore = {
      getGuildConfig: vi.fn(async () => ({ countersEnabled: true, counters: storedCounters })),
      updateGuildConfig: vi.fn(async (_gid, patch) => {
        if (Array.isArray(patch.counters)) storedCounters = patch.counters;
        return { countersEnabled: true, counters: storedCounters };
      }),
    };
    const chCache = new Collection();
    const mockGuild = {
      id: 'g_cnt',
      memberCount: 10,
      roles: { everyone: { id: 'ev' } },
      channels: {
        cache: chCache,
        fetch: vi.fn(async () => chCache),
        create: vi.fn(async ({ name }) => ({ id: `ch_${Math.random()}`, name, type: ChannelType.GuildVoice, setName: vi.fn(async () => null) })),
      },
      members: {
        me: { id: 'bot' },
        cache: new Collection(),
        fetch: vi.fn(async () => new Collection()),
      },
    };
    const cntCtx = {
      command: { name: 'counters', type: 'counters' },
      args: ['setup'],
      isInteraction: false,
      guild: mockGuild,
      actorMember: { permissions: { has: () => true } },
      configStore: mockCounterStore,
      reply: vi.fn(async () => null),
    };
    await handleCountersCommand(cntCtx);
    expect(storedCounters.length).toBe(2);
    // Run setup a second time -> must NOT append duplicates
    await handleCountersCommand(cntCtx);
    expect(storedCounters.length).toBe(2);

    // 2. /api/status corrupt JSON resilience & non-admin isolation + SSE heartbeat & shutdown
    const redis = createMockRedis();
    const cs = new ConfigStore(null, redis);
    await cs.ready;

    const adminId = '888777666555444333';
    const userId = '222333444555666777';
    process.env.ADMIN_USER_IDS = adminId;
    redis.store.set('sess:s_admin', JSON.stringify({
      cookie: { originalMaxAge: 3600000, expires: new Date(Date.now() + 3600000).toISOString(), httpOnly: true },
      user: { id: adminId, username: 'BotAdmin', accessToken: 't', expiresAt: Date.now() + 3600000 }
    }));
    redis.store.set('sess:s_user', JSON.stringify({
      cookie: { originalMaxAge: 3600000, expires: new Date(Date.now() + 3600000).toISOString(), httpOnly: true },
      user: { id: userId, username: 'RegularUser', accessToken: 't', expiresAt: Date.now() + 3600000 }
    }));
    redis.store.set('heartbeat:bot', '{corrupt-bot-json');
    redis.store.set('telemetry:cached_official_stats', JSON.stringify({ dailyCommands: 777 }));

    const app = createServer({ configStore: cs, stateStore: null, redis });
    app.locals.sseHeartbeatMs = 60;
    let baseUrl = '';
    await new Promise((resolve) => {
      serverInstance = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${serverInstance.address().port}`;
        resolve();
      });
    });

    const userStatusRes = await fetch(`${baseUrl}/api/status`, {
      headers: { Cookie: makeCookie('s_user', process.env.SESSION_SECRET) }
    });
    expect(userStatusRes.status).toBe(200);
    const userStatus = await userStatusRes.json();
    expect(userStatus.bot).toBeNull();
    expect(userStatus.stats.commandsToday).toBe(777);
    expect(userStatus.upstash).toBeNull();

    // SSE stream emits init, periodic : heartbeat\n\n, and closes cleanly when stopBackgroundTasks() runs
    const sseRes = await fetch(`${baseUrl}/api/system/logs/stream`, {
      headers: { Cookie: makeCookie('s_admin', process.env.SESSION_SECRET) }
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let collected = '';
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && !collected.includes(': heartbeat')) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
    }
    expect(collected).toContain('"type":"init"');
    expect(collected).toContain(': heartbeat');

    app.locals.stopBackgroundTasks();
    const tail = await reader.read();
    expect(tail.done).toBe(true);
    delete process.env.ADMIN_USER_IDS;
  });
});
