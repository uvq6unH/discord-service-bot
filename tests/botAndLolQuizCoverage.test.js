import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Events, PermissionFlagsBits, ChannelType, ActivityType } from 'discord.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Keep all tests 100% offline with zero background timers/network requests
vi.mock('../src/lolApi.js', async (importOriginal) => {
  const actual = await importOriginal();
  const champions = {
    Ahri: { key: '103', alias: 'Ahri', name: 'Ahri', iconUrl: 'https://cdn.example/ahri.png' },
    Yasuo: { key: '157', alias: 'Yasuo', name: 'Yasuo', iconUrl: 'https://cdn.example/yasuo.png' },
    Aatrox: { key: '266', alias: 'Aatrox', name: 'Aatrox', iconUrl: 'https://cdn.example/aatrox.png' },
    Lux: { key: '99', alias: 'Lux', name: 'Lux', iconUrl: 'https://cdn.example/lux.png' },
    LeeSin: { key: '64', alias: 'LeeSin', name: 'Lee Sin', iconUrl: 'https://cdn.example/leesin.png' },
  };
  const details = {
    Ahri: {
      title: 'Hồ Ly Chín Đuôi',
      tags: ['Mage', 'Assassin'],
      blurb: '<p>Ahri là hồ ly tinh thông ma thuật Ahri.</p>',
      passive: { name: 'Hút Hồn', description: '<b>Ahri</b> hồi máu khi đánh trúng.' },
      spells: [
        { name: 'Quả Cầu Ma Thuật', description: 'Ném quả cầu gây sát thương.', image: 'AhriQ.png' },
        { name: 'Lửa Hồ Ly', description: 'Triệu hồi ba ngọn lửa.', image: 'AhriW.png' },
        { name: 'Hôn Gió', description: 'Hôn gió làm mê hoặc mục tiêu.', image: 'AhriE.png' },
        { name: 'Phi Hồ', description: 'Lướt 3 lần.', image: 'AhriR.png' },
      ],
    },
  };
  return {
    ...actual,
    cache: new Map(),
    getLatestPatch: vi.fn(async () => '16.24.1'),
    getChampionData: vi.fn(async () => ({ data: champions })),
    findChampion: vi.fn(async (query) => {
      const q = String(query || '').trim().toLowerCase();
      return Object.values(champions).find(
        (c) => c.name.toLowerCase() === q || c.alias.toLowerCase() === q
      ) || null;
    }),
    getChampionDetail: vi.fn(async (alias) => details[alias] || {
      title: `${alias} Title`,
      tags: ['Fighter'],
      blurb: `${alias} blurb`,
      passive: { name: 'Passive', description: 'Passive desc' },
      spells: [{ name: 'Skill Q', description: 'Skill desc', image: `${alias}Q.png` }],
    }),
    getItemData: vi.fn(async () => ({
      data: {
        '3157': { name: "Zhonya's Hourglass" },
        '3089': { name: "Rabadon's Deathcap" },
      },
    })),
    getRuneData: vi.fn(async () => ([
      {
        slots: [{
          runes: [{ name: 'Sốc Điện', icon: 'perk-images/Styles/Domination/Electrocute/Electrocute.png' }],
        }],
      },
    ])),
  };
});

vi.mock('jimp', () => {
  class MockJimp {
    constructor({ width = 100, height = 100 } = {}) {
      this.width = width;
      this.height = height;
    }
    resize() { return this; }
    composite() { return this; }
    async write(outPath) {
      await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
      await fs.promises.writeFile(outPath, Buffer.from('PNG_STUB'));
    }
    static async read() {
      return new MockJimp({ width: 80, height: 80 });
    }
  }
  return { Jimp: MockJimp };
});

vi.mock('../src/bot/music/lavalink.js', () => ({
  initLavalink: vi.fn(async () => null),
  forwardVoiceEvent: vi.fn(),
  getLavalinkHealthStatus: vi.fn(() => ({ initialized: false, totalNodes: 0, connectedNodes: 0, nodes: [] })),
  stopLavalinkAutoDiscovery: vi.fn(),
}));

vi.mock('../src/bot/reminderWorker.js', () => ({
  startReminderWorker: vi.fn(),
  stopReminderWorker: vi.fn(async () => {}),
}));

vi.mock('../src/bot/esportsWorker.js', () => ({
  startEsportsWorker: vi.fn(() => setInterval(() => {}, 60_000)),
}));

vi.mock('../src/bot/services/countersEngine.js', () => ({
  startCounterRefreshLoop: vi.fn(() => setInterval(() => {}, 60_000)),
  syncGuildCounters: vi.fn(async () => ({ created: 1, updated: 0, failed: 0 })),
  deleteCounterChannel: vi.fn(async () => {}),
  cleanupEmptyCounterCategory: vi.fn(async () => {}),
}));

import {
  extractApplicationOwnerIds,
  getBotRestOptions,
  startEconomyGcScheduler,
  writeMemberChunksToRedis,
  writeGuildMetaCache,
  pendingReconcileGuilds,
  reconcilePendingGuilds,
  metaDebounceTimers,
  scheduleGuildMetaRefresh,
  writeGuildCache,
  createBot,
} from '../src/bot.js';
import {
  activeQuizSessions,
  escapeRegex,
  startQuiz,
  handleQuizButton,
  handleQuizModalSubmit,
  getQuizHint,
  showLeaderboard,
  buildQuizEmbed,
  _resetQuizSessionsForTest,
} from '../src/bot/lolQuiz.js';
import { defaultConfig } from '../src/configDefaults.js';

function makeMockRedis() {
  const store = new Map();
  const sets = new Map();
  const lists = new Map();
  return {
    store,
    sets,
    lists,
    get: vi.fn(async (k) => store.get(k) ?? null),
    set: vi.fn(async (k, v) => {
      store.set(k, typeof v === 'string' ? v : JSON.stringify(v));
      return 'OK';
    }),
    mget: vi.fn(async (...keys) => keys.map((k) => store.get(k) ?? null)),
    del: vi.fn(async (...keys) => {
      let c = 0;
      for (const k of keys) if (store.delete(k)) c++;
      return c;
    }),
    incr: vi.fn(async () => 1),
    sadd: vi.fn(async (k, m) => {
      if (!sets.has(k)) sets.set(k, new Set());
      sets.get(k).add(m);
      return 1;
    }),
    srem: vi.fn(async (k, m) => {
      sets.get(k)?.delete(m);
      return 1;
    }),
    smembers: vi.fn(async (k) => [...(sets.get(k) || [])]),
    rpush: vi.fn(async (k, v) => {
      if (!lists.has(k)) lists.set(k, []);
      lists.get(k).push(v);
      return lists.get(k).length;
    }),
    lpop: vi.fn(async (k) => {
      const l = lists.get(k);
      return l && l.length ? l.shift() : null;
    }),
  };
}

function makeMockGuild(id = 'g_test', name = 'Test Guild') {
  const sentMessages = [];
  const rolesAdded = [];
  const rolesRemoved = [];
  const channelMock = {
    id: 'ch_1',
    name: 'general',
    type: ChannelType.GuildText,
    isTextBased: () => true,
    send: vi.fn(async (payload) => {
      sentMessages.push(payload);
      return { id: `msg_${sentMessages.length}`, react: vi.fn(async () => {}) };
    }),
    messages: { fetch: vi.fn(async () => ({ delete: vi.fn(async () => {}) })) },
  };
  const roleMock = { id: 'role_1', name: 'Member', rawPosition: 1, position: 1, managed: false, permissions: 0n, color: 0x5865f2 };
  const roleAutoMock = { id: 'role_auto', name: 'Auto', rawPosition: 1, position: 1, managed: false, permissions: 0n, color: 0x5865f2 };
  const roleFireMock = { id: 'role_fire', name: 'Fire', rawPosition: 1, position: 1, managed: false, permissions: 0n, color: 0xff5500 };
  const mePerms = new Set([PermissionFlagsBits.ManageRoles, PermissionFlagsBits.Administrator]);

  const membersCache = new Map([
    ['u_1', {
      user: { id: 'u_1', username: 'alice', bot: false, avatar: null, tag: 'alice#0001' },
      displayName: 'Alice',
      joinedAt: new Date('2026-01-01T00:00:00.000Z'),
      roles: {
        cache: new Map(),
        add: vi.fn(async (rid) => rolesAdded.push(rid)),
        remove: vi.fn(async (rid) => rolesRemoved.push(rid)),
      },
    }],
  ]);

  const guild = {
    id,
    name,
    memberCount: 1,
    ownerId: 'u_1',
    available: true,
    iconURL: () => 'https://cdn.example/icon.png',
    channels: {
      cache: new Map([['ch_1', channelMock]]),
      fetch: vi.fn(async (cid) => (cid ? channelMock : new Map([['ch_1', channelMock]]))),
    },
    roles: {
      cache: new Map([['role_1', roleMock], ['role_auto', roleAutoMock], ['role_fire', roleFireMock]]),
      fetch: vi.fn(async () => new Map([['role_1', roleMock], ['role_auto', roleAutoMock], ['role_fire', roleFireMock]])),
    },
    members: {
      cache: membersCache,
      me: { permissions: { has: (p) => mePerms.has(p) }, roles: { highest: { position: 100 } } },
      fetch: vi.fn(async (uid) => (uid ? membersCache.get(uid) : membersCache)),
    },
    emojis: { cache: new Map() },
    commands: { set: vi.fn(async () => {}) },
    _sentMessages: sentMessages,
    _rolesAdded: rolesAdded,
    _rolesRemoved: rolesRemoved,
  };
  return guild;
}

describe('Coverage Safety Net — src/bot.js & src/bot/lolQuiz.js', () => {
  const botsToStop = [];
  const timersToClear = [];

  beforeEach(() => {
    _resetQuizSessionsForTest();
    pendingReconcileGuilds.clear();
    for (const t of metaDebounceTimers.values()) clearTimeout(t);
    metaDebounceTimers.clear();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    _resetQuizSessionsForTest();
    while (botsToStop.length) {
      const b = botsToStop.pop();
      await b.stopBackgroundWorkers?.().catch(() => null);
    }
    while (timersToClear.length) {
      clearInterval(timersToClear.pop());
    }
    for (const t of metaDebounceTimers.values()) clearTimeout(t);
    metaDebounceTimers.clear();
    // Clean any generated quiz stub pngs in ./data/temp
    await fs.promises.rm(path.join(process.cwd(), 'data', 'temp'), { recursive: true, force: true }).catch(() => null);
  });

  describe('src/bot.js helpers & guild cache', () => {
    it('extractApplicationOwnerIds resolves User, Team Map/Array/Object, and empty states', () => {
      expect(extractApplicationOwnerIds(null)).toEqual([]);
      expect(extractApplicationOwnerIds({ application: { owner: { id: 'owner_1' } } })).toEqual(['owner_1']);
      expect(extractApplicationOwnerIds({
        application: {
          owner: {
            ownerId: 'lead_1',
            members: new Map([['m_1', {}], ['m_2', {}]]),
          },
        },
      })).toEqual(['lead_1', 'm_1', 'm_2']);
      expect(extractApplicationOwnerIds({
        application: {
          owner: {
            members: { obj_1: {}, obj_2: {} },
          },
        },
      })).toEqual(['obj_1', 'obj_2']);
    });

    it('getBotRestOptions normalizes DISCORD_API_BASE_URL and proxy secret header', () => {
      expect(getBotRestOptions({})).toBeUndefined();
      expect(getBotRestOptions({ DISCORD_API_BASE_URL: 'https://proxy.example.workers.dev/' })).toEqual({
        api: 'https://proxy.example.workers.dev/api',
      });
      expect(getBotRestOptions({
        DISCORD_API_BASE_URL: 'https://proxy.example.workers.dev/api/v10/',
        DISCORD_PROXY_SECRET: 'sec_123',
      })).toEqual({
        api: 'https://proxy.example.workers.dev/api',
        headers: { 'x-proxy-secret': 'sec_123' },
      });
    });

    it('startEconomyGcScheduler triggers GC passes and recovers cleanly from GC errors', async () => {
      vi.useFakeTimers();
      expect(startEconomyGcScheduler(null)).toBeNull();

      const stateStore = {
        runEconomyOpsGarbageCollection: vi.fn()
          .mockResolvedValueOnce({ pruned: 2 })
          .mockRejectedValueOnce(new Error('Transient Redis glitch')),
      };
      const timer = startEconomyGcScheduler(stateStore, 50);
      expect(timer).toBeTruthy();
      timersToClear.push(timer);

      await vi.advanceTimersByTimeAsync(110);
      expect(stateStore.runEconomyOpsGarbageCollection).toHaveBeenCalledTimes(2);
      expect(stateStore.runEconomyOpsGarbageCollection).toHaveBeenCalledWith({ maxUsersPerPass: 100 });
    });

    it('writes guild meta/chunks and reconciles pending failed guilds cleanly', async () => {
      const redis = makeMockRedis();
      const guild = makeMockGuild('g_cache', 'Cache Guild');

      const res = await writeGuildMetaCache(guild, redis, 0);
      expect(res.ok).toBe(true);
      expect(JSON.parse(redis.store.get('guild_cache:g_cache')).name).toBe('Cache Guild');

      // Failure adds to pendingReconcileGuilds + Redis set
      const failingRedis = {
        ...redis,
        set: vi.fn(async () => { throw new Error('Redis down'); }),
      };
      const failRes = await writeGuildMetaCache(guild, failingRedis, 0);
      expect(failRes.ok).toBe(false);
      expect(pendingReconcileGuilds.has('g_cache')).toBe(true);

      // Reconcile recovers g_cache and prunes vanished guild g_gone
      await redis.sadd('cache:pending_reconcile_guilds', 'g_gone');
      const clientMock = { guilds: { cache: new Map([['g_cache', guild]]) } };
      const recovered = await reconcilePendingGuilds(clientMock, redis);
      expect(recovered).toBe(1);
      expect(pendingReconcileGuilds.has('g_cache')).toBe(false);
      expect(pendingReconcileGuilds.has('g_gone')).toBe(false);

      // Full writeGuildCache writes member chunks + stats
      await writeGuildCache(guild, redis);
      expect(redis.incr).toHaveBeenCalledWith('stats:guild_cache_refresh');
      expect(JSON.parse(redis.store.get('guild_cache:g_cache:members:meta')).total).toBe(1);

      // Debounced meta refresh timer schedules cleanly
      vi.useFakeTimers();
      scheduleGuildMetaRefresh(guild, redis, 25);
      await vi.advanceTimersByTimeAsync(30);
      expect(metaDebounceTimers.has('g_cache')).toBe(false);

      // Chunk shrink cleanup check
      await writeMemberChunksToRedis(redis, 'g_shrink', [{ id: '1' }, { id: '2' }], 60, 1);
      expect(redis.store.has('guild_cache:g_shrink:members:p:1')).toBe(true);
      await writeMemberChunksToRedis(redis, 'g_shrink', [{ id: '1' }], 60, 1);
      expect(redis.store.has('guild_cache:g_shrink:members:p:1')).toBe(false);
    });
  });

  describe('src/bot.js createBot runtime events & event_queue', () => {
    it('handles GuildMemberAdd, Reactions, Messages, Interactions, GuildCreate/Delete, and event_queue IPC', async () => {
      const redis = makeMockRedis();
      const guild = makeMockGuild('g_bot', 'Bot Guild');
      const cfg = {
        ...structuredClone(defaultConfig),
        enabled: true,
        prefix: '!',
        rolesEnabled: true,
        autoRoleId: 'role_auto',
        welcomeEnabled: true,
        welcomeChannelId: 'ch_1',
        welcomeMessage: 'Welcome {user} to {server}!',
        autoReplyEnabled: true,
        autoReplies: [{ keyword: 'pingbot', response: 'Bot is alive!' }],
        selfRolePanels: [{ id: 'p1', messageId: 'msg_panel', channelId: 'ch_1', roles: [{ emoji: '🔥', roleId: 'role_fire', label: 'Fire' }] }],
        commands: [
          { enabled: true, type: 'ping', name: 'ping', description: 'Check latency', response: 'Pong {ping}' },
        ],
      };

      const configStore = {
        ready: Promise.resolve(),
        getGuildConfig: vi.fn(async () => cfg),
        updateGuildConfig: vi.fn(async () => cfg),
        invalidate: vi.fn(),
      };
      const stateStore = {
        ready: Promise.resolve(),
        purgeStaleGameSessions: vi.fn(async () => ({ recovered: 0, failed: 0 })),
        runEconomyOpsGarbageCollection: vi.fn(async () => ({ pruned: 0 })),
        recordTelemetryEvent: vi.fn(async () => {}),
        addXp: vi.fn(async () => ({ leveledUp: false, level: 1 })),
      };

      const client = createBot(configStore, stateStore, redis);
      botsToStop.push(client);

      // Attach runtime user/guilds/application stubs
      Object.defineProperty(client, 'user', {
        value: { id: 'bot_1', tag: 'TestBot#0001', setPresence: vi.fn() },
        configurable: true,
      });
      Object.defineProperty(client, 'guilds', {
        value: {
          cache: new Map([[guild.id, guild]]),
          fetch: vi.fn(async (id) => (id === guild.id ? guild : null)),
        },
        configurable: true,
      });
      Object.defineProperty(client, 'application', {
        value: {
          owner: { id: 'owner_99' },
          fetch: vi.fn(async () => client.application),
          commands: { set: vi.fn(async () => {}) },
        },
        configurable: true,
      });
      Object.defineProperty(client, 'ws', {
        value: { ping: 25 },
        configurable: true,
      });

      // Pre-seed IPC jobs BEFORE ClientReady fires so eventQueueWorker processes them
      const prevStatusText = process.env.BOT_STATUS_TEXT;
      const prevStatusType = process.env.BOT_STATUS_TYPE;
      await redis.set('config:global:bot_status_text', '✨ Drowning in Her Eyes. ({guilds})');
      await redis.set('config:global:bot_status_type', 'CUSTOM');
      await redis.rpush('event_queue', JSON.stringify({ type: 'sync_commands', guildId: guild.id }));
      await redis.rpush('event_queue', JSON.stringify({ type: 'refresh_guild', guildId: guild.id }));
      await redis.rpush('event_queue', JSON.stringify({ type: 'purge_sessions' }));
      await redis.rpush('event_queue', JSON.stringify({ type: 'update_presence' }));
      await redis.rpush('event_queue', JSON.stringify({ type: 'sync_counters', guildId: guild.id }));
      await redis.rpush('event_queue', JSON.stringify({ type: 'delete_counter_channel', guildId: guild.id, channelId: 'ch_1' }));
      await redis.rpush('event_queue', JSON.stringify({ type: 'post_selfrole_panel', guildId: guild.id, panelId: 'p1' }));

      // Fire ClientReady and let async initialization + first batch of event_queue drain
      try {
        client.emit(Events.ClientReady, client);
        await new Promise((r) => setTimeout(r, 80));

        expect(client.user.setPresence).toHaveBeenCalledWith({
          activities: [{
            name: '✨ Drowning in Her Eyes. (1)',
            state: '✨ Drowning in Her Eyes. (1)',
            type: ActivityType.Custom,
          }],
          status: 'online',
        });
      } finally {
        if (prevStatusText === undefined) delete process.env.BOT_STATUS_TEXT;
        else process.env.BOT_STATUS_TEXT = prevStatusText;
        if (prevStatusType === undefined) delete process.env.BOT_STATUS_TYPE;
        else process.env.BOT_STATUS_TYPE = prevStatusType;
      }

      expect(client.application.commands.set).toHaveBeenCalled();
      expect(redis.store.has('heartbeat:bot')).toBe(true);
      expect(stateStore.purgeStaleGameSessions).toHaveBeenCalled();
      expect(configStore.updateGuildConfig).toHaveBeenCalled();

      // GuildMemberAdd: auto-role + welcome message
      const member = guild.members.cache.get('u_1');
      client.emit(Events.GuildMemberAdd, { ...member, guild });
      await new Promise((r) => setTimeout(r, 15));
      expect(guild._rolesAdded).toContain('role_auto');
      expect(guild._sentMessages.some((m) => String(m).includes('Welcome'))).toBe(true);

      // MessageReactionAdd -> adds role_fire
      const reaction = {
        partial: false,
        emoji: { name: '🔥', id: null },
        message: { partial: false, id: 'msg_panel', guildId: guild.id, guild },
      };
      client.emit(Events.MessageReactionAdd, reaction, { id: 'u_1', bot: false });
      await new Promise((r) => setTimeout(r, 15));
      expect(guild._rolesAdded).toContain('role_fire');

      // MessageCreate: unknown prefix falls through to autoReply + XP
      const messageReplies = [];
      client.emit(Events.MessageCreate, {
        guild,
        channel: guild.channels.cache.get('ch_1'),
        author: { id: 'u_1', bot: false, tag: 'alice#0001' },
        member,
        content: 'hey pingbot hello',
        mentions: { users: new Map() },
        reply: vi.fn(async (p) => messageReplies.push(p)),
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(messageReplies.some((r) => r?.content === 'Bot is alive!')).toBe(true);

      // InteractionCreate: autocomplete & disabled command
      const respondMock = vi.fn(async () => {});
      client.emit(Events.InteractionCreate, {
        isAutocomplete: () => true,
        isModalSubmit: () => false,
        isStringSelectMenu: () => false,
        isButton: () => false,
        isChatInputCommand: () => false,
        isRepliable: () => false,
        options: { getFocused: () => 'ahri' },
        respond: respondMock,
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(respondMock).toHaveBeenCalledWith([{ name: 'Ahri', value: 'Ahri' }]);

      const replyMock = vi.fn(async () => {});
      client.emit(Events.InteractionCreate, {
        guild,
        user: { id: 'u_1' },
        memberPermissions: { has: () => true },
        isAutocomplete: () => false,
        isModalSubmit: () => false,
        isStringSelectMenu: () => false,
        isButton: () => false,
        isChatInputCommand: () => true,
        isRepliable: () => true,
        commandName: 'nonexistent',
        reply: replyMock,
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(replyMock).toHaveBeenCalledWith({ content: 'Command is not enabled.', ephemeral: true });

      // GuildCreate, ChannelCreate, GuildDelete (outage vs kick), ShardError, Error
      client.emit(Events.GuildCreate, guild);
      await new Promise((r) => setTimeout(r, 20));
      expect(guild.commands.set).toHaveBeenCalled();

      client.emit(Events.ChannelCreate, { guild });
      client.emit(Events.ShardError, new Error('shard err'), 0);
      client.emit(Events.Error, new Error('client err'));
      expect(redis.incr).toHaveBeenCalledWith('stats:discord_errors');

      client.emit(Events.GuildDelete, { id: guild.id, name: guild.name, available: false });
      await new Promise((r) => setTimeout(r, 10));
      expect(redis.store.has(`guild_cache:${guild.id}`)).toBe(true);

      client.emit(Events.GuildDelete, { id: guild.id, name: guild.name, available: true });
      await new Promise((r) => setTimeout(r, 20));
      expect(redis.store.has(`guild_cache:${guild.id}`)).toBe(false);
    });
  });

  describe('src/bot/lolQuiz.js game modes & interactions', () => {
    function makeQuizCtx({ playedDaily = false, guildId = 'g_q', channelId = 'ch_q', userId = 'u_q' } = {}) {
      const replies = [];
      const stateStore = {
        hasPlayedDailyQuiz: vi.fn(async () => playedDaily),
        setPlayedDailyQuiz: vi.fn(async () => {}),
        adjustQuizPoints: vi.fn(async () => {}),
        getQuizLeaderboard: vi.fn(async () => [
          { userId: 'u_1', points: 250 },
          { userId: 'u_2', points: 180 },
          { userId: 'u_3', points: 120 },
          { userId: 'u_4', points: 50 },
        ]),
      };
      const configStore = {
        getGuildConfig: vi.fn(async () => ({
          quizScoring: { guess1: 100, guess2: 80, guess3: 60 },
        })),
      };
      const channel = {
        id: channelId,
        send: vi.fn(async (payload) => {
          replies.push(payload);
          return { id: `qmsg_${replies.length}`, delete: vi.fn(async () => {}) };
        }),
        messages: { fetch: vi.fn(async () => ({ delete: vi.fn(async () => {}) })) },
      };
      const ctx = {
        guild: { id: guildId },
        channel,
        user: { id: userId },
        client: { stateStore, configStore, channels: { fetch: vi.fn(async () => channel) } },
        reply: vi.fn(async (payload) => {
          replies.push(payload);
          return { id: `qmsg_${replies.length}` };
        }),
      };
      return { ctx, replies, stateStore, channel };
    }

    it('escapeRegex escapes metacharacters and showLeaderboard renders medals & empty states', async () => {
      expect(escapeRegex("Kha'Zix (Void)+?*")).toBe("Kha'Zix \\(Void\\)\\+\\?\\*");

      const { ctx, replies } = makeQuizCtx();
      await showLeaderboard(ctx);
      expect(replies[0].embeds[0].data.fields[0].value).toContain('🥇 <@u_1>: **250**');

      ctx.client.stateStore.getQuizLeaderboard.mockResolvedValueOnce([]);
      await showLeaderboard(ctx);
      expect(replies[1].embeds[0].data.fields[0].name).toBe('Trống');
    });

    it('runs Classic Daily quiz through hint, wrong guess, duplicate guard, win & leaderboard', async () => {
      const { ctx, replies, stateStore } = makeQuizCtx({ playedDaily: true });
      await startQuiz(ctx, 'classic', { isDaily: true });
      expect(replies[0].content).toContain('Daily Quiz');

      // Now allow daily play
      stateStore.hasPlayedDailyQuiz.mockResolvedValue(false);
      await startQuiz(ctx, 'classic', { isDaily: true });
      const session = activeQuizSessions.get('ch_q:u_q');
      expect(session).toBeTruthy();

      // Prevent second concurrent quiz in same channel
      await startQuiz(ctx, 'ability');
      expect(replies.at(-1).content).toContain('đang diễn ra');

      // Unauthorized user blocked on button
      const deniedReply = vi.fn(async () => {});
      await handleQuizButton({
        customId: 'quiz:hint:u_q',
        channelId: 'ch_q',
        user: { id: 'intruder' },
        reply: deniedReply,
      });
      expect(deniedReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));

      // Hint button in classic mode reveals attribute + progressive hint
      const hintFollowUp = vi.fn(async () => {});
      await handleQuizButton({
        customId: 'quiz:hint:u_q',
        channelId: 'ch_q',
        channel: ctx.channel,
        client: ctx.client,
        user: { id: 'u_q' },
        deferUpdate: vi.fn(async () => {}),
        message: { delete: vi.fn(async () => {}) },
        followUp: hintFollowUp,
        deferReply: vi.fn(async () => {}),
        editReply: vi.fn(async () => {}),
      });
      expect(session.revealedAttributes.size).toBe(4);
      expect(hintFollowUp).toHaveBeenCalled();

      // Modal submit: unknown champ
      const modalReply = vi.fn(async () => {});
      await handleQuizModalSubmit({
        customId: 'quiz:guess_modal:u_q',
        channelId: 'ch_q',
        channel: ctx.channel,
        client: ctx.client,
        user: { id: 'u_q' },
        fields: { getTextInputValue: () => 'NoSuchChampion' },
        reply: modalReply,
      });
      expect(modalReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));

      // Force deterministic target Ahri -> wrong guess Yasuo -> win Ahri
      session.target = {
        alias: 'Ahri',
        key: '103',
        name: 'Ahri',
        iconUrl: 'https://cdn.example/ahri.png',
        meta: { gender: 'Female', position: ['Mid'], species: ['Vastaya'], resource: 'Mana', range: 'Ranged', region: ['Ionia'], releaseYear: 2011 },
      };

      await handleQuizModalSubmit({
        customId: 'quiz:guess_modal:u_q',
        channelId: 'ch_q',
        channel: ctx.channel,
        client: ctx.client,
        user: { id: 'u_q' },
        fields: { getTextInputValue: () => 'Yasuo' },
        deferUpdate: vi.fn(async () => {}),
        message: { delete: vi.fn(async () => {}) },
      });
      expect(session.guesses).toHaveLength(1);

      // Duplicate guess Yasuo rejected
      const dupReply = vi.fn(async () => {});
      await handleQuizModalSubmit({
        customId: 'quiz:guess_modal:u_q',
        channelId: 'ch_q',
        channel: ctx.channel,
        client: ctx.client,
        user: { id: 'u_q' },
        fields: { getTextInputValue: () => 'Yasuo' },
        reply: dupReply,
      });
      expect(dupReply.mock.calls[0][0].content).toContain('đã đoán');

      // Winning guess Ahri awards daily points & marks daily played
      await handleQuizModalSubmit({
        customId: 'quiz:guess_modal:u_q',
        channelId: 'ch_q',
        channel: ctx.channel,
        client: ctx.client,
        user: { id: 'u_q' },
        fields: { getTextInputValue: () => 'Ahri' },
        deferUpdate: vi.fn(async () => {}),
        message: { delete: vi.fn(async () => {}) },
      });
      expect(session.status).toBe('won');
      expect(stateStore.adjustQuizPoints).toHaveBeenCalledWith('g_q', 'u_q', 80);
      expect(stateStore.setPlayedDailyQuiz).toHaveBeenCalledWith('u_q', 'classic', session.dayKey);
      expect(activeQuizSessions.has('ch_q:u_q')).toBe(false);
    });

    it('supports ability, emoji, daily_description, connections, build_guesser, getQuizHint & forfeit', async () => {
      const { getChampionDetail } = await import('../src/lolApi.js');
      // Progressive hints across steps 1..4 + fallback when detail unavailable
      const hintSession = {
        target: { alias: 'Ahri', name: 'Ahri', meta: { releaseYear: 2011, resource: 'Mana', region: 'Ionia' } },
        hintCount: 0,
      };
      expect(await getQuizHint(hintSession)).toContain('Hồ Ly Chín Đuôi');
      expect(await getQuizHint(hintSession)).toContain('Mage, Assassin');
      expect(await getQuizHint(hintSession)).toContain('`[TÊN TƯỚNG ĐÃ ẨN]`');
      expect(await getQuizHint(hintSession)).toContain('Tên kỹ năng');
      getChampionDetail.mockResolvedValueOnce(null);
      expect(await getQuizHint(hintSession)).toContain('2011');
      getChampionDetail.mockResolvedValueOnce({ title: 'T', tags: [], blurb: '', spells: [] });
      expect(await getQuizHint(hintSession)).toContain('Ionia');

      // Connections mode: toggle, submit wrong group (one away / wrong), win & forfeit
      const { ctx } = makeQuizCtx({ channelId: 'ch_conn', userId: 'u_conn' });
      await startQuiz(ctx, 'connections');
      const connSession = activeQuizSessions.get('ch_conn:u_conn');
      expect(connSession.mode).toBe('connections');

      const firstChampId = connSession.connectionsGame.champions[0].id;
      await handleQuizButton({
        customId: `quiz:connections_toggle:${firstChampId}:u_conn`,
        channelId: 'ch_conn',
        channel: ctx.channel,
        client: ctx.client,
        user: { id: 'u_conn' },
        deferUpdate: vi.fn(async () => {}),
        message: { delete: vi.fn(async () => {}) },
      });
      expect(connSession.connectionsGame.selectedIds).toEqual([firstChampId]);

      // Clear selection
      await handleQuizButton({
        customId: 'quiz:connections_clear:u_conn',
        channelId: 'ch_conn',
        channel: ctx.channel,
        client: ctx.client,
        user: { id: 'u_conn' },
        deferUpdate: vi.fn(async () => {}),
        message: { delete: vi.fn(async () => {}) },
      });
      expect(connSession.connectionsGame.selectedIds).toEqual([]);

      // Submit matching 4 champions of category 0
      const cat0Ids = connSession.connectionsGame.champions.filter((c) => c.categoryIdx === 0).map((c) => c.id);
      connSession.connectionsGame.selectedIds = [...cat0Ids];
      const connFollow = vi.fn(async () => {});
      await handleQuizButton({
        customId: 'quiz:connections_submit:u_conn',
        channelId: 'ch_conn',
        channel: ctx.channel,
        client: ctx.client,
        user: { id: 'u_conn' },
        deferUpdate: vi.fn(async () => {}),
        message: { delete: vi.fn(async () => {}) },
        followUp: connFollow,
      });
      expect(connSession.connectionsGame.completedGroups).toContain(0);
      expect(connFollow.mock.calls[0][0].content).toContain('Chính xác!');

      // Forfeit Connections
      await handleQuizButton({
        customId: 'quiz:forfeit:u_conn',
        channelId: 'ch_conn',
        channel: ctx.channel,
        client: ctx.client,
        user: { id: 'u_conn' },
        deferUpdate: vi.fn(async () => {}),
        message: { delete: vi.fn(async () => {}) },
        followUp: vi.fn(async () => {}),
      });
      expect(activeQuizSessions.has('ch_conn:u_conn')).toBe(false);

      // Build Guesser mode: wrong guess -> hint reveal -> win
      const bgCtx = makeQuizCtx({ channelId: 'ch_bg', userId: 'u_bg' });
      await startQuiz(bgCtx.ctx, 'build_guesser');
      const bgSession = activeQuizSessions.get('ch_bg:u_bg');
      expect(bgSession.mode).toBe('build_guesser');
      const targetChamp = bgSession.buildGame.preset.champion;

      const bgFollow = vi.fn(async () => {});
      await handleQuizButton({
        customId: 'quiz:build_guess:WrongChampName:u_bg',
        channelId: 'ch_bg',
        channel: bgCtx.ctx.channel,
        client: bgCtx.ctx.client,
        user: { id: 'u_bg' },
        deferUpdate: vi.fn(async () => {}),
        message: { delete: vi.fn(async () => {}) },
        followUp: bgFollow,
      });
      expect(bgSession.buildGame.lives).toBe(4);
      expect(bgSession.buildGame.hintLevel).toBe(1);

      await handleQuizButton({
        customId: `quiz:build_guess:${targetChamp}:u_bg`,
        channelId: 'ch_bg',
        channel: bgCtx.ctx.channel,
        client: bgCtx.ctx.client,
        user: { id: 'u_bg' },
        deferUpdate: vi.fn(async () => {}),
        message: { delete: vi.fn(async () => {}) },
        followUp: vi.fn(async () => {}),
      });
      expect(bgSession.status).toBe('won');
      expect(activeQuizSessions.has('ch_bg:u_bg')).toBe(false);

      // Ability, Emoji, Daily Description builds
      const abCtx = makeQuizCtx({ channelId: 'ch_ab', userId: 'u_ab' });
      await startQuiz(abCtx.ctx, 'ability');
      expect(activeQuizSessions.get('ch_ab:u_ab')?.abilities?.length).toBeGreaterThan(0);

      const emCtx = makeQuizCtx({ channelId: 'ch_em', userId: 'u_em' });
      await startQuiz(emCtx.ctx, 'emoji');
      expect(activeQuizSessions.get('ch_em:u_em')?.emojiClues?.length).toBeGreaterThan(0);

      const ddCtx = makeQuizCtx({ channelId: 'ch_dd', userId: 'u_dd' });
      await startQuiz(ddCtx.ctx, 'daily_description', { isDaily: true });
      const ddSession = activeQuizSessions.get('ch_dd:u_dd');
      expect(ddSession?.abilityDescription).toBeTruthy();
      ddSession.status = 'lost';
      const lostEmbed = buildQuizEmbed(ddSession);
      expect(lostEmbed.embeds[0].data.fields.some((f) => f.name.includes('THUA'))).toBe(true);
    });
  });
});
