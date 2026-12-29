import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  activeQuizSessions,
  QUIZ_SESSION_TTL_MS,
  pruneExpiredQuizSessions,
  cleanupQuizTempDir,
  _resetQuizSessionsForTest,
} from '../src/bot/lolQuiz.js';
import {
  fetchRawLeagueEvents,
  getEsportsSchedule,
  getDailyMatchesForLeagues,
  getRecentCompletedMatchesForLeagues,
  _clearEsportsCacheForTest,
} from '../src/esportsApi.js';
import {
  cache as lolCache,
  parseOpggChampionBuildText,
  getChampionItemBuild,
} from '../src/lolApi.js';
import {
  GUILD_CACHE_MEMBER_CHUNK_SIZE,
  writeMemberChunksToRedis,
} from '../src/bot.js';
import { getLavalinkHealthStatus } from '../src/bot/music/lavalink.js';
import { createServer } from '../src/server.js';
import { ConfigStore } from '../src/configStore.js';
import { collectRedisBackupSnapshot } from '../scripts/backup-redis.mjs';

function makeMockRedis() {
  const store = new Map();
  const lists = new Map();
  const hashes = new Map();
  return {
    store,
    hashes,
    get: vi.fn(async (key) => store.get(key) ?? null),
    hgetall: vi.fn(async (key) => {
      const entry = hashes.get(key);
      if (!entry) return [];
      return Object.entries(entry).flat();
    }),
    eval: vi.fn(async () => 1),
    mget: vi.fn(async (...keys) => keys.map((k) => store.get(k) ?? null)),
    set: vi.fn(async (key, val) => {
      store.set(key, typeof val === 'string' ? val : JSON.stringify(val));
      return 'OK';
    }),
    del: vi.fn(async (...keys) => {
      let deleted = 0;
      for (const k of keys) {
        if (store.delete(k) || lists.delete(k)) deleted += 1;
      }
      return deleted;
    }),
    expire: vi.fn(async () => 1),
    incr: vi.fn(async () => 1),
    ttl: vi.fn(async () => 45),
    dbsize: vi.fn(async () => store.size),
    info: vi.fn(async () => 'total_commands_processed:10\ntotal_data_size:1024\n'),
    keys: vi.fn(async (pattern) => {
      const regex = new RegExp('^' + String(pattern).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
      return [...store.keys()].filter((k) => regex.test(k));
    }),
    lrange: vi.fn(async () => []),
    lpop: vi.fn(async () => null),
    rpush: vi.fn(async () => 1),
    lpush: vi.fn(async () => 1),
    ltrim: vi.fn(async () => 'OK'),
    smembers: vi.fn(async () => []),
    sadd: vi.fn(async () => 1),
    srem: vi.fn(async () => 1),
  };
}

describe('Wave 3 Scalability & Security Fixes', () => {
  let tempDir;

  beforeEach(async () => {
    _resetQuizSessionsForTest();
    _clearEsportsCacheForTest();
    lolCache.clear();
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wave3-quiz-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    _resetQuizSessionsForTest();
    _clearEsportsCacheForTest();
    lolCache.clear();
    if (tempDir) {
      await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => null);
    }
  });

  describe('AUD-17: lolQuiz session TTL and temp PNG cleanup', () => {
    it('exports a 30-minute default quiz session TTL', () => {
      expect(QUIZ_SESSION_TTL_MS).toBe(30 * 60 * 1000);
    });

    it('prunes expired quiz sessions and unlinks their temp PNG files while keeping active sessions', async () => {
      const staleGrid = path.join(tempDir, 'connections_ch1.png');
      const activeBanner = path.join(tempDir, 'build_ch2.png');
      await fs.promises.writeFile(staleGrid, Buffer.from('png-stale'));
      await fs.promises.writeFile(activeBanner, Buffer.from('png-active'));

      const now = 2_000_000_000;
      activeQuizSessions.set('ch1:u1', {
        status: 'active',
        createdAt: now - QUIZ_SESSION_TTL_MS - 10_000,
        lastActivityAt: now - QUIZ_SESSION_TTL_MS - 1_000,
        connectionsGame: { gridPath: staleGrid },
      });
      activeQuizSessions.set('ch2:u2', {
        status: 'active',
        createdAt: now - 10_000,
        lastActivityAt: now - 1_000,
        buildGame: { bannerPath: activeBanner },
      });

      const pruned = pruneExpiredQuizSessions(now, QUIZ_SESSION_TTL_MS);
      expect(pruned).toBe(1);
      expect(activeQuizSessions.has('ch1:u1')).toBe(false);
      expect(activeQuizSessions.has('ch2:u2')).toBe(true);

      // Give fire-and-forget unlink microtask a tick to finish
      await new Promise((r) => setTimeout(r, 25));
      expect(fs.existsSync(staleGrid)).toBe(false);
      expect(fs.existsSync(activeBanner)).toBe(true);
    });

    it('cleanupQuizTempDir removes only stale .png files older than maxAgeMs and preserves non-png / fresh files', async () => {
      const oldPng = path.join(tempDir, 'connections_old.png');
      const freshPng = path.join(tempDir, 'build_fresh.png');
      const keepTxt = path.join(tempDir, 'readme.txt');

      await fs.promises.writeFile(oldPng, Buffer.from('old'));
      await fs.promises.writeFile(freshPng, Buffer.from('fresh'));
      await fs.promises.writeFile(keepTxt, 'keep');

      const oldTime = new Date(Date.now() - QUIZ_SESSION_TTL_MS - 60_000);
      await fs.promises.utimes(oldPng, oldTime, oldTime);

      const removed = await cleanupQuizTempDir(tempDir, QUIZ_SESSION_TTL_MS);
      expect(removed).toBe(1);
      expect(fs.existsSync(oldPng)).toBe(false);
      expect(fs.existsSync(freshPng)).toBe(true);
      expect(fs.existsSync(keepTxt)).toBe(true);
    });

    it('cleanupQuizTempDir with maxAgeMs=0 clears all orphaned .png files on boot cleanly', async () => {
      const bootPng = path.join(tempDir, 'connections_orphan.png');
      await fs.promises.writeFile(bootPng, Buffer.from('orphan'));

      const removed = await cleanupQuizTempDir(tempDir, 0);
      expect(removed).toBe(1);
      expect(fs.existsSync(bootPng)).toBe(false);

      // Missing directory returns 0 without throwing
      const missingCount = await cleanupQuizTempDir(path.join(tempDir, 'nonexistent'), 0);
      expect(missingCount).toBe(0);
    });
  });

  describe('AUD-18: esportsApi shared raw schedule cache & lolApi OP.GG fallback', () => {
    it('deduplicates concurrent fetches and shares raw 10m cache across schedule/daily/recent endpoints', async () => {
      const nowIso = new Date().toISOString();
      const recentCompletedIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      const samplePayload = JSON.stringify({
        data: {
          schedule: {
            events: [
              {
                id: 'm-live',
                state: 'inProgress',
                startTime: nowIso,
                blockName: 'Week 1',
                match: {
                  strategy: { type: 'bestOf', count: 3 },
                  teams: [
                    { name: 'T1', code: 'T1', result: { gameWins: 1 } },
                    { name: 'Gen.G', code: 'GEN', result: { gameWins: 0 } },
                  ],
                },
              },
              {
                id: 'm-done',
                state: 'completed',
                startTime: recentCompletedIso,
                blockName: 'Week 1',
                match: {
                  strategy: { type: 'bestOf', count: 3 },
                  teams: [
                    { name: 'HLE', code: 'HLE', result: { gameWins: 2, outcome: 'win' } },
                    { name: 'DK', code: 'DK', result: { gameWins: 0, outcome: 'loss' } },
                  ],
                },
              },
            ],
          },
        },
      });

      const getSpy = vi.spyOn(https, 'get').mockImplementation((_url, _opts, cb) => {
        const req = new EventEmitter();
        req.setTimeout = () => {};
        req.destroy = () => {};
        const res = new EventEmitter();
        res.statusCode = 200;
        setImmediate(() => {
          cb(res);
          res.emit('data', samplePayload);
          res.emit('end');
        });
        return req;
      });

      // Concurrent calls across different consumers should hit https.get only once
      const prevKey = process.env.ESPORTS_API_KEY;
      process.env.ESPORTS_API_KEY = 'test-esports-key';
      try {
        const [sched, daily, recent, rawAgain] = await Promise.all([
          getEsportsSchedule('lck'),
          getDailyMatchesForLeagues(['lck']),
          getRecentCompletedMatchesForLeagues(['lck'], 48),
          fetchRawLeagueEvents('lck'),
        ]);

        expect(getSpy).toHaveBeenCalledTimes(1);
        expect(getSpy.mock.calls[0][1]?.headers?.['x-api-key']).toBe('test-esports-key');
        expect(sched.matches).toHaveLength(2);
        expect(daily).toHaveLength(1);
        expect(recent).toHaveLength(1);
        expect(rawAgain).toHaveLength(2);
      } finally {
        if (prevKey === undefined) delete process.env.ESPORTS_API_KEY;
        else process.env.ESPORTS_API_KEY = prevKey;
      }
    });

    it('rejects fetchRawLeagueEvents and degrades getEsportsSchedule gracefully when ESPORTS_API_KEY is unset', async () => {
      const prevKey = process.env.ESPORTS_API_KEY;
      delete process.env.ESPORTS_API_KEY;
      const getSpy = vi.spyOn(https, 'get');
      try {
        await expect(fetchRawLeagueEvents('lck')).rejects.toThrow(/ESPORTS_API_KEY is not configured/);
        const sched = await getEsportsSchedule('lck');
        expect(sched.matches).toEqual([]);
        expect(getSpy).not.toHaveBeenCalled();
      } finally {
        if (prevKey === undefined) delete process.env.ESPORTS_API_KEY;
        else process.env.ESPORTS_API_KEY = prevKey;
      }
    });

    it('parseOpggChampionBuildText tolerates parentheses inside item names and throws on invalid payloads', () => {
      const text = [
        'class LolGetChampionAnalysis',
        'LolGetChampionAnalysis((([1056],["Doran\'s Ring (Starter)"]),([3020],["Sorcerer\'s Shoes"]),([3157,3089],["Zhonya\'s Hourglass (Active)","Rabadon\'s Deathcap"]),([[3116],["Rylai\'s Crystal Scepter"],0,0,0.42]),([[3135],["Void Staff"],0,0,0.31]),([[4645],["Shadowflame"],0,0,0.28])))',
      ].join('\n');

      const build = parseOpggChampionBuildText(text);
      expect(build.starter_items.names).toEqual(["Doran's Ring (Starter)"]);
      expect(build.core_items.ids).toEqual([3157, 3089]);
      expect(build.fourth_items[0]).toMatchObject({
        ids: [3116],
        name: "Rylai's Crystal Scepter",
        pick_rate: 0.42,
      });

      expect(() => parseOpggChampionBuildText('not-valid-opgg-format')).toThrow();
    });

    it('getChampionItemBuild returns safe empty fallback instead of throwing on OP.GG HTTP/network failure', async () => {
      vi.spyOn(https, 'request').mockImplementation((_opts, cb) => {
        const req = new EventEmitter();
        req.setTimeout = () => {};
        req.destroy = () => {};
        req.write = () => {};
        req.end = () => {
          const res = new EventEmitter();
          res.statusCode = 502;
          setImmediate(() => {
            cb(res);
            res.emit('data', Buffer.from('Bad Gateway'));
            res.emit('end');
          });
        };
        return req;
      });

      const fallback = await getChampionItemBuild('Ahri', 'mid');
      expect(fallback.unavailable).toBe(true);
      expect(fallback.starter_items).toEqual({ ids: [], names: [] });
      expect(fallback.boots).toEqual({ ids: [], names: [] });
      expect(fallback.core_items).toEqual({ ids: [], names: [] });
      expect(fallback.fourth_items).toEqual([]);
      expect(fallback.fifth_items).toEqual([]);
      expect(fallback.last_items).toEqual([]);
    });
  });

  describe('AUD-16, Lavalink health, and Redis backup CLI', () => {
    it('chunks guild members into 500-item slices, deletes legacy key, and cleans excess chunks when shrinking', async () => {
      expect(GUILD_CACHE_MEMBER_CHUNK_SIZE).toBe(500);
      const redis = makeMockRedis();
      await redis.set('guild_cache:g1:members', JSON.stringify([{ id: 'legacy' }]));

      const bigList = Array.from({ length: 1250 }, (_, i) => ({
        id: `u_${i}`,
        username: `user_${i}`,
        displayName: `User ${String(i).padStart(4, '0')}`,
        avatar: null,
        joinedAt: '2026-01-01T00:00:00.000Z',
      }));

      const res1 = await writeMemberChunksToRedis(redis, 'g1', bigList);
      expect(res1.chunks).toBe(3);
      expect(res1.total).toBe(1250);
      expect(redis.store.has('guild_cache:g1:members')).toBe(false);
      expect(JSON.parse(redis.store.get('guild_cache:g1:members:meta')).chunks).toBe(3);
      expect(JSON.parse(redis.store.get('guild_cache:g1:members:p:0'))).toHaveLength(500);
      expect(JSON.parse(redis.store.get('guild_cache:g1:members:p:1'))).toHaveLength(500);
      expect(JSON.parse(redis.store.get('guild_cache:g1:members:p:2'))).toHaveLength(250);

      // Shrink to 200 members => only 1 chunk needed; p:1 and p:2 must be deleted
      const smallList = bigList.slice(0, 200);
      const res2 = await writeMemberChunksToRedis(redis, 'g1', smallList);
      expect(res2.chunks).toBe(1);
      expect(redis.store.has('guild_cache:g1:members:p:0')).toBe(true);
      expect(redis.store.has('guild_cache:g1:members:p:1')).toBe(false);
      expect(redis.store.has('guild_cache:g1:members:p:2')).toBe(false);
    });

    it('GET /api/members reads chunked member cache transparently and falls back to legacy :members', async () => {
      const prevSecret = process.env.SESSION_SECRET;
      const prevAdmin = process.env.ADMIN_USER_IDS;
      const prevClientId = process.env.DISCORD_CLIENT_ID;
      const prevClientSecret = process.env.DISCORD_CLIENT_SECRET;
      const prevRedirectUri = process.env.DISCORD_REDIRECT_URI;
      const prevAllowDevAuth = process.env.ALLOW_DEV_AUTH;
      const prevUpstashEmail = process.env.UPSTASH_EMAIL;
      const prevUpstashApiKey = process.env.UPSTASH_API_KEY;
      const prevUptimeRobotKey = process.env.UPTIMEROBOT_API_KEY;

      process.env.SESSION_SECRET = 'test-session-secret-wave3-1234567890';
      process.env.ADMIN_USER_IDS = 'u_admin';
      process.env.DISCORD_CLIENT_ID = '123456789012345678';
      process.env.DISCORD_CLIENT_SECRET = 'test-client-secret-wave3';
      process.env.DISCORD_REDIRECT_URI = 'http://127.0.0.1/auth/callback';
      delete process.env.ALLOW_DEV_AUTH;
      delete process.env.UPSTASH_EMAIL;
      delete process.env.UPSTASH_API_KEY;
      delete process.env.UPTIMEROBOT_API_KEY;

      const redis = makeMockRedis();
      const configStore = new ConfigStore(null, redis);

      const app = createServer({
        configStore,
        stateStore: {
          getGuildCounters: async () => [],
          getAllStats: async () => ({ commandsToday: 0 }),
        },
        redis,
      });

      const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });

      try {
        const { port } = server.address();
        const baseUrl = `http://127.0.0.1:${port}`;
        const sig = crypto
          .createHmac('sha256', process.env.SESSION_SECRET)
          .update('sess_wave3')
          .digest('base64')
          .replace(/=+$/, '');
        const cookie = `dsession=s%3Asess_wave3.${sig}`;

        const testGuildId = '111111111111111101';
        await redis.set('sess:sess_wave3', JSON.stringify({
          cookie: {
            originalMaxAge: 604800000,
            expires: new Date(Date.now() + 604800000).toISOString(),
            httpOnly: true,
            path: '/',
          },
          user: {
            id: 'u_admin',
            username: 'Admin',
            avatar: null,
            accessToken: 'tok',
            expiresAt: Date.now() + 3600000,
          },
        }));
        redis.hashes.set('auth:guilds:u_admin', {
          data: JSON.stringify([{ id: testGuildId, owner: true, permissions: '8' }]),
          version: '1',
          fetchedAt: String(Date.now()),
        });

        const members = Array.from({ length: 620 }, (_, i) => ({
          id: `m_${i}`,
          username: i === 550 ? 'special_target' : `user_${i}`,
          displayName: i === 550 ? 'Special Target' : `User ${i}`,
          avatar: null,
          joinedAt: `2026-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
        }));
        await writeMemberChunksToRedis(redis, testGuildId, members);
        await redis.set(`guild_cache:${testGuildId}`, JSON.stringify({ name: 'Test Guild', updatedAt: new Date().toISOString() }));
        await redis.set('heartbeat:bot', JSON.stringify({
          ts: new Date().toISOString(),
          ready: true,
          uptimeS: 100,
          uptime: 100_000,
          ping: 22,
          guilds: 1,
          tag: 'Bot#0001',
          lavalink: { initialized: true, totalNodes: 1, connectedNodes: 1, nodes: [{ id: 'main', connected: true }] },
        }));

        const resChunked = await fetch(`${baseUrl}/api/members?guildId=${testGuildId}&search=special_target`, {
          headers: { Cookie: cookie },
        });
        expect(resChunked.status).toBe(200);
        const bodyChunked = await resChunked.json();
        expect(bodyChunked.total).toBe(1);
        expect(bodyChunked.members[0].id).toBe('m_550');

        const statusRes = await fetch(`${baseUrl}/api/status`, { headers: { Cookie: cookie } });
        const statusBody = await statusRes.json();
        expect(statusBody.lavalink).toEqual({
          initialized: true,
          totalNodes: 1,
          connectedNodes: 1,
          nodes: [{ id: 'main', connected: true }],
        });

        // Legacy fallback when chunked meta is removed
        await redis.del(
          `guild_cache:${testGuildId}:members:meta`,
          `guild_cache:${testGuildId}:members:p:0`,
          `guild_cache:${testGuildId}:members:p:1`
        );
        await redis.set(`guild_cache:${testGuildId}:members`, JSON.stringify([
          { id: 'leg1', username: 'legacy_user', displayName: 'Legacy User', avatar: null, joinedAt: '2026-01-01T00:00:00.000Z' },
        ]));

        const resLegacy = await fetch(`${baseUrl}/api/members?guildId=${testGuildId}`, {
          headers: { Cookie: cookie },
        });
        expect(resLegacy.status).toBe(200);
        const bodyLegacy = await resLegacy.json();
        expect(bodyLegacy.total).toBe(1);
        expect(bodyLegacy.members[0].id).toBe('leg1');
      } finally {
        app.locals.stopBackgroundTasks?.();
        await new Promise((resolve) => {
          server.close(resolve);
          server.closeAllConnections?.();
        });
        if (prevSecret === undefined) delete process.env.SESSION_SECRET;
        else process.env.SESSION_SECRET = prevSecret;
        if (prevAdmin === undefined) delete process.env.ADMIN_USER_IDS;
        else process.env.ADMIN_USER_IDS = prevAdmin;
        if (prevClientId === undefined) delete process.env.DISCORD_CLIENT_ID;
        else process.env.DISCORD_CLIENT_ID = prevClientId;
        if (prevClientSecret === undefined) delete process.env.DISCORD_CLIENT_SECRET;
        else process.env.DISCORD_CLIENT_SECRET = prevClientSecret;
        if (prevRedirectUri === undefined) delete process.env.DISCORD_REDIRECT_URI;
        else process.env.DISCORD_REDIRECT_URI = prevRedirectUri;
        if (prevAllowDevAuth === undefined) delete process.env.ALLOW_DEV_AUTH;
        else process.env.ALLOW_DEV_AUTH = prevAllowDevAuth;
        if (prevUpstashEmail === undefined) delete process.env.UPSTASH_EMAIL;
        else process.env.UPSTASH_EMAIL = prevUpstashEmail;
        if (prevUpstashApiKey === undefined) delete process.env.UPSTASH_API_KEY;
        else process.env.UPSTASH_API_KEY = prevUpstashApiKey;
        if (prevUptimeRobotKey === undefined) delete process.env.UPTIMEROBOT_API_KEY;
        else process.env.UPTIMEROBOT_API_KEY = prevUptimeRobotKey;
      }
    });

    it('getLavalinkHealthStatus returns uninitialized state safely when manager is absent', () => {
      expect(getLavalinkHealthStatus()).toEqual({
        initialized: false,
        totalNodes: 0,
        connectedNodes: 0,
        nodes: [],
      });
    });

    it('collectRedisBackupSnapshot exports critical keys and redacts config:secrets:* by default', async () => {
      const redis = makeMockRedis();
      await redis.set('config:guild:g1', JSON.stringify({ prefix: '!' }));
      await redis.set('config:secrets:g1', JSON.stringify({ cipher: 'enc_blob_abc' }));
      await redis.set('{guild:g1}:economy:u1', JSON.stringify({ silver: 250 }));
      await redis.set('sess:temp123', JSON.stringify({ ignore: true }));

      const redacted = await collectRedisBackupSnapshot(redis);
      expect(redacted.redactedSecrets).toBe(true);
      expect(redacted.redactedCount).toBe(1);
      expect(redacted.keys['config:guild:g1']).toEqual({ prefix: '!' });
      expect(redacted.keys['config:secrets:g1']).toBe('[REDACTED_ENCRYPTED_SECRET]');
      expect(redacted.keys['{guild:g1}:economy:u1']).toEqual({ silver: 250 });
      expect(redacted.keys['sess:temp123']).toBeUndefined();

      const unredacted = await collectRedisBackupSnapshot(redis, { includeEncryptedSecrets: true });
      expect(unredacted.redactedSecrets).toBe(false);
      expect(unredacted.redactedCount).toBe(0);
      expect(unredacted.keys['config:secrets:g1']).toEqual({ cipher: 'enc_blob_abc' });
    });
  });
});
