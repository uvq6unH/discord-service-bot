import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { ChannelType, Collection } from 'discord.js';
import { ConfigStore } from '../src/configStore.js';
import { createServer } from '../src/server.js';
import {
  calculateCounterStat,
  enrichCounterWithLiveStats,
  syncGuildCounters,
  createCounterChannel,
  deleteCounterChannel,
  cleanupEmptyCounterCategory,
  channelRenameCooldowns,
} from '../src/bot/services/countersEngine.js';

function makeKvRedis(initial = {}) {
  const store = new Map(Object.entries(initial));
  const lists = new Map();
  const client = {
    store,
    lists,
    get: vi.fn(async (k) => store.get(k) ?? null),
    mget: vi.fn(async (...keys) => keys.map((k) => store.get(k) ?? null)),
    set: vi.fn(async (k, v, ...opts) => {
      if (opts.includes('NX') && store.has(k)) return null;
      store.set(k, typeof v === 'string' ? v : JSON.stringify(v));
      return 'OK';
    }),
    del: vi.fn(async (k) => (store.delete(k) ? 1 : 0)),
    rpush: vi.fn(async (k, val) => {
      if (!lists.has(k)) lists.set(k, []);
      lists.get(k).push(val);
      return lists.get(k).length;
    }),
    lpush: vi.fn(async (k, val) => {
      if (!lists.has(k)) lists.set(k, []);
      lists.get(k).unshift(val);
      return lists.get(k).length;
    }),
    ltrim: vi.fn(async () => 1),
    expire: vi.fn(async () => 1),
    sadd: vi.fn(async () => 1),
    eval: vi.fn(async (script, _numKeys, ...rest) => {
      const src = String(script);
      if (src.includes('redis.call("del"')) {
        const [key, token] = rest;
        if (store.get(key) === token) {
          store.delete(key);
          return 1;
        }
        return 0;
      }
      if (src.includes('redis.call("set"')) {
        const [lockKey, targetKey, token, val] = rest;
        if (store.get(lockKey) === token) {
          store.set(targetKey, val);
          return 1;
        }
        return 0;
      }
      return 1;
    }),
  };
  return client;
}

describe('Server Counters & Goals Worker (Split Mode + Reconciliation)', () => {
  afterEach(() => {
    channelRenameCooldowns.clear();
    vi.restoreAllMocks();
  });

  // ── 1. Split Mode enrichCounterWithLiveStats & calculateCounterStat ───────
  describe('Split Mode guild_cache detection', () => {
    it('detects channelExists=true in Split Mode when guild_cache lists counter.channelId, and false when absent', async () => {
      const guildId = '111111111111111111';
      const channelId = '222222222222222222';
      const redis = makeKvRedis({
        [`guild_cache:${guildId}`]: JSON.stringify({
          memberCount: 49,
          humanCount: 45,
          botCount: 4,
          emojiCount: 12,
          channels: [
            { id: channelId, name: '👥 Members: 49', type: ChannelType.GuildVoice },
          ],
          roles: [],
        }),
      });

      const connected = await enrichCounterWithLiveStats(
        null,
        {
          id: 'c_mem',
          type: 'members',
          channelNameTemplate: '👥 Members: {count}',
          channelId,
          enabled: true,
        },
        redis,
        guildId
      );
      expect(connected.channelExists).toBe(true);
      expect(connected.liveCount).toBe(49);
      expect(connected.evaluatedName).toBe('👥 Members: 49');

      const pending = await enrichCounterWithLiveStats(
        null,
        {
          id: 'c_missing',
          type: 'users',
          channelNameTemplate: '👤 Users: {count}',
          channelId: '999999999999999999',
          enabled: true,
        },
        redis,
        guildId
      );
      expect(pending.channelExists).toBe(false);
      expect(pending.liveCount).toBe(45);

      expect(await calculateCounterStat(null, { type: 'bots' }, redis, guildId)).toBe(4);
      expect(await calculateCounterStat(null, { type: 'emojis' }, redis, guildId)).toBe(12);
    });
  });

  // ── 2. syncGuildCounters reconciliation & ConfigStore schema ──────────────
  describe('syncGuildCounters reconciliation', () => {
    it('creates missing channels, recreates deleted channels, renames existing channels, and advances goal index', async () => {
      const guildId = '111111111111111111';
      const categoryId = '333333333333333333';
      const staleChannelId = '444444444444444444';
      const liveChannelId = '555555555555555555';

      const redis = makeKvRedis({
        'config:_index': JSON.stringify([guildId]),
      });
      const configStore = new ConfigStore(null, redis);
      await configStore.upsertCounter(guildId, {
        countersEnabled: true,
        counter: {
          id: 'cnt_pending',
          type: 'members',
          channelNameTemplate: '👥 Members: {count}',
          enabled: true,
        },
      });
      await configStore.upsertCounter(guildId, {
        counter: {
          id: 'cnt_deleted',
          type: 'bots',
          channelNameTemplate: '🤖 Bots: {count}',
          channelId: staleChannelId,
          enabled: true,
        },
      });
      await configStore.upsertCounter(guildId, {
        counter: {
          id: 'cnt_goal',
          type: 'members',
          channelNameTemplate: '🎯 Goal: {count}/{goal}',
          isGoal: true,
          goals: [25, 100, 500],
          currentGoalIndex: 0,
          channelId: liveChannelId,
          lastSyncError: 'Old transient error',
          enabled: true,
        },
      });
      await configStore.updateGuildConfig(guildId, { counterCategoryId: categoryId });

      const categoryChannel = { id: categoryId, type: ChannelType.GuildCategory, name: '📊 Server Stats' };
      const existingGoalChannel = {
        id: liveChannelId,
        type: ChannelType.GuildVoice,
        name: '🎯 Goal: 10/25',
        setName: vi.fn(async function (next) { this.name = next; }),
      };

      const channelsCache = new Collection([
        [categoryId, categoryChannel],
        [liveChannelId, existingGoalChannel],
      ]);

      let nextCreatedId = 700000000000000001n;
      const membersCache = new Collection();
      for (let i = 0; i < 49; i++) {
        membersCache.set(`u_${i}`, { user: { bot: i < 3 } });
      }

      const guild = {
        id: guildId,
        memberCount: 49,
        roles: { everyone: { id: guildId }, cache: new Collection() },
        members: { cache: membersCache, fetch: vi.fn(async () => membersCache) },
        channels: {
          cache: channelsCache,
          fetch: vi.fn(async (id) => {
            if (!id) return channelsCache;
            return channelsCache.get(id) ?? null;
          }),
          create: vi.fn(async (opts) => {
            const id = String(nextCreatedId++);
            const ch = { id, type: opts.type, name: opts.name, setName: vi.fn() };
            channelsCache.set(id, ch);
            return ch;
          }),
        },
      };

      const summary = await syncGuildCounters(guild, configStore, redis);
      expect(summary.created).toBe(2); // cnt_pending + cnt_deleted
      expect(summary.updated).toBe(1); // cnt_goal renamed from 10/25 -> 49/100
      expect(summary.failed).toBe(0);

      expect(existingGoalChannel.name).toBe('🎯 Goal: 49/100');

      const latest = await configStore.getGuildConfig(guildId, { fresh: true });
      const byId = Object.fromEntries(latest.counters.map((c) => [c.id, c]));
      expect(byId.cnt_pending.channelId).toBe('700000000000000001');
      expect(byId.cnt_deleted.channelId).toBe('700000000000000002');
      expect(byId.cnt_deleted.channelId).not.toBe(staleChannelId);
      expect(byId.cnt_goal.currentGoalIndex).toBe(1);
      expect(byId.cnt_goal.lastSyncError).toBe('');
    });

    it('persists lastSyncError when bot lacks Manage Channels permission and clears channelId on explicit null', async () => {
      const guildId = '111111111111111111';
      const redis = makeKvRedis({ 'config:_index': JSON.stringify([guildId]) });
      const configStore = new ConfigStore(null, redis);

      await configStore.upsertCounter(guildId, {
        countersEnabled: true,
        counter: {
          id: 'cnt_perm_fail',
          type: 'members',
          channelNameTemplate: '👥 Members: {count}',
          channelId: '666666666666666666',
          enabled: true,
        },
      });

      const guild = {
        id: guildId,
        memberCount: 49,
        roles: { everyone: { id: guildId }, cache: new Collection() },
        channels: {
          cache: new Collection(),
          fetch: vi.fn(async (id) => (id ? null : new Collection())),
          create: vi.fn(async () => {
            throw new Error('Missing Permissions');
          }),
        },
      };

      const res = await syncGuildCounters(guild, configStore, redis);
      expect(res.created).toBe(0);
      expect(res.failed).toBe(1);
      expect(res.errors[0].error).toBe('Missing Permissions');

      const latest = await configStore.getGuildConfig(guildId, { fresh: true });
      expect(latest.counters[0].channelId).toBeNull();
      expect(latest.counters[0].lastSyncError).toBe('Missing Permissions');

      // Disabled counters must not sync when countersEnabled=false
      await configStore.upsertCounter(guildId, { countersEnabled: false });
      const disabledRes = await syncGuildCounters(guild, configStore, redis);
      expect(disabledRes).toMatchObject({ created: 0, updated: 0, failed: 0, errors: [] });
    });

    it('cleans up empty Server Stats category when last counter is deleted, and preserves non-empty or still-configured categories', async () => {
      const guildId = '111111111111111111';
      const catId = '900000000000000001';
      const ch1Id = '900000000000000002';
      const otherChId = '900000000000000003';
      const redis = makeKvRedis({ 'config:_index': JSON.stringify([guildId]) });
      const configStore = new ConfigStore(null, redis);

      // Case A: Last counter deleted via deleteCounter -> deleteCounterChannel removes channel AND empty category
      await configStore.upsertCounter(guildId, {
        countersEnabled: true,
        counter: { id: 'cnt_only', type: 'members', channelId: ch1Id },
      });
      await configStore.updateGuildConfig(guildId, { counterCategoryId: catId });

      const catMock = {
        id: catId,
        type: ChannelType.GuildCategory,
        name: '📊 Server Stats',
        delete: vi.fn(async () => {}),
      };
      const ch1Mock = {
        id: ch1Id,
        type: ChannelType.GuildVoice,
        name: '👥 Members: 49',
        parentId: catId,
        delete: vi.fn(async () => {}),
      };
      const channelsMap = new Collection([
        [catId, catMock],
        [ch1Id, ch1Mock],
      ]);
      const guild = {
        id: guildId,
        channels: {
          cache: channelsMap,
          fetch: vi.fn(async (id) => (id ? channelsMap.get(id) ?? null : channelsMap)),
        },
      };

      await configStore.deleteCounter(guildId, 'cnt_only');
      const delRes = await deleteCounterChannel(guild, ch1Id, configStore);
      expect(delRes.deletedChannel).toBe(true);
      expect(delRes.deletedCategory).toBe(true);
      expect(ch1Mock.delete).toHaveBeenCalledTimes(1);
      expect(catMock.delete).toHaveBeenCalledTimes(1);
      const afterClean = await configStore.getGuildConfig(guildId, { fresh: true });
      expect(afterClean.counterCategoryId).toBe('');

      // Case B: Never delete category if a non-counter channel still lives inside it
      const catWithOther = {
        id: catId,
        type: ChannelType.GuildCategory,
        name: '📊 Server Stats',
        delete: vi.fn(async () => {}),
      };
      const otherChannel = { id: otherChId, type: ChannelType.GuildVoice, name: 'General', parentId: catId };
      const mapWithOther = new Collection([
        [catId, catWithOther],
        [otherChId, otherChannel],
      ]);
      const guildWithOther = {
        id: guildId,
        channels: { cache: mapWithOther, fetch: vi.fn(async () => mapWithOther) },
      };
      const nonEmptyRes = await cleanupEmptyCounterCategory(guildWithOther, configStore);
      expect(nonEmptyRes.deleted).toBe(false);
      expect(nonEmptyRes.reason).toBe('NOT_EMPTY');
      expect(catWithOther.delete).not.toHaveBeenCalled();

      // Case C: Never delete category if another counter is still configured
      await configStore.upsertCounter(guildId, {
        counter: { id: 'cnt_still_active', type: 'members' },
      });
      const stillCfgRes = await cleanupEmptyCounterCategory(guildWithOther, configStore);
      expect(stillCfgRes.deleted).toBe(false);
      expect(stillCfgRes.reason).toBe('COUNTERS_REMAIN');

      // Case D: syncGuildCounters cleans up orphaned empty 📊 Server Stats category when 0 counters remain
      await configStore.deleteCounter(guildId, 'cnt_still_active');
      const orphanCat = {
        id: catId,
        type: ChannelType.GuildCategory,
        name: '📊 Server Stats',
        delete: vi.fn(async () => {}),
      };
      const orphanMap = new Collection([[catId, orphanCat]]);
      const orphanGuild = {
        id: guildId,
        channels: { cache: orphanMap, fetch: vi.fn(async () => orphanMap) },
      };
      const syncRes = await syncGuildCounters(orphanGuild, configStore, redis);
      expect(syncRes.deletedCategory).toBe(true);
      expect(orphanCat.delete).toHaveBeenCalledTimes(1);
    });

    it('createCounterChannel clears stale error if existing channel is present', async () => {
      const guildId = '111111111111111111';
      const chId = '888888888888888888';
      const redis = makeKvRedis({ 'config:_index': JSON.stringify([guildId]) });
      const configStore = new ConfigStore(null, redis);
      await configStore.upsertCounter(guildId, {
        countersEnabled: true,
        counter: {
          id: 'cnt_recover',
          type: 'members',
          channelNameTemplate: 'Members: {count}',
          channelId: chId,
          lastSyncError: 'Old failure',
        },
      });

      const ch = { id: chId, name: 'Members: 10', setName: vi.fn(async () => {}) };
      const guild = {
        id: guildId,
        memberCount: 49,
        channels: { cache: new Collection([[chId, ch]]), fetch: vi.fn(async () => ch) },
      };

      const res = await createCounterChannel(guild, {
        id: 'cnt_recover',
        type: 'members',
        channelNameTemplate: 'Members: {count}',
        channelId: chId,
        lastSyncError: 'Old failure',
      }, configStore);

      expect(res.success).toBe(true);
      expect(ch.setName).toHaveBeenCalledWith('Members: 49');
      const latest = await configStore.getGuildConfig(guildId, { fresh: true });
      expect(latest.counters[0].lastSyncError).toBe('');
    });
  });

  // ── 3. Server HTTP Routes in Split Mode ──────────────────────────────────
  describe('Server REST counter routes (/api/guilds/:guildId/counters)', () => {
    let serverInstance = null;
    let baseUrl = '';
    let mockRedis = null;
    let configStore = null;

    const TEST_SESSION_ID = 'sess_counter_001';
    const TEST_USER_ID = '123456789012345678';
    const TEST_GUILD_ID = '987654321098765432';
    const CREATED_CH_ID = '555666777888999000';

    function authCookie() {
      const secret = process.env.SESSION_SECRET;
      const hash = crypto.createHmac('sha256', secret).update(TEST_SESSION_ID).digest('base64').replace(/\=+$/, '');
      return `dsession=s%3A${TEST_SESSION_ID}.${hash}`;
    }

    beforeEach(async () => {
      process.env.SESSION_SECRET = 'super_secret_session_key_that_is_at_least_32_characters_long';
      process.env.DISCORD_CLIENT_ID = '123456789012345678';
      process.env.DISCORD_CLIENT_SECRET = 'client_secret_xyz';
      process.env.DISCORD_REDIRECT_URI = 'http://localhost/callback';

      mockRedis = makeKvRedis({
        'config:_index': JSON.stringify([TEST_GUILD_ID]),
        [`sess:${TEST_SESSION_ID}`]: JSON.stringify({
          cookie: { originalMaxAge: 3600000, expires: new Date(Date.now() + 3600000).toISOString(), httpOnly: true },
          user: { id: TEST_USER_ID, username: 'Admin', accessToken: 'tok', expiresAt: Date.now() + 3600000 },
        }),
        [`guild_cache:${TEST_GUILD_ID}`]: JSON.stringify({
          memberCount: 49,
          humanCount: 46,
          botCount: 3,
          channels: [{ id: CREATED_CH_ID, name: '👥 Members: 49', type: ChannelType.GuildVoice }],
          roles: [],
        }),
      });
      mockRedis._request = vi.fn(async (args) => {
        if (Array.isArray(args) && args[0] === 'HGETALL' && args[1] === `auth:guilds:${TEST_USER_ID}`) {
          return ['data', JSON.stringify([{ id: TEST_GUILD_ID, name: 'Guild', owner: true, permissions: '8' }]), 'version', '1', 'fetchedAt', String(Date.now())];
        }
        return null;
      });

      configStore = new ConfigStore(null, mockRedis);
      const app = createServer({
        configStore,
        stateStore: { getBalance: vi.fn(async () => ({ silver: 0, gold: 0 })) },
        redis: mockRedis,
      });

      await new Promise((resolve) => {
        serverInstance = app.listen(0, '127.0.0.1', () => {
          baseUrl = `http://127.0.0.1:${serverInstance.address().port}`;
          resolve();
        });
      });
    });

    afterEach(async () => {
      if (serverInstance) {
        await new Promise((resolve) => serverInstance.close(resolve));
        serverInstance = null;
      }
    });

    it('enriches channelExists from guild_cache, returns configVersion, and enqueues sync jobs', async () => {
      const csrfRes = await fetch(`${baseUrl}/api/csrf-token`, { headers: { Cookie: authCookie() } });
      const { csrfToken } = await csrfRes.json();
      const headers = { Cookie: authCookie(), 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' };

      // 1. Create counter -> queued=true, initially Pending Sync
      const postRes = await fetch(`${baseUrl}/api/guilds/${TEST_GUILD_ID}/counters`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          counter: {
            id: 'cnt_http_1',
            type: 'members',
            channelNameTemplate: '👥 Members: {count}',
            enabled: true,
          },
        }),
      });
      expect(postRes.status).toBe(202);
      const postBody = await postRes.json();
      expect(postBody.queued).toBe(true);
      expect(postBody.configVersion).toBeGreaterThanOrEqual(2);
      expect(postBody.counters[0].channelExists).toBe(false);
      expect(mockRedis.lists.get('event_queue')).toHaveLength(1);

      // 2. Simulate Bot updating counter with channelId present in guild_cache
      await configStore.upsertCounter(TEST_GUILD_ID, {
        counter: { id: 'cnt_http_1', type: 'members', channelId: CREATED_CH_ID },
      });

      const getRes = await fetch(`${baseUrl}/api/guilds/${TEST_GUILD_ID}/counters`, {
        headers: { Cookie: authCookie() },
      });
      expect(getRes.status).toBe(200);
      const getBody = await getRes.json();
      expect(getBody.counters[0].channelExists).toBe(true);
      expect(getBody.counters[0].liveCount).toBe(49);
      expect(typeof getBody.configVersion).toBe('number');

      // 3. Explicit /sync pushes job & returns configVersion
      const syncRes = await fetch(`${baseUrl}/api/guilds/${TEST_GUILD_ID}/counters/sync`, {
        method: 'POST',
        headers,
      });
      expect(syncRes.status).toBe(202);
      const syncBody = await syncRes.json();
      expect(syncBody.queued).toBe(true);
      expect(mockRedis.lists.get('event_queue')).toHaveLength(2);
    });
  });
});
