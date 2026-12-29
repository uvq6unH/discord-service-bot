import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import {
  cache as riotCache,
  apiKeyFingerprint,
  getAccountByRiotId,
  getSummonerByPuuid,
} from '../src/lolApi.js';
import {
  getTftSummonerByPuuid,
  getTftRankedInfo,
  getTftMatchHistory,
  getTftMatchDetail,
  formatTftRank,
  cleanTftApiName,
  normalizeCdragonPath,
} from '../src/tftApi.js';
import { handleTftProfile } from '../src/tftCommands.js';
import { formatRiotError } from '../src/riot/helpers.js';

function mockRiotHttps(handler) {
  return vi.spyOn(https, 'get').mockImplementation((options, cb) => {
    const host = options?.hostname || '';
    const path = options?.path || '';
    const headers = options?.headers || {};
    const apiKey = headers['X-Riot-Token'] || '';
    const req = new EventEmitter();
    req.setTimeout = vi.fn();
    req.destroy = vi.fn();

    queueMicrotask(() => {
      const result = handler({ host, path, apiKey });
      const res = new EventEmitter();
      res.statusCode = result.statusCode ?? 200;
      res.headers = result.headers ?? {};
      cb(res);
      const raw = typeof result.body === 'string' ? result.body : JSON.stringify(result.body);
      res.emit('data', Buffer.from(raw, 'utf8'));
      res.emit('end');
    });
    return req;
  });
}

describe('TFT Official Endpoints & Per-Key Cache Isolation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    riotCache.clear?.();
  });

  it('works end-to-end with an approved TFT-only key that gets 403 on all /lol/* routes', async () => {
    const tftKey = 'RGAPI-approved-tft-personal-key-001';
    const seenPaths = [];

    mockRiotHttps(({ host, path, apiKey }) => {
      seenPaths.push({ host, path });
      if (host === 'ddragon.leagueoflegends.com' && path.includes('versions.json')) {
        return { body: ['16.24.1', '16.23.1'] };
      }
      if (host === 'communitydragon.org' || host.endsWith('.communitydragon.org')) {
        return {
          body: {
            items: [],
            augments: [],
            sets: {
              18: {
                number: 18,
                traits: [
                  { apiName: 'DA_18_Elderwood', name: 'Thần Rừng', icon: 'assets/ux/traiticons/trait_icon_18_elderwood.tex' },
                ],
                champions: [
                  { apiName: 'TFT18_Ahri', name: 'Ahri', cost: 4, squareIcon: 'assets/characters/tft18_ahri/hud/tft18_ahri_square.tex' },
                ],
              },
            },
          },
        };
      }
      if (path.startsWith('/lol/')) {
        return { statusCode: 403, body: { status: { message: 'Forbidden', status_code: 403 } } };
      }
      if (apiKey !== tftKey) {
        return { statusCode: 403, body: { status: { message: 'Forbidden', status_code: 403 } } };
      }
      if (path.includes('/riot/account/v1/accounts/by-riot-id/')) {
        return { body: { puuid: 'puuid-tft-scoped', gameName: 'Player', tagLine: 'VN2' } };
      }
      if (path === '/tft/summoner/v1/summoners/by-puuid/puuid-tft-scoped') {
        return { body: { id: 'enc_sum_tft_1', puuid: 'puuid-tft-scoped', summonerLevel: 310, profileIconId: 23 } };
      }
      if (path === '/tft/league/v1/by-puuid/puuid-tft-scoped') {
        return {
          body: [
            { queueType: 'RANKED_TFT', tier: 'DIAMOND', rank: 'II', leaguePoints: 65, wins: 30, losses: 20 },
            { queueType: 'RANKED_TFT_TURBO', ratedTier: 'BLUE', ratedRating: 3250, wins: 12, losses: 6 },
            { queueType: 'RANKED_TFT_DOUBLE_UP', tier: 'EMERALD', rank: 'I', leaguePoints: 40, wins: 8, losses: 4 },
          ],
        };
      }
      if (path.startsWith('/tft/match/v1/matches/by-puuid/puuid-tft-scoped/ids')) {
        return { body: ['VN2_9001'] };
      }
      if (path === '/tft/match/v1/matches/VN2_9001') {
        return {
          body: {
            metadata: { match_id: 'VN2_9001' },
            info: {
              game_datetime: Date.now(),
              game_length: 1950,
              queue_id: 1100,
              participants: [
                {
                  puuid: 'puuid-tft-scoped',
                  placement: 1,
                  level: 9,
                  traits: [
                    { name: 'DA_18_Elderwood', num_units: 6, tier_current: 3 },
                    { name: 'DA_Emerald18', num_units: 2, tier_current: 1 },
                  ],
                  units: [
                    { character_id: 'TFT18_Ahri', tier: 2, itemNames: [] },
                  ],
                  augments: [],
                },
              ],
            },
          },
        };
      }
      return { statusCode: 404, body: { status: { message: 'Not found', status_code: 404 } } };
    });

    const editReply = vi.fn(async () => {});
    const mockSource = {
      deferred: false,
      replied: false,
      user: { id: 'u1' },
      deferReply: vi.fn(async () => { mockSource.deferred = true; }),
      editReply,
      reply: editReply,
      options: {
        getString: (name) => (name === 'summoner' ? 'Player#VN2' : name === 'region' ? 'vn2' : null),
      },
    };
    await handleTftProfile({
      source: mockSource,
      args: '',
      isInteraction: true,
      stateStore: { getLinkedTftAccount: vi.fn(async () => null) },
      guildId: 'g1',
      config: { tftApiKey: tftKey, riotApiKey: 'RGAPI-lol-other' },
      reply: vi.fn(),
    });

    expect(editReply).toHaveBeenCalledTimes(1);
    const replyPayload = editReply.mock.calls[0][0];
    expect(replyPayload.embeds).toHaveLength(1);
    const embedData = replyPayload.embeds[0].data;
    const serialized = JSON.stringify(embedData);
    expect(embedData.author.icon_url).toBe('https://ddragon.leagueoflegends.com/cdn/16.24.1/img/profileicon/23.png');
    expect(embedData.thumbnail.url).toBe('https://ddragon.leagueoflegends.com/cdn/16.24.1/img/profileicon/23.png');
    expect(serialized).toContain('DIAMOND II');
    expect(serialized).toContain('3250 điểm');
    expect(serialized).not.toContain('undefined LP');
    expect(serialized).toContain('Double Up');
    expect(serialized).toContain('Thần Rừng');
    expect(serialized).toContain('Emerald');
    expect(serialized).not.toContain('DA_18_');
    expect(serialized).toContain('Ahri');
    expect(serialized).toContain('100%');
    expect(serialized).toContain('🥇');
    expect(seenPaths.some((p) => p.path.startsWith('/lol/'))).toBe(false);
    expect(seenPaths.some((p) => p.path.startsWith('/tft/match/v1/'))).toBe(true);
  });

  it('cleans internal TFT IDs, formats Hyper Roll / Double Up ranks, and converts CDragon .tex icons to .png', () => {
    expect(cleanTftApiName('DA_18_Rapidfire')).toBe('Rapidfire');
    expect(cleanTftApiName('DA_Emerald18')).toBe('Emerald');
    expect(cleanTftApiName('TFT_Item_InfinityEdge')).toBe('Infinity Edge');

    expect(normalizeCdragonPath('assets/characters/tft18_ahri/hud/tft18_ahri_square.tex'))
      .toBe('https://raw.communitydragon.org/latest/game/assets/characters/tft18_ahri/hud/tft18_ahri_square.png');

    expect(formatTftRank({ queueType: 'RANKED_TFT_TURBO', ratedTier: 'ORANGE', ratedRating: 4400, wins: 20, losses: 5 }))
      .toContain('4400 điểm');
    expect(formatTftRank({ queueType: 'RANKED_TFT_DOUBLE_UP', tier: 'GOLD', rank: 'II', leaguePoints: 55, wins: 6, losses: 4 }))
      .toContain('Double Up');
  });

  it('falls back from /tft/league/v1/by-puuid to /tft/league/v1/entries/by-summoner when by-puuid returns 404', async () => {
    const tftKey = 'RGAPI-tft-key-summoner-fallback';
    mockRiotHttps(({ path }) => {
      if (path.startsWith('/lol/')) {
        return { statusCode: 403, body: { status: { status_code: 403 } } };
      }
      if (path.startsWith('/tft/league/v1/by-puuid/')) {
        return { statusCode: 404, body: { status: { status_code: 404 } } };
      }
      if (path === '/tft/league/v1/entries/by-summoner/sum_123') {
        return { body: [{ queueType: 'RANKED_TFT', tier: 'MASTER', rank: 'I', leaguePoints: 210, wins: 50, losses: 35 }] };
      }
      return { statusCode: 404, body: {} };
    });

    const entries = await getTftRankedInfo('puuid_1', 'vn2', tftKey, 'sum_123');
    expect(entries).toHaveLength(1);
    expect(entries[0].tier).toBe('MASTER');
  });

  it('isolates account/PUUID cache per API key so TFT key lookup cannot cause LoL HTTP 400 PUUID decrypt error', async () => {
    const tftKey = 'RGAPI-tft-key-A';
    const lolKey = 'RGAPI-lol-key-B';
    expect(apiKeyFingerprint(tftKey)).not.toBe(apiKeyFingerprint(lolKey));

    mockRiotHttps(({ path, apiKey }) => {
      if (path.includes('/riot/account/v1/accounts/by-riot-id/')) {
        return {
          body: {
            puuid: apiKey === tftKey ? 'PUUID_ENCRYPTED_FOR_TFT' : 'PUUID_ENCRYPTED_FOR_LOL',
            gameName: 'Faker',
            tagLine: 'VN2',
          },
        };
      }
      if (path.startsWith('/lol/summoner/v4/summoners/by-puuid/')) {
        if (apiKey !== lolKey || !path.endsWith('PUUID_ENCRYPTED_FOR_LOL')) {
          return {
            statusCode: 400,
            body: { status: { message: 'Bad Request - Exception decrypting PUUID', status_code: 400 } },
          };
        }
        return { body: { id: 'lol_sum_1', puuid: 'PUUID_ENCRYPTED_FOR_LOL', summonerLevel: 500, profileIconId: 7 } };
      }
      if (path.startsWith('/tft/summoner/v1/summoners/by-puuid/')) {
        if (apiKey !== tftKey || !path.endsWith('PUUID_ENCRYPTED_FOR_TFT')) {
          return { statusCode: 400, body: { status: { status_code: 400 } } };
        }
        return { body: { id: 'tft_sum_1', puuid: 'PUUID_ENCRYPTED_FOR_TFT', summonerLevel: 500, profileIconId: 7 } };
      }
      return { statusCode: 404, body: {} };
    });

    // Simulate user running /tft first (populates account cache for tftKey)
    const tftAcc = await getAccountByRiotId('Faker', 'VN2', 'vn2', tftKey);
    expect(tftAcc.puuid).toBe('PUUID_ENCRYPTED_FOR_TFT');
    const tftSum = await getTftSummonerByPuuid(tftAcc.puuid, 'vn2', tftKey);
    expect(tftSum.id).toBe('tft_sum_1');

    // Immediately run /lol with lolKey — must NOT reuse PUUID_ENCRYPTED_FOR_TFT!
    const lolAcc = await getAccountByRiotId('Faker', 'VN2', 'vn2', lolKey);
    expect(lolAcc.puuid).toBe('PUUID_ENCRYPTED_FOR_LOL');
    const lolSum = await getSummonerByPuuid(lolAcc.puuid, 'vn2', lolKey);
    expect(lolSum.id).toBe('lol_sum_1');
  });

  it('falls back cleanly to /lol/* endpoints when using a legacy LoL-only Dev key (403 on /tft/*)', async () => {
    const devKey = 'RGAPI-legacy-dev-key';
    mockRiotHttps(({ path }) => {
      if (path.startsWith('/tft/')) {
        return { statusCode: 403, body: { status: { status_code: 403 } } };
      }
      if (path === '/lol/summoner/v4/summoners/by-puuid/puuid_dev') {
        return { body: { id: 'dev_sum', puuid: 'puuid_dev', summonerLevel: 120, profileIconId: 1 } };
      }
      if (path === '/lol/league/v4/entries/by-puuid/puuid_dev') {
        return {
          body: [
            { queueType: 'RANKED_SOLO_5x5', tier: 'GOLD', rank: 'I', leaguePoints: 40, wins: 10, losses: 8 },
            { queueType: 'RANKED_TFT', tier: 'PLATINUM', rank: 'IV', leaguePoints: 10, wins: 12, losses: 11 },
          ],
        };
      }
      if (path.startsWith('/lol/match/v5/matches/by-puuid/puuid_dev/ids')) {
        return { body: ['VN2_555'] };
      }
      if (path === '/lol/match/v5/matches/VN2_555') {
        return { body: { metadata: { match_id: 'VN2_555' }, info: { queueId: 1100, participants: [] } } };
      }
      return { statusCode: 404, body: {} };
    });

    const sum = await getTftSummonerByPuuid('puuid_dev', 'vn2', devKey);
    expect(sum.id).toBe('dev_sum');
    const ranked = await getTftRankedInfo('puuid_dev', 'vn2', devKey, sum.id);
    expect(ranked).toHaveLength(1);
    expect(ranked[0].tier).toBe('PLATINUM');
    const history = await getTftMatchHistory('puuid_dev', 'vn2', devKey, 2);
    expect(history).toEqual(['VN2_555']);
    const detail = await getTftMatchDetail('VN2_555', 'vn2', devKey);
    expect(detail.info.queueId).toBe(1100);
  });

  it('formats Riot 401/403 and 400 PUUID decrypt errors helpfully', () => {
    expect(formatRiotError({ status: 401, message: 'HTTP 401' })).toContain('API Key không hợp lệ');
    expect(formatRiotError({ status: 403, body: '{"status":{"status_code":403}}', message: 'HTTP 403' })).toContain('API Key không hợp lệ');
    expect(formatRiotError({
      status: 400,
      body: '{"status":{"message":"Bad Request - Exception decrypting xyz","status_code":400}}',
      message: 'HTTP 400',
    })).toContain('PUUID không khớp');
  });
});
