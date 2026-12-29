import { describe, it, expect, vi, afterEach } from 'vitest';
import { PermissionFlagsBits, ChannelType, Collection } from 'discord.js';

import { defaultConfig } from '../src/configDefaults.js';
import { handleCountersCommand } from '../src/bot/commands/handlers/counters.js';
import { handleVoiceControl, executeSetupDefault, executeSetupReset } from '../src/bot/commands/handlers/tempVcSetup.js';
import {
  buildLavalinkQuery,
  sourceLabel,
  fmt,
  buildMusicControlRow
} from '../src/bot/music/lavalink.js';
import * as lavalinkMod from '../src/bot/music/lavalink.js';
import { handleMusicCommand, buildMusicStatusEmbed } from '../src/bot/commands/handlers/music.js';
import { handleEconomy } from '../src/bot/commands/handlers/economy.js';
import { handleDuolingo, handleDuolingoButton, buildProgressBar } from '../src/bot/commands/handlers/duolingo.js';
import { handleTranslate } from '../src/bot/commands/handlers/translate.js';
import { handlePanels } from '../src/bot/commands/handlers/panels.js';

describe('Phase 4 Low-Coverage Backend Handlers & Subsystems', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('counters.js & countersEngine integration', () => {
    it('enforces Administrator permission and handles setup, sync, and list subcommands', async () => {
      const deniedReplies = [];
      await handleCountersCommand({
        command: { name: 'counters', type: 'counters' },
        reply: (p) => deniedReplies.push(p),
        actorMember: { permissions: { has: () => false } }
      });
      expect(deniedReplies[0].content).toContain('Administrator');

      const channelsMap = new Collection();
      const membersMap = new Collection();
      membersMap.set('u1', { user: { bot: false } });
      const rolesMap = new Collection();
      rolesMap.set('r1', { id: 'r1', name: 'Member' });
      const createdChannel = { id: 'cnt-ch-1', name: '👥 Members: 42', type: ChannelType.GuildVoice, setName: vi.fn(async () => null) };
      const guild = {
        id: 'g1',
        memberCount: 1,
        roles: { everyone: { id: 'ev1' }, cache: rolesMap },
        channels: {
          cache: channelsMap,
          fetch: vi.fn(async () => channelsMap),
          create: vi.fn(async () => createdChannel)
        },
        members: { cache: membersMap, fetch: vi.fn(async () => null), me: { id: 'bot1' } }
      };
      const store = {
        cfg: { ...defaultConfig, counters: [] },
        getGuildConfig: vi.fn(async () => store.cfg),
        updateGuildConfig: vi.fn(async (_id, patch) => {
          store.cfg = { ...store.cfg, ...patch };
          return store.cfg;
        })
      };

      const replies = [];
      await handleCountersCommand({
        command: { name: 'counters', type: 'counters' },
        args: ['setup'],
        guild,
        actorMember: { permissions: { has: () => true } },
        configStore: store,
        reply: (p) => replies.push(p)
      });
      expect(replies[0].embeds[0].data.title).toContain('Default Counters Setup');

      await handleCountersCommand({
        command: { name: 'counters', type: 'counters' },
        args: ['sync'],
        guild,
        actorMember: { permissions: { has: () => true } },
        configStore: store,
        reply: (p) => replies.push(p)
      });
      expect(replies[1].embeds[0].data.title).toContain('Counters Sync');

      await handleCountersCommand({
        command: { name: 'counters', type: 'counters' },
        args: ['list'],
        guild,
        actorMember: { permissions: { has: () => true } },
        configStore: store,
        reply: (p) => replies.push(p)
      });
      expect(replies[2].embeds[0].data.title).toContain('Counters');
    });
  });

  describe('tempVcSetup.js (setup default/reset & voice controls)', () => {
    it('creates and resets VoiceMaster channels via executeSetupDefault and executeSetupReset', async () => {
      const cat = { id: 'cat-new', name: '🔊 Voice Channels', type: ChannelType.GuildCategory };
      const master = { id: 'master-new', name: '➕ Join to Create', type: ChannelType.GuildVoice, parentId: 'cat-new', delete: vi.fn(async () => null) };
      const cache = new Map([['master-new', master]]);
      const guild = {
        id: 'g1',
        roles: { everyone: { id: 'ev1' } },
        members: { me: { id: 'bot1' } },
        channels: {
          cache,
          create: vi.fn(async (opts) => (opts.type === ChannelType.GuildCategory ? cat : master)),
          fetch: vi.fn(async () => null)
        }
      };
      const store = {
        getGuildConfig: vi.fn(async () => ({ tempVcMasterChannelId: 'master-new', tempVcCategoryId: 'cat-new' })),
        updateGuildConfig: vi.fn(async () => ({}))
      };

      const res = await executeSetupDefault(guild, store);
      expect(res.masterChannel.id).toBe('master-new');
      expect(store.updateGuildConfig).toHaveBeenCalledWith('g1', expect.objectContaining({ tempVcEnabled: true }));

      const resetRes = await executeSetupReset(guild, store);
      expect(resetRes.reset).toBe(true);
      expect(master.delete).toHaveBeenCalled();
    });

    it('runs voice lock, unlock, name, permit, reject, invite, bitrate, and claim controls', async () => {
      const targetMember = { id: 'u2', voice: { channelId: 'vc1', disconnect: vi.fn(async () => null) }, send: vi.fn(async () => null) };
      const vc = {
        id: 'vc1',
        parentId: 'cat1',
        name: 'Room',
        permissionOverwrites: { edit: vi.fn(async () => null) },
        setName: vi.fn(async () => null),
        setUserLimit: vi.fn(async () => null),
        setBitrate: vi.fn(async () => null)
      };
      const guild = {
        id: 'g1',
        name: 'Guild',
        maximumBitrate: 96000,
        roles: { everyone: { id: 'ev1' } },
        members: { cache: new Map([['u2', targetMember]]) }
      };
      const replies = [];
      const base = {
        client: { configStore: { getGuildConfig: vi.fn(async () => ({ tempVcEnabled: true, tempVcCategoryId: 'cat1', tempVcMasterChannelId: 'master1' })) } },
        command: { name: 'voice', type: 'voice' },
        guild,
        actorMember: { id: 'u1', user: { tag: 'Owner#0001' }, voice: { channel: vc }, permissions: { has: () => true } },
        reply: (p) => replies.push(p)
      };

      for (const args of ['lock', 'unlock', 'name VIP Lounge', 'permit <@u2>', 'reject <@u2>', 'kick <@u2>', 'invite <@u2>', 'bitrate 64']) {
        await handleVoiceControl({ ...base, args });
      }
      expect(vc.permissionOverwrites.edit).toHaveBeenCalled();
      expect(vc.setName).toHaveBeenCalledWith('🔊 VIP Lounge');
      expect(vc.setBitrate).toHaveBeenCalledWith(64000);
      expect(replies.length).toBe(8);
    });
  });

  describe('lavalink.js & music.js', () => {
    it('formats queries, track labels, timestamps, and control rows accurately', () => {
      expect(buildLavalinkQuery('https://soundcloud.com/test/track')).toEqual({
        query: 'https://soundcloud.com/test/track',
        isUrl: true
      });
      expect(buildLavalinkQuery('faded alan walker')).toEqual({
        query: 'ytsearch:faded alan walker',
        isUrl: false,
        searchTerm: 'faded alan walker'
      });
      expect(sourceLabel({ info: { sourceName: 'soundcloud' } })).toContain('SoundCloud');
      expect(sourceLabel({ info: { sourceName: 'spotify' } })).toContain('Spotify');
      expect(fmt(3661000)).toBe('1:01:01');
      expect(fmt(125000)).toBe('2:05');
      expect(fmt(0)).toBe('?:??');

      const fakePlayer = { paused: false, get: vi.fn(() => true) };
      const row = buildMusicControlRow(fakePlayer);
      expect(row.components).toHaveLength(5);
      expect(typeof buildMusicStatusEmbed).toBe('function');
    });

    it('handles help, queue, np, pause, resume, loop, volume, skip, stop, and autoplay', async () => {
      const replies = [];
      const track = { info: { title: 'Song A', author: 'Artist A', duration: 180000, sourceName: 'youtube', uri: 'https://example.com' }, requester: { id: 'u1' } };
      const player = {
        paused: false,
        playing: true,
        volume: 70,
        repeatMode: 'off',
        position: 30000,
        queue: { current: track, tracks: [track, track] },
        get: vi.fn((k) => k === 'autoplay'),
        set: vi.fn(),
        pause: vi.fn(async () => { player.paused = true; }),
        resume: vi.fn(async () => { player.paused = false; }),
        setVolume: vi.fn(async (v) => { player.volume = v; }),
        setRepeatMode: vi.fn(async (m) => { player.repeatMode = m; }),
        skip: vi.fn(async () => null),
        destroy: vi.fn(async () => null),
        connect: vi.fn(async () => null),
        play: vi.fn(async () => null),
        search: vi.fn(async () => ({ loadType: 'search', tracks: [track] }))
      };
      vi.spyOn(lavalinkMod, 'getLavalinkManager').mockReturnValue({
        getPlayer: vi.fn(() => player),
        createPlayer: vi.fn(() => player)
      });

      const mkMessage = () => ({
        guild: { id: 'g1', members: { me: { voice: { channelId: 'vc1' } } } },
        channel: { id: 'txt1' },
        member: { id: 'u1', voice: { channel: { id: 'vc1', name: 'Music', joinable: true }, channelId: 'vc1' } },
        author: { id: 'u1', username: 'DJ' },
        client: { configStore: {}, stateStore: null },
        reply: (p) => { replies.push(p); return p; }
      });

      for (const [subcommand, args] of [
        ['help', ''],
        ['queue', ''],
        ['np', ''],
        ['pause', ''],
        ['resume', ''],
        ['loop', 'track'],
        ['volume', '85'],
        ['autoplay', ''],
        ['skip', ''],
        ['stop', '']
      ]) {
        await handleMusicCommand({
          message: mkMessage(),
          subcommand,
          args,
          config: { ...defaultConfig, musicEnabled: true, musicPrefix: 'hb', music: { ...defaultConfig.music, defaultVolume: 75 } }
        });
      }

      expect(player.pause).toHaveBeenCalled();
      expect(player.resume).toHaveBeenCalled();
      expect(player.setRepeatMode).toHaveBeenCalledWith('track');
      expect(player.setVolume).toHaveBeenCalledWith(85);
      expect(player.skip).toHaveBeenCalled();
      expect(player.destroy).toHaveBeenCalled();
      expect(replies.length).toBeGreaterThanOrEqual(9);
    });
  });

  describe('economy.js, duolingo.js, translate.js & panels.js', () => {
    it('covers balance, daily, coinflip, slots, and admin ecoadd/ecoset/ecoremove', async () => {
      const replies = [];
      const stateStore = {
        getBalance: vi.fn(async () => ({ silver: 500, gold: 20, diamond: 2 })),
        getEconomyUser: vi.fn(async () => ({ silver: 500, gold: 20, diamond: 2 })),
        claimDaily: vi.fn(async () => ({ ok: true, amount: { silver: 100, gold: 5, diamond: 1 }, streak: 1, nextClaimAt: Date.now() + 86400000, balance: { silver: 600, gold: 25, diamond: 3 } })),
        tryDebitBalance: vi.fn(async () => ({ ok: true, balance: { silver: 450, gold: 20, diamond: 2 } })),
        adjustBalance: vi.fn(async () => ({ silver: 600, gold: 25, diamond: 3 })),
        setBalance: vi.fn(async () => ({ silver: 100, gold: 0, diamond: 0 })),
        getEconomyLeaderboard: vi.fn(async () => [{ userId: '111111111111111111', amount: 600 }])
      };
      const baseCtx = {
        client: {
          stateStore,
          users: { fetch: vi.fn(async () => ({ id: '222222222222222222', username: 'Target', displayAvatarURL: () => null })) }
        },
        config: { ...defaultConfig, economyEnabled: true },
        isInteraction: false,
        guild: { id: 'g1', members: { fetch: vi.fn(async () => null) } },
        user: { id: '111111111111111111', username: 'Player', displayAvatarURL: () => null },
        source: { mentions: { users: { first: () => ({ id: '222222222222222222', username: 'Target', displayAvatarURL: () => null }) } } },
        permissions: { has: () => true },
        reply: (p) => replies.push(p)
      };

      for (const [type, args] of [
        ['balance', ''],
        ['daily', ''],
        ['economyleaderboard', ''],
        ['coinflip', '50 heads'],
        ['slots', '50'],
        ['ecoadd', '<@222222222222222222> 50 gold'],
        ['ecoset', '<@222222222222222222> 100 silver'],
        ['ecoremove', '<@222222222222222222> 10 silver']
      ]) {
        await handleEconomy({
          ...baseCtx,
          command: { type, name: type, response: 'Updated {target} {amount} {currency}' },
          args
        });
      }
      expect(stateStore.claimDaily).toHaveBeenCalled();
      expect(stateStore.setBalance).toHaveBeenCalled();
      expect(replies.length).toBeGreaterThanOrEqual(8);
    });

    it('covers duolingo stats, leaderboard, progress bar, and button quit/answer flow', async () => {
      expect(buildProgressBar(3, 5)).toBe('🟩🟩🟩⬜⬜');
      const replies = [];
      const activeSession = {
        status: 'active',
        lang: 'ru',
        level: 'basic',
        creatorId: 'u1',
        currentIndex: 0,
        correctCount: 0,
        answered: false,
        questions: [{
          type: 'choice',
          prompt: '"Привет" nghĩa là gì?',
          options: ['Xin chào', 'Tạm biệt'],
          answer: 0,
          explanation: 'Greeting'
        }]
      };
      const stateStore = {
        getDuolingoStats: vi.fn(async () => ({ xp: 120, streak: 4, lessonsCompleted: 3, wordsLearned: 15, lastActiveDate: '2026-12-06' })),
        getDuolingoLeaderboard: vi.fn(async () => [{ userId: 'u1', xp: 120, streak: 4 }]),
        getDuolingoHistory: vi.fn(async () => [{ lang: 'ru', level: 'basic', score: 5, total: 5, completedAt: '2026-12-06T00:00:00Z' }]),
        withGameSessionLock: vi.fn(async (_g, _t, _m, fn) => fn()),
        getGameSession: vi.fn(async () => activeSession),
        setGameSession: vi.fn(async () => null),
        deleteGameSession: vi.fn(async () => null)
      };
      const baseDuo = {
        client: { configStore: { getGuildConfig: vi.fn(async () => defaultConfig) }, stateStore },
        config: defaultConfig,
        command: { type: 'duolingo', name: 'duolingo' },
        isInteraction: false,
        guild: { id: 'g1' },
        user: { id: 'u1', username: 'Learner', displayAvatarURL: () => null },
        source: {},
        reply: (p) => replies.push(p)
      };
      await handleDuolingo({ ...baseDuo, args: 'stats' });
      await handleDuolingo({ ...baseDuo, args: 'top' });
      await handleDuolingo({ ...baseDuo, args: 'history' });
      expect(replies.length).toBe(3);

      const channelSend = vi.fn(async () => ({ id: 'msg-new' }));
      await handleDuolingoButton({
        customId: 'duolingo:quit:u1',
        guildId: 'g1',
        user: { id: 'u1' },
        message: { id: 'msg1', delete: vi.fn(async () => null) },
        channel: { send: channelSend },
        client: { stateStore, configStore: { getGuildConfig: vi.fn(async () => defaultConfig) } },
        deferUpdate: vi.fn(async () => null)
      });
      expect(activeSession.status).toBe('quit');
      expect(channelSend).toHaveBeenCalled();
    });

    it('covers translate prefix parsing and ticketpanel / rolepanel handlers', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => [[['Xin chào', 'Hello', null, null]], null, 'en']
      });
      const trReplies = [];
      await handleTranslate({
        command: { type: 'translate' },
        isInteraction: false,
        args: 'en vi Hello world',
        user: { id: 'u1', tag: 'Translator#0001', displayAvatarURL: () => null },
        reply: (p) => trReplies.push(p)
      });
      expect(JSON.stringify(trReplies[0].embeds[0].data)).toContain('Xin chào');

      const panelSend = vi.fn(async () => ({ id: 'panel-msg-1', react: vi.fn(async () => null) }));
      const panelReplies = [];
      await handlePanels({
        config: { ...defaultConfig, ticketsEnabled: true, rolesEnabled: true, selfRoles: [{ emoji: '🔴', label: 'Red', roleId: 'r1' }] },
        command: { type: 'ticketpanel' },
        channel: { send: panelSend },
        isInteraction: false,
        permissions: { has: () => true },
        reply: (p) => panelReplies.push(p)
      });
      await handlePanels({
        config: { ...defaultConfig, ticketsEnabled: true, rolesEnabled: true, selfRoles: [{ emoji: '🔴', label: 'Red', roleId: 'r1' }] },
        command: { type: 'rolepanel' },
        channel: { send: panelSend },
        isInteraction: false,
        permissions: { has: () => true },
        reply: (p) => panelReplies.push(p)
      });
      expect(panelSend).toHaveBeenCalledTimes(2);
    });
  });
});
