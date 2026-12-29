import { describe, it, expect, vi, afterEach } from 'vitest';
import { PermissionFlagsBits } from 'discord.js';
import { ConfigStore } from '../src/configStore.js';
import { defaultConfig } from '../src/configDefaults.js';
import { reminderTick, _resetWorkerStateForTest } from '../src/bot/reminderWorker.js';
import { handleEconomy } from '../src/bot/commands/handlers/economy.js';
import { handleMusicSlash } from '../src/bot/commands/handlers/music.js';
import { handleRemind, parseReminderTimeInput, MAX_PERSONAL_REMINDERS } from '../src/bot/commands/handlers/reminders.js';
import { handleLevels } from '../src/bot/commands/handlers/levels.js';
import { handleXp } from '../src/bot/xpHandler.js';
import { calculateLevelProgress, renderRankCardBuffer } from '../src/bot/rankCard.js';
import { buildTicketTranscriptHtml, escapeHtml } from '../src/bot/ticketTranscript.js';
import { handleComponentInteraction } from '../src/bot/interactions.js';
import { buildSlashCommands } from '../src/bot/slash.js';
import * as lavalinkMod from '../src/bot/music/lavalink.js';

function makeKvRedis(initial = {}) {
  const store = new Map(Object.entries(initial));
  const calls = [];
  const client = {
    get: vi.fn(async (k) => {
      calls.push(['GET', k]);
      return store.get(k) ?? null;
    }),
    mget: vi.fn(async (...keys) => {
      calls.push(['MGET', ...keys]);
      return keys.map((k) => store.get(k) ?? null);
    }),
    set: vi.fn(async (k, v, ...opts) => {
      calls.push(['SET', k]);
      if (opts.includes('NX') && store.has(k)) return null;
      store.set(k, v);
      return 'OK';
    }),
    del: vi.fn(async (k) => {
      calls.push(['DEL', k]);
      return store.delete(k) ? 1 : 0;
    }),
    sadd: vi.fn(async () => 1),
    eval: vi.fn(async (script, _numKeys, ...rest) => {
      calls.push(['EVAL']);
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
    _store: store,
    _calls: calls,
  };
  return client;
}

describe('Usage Optimization & Feature Upgrades Regression Suite', () => {
  afterEach(() => {
    _resetWorkerStateForTest();
    lavalinkMod._resetLavalinkForTest();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // ── Track 1: Upstash Redis Idle Reduction ──────────────────────────────────
  describe('Track 1: Upstash Redis idle reduction (reminderWorker MGET + skip secrets)', () => {
    it('skips distributed lock, config:secrets reads, and per-guild GETs when 0 reminders are due', async () => {
      const futureIso = new Date(Date.now() + 3_600_000).toISOString();
      const redis = makeKvRedis({
        'config:_index': JSON.stringify(['111111111111111111', '222222222222222222']),
        'config:guild:111111111111111111': JSON.stringify({ enabled: true, remindersEnabled: true, reminders: [] }),
        'config:guild:222222222222222222': JSON.stringify({
          enabled: true,
          remindersEnabled: true,
          reminders: [{ id: 'rem_future', channelId: '333333333333333333', message: 'Later', time: futureIso, enabled: true }],
        }),
        'config:secrets:111111111111111111': 'encrypted_blob_1',
        'config:secrets:222222222222222222': 'encrypted_blob_2',
      });
      const configStore = new ConfigStore(null, redis);
      await configStore.ready;
      redis._calls.length = 0;
      redis.mget.mockClear();

      const fakeClient = { guilds: { cache: new Map(), fetch: vi.fn() } };
      await reminderTick(fakeClient, configStore);

      const touchedSecrets = redis._calls.some((c) => String(c[1] || '').startsWith('config:secrets:'));
      const acquiredLock = redis._calls.some((c) => c[0] === 'EVAL' || String(c[1] || '').startsWith('lock:'));
      expect(touchedSecrets).toBe(false);
      expect(acquiredLock).toBe(false);
      expect(redis.mget).toHaveBeenCalledTimes(1);
    });

    it('getGuildConfig with includeSecrets:false does not read config:secrets from Redis', async () => {
      const redis = makeKvRedis({
        'config:guild:111111111111111111': JSON.stringify({ enabled: true }),
        'config:secrets:111111111111111111': 'enc_secret',
      });
      const configStore = new ConfigStore(null, redis);
      await configStore.ready;
      redis._calls.length = 0;
      redis.mget.mockClear();

      await configStore.getGuildConfig('111111111111111111', { fresh: true, includeSecrets: false });
      expect(redis._calls.some((c) => String(c[1]).startsWith('config:secrets:'))).toBe(false);
    });
  });

  // ── Track 2 & 3: Economy /pay & /shop ──────────────────────────────────────
  describe('Track 2 & 3: Economy /pay and /shop with atomic refund on role failure', () => {
    it('/pay transfers currency via stateStore.transferBalance and blocks self/bot transfers', async () => {
      const transferBalance = vi.fn(async () => ({
        ok: true,
        fromBalance: { silver: 750, gold: 0, diamond: 0 },
        toBalance: { silver: 250, gold: 0, diamond: 0 },
      }));
      const replies = [];
      const mkCtx = ({ targetUser, amount, currency = 'silver' }) => ({
        client: { stateStore: { transferBalance } },
        config: { ...defaultConfig, economyEnabled: true, logChannelId: '' },
        command: { type: 'pay', name: 'pay' },
        source: {
          id: 'int_pay_1',
          options: {
            getUser: () => targetUser,
            getInteger: () => amount,
            getString: () => currency,
          },
        },
        args: '',
        isInteraction: true,
        guild: { id: 'g_pay', name: 'Pay Guild', members: { fetch: vi.fn(async () => null) }, channels: { fetch: vi.fn() } },
        user: { id: 'u_sender', username: 'Sender' },
        permissions: null,
        reply: async (p) => { replies.push(p); return p; },
      });

      // Self-transfer blocked
      await handleEconomy(mkCtx({ targetUser: { id: 'u_sender', bot: false }, amount: 100 }));
      expect(transferBalance).not.toHaveBeenCalled();

      // Bot transfer blocked
      await handleEconomy(mkCtx({ targetUser: { id: 'u_bot', bot: true }, amount: 100 }));
      expect(transferBalance).not.toHaveBeenCalled();

      // Valid transfer executes transferBalance with opId
      await handleEconomy(mkCtx({ targetUser: { id: 'u_recv', bot: false }, amount: 250, currency: 'silver' }));
      expect(transferBalance).toHaveBeenCalledWith('g_pay', 'u_sender', 'u_recv', 'silver', 250, { opId: 'pay:int_pay_1' });
      expect(replies[replies.length - 1].embeds).toHaveLength(1);
    });

    it('/shop buy validates hierarchy/ownership, debits, grants role, and auto-refunds if role add fails', async () => {
      const tryDebitBalance = vi.fn(async () => ({ ok: true, balance: { silver: 200 } }));
      const adjustBalance = vi.fn(async () => ({ silver: 500 }));
      const addRole = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Discord 50013'));

      const roleId = '444444444444444444';
      const memberRoles = new Set();
      const mkShopCtx = (itemQuery) => ({
        client: { stateStore: { tryDebitBalance, adjustBalance } },
        config: {
          ...defaultConfig,
          economyEnabled: true,
          logChannelId: '',
          shopItems: [{ id: 'vip_1', roleId, name: 'VIP Role', price: 300, currency: 'silver', description: 'Cool badge', enabled: true }],
        },
        command: { type: 'shop', name: 'shop' },
        source: {
          id: 'int_shop_1',
          options: {
            getSubcommand: () => 'buy',
            getString: () => itemQuery,
          },
        },
        args: '',
        isInteraction: true,
        actorMember: {
          id: 'u_buyer',
          roles: {
            cache: { has: (id) => memberRoles.has(id) },
            add: addRole,
          },
        },
        guild: {
          id: '999999999999999999',
          name: 'Shop Guild',
          members: { me: { permissions: { has: () => true }, roles: { highest: { position: 20 } } }, fetch: vi.fn() },
          roles: { cache: new Map([[roleId, { id: roleId, name: 'VIP Role', position: 5, managed: false }]]) },
          channels: { fetch: vi.fn() },
        },
        user: { id: 'u_buyer', username: 'Buyer' },
        permissions: null,
        reply: vi.fn(async (p) => p),
      });

      // Success path
      const ctxOk = mkShopCtx('#1');
      await handleEconomy(ctxOk);
      expect(tryDebitBalance).toHaveBeenCalledWith('999999999999999999', 'u_buyer', 'silver', 300);
      expect(addRole).toHaveBeenCalledWith(roleId, expect.stringContaining('vip_1'));
      expect(adjustBalance).not.toHaveBeenCalled();

      // Failure path on member.roles.add triggers automatic refund
      const ctxFail = mkShopCtx('VIP Role');
      await handleEconomy(ctxFail);
      expect(adjustBalance).toHaveBeenCalledWith('999999999999999999', 'u_buyer', 'silver', 300);
      expect(ctxFail.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('Hoàn lại'.toLowerCase().slice(0, 4)) }));
    });
  });

  // ── Track 4: Music Slash Commands ──────────────────────────────────────────
  describe('Track 4: Music slash command definitions & adapter', () => {
    it('buildSlashCommands registers /play, /skip, /stop, /queue, /np, /pause, /resume, /volume and /pay, /shop, /remind', () => {
      const baseCfg = {
        ...defaultConfig,
        commands: [
          ...(defaultConfig.core?.commands ?? []),
          ...(defaultConfig.moderation?.commands ?? []),
          ...(defaultConfig.levels?.commands ?? []),
          ...(defaultConfig.economy?.commands ?? []),
          ...(defaultConfig.riot?.commands ?? []),
          ...(defaultConfig.music?.commands ?? []),
        ],
      };
      const cmds = buildSlashCommands(baseCfg);
      const names = new Set(cmds.map((c) => c.name));
      for (const expected of ['play', 'skip', 'stop', 'queue', 'np', 'pause', 'resume', 'volume', 'pay', 'shop', 'remind']) {
        expect(names.has(expected)).toBe(true);
      }
      expect(names.has('loop')).toBe(false);
      expect(names.has('autoplay')).toBe(false);
    });

    it('handleMusicSlash routes /play interaction cleanly with deferReply + loadingMsg.edit', async () => {
      const node = { id: 'pub:music:443:tls', connected: true };
      const track = { info: { title: 'Faded', author: 'Alan Walker', duration: 210000, sourceName: 'youtube', uri: 'https://youtu.be/1' }, requester: { id: 'u1' } };
      const player = {
        connected: true,
        playing: false,
        paused: false,
        queue: { current: null, tracks: [], add: vi.fn() },
        get: vi.fn(() => false),
        set: vi.fn(),
        connect: vi.fn(),
        play: vi.fn(async () => null),
        search: vi.fn(async () => ({ loadType: 'search', tracks: [track] })),
      };
      lavalinkMod._setLavalinkManagerForTest({
        nodeManager: { nodes: new Map([[node.id, node]]) },
        getPlayer: vi.fn(() => null),
        createPlayer: vi.fn(async () => player),
      });

      const editReply = vi.fn(async (p) => p);
      const deferReply = vi.fn(async () => null);
      const source = {
        deferred: true,
        replied: false,
        deferReply,
        editReply,
        options: { getString: (k) => (k === 'query' ? 'Faded Alan Walker' : null) },
      };

      await handleMusicSlash({
        command: { type: 'musicplay', name: 'play' },
        source,
        isInteraction: true,
        guild: { id: 'g_mslash', members: { me: { voice: { channelId: null } } } },
        channel: { id: 'txt1' },
        actorMember: { id: 'u1', voice: { channel: { id: 'vc1', permissionsFor: () => ({ has: () => true }) }, channelId: 'vc1' } },
        user: { id: 'u1', username: 'DJ' },
        client: {},
        config: { ...defaultConfig, musicEnabled: true },
        reply: async (p) => editReply(p),
      });

      expect(player.search).toHaveBeenCalledWith({ query: 'ytsearch:Faded Alan Walker' }, expect.anything());
      expect(player.play).toHaveBeenCalled();
      expect(editReply).toHaveBeenCalledWith(expect.objectContaining({ embeds: expect.any(Array) }));
    });
  });

  // ── Track 5: Reminder Slash Command (/remind) ──────────────────────────────
  describe('Track 5: /remind parsing, personal cap, and ownership isolation', () => {
    it('parseReminderTimeInput handles relative durations, YYYY-MM-DD HH:mm, and rejects past times', () => {
      const now = Date.UTC(2026, 11, 15, 10, 0, 0);
      const rel = parseReminderTimeInput('1h30m', now, 420);
      expect(rel.ok).toBe(true);
      expect(rel.targetMs).toBe(now + 90 * 60_000);

      // 2026-12-15 18:00 UTC+7 == 2026-12-15 11:00 UTC
      const abs = parseReminderTimeInput('2026-12-15 18:00', now, 420);
      expect(abs.ok).toBe(true);
      expect(abs.targetMs).toBe(Date.UTC(2026, 11, 15, 11, 0, 0));

      const past = parseReminderTimeInput('2026-12-15 16:00', now, 420);
      expect(past.ok).toBe(false);
    });

    it('enforces personal limit of 5 reminders and blocks deleting another user reminder for non-admins', async () => {
      const redis = makeKvRedis();
      const store = new ConfigStore(null, redis);
      await store.ready;
      const guildId = '555555555555555555';
      const channelId = '666666666666666666';

      for (let i = 0; i < MAX_PERSONAL_REMINDERS; i += 1) {
        await store.createReminder(guildId, {
          id: `rem_u1_${i}`,
          channelId,
          message: `Personal ${i}`,
          time: new Date(Date.now() + 600_000 + i * 1000).toISOString(),
          createdByUserId: '777777777777777777',
          enabled: true,
        });
      }
      await store.createReminder(guildId, {
        id: 'rem_other',
        channelId,
        message: 'Other owner',
        time: new Date(Date.now() + 600_000).toISOString(),
        createdByUserId: '888888888888888888',
        enabled: true,
      });

      const replies = [];
      const makeRemindCtx = (sub, opts = {}) => ({
        client: { configStore: store },
        config: { ...defaultConfig, remindersEnabled: true },
        command: { type: 'remind', name: 'remind' },
        source: {
          options: {
            getSubcommand: () => sub,
            getString: (k) => opts[k] ?? null,
            getChannel: () => opts.channel ?? null,
            getRole: () => opts.role ?? null,
          },
        },
        args: '',
        isInteraction: true,
        guild: { id: guildId },
        channel: { id: channelId },
        user: { id: '777777777777777777', username: 'Member' },
        permissions: { has: () => false },
        reply: async (p) => { replies.push(p); return p; },
      });

      // 6th reminder rejected
      await handleRemind(makeRemindCtx('create', { message: '6th', time: '20m' }));
      expect(replies.at(-1).content).toContain('giới hạn tối đa');

      // Deleting someone else's reminder blocked
      await handleRemind(makeRemindCtx('delete', { id: 'rem_other' }));
      expect(replies.at(-1).content).toContain('chính bạn tạo');

      // Deleting own reminder succeeds
      await handleRemind(makeRemindCtx('delete', { id: 'rem_u1_0' }));
      expect(replies.at(-1).content).toContain('Đã xóa');
    });
  });

  // ── Track 6: Jimp Rank Card + Level Role Rewards ───────────────────────────
  describe('Track 6: Jimp Rank Card & Level Role Rewards', () => {
    it('calculateLevelProgress & renderRankCardBuffer generate a valid PNG buffer', async () => {
      const prog = calculateLevelProgress(250, 100, 2.0);
      expect(prog.level).toBe(1);
      expect(prog.currentLevelXp).toBe(100);
      expect(prog.nextLevelXp).toBe(400);
      expect(prog.intoLevelXp).toBe(150);
      expect(prog.neededXp).toBe(300);

      const buf = await renderRankCardBuffer({
        username: 'Cầu Trắng 🎮',
        avatarUrl: null,
        xp: 250,
        rankPosition: 1,
        xpBase: 100,
        xpExponent: 2.0,
      });
      expect(Buffer.isBuffer(buf)).toBe(true);
      expect(buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);

      // /rank replies with rank-card.png attachment
      const rankReplies = [];
      await handleLevels({
        client: {
          stateStore: {
            getRank: vi.fn(async () => ({ xp: 250, level: 1 })),
            getLeaderboard: vi.fn(async () => [{ userId: 'u_rank', xp: 250, level: 1 }]),
          },
        },
        config: { ...defaultConfig, levelsEnabled: true },
        command: { type: 'rank', name: 'rank' },
        source: { options: { getUser: () => null } },
        args: '',
        isInteraction: true,
        guild: { id: 'g_rank', members: { fetch: vi.fn(async () => null) } },
        user: { id: 'u_rank', username: 'RankTester', displayAvatarURL: () => null },
        reply: async (p) => { rankReplies.push(p); return p; },
      });
      expect(rankReplies[0].files).toHaveLength(1);
      expect(rankReplies[0].files[0].name).toBe('rank-card.png');
    });

    it('handleXp automatically grants eligible levelRoleRewards on level up', async () => {
      const addRole = vi.fn(async () => null);
      const sent = [];
      const rewardRoleId = '111222333444555666';
      const highRoleId = '999888777666555444';

      const msg = {
        guild: {
          id: 'g_lvl_reward_1',
          members: { me: { permissions: { has: () => true }, roles: { highest: { position: 15 } } } },
          roles: {
            cache: new Map([
              [rewardRoleId, { id: rewardRoleId, position: 5, managed: false }],
              [highRoleId, { id: highRoleId, position: 20, managed: false }],
            ]),
          },
          channels: { cache: new Map() },
        },
        channel: { send: async (txt) => { sent.push(txt); } },
        author: { id: 'u_lvl_reward_1', username: 'Leveler' },
        member: { roles: { cache: { has: () => false }, add: addRole } },
      };

      const cfg = {
        ...defaultConfig,
        levelsEnabled: true,
        xpPerMessage: 50,
        levelUpAnnouncementEnabled: true,
        levelRoleRewards: [
          { level: 2, roleId: rewardRoleId },
          { level: 2, roleId: highRoleId }, // >= bot highest role -> skipped safely
        ],
      };

      const granted = await handleXp(msg, cfg, {
        addXp: vi.fn(async () => ({ leveledUp: true, level: 2, xp: 400 })),
      });
      expect(granted).toBe(true);
      expect(addRole).toHaveBeenCalledTimes(1);
      expect(addRole).toHaveBeenCalledWith(rewardRoleId, 'Level 2 reward');
      expect(sent[0]).toContain(`<@&${rewardRoleId}>`);
    });
  });

  // ── Track 7: Ticket HTML Transcript ────────────────────────────────────────
  describe('Track 7: Ticket HTML Transcript & close workflow', () => {
    it('buildTicketTranscriptHtml escapes XSS payloads and renders attachments safely', () => {
      const html = buildTicketTranscriptHtml({
        guildName: 'Test <script>alert(1)</script> Guild',
        channelName: 'ticket-7--12345',
        openerId: '12345',
        closedByTag: 'Mod#0001',
        messages: [
          {
            author: { tag: 'User<img src=x>', bot: false },
            createdTimestamp: Date.UTC(2026, 11, 15, 10, 0, 0),
            content: '<script>evil()</script> & hello',
            embeds: [],
            attachments: [{ name: 'proof.png', url: 'https://cdn.discordapp.com/attachments/1/2/proof.png' }],
          },
        ],
      });
      expect(html).not.toContain('<script>');
      expect(html).toContain('&lt;script&gt;evil()&lt;/script&gt;');
      expect(html).toContain(escapeHtml('<img src=x>'));
      expect(html).toContain('proof.png');
    });

    it('ticket:close exports HTML transcript to ticketLogChannelId and DMs opener before deleting channel', async () => {
      vi.useFakeTimers();
      const logChannelSend = vi.fn(async () => null);
      const dmSend = vi.fn(async () => null);
      const channelDelete = vi.fn(async () => null);

      const batch = new Map([
        ['m2', { id: 'm2', content: 'Second reply', author: { tag: 'Mod#0001', bot: false }, createdTimestamp: 2000 }],
        ['m1', { id: 'm1', content: 'First issue', author: { tag: 'Opener#0001', bot: false }, createdTimestamp: 1000 }],
      ]);

      const interaction = {
        customId: 'ticket:close',
        isModalSubmit: () => false,
        isStringSelectMenu: () => false,
        isButton: () => true,
        user: { id: 'staff_1', tag: 'Mod#0001' },
        memberPermissions: { has: () => true },
        channel: {
          name: 'ticket-9--111111111111111111',
          messages: { fetch: vi.fn(async () => batch) },
          delete: channelDelete,
        },
        guild: {
          id: 'g_ticket',
          name: 'Support Guild',
          channels: {
            fetch: vi.fn(async (id) => (id === 'log_ch' ? {
              id: 'log_ch',
              name: 'ticket-logs',
              isTextBased: () => true,
              guild: { members: { me: {} } },
              permissionsFor: () => ({ has: () => true }),
              send: logChannelSend,
            } : null)),
          },
        },
        client: {
          users: { fetch: vi.fn(async () => ({ send: dmSend })) },
        },
        reply: vi.fn(async () => null),
      };

      await handleComponentInteraction(interaction, {
        client: interaction.client,
        config: { ...defaultConfig, ticketLogChannelId: 'log_ch' },
        stateStore: {},
      });

      expect(logChannelSend).toHaveBeenCalledWith(expect.objectContaining({
        files: [expect.objectContaining({ name: 'ticket-9--111111111111111111-transcript.html' })],
      }));
      expect(dmSend).toHaveBeenCalledWith(expect.objectContaining({
        files: [expect.objectContaining({ name: 'ticket-9--111111111111111111-transcript.html' })],
      }));

      await vi.advanceTimersByTimeAsync(3100);
      expect(channelDelete).toHaveBeenCalled();
    });
  });
});
