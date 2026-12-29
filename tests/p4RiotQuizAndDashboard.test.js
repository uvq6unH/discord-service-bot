import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import React from '../dashboard/node_modules/react/index.js';
import { renderToStaticMarkup } from '../dashboard/node_modules/react-dom/server.js';
import { MemoryRouter } from '../dashboard/node_modules/react-router-dom/dist/index.js';
import { QueryClient, QueryClientProvider } from '../dashboard/node_modules/@tanstack/react-query/build/modern/index.js';

import {
  cache as lolCache,
  parseRiotId,
  formatRank,
  formatDuration,
  getQueueName,
  getRegionChoices,
  getLatestPatch,
  getChampionData,
  findChampion,
  getAccountByRiotId,
  getSummonerByPuuid,
  getRankedInfo
} from '../src/lolApi.js';
import {
  formatTftRank,
  getTftQueueName,
  placementEmoji,
  getTftRankedInfo,
  getTftMatchHistory,
  getTftMatchDetail
} from '../src/tftApi.js';
import { handleLolLink, handleLolUnlink, handleLolPatch, handleLolMatch } from '../src/lolCommands.js';
import { handleTftLink, handleTftUnlink, handleTftProfile, handleTftMatch } from '../src/tftCommands.js';
import { getEmojiClues, compareAttributes } from '../src/bot/lolQuizData.js';
import { buildQuizEmbed, showLeaderboard } from '../src/bot/lolQuiz.js';
import { defaultConfig } from '../src/configDefaults.js';

import { GuildContext } from '../dashboard/src/shared/context/GuildContext.js';
import { LanguageProvider } from '../dashboard/src/shared/context/LanguageContext.jsx';
import LandingPage from '../dashboard/src/shared/pages/LandingPage.jsx';
import TermsPage from '../dashboard/src/shared/pages/TermsPage.jsx';
import PrivacyPage from '../dashboard/src/shared/pages/PrivacyPage.jsx';
import SystemBootLoader from '../dashboard/src/shared/components/SystemBootLoader.jsx';
import GuildGuard from '../dashboard/src/shared/navigation/GuildGuard.jsx';
import AppShell from '../dashboard/src/shared/layouts/AppShell.jsx';
import OverviewPage from '../dashboard/src/domains/core/pages/Overview.jsx';
import CommandsPage from '../dashboard/src/domains/core/pages/Commands.jsx';
import AuditLogsPage from '../dashboard/src/domains/core/pages/AuditLogs.jsx';
import EconomyPage from '../dashboard/src/domains/core/pages/Economy.jsx';
import ModerationPage from '../dashboard/src/domains/core/pages/Moderation.jsx';
import UtilityServicesPage from '../dashboard/src/domains/utility/pages/UtilityServices.jsx';
import MusicServicesPage from '../dashboard/src/domains/music/pages/MusicServices.jsx';
import VoiceServicesPage from '../dashboard/src/domains/music/pages/VoiceServices.jsx';
import RiotServicesPage from '../dashboard/src/domains/riot/pages/RiotServices.jsx';
import EsportsServicesPage from '../dashboard/src/domains/riot/pages/EsportsServices.jsx';
import AiServicesPage from '../dashboard/src/domains/ai/pages/AiServices.jsx';

function mockHttps(responder) {
  return vi.spyOn(https, 'get').mockImplementation((urlOrOpts, optOrCb, maybeCb) => {
    const cb = typeof optOrCb === 'function' ? optOrCb : maybeCb;
    const fullUrl = typeof urlOrOpts === 'string'
      ? urlOrOpts
      : `https://${urlOrOpts?.hostname || ''}${urlOrOpts?.path || ''}`;
    const req = new EventEmitter();
    req.setTimeout = vi.fn();
    req.destroy = vi.fn();
    queueMicrotask(() => {
      const payload = responder(fullUrl);
      const res = new EventEmitter();
      res.statusCode = payload.statusCode ?? 200;
      res.headers = {};
      cb(res);
      const text = typeof payload.body === 'string' ? payload.body : JSON.stringify(payload.body);
      res.emit('data', Buffer.from(text, 'utf8'));
      res.emit('end');
    });
    return req;
  });
}

describe('Phase 4 Riot, TFT, Quiz & Dashboard Full Integration Tests', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals?.();
    lolCache.clear?.();
  });

  describe('lolApi.js & tftApi.js formatters and HTTP wrappers', () => {
    it('parses Riot IDs, ranks, durations, queues, and TFT helpers cleanly', () => {
      expect(parseRiotId('Faker#KR1')).toEqual({ gameName: 'Faker', tagLine: 'KR1' });
      expect(parseRiotId('invalid')).toBeNull();
      expect(formatRank({ tier: 'DIAMOND', rank: 'I', leaguePoints: 75, wins: 50, losses: 40 })).toContain('DIAMOND I');
      expect(formatDuration(185)).toBe('3:05');
      expect(getQueueName(420)).toContain('Ranked');
      expect(getRegionChoices().length).toBeGreaterThan(3);

      expect(formatTftRank({ tier: 'MASTER', rank: 'I', leaguePoints: 120, wins: 30, losses: 20 })).toContain('MASTER');
      expect(getTftQueueName(1100)).toContain('Ranked');
      expect(placementEmoji(1)).toBe('🥇');
      expect(placementEmoji(5)).toBe('5️⃣');
    });

    it('fetches patch, champion data, account, summoner, ranked stats, and TFT matches cleanly', async () => {
      mockHttps((url) => {
        if (url.includes('versions.json')) return { body: ['14.23.1', '14.22.1'] };
        if (url.includes('champion-summary.json')) {
          return {
            body: [
              { id: 157, alias: 'Yasuo', name: 'Yasuo', roles: ['fighter', 'assassin'], squarePortraitPath: '/lol-game-data/assets/v1/champion-icons/157.png' }
            ]
          };
        }
        if (url.includes('/riot/account/v1/')) return { body: { puuid: 'puuid-1', gameName: 'Faker', tagLine: 'KR1' } };
        if (url.includes('/lol/summoner/v4/')) return { body: { puuid: 'puuid-1', summonerLevel: 500, profileIconId: 29 } };
        if (url.includes('/lol/league/v4/')) {
          return {
            body: [
              { queueType: 'RANKED_SOLO_5x5', tier: 'CHALLENGER', rank: 'I', leaguePoints: 900, wins: 100, losses: 50 },
              { queueType: 'RANKED_TFT', tier: 'GRANDMASTER', rank: 'I', leaguePoints: 400, wins: 40, losses: 30 }
            ]
          };
        }
        if (url.includes('/lol/match/v5/matches/by-puuid/')) return { body: ['TW2_1', 'TW2_2'] };
        if (url.includes('/lol/match/v5/matches/TW2_2')) return { body: { metadata: { match_id: 'TW2_2' }, info: { game_datetime: Date.now(), game_length: 1800, participants: [{ puuid: 'puuid-1', placement: 1, level: 9, traits: [], units: [], augments: [] }] } } };
        return { body: {} };
      });

      expect(await getLatestPatch()).toBe('14.23.1');
      const champs = await getChampionData('vi_VN');
      expect(champs.data.Yasuo.name).toBe('Yasuo');
      expect((await findChampion('yasuo'))?.id).toBe('157');
      expect((await getAccountByRiotId('Faker', 'KR1', 'vn2', 'RGAPI-test')).puuid).toBe('puuid-1');
      expect((await getSummonerByPuuid('puuid-1', 'vn2', 'RGAPI-test')).summonerLevel).toBe(500);
      expect((await getRankedInfo('puuid-1', 'vn2', 'RGAPI-test'))[0].tier).toBe('CHALLENGER');
      expect((await getTftRankedInfo('puuid-1', 'vn2', 'RGAPI-test'))[0].tier).toBe('GRANDMASTER');
      expect(await getTftMatchHistory('puuid-1', 'vn2', 'RGAPI-test', 2)).toEqual(['TW2_1', 'TW2_2']);
      const detail = await getTftMatchDetail('TW2_2', 'vn2', 'RGAPI-test');
      expect(detail.info.participants[0].placement).toBe(1);
    });
  });

  describe('lolCommands.js & tftCommands.js handlers', () => {
    it('handles lollink, lolunlink, lolpatch, and lolmatch prefix matchIndex cleanly', async () => {
      mockHttps((url) => {
        if (url.includes('versions.json')) return { body: ['14.23.1'] };
        if (url.includes('/riot/account/v1/')) return { body: { puuid: 'p1', gameName: 'Test', tagLine: 'VN2' } };
        if (url.includes('/lol/summoner/v4/')) return { body: { puuid: 'p1', summonerLevel: 100, profileIconId: 1 } };
        if (url.includes('/lol/match/v5/matches/by-puuid/')) return { body: ['VN2_100', 'VN2_200'] };
        if (url.includes('/lol/match/v5/matches/VN2_200')) {
          return {
            body: {
              metadata: { matchId: 'VN2_200' },
              info: {
                gameDuration: 1800,
                gameCreation: Date.now(),
                queueId: 420,
                gameMode: 'CLASSIC',
                participants: [
                  { puuid: 'p1', teamId: 100, champLevel: 18, championName: 'Yasuo', kills: 10, deaths: 2, assists: 5, win: true, totalDamageDealtToChampions: 25000, totalMinionsKilled: 200, neutralMinionsKilled: 10, visionScore: 22, goldEarned: 14000, teamPosition: 'MIDDLE' },
                  { puuid: 'p2', teamId: 200, champLevel: 16, championName: 'Zed', kills: 4, deaths: 6, assists: 2, win: false, totalDamageDealtToChampions: 14000, totalMinionsKilled: 150, neutralMinionsKilled: 0, visionScore: 10, goldEarned: 10000, teamPosition: 'MIDDLE' }
                ]
              }
            }
          };
        }
        return { body: {} };
      });

      const linkLolAccount = vi.fn(async () => null);
      const unlinkLolAccount = vi.fn(async () => null);
      const stateStore = {
        linkLolAccount,
        unlinkLolAccount,
        getLolAccount: vi.fn(async () => ({ riotId: 'Test#VN2', puuid: 'p1', region: 'vn2' }))
      };
      const replies = [];
      const base = {
        guildId: 'g1',
        stateStore,
        config: { riotApiKey: 'RGAPI-test' },
        isInteraction: false,
        source: { author: { id: 'u1' }, reply: (p) => replies.push(p) },
        reply: (p) => replies.push(p)
      };

      await handleLolLink({ ...base, args: 'Test#VN2' });
      expect(linkLolAccount).toHaveBeenCalled();

      await handleLolUnlink({ ...base, args: '' });
      expect(unlinkLolAccount).toHaveBeenCalled();

      await handleLolPatch({ ...base, args: '' });
      expect(JSON.stringify(replies.at(-1))).toContain('14.23.1');

      await handleLolMatch({ ...base, args: 'Test#VN2 2' });
      expect(JSON.stringify(replies.at(-1))).toContain('Yasuo');
    });

    it('handles tftlink, tftunlink, tftprofile, and tftmatch prefix matchIndex cleanly', async () => {
      mockHttps((url) => {
        if (url.includes('/riot/account/v1/')) return { body: { puuid: 'p1', gameName: 'TftPro', tagLine: 'VN2' } };
        if (url.includes('/lol/summoner/v4/') || url.includes('/tft/summoner/v1/')) return { body: { puuid: 'p1', summonerLevel: 200, profileIconId: 5 } };
        if (url.includes('/lol/league/v4/')) return { body: [{ queueType: 'RANKED_TFT', tier: 'CHALLENGER', rank: 'I', leaguePoints: 1000, wins: 80, losses: 40 }] };
        if (url.includes('/lol/match/v5/matches/by-puuid/')) return { body: ['TFT_1', 'TFT_2'] };
        if (url.includes('/lol/match/v5/matches/TFT_')) {
          return {
            body: {
              metadata: { match_id: 'TFT_2' },
              info: {
                game_datetime: Date.now(),
                game_length: 1900,
                queue_id: 1100,
                tft_set_number: 13,
                participants: [{ puuid: 'p1', placement: 1, level: 9, gold_left: 12, last_round: 35, players_eliminated: 3, total_damage_to_players: 140, traits: [], units: [], augments: [] }]
              }
            }
          };
        }
        return { body: {} };
      });

      const linkTftAccount = vi.fn(async () => null);
      const unlinkTftAccount = vi.fn(async () => null);
      const stateStore = {
        linkTftAccount,
        unlinkTftAccount,
        getTftAccount: vi.fn(async () => ({ riotId: 'TftPro#VN2', puuid: 'p1', region: 'vn2' }))
      };
      const replies = [];
      const base = {
        guildId: 'g1',
        stateStore,
        config: { tftApiKey: 'RGAPI-tft', riotApiKey: 'RGAPI-lol' },
        isInteraction: false,
        source: { author: { id: 'u1' }, reply: (p) => replies.push(p) },
        reply: (p) => replies.push(p)
      };

      await handleTftLink({ ...base, args: 'TftPro#VN2' });
      expect(linkTftAccount).toHaveBeenCalled();

      await handleTftUnlink({ ...base, args: '' });
      expect(unlinkTftAccount).toHaveBeenCalled();

      await handleTftProfile({ ...base, args: 'TftPro#VN2' });
      expect(JSON.stringify(replies.at(-1))).toContain('CHALLENGER');

      await handleTftMatch({ ...base, args: 'TftPro#VN2 2' });
      expect(JSON.stringify(replies.at(-1))).toContain('Hạng 1/8');
      expect(JSON.stringify(replies.at(-1))).toContain('TFT_2');
    });
  });

  describe('lolQuizData.js & lolQuiz.js core mechanics', () => {
    it('evaluates compareAttributes, getEmojiClues, buildQuizEmbed, and showLeaderboard', async () => {
      const clues = getEmojiClues('Yasuo');
      expect(Array.isArray(clues)).toBe(true);
      expect(clues.length).toBeGreaterThan(0);

      const cmp = compareAttributes(
        { gender: 'Male', position: ['Mid'], species: ['Human'], resource: 'Flow', range: 'Melee', region: ['Ionia'], releaseYear: 2013 },
        { gender: 'Male', position: ['Top', 'Mid'], species: ['Human'], resource: 'Mana', range: 'Melee', region: ['Ionia'], releaseYear: 2018 }
      );
      expect(cmp.gender).toBe('correct');
      expect(cmp.position).toBe('partial');
      expect(cmp.resource).toBe('wrong');
      expect(cmp.releaseYear).toBe('lower');

      const built = buildQuizEmbed({
        mode: 'classic',
        isDaily: false,
        status: 'active',
        maxGuesses: 8,
        revealedAttributes: new Set(['gender', 'region']),
        target: {
          name: 'Ahri',
          alias: 'Ahri',
          meta: { gender: 'Female', position: ['Mid'], species: ['Vastaya'], resource: 'Mana', range: 'Ranged', region: ['Ionia'], releaseYear: 2011 }
        },
        guesses: [{
          name: 'Yasuo',
          meta: { gender: 'Male', position: ['Mid'], species: ['Human'], resource: 'Flow', range: 'Melee', region: ['Ionia'], releaseYear: 2013 }
        }]
      });
      expect(built.embeds[0].data.title).toContain('Classic');

      const lbReplies = [];
      await showLeaderboard({
        client: { stateStore: { getQuizLeaderboard: vi.fn(async () => [{ userId: 'u1', points: 250 }]) } },
        guild: { id: 'g1', name: 'Test Guild' },
        reply: (p) => lbReplies.push(p)
      });
      expect(JSON.stringify(lbReplies[0])).toContain('250');
    });
  });

  describe('Dashboard pages & shells full SSR coverage', () => {
    it('renders public pages, guards, AppShell, and all domain pages cleanly', () => {
      vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      qc.setQueryData(['me'], { loggedIn: true, id: '111', username: 'Admin', isBotAdmin: true });
      qc.setQueryData(['system-status'], {
        bot: { online: true, uptime: 120000, ping: 25 },
        stats: { commandsToday: 42 },
        redisConnected: true
      });

      const fullConfig = {
        ...defaultConfig,
        core: { commands: [...defaultConfig.core.commands] },
        moderation: { ...defaultConfig.moderation, commands: [...defaultConfig.moderation.commands] },
        levels: { ...defaultConfig.levels, commands: [...defaultConfig.levels.commands] },
        economy: { ...defaultConfig.economy, commands: [...defaultConfig.economy.commands] },
        riot: { ...defaultConfig.riot, commands: [...defaultConfig.riot.commands] },
        music: { ...defaultConfig.music, commands: [...defaultConfig.music.commands] },
        counters: []
      };
      qc.setQueryData(['config', '123456789012345678'], fullConfig);

      const guildCtx = {
        selectedGuild: { id: '123456789012345678', name: 'Test Guild', botPresent: true },
        config: fullConfig,
        guildData: { channels: [{ id: 'ch1', name: 'general', type: 0 }], roles: [{ id: 'r1', name: 'Admin' }] },
        configLoading: false,
        configIsError: false,
        configError: null,
        refetchConfig: () => {},
        dirty: false,
        saveStatus: 'idle',
        saveError: null,
        userRole: 'owner',
        userRoleLoading: false,
        appReady: true,
        syncing: false,
        setAppReady: () => {},
        setSyncing: () => {},
        selectGuild: () => {},
        updateConfig: () => {},
        syncServerConfig: () => {},
        saveConfig: async () => {}
      };

      const renderInShell = (element) =>
        renderToStaticMarkup(
          React.createElement(
            QueryClientProvider,
            { client: qc },
            React.createElement(
              LanguageProvider,
              null,
              React.createElement(
                GuildContext.Provider,
                { value: guildCtx },
                React.createElement(MemoryRouter, null, element)
              )
            )
          )
        );

      expect(renderInShell(React.createElement(LandingPage))).toContain('PORTAL: READY');
      expect(renderInShell(React.createElement(TermsPage))).toContain('TERMS');
      expect(renderInShell(React.createElement(PrivacyPage))).toContain('PRIVACY');
      expect(
        renderInShell(React.createElement(SystemBootLoader, { progress: 60, currentStep: 'LOADING', telemetryLogs: [], error: { stage: 'CONFIG', message: 'Boom' }, onSwitchGuild: () => {}, onLogout: () => {} }))
      ).toContain('Boom');
      expect(renderInShell(React.createElement(GuildGuard, null, React.createElement('div', null, 'OK')))).toContain('OK');
      expect(
        renderInShell(
          React.createElement(
            AppShell,
            { guilds: [guildCtx.selectedGuild], selectedGuild: guildCtx.selectedGuild, user: { username: 'Admin' }, selectGuild: () => {}, saveConfig: () => {}, saveStatus: 'error', saveError: 'Validation failed', dirty: true },
            React.createElement('div', null, 'Body')
          )
        )
      ).toContain('Validation failed');

      for (const [Page, expected] of [
        [OverviewPage, 'OVERVIEW'],
        [CommandsPage, 'COMMAND GATEWAY ROUTING'],
        [AuditLogsPage, 'AUDIT LOGS'],
        [EconomyPage, 'FINANCIAL LEDGER OPERATIONS'],
        [ModerationPage, 'AUTOMATED MODERATION CONTROL'],
        [UtilityServicesPage, 'UTILITY SERVICES'],
        [MusicServicesPage, 'LAVALINK AUDIO CONSOLE'],
        [VoiceServicesPage, 'VOICEMASTER VC ENGINE'],
        [RiotServicesPage, 'RIOT GAMES TELEMETRY'],
        [EsportsServicesPage, 'ESPORTS TOURNAMENTS'],
        [AiServicesPage, 'NEURAL AI AGENT CONSOLE']
      ]) {
        const html = renderInShell(React.createElement(Page));
        expect(html).toContain(expected);
      }
    });
  });
});
