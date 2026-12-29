import { describe, it, expect, vi, afterEach } from 'vitest';
import { PermissionFlagsBits } from 'discord.js';
import { createBot } from '../src/bot.js';
import { ConfigStore } from '../src/configStore.js';
import { reminderTick, _resetWorkerStateForTest } from '../src/bot/reminderWorker.js';
import { handleGeneral } from '../src/bot/commands/handlers/general.js';
import { initLavalink, stopLavalinkAutoDiscovery } from '../src/bot/music/lavalink.js';

function makeMockRedis(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    get: vi.fn(async (k) => store.get(k) ?? null),
    mget: vi.fn(async (...keys) => keys.map((k) => store.get(k) ?? null)),
    set: vi.fn(async (k, v, ...opts) => {
      if (opts.includes('NX') && store.has(k)) return null;
      store.set(k, typeof v === 'string' ? v : JSON.stringify(v));
      return 'OK';
    }),
    del: vi.fn(async (k) => (store.delete(k) ? 1 : 0)),
    expire: vi.fn(async () => 1),
    sadd: vi.fn(async () => 1),
    eval: vi.fn(async (script, numKeys, ...rest) => {
      const src = String(script);
      const keys = rest.slice(0, numKeys);
      const argv = rest.slice(numKeys);
      if (src.includes('SCRIPT: ACQUIRE_LEASE')) {
        const [claimKey] = keys;
        const [newToken, nowStr, ttlStr] = argv;
        const now = Number(nowStr);
        const leaseExpiresAt = now + Number(ttlStr) * 1000;
        const raw = store.get(claimKey);
        if (!raw) {
          store.set(claimKey, JSON.stringify({
            status: 'pending',
            token: newToken,
            acquiredAt: now,
            leaseExpiresAt,
            retries: 0,
            dispatchAttempts: 0,
            windowStart: now,
          }));
          return 1;
        }
        const claim = JSON.parse(raw);
        if (['dispatched', 'permanent_failure', 'dead_letter'].includes(claim.status)) return -1;
        claim.token = newToken;
        claim.acquiredAt = now;
        claim.leaseExpiresAt = leaseExpiresAt;
        store.set(claimKey, JSON.stringify(claim));
        return 1;
      }
      if (src.includes('SCRIPT: MARK_DISPATCHING')) {
        const [claimKey] = keys;
        const [token, nowStr] = argv;
        const raw = store.get(claimKey);
        if (!raw) return -10;
        const claim = JSON.parse(raw);
        if (claim.token !== token) return -12;
        if (claim.status !== 'pending') return -13;
        claim.status = 'dispatching';
        claim.dispatchedAt = Number(nowStr);
        store.set(claimKey, JSON.stringify(claim));
        return 1;
      }
      if (src.includes('SCRIPT: COMMIT_DISPATCHED')) {
        const [claimKey] = keys;
        const [token, completedAtStr] = argv;
        const raw = store.get(claimKey);
        if (!raw) return -10;
        const claim = JSON.parse(raw);
        if (claim.token !== token) return -12;
        claim.status = 'dispatched';
        claim.completedAt = Number(completedAtStr);
        store.set(claimKey, JSON.stringify(claim));
        return 1;
      }
      if (src.includes('redis.call("del"')) {
        const [key, token] = rest;
        if (store.get(key) === token) {
          store.delete(key);
          return 1;
        }
        return 0;
      }
      return 1;
    }),
  };
}

function makeGuildWithChannel(guildId, channelId, sentPayloads) {
  const ch = {
    id: channelId,
    name: 'general',
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => true }),
    messages: { fetch: vi.fn(async () => new Map()) },
    send: vi.fn(async (payload) => {
      sentPayloads.push(payload);
      return { id: `msg_${sentPayloads.length}` };
    }),
  };
  const guild = {
    id: guildId,
    name: 'Test Guild',
    members: { me: { id: 'bot1' } },
    channels: {
      cache: new Map([[channelId, ch]]),
      fetch: vi.fn(async () => ch),
    },
    roles: { cache: new Map() },
  };
  return { ch, guild };
}

describe('H-04: Prevent mention injection & enforce default allowedMentions', () => {
  afterEach(() => {
    _resetWorkerStateForTest();
    stopLavalinkAutoDiscovery();
    vi.restoreAllMocks();
  });

  it('initializes Discord Client with default allowedMentions: { parse: [] }', () => {
    const client = createBot({}, {}, null);
    try {
      expect(client.options.allowedMentions).toEqual({ parse: [] });
    } finally {
      client.stopBackgroundWorkers?.();
      client.destroy?.();
    }
  });

  it('neutralizes @everyone, @here, and arbitrary <@&roleId> inside non-admin reminder message', async () => {
    const guildId = '111111111111111111';
    const channelId = '222222222222222222';
    const dueIso = new Date(Date.now() - 10_000).toISOString();
    const redis = makeMockRedis({
      'config:_index': JSON.stringify([guildId]),
      [`config:guild:${guildId}`]: JSON.stringify({
        enabled: true,
        remindersEnabled: true,
        reminders: [
          {
            id: 'rem_inject_1',
            channelId,
            userIds: ['333333333333333333'],
            roleIds: [],
            message: 'Ping @everyone @here <@&999999999999999999> now!',
            time: dueIso,
            repeat: 'none',
            enabled: true,
          },
        ],
      }),
    });
    const configStore = new ConfigStore(null, redis);
    await configStore.load();

    const sent = [];
    const { guild } = makeGuildWithChannel(guildId, channelId, sent);
    await reminderTick({ user: { id: 'bot1' }, guilds: { cache: new Map([[guildId, guild]]) } }, configStore);

    expect(sent).toHaveLength(1);
    const payload = sent[0];
    const content = typeof payload === 'string' ? payload : payload.content;
    expect(content).not.toContain('@everyone');
    expect(content).not.toContain('@here');
    expect(content).not.toContain('<@&999999999999999999>');
    expect(payload).toBeTypeOf('object');
    expect(payload.allowedMentions).toEqual({
      parse: [],
      users: ['333333333333333333'],
      roles: [],
    });
  });

  it('explicitly allows admin-configured reminder users & roles in allowedMentions (text & embed fallback)', async () => {
    const guildId = '111111111111111111';
    const channelId = '222222222222222222';
    const dueIso = new Date(Date.now() - 10_000).toISOString();
    const redis = makeMockRedis({
      'config:_index': JSON.stringify([guildId]),
      [`config:guild:${guildId}`]: JSON.stringify({
        enabled: true,
        remindersEnabled: true,
        reminders: [
          {
            id: 'rem_admin_ping',
            channelId,
            userIds: ['444444444444444444'],
            roleIds: ['555555555555555555'],
            message: 'Meeting time',
            time: dueIso,
            repeat: 'none',
            enabled: true,
          },
          {
            id: 'rem_admin_embed_fallback',
            channelId,
            userIds: [],
            roleIds: ['666666666666666666'],
            message: 'With image fallback',
            imageUrl: 'https://example.com/banner.png',
            time: dueIso,
            repeat: 'none',
            enabled: true,
          },
        ],
      }),
    });
    const configStore = new ConfigStore(null, redis);
    await configStore.load();

    const sent = [];
    const { ch, guild } = makeGuildWithChannel(guildId, channelId, sent);
    ch.send = vi.fn(async (payload) => {
      if (typeof payload === 'object' && payload.embeds?.length) {
        const err = new Error('Missing Embed Links');
        err.code = 50013;
        throw err;
      }
      sent.push(payload);
      return { id: `msg_${sent.length}` };
    });

    await reminderTick({ user: { id: 'bot1' }, guilds: { cache: new Map([[guildId, guild]]) } }, configStore);

    expect(sent).toHaveLength(2);
    const plain = sent.find((p) => String(p?.content ?? p).includes('Meeting time'));
    expect(plain).toBeTypeOf('object');
    expect(plain.allowedMentions).toEqual({
      parse: [],
      users: ['444444444444444444'],
      roles: ['555555555555555555'],
    });
    const fallback = sent.find((p) => String(p?.content ?? p).includes('With image fallback'));
    expect(fallback).toBeTypeOf('object');
    expect(fallback.allowedMentions).toEqual({
      parse: [],
      users: [],
      roles: ['666666666666666666'],
    });
  });

  it('blocks @everyone, @here, and <@&roleId> in custom commands, say, and announce', async () => {
    const replies = [];
    await handleGeneral({
      client: { ws: { ping: 42 } },
      config: { prefix: '!', commands: [] },
      command: { type: 'custom', response: 'Echo: {args}' },
      source: {},
      args: '@everyone @here <@&555555555555555555>',
      isInteraction: false,
      guild: { id: '111111111111111111' },
      channel: {},
      user: { id: '333333333333333333' },
      permissions: { has: () => false },
      reply: async (p) => replies.push(p),
      context: {},
    });
    const customText = typeof replies[0] === 'string' ? replies[0] : replies[0]?.content;
    expect(customText).not.toContain('@everyone');
    expect(customText).not.toContain('@here');
    expect(customText).not.toContain('<@&555555555555555555>');

    const sent = [];
    await handleGeneral({
      client: { user: { id: 'bot1' } },
      config: { announcementsEnabled: true, announcementChannelId: '222222222222222222', announcementMention: '<@&777777777777777777>' },
      command: { type: 'announce' },
      source: { options: { getString: () => 'Hi @everyone <@&888888888888888888>' } },
      args: '',
      isInteraction: true,
      guild: {
        id: '111111111111111111',
        channels: {
          fetch: async () => ({
            isTextBased: () => true,
            send: async (p) => sent.push(p),
          }),
        },
      },
      channel: {},
      user: { id: '333333333333333333' },
      permissions: { has: (f) => f === PermissionFlagsBits.ManageGuild },
      reply: async () => {},
      context: {},
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBeTypeOf('object');
    expect(sent[0].content).not.toContain('@everyone');
    expect(sent[0].content).not.toContain('<@&888888888888888888>');
    expect(sent[0].allowedMentions).toEqual({
      parse: [],
      roles: ['777777777777777777'],
    });
  });

  it('sets allowedMentions: { parse: [] } on Lavalink trackError and queueEnd autoplay messages', async () => {
    const prevHost = process.env.LAVALINK_HOST;
    const prevPass = process.env.LAVALINK_PASSWORD;
    process.env.LAVALINK_HOST = '127.0.0.1';
    process.env.LAVALINK_PASSWORD = 'test-pass-placeholder';
    try {
      const client = {
        user: { id: '123456789012345678', username: 'Bot' },
        guilds: { cache: new Map() },
      };
      const manager = await initLavalink(client);
      const sent = [];
      const mockCh = {
        send: vi.fn(async (p) => {
          sent.push(p);
          return { id: 'm1' };
        }),
      };
      const mockPlayer = {
        guildId: '111111111111111111',
        get: (k) => (k === 'textChannel' ? mockCh : k === 'autoplay' ? true : undefined),
        set: () => {},
        skip: vi.fn(async () => {}),
        play: vi.fn(async () => {}),
        search: vi.fn(async () => ({
          tracks: [{ info: { identifier: 'id2', title: '@everyone Track', uri: 'https://example.com/t' } }],
        })),
        queue: {
          previous: [{ info: { identifier: 'id1', author: 'A', title: 'B' }, requester: {} }],
          add: vi.fn(async () => {}),
          tracks: [],
        },
      };

      manager.emit('trackError', mockPlayer, { info: { title: 'X' } }, { exception: { message: '@everyone boom' } });
      manager.emit('queueEnd', mockPlayer);
      await new Promise((r) => setTimeout(r, 20));

      expect(sent.length).toBeGreaterThanOrEqual(2);
      for (const msg of sent) {
        expect(msg).toBeTypeOf('object');
        expect(msg.allowedMentions).toEqual({ parse: [] });
      }
    } finally {
      if (prevHost === undefined) delete process.env.LAVALINK_HOST; else process.env.LAVALINK_HOST = prevHost;
      if (prevPass === undefined) delete process.env.LAVALINK_PASSWORD; else process.env.LAVALINK_PASSWORD = prevPass;
    }
  });
});
