import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ChannelType, PermissionFlagsBits, Status } from 'discord.js';
import {
  withVoice247Lock,
  expectVoiceTransition,
  consumeVoiceTransition,
  prepareVoiceHandoffForLavalink,
  destroyPlayerPreserving247,
  syncGuildVoice247,
  handleVoice247StateUpdate,
  markShardUnhealthy,
  markShardHealthy,
  recordRawVoicePacket,
  getCachedVoiceSession,
  attachLavalinkPlayerInPlace,
  _resetVoice247ForTest,
} from '../src/bot/music/voice247.js';
import { handleVoiceStateUpdate, setTempChannelOwner, cleanupDeletedTempChannel } from '../src/bot/tempVoice.js';
import { handleMusicCommand } from '../src/bot/commands/handlers/music.js';
import { _setLavalinkManagerForTest, _resetLavalinkForTest } from '../src/bot/music/lavalink.js';
import { buildSlashCommands } from '../src/bot/slash.js';
import { defaultConfig } from '../src/configDefaults.js';

const GUILD_ID = '111111111111111111';
const CH_A = '222222222222222222';
const CH_B = '333333333333333333';
const CH_TEMP = '444444444444444444';
const CH_MASTER = '555555555555555555';
const BOT_ID = '999999999999999999';
const OTHER_BOT_ID = '888888888888888888';

function makePerms(flags = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak]) {
  const set = new Set(flags);
  return {
    has: (perm) => {
      if (Array.isArray(perm)) return perm.every((p) => hasPerm(p));
      return hasPerm(perm);
    },
  };
  function hasPerm(p) {
    if (typeof p === 'string') {
      return set.has(PermissionFlagsBits[p]);
    }
    return set.has(p);
  }
}

function makeMembersMap(entries = []) {
  const map = new Map(entries.map((m) => [m.id, m]));
  map.filter = (fn) => {
    const out = new Map();
    for (const [k, v] of map.entries()) {
      if (fn(v)) out.set(k, v);
    }
    return out;
  };
  return map;
}

function makeGuild({
  botChannelId = null,
  shardStatus = Status.Ready,
  channels = [],
  ownerId = '777777777777777777',
} = {}) {
  const shardSend = vi.fn();
  const me = { id: BOT_ID, voice: { channelId: botChannelId } };
  const channelMap = new Map(channels.map((c) => [c.id, c]));
  const guild = {
    id: GUILD_ID,
    ownerId,
    shardId: 0,
    shard: { id: 0, status: shardStatus, send: shardSend },
    members: {
      me,
      fetchMe: vi.fn(async () => me),
    },
    channels: {
      cache: channelMap,
      fetch: vi.fn(async (id) => channelMap.get(id) ?? null),
    },
  };
  return { guild, me, shardSend, channelMap };
}

function makeVoiceChannel(id, opts = {}) {
  const perms = makePerms(opts.perms ?? [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.Connect,
    PermissionFlagsBits.Speak,
  ]);
  return {
    id,
    name: opts.name ?? `vc-${id}`,
    type: opts.type ?? ChannelType.GuildVoice,
    full: Boolean(opts.full),
    members: opts.members ?? makeMembersMap([]),
    permissionsFor: vi.fn(() => perms),
    delete: vi.fn(async () => undefined),
    client: opts.client ?? null,
  };
}

function makeConfigStore(initialConfig) {
  let state = structuredClone(initialConfig);
  return {
    getState: () => state,
    getGuildConfig: vi.fn(async () => structuredClone(state)),
    updateGuildConfig: vi.fn(async (_gid, patch) => {
      state = {
        ...state,
        ...patch,
        music: {
          ...(state.music ?? {}),
          ...(patch.music ?? {}),
        },
      };
      return structuredClone(state);
    }),
  };
}

function baseConfig(musicOverrides = {}) {
  return {
    musicEnabled: true,
    musicPrefix: 'hb',
    tempVcEnabled: true,
    tempVcMasterChannelId: CH_MASTER,
    disabledCommands: [],
    music: {
      defaultVolume: 70,
      stay247Enabled: false,
      stay247ChannelId: '',
      commands: structuredClone(defaultConfig.music.commands),
      ...musicOverrides,
    },
    commands: structuredClone(defaultConfig.music.commands),
  };
}

beforeEach(() => {
  _resetVoice247ForTest();
  _resetLavalinkForTest();
});

afterEach(() => {
  vi.useRealTimers();
  _resetVoice247ForTest();
  _resetLavalinkForTest();
});

describe('Voice 24/7 core & edge cases', () => {
  it('consumes exact-match transition flags immediately and does not swallow subsequent kicks', async () => {
    const wait = expectVoiceTransition(GUILD_ID, {
      expectedFrom: CH_A,
      expectedTo: null,
      reason: 'stop_command',
      timeoutMs: 5_000,
    });

    // Non-matching transition does NOT consume
    expect(consumeVoiceTransition(GUILD_ID, CH_B, CH_A)).toBeNull();

    // Matching transition consumes and resolves immediately
    expect(consumeVoiceTransition(GUILD_ID, CH_A, null)).toBe('stop_command');
    const resolved = await wait.promise;
    expect(resolved.matched).toBe(true);
    expect(resolved.reason).toBe('stop_command');

    // Subsequent kick is NOT swallowed because flag was deleted immediately
    expect(consumeVoiceTransition(GUILD_ID, CH_A, null)).toBeNull();
  });

  it('serializes concurrent guild operations via withVoice247Lock', async () => {
    const order = [];
    const p1 = withVoice247Lock(GUILD_ID, async () => {
      order.push('p1:start');
      await new Promise((r) => setTimeout(r, 25));
      order.push('p1:end');
    });
    const p2 = withVoice247Lock(GUILD_ID, async () => {
      order.push('p2:start');
      order.push('p2:end');
    });
    await Promise.all([p1, p2]);
    expect(order).toEqual(['p1:start', 'p1:end', 'p2:start', 'p2:end']);
  });

  it('prepareVoiceHandoffForLavalink leaves via OP 4, awaits exact VOICE_STATE_UPDATE, and rolls back to OP 4 on connect failure', async () => {
    const chA = makeVoiceChannel(CH_A);
    const { guild, me, shardSend } = makeGuild({ botChannelId: CH_A, channels: [chA] });
    const configStore = makeConfigStore(baseConfig({ stay247Enabled: true, stay247ChannelId: CH_A }));

    shardSend.mockImplementation((payload) => {
      const nextCh = payload.d.channel_id;
      const prevCh = me.voice.channelId;
      queueMicrotask(() => {
        me.voice.channelId = nextCh;
        consumeVoiceTransition(GUILD_ID, prevCh, nextCh);
      });
    });

    const handoff = await prepareVoiceHandoffForLavalink(guild, CH_A, { configStore, timeoutMs: 2_000 });
    expect(handoff.leftFromOp4).toBe(true);
    expect(shardSend).toHaveBeenCalledWith(expect.objectContaining({
      op: 4,
      d: expect.objectContaining({ guild_id: GUILD_ID, channel_id: null }),
    }));
    expect(me.voice.channelId).toBeNull();

    // Simulate player.connect() failure -> rollback must re-seat bot into Channel A via OP 4
    const failedPlayer = { destroy: vi.fn(async () => undefined) };
    const rollback = await handoff.restoreOnConnectFailure(failedPlayer);
    expect(failedPlayer.destroy).toHaveBeenCalledTimes(1);
    expect(rollback.restored).toBe(true);
    expect(me.voice.channelId).toBe(CH_A);
  });

  it('disables 24/7 on external disconnect when shard is healthy, but preserves config when shard is reconnecting', async () => {
    const chA = makeVoiceChannel(CH_A);
    const { guild, me } = makeGuild({ botChannelId: CH_A, channels: [chA] });
    const client = { user: { id: BOT_ID }, guilds: { cache: new Map([[GUILD_ID, guild]]) } };
    const configStore = makeConfigStore(baseConfig({ stay247Enabled: true, stay247ChannelId: CH_A }));

    // 1. Shard unhealthy -> preserve config
    markShardUnhealthy(0);
    me.voice.channelId = null;
    const res1 = await handleVoice247StateUpdate(
      { guild, client, id: BOT_ID, channelId: CH_A },
      { guild, client, id: BOT_ID, channelId: null },
      { configStore }
    );
    expect(res1.action).toBe('deferred_shard_reconnect');
    expect(configStore.getState().music.stay247Enabled).toBe(true);

    // 2. Shard healthy -> disable 24/7
    markShardHealthy(0);
    const res2 = await handleVoice247StateUpdate(
      { guild, client, id: BOT_ID, channelId: CH_A },
      { guild, client, id: BOT_ID, channelId: null },
      { configStore }
    );
    expect(res2.action).toBe('disabled_external_disconnect');
    expect(configStore.getState().music.stay247Enabled).toBe(false);
  });

  it('returns to Channel A after idle move, pauses on anti-loop while keeping Channel A config, and ignores move while playing', async () => {
    vi.useFakeTimers();
    const chA = makeVoiceChannel(CH_A);
    const chB = makeVoiceChannel(CH_B);
    const { guild, me, shardSend } = makeGuild({ botChannelId: CH_B, channels: [chA, chB] });
    const client = { user: { id: BOT_ID }, guilds: { cache: new Map([[GUILD_ID, guild]]) } };
    const configStore = makeConfigStore(baseConfig({ stay247Enabled: true, stay247ChannelId: CH_A }));

    let activePlayer = { playing: true, paused: false, queue: { tracks: [] } };
    const getPlayer = () => activePlayer;

    // While playing -> ignore move
    const playingRes = await handleVoice247StateUpdate(
      { guild, client, id: BOT_ID, channelId: CH_A },
      { guild, client, id: BOT_ID, channelId: CH_B },
      { configStore, getPlayer, moveBackDebounceMs: 3_000 }
    );
    expect(playingRes.action).toBe('move_ignored_player_active');

    // While idle -> 1st and 2nd moves schedule return; 3rd within 30s pauses move-back keeping config A
    activePlayer = null;
    shardSend.mockImplementation((payload) => {
      const prev = me.voice.channelId;
      me.voice.channelId = payload.d.channel_id;
      consumeVoiceTransition(GUILD_ID, prev, payload.d.channel_id);
    });

    const m1 = await handleVoice247StateUpdate(
      { guild, client, id: BOT_ID, channelId: CH_A },
      { guild, client, id: BOT_ID, channelId: CH_B },
      { configStore, getPlayer, moveBackDebounceMs: 3_000 }
    );
    expect(m1.action).toBe('move_back_scheduled');
    await vi.advanceTimersByTimeAsync(3_100);
    expect(me.voice.channelId).toBe(CH_A);

    me.voice.channelId = CH_B;
    const m2 = await handleVoice247StateUpdate(
      { guild, client, id: BOT_ID, channelId: CH_A },
      { guild, client, id: BOT_ID, channelId: CH_B },
      { configStore, getPlayer, moveBackDebounceMs: 3_000 }
    );
    expect(m2.action).toBe('move_back_scheduled');
    await vi.advanceTimersByTimeAsync(3_100);
    expect(me.voice.channelId).toBe(CH_A);

    me.voice.channelId = CH_B;
    const m3 = await handleVoice247StateUpdate(
      { guild, client, id: BOT_ID, channelId: CH_A },
      { guild, client, id: BOT_ID, channelId: CH_B },
      { configStore, getPlayer, moveBackDebounceMs: 3_000 }
    );
    expect(m3.action).toBe('move_back_paused_anti_loop');
    expect(me.voice.channelId).toBe(CH_B);
    expect(configStore.getState().music.stay247Enabled).toBe(true);
    expect(configStore.getState().music.stay247ChannelId).toBe(CH_A);
  });

  it('recordRawVoicePacket + attachLavalinkPlayerInPlace replays cached packets in order with 0 OP 4 calls and clears cache on leave/move', async () => {
    const statePacket = {
      t: 'VOICE_STATE_UPDATE',
      d: { guild_id: GUILD_ID, user_id: BOT_ID, channel_id: CH_A, session_id: 'sess-123' },
    };
    const serverPacket = {
      t: 'VOICE_SERVER_UPDATE',
      d: { guild_id: GUILD_ID, token: 'tok-xyz', endpoint: 'seas.discord.media:443' },
    };

    recordRawVoicePacket(statePacket, BOT_ID);
    recordRawVoicePacket(serverPacket, BOT_ID);
    expect(getCachedVoiceSession(GUILD_ID, CH_A)).not.toBeNull();
    expect(getCachedVoiceSession(GUILD_ID, CH_B)).toBeNull();

    const replayOrder = [];
    const manager = {
      sendRawData: vi.fn(async (pkt) => { replayOrder.push(pkt.t); }),
    };
    const player = { guildId: GUILD_ID, voiceChannelId: null, voice: {} };
    const attachRes = await attachLavalinkPlayerInPlace(manager, player, GUILD_ID, CH_A);
    expect(attachRes).toEqual({ attached: true });
    expect(replayOrder).toEqual(['VOICE_STATE_UPDATE', 'VOICE_SERVER_UPDATE']);
    expect(player.voice).toEqual({
      channelId: CH_A,
      sessionId: 'sess-123',
      token: 'tok-xyz',
      endpoint: 'seas.discord.media:443',
    });

    // Moving channel invalidates previous server token
    recordRawVoicePacket({ t: 'VOICE_STATE_UPDATE', d: { guild_id: GUILD_ID, user_id: BOT_ID, channel_id: CH_B, session_id: 'sess-123' } }, BOT_ID);
    expect(getCachedVoiceSession(GUILD_ID, CH_A)).toBeNull();
    expect(getCachedVoiceSession(GUILD_ID, CH_B)).toBeNull();

    // Leaving channel clears entire cache
    recordRawVoicePacket({ t: 'VOICE_STATE_UPDATE', d: { guild_id: GUILD_ID, user_id: BOT_ID, channel_id: null, session_id: 'sess-123' } }, BOT_ID);
    expect(getCachedVoiceSession(GUILD_ID)).toBeNull();
  });

  it('destroyPlayerPreserving247 destroys player seamlessly (disconnect=false, 0 OP 4 calls) when already in Channel A', async () => {
    const chA = makeVoiceChannel(CH_A);
    const { guild, me, shardSend } = makeGuild({ botChannelId: CH_A, channels: [chA] });
    const client = { user: { id: BOT_ID }, guilds: { cache: new Map([[GUILD_ID, guild]]) } };
    const configStore = makeConfigStore(baseConfig({ stay247Enabled: true, stay247ChannelId: CH_A }));

    const player = {
      guildId: GUILD_ID,
      voiceChannelId: CH_A,
      destroy: vi.fn(async () => undefined),
    };

    const res = await destroyPlayerPreserving247(client, player, { configStore, reason: 'stop_command' });
    expect(res).toEqual({ destroyed: true, returnedTo247: true, seamless: true, channelId: CH_A });
    expect(player.destroy).toHaveBeenCalledWith('stop_command', false);
    expect(shardSend).not.toHaveBeenCalled();
    expect(me.voice.channelId).toBe(CH_A);
    expect(configStore.getState().music.stay247Enabled).toBe(true);
  });

  it('destroyPlayerPreserving247 moves directly B -> A without going through null when stopping in temp Channel B', async () => {
    const chA = makeVoiceChannel(CH_A);
    const chB = makeVoiceChannel(CH_B);
    const { guild, me, shardSend } = makeGuild({ botChannelId: CH_B, channels: [chA, chB] });
    const client = { user: { id: BOT_ID }, guilds: { cache: new Map([[GUILD_ID, guild]]) } };
    const configStore = makeConfigStore(baseConfig({ stay247Enabled: true, stay247ChannelId: CH_A }));

    const player = {
      guildId: GUILD_ID,
      voiceChannelId: CH_B,
      destroy: vi.fn(async () => undefined),
    };
    const sentChannels = [];
    shardSend.mockImplementation((payload) => {
      sentChannels.push(payload.d.channel_id);
      const prev = me.voice.channelId;
      me.voice.channelId = payload.d.channel_id;
      consumeVoiceTransition(GUILD_ID, prev, payload.d.channel_id);
    });

    const res = await destroyPlayerPreserving247(client, player, { configStore, reason: 'stop_command' });
    expect(res.destroyed).toBe(true);
    expect(res.returnedTo247).toBe(true);
    expect(player.destroy).toHaveBeenCalledWith('stop_command', false);
    expect(sentChannels).toEqual([CH_A]);
    expect(me.voice.channelId).toBe(CH_A);
  });

  it('TempVC only excludes our own bot (not other bots) and protects 24/7 when deleted with our bot inside', async () => {
    const chA = makeVoiceChannel(CH_A);
    const { guild, me, shardSend } = makeGuild({ botChannelId: CH_TEMP, channels: [chA] });
    const client = { user: { id: BOT_ID }, guilds: { cache: new Map([[GUILD_ID, guild]]) } };
    const configStore = makeConfigStore(baseConfig({ stay247Enabled: true, stay247ChannelId: CH_A }));

    shardSend.mockImplementation((payload) => {
      const prev = me.voice.channelId;
      me.voice.channelId = payload.d.channel_id;
      consumeVoiceTransition(GUILD_ID, prev, payload.d.channel_id);
    });

    await setTempChannelOwner(GUILD_ID, CH_TEMP, '123456789012345678', null);

    // Case 1: another bot is still inside -> must NOT delete temp VC
    const tempWithOtherBot = makeVoiceChannel(CH_TEMP, {
      client,
      members: makeMembersMap([
        { id: BOT_ID, user: { bot: true } },
        { id: OTHER_BOT_ID, user: { bot: true } },
      ]),
    });
    await handleVoiceStateUpdate(
      { guild, channel: tempWithOtherBot, member: null, client },
      { guild, channel: null, member: null, client },
      configStore,
      null
    );
    expect(tempWithOtherBot.delete).not.toHaveBeenCalled();

    // Case 2: only our bot remains -> delete temp VC, consume internal transition, and return to Channel A
    const tempOnlySelf = makeVoiceChannel(CH_TEMP, {
      client,
      members: makeMembersMap([{ id: BOT_ID, user: { bot: true } }]),
    });
    tempOnlySelf.delete.mockImplementation(async () => {
      me.voice.channelId = null;
      await handleVoice247StateUpdate(
        { guild, client, id: BOT_ID, channelId: CH_TEMP },
        { guild, client, id: BOT_ID, channelId: null },
        { configStore }
      );
    });
    await handleVoiceStateUpdate(
      { guild, channel: tempOnlySelf, member: null, client },
      { guild, channel: null, member: null, client },
      configStore,
      null
    );
    expect(tempOnlySelf.delete).toHaveBeenCalledTimes(1);
    expect(configStore.getState().music.stay247Enabled).toBe(true);
    expect(me.voice.channelId).toBe(CH_A);

    await cleanupDeletedTempChannel(GUILD_ID, CH_TEMP, null);
  });

  it('enforces permissions, blocks TempVC/master channel, and locks /play for non-admin users', async () => {
    const chA = makeVoiceChannel(CH_A);
    const chB = makeVoiceChannel(CH_B);
    const chMaster = makeVoiceChannel(CH_MASTER);
    const { guild, me, shardSend } = makeGuild({ botChannelId: null, channels: [chA, chB, chMaster] });
    const client = { user: { id: BOT_ID }, guilds: { cache: new Map([[GUILD_ID, guild]]) } };
    const configStore = makeConfigStore(baseConfig({ stay247Enabled: false, stay247ChannelId: '' }));
    client.configStore = configStore;

    shardSend.mockImplementation((payload) => {
      const prev = me.voice.channelId;
      me.voice.channelId = payload.d.channel_id;
      consumeVoiceTransition(GUILD_ID, prev, payload.d.channel_id);
    });

    const replies = [];
    const reply = vi.fn(async (msg) => {
      replies.push(typeof msg === 'string' ? msg : msg?.content);
      return { edit: vi.fn(async () => undefined) };
    });

    // Regular member cannot run /247 start
    await handleMusicCommand({
      message: {
        guild,
        client,
        member: { id: '555', permissions: makePerms([]), voice: { channelId: CH_A, channel: chA } },
        reply,
      },
      subcommand: '247',
      args: 'start',
      config: configStore.getState(),
      configStore,
    });
    expect(replies.at(-1)).toContain('Manage Server');

    // Admin cannot start 24/7 on TempVC master channel
    await handleMusicCommand({
      message: {
        guild,
        client,
        member: { id: '555', permissions: makePerms([PermissionFlagsBits.ManageGuild]), voice: { channelId: CH_MASTER, channel: chMaster } },
        reply,
      },
      subcommand: '247',
      args: 'start',
      config: configStore.getState(),
      configStore,
    });
    expect(replies.at(-1)).toContain('TempVC Master');

    // Admin starts 24/7 on Channel A (works even with no Lavalink manager)
    await handleMusicCommand({
      message: {
        guild,
        client,
        member: { id: '555', permissions: makePerms([PermissionFlagsBits.ManageGuild]), voice: { channelId: CH_A, channel: chA } },
        reply,
      },
      subcommand: '247',
      args: 'start',
      config: configStore.getState(),
      configStore,
    });
    expect(configStore.getState().music.stay247Enabled).toBe(true);
    expect(configStore.getState().music.stay247ChannelId).toBe(CH_A);
    expect(me.voice.channelId).toBe(CH_A);

    // Regular member in Channel B is blocked from /play while locked to Channel A
    _setLavalinkManagerForTest({
      getPlayer: () => null,
      nodeManager: { nodes: new Map() },
    });
    await handleMusicCommand({
      message: {
        guild,
        client,
        member: { id: '666', permissions: makePerms([]), voice: { channelId: CH_B, channel: chB } },
        reply,
      },
      subcommand: 'play',
      args: 'lofi',
      config: configStore.getState(),
      configStore,
    });
    expect(replies.at(-1)).toContain(`<#${CH_A}>`);

    // Slash definition includes /247 with start/stop/status subcommands
    const slash = buildSlashCommands(configStore.getState());
    const cmd247 = slash.find((c) => c.name === '247');
    expect(cmd247).toBeDefined();
    expect(cmd247.options.map((o) => o.name)).toEqual(['start', 'stop', 'status']);
  });

  it('syncGuildVoice247 always reads fresh config so stale jobs never override newer state', async () => {
    const chA = makeVoiceChannel(CH_A);
    const { guild, me, shardSend } = makeGuild({ botChannelId: CH_A, channels: [chA] });
    const client = { user: { id: BOT_ID }, guilds: { cache: new Map([[GUILD_ID, guild]]) } };
    const configStore = makeConfigStore(baseConfig({ stay247Enabled: false, stay247ChannelId: CH_A }));

    shardSend.mockImplementation((payload) => {
      const prev = me.voice.channelId;
      me.voice.channelId = payload.d.channel_id;
      consumeVoiceTransition(GUILD_ID, prev, payload.d.channel_id);
    });

    const res = await syncGuildVoice247(client, GUILD_ID, { configStore });
    expect(res.action).toBe('left_op4');
    expect(configStore.getGuildConfig).toHaveBeenCalledWith(GUILD_ID, { fresh: true });
    expect(me.voice.channelId).toBeNull();
  });
});
