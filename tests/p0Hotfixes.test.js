import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Events, PermissionFlagsBits } from 'discord.js';

import { createAuthRouter, parseAdminUserIds } from '../src/auth.js';
import { extractApplicationOwnerIds } from '../src/bot.js';
import { createServer } from '../src/server.js';
import { createBot, writeGuildMetaCache, writeGuildCache } from '../src/bot.js';
import { handleComponentInteraction } from '../src/bot/interactions.js';
import { getTempChannelOwner, setTempChannelOwner } from '../src/bot/tempVoice.js';
import { handleMusicCommand } from '../src/bot/commands/handlers/music.js';
import { ConfigStore } from '../src/configStore.js';
import { StateStore } from '../src/stateStore.js';

function createMockRedis(initial = {}) {
  const store = new Map(Object.entries(initial));
  const hashes = new Map();
  const sets = new Map();
  return {
    store,
    hashes,
    sets,
    get: vi.fn(async (k) => store.get(k) ?? null),
    set: vi.fn(async (k, v, ...args) => {
      if (args.includes('NX') && store.has(k)) return null;
      store.set(k, typeof v === 'string' ? v : JSON.stringify(v));
      return 'OK';
    }),
    del: vi.fn(async (k) => (store.delete(k) ? 1 : 0)),
    incr: vi.fn(async (k) => {
      const next = (parseInt(store.get(k) || '0', 10) || 0) + 1;
      store.set(k, String(next));
      return next;
    }),
    expire: vi.fn(async () => 1),
    llen: vi.fn(async () => 0),
    lpush: vi.fn(async () => 1),
    ltrim: vi.fn(async () => 1),
    dbsize: vi.fn(async () => store.size),
    info: vi.fn(async () => 'total_commands_processed:100\ntotal_data_size:2048\n'),
    mget: vi.fn(async (...keys) => keys.map((k) => store.get(k) ?? null)),
    sadd: vi.fn(async (k, member) => {
      if (!sets.has(k)) sets.set(k, new Set());
      sets.get(k).add(String(member));
      return 1;
    }),
    srem: vi.fn(async (k, member) => (sets.get(k)?.delete(String(member)) ? 1 : 0)),
    smembers: vi.fn(async (k) => [...(sets.get(k) || [])]),
    hget: vi.fn(async (k, f) => hashes.get(k)?.get(f) ?? null),
    hset: vi.fn(async (k, f, v) => {
      if (!hashes.has(k)) hashes.set(k, new Map());
      hashes.get(k).set(f, String(v));
      return 1;
    }),
    eval: vi.fn(async (script, _n, ...args) => {
      if (typeof script === 'string' && script.includes('del') && args.length >= 2) {
        if (store.get(args[0]) === args[1]) {
          store.delete(args[0]);
          return 1;
        }
        return 0;
      }
      return 1;
    }),
    _request: vi.fn(async (args) => {
      if (Array.isArray(args) && args[0] === 'HGETALL') {
        const key = args[1];
        if (key === 'auth:guilds:user_regular' || key === 'auth:guilds:user_admin') {
          return [
            'data',
            JSON.stringify([{ id: '987654321098765432', name: 'Test Guild', owner: true, permissions: '8' }]),
            'version',
            '1',
            'fetchedAt',
            String(Date.now()),
          ];
        }
      }
      return null;
    }),
    pipeline: vi.fn(async () => []),
  };
}

describe('P0 Hotfixes Regression Suite', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    process.env.SESSION_SECRET = 'super_secret_session_key_that_is_at_least_32_characters_long';
    process.env.DISCORD_CLIENT_ID = '111111111111111111';
    process.env.DISCORD_CLIENT_SECRET = 'client_secret_xyz';
    process.env.DISCORD_REDIRECT_URI = 'http://localhost/auth/callback';
    delete process.env.ADMIN_USER_IDS;
    delete process.env.ENABLE_AUTH_DIAG;
    delete process.env.ALLOW_DEV_AUTH;
    delete process.env.UPSTASH_EMAIL;
    delete process.env.UPSTASH_API_KEY;
    delete process.env.UPTIMEROBOT_API_KEY;
    process.env.NODE_ENV = 'test';
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    vi.restoreAllMocks();
  });

  describe('P0-1 & P0-2: Bot-Admin RBAC, /auth/diag, /auth/me, /api/status, /api/system/*', () => {
    let serverInstance = null;
    let baseUrl = '';

    afterEach(async () => {
      if (serverInstance) {
        await new Promise((resolve) => serverInstance.close(resolve));
        serverInstance = null;
      }
    });

    function makeCookie(sessionId) {
      const hash = crypto
        .createHmac('sha256', process.env.SESSION_SECRET)
        .update(sessionId)
        .digest('base64')
        .replace(/=+$/, '');
      return `dsession=s%3A${sessionId}.${hash}`;
    }

    function seedUserSession(mockRedis, sessionId, userId, username = 'User') {
      mockRedis.store.set(
        `sess:${sessionId}`,
        JSON.stringify({
          cookie: { originalMaxAge: 3600000, expires: new Date(Date.now() + 3600000).toISOString(), httpOnly: true },
          user: { id: userId, username, avatar: null, accessToken: 'tok', expiresAt: Date.now() + 3600000 },
        })
      );
    }

    async function listenServer({ mockRedis, mockConfigStore, mockStateStore }) {
      const app = createServer({
        configStore: mockConfigStore,
        stateStore: mockStateStore,
        redis: mockRedis,
      });
      await new Promise((resolve) => {
        serverInstance = app.listen(0, '127.0.0.1', () => {
          baseUrl = `http://127.0.0.1:${serverInstance.address().port}`;
          resolve();
        });
      });
    }

    it('parses ADMIN_USER_IDS and extracts both User and Team application owner IDs', () => {
      const ids = parseAdminUserIds(' 111 , 222, ,333 ');
      expect([...ids]).toEqual(['111', '222', '333']);

      expect(extractApplicationOwnerIds(null)).toEqual([]);
      expect(extractApplicationOwnerIds({ application: { owner: { id: '999' } } })).toEqual(['999']);
      expect(
        extractApplicationOwnerIds({
          application: {
            owner: {
              ownerId: 'owner_1',
              members: new Map([['member_1', {}], ['member_2', {}]]),
            },
          },
        })
      ).toEqual(['owner_1', 'member_1', 'member_2']);
    });

    it('locks down GET /auth/diag (401 unauth, 403 non-admin, 404 in prod, 200 for bot-admin with safe malformed 429 parse)', async () => {
      process.env.ADMIN_USER_IDS = 'user_admin';
      const mockRedis = createMockRedis({ 'debug:last_auth_429': 'not-valid-json{{' });
      const mockConfigStore = { _redis: mockRedis, listGuildIds: vi.fn(async () => []), getGuildConfig: vi.fn(async () => ({})) };
      const mockStateStore = {};
      seedUserSession(mockRedis, 'sess_reg', 'user_regular', 'Regular');
      seedUserSession(mockRedis, 'sess_adm', 'user_admin', 'BotAdmin');

      const realFetch = global.fetch;
      global.fetch = vi.fn(async (url, init) => {
        if (String(url).includes('/oauth2/token')) {
          return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        return realFetch(url, init);
      });

      try {
        await listenServer({ mockRedis, mockConfigStore, mockStateStore });

        const rUnauth = await fetch(`${baseUrl}/auth/diag`);
        expect(rUnauth.status).toBe(401);

        const rNonAdmin = await fetch(`${baseUrl}/auth/diag`, { headers: { Cookie: makeCookie('sess_reg') } });
        expect(rNonAdmin.status).toBe(403);

        const rAdmin = await fetch(`${baseUrl}/auth/diag`, { headers: { Cookie: makeCookie('sess_adm') } });
        expect(rAdmin.status).toBe(200);
        const body = await rAdmin.json();
        expect(body.ok).toBe(true);
        expect(body.lastRecorded429).toBe('not-valid-json{{');

        // Production disables /auth/diag unless ENABLE_AUTH_DIAG === 'true'
        await new Promise((resolve) => serverInstance.close(resolve));
        serverInstance = null;
        process.env.NODE_ENV = 'production';
        await listenServer({ mockRedis, mockConfigStore, mockStateStore });
        const rProdAdmin = await fetch(`${baseUrl}/auth/diag`, { headers: { Cookie: makeCookie('sess_adm') } });
        expect(rProdAdmin.status).toBe(404);
      } finally {
        global.fetch = realFetch;
      }
    });

    it('exposes isBotAdmin on /auth/me, redacts /api/status for non-admins, and locks /api/system/*', async () => {
      process.env.ADMIN_USER_IDS = 'user_admin';
      const mockRedis = createMockRedis({
        'bot:app_owner_ids': JSON.stringify(['user_redis_owner']),
        'telemetry:cached_official_stats': JSON.stringify({ dailyCommands: 42, connected: true }),
        'heartbeat:bot': JSON.stringify({
          ts: new Date(Date.now() - 350_000).toISOString(),
          uptimeS: 500,
          uptime: 500_000,
          cpu: 12.5,
          memory: 123456789,
          ping: 24,
          guilds: 3,
          ready: true,
          tag: 'Bot#0001',
          commit: 'abc1234',
          version: '0.1.0',
        }),
      });
      const mockConfigStore = { _redis: mockRedis, listGuildIds: vi.fn(async () => ['987654321098765432']), getGuildConfig: vi.fn(async () => ({})) };
      const mockStateStore = {};
      seedUserSession(mockRedis, 'sess_reg', 'user_regular', 'Regular');
      seedUserSession(mockRedis, 'sess_adm', 'user_admin', 'BotAdmin');
      seedUserSession(mockRedis, 'sess_owner', 'user_redis_owner', 'AppOwner');

      await listenServer({ mockRedis, mockConfigStore, mockStateStore });

      // /auth/me checks
      const meReg = await (await fetch(`${baseUrl}/auth/me`, { headers: { Cookie: makeCookie('sess_reg') } })).json();
      expect(meReg.isBotAdmin).toBe(false);

      const meAdm = await (await fetch(`${baseUrl}/auth/me`, { headers: { Cookie: makeCookie('sess_adm') } })).json();
      expect(meAdm.isBotAdmin).toBe(true);

      const meOwner = await (await fetch(`${baseUrl}/auth/me`, { headers: { Cookie: makeCookie('sess_owner') } })).json();
      expect(meOwner.isBotAdmin).toBe(true);

      // /api/status redaction for regular user + P0-4 350s heartbeat freshness (< 420s)
      const statusRegRes = await fetch(`${baseUrl}/api/status`, { headers: { Cookie: makeCookie('sess_reg') } });
      expect(statusRegRes.status).toBe(200);
      const statusReg = await statusRegRes.json();
      expect(statusReg.isBotAdmin).toBe(false);
      expect(statusReg.botReady).toBe(true);
      expect(statusReg.bot).toEqual({ online: true, uptime: 500_000, ping: 24, guilds: 3 });
      expect(statusReg.upstash).toBeNull();
      expect(statusReg.uptimeRobot).toBeNull();
      expect(statusReg.dashboard).toBeNull();
      expect(statusReg.presence).toBeNull();
      expect(statusReg.stats.commandsToday).toBe(42);
      expect(mockRedis.info).not.toHaveBeenCalled();

      // /api/status full payload for bot admin
      const statusAdm = await (await fetch(`${baseUrl}/api/status`, { headers: { Cookie: makeCookie('sess_adm') } })).json();
      expect(statusAdm.isBotAdmin).toBe(true);
      expect(statusAdm.bot.cpu).toBe(12.5);
      expect(statusAdm.bot.commit).toBe('abc1234');
      expect(statusAdm.dashboard).not.toBeNull();
      expect(statusAdm.upstash).not.toBeNull();
      expect(statusAdm.presence).not.toBeNull();

      // /api/system/logs & /api/system/logs/stream & /api/system/presence RBAC
      const logsReg = await fetch(`${baseUrl}/api/system/logs`, { headers: { Cookie: makeCookie('sess_reg') } });
      expect(logsReg.status).toBe(403);

      const streamReg = await fetch(`${baseUrl}/api/system/logs/stream`, { headers: { Cookie: makeCookie('sess_reg') } });
      expect(streamReg.status).toBe(403);

      const csrfRes = await fetch(`${baseUrl}/api/csrf-token`, { headers: { Cookie: makeCookie('sess_reg') } });
      const { csrfToken: regCsrf } = await csrfRes.json();
      const presReg = await fetch(`${baseUrl}/api/system/presence`, {
        method: 'POST',
        headers: { Cookie: makeCookie('sess_reg'), 'Content-Type': 'application/json', 'X-CSRF-Token': regCsrf },
        body: JSON.stringify({ text: 'hacked', type: 'PLAYING' }),
      });
      expect(presReg.status).toBe(403);

      const logsAdm = await fetch(`${baseUrl}/api/system/logs`, { headers: { Cookie: makeCookie('sess_adm') } });
      expect(logsAdm.status).toBe(200);

      // Stale heartbeat (>= 420s) reports offline
      mockRedis.store.set(
        'heartbeat:bot',
        JSON.stringify({ ts: new Date(Date.now() - 450_000).toISOString(), ready: true, guilds: 3 })
      );
      const staleStatus = await (await fetch(`${baseUrl}/api/status`, { headers: { Cookie: makeCookie('sess_adm') } })).json();
      expect(staleStatus.botReady).toBe(false);
      expect(staleStatus.bot.online).toBe(false);
    });
  });

  describe('P0-5 & P0-6: writeGuildCache metaPayload fix & GuildCreate syncGuildCommands', () => {
    it('returns { ok, metaBytes } from writeGuildMetaCache and executes writeGuildCache without ReferenceError', async () => {
      const mockRedis = createMockRedis();
      const mockGuild = {
        id: 'guild_p05',
        name: 'P0-5 Guild',
        iconURL: () => null,
        memberCount: 1,
        ownerId: 'owner_1',
        channels: { fetch: vi.fn(async () => new Map([['c1', { id: 'c1', name: 'general', type: 0 }]])) },
        roles: { fetch: vi.fn(async () => [{ id: 'r1', name: 'Admin', rawPosition: 1, color: 0 }]) },
        members: {
          fetch: vi.fn(async () =>
            new Map([['u1', { user: { id: 'u1', username: 'alice', avatar: null }, displayName: 'Alice', joinedAt: new Date() }]])
          ),
        },
      };

      const metaRes = await writeGuildMetaCache(mockGuild, mockRedis, 0);
      expect(metaRes.ok).toBe(true);
      expect(metaRes.metaBytes).toBeGreaterThan(0);

      await expect(writeGuildCache(mockGuild, mockRedis)).resolves.toBeUndefined();
      expect(mockRedis.store.has('guild_cache:guild_p05')).toBe(true);
      expect(mockRedis.store.has('guild_cache:guild_p05:members:meta')).toBe(true);
      expect(mockRedis.store.has('guild_cache:guild_p05:members:p:0')).toBe(true);
      expect(mockRedis.incr).toHaveBeenCalledWith('stats:guild_cache_refresh');
    });

    it('syncs guild commands on Events.GuildCreate via client.syncGuildCommands', async () => {
      const mockRedis = createMockRedis();
      const guildConfig = { prefix: '!', commands: [] };
      const mockConfigStore = { getGuildConfig: vi.fn(async () => guildConfig), ready: Promise.resolve() };
      const mockStateStore = { ready: Promise.resolve() };
      const client = createBot(mockConfigStore, mockStateStore, mockRedis);
      client.syncGuildCommands = vi.fn(async () => ({ synced: true, count: 2 }));

      const mockGuild = {
        id: 'guild_join_1',
        name: 'Joined Guild',
        iconURL: () => null,
        memberCount: 5,
        ownerId: 'owner_1',
        channels: { fetch: vi.fn(async () => new Map()), cache: new Map() },
        roles: { fetch: vi.fn(async () => []), cache: new Map() },
        members: { fetch: vi.fn(async () => new Map()), cache: new Map() },
      };

      client.emit(Events.GuildCreate, mockGuild);
      await new Promise((r) => setTimeout(r, 30));

      expect(mockConfigStore.getGuildConfig).toHaveBeenCalledWith('guild_join_1');
      expect(client.syncGuildCommands).toHaveBeenCalledWith('guild_join_1', guildConfig);
    });
  });

  describe('P0-7: VoiceMaster modal routing & owner/admin authorization', () => {
    it('enforces owner/admin authorization across vm:settings, vm:modal, vm:refresh and updates owner on claim', async () => {
      const mockRedis = createMockRedis();
      await setTempChannelOwner('g_vm', 'vc_1', 'owner_1', mockRedis);

      const channel = {
        id: 'vc_1',
        name: '🔊 Room',
        members: new Map([['claimant_1', {}]]),
        setName: vi.fn(async () => {}),
        permissionOverwrites: { edit: vi.fn(async () => {}), cache: new Map() },
      };
      const guild = {
        id: 'g_vm',
        roles: { everyone: { id: 'everyone' } },
        channels: { cache: new Map([['vc_1', channel]]) },
      };

      // Non-owner non-admin rejected on vm:settings:lock
      const lockReply = vi.fn(async () => {});
      await handleComponentInteraction(
        {
          customId: 'vm:settings:vc_1:owner_1',
          values: ['lock'],
          user: { id: 'intruder_1', tag: 'Intruder#1' },
          guild,
          memberPermissions: { has: () => false },
          isModalSubmit: () => false,
          isStringSelectMenu: () => true,
          isButton: () => false,
          reply: lockReply,
        },
        { client: { redis: mockRedis }, config: {}, stateStore: {} }
      );
      expect(lockReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
      expect(channel.permissionOverwrites.edit).not.toHaveBeenCalled();

      // Non-owner non-admin rejected on vm:modal:rename
      const modalRejectReply = vi.fn(async () => {});
      await handleComponentInteraction(
        {
          customId: 'vm:modal:rename:vc_1:owner_1',
          user: { id: 'intruder_1', tag: 'Intruder#1' },
          guild,
          memberPermissions: { has: () => false },
          fields: { getTextInputValue: () => 'Hacked' },
          isModalSubmit: () => true,
          isStringSelectMenu: () => false,
          isButton: () => false,
          reply: modalRejectReply,
        },
        { client: { redis: mockRedis }, config: {}, stateStore: {} }
      );
      expect(modalRejectReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
      expect(channel.setName).not.toHaveBeenCalled();

      // Owner allowed on vm:modal:rename
      const modalOkReply = vi.fn(async () => {});
      await handleComponentInteraction(
        {
          customId: 'vm:modal:rename:vc_1:owner_1',
          user: { id: 'owner_1', tag: 'Owner#1' },
          guild,
          memberPermissions: { has: () => false },
          fields: { getTextInputValue: () => 'Chill Room' },
          isModalSubmit: () => true,
          isStringSelectMenu: () => false,
          isButton: () => false,
          reply: modalOkReply,
        },
        { client: { redis: mockRedis }, config: {}, stateStore: {} }
      );
      expect(channel.setName).toHaveBeenCalledWith('🔊 Chill Room');

      // Administrator allowed even if not owner
      const adminReply = vi.fn(async () => {});
      await handleComponentInteraction(
        {
          customId: 'vm:modal:rename:vc_1:owner_1',
          user: { id: 'admin_9', tag: 'Admin#9' },
          guild,
          memberPermissions: { has: (flag) => flag === PermissionFlagsBits.Administrator },
          fields: { getTextInputValue: () => 'Admin Room' },
          isModalSubmit: () => true,
          isStringSelectMenu: () => false,
          isButton: () => false,
          reply: adminReply,
        },
        { client: { redis: mockRedis }, config: {}, stateStore: {} }
      );
      expect(channel.setName).toHaveBeenCalledWith('🔊 Admin Room');

      // Claim when owner is absent updates _tempChannels & Redis
      const claimReply = vi.fn(async () => {});
      await handleComponentInteraction(
        {
          customId: 'vm:settings:vc_1:owner_1',
          values: ['claim'],
          user: { id: 'claimant_1', tag: 'Claimant#1' },
          guild,
          memberPermissions: { has: () => false },
          isModalSubmit: () => false,
          isStringSelectMenu: () => true,
          isButton: () => false,
          reply: claimReply,
        },
        { client: { redis: mockRedis }, config: {}, stateStore: {} }
      );
      expect(await getTempChannelOwner('g_vm', 'vc_1', mockRedis)).toBe('claimant_1');
      expect(mockRedis.hset).toHaveBeenCalledWith('guild:g_vm:temp_vcs', 'vc_1', 'claimant_1');

      // Non-owner rejected on vm:perms:hide and vm:refresh
      const permsRejectReply = vi.fn(async () => {});
      await handleComponentInteraction(
        {
          customId: 'vm:perms:vc_1:owner_1',
          values: ['hide'],
          user: { id: 'owner_1', tag: 'OldOwner#1' },
          guild,
          memberPermissions: { has: () => false },
          isModalSubmit: () => false,
          isStringSelectMenu: () => true,
          isButton: () => false,
          reply: permsRejectReply,
        },
        { client: { redis: mockRedis }, config: {}, stateStore: {} }
      );
      expect(permsRejectReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));

      const refreshRejectReply = vi.fn(async () => {});
      await handleComponentInteraction(
        {
          customId: 'vm:refresh:vc_1:owner_1',
          user: { id: 'intruder_1', tag: 'Intruder#1' },
          guild,
          memberPermissions: { has: () => false },
          isModalSubmit: () => false,
          isStringSelectMenu: () => false,
          isButton: () => true,
          reply: refreshRejectReply,
        },
        { client: { redis: mockRedis }, config: {}, stateStore: {} }
      );
      expect(refreshRejectReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));

      const refreshOkUpdate = vi.fn(async () => {});
      await handleComponentInteraction(
        {
          customId: 'vm:refresh:vc_1:owner_1',
          user: { id: 'claimant_1', tag: 'Claimant#1' },
          guild,
          memberPermissions: { has: () => false },
          isModalSubmit: () => false,
          isStringSelectMenu: () => false,
          isButton: () => true,
          update: refreshOkUpdate,
        },
        { client: { redis: mockRedis }, config: {}, stateStore: {} }
      );
      expect(refreshOkUpdate).toHaveBeenCalledTimes(1);
    });

    it('routes vm:modal:* submit in bot.js InteractionCreate', async () => {
      const mockRedis = createMockRedis();
      await setTempChannelOwner('g_vm2', 'vc_2', 'owner_2', mockRedis);
      const mockConfigStore = { getGuildConfig: vi.fn(async () => ({ enabled: true, commands: [] })), ready: Promise.resolve() };
      const client = createBot(mockConfigStore, { ready: Promise.resolve() }, mockRedis);

      const channel = {
        id: 'vc_2',
        name: '🔊 Old',
        setName: vi.fn(async () => {}),
        permissionOverwrites: { cache: new Map() },
      };
      const modalReply = vi.fn(async () => {});
      client.emit(Events.InteractionCreate, {
        customId: 'vm:modal:rename:vc_2:owner_2',
        user: { id: 'owner_2', tag: 'Owner#2' },
        guild: { id: 'g_vm2', channels: { cache: new Map([['vc_2', channel]]) } },
        memberPermissions: { has: () => false },
        fields: { getTextInputValue: () => 'Renamed via Bot' },
        isAutocomplete: () => false,
        isModalSubmit: () => true,
        isStringSelectMenu: () => false,
        isButton: () => false,
        isChatInputCommand: () => false,
        isRepliable: () => true,
        reply: modalReply,
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(channel.setName).toHaveBeenCalledWith('🔊 Renamed via Bot');
    });
  });

  describe('P0-8 & P0-11: ConfigStore persistence/validation & disabledCommands enforcement', () => {
    it('persists disabledCommands, avoids NaN corruption, preserves blockedMessage, and sanitizes selfRolePanels URLs', async () => {
      const mockRedis = createMockRedis();
      const store = new ConfigStore(null, mockRedis);
      await store.ready;

      await store.updateGuildConfig('g_cfg', {
        blockedMessage: 'Custom blocked msg',
        quizScoring: { guess1: 'invalid' },
        music: { defaultVolume: '' },
        moderation: { warnThreshold: 'abc' },
        xpPerMessage: 'not-a-number',
        xpExponent: 2.5,
        dailyResetUtcOffset: 420,
        disabledCommands: ['ping', '!Play', 'setup'],
        selfRolePanels: [
          {
            id: 'p1',
            title: 'Roles',
            thumbnailUrl: 'https://cdn.example.com/thumb.png',
            imageUrl: 'javascript:alert(1)',
            roles: [],
          },
        ],
      });

      // Subsequent partial update with empty/null float/offset must NOT overwrite valid values or blockedMessage
      const updated = await store.updateGuildConfig('g_cfg', {
        prefix: '?',
        xpExponent: '',
        dailyResetUtcOffset: null,
      });
      expect(updated.blockedMessage).toBe('Custom blocked msg');
      expect(updated.xpExponent).toBe(2.5);
      expect(updated.dailyResetUtcOffset).toBe(420);
      expect(updated.disabledCommands).toEqual(['ping', 'play', 'setup']);
      expect(updated.core.commands.find((c) => c.name === 'ping')?.enabled).toBe(false);
      expect(updated.music.commands.find((c) => c.name === 'play')?.enabled).toBe(false);
      expect(Number.isNaN(updated.quizScoring.guess1)).toBe(false);
      expect(updated.quizScoring.guess1).toBe(100);
      expect(Number.isNaN(updated.music.defaultVolume)).toBe(false);
      expect(updated.music.defaultVolume).toBe(70);
      expect(Number.isNaN(updated.moderation.warnThreshold)).toBe(false);
      expect(updated.moderation.warnThreshold).toBe(3);
      expect(Number.isNaN(updated.xpPerMessage)).toBe(false);
      expect(updated.selfRolePanels[0].thumbnailUrl).toBe('https://cdn.example.com/thumb.png');
      expect(updated.selfRolePanels[0].imageUrl).toBe('');

      // Reconciles stored disabledCommands with module command enabled flags on read
      mockRedis.store.set('config:_index', JSON.stringify(['g_legacy_dis']));
      mockRedis.store.set('config:guild:g_legacy_dis', JSON.stringify({ disabledCommands: ['ping'] }));
      const legacyStore = new ConfigStore(null, mockRedis);
      await legacyStore.ready;
      const legacyCfg = await legacyStore.getGuildConfig('g_legacy_dis', { fresh: true });
      expect(legacyCfg.disabledCommands).toEqual(['ping']);
      expect(legacyCfg.core.commands.find((c) => c.name === 'ping')?.enabled).toBe(false);
    });

    it('blocks disabledCommands in music handler and bot.js prefix/slash handlers', async () => {
      const msgReply = vi.fn(async () => {});
      await handleMusicCommand({
        message: { guild: { id: 'g_dis' }, member: { permissions: { has: () => true } }, reply: msgReply },
        subcommand: 'p',
        args: 'song',
        config: {
          musicPrefix: 'hb',
          disabledCommands: ['play'],
          music: { commands: [{ name: 'play', type: 'musicplay', enabled: true, allowedRoles: [] }] },
        },
      });
      expect(msgReply).toHaveBeenCalledWith('❌ Lệnh này đã bị vô hiệu hóa.');

      const mockRedis = createMockRedis();
      const mockConfigStore = {
        getGuildConfig: vi.fn(async () => ({
          enabled: true,
          prefix: '!',
          musicPrefix: 'hb',
          musicEnabled: true,
          tempVcEnabled: true,
          disabledCommands: ['ping', 'setup'],
          commands: [{ name: 'ping', type: 'ping', enabled: true, allowedRoles: [] }],
        })),
        ready: Promise.resolve(),
      };
      const client = createBot(mockConfigStore, { ready: Promise.resolve() }, mockRedis);

      const slashReply = vi.fn(async () => {});
      client.emit(Events.InteractionCreate, {
        commandName: 'ping',
        guild: { id: 'g_dis' },
        user: { id: 'u1' },
        memberPermissions: { has: () => true },
        isAutocomplete: () => false,
        isModalSubmit: () => false,
        isStringSelectMenu: () => false,
        isButton: () => false,
        isChatInputCommand: () => true,
        isRepliable: () => true,
        reply: slashReply,
      });

      const hbReply = vi.fn(async () => {});
      client.emit(Events.MessageCreate, {
        content: 'hb setup',
        guild: { id: 'g_dis' },
        author: { id: 'u1', bot: false },
        member: { permissions: { has: () => true } },
        reply: hbReply,
      });

      await new Promise((r) => setTimeout(r, 30));
      expect(slashReply).toHaveBeenCalledWith({ content: 'Command is not enabled.', ephemeral: true });
      expect(hbReply).toHaveBeenCalledWith('❌ Lệnh này đã bị vô hiệu hóa.');
    });
  });

  describe('P0-9: /api/analytics Upstash pipeline parsing & removal of mock fallbacks', () => {
    let serverInstance = null;
    let baseUrl = '';

    afterEach(async () => {
      if (serverInstance) {
        await new Promise((resolve) => serverInstance.close(resolve));
        serverInstance = null;
      }
    });

    it('parses Upstash { result } + flat HGETALL arrays, returns empty topCommands when empty, and returns 500 on Redis failure', async () => {
      const mockRedis = createMockRedis();
      const sessionId = 'sess_analytics';
      const hash = crypto
        .createHmac('sha256', process.env.SESSION_SECRET)
        .update(sessionId)
        .digest('base64')
        .replace(/=+$/, '');
      const cookie = `dsession=s%3A${sessionId}.${hash}`;

      mockRedis.store.set(
        `sess:${sessionId}`,
        JSON.stringify({
          cookie: { originalMaxAge: 3600000, expires: new Date(Date.now() + 3600000).toISOString(), httpOnly: true },
          user: { id: 'user_regular', username: 'Reg', accessToken: 'tok', expiresAt: Date.now() + 3600000 },
        })
      );

      // 7 days -> 14 entries + 1 active_hours = 15 results
      mockRedis.pipeline.mockImplementationOnce(async (cmds) => {
        const res = cmds.map(() => ({ result: [] }));
        res[0] = { result: ['commands', '7', 'economy', '2', 'cmd:ping', '5', 'cmd:rank', '2'] };
        res[1] = { result: 3 };
        res[res.length - 1] = { result: ['14:00', '4'] };
        return res;
      });

      const app = createServer({
        configStore: { _redis: mockRedis, listGuildIds: vi.fn(async () => []), getGuildConfig: vi.fn(async () => ({})) },
        stateStore: {},
        redis: mockRedis,
      });
      await new Promise((resolve) => {
        serverInstance = app.listen(0, '127.0.0.1', () => {
          baseUrl = `http://127.0.0.1:${serverInstance.address().port}`;
          resolve();
        });
      });

      const r1 = await fetch(`${baseUrl}/api/analytics?guildId=987654321098765432&range=7d`, { headers: { Cookie: cookie } });
      expect(r1.status).toBe(200);
      const d1 = await r1.json();
      expect(d1.summary.commandsExecuted.value).toBe(7);
      expect(d1.summary.activeUsers.value).toBe(3);
      expect(d1.summary.economyTransactions.value).toBe(2);
      expect(d1.topCommands).toEqual([
        { name: '/ping', count: 5 },
        { name: '/rank', count: 2 },
      ]);
      expect(d1.activeHours.find((h) => h.hour === '14:00')?.users).toBe(4);

      // Empty telemetry returns honest zero/empty (no fabricated /play or 0.3*members)
      mockRedis.pipeline.mockImplementationOnce(async (cmds) => cmds.map(() => ({ result: [] })));
      const r2 = await fetch(`${baseUrl}/api/analytics?guildId=987654321098765432&range=7d`, { headers: { Cookie: cookie } });
      expect(r2.status).toBe(200);
      const d2 = await r2.json();
      expect(d2.summary.activeUsers.value).toBe(0);
      expect(d2.topCommands).toEqual([]);

      // Redis pipeline failure surfaces HTTP 500
      mockRedis.pipeline.mockRejectedValueOnce(new Error('Upstash down'));
      const r3 = await fetch(`${baseUrl}/api/analytics?guildId=987654321098765432&range=7d`, { headers: { Cookie: cookie } });
      expect(r3.status).toBe(500);

      // P0-8: POST /api/guilds/:guildId/command-toggle validates snowflake & normalizes commandName
      const csrfRes = await fetch(`${baseUrl}/api/csrf-token`, { headers: { Cookie: cookie } });
      const { csrfToken } = await csrfRes.json();

      const badToggle = await fetch(`${baseUrl}/api/guilds/bad-id/command-toggle`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ commandName: '!Ping', enabled: false }),
      });
      expect(badToggle.status).toBe(400);
    });
  });

  describe('P0-10: StateStore file-fallback & setBalance/claimDaily Redis fallbacks', () => {
    it('runs quiz, duolingo, and telemetry methods in file mode without crashing and persists to disk', async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'statestore-p010-'));
      try {
        const filePath = path.join(tmpDir, 'state.json');
        const store = new StateStore(filePath, {});
        await store.ready;

        expect(await store.hasPlayedDailyQuiz('u1', 'classic', '2026-11-29')).toBe(false);
        await store.setPlayedDailyQuiz('u1', 'classic', '2026-11-29');
        expect(await store.hasPlayedDailyQuiz('u1', 'classic', '2026-11-29')).toBe(true);

        expect(await store.adjustQuizPoints('g1', 'u1', 50)).toBe(50);
        expect(await store.getQuizPoints('g1', 'u1')).toBe(50);
        expect(await store.getQuizLeaderboard('g1')).toEqual([{ userId: 'u1', points: 50 }]);

        await store.saveDuolingoStats('g1', 'u1', { xp: 120, streak: 3, lastActiveDate: new Date().toISOString().slice(0, 10) });
        const duoStats = await store.getDuolingoStats('g1', 'u1');
        expect(duoStats.xp).toBe(120);
        expect((await store.getDuolingoLeaderboard('g1')).length).toBe(1);

        await store.pushDuolingoHistory('g1', 'u1', { score: 5, total: 5 });
        expect((await store.getDuolingoHistory('g1', 'u1')).length).toBe(1);

        await store.recordTelemetryEvent('g1', 'u1', 'ping', 'core');

        // Reload from disk to verify real persistence
        const reloaded = new StateStore(filePath, {});
        await reloaded.ready;
        expect(await reloaded.hasPlayedDailyQuiz('u1', 'classic', '2026-11-29')).toBe(true);
        expect(await reloaded.getQuizPoints('g1', 'u1')).toBe(50);
        expect((await reloaded.getDuolingoHistory('g1', 'u1')).length).toBe(1);
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });

    it('falls back to Redis pipeline in setBalance and claimDaily when Lua eval throws', async () => {
      const mockRedis = createMockRedis();
      mockRedis.eval = vi.fn(async (script, _n, ...args) => {
        // SET_LUA / CLAIM_DAILY_LUA fail; lock release eval deletes lock key
        if (String(script).includes('cjson.decode')) {
          throw new Error('NOSCRIPT');
        }
        if (String(script).includes('del') && args.length >= 2) {
          if (mockRedis.store.get(args[0]) === args[1]) {
            mockRedis.store.delete(args[0]);
            return 1;
          }
          return 0;
        }
        return 1;
      });
      mockRedis.pipeline = vi.fn(async (cmds) => {
        for (const [op, key, val] of cmds) {
          if (op === 'SET') mockRedis.store.set(key, val);
        }
        return cmds.map(() => ({ result: 'OK' }));
      });

      const store = new StateStore(null, { redis: mockRedis });
      await store.ready;

      const setRes = await store.setBalance('g1', 'u1', 'silver', 250);
      expect(setRes.silver).toBe(250);
      expect(mockRedis.pipeline).toHaveBeenCalled();

      const claimRes = await store.claimDaily('g1', 'u1', { silver: 100, gold: 5, diamond: 1 });
      expect(claimRes.claimed).toBe(true);
      expect(claimRes.balance.silver).toBe(350);
      expect(claimRes.balance.gold).toBe(5);
    });
  });
});
