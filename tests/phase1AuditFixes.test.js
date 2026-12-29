import crypto from 'node:crypto';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { createCsrfProtection } from '../src/csrf.js';
import {
  validateAutomatableRole,
  hasDangerousRolePermissions,
  markBotOwnedChannel,
  isBotOwnedChannel,
  BOT_OWNED_CHANNELS_KEY,
} from '../src/roleSafety.js';
import { createGuildService, HARD_TTL_SEC } from '../src/guildService.js';
import { UpstashClient } from '../src/upstash.js';
import { StateStore } from '../src/stateStore.js';
import {
  DEBIT_LUA,
  ADJUST_LUA,
  TRANSFER_LUA,
  RECONCILE_NEW_KEY_LUA,
} from '../src/storage/economyLuaScripts.js';
import {
  MAX_BLACKJACK_PLAYERS,
  createShoe,
  drawCard,
  handleBlackjackButton,
  handlePokerButton,
  buildPokerPayload,
  blackjackSessions,
  pokerSessions,
} from '../src/bot/games.js';
import {
  ConfigStore,
  encryptGuildSecrets,
  decryptGuildSecrets,
} from '../src/configStore.js';
import { collectRedisBackupSnapshot, ALWAYS_EXCLUDED_PREFIXES } from '../scripts/backup-redis.mjs';
import { restoreRedisBackupSnapshot } from '../scripts/restore-redis.mjs';
import {
  isChannelRenameBudgetExhausted,
  recordChannelRenameAttempt,
  deleteCounterChannel,
} from '../src/bot/services/countersEngine.js';
import {
  resolveLavalinkMode,
  normalizePublicNodeCandidate,
  isPublicIpAddress,
  resolveAndValidatePublicHost,
  probeLavalinkNode,
} from '../src/bot/music/lavalink.js';
import { defaultConfig } from '../src/configDefaults.js';

function makeFullMockRedis() {
  const store = new Map();
  const types = new Map();
  const ttls = new Map();

  const redis = {
    store,
    types,
    ttls,
    get: vi.fn(async (k) => (types.get(k) === 'string' || !types.has(k) ? (store.get(k) ?? null) : (() => { throw new Error('WRONGTYPE'); })())),
    set: vi.fn(async (k, v, ...opts) => {
      if (opts.includes('NX') && store.has(k)) return null;
      store.set(k, String(v));
      types.set(k, 'string');
      const exIdx = opts.indexOf('EX');
      if (exIdx >= 0 && opts[exIdx + 1] !== undefined) {
        ttls.set(k, Number(opts[exIdx + 1]));
      }
      return 'OK';
    }),
    del: vi.fn(async (k) => {
      const existed = store.delete(k) ? 1 : 0;
      types.delete(k);
      ttls.delete(k);
      return existed;
    }),
    expire: vi.fn(async (k, sec) => {
      if (!store.has(k)) return 0;
      ttls.set(k, Number(sec));
      return 1;
    }),
    ttl: vi.fn(async (k) => (store.has(k) ? (ttls.get(k) ?? -1) : -2)),
    type: vi.fn(async (k) => (store.has(k) ? (types.get(k) ?? 'string') : 'none')),
    keys: vi.fn(async (pattern) => {
      const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      const re = new RegExp(`^${escaped}$`);
      return [...store.keys()].filter((k) => re.test(k));
    }),
    scan: vi.fn(async (_cursor, { match = '*' } = {}) => {
      const matched = await redis.keys(match);
      return ['0', matched];
    }),
    sadd: vi.fn(async (k, ...members) => {
      let s = store.get(k);
      if (!(s instanceof Set)) {
        s = new Set();
        store.set(k, s);
        types.set(k, 'set');
      }
      members.forEach((m) => s.add(String(m)));
      return members.length;
    }),
    srem: vi.fn(async (k, ...members) => {
      const s = store.get(k);
      if (!(s instanceof Set)) return 0;
      let removed = 0;
      members.forEach((m) => { if (s.delete(String(m))) removed += 1; });
      return removed;
    }),
    sismember: vi.fn(async (k, m) => {
      const s = store.get(k);
      return s instanceof Set && s.has(String(m)) ? 1 : 0;
    }),
    smembers: vi.fn(async (k) => {
      const s = store.get(k);
      return s instanceof Set ? [...s] : [];
    }),
    hset: vi.fn(async (k, field, val) => {
      let h = store.get(k);
      if (!(h instanceof Map)) {
        h = new Map();
        store.set(k, h);
        types.set(k, 'hash');
      }
      h.set(String(field), String(val));
      return 1;
    }),
    hgetall: vi.fn(async (k) => {
      const h = store.get(k);
      if (!(h instanceof Map)) return [];
      const out = [];
      for (const [f, v] of h.entries()) out.push(f, v);
      return out;
    }),
    rpush: vi.fn(async (k, ...vals) => {
      let arr = store.get(k);
      if (!Array.isArray(arr)) {
        arr = [];
        store.set(k, arr);
        types.set(k, 'list');
      }
      vals.forEach((v) => arr.push(String(v)));
      return arr.length;
    }),
    lrange: vi.fn(async (k, start, stop) => {
      const arr = store.get(k);
      if (!Array.isArray(arr)) return [];
      const end = stop === -1 ? arr.length : stop + 1;
      return arr.slice(start, end);
    }),
    zadd: vi.fn(async (k, ...args) => {
      let z = store.get(k);
      if (!(z instanceof Map)) {
        z = new Map();
        store.set(k, z);
        types.set(k, 'zset');
      }
      for (let i = 0; i + 1 < args.length; i += 2) {
        z.set(String(args[i + 1]), Number(args[i]));
      }
      return Math.floor(args.length / 2);
    }),
    zrange: vi.fn(async (k, start, stop, withScores = false) => {
      const z = store.get(k);
      if (!(z instanceof Map)) return [];
      const sorted = [...z.entries()].sort((a, b) => a[1] - b[1]);
      const end = stop === -1 ? sorted.length : stop + 1;
      const slice = sorted.slice(start, end);
      if (!withScores) return slice.map(([m]) => m);
      return slice.flatMap(([m, s]) => [m, String(s)]);
    }),
    eval: vi.fn(async (script, keyCount = 0, ...args) => {
      if (typeof script === 'string' && script.includes('redis.call("del"') && keyCount >= 1) {
        const [key, expectedToken] = args;
        if (store.get(key) === expectedToken) {
          store.delete(key);
          types.delete(key);
          return 1;
        }
        return 0;
      }
      return 1;
    }),
    pipeline: vi.fn(async (cmds) => cmds.map(() => ({ result: 'OK' }))),
  };

  return redis;
}

describe('Phase 1 Audit Fixes — Regression & Security Suite', () => {
  afterEach(() => {
    blackjackSessions.clear();
    pokerSessions.clear();
    vi.restoreAllMocks();
  });

  // ── P1.1 ────────────────────────────────────────────────────────────────────
  describe('P1.1 — CSRF passive validation', () => {
    it('does not mutate req.session on unauthenticated POST /api/* returning 403', () => {
      const csrf = createCsrfProtection();
      const session = {};
      const req = {
        method: 'POST',
        baseUrl: '/api',
        path: '/nonexistent',
        session,
        get: () => undefined,
        body: {},
      };
      let statusCode = null;
      let body = null;
      const res = {
        status: (c) => { statusCode = c; return res; },
        json: (b) => { body = b; return res; },
      };
      const next = vi.fn();

      csrf.validate(req, res, next);
      expect(statusCode).toBe(403);
      expect(body).toEqual({ error: 'Invalid or missing CSRF token.' });
      expect(session.csrfToken).toBeUndefined();
      expect(next).not.toHaveBeenCalled();
    });

    it('does not bypass CSRF for /api/auth/* routes', () => {
      const csrf = createCsrfProtection();
      const req = {
        method: 'POST',
        baseUrl: '/api',
        path: '/auth/something',
        session: {},
        get: () => undefined,
        body: {},
      };
      let statusCode = null;
      const res = {
        status: (c) => { statusCode = c; return res; },
        json: () => res,
      };
      const next = vi.fn();

      csrf.validate(req, res, next);
      expect(statusCode).toBe(403);
      expect(next).not.toHaveBeenCalled();
    });
  });

  // ── P1.2 ────────────────────────────────────────────────────────────────────
  describe('P1.2 — Role safety, bot-owned channel guard & OAuth freshness', () => {
    it('rejects roles with dangerous permissions, managed, @everyone, or >= bot top position', () => {
      expect(hasDangerousRolePermissions(PermissionFlagsBits.Administrator)).toBe(true);
      expect(hasDangerousRolePermissions(PermissionFlagsBits.ManageRoles)).toBe(true);
      expect(hasDangerousRolePermissions(PermissionFlagsBits.BanMembers)).toBe(true);
      expect(hasDangerousRolePermissions(PermissionFlagsBits.SendMessages)).toBe(false);

      expect(validateAutomatableRole({ id: 'g1', permissions: 0n, position: 1 }, { guildId: 'g1', botTopPosition: 10 }).reason).toBe('EVERYONE_ROLE');
      expect(validateAutomatableRole({ id: 'r1', managed: true, permissions: 0n, position: 1 }, { guildId: 'g1', botTopPosition: 10 }).reason).toBe('MANAGED_ROLE');
      expect(validateAutomatableRole({ id: 'r1', managed: false, permissions: 0n, position: 10 }, { guildId: 'g1', botTopPosition: 10 }).reason).toBe('ROLE_HIERARCHY');
      expect(validateAutomatableRole({ id: 'r1', managed: false, permissions: String(PermissionFlagsBits.Administrator), position: 1 }, { guildId: 'g1', botTopPosition: 10 }).reason).toBe('DANGEROUS_PERMISSIONS');
      expect(validateAutomatableRole({ id: 'r1', managed: false, permissions: String(PermissionFlagsBits.SendMessages), position: 1 }, { guildId: 'g1', botTopPosition: 10 }).ok).toBe(true);
    });

    it('refuses to delete arbitrary non-bot-owned channel in deleteCounterChannel', async () => {
      const redis = makeFullMockRedis();
      await markBotOwnedChannel(redis, 'g1', 'ch_counter');
      expect(await isBotOwnedChannel(redis, 'g1', 'ch_counter')).toBe(true);
      expect(redis.store.get(BOT_OWNED_CHANNELS_KEY('g1')).has('ch_counter')).toBe(true);

      const adminTextCh = { id: 'ch_admin', type: ChannelType.GuildText, parentId: 'cat_other', delete: vi.fn(async () => {}) };
      const counterCh = { id: 'ch_counter', type: ChannelType.GuildVoice, parentId: 'cat_stats', delete: vi.fn(async () => {}) };
      const guild = {
        id: 'g1',
        channels: {
          cache: new Map([['ch_admin', adminTextCh], ['ch_counter', counterCh]]),
          fetch: vi.fn(async (id) => (id === 'ch_admin' ? adminTextCh : id === 'ch_counter' ? counterCh : null)),
        },
      };

      const resDenied = await deleteCounterChannel(guild, 'ch_admin', null, redis);
      expect(resDenied.deletedChannel).toBe(false);
      expect(adminTextCh.delete).not.toHaveBeenCalled();

      const resAllowed = await deleteCounterChannel(guild, 'ch_counter', null, redis);
      expect(resAllowed.deletedChannel).toBe(true);
      expect(counterCh.delete).toHaveBeenCalledTimes(1);
    });

    it('uses <= 5 minute HARD_TTL_SEC and supports syncRevalidate + 401 cache invalidation', async () => {
      expect(HARD_TTL_SEC).toBeLessThanOrEqual(300);

      const redis = makeFullMockRedis();
      redis.eval = vi.fn(async (script, _kc, key, ...args) => {
        if (script.includes('hset')) {
          const [version, data, ttl, fetchedAt] = args;
          await redis.hset(key, 'version', version);
          await redis.hset(key, 'data', data);
          await redis.hset(key, 'fetchedAt', fetchedAt);
          await redis.expire(key, ttl);
          return 1;
        }
        return 1;
      });
      const service = createGuildService(redis);
      // Seed a soft-expired cached guild entry (45s old)
      await redis.hset('auth:guilds:u1', 'version', '1');
      await redis.hset('auth:guilds:u1', 'data', JSON.stringify([{ id: 'g1', permissions: '8' }]));
      await redis.hset('auth:guilds:u1', 'fetchedAt', String(Date.now() - 45_000));

      const origFetch = globalThis.fetch;
      try {
        globalThis.fetch = vi.fn(async () => new Response('Unauthorized', { status: 401 }));
        const res = await service.fetchAndCacheUserGuilds('u1', 'revoked_tok', { syncRevalidate: true });
        expect(res.status).toBe('unauthorized');
        expect(redis.store.has('auth:guilds:u1')).toBe(false);
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  // ── P1.3 ────────────────────────────────────────────────────────────────────
  describe('P1.3 — UpstashClient retry safety, Lua hardening & Gambling exploits', () => {
    it('does NOT auto-retry non-idempotent commands (EVAL, INCR, SET NX) on network failure, but DOES retry GET', async () => {
      const origFetch = globalThis.fetch;
      const client = new UpstashClient('https://fake.upstash.io', 'tok');
      try {
        let evalCalls = 0;
        globalThis.fetch = vi.fn(async () => {
          evalCalls += 1;
          throw new Error('network timeout');
        });
        await expect(client.eval('return 1', 0)).rejects.toThrow('network timeout');
        expect(evalCalls).toBe(1);

        let incrCalls = 0;
        globalThis.fetch = vi.fn(async () => {
          incrCalls += 1;
          throw new Error('network timeout');
        });
        await expect(client.incr('counter')).rejects.toThrow('network timeout');
        expect(incrCalls).toBe(1);

        let setNxCalls = 0;
        globalThis.fetch = vi.fn(async () => {
          setNxCalls += 1;
          throw new Error('network timeout');
        });
        await expect(client.set('lock:x', '1', 'EX', '5', 'NX')).rejects.toThrow('network timeout');
        expect(setNxCalls).toBe(1);

        let getCalls = 0;
        globalThis.fetch = vi.fn(async () => {
          getCalls += 1;
          if (getCalls === 1) throw new Error('transient');
          return new Response(JSON.stringify({ result: 'ok' }), { status: 200 });
        });
        expect(await client.get('some:key')).toBe('ok');
        expect(getCalls).toBe(2);
      } finally {
        globalThis.fetch = origFetch;
      }
    });

    it('fails closed on ambiguous Lua timeout in tryDebitBalance instead of falling back to lock', async () => {
      const redis = makeFullMockRedis();
      redis.eval = vi.fn(async () => {
        throw new Error('AbortError: request timed out after commit');
      });
      const store = new StateStore(null, { redis });
      await store.ready;

      await expect(store.tryDebitBalance('g1', 'u1', 'silver', 50)).rejects.toThrow(/timed out/);
      expect(redis.pipeline).not.toHaveBeenCalled();
    });

    it('Lua scripts enforce KEYS[1]==KEYS[2] guard, opId idempotency & atomic reconcile', () => {
      expect(TRANSFER_LUA).toContain('if KEYS[1] == KEYS[2] then');
      expect(DEBIT_LUA).toContain("'debit:' .. opId");
      expect(ADJUST_LUA).toContain("'adj:' .. opId");
      expect(RECONCILE_NEW_KEY_LUA).toContain('alreadyReconciled');
    });

    it('Blackjack uses 6-deck shoe, caps at 6 players, blocks surrender after split/hit/double, and Poker removes cancel refund', async () => {
      const shoe = createShoe(6);
      expect(shoe).toHaveLength(312);
      expect(MAX_BLACKJACK_PLAYERS).toBe(6);

      // drawCard auto-refills empty deck without returning undefined
      const emptyDeck = [];
      const drawn = drawCard(emptyDeck);
      expect(drawn?.rank).toBeDefined();
      expect(drawn?.suit).toBeDefined();
      expect(emptyDeck.length).toBe(311);

      // Blackjack surrender blocked after hitting (3 cards)
      const sessionId = 'bj_msg_test';
      const session = {
        guildId: 'g_bj',
        messageId: sessionId,
        currency: 'silver',
        bet: 100,
        deck: createShoe(1),
        dealer: [{ rank: '9', suit: '♦' }, { rank: '7', suit: '♣' }],
        players: [{
          userId: 'u1',
          username: 'Alice',
          hands: [{
            cards: [{ rank: '5', suit: '♠' }, { rank: '6', suit: '♥' }, { rank: '2', suit: '♣' }],
            bet: 100,
            done: false,
            didDouble: false,
          }],
          activeHandIndex: 0,
        }],
        activePlayerIndex: 0,
        status: 'active',
        createdAt: Date.now(),
      };
      blackjackSessions.set(sessionId, session);
      const reply = vi.fn(async () => null);
      await handleBlackjackButton({
        customId: 'bj:surrender',
        guild: { id: 'g_bj' },
        message: { id: sessionId },
        user: { id: 'u1' },
        reply,
        update: vi.fn(),
      }, { client: {}, config: { ...defaultConfig, economyEnabled: true } });
      expect(reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
      expect(session.status).toBe('active');

      // Poker UI omits cancel button and legacy vp:cancel forfeits (payout = 0)
      const pokerPayload = buildPokerPayload(defaultConfig, {
        userId: 'u1',
        currency: 'silver',
        bet: 100,
        hand: createShoe(1).slice(0, 5),
        held: new Set(),
        status: 'active',
      });
      const buttonIds = pokerPayload.components.flatMap((row) => row.components.map((c) => c.data.custom_id));
      expect(buttonIds.some((id) => String(id).startsWith('vp:cancel'))).toBe(false);

      const mockStore = {
        markGameSessionSettlement: vi.fn(async () => {}),
        getBalance: vi.fn(async () => ({ silver: 900, gold: 0, diamond: 0 })),
        deleteGameSession: vi.fn(async () => {}),
      };
      pokerSessions.set('vp_msg_test', {
        guildId: 'g_vp',
        messageId: 'vp_msg_test',
        userId: 'u1',
        currency: 'silver',
        bet: 100,
        deck: [],
        hand: createShoe(1).slice(0, 5),
        held: new Set(),
        status: 'active',
        createdAt: Date.now(),
      });
      await handlePokerButton({
        customId: 'vp:cancel:u1',
        guild: { id: 'g_vp' },
        message: { id: 'vp_msg_test' },
        user: { id: 'u1' },
        reply: vi.fn(),
        update: vi.fn(),
      }, { client: { stateStore: mockStore }, config: { ...defaultConfig, economyEnabled: true } });
      expect(mockStore.markGameSessionSettlement).toHaveBeenCalledWith(
        'g_vp', 'poker', 'vp_msg_test', 'SETTLED_LOSS', expect.objectContaining({ totalPayout: 0 })
      );
    });
  });

  // ── P1.4 ────────────────────────────────────────────────────────────────────
  describe('P1.4 — v2 AES-GCM AAD binding, clear API key & redacted 409 conflict', () => {
    it('binds v2 ciphertext to guildId via AAD and prevents cross-guild substitution', () => {
      const key = crypto.createHash('sha256').update('test_key_32_bytes_secret').digest();
      const ct = encryptGuildSecrets({ riotApiKey: 'RGAPI-secret-A' }, key, 'guild_A');
      expect(ct).toMatch(/^v2:/);
      expect(decryptGuildSecrets(ct, key, 'guild_A')?.riotApiKey).toBe('RGAPI-secret-A');
      expect(decryptGuildSecrets(ct, key, 'guild_B')).toBeNull();
    });

    it('clears API keys with null / clearRiotApiKey and redacts secrets from 409 conflict errors', async () => {
      const prevKey = process.env.CONFIG_ENCRYPTION_KEY;
      const prevRiot = process.env.RIOT_API_KEY;
      process.env.CONFIG_ENCRYPTION_KEY = 'shared_test_key_for_config_store_aad';
      delete process.env.RIOT_API_KEY;
      try {
        const redis = makeFullMockRedis();
        const store = new ConfigStore(null, redis);
        await store.ready;

        const saved = await store.updateGuildConfig('g_sec', { riotApiKey: 'RGAPI-1234' });
        expect(saved.riotApiKey).toBe('RGAPI-1234');

        // 409 conflict must NOT include plaintext riotApiKey
        await expect(
          store.updateGuildConfig('g_sec', { prefix: '!' }, { expectedVersion: 999 })
        ).rejects.toSatisfy((err) => {
          return err.code === 'CONFIG_VERSION_CONFLICT' && err.serverConfig?.riotApiKey === undefined;
        });

        // Explicit clear via clearRiotApiKey removes secret from Redis
        const cleared = await store.updateGuildConfig('g_sec', { clearRiotApiKey: true });
        expect(cleared.riotApiKey).toBe('');
        expect(redis.store.has('config:secrets:g_sec')).toBe(false);
      } finally {
        if (prevKey === undefined) delete process.env.CONFIG_ENCRYPTION_KEY;
        else process.env.CONFIG_ENCRYPTION_KEY = prevKey;
        if (prevRiot === undefined) delete process.env.RIOT_API_KEY;
        else process.env.RIOT_API_KEY = prevRiot;
      }
    });
  });

  // ── P1.5 ────────────────────────────────────────────────────────────────────
  describe('P1.5 — Redis backup & restore round-trip (SCAN, TYPE, TTL, sess exclusion)', () => {
    it('exports and restores string, set, hash, list, zset with TTL and ALWAYS excludes sess:* even under --all', async () => {
      const src = makeFullMockRedis();
      await src.set('config:guild:g1', JSON.stringify({ prefix: '!' }));
      await src.set('config:secrets:g1', 'v2:cipher');
      await src.set('{guild:g1}:levels:u1', JSON.stringify({ xp: 120, level: 2 }));
      await src.set('{guild:g1}:warnings:u1', JSON.stringify([{ reason: 'spam' }]));
      await src.set('{guild:g1}:lolAccount:u1', JSON.stringify({ riotId: 'Faker#KR1' }));
      await src.set('quiz:points:g1:u1', '45');
      await src.set('duolingo:u1', JSON.stringify({ streak: 7 }));
      await src.set('reminder:img:g1:img1', 'base64data');
      await src.sadd('{guild:g1}:economy:_members', 'u1', 'u2');
      await src.hset('duolingo:stats:g1', 'u1', '10');
      await src.rpush('guild:g1:audit_logs', JSON.stringify({ action: 'TEST' }));
      await src.zadd('{guild:g1}:economy:rank', 100, 'u1', 250, 'u2');
      await src.sadd('bot:owned_channels:g1', 'ch_owned_1');
      await src.expire('quiz:points:g1:u1', 3600);
      // Sensitive & transient ephemeral keys must NEVER be exported even when allKeys=true
      await src.set('sess:abc', JSON.stringify({ accessToken: 'discord_secret' }));
      await src.set('oauth:state:xyz', JSON.stringify({ state: 'secret' }));
      await src.set('{guild:g1}:lock:migrate:u1', 'tok');
      await src.set('rename_budget:channel:c1', '[1,2]');

      const snapshot = await collectRedisBackupSnapshot(src, { allKeys: true });
      expect(snapshot.version).toBe(2);
      expect(snapshot.redactedSecrets).toBe(true);
      expect(snapshot.keys['config:secrets:g1']).toBe('[REDACTED_ENCRYPTED_SECRET]');
      expect(snapshot.keys['{guild:g1}:levels:u1']).toEqual({ xp: 120, level: 2 });
      expect(snapshot.keys['{guild:g1}:economy:_members']).toEqual(['u1', 'u2']);
      expect(snapshot.keys['bot:owned_channels:g1']).toEqual(['ch_owned_1']);
      expect(snapshot.types['bot:owned_channels:g1']).toBe('set');
      expect(snapshot.keys['{guild:g1}:lock:migrate:u1']).toBeUndefined();
      expect(snapshot.keys['rename_budget:channel:c1']).toBeUndefined();
      expect(snapshot.types['{guild:g1}:economy:_members']).toBe('set');
      expect(snapshot.types['duolingo:stats:g1']).toBe('hash');
      expect(snapshot.types['guild:g1:audit_logs']).toBe('list');
      expect(snapshot.types['{guild:g1}:economy:rank']).toBe('zset');
      expect(snapshot.ttls['quiz:points:g1:u1']).toBe(3600);
      for (const prefix of ALWAYS_EXCLUDED_PREFIXES) {
        expect(Object.keys(snapshot.keys).some((k) => k.startsWith(prefix))).toBe(false);
      }
      expect(snapshot.excludedSensitiveCount).toBeGreaterThanOrEqual(4);

      // Restore into a clean Redis instance
      const dst = makeFullMockRedis();
      const restored = await restoreRedisBackupSnapshot(dst, {
        ...snapshot,
        keys: { ...snapshot.keys, 'sess:injected': 'should_skip' },
      });
      expect(restored.skippedRedacted).toBe(1);
      expect(restored.skippedExcluded).toBe(1);
      expect(dst.store.has('sess:injected')).toBe(false);
      expect(dst.store.has('config:secrets:g1')).toBe(false);
      expect(JSON.parse(dst.store.get('{guild:g1}:levels:u1'))).toEqual({ xp: 120, level: 2 });
      expect([...dst.store.get('{guild:g1}:economy:_members')].sort()).toEqual(['u1', 'u2']);
      expect([...dst.store.get('bot:owned_channels:g1')]).toEqual(['ch_owned_1']);
      expect(dst.store.get('duolingo:stats:g1').get('u1')).toBe('10');
      expect(dst.store.get('guild:g1:audit_logs')).toHaveLength(1);
      expect(dst.store.get('{guild:g1}:economy:rank').get('u2')).toBe(250);
      expect(dst.ttls.get('quiz:points:g1:u1')).toBe(3600);
    });
  });

  // ── P1.6 ────────────────────────────────────────────────────────────────────
  describe('P1.6 — Counters proactive 2-renames/10-min budget', () => {
    it('exhausts budget after 2 renames inside 10-minute window', async () => {
      const redis = makeFullMockRedis();
      const chId = 'ch_budget_1';
      const t0 = Date.now();
      expect(await isChannelRenameBudgetExhausted(chId, redis, t0)).toBe(false);
      await recordChannelRenameAttempt(chId, redis, t0);
      expect(await isChannelRenameBudgetExhausted(chId, redis, t0 + 1000)).toBe(false);
      await recordChannelRenameAttempt(chId, redis, t0 + 2000);
      expect(await isChannelRenameBudgetExhausted(chId, redis, t0 + 3000)).toBe(true);
      // After 10 minutes + 1s, window clears
      expect(await isChannelRenameBudgetExhausted(chId, redis, t0 + 10 * 60_000 + 5000)).toBe(false);
    });
  });

  // ── P1.7 ────────────────────────────────────────────────────────────────────
  describe('P1.7 — Lavalink TLS-only public nodes & DNS SSRF protection', () => {
    it('keeps auto_public default while rejecting insecure public nodes and private DNS targets', async () => {
      expect(resolveLavalinkMode({})).toBe('auto_public');
      expect(normalizePublicNodeCandidate({ host: 'lava.example.com', port: 80, password: 'pw', secure: false, version: 'v4' })).toBeNull();
      expect(normalizePublicNodeCandidate({ host: 'lava.example.com', port: 443, password: 'pw', secure: true, version: 'v4' })?.secure).toBe(true);

      expect(isPublicIpAddress('8.8.8.8')).toBe(true);
      expect(isPublicIpAddress('127.0.0.1')).toBe(false);
      expect(isPublicIpAddress('169.254.169.254')).toBe(false);
      expect(isPublicIpAddress('::1')).toBe(false);
      expect(isPublicIpAddress('::ffff:127.0.0.1')).toBe(false);
      expect(isPublicIpAddress('::ffff:7f00:1')).toBe(false);
      expect(isPublicIpAddress('::ffff:a9fe:a9fe')).toBe(false);
      expect(isPublicIpAddress('::ffff:8.8.8.8')).toBe(true);
      expect(isPublicIpAddress('::ffff:0808:0808')).toBe(true);
      expect(isPublicIpAddress('64:ff9b::127.0.0.1')).toBe(false);
      expect(isPublicIpAddress('64:ff9b::7f00:1')).toBe(false);
      expect(isPublicIpAddress('64:ff9b:1::1')).toBe(false);
      expect(isPublicIpAddress('2001:db8::1')).toBe(false);
      expect(isPublicIpAddress('fc00::1')).toBe(false);
      expect(isPublicIpAddress('2606:4700:4700::1111')).toBe(true);

      expect(await resolveAndValidatePublicHost('rebind.example.com', async () => [{ address: '127.0.0.1' }])).toBe(false);
      expect(await resolveAndValidatePublicHost('meta.example.com', async () => [{ address: '169.254.169.254' }])).toBe(false);
      expect(await resolveAndValidatePublicHost('pub.example.com', async () => [{ address: '1.1.1.1' }])).toBe(true);

      const mockFetch = vi.fn(async () => new Response('{}', { status: 200 }));
      const blocked = await probeLavalinkNode(
        { host: 'evil-dns.example.com', port: 443, password: 'pw', secure: true },
        mockFetch,
        async () => [{ address: '10.0.0.5' }]
      );
      expect(blocked).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });
});
