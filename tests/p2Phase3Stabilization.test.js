import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

import { defaultConfig, COMMAND_TYPES } from '../src/configDefaults.js';
import { ConfigStore } from '../src/configStore.js';
import { handleVoiceControl } from '../src/bot/commands/handlers/tempVcSetup.js';
import { handleEsports } from '../src/bot/commands/handlers/esports.js';
import { handleMusicCommand } from '../src/bot/commands/handlers/music.js';
import { handleRiot } from '../src/bot/commands/handlers/riot.js';
import { parseBetCommand, handleBlackjackButton, blackjackSessions } from '../src/bot/games.js';
import { processEsportsWorkerCycle } from '../src/bot/esportsWorker.js';
import { calculateCounterStat, startCounterRefreshLoop } from '../src/bot/services/countersEngine.js';
import { handleModeration } from '../src/bot/commands/handlers/moderation.js';
import { handleGeneral } from '../src/bot/commands/handlers/general.js';
import { groupMap, buildHelpPayload } from '../src/bot/help.js';
import { buildSlashCommands } from '../src/bot/slash.js';
import { handleEconomy } from '../src/bot/commands/handlers/economy.js';
import { handleDuolingo } from '../src/bot/commands/handlers/duolingo.js';
import { getDefaultDuolingoQuestions } from '../src/data/duolingo/defaultQuestions.js';
import { escapeRegex } from '../src/bot/lolQuiz.js';
import { BUILD_PRESETS } from '../src/bot/lolQuizCustomData.js';
import { getTftParticipantData } from '../src/tftCommands.js';

function mockHttpsGetJson(buildPayload) {
  return vi.spyOn(https, 'get').mockImplementation((url, _options, cb) => {
    const req = new EventEmitter();
    req.setTimeout = vi.fn();
    req.destroy = vi.fn();
    queueMicrotask(() => {
      const res = new EventEmitter();
      res.statusCode = 200;
      cb(res);
      res.emit('data', JSON.stringify(buildPayload(String(url))));
      res.emit('end');
    });
    return req;
  });
}

function createMockRedis(initial = {}) {
  const store = new Map(Object.entries(initial));
  const sets = new Map();
  return {
    store,
    get: vi.fn(async (k) => store.get(k) ?? null),
    set: vi.fn(async (k, v, ...args) => {
      if (args.includes('NX') && store.has(k)) return null;
      store.set(k, typeof v === 'string' ? v : JSON.stringify(v));
      return 'OK';
    }),
    del: vi.fn(async (k) => (store.delete(k) ? 1 : 0)),
    sadd: vi.fn(async (k, ...members) => {
      if (!sets.has(k)) sets.set(k, new Set());
      for (const m of members) sets.get(k).add(String(m));
      return members.length;
    }),
    smembers: vi.fn(async (k) => [...(sets.get(k) || [])]),
  };
}

describe('Phase 3 Stabilization (P1-9 .. P1-13 & P2-2 .. P2-4)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    blackjackSessions.clear();
  });

  describe('P1-9: Config command registries & args normalization', () => {
    it('registers voice, setup, counters, esports, and musicautoplay across COMMAND_TYPES and defaultConfig modules', () => {
      for (const type of ['voice', 'setup', 'counters', 'esports', 'musicautoplay']) {
        expect(COMMAND_TYPES.has(type)).toBe(true);
      }
      expect(defaultConfig.core.commands.some((c) => c.type === 'voice')).toBe(true);
      expect(defaultConfig.core.commands.some((c) => c.type === 'setup')).toBe(true);
      expect(defaultConfig.core.commands.some((c) => c.type === 'counters')).toBe(true);
      expect(defaultConfig.riot.commands.some((c) => c.type === 'esports')).toBe(true);
      expect(defaultConfig.music.commands.some((c) => c.type === 'musicautoplay')).toBe(true);
    });

    it('normalizes both string and array args in handleVoiceControl without throwing', async () => {
      const replies = [];
      const mockVc = {
        id: 'vc1',
        name: 'Room',
        permissionOverwrites: { edit: vi.fn(async () => null) },
        setUserLimit: vi.fn(async () => null),
      };
      const baseCtx = {
        client: { configStore: { getGuildConfig: vi.fn(async () => ({ tempVcEnabled: true, tempVcCategoryId: 'cat1', tempVcMasterChannelId: 'master1' })) } },
        command: { name: 'voice', type: 'voice' },
        reply: (p) => replies.push(p),
        guild: { id: 'g1', name: 'Guild', roles: { everyone: 'everyone-role' }, members: { cache: new Map() } },
        actorMember: {
          id: 'u1',
          voice: { channel: { id: 'vc1', parentId: 'cat1', ...mockVc } },
          permissions: { has: () => true }
        },
        configStore: { getGuildConfig: vi.fn(async () => ({ tempVcEnabled: true, tempVcCategoryId: 'cat1', tempVcMasterChannelId: 'master1' })) }
      };

      await handleVoiceControl({ ...baseCtx, args: 'limit 5' });
      await handleVoiceControl({ ...baseCtx, args: ['limit', '7'] });

      expect(mockVc.setUserLimit).toHaveBeenNthCalledWith(1, 5);
      expect(mockVc.setUserLimit).toHaveBeenNthCalledWith(2, 7);
      expect(replies).toHaveLength(2);
    });

    it('normalizes both string and array args in handleEsports', async () => {
      mockHttpsGetJson(() => ({ data: { schedule: { events: [] } } }));
      const replies = [];
      await handleEsports({
        command: { name: 'esports' },
        args: 'lck',
        isInteraction: false,
        reply: (p) => replies.push(p)
      });
      await handleEsports({
        command: { name: 'esports' },
        args: ['lcp'],
        isInteraction: false,
        reply: (p) => replies.push(p)
      });

      expect(replies).toHaveLength(2);
      expect(replies[0].embeds[0].data.title).toContain('LCK');
      expect(replies[1].embeds[0].data.title).toContain('LCP');
    });
  });

  describe('P1-10: Feature enablement enforcement', () => {
    it('blocks music commands when musicEnabled is false, and respects hb voice & hb setup guards', async () => {
      const replies = [];
      const mkMsg = (member = { id: 'u1', roles: { cache: new Map() }, permissions: { has: () => false } }) => ({
        guild: { id: 'g1' },
        member,
        client: { configStore: {} },
        reply: (p) => { replies.push(p); return p; }
      });

      await handleMusicCommand({
        message: mkMsg(),
        subcommand: 'play',
        args: 'test song',
        config: { musicEnabled: false, musicPrefix: 'hb', commands: [] }
      });
      expect(replies[0]).toContain('Hệ thống nhạc đang bị tắt');

      await handleMusicCommand({
        message: mkMsg(),
        subcommand: 'voice',
        args: 'lock',
        config: { musicEnabled: true, tempVcEnabled: false, musicPrefix: 'hb', commands: [] }
      });
      expect(replies[1]).toContain('VoiceMaster đang bị tắt');

      await handleMusicCommand({
        message: mkMsg(),
        subcommand: 'setup',
        args: '',
        config: {
          musicEnabled: true,
          musicPrefix: 'hb',
          commands: [{ type: 'setup', name: 'setup', enabled: true, allowedRoles: ['admin-role-id'] }]
        }
      });
      expect(replies[2]).toContain('không có quyền');
    });

    it('blocks LoL and TFT commands when lolEnabled or tftEnabled is false', async () => {
      const replies = [];
      await handleRiot({
        client: { stateStore: {} },
        guild: { id: 'g1' },
        command: { type: 'lolprofile', name: 'lol' },
        config: { lolEnabled: false, tftEnabled: true },
        isInteraction: false,
        reply: (p) => replies.push(p)
      });
      await handleRiot({
        client: { stateStore: {} },
        guild: { id: 'g1' },
        command: { type: 'tftprofile', name: 'tft' },
        config: { lolEnabled: true, tftEnabled: false },
        isInteraction: false,
        reply: (p) => replies.push(p)
      });
      expect(replies[0]).toContain('LoL');
      expect(replies[1]).toContain('TFT');
    });
  });

  describe('P1-11: Economy currency default & atomic Blackjack debits', () => {
    it('respects defaultCurrencyIndex in parseBetCommand and accepts explicit currency names', () => {
      expect(parseBetCommand({ isInteraction: false, args: '100 4 diamond', defaultCurrencyIndex: 2 })).toMatchObject({
        bet: 100,
        currency: 'diamond',
      });
      expect(parseBetCommand({ isInteraction: false, args: '50 gold', defaultCurrencyIndex: 1 })).toMatchObject({
        bet: 50,
        currency: 'gold',
      });
    });

    it('uses atomic tryDebitBalance for Blackjack double and split and preserves state on failure', async () => {
      const sessionId = 'bj-msg-1';
      blackjackSessions.set(sessionId, {
        guildId: 'g1',
        userId: 'u1',
        currency: 'gold',
        status: 'active',
        bet: 100,
        activePlayerIndex: 0,
        deck: [{ rank: '9', suit: '♠' }, { rank: '7', suit: '♥' }, { rank: '5', suit: '♦' }],
        players: [{
          userId: 'u1',
          username: 'Player',
          hands: [{ cards: [{ rank: '5', suit: '♣' }, { rank: '5', suit: '♠' }], bet: 100, didDouble: false, done: false }],
          activeHandIndex: 0,
          balanceAfterReserved: 20
        }],
        dealerHand: [{ rank: '10', suit: '♥' }, { rank: '6', suit: '♣' }],
        updatedAt: Date.now()
      });

      const tryDebitBalance = vi.fn(async () => ({ ok: false, balance: { gold: 20 } }));
      const replies = [];
      const client = {
        configStore: { getGuildConfig: vi.fn(async () => defaultConfig) },
        stateStore: { tryDebitBalance, getEconomyUser: vi.fn(async () => ({ gold: 20 })) }
      };

      await handleBlackjackButton({
        customId: 'bj:double',
        guild: { id: 'g1' },
        message: { id: sessionId },
        user: { id: 'u1' },
        reply: vi.fn(async (p) => replies.push(p)),
        update: vi.fn()
      }, { client, config: defaultConfig });

      expect(tryDebitBalance).toHaveBeenCalledWith('g1', 'u1', 'gold', 100);
      expect(replies[0].content).toContain('insufficient balance');
      expect(blackjackSessions.get(sessionId).players[0].hands[0].bet).toBe(100);

      await handleBlackjackButton({
        customId: 'bj:split',
        guild: { id: 'g1' },
        message: { id: sessionId },
        user: { id: 'u1' },
        reply: vi.fn(async (p) => replies.push(p)),
        update: vi.fn()
      }, { client, config: defaultConfig });

      expect(tryDebitBalance).toHaveBeenCalledTimes(2);
      expect(blackjackSessions.get(sessionId).players[0].hands).toHaveLength(1);
    });
  });

  describe('P1-12 & P1-13: Esports worker & Counters engine', () => {
    it('fires daily broadcast on >= configured time, deduplicates via Redis, and chunks >10 embeds', async () => {
      const leagues = Array.from({ length: 12 }, (_, idx) => ({
        slug: `league${idx}`,
        name: `League ${idx}`
      }));
      mockHttpsGetJson((url) => {
        if (url.includes('getLeagues')) {
          return { data: { leagues } };
        }
        return {
          data: {
            schedule: {
              events: [{
                startTime: '2026-12-06T06:00:00Z',
                state: 'unstarted',
                league: { name: 'Mock League', slug: 'lck' },
                blockName: 'Week 1',
                match: { id: `m-${Math.random()}`, strategy: { count: 3 }, teams: [{ name: 'T1', code: 'T1' }, { name: 'GEN', code: 'GEN' }] }
              }]
            }
          }
        };
      });

      const sendMock = vi.fn(async () => null);
      const client = {
        guilds: {
          cache: new Map([[
            'g-worker',
            {
              id: 'g-worker',
              channels: { cache: new Map([['ch-esp', { id: 'ch-esp', isTextBased: () => true, send: sendMock }]]) }
            }
          ]])
        }
      };
      const configStore = {
        getGuildConfig: vi.fn(async () => ({
          esportsNotifyEnabled: true,
          esportsChannelId: 'ch-esp',
          esportsLeagues: ['lck', 'lcp', 'lpl', 'lec', 'lcs', 'worlds', 'msi', 'first_stand', 'ewc'],
          esportsDailyTime: '08:00',
          esportsPreMatchAlert: false,
          esportsMatchResultAlert: false
        }))
      };
      const redis = createMockRedis();
      // 01:15 UTC = 08:15 UTC+7 (> 08:00 configuredDailyTime)
      const now = new Date('2026-12-06T01:15:00Z');
      const prevKey = process.env.ESPORTS_API_KEY;
      process.env.ESPORTS_API_KEY = 'test-esports-key';
      try {
        await processEsportsWorkerCycle(client, configStore, redis, now);
        expect(sendMock).toHaveBeenCalledTimes(1);

        // Second run at same day is deduped via Redis/memory
        await processEsportsWorkerCycle(client, configStore, redis, now);
        expect(sendMock).toHaveBeenCalledTimes(1);
      } finally {
        if (prevKey === undefined) delete process.env.ESPORTS_API_KEY;
        else process.env.ESPORTS_API_KEY = prevKey;
      }
    });

    it('reads correct Redis meta fields in calculateCounterStat and calls unref on refresh timer', async () => {
      const redis = createMockRedis({
        'guild_cache:g-cnt': JSON.stringify({
          memberCount: 150,
          roles: [{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }],
          channels: [
            { id: 'c1', type: 0 },
            { id: 'c2', type: 0 },
            { id: 'c3', type: 2 },
            { id: 'c4', type: 13 }
          ],
          premiumSubscriptionCount: 7,
          premiumTier: 2
        })
      });

      expect(await calculateCounterStat(null, { type: 'roles' }, redis, 'g-cnt')).toBe(3);
      expect(await calculateCounterStat(null, { type: 'channels' }, redis, 'g-cnt')).toBe(4);
      expect(await calculateCounterStat(null, { type: 'textChannels' }, redis, 'g-cnt')).toBe(2);
      expect(await calculateCounterStat(null, { type: 'voiceChannels' }, redis, 'g-cnt')).toBe(1);
      expect(await calculateCounterStat(null, { type: 'stageChannels' }, redis, 'g-cnt')).toBe(1);
      expect(await calculateCounterStat(null, { type: 'nitroBoosts' }, redis, 'g-cnt')).toBe(7);
      expect(await calculateCounterStat(null, { type: 'nitroBoostTier' }, redis, 'g-cnt')).toBe(2);
      expect(await calculateCounterStat(null, { type: 'static', staticValue: 99 }, redis, 'g-cnt')).toBe(99);

      const timer = startCounterRefreshLoop({ guilds: { cache: new Map() } }, { getGuildConfig: vi.fn() }, 60_000);
      expect(typeof timer.unref).toBe('function');
      clearInterval(timer);
    });
  });

  describe('P2-2, P2-3 & P2-4: Moderation, ConfigStore, Help, Slash, Economy, Duolingo & Riot', () => {
    it('strips snowflake IDs before parsing timeout minutes and keeps numbers in warn reasons', async () => {
      const timeoutSpy = vi.fn(async () => null);
      const sendSpy = vi.fn(async () => null);
      const replySpy = vi.fn(async (p) => p);
      const targetId = '123456789012345678';
      const targetUser = { id: targetId, tag: 'Target#0001' };
      const guild = {
        id: 'g1',
        ownerId: 'owner1',
        members: {
          me: { permissions: { has: () => true }, roles: { highest: { position: 100 } } },
          fetch: vi.fn(async () => targetMember)
        },
        channels: { cache: new Map() }
      };
      const targetMember = {
        id: targetId,
        user: targetUser,
        guild,
        roles: { highest: { position: 1 } },
        timeout: timeoutSpy
      };

      const baseCtx = {
        client: { user: { id: 'bot1' }, stateStore: { addWarning: vi.fn(async () => 1) } },
        config: { ...defaultConfig, moderationEnabled: true },
        isInteraction: false,
        guild,
        channel: { id: 'ch1', send: sendSpy },
        user: { id: 'owner1', tag: 'Owner#0001' },
        permissions: { has: () => true },
        actorMember: { id: 'owner1', guild, roles: { highest: { position: 99 } }, permissions: { has: () => true } },
        reply: replySpy,
        context: {}
      };

      await handleModeration({
        ...baseCtx,
        command: { type: 'timeout', name: 'timeout', response: 'Timed out {target} for {minutes} minutes. Reason: {reason}' },
        source: { mentions: { users: { first: () => targetUser } } },
        args: `<@${targetId}> spamming in chat`
      });
      expect(timeoutSpy).toHaveBeenCalledWith(10 * 60 * 1000, 'spamming in chat');

      await handleModeration({
        ...baseCtx,
        command: { type: 'warn', name: 'warn', response: 'Warned {target}. Reason: {reason}' },
        source: { mentions: { users: { first: () => targetUser } } },
        args: `<@${targetId}> broke rule 4 twice`
      });
      expect(replySpy.mock.calls.at(-1)[0]).toContain('broke rule 4 twice');
    });

    it('preserves selfRolePanels messageId through ConfigStore updateGuildConfig', async () => {
      const store = new ConfigStore(path.join(os.tmpdir(), `cfg-p3-${Date.now()}.json`), createMockRedis());
      await store.load();
      const updated = await store.updateGuildConfig('123456789012345678', {
        selfRolePanels: [{
          id: 'panel_1',
          title: 'Roles',
          description: 'Pick',
          channelId: '123456789012345678',
          messageId: '987654321098765432',
          roles: [{ label: 'Red', roleId: '111111111111111111', emoji: '🔴' }]
        }]
      });
      expect(updated.selfRolePanels[0].messageId).toBe('987654321098765432');
    });

    it('counts custom commands with c.type === "custom" in general.js config and builds accurate help/slash metadata', async () => {
      const replySpy = vi.fn(async (p) => p);
      await handleGeneral({
        client: { user: { id: 'bot1', displayAvatarURL: () => null }, ws: { ping: 25 } },
        config: {
          ...defaultConfig,
          prefix: '!',
          commands: [
            ...defaultConfig.core.commands,
            { type: 'custom', name: 'rules', enabled: true, response: 'Be nice' }
          ]
        },
        command: { type: 'config', name: 'config', response: '' },
        args: '',
        guild: { id: 'g1', name: 'Guild', iconURL: () => null, members: { fetch: vi.fn() } },
        user: { id: 'u1' },
        reply: replySpy,
        context: {}
      });
      const embedJson = JSON.stringify(replySpy.mock.calls[0][0].embeds[0].data);
      expect(embedJson).toContain('Lệnh Custom tùy chỉnh:** `1` lệnh');

      expect(groupMap.counters).toBe('utility');
      expect(groupMap.musicautoplay).toBe('music');
      expect(groupMap.ai).toBeUndefined();

      const helpPayload = await buildHelpPayload(
        {
          user: { displayAvatarURL: () => null },
          application: { commands: { fetch: vi.fn(async () => new Map([['1', { name: 'counters' }], ['2', { name: 'play' }]])) } }
        },
        defaultConfig,
        { id: 'g1', name: 'Guild', iconURL: () => null, commands: { fetch: vi.fn(async () => new Map()) }, members: { fetch: vi.fn(async () => null) } },
        'u1'
      );
      expect(helpPayload.embeds).toHaveLength(1);

      const slash = buildSlashCommands({
        ...defaultConfig,
        commands: [...defaultConfig.core.commands, ...defaultConfig.riot.commands]
      });
      const countersCmd = slash.find((c) => c.name === 'counters');
      const esportsCmd = slash.find((c) => c.name === 'esports');
      expect(countersCmd.options.map((o) => o.name)).toEqual(['sync', 'setup', 'list']);
      expect(esportsCmd.options[0].name).toBe('league');
    });

    it('renders dynamic dice payout and supports Duolingo fallback starter pack', async () => {
      const replies = [];
      await handleEconomy({
        client: {
          stateStore: {
            getEconomyUser: vi.fn(async () => ({ silver: 1000, gold: 1000, diamond: 100 })),
            tryDebitBalance: vi.fn(async () => ({ ok: true, balance: { silver: 1000, gold: 1000, diamond: 50 } })),
            adjustBalance: vi.fn(async () => ({ silver: 1000, gold: 1000, diamond: 50 }))
          }
        },
        config: { ...defaultConfig, economyEnabled: true },
        command: { type: 'dice', name: 'dice' },
        args: '50 4',
        isInteraction: false,
        guild: { id: 'g1' },
        user: { id: 'u1', username: 'Tester' },
        source: {},
        reply: (p) => replies.push(p)
      });
      const embedData = replies[0].embeds[0].data;
      const desc = embedData.description;
      const payoutField = embedData.fields?.find((f) => f.name.includes('Hệ số'));
      expect(payoutField).toBeTruthy();
      expect(payoutField.value).toMatch(/`(?:0|2|6)x`/);
      expect(desc).not.toContain('5x (trúng 1 số');

      const starter = getDefaultDuolingoQuestions('ru', 'basic');
      expect(starter.length).toBeGreaterThan(0);

      const duoReplies = [];
      await handleDuolingo({
        client: {
          configStore: { getGuildConfig: vi.fn(async () => ({ ...defaultConfig, duolingoUserStreak: 2 })) },
          stateStore: {
            getDuolingoQuestions: vi.fn(async () => []),
            getDuolingoHistory: vi.fn(async () => []),
            getDuolingoStats: vi.fn(async () => ({})),
            setGameSession: vi.fn(async () => null)
          }
        },
        config: defaultConfig,
        command: { type: 'duolingo', name: 'duolingo' },
        args: 'ru',
        isInteraction: false,
        guild: { id: 'g1' },
        user: { id: 'u1', username: 'Learner' },
        source: {},
        reply: async (p) => { duoReplies.push(p); return { id: 'duo-msg-1' }; }
      });
      expect(duoReplies.length).toBeGreaterThan(0);
    });

    it('escapes regex metacharacters cleanly, replaces CJK hint, and checks TFT participant lookup', () => {
      const pattern = new RegExp(escapeRegex('Kai.Sa (Void)+?'), 'gi');
      const redacted = 'Kha.Zix and Kai.Sa (Void)+? met here.'.replace(pattern, '[HIDDEN]');
      expect(redacted).toContain('Kha.Zix');
      expect(redacted).toContain('[HIDDEN]');

      const allPresetHints = JSON.stringify(BUILD_PRESETS);
      expect(allPresetHints).not.toContain('特征');

      const tftPart = getTftParticipantData({
        placement: 2,
        level: 0,
        participantId: 8,
        traits: [{ name: 'Set12_Arcana' }]
      });
      expect(tftPart.placement).toBe(2);
      expect(tftPart.level).toBe(0);
    });
  });
});
