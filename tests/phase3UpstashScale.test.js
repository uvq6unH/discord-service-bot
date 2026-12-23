import crypto from 'node:crypto';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { redactLogValue } from '../src/logger.js';
import { UpstashClient } from '../src/upstash.js';
import { StateStore } from '../src/stateStore.js';
import { ConfigStore, REGISTER_CONFIG_INDEX_LUA } from '../src/configStore.js';
import { fetchAnalytics } from '../src/routes/analyticsRoutes.js';
import { startEventQueueWorker } from '../src/bot/eventQueueWorker.js';
import { createServer } from '../src/server.js';

function createScanMockRedis() {
  const store = new Map();
  const sets = new Map();
  const zsets = new Map();
    const hashes = new Map();
    const lists = new Map();

    const redis = {
      store,
      sets,
      zsets,
      hashes,
      lists,
      hgetall: vi.fn(async (k) => hashes.get(k) ?? []),
    get: vi.fn(async (k) => (store.has(k) ? store.get(k) : null)),
    mget: vi.fn(async (...keys) => keys.map((k) => (store.has(k) ? store.get(k) : null))),
    set: vi.fn(async (k, v) => {
      store.set(k, String(v));
      return 'OK';
    }),
    del: vi.fn(async (k) => {
      store.delete(k);
      sets.delete(k);
      zsets.delete(k);
      lists.delete(k);
      return 1;
    }),
    ttl: vi.fn(async () => 60),
    expire: vi.fn(async () => 1),
    eval: vi.fn(async () => 1),
    keys: vi.fn(async () => {
      throw new Error('KEYS should not be called when SCAN is available');
    }),
    scan: vi.fn(async (cursor, opts = {}) => {
      const pattern = String(opts.match || '*');
      const regex = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
      const allKeys = Array.from(store.keys()).filter((k) => regex.test(k));
      const idx = Number(cursor) || 0;
      const chunk = allKeys.slice(idx, idx + 2);
      const next = idx + 2 < allKeys.length ? String(idx + 2) : '0';
      return [next, chunk];
    }),
    smembers: vi.fn(async (k) => Array.from(sets.get(k) ?? [])),
    scard: vi.fn(async (k) => (sets.get(k) ? sets.get(k).size : 0)),
    sadd: vi.fn(async (k, ...members) => {
      if (!sets.has(k)) sets.set(k, new Set());
      const s = sets.get(k);
      for (const m of members) s.add(String(m));
      return members.length;
    }),
    zadd: vi.fn(async (k, score, member) => {
      if (!zsets.has(k)) zsets.set(k, new Map());
      zsets.get(k).set(String(member), Number(score));
      return 1;
    }),
    zrevrange: vi.fn(async (k, start, stop, withScores = false) => {
      const m = zsets.get(k);
      if (!m || m.size === 0) return [];
      const sorted = Array.from(m.entries()).sort((a, b) => b[1] - a[1]);
      const slice = sorted.slice(start, stop + 1);
      if (!withScores) return slice.map(([member]) => member);
      const flat = [];
      for (const [member, score] of slice) flat.push(member, String(score));
      return flat;
    }),
    lpop: vi.fn(async (k) => {
      const list = lists.get(k);
      if (!list || !list.length) return null;
      return list.shift();
    }),
    rpush: vi.fn(async (k, v) => {
      if (!lists.has(k)) lists.set(k, []);
      lists.get(k).push(v);
      return lists.get(k).length;
    }),
    lpush: vi.fn(async (k, v) => {
      if (!lists.has(k)) lists.set(k, []);
      lists.get(k).unshift(v);
      return lists.get(k).length;
    }),
    ltrim: vi.fn(async () => 'OK'),
    pipeline: vi.fn(async (cmds) => {
      const results = [];
      for (const [cmd, ...args] of cmds) {
        const name = String(cmd).toLowerCase();
        if (name === 'sadd') results.push({ result: await redis.sadd(...args) });
        else if (name === 'zadd') results.push({ result: await redis.zadd(...args) });
        else if (name === 'set') results.push({ result: await redis.set(...args) });
        else if (name === 'get') results.push({ result: await redis.get(...args) });
        else if (name === 'zrevrange') {
          const [key, start, stop, flag] = args;
          const withScores = String(flag || '').toUpperCase() === 'WITHSCORES';
          results.push({ result: await redis.zrevrange(key, Number(start), Number(stop), withScores) });
        }
        else results.push({ result: null });
      }
      return results;
    }),
  };

  return redis;
}

describe('Phase 2 Review Polish & Phase 3.1 Upstash Scale', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('P2 polish: redactLogValue preserves shared sibling objects while still flagging real cycles', () => {
    const shared = { name: 'alpha', apiKey: 'secret-value' };
    const result = redactLogValue({ before: shared, after: shared });
    expect(result.before).toEqual({ name: 'alpha', apiKey: '[REDACTED]' });
    expect(result.after).toEqual({ name: 'alpha', apiKey: '[REDACTED]' });

    const cyclic = { label: 'root' };
    cyclic.self = cyclic;
    const cyclicRes = redactLogValue(cyclic);
    expect(cyclicRes.label).toBe('root');
    expect(cyclicRes.self).toBe('[Circular]');
  });

  it('P2 polish: eventQueueWorker handles invalidate_config and catches late rejections after 45s timeout', async () => {
    vi.useFakeTimers();
    const unhandled = [];
    const onUnhandled = (err) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);

    const redis = createScanMockRedis();
    redis.lists.set('event_queue', [
      JSON.stringify({ type: 'invalidate_config', guildId: '111111111111111111' }),
      JSON.stringify({ type: 'sync_commands', guildId: '222222222222222222' }),
    ]);

    let rejectLateSync;
    const configStore = {
      invalidate: vi.fn(),
      getGuildConfig: vi.fn(async (gId) => {
        if (gId === '222222222222222222') {
          return new Promise((_, reject) => {
            rejectLateSync = reject;
          });
        }
        return {};
      }),
    };
    const client = { guilds: { cache: new Map() }, syncGuildCommands: vi.fn() };
    const stopWorker = startEventQueueWorker(client, configStore, redis);

    // Flush first job (invalidate_config)
    await vi.advanceTimersByTimeAsync(10);
    expect(configStore.invalidate).toHaveBeenCalledWith('111111111111111111');

    // Trigger 45s timeout on second job
    await vi.advanceTimersByTimeAsync(46_000);
    expect(typeof rejectLateSync).toBe('function');

    // Reject late promise after timeout won the race
    rejectLateSync(new Error('Late sync failure after timeout'));
    await vi.advanceTimersByTimeAsync(20);
    stopWorker();
    await vi.advanceTimersByTimeAsync(16_000);

    process.off('unhandledRejection', onUnhandled);
    expect(unhandled).toHaveLength(0);
    expect(redis.rpush).toHaveBeenCalledWith('event_queue', expect.stringContaining('"_retries":1'));
  });

  it('UpstashClient.scanKeys paginates cursors and deduplicates keys', async () => {
    const client = new UpstashClient('https://example.upstash.io', 'token');
    const scanSpy = vi.spyOn(client, 'scan')
      .mockResolvedValueOnce(['10', ['k1', 'k2']])
      .mockResolvedValueOnce(['0', ['k2', 'k3']]);

    const keys = await client.scanKeys('{guild:*}:economy:*', { count: 50 });
    expect(scanSpy).toHaveBeenCalledTimes(2);
    expect(keys).toEqual(['k1', 'k2', 'k3']);
  });

  it('StateStore uses SCAN (never KEYS) in purgeStaleGameSessions and runEconomyOpsGarbageCollection', async () => {
    const redis = createScanMockRedis();
    redis.store.set('{guild:g1}:economy:u1', JSON.stringify({ silver: 100, gold: 0, diamond: 0, _ops: {} }));
    redis.store.set('{guild:g1}:game_tx:op1', JSON.stringify({ opId: 'op1', state: 'COMPLETED', createdAt: Date.now() }));
    const store = new StateStore(null, redis);

    await store.purgeStaleGameSessions();
    await store.runEconomyOpsGarbageCollection();

    expect(redis.scan).toHaveBeenCalled();
    expect(redis.keys).not.toHaveBeenCalled();
  });

  it('addXp writes levels:_zset + cooldown cache pre-filter, getLeaderboard uses ZREVRANGE & lazy backfill, and getRankedUserCount uses SCARD', async () => {
    const redis = createScanMockRedis();
    const store = new StateStore(null, redis);

    const first = await store.addXp('g1', 'u1', 50);
    expect(first.changed).toBe(true);
    expect(redis.sets.get('{guild:g1}:levels:_members')?.has('u1')).toBe(true);
    expect(redis.zsets.get('{guild:g1}:levels:_zset')?.get('u1')).toBe(50);

    // Repeat within 60s hits in-memory cooldown pre-filter with 0 Redis calls
    redis.get.mockClear();
    redis.pipeline.mockClear();
    const second = await store.addXp('g1', 'u1', 50);
    expect(second.changed).toBe(false);
    expect(redis.get).not.toHaveBeenCalled();
    expect(redis.pipeline).not.toHaveBeenCalled();

    // First getLeaderboard backfills and sets _zset_ready = '1'
    const backfilledFirst = await store.getLeaderboard('g1', 5);
    expect(backfilledFirst[0].userId).toBe('u1');
    expect(backfilledFirst[0].xp).toBe(50);
    expect(redis.store.get('{guild:g1}:levels:_zset_ready')).toBe('1');

    // Subsequent getLeaderboard uses 1-RTT pipeline(GET ready, ZREVRANGE) + MGET with 0 smembers calls
    redis.smembers.mockClear();
    redis.mget.mockClear();
    redis.pipeline.mockClear();
    const top = await store.getLeaderboard('g1', 5);
    expect(redis.smembers).not.toHaveBeenCalled();
    expect(redis.pipeline).toHaveBeenCalledTimes(1);
    expect(redis.zrevrange).toHaveBeenCalledWith('{guild:g1}:levels:_zset', 0, 4, true);
    expect(redis.mget).toHaveBeenCalledTimes(1);
    expect(top[0].userId).toBe('u1');
    expect(top[0].xp).toBe(50);

    // Clearing zset AND ready marker triggers lazy backfill again
    redis.zsets.delete('{guild:g1}:levels:_zset');
    redis.store.delete('{guild:g1}:levels:_zset_ready');
    const backfilled = await store.getLeaderboard('g1', 5);
    expect(backfilled[0].userId).toBe('u1');
    expect(redis.zsets.get('{guild:g1}:levels:_zset')?.get('u1')).toBe(50);
    expect(redis.store.get('{guild:g1}:levels:_zset_ready')).toBe('1');

    // getRankedUserCount uses SCARD
    expect(await store.getRankedUserCount('g1')).toBe(1);
    expect(redis.scard).toHaveBeenCalledWith('{guild:g1}:levels:_members');
  });

  it('prevents Partial-ZSET shadowing when addXp runs before first getLeaderboard backfill', async () => {
    const redis = createScanMockRedis();
    const store = new StateStore(null, redis);

    // Seed legacy guild members in levels:_members without levels:_zset or _zset_ready
    await redis.sadd('{guild:g_mig}:levels:_members', 'u1', 'u2');
    redis.store.set('{guild:g_mig}:levels:u1', JSON.stringify({ xp: 500, level: 2, lastMessageAt: 0 }));
    redis.store.set('{guild:g_mig}:levels:u2', JSON.stringify({ xp: 300, level: 1, lastMessageAt: 0 }));

    // New user sends a message -> creates partial ZSET containing ONLY u3
    await store.addXp('g_mig', 'u3', 15);
    expect(redis.zsets.get('{guild:g_mig}:levels:_zset')?.size).toBe(1);
    expect(redis.store.has('{guild:g_mig}:levels:_zset_ready')).toBe(false);

    // First leaderboard read must backfill u1/u2 and return all 3 in descending XP order
    const firstBoard = await store.getLeaderboard('g_mig', 10);
    expect(firstBoard.map((e) => [e.userId, e.xp])).toEqual([
      ['u1', 500],
      ['u2', 300],
      ['u3', 15],
    ]);
    expect(redis.store.get('{guild:g_mig}:levels:_zset_ready')).toBe('1');
    expect(redis.zsets.get('{guild:g_mig}:levels:_zset')?.get('u1')).toBe(500);
    expect(redis.zsets.get('{guild:g_mig}:levels:_zset')?.get('u2')).toBe(300);

    // Subsequent read hits ZSET fast-path with 0 smembers calls
    redis.smembers.mockClear();
    const cachedBoard = await store.getLeaderboard('g_mig', 10);
    expect(redis.smembers).not.toHaveBeenCalled();
    expect(cachedBoard.map((e) => [e.userId, e.xp])).toEqual([
      ['u1', 500],
      ['u2', 300],
      ['u3', 15],
    ]);
  });

  it('ConfigStore._saveGuild registers guildId atomically via REGISTER_CONFIG_INDEX_LUA without lock fallback', async () => {
    const redis = createScanMockRedis();
    redis.store.set('config:_index', JSON.stringify(['100000000000000001']));
    redis.eval = vi.fn(async (script, _numKeys, key, guildId) => {
      expect(script).toBe(REGISTER_CONFIG_INDEX_LUA);
      const current = JSON.parse(redis.store.get(key) || '[]');
      if (!current.includes(guildId)) current.push(guildId);
      const encoded = JSON.stringify(current);
      redis.store.set(key, encoded);
      return encoded;
    });

    const cfgStore = new ConfigStore(null, redis);
    await cfgStore.ready;
    cfgStore.cache['200000000000000002'] = { prefix: '!' };
    await cfgStore._saveGuild('200000000000000002');

    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(JSON.parse(redis.store.get('config:_index'))).toEqual([
      '100000000000000001',
      '200000000000000002',
    ]);
    expect(cfgStore._knownIndexIds.has('200000000000000002')).toBe(true);
  });

  it('getEconomyLeaderboard & getQuizLeaderboard batch via MGET; Duolingo leaderboard is read-only', async () => {
    const redis = createScanMockRedis();
    for (const id of ['u1', 'u2', 'u3']) {
      redis.store.set(`{guild:g1}:economy:${id}`, JSON.stringify({ silver: Number(id.slice(1)) * 100, gold: 0, diamond: 0 }));
      redis.store.set(`quiz:points:g1:${id}`, String(Number(id.slice(1)) * 10));
      redis.store.set(`duolingo:stats:g1:${id}`, JSON.stringify({ xp: Number(id.slice(1)) * 20, streak: 5, lastActiveDate: '2020-01-01' }));
    }
    await redis.sadd('{guild:g1}:economy:_members', 'u1', 'u2', 'u3');
    await redis.sadd('guild:g1:quiz:_members', 'u1', 'u2', 'u3');
    await redis.sadd('guild:g1:duolingo:_members', 'u1', 'u2', 'u3');

    const store = new StateStore(null, redis);
    redis.get.mockClear();
    redis.mget.mockClear();
    redis.pipeline.mockClear();

    const ecoTop = await store.getEconomyLeaderboard('g1', 'silver', 2);
    expect(ecoTop.map((e) => e.userId)).toEqual(['u3', 'u2']);
    expect(redis.mget).toHaveBeenCalledTimes(1);

    const quizTop = await store.getQuizLeaderboard('g1', 2);
    expect(quizTop.map((e) => e.userId)).toEqual(['u3', 'u2']);

    const duoTop = await store.getDuolingoLeaderboard('g1', 2, 0);
    expect(duoTop.map((e) => e.userId)).toEqual(['u3', 'u2']);
    expect(duoTop[0].streak).toBe(0);
    expect(redis.pipeline).not.toHaveBeenCalled();

    // Expired streak already 0 does not write back
    redis.store.set('duolingo:stats:g1:u0', JSON.stringify({ xp: 10, streak: 0, lastActiveDate: '2020-01-01' }));
    await store.getDuolingoStats('g1', 'u0', 0);
    expect(redis.pipeline).not.toHaveBeenCalled();
  });

  it('ConfigStore.load sets _cacheTimestamps, honors 60s TTL, and refreshes config+secrets in 1 MGET', async () => {
    const prevKey = process.env.CONFIG_ENCRYPTION_KEY;
    process.env.CONFIG_ENCRYPTION_KEY = 'test-config-encryption-key-32-chars-minimum!';
    try {
      const redis = createScanMockRedis();
      redis.store.set('config:_index', JSON.stringify(['111111111111111111']));
      redis.store.set('config:guild:111111111111111111', JSON.stringify({ prefix: '?', configVersion: 2 }));

      const cfgStore = new ConfigStore(null, redis);
      await cfgStore.ready;
      redis.get.mockClear();
      redis.mget.mockClear();

      // Immediate read after load() uses populated _cacheTimestamps (0 Redis calls)
      const cached = await cfgStore.getGuildConfig('111111111111111111');
      expect(cached.prefix).toBe('?');
      expect(redis.get).not.toHaveBeenCalled();
      expect(redis.mget).not.toHaveBeenCalled();

      // After 30s (under 60s TTL) still cached
      cfgStore._cacheTimestamps.set('111111111111111111', Date.now() - 30_000);
      await cfgStore.getGuildConfig('111111111111111111');
      expect(redis.mget).not.toHaveBeenCalled();

      // Fresh refresh batches config + secrets into 1 MGET
      await cfgStore.getGuildConfig('111111111111111111', { fresh: true });
      expect(redis.mget).toHaveBeenCalledTimes(1);
      expect(redis.mget).toHaveBeenCalledWith(
        'config:guild:111111111111111111',
        'config:secrets:111111111111111111'
      );
    } finally {
      if (prevKey === undefined) delete process.env.CONFIG_ENCRYPTION_KEY;
      else process.env.CONFIG_ENCRYPTION_KEY = prevKey;
    }
  });

  it('fetchAnalytics caches and deduplicates concurrent calls when cacheTtlMs > 0 and does not cache failures', async () => {
    const mockRedis = {
      pipeline: vi.fn(async (cmds) => cmds.map(() => ({ result: [] }))),
    };
    const [a, b] = await Promise.all([
      fetchAnalytics('g_cache', '7d', mockRedis, null, { cacheTtlMs: 30_000 }),
      fetchAnalytics('g_cache', '7d', mockRedis, null, { cacheTtlMs: 30_000 }),
    ]);
    expect(mockRedis.pipeline).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);

    await fetchAnalytics('g_cache', '7d', mockRedis, null, { cacheTtlMs: 30_000 });
    expect(mockRedis.pipeline).toHaveBeenCalledTimes(1);

    const failingRedis = {
      pipeline: vi.fn()
        .mockRejectedValueOnce(new Error('transient boom'))
        .mockResolvedValueOnce(Array(29).fill({ result: [] })),
    };
    await expect(fetchAnalytics('g_err', '7d', failingRedis, null, { cacheTtlMs: 30_000 })).rejects.toThrow('transient boom');
    const recovered = await fetchAnalytics('g_err', '7d', failingRedis, null, { cacheTtlMs: 30_000 });
    expect(recovered.summary.commandsExecuted.value).toBe(0);
    expect(failingRedis.pipeline).toHaveBeenCalledTimes(2);
  });

  it('/api/state uses getRankedUserCount and /api/guilds batches guild_cache + lifecycle via mget', async () => {
    const saved = {
      SESSION_SECRET: process.env.SESSION_SECRET,
      DISCORD_CLIENT_ID: process.env.DISCORD_CLIENT_ID,
      DISCORD_CLIENT_SECRET: process.env.DISCORD_CLIENT_SECRET,
      DISCORD_REDIRECT_URI: process.env.DISCORD_REDIRECT_URI,
      ALLOW_DEV_AUTH: process.env.ALLOW_DEV_AUTH,
    };
    const secret = 'phase3-test-session-secret-at-least-32-characters!';
    process.env.SESSION_SECRET = secret;
    process.env.DISCORD_CLIENT_ID = '111111111111111111';
    process.env.DISCORD_CLIENT_SECRET = 'phase3_client_secret';
    process.env.DISCORD_REDIRECT_URI = 'http://localhost/auth/callback';
    delete process.env.ALLOW_DEV_AUTH;

    const redis = createScanMockRedis();
    const sessionId = 'sess_phase3_batch';
    redis.store.set(
      `sess:${sessionId}`,
      JSON.stringify({
        cookie: { originalMaxAge: 86_400_000, expires: new Date(Date.now() + 86_400_000).toISOString(), httpOnly: true, path: '/' },
        user: { id: 'u_batch', username: 'BatchAdmin', accessToken: 'tok_batch', expiresAt: Date.now() + 3_600_000 },
        csrfToken: 'csrf_phase3_token',
      })
    );
    redis.hashes.set('auth:guilds:u_batch', [
      'data', JSON.stringify([
        { id: '100000000000000001', name: 'Guild One', owner: true, permissions: '8' },
        { id: '100000000000000002', name: 'Guild Two', owner: true, permissions: '8' },
      ]),
      'version', '1',
      'fetchedAt', String(Date.now()),
    ]);
    redis.store.set('guild_cache:100000000000000001', JSON.stringify({ name: 'Guild One Cached', iconURL: null }));
    redis.store.set('guild:lifecycle:100000000000000002', JSON.stringify({ botPresent: false, reason: 'kicked' }));

    const sig = crypto.createHmac('sha256', secret).update(sessionId).digest('base64').replace(/=+$/, '');
    const cookie = `dsession=s%3A${sessionId}.${sig}`;

    const configStore = {
      listGuildIds: vi.fn(async () => ['100000000000000001']),
      getGuildConfig: vi.fn(async () => ({ archived: false })),
      ready: Promise.resolve(),
    };
    const stateStore = {
      _useRedis: true,
      _k: { ticketCounter: (id) => `{guild:${id}}:tickets:nextNumber` },
      _rGet: vi.fn(async () => '7'),
      getRankedUserCount: vi.fn(async () => 42),
      getLeaderboard: vi.fn(async () => {
        throw new Error('Should not call getLeaderboard(10000) for /api/state');
      }),
    };

    const app = createServer({ configStore, stateStore, redis });
    const server = app.listen(0);
    const { port } = server.address();
    try {
      const stateRes = await fetch(`http://127.0.0.1:${port}/api/state?guildId=100000000000000001`, {
        headers: { Cookie: cookie },
      });
      expect(stateRes.status).toBe(200);
      const stateBody = await stateRes.json();
      expect(stateBody).toEqual({ warnings: 0, rankedUsers: 42, nextTicketNumber: 7 });
      expect(stateStore.getRankedUserCount).toHaveBeenCalledWith('100000000000000001');
      expect(stateStore.getLeaderboard).not.toHaveBeenCalled();

      redis.mget.mockClear();
      redis.get.mockClear();
      const guildsRes = await fetch(`http://127.0.0.1:${port}/api/guilds`, {
        headers: { Cookie: cookie },
      });
      expect(guildsRes.status).toBe(200);
      const guildsBody = await guildsRes.json();
      const g1 = guildsBody.guilds.find((g) => g.id === '100000000000000001');
      const g2 = guildsBody.guilds.find((g) => g.id === '100000000000000002');
      expect(g1).toMatchObject({ name: 'Guild One Cached', botPresent: true, presence: 'present', configured: true });
      expect(g2).toMatchObject({ name: 'Guild Two', botPresent: false, presence: 'absent', configured: false });
      expect(redis.mget).toHaveBeenCalledWith('guild_cache:100000000000000001', 'guild_cache:100000000000000002');
      expect(redis.mget).toHaveBeenCalledWith('guild:lifecycle:100000000000000002');
    } finally {
      server.close();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
