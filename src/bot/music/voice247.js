import { ChannelType, PermissionFlagsBits, Status } from 'discord.js';
import { createMutexPool } from '../../asyncMutex.js';
import { isTempVoiceChannel } from '../tempVoice.js';

const SNOWFLAKE_PATTERN = /^\d{17,20}$/;

export const VOICE247_TRANSITION_TIMEOUT_MS = 6_000;
export const VOICE247_MOVE_BACK_DEBOUNCE_MS = 3_000;
export const VOICE247_EMPTY_PLAYER_IDLE_MS = 15_000;
export const VOICE247_LOOP_WINDOW_MS = 30_000;
export const VOICE247_LOOP_MAX_RETURNS = 2;
export const VOICE247_RESTORE_PACE_MS = 250;

const _guildLocks = createMutexPool();
const _pendingTransitions = new Map(); // guildId -> { expectedFrom, expectedTo, reason, expiresAt, timer, matched, resolve }
const _moveBackTimers = new Map();     // guildId -> Timeout
const _emptyIdleTimers = new Map();    // guildId -> Timeout
const _moveReturnHistory = new Map();  // guildId -> number[] (timestamps)
const _unhealthyShards = new Set();    // shardId
const _voiceSessionCache = new Map();  // guildId -> { channelId, voiceState, voiceServer, updatedAt }

/**
 * Cache bot's raw VOICE_STATE_UPDATE & VOICE_SERVER_UPDATE packets so a new
 * Lavalink player can attach in-place without leaving the voice channel.
 */
export function recordRawVoicePacket(packet, botUserId = null) {
  const type = packet?.t;
  const d = packet?.d;
  if (!d?.guild_id) return;
  const guildId = String(d.guild_id);

  if (type === 'VOICE_STATE_UPDATE') {
    if (botUserId && String(d.user_id) !== String(botUserId)) return;
    if (!d.channel_id) {
      _voiceSessionCache.delete(guildId);
      return;
    }
    const existing = _voiceSessionCache.get(guildId);
    const nextChannelId = String(d.channel_id);
    const channelChanged = Boolean(existing?.channelId && existing.channelId !== nextChannelId);
    _voiceSessionCache.set(guildId, {
      channelId: nextChannelId,
      voiceState: packet,
      voiceServer: channelChanged ? null : (existing?.voiceServer ?? null),
      updatedAt: Date.now(),
    });
    return;
  }

  if (type === 'VOICE_SERVER_UPDATE') {
    const existing = _voiceSessionCache.get(guildId);
    _voiceSessionCache.set(guildId, {
      channelId: existing?.channelId ?? null,
      voiceState: existing?.voiceState ?? null,
      voiceServer: packet,
      updatedAt: Date.now(),
    });
  }
}

export function getCachedVoiceSession(guildId, expectedChannelId = null) {
  const cached = _voiceSessionCache.get(String(guildId));
  if (!cached || !cached.voiceState || !cached.voiceServer) return null;
  if (expectedChannelId && cached.channelId !== String(expectedChannelId)) return null;
  if (!cached.voiceState.d?.session_id || !cached.voiceServer.d?.token || !cached.voiceServer.d?.endpoint) {
    return null;
  }
  return cached;
}

export function clearCachedVoiceSession(guildId) {
  _voiceSessionCache.delete(String(guildId));
}

export function clearAllCachedVoiceSessions() {
  _voiceSessionCache.clear();
}

/**
 * Attach a newly-created Lavalink player to the channel the bot is already sitting in
 * by replaying cached VOICE_STATE_UPDATE -> VOICE_SERVER_UPDATE (0 OP 4 packets sent).
 */
export async function attachLavalinkPlayerInPlace(manager, player, guildId, targetChannelId) {
  if (!manager || !player || typeof manager.sendRawData !== 'function') {
    return { attached: false, reason: 'manager_unavailable' };
  }
  const cached = getCachedVoiceSession(guildId, targetChannelId);
  if (!cached) {
    return { attached: false, reason: 'no_cache' };
  }
  await manager.sendRawData(cached.voiceState);
  await manager.sendRawData(cached.voiceServer);
  player.voiceChannelId = String(targetChannelId);
  player.voice = {
    ...(player.voice ?? {}),
    channelId: String(targetChannelId),
    sessionId: cached.voiceState.d.session_id,
    token: cached.voiceServer.d.token,
    endpoint: cached.voiceServer.d.endpoint,
  };
  return { attached: true };
}

const sleep = (ms) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  t.unref?.();
});

export function withVoice247Lock(guildId, fn) {
  return _guildLocks(String(guildId), fn);
}

export function markShardUnhealthy(shardId) {
  _unhealthyShards.add(shardId ?? 0);
}

export function markShardHealthy(shardId) {
  _unhealthyShards.delete(shardId ?? 0);
}

export function isShardReconnecting(guild) {
  const shardId = guild?.shardId ?? guild?.shard?.id ?? 0;
  if (_unhealthyShards.has(shardId)) return true;
  const shardStatus = guild?.shard?.status;
  if (shardStatus !== undefined && shardStatus !== null && shardStatus !== Status.Ready) {
    return true;
  }
  return false;
}

export function clearVoiceTransition(guildId) {
  const key = String(guildId);
  const existing = _pendingTransitions.get(key);
  if (existing) {
    clearTimeout(existing.timer);
    _pendingTransitions.delete(key);
  }
}

function clearGuildTimers(guildId) {
  const key = String(guildId);
  const moveTimer = _moveBackTimers.get(key);
  if (moveTimer) {
    clearTimeout(moveTimer);
    _moveBackTimers.delete(key);
  }
  const emptyTimer = _emptyIdleTimers.get(key);
  if (emptyTimer) {
    clearTimeout(emptyTimer);
    _emptyIdleTimers.delete(key);
  }
}

/**
 * Register a guild-scoped expected VoiceStateUpdate transition.
 * Automatically removed the instant the matching event arrives (or on timeout).
 */
export function expectVoiceTransition(
  guildId,
  { expectedFrom = undefined, expectedTo = undefined, reason = 'internal', timeoutMs = VOICE247_TRANSITION_TIMEOUT_MS } = {}
) {
  const key = String(guildId);
  const prev = _pendingTransitions.get(key);
  if (prev) {
    clearTimeout(prev.timer);
    _pendingTransitions.delete(key);
    prev.resolve({ matched: false, superseded: true });
  }

  let resolveFn;
  const promise = new Promise((resolve) => {
    resolveFn = resolve;
  });

  const entry = {
    expectedFrom,
    expectedTo,
    reason,
    expiresAt: Date.now() + timeoutMs,
    matched: false,
    timer: null,
    resolve: (result) => {
      if (!entry.matched) {
        entry.matched = true;
        resolveFn(result);
      }
    },
  };

  entry.timer = setTimeout(() => {
    if (_pendingTransitions.get(key) === entry) {
      _pendingTransitions.delete(key);
      entry.resolve({ matched: false, timeout: true, reason });
    }
  }, timeoutMs);
  entry.timer.unref?.();

  _pendingTransitions.set(key, entry);
  return { promise, entry };
}

/**
 * Match and immediately consume a pending transition guard for the guild.
 * Returns the matched reason string, or null if unexpected/external.
 */
export function consumeVoiceTransition(guildId, oldChId, newChId) {
  const key = String(guildId);
  const entry = _pendingTransitions.get(key);
  if (!entry) return null;

  if (Date.now() > entry.expiresAt) {
    clearTimeout(entry.timer);
    _pendingTransitions.delete(key);
    return null;
  }

  const fromOk = entry.expectedFrom === undefined || entry.expectedFrom === oldChId;
  const toOk = entry.expectedTo === undefined || entry.expectedTo === newChId;
  if (fromOk && toOk) {
    clearTimeout(entry.timer);
    _pendingTransitions.delete(key);
    entry.resolve({ matched: true, reason: entry.reason, oldChId, newChId });
    return entry.reason;
  }
  return null;
}

export function canManageVoice247(member, guild) {
  if (!member) return false;
  if (guild?.ownerId && member.id === guild.ownerId) return true;
  const perms = member.permissions;
  if (!perms || typeof perms.has !== 'function') return false;
  return perms.has(PermissionFlagsBits.Administrator) || perms.has(PermissionFlagsBits.ManageGuild);
}

export function sendVoiceGatewayOp4(guild, channelId, { selfMute = false, selfDeaf = true } = {}) {
  if (!guild?.shard || typeof guild.shard.send !== 'function') {
    return false;
  }
  guild.shard.send({
    op: 4,
    d: {
      guild_id: guild.id,
      channel_id: channelId ?? null,
      self_mute: selfMute,
      self_deaf: selfDeaf,
    },
  });
  return true;
}

function getBotMember(guild) {
  return guild?.members?.me ?? null;
}

function isPlayerActive(player) {
  if (!player) return false;
  return Boolean(player.playing || player.paused || (Array.isArray(player.queue?.tracks) && player.queue.tracks.length > 0));
}

function hasNonSelfMembers(channel, selfId) {
  if (!channel?.members) return false;
  if (typeof channel.members.filter === 'function') {
    return channel.members.filter((m) => m.id !== selfId).size > 0;
  }
  if (typeof channel.members.values === 'function') {
    for (const m of channel.members.values()) {
      if (m.id !== selfId) return true;
    }
    return false;
  }
  return false;
}

export async function validateVoice247Channel(guild, channelId, { redis = null, requireSpeak = false, config = null } = {}) {
  const id = String(channelId ?? '').trim();
  if (!SNOWFLAKE_PATTERN.test(id)) {
    return { ok: false, reason: 'INVALID_ID', message: 'ID kênh Voice không hợp lệ.' };
  }
  if (!guild) {
    return { ok: false, reason: 'GUILD_NOT_FOUND', message: 'Không tìm thấy máy chủ.' };
  }
  if (config?.tempVcMasterChannelId && String(config.tempVcMasterChannelId) === id) {
    return { ok: false, reason: 'TEMP_VC_MASTER', message: 'Không thể bật treo 24/7 trong kênh Join-to-Create (TempVC Master).' };
  }

  let channel = guild.channels?.cache?.get(id) ?? null;
  if (!channel && typeof guild.channels?.fetch === 'function') {
    channel = await guild.channels.fetch(id).catch(() => null);
  }
  if (!channel) {
    return { ok: false, reason: 'NOT_FOUND', message: 'Không tìm thấy kênh Voice này trong máy chủ.' };
  }
  if (channel.type !== ChannelType.GuildVoice) {
    return { ok: false, reason: 'WRONG_TYPE', message: 'Chỉ hỗ trợ treo 24/7 trong **Voice Channel thường** (không hỗ trợ Stage/Text).' };
  }

  const isTemp = await isTempVoiceChannel(guild.id, id, redis);
  if (isTemp) {
    return { ok: false, reason: 'TEMP_VC', message: 'Không thể bật treo 24/7 trong kênh thoại tạm thời (TempVC).' };
  }

  const me = getBotMember(guild) ?? (typeof guild.members?.fetchMe === 'function' ? await guild.members.fetchMe().catch(() => null) : null);
  const perms = me && typeof channel.permissionsFor === 'function' ? channel.permissionsFor(me) : null;
  if (perms) {
    if (!perms.has(PermissionFlagsBits.ViewChannel) || !perms.has(PermissionFlagsBits.Connect)) {
      return { ok: false, reason: 'MISSING_PERMS', message: 'Bot thiếu quyền **View Channel** hoặc **Connect** trong kênh Voice này.' };
    }
    if (requireSpeak && !perms.has(PermissionFlagsBits.Speak)) {
      return { ok: false, reason: 'MISSING_SPEAK', message: 'Bot thiếu quyền **Speak** trong kênh Voice này.' };
    }
    const isAlreadyInChannel = me?.voice?.channelId === id;
    if (channel.full && !isAlreadyInChannel && !perms.has(PermissionFlagsBits.MoveMembers)) {
      return { ok: false, reason: 'CHANNEL_FULL', message: 'Kênh Voice đã đầy người nên bot không thể vào.' };
    }
  }

  return { ok: true, channel };
}

async function readFreshGuildConfig(configStore, guildId) {
  if (!configStore || typeof configStore.getGuildConfig !== 'function') return null;
  try {
    return await configStore.getGuildConfig(guildId, { fresh: true });
  } catch {
    return configStore.getGuildConfig(guildId).catch(() => null);
  }
}

async function disableVoice247InConfig(configStore, guildId, reason) {
  if (!configStore || typeof configStore.updateGuildConfig !== 'function') return false;
  try {
    const current = await readFreshGuildConfig(configStore, guildId);
    const currentMusic = current?.music ?? {};
    if (!currentMusic.stay247Enabled) return true;
    await configStore.updateGuildConfig(guildId, {
      music: {
        ...currentMusic,
        stay247Enabled: false,
      },
    });
    console.log(`[voice247] Disabled 24/7 for guild ${guildId} (${reason})`);
    return true;
  } catch (err) {
    console.error(`[voice247] Failed to disable 24/7 for guild ${guildId}:`, err?.message ?? err);
    return false;
  }
}

async function joinChannelViaOp4(guild, targetChannelId, reason = 'voice247_join', timeoutMs = VOICE247_TRANSITION_TIMEOUT_MS) {
  const currentChId = getBotMember(guild)?.voice?.channelId ?? null;
  if (currentChId === targetChannelId) {
    return { ok: true, alreadyInChannel: true };
  }
  const wait = expectVoiceTransition(guild.id, {
    expectedFrom: currentChId,
    expectedTo: targetChannelId,
    reason,
    timeoutMs,
  });
  const sent = sendVoiceGatewayOp4(guild, targetChannelId, { selfMute: false, selfDeaf: true });
  if (!sent) {
    clearVoiceTransition(guild.id);
    return { ok: false, reason: 'NO_SHARD' };
  }
  const result = await wait.promise;
  return { ok: Boolean(result.matched || getBotMember(guild)?.voice?.channelId === targetChannelId), result };
}

async function leaveChannelViaOp4(guild, currentChId, reason = 'voice247_leave', timeoutMs = VOICE247_TRANSITION_TIMEOUT_MS) {
  if (!currentChId) return { ok: true, alreadyLeft: true };
  const wait = expectVoiceTransition(guild.id, {
    expectedFrom: currentChId,
    expectedTo: null,
    reason,
    timeoutMs,
  });
  const sent = sendVoiceGatewayOp4(guild, null);
  if (!sent) {
    clearVoiceTransition(guild.id);
    return { ok: false, reason: 'NO_SHARD' };
  }
  const result = await wait.promise;
  return { ok: Boolean(result.matched || !getBotMember(guild)?.voice?.channelId), result };
}

/**
 * Prepare handoff from pure OP 4 idle stay -> Lavalink player.connect().
 * Empirically verified: Discord omits VOICE_SERVER_UPDATE when calling player.connect()
 * directly into the channel already occupied via OP 4, leaving player.connected=false.
 * Must be called while holding withVoice247Lock(guild.id).
 */
export async function prepareVoiceHandoffForLavalink(
  guild,
  targetChannelId,
  { configStore = null, redis = null, existingPlayer = null, timeoutMs = VOICE247_TRANSITION_TIMEOUT_MS } = {}
) {
  const guildId = guild.id;
  const currentChId = getBotMember(guild)?.voice?.channelId ?? null;
  let leftFromOp4 = false;

  // Already seated via OP 4 without an active Lavalink player: leave via OP 4 first and await VOICE_STATE_UPDATE
  if (currentChId && (!existingPlayer || !existingPlayer.connected)) {
    const leaveRes = await leaveChannelViaOp4(guild, currentChId, 'handoff_to_lavalink_leave', timeoutMs);
    leftFromOp4 = leaveRes.ok || !getBotMember(guild)?.voice?.channelId;
  }

  // Pre-register expected transition for player.connect() only when we have a live shard to emit VoiceStateUpdate
  const hasShard = Boolean(guild?.shard && typeof guild.shard.send === 'function');
  const connectGuard = (leftFromOp4 || hasShard)
    ? expectVoiceTransition(guildId, {
        expectedFrom: getBotMember(guild)?.voice?.channelId ?? null,
        expectedTo: targetChannelId,
        reason: 'handoff_to_lavalink_connect',
        timeoutMs,
      })
    : null;

  const restoreOnConnectFailure = async (failedPlayer = null) => {
    clearVoiceTransition(guildId);
    if (failedPlayer && typeof failedPlayer.destroy === 'function') {
      const ch = getBotMember(guild)?.voice?.channelId ?? null;
      if (ch) {
        expectVoiceTransition(guildId, { expectedFrom: ch, expectedTo: null, reason: 'handoff_rollback_destroy', timeoutMs });
      }
      await failedPlayer.destroy().catch(() => null);
      clearVoiceTransition(guildId);
    }

    if (!configStore) return { restored: false };
    const cfg = await readFreshGuildConfig(configStore, guildId);
    const stayEnabled = Boolean(cfg?.music?.stay247Enabled);
    const stayChannelId = String(cfg?.music?.stay247ChannelId ?? '').trim();
    if (!stayEnabled || !stayChannelId) {
      if (leftFromOp4) return { restored: false };
      return { restored: false };
    }
    const validation = await validateVoice247Channel(guild, stayChannelId, { redis, config: cfg });
    if (!validation.ok) {
      await disableVoice247InConfig(configStore, guildId, `rollback_${validation.reason}`);
      return { restored: false, disabled: true };
    }
    const joined = await joinChannelViaOp4(guild, stayChannelId, 'handoff_rollback_op4', timeoutMs);
    return { restored: joined.ok, channelId: stayChannelId };
  };

  return {
    leftFromOp4,
    awaitConnect: () => (connectGuard ? connectGuard.promise : Promise.resolve({ matched: false, skipped: true })),
    clearConnectGuard: () => clearVoiceTransition(guildId),
    restoreOnConnectFailure,
  };
}

/**
 * Destroy a Lavalink player cleanly and, if 24/7 is still enabled,
 * immediately return to the configured 24/7 channel via pure OP 4.
 */
export async function destroyPlayerPreserving247(
  client,
  player,
  { guildId: fallbackGuildId = null, configStore = null, redis = null, reason = 'stop', timeoutMs = VOICE247_TRANSITION_TIMEOUT_MS } = {}
) {
  if (!player) return { destroyed: false, returnedTo247: false };
  const guildId = player.guildId ?? fallbackGuildId;
  if (!guildId) {
    await player.destroy?.().catch?.(() => null);
    return { destroyed: true, returnedTo247: false };
  }

  return withVoice247Lock(guildId, async () => {
    clearGuildTimers(guildId);
    const guild = client?.guilds?.cache?.get(guildId) ?? null;
    const currentChId = getBotMember(guild)?.voice?.channelId ?? player.voiceChannelId ?? null;
    const effectiveConfigStore = configStore ?? client?.configStore ?? null;
    const effectiveRedis = redis ?? client?.redis ?? null;

    let stayEnabled = false;
    let stayChannelId = '';
    let cfg = null;
    if (guild && effectiveConfigStore) {
      cfg = await readFreshGuildConfig(effectiveConfigStore, guildId);
      stayEnabled = Boolean(cfg?.music?.stay247Enabled);
      stayChannelId = String(cfg?.music?.stay247ChannelId ?? '').trim();
    }

    if (guild && effectiveConfigStore && stayEnabled && stayChannelId) {
      const validation = await validateVoice247Channel(guild, stayChannelId, { redis: effectiveRedis, config: cfg });
      if (!validation.ok) {
        await disableVoice247InConfig(effectiveConfigStore, guildId, validation.reason);
        let leaveGuard = null;
        if (currentChId) {
          leaveGuard = expectVoiceTransition(guildId, {
            expectedFrom: currentChId,
            expectedTo: null,
            reason: `destroy_disable_${reason}`,
            timeoutMs,
          });
        }
        await player.destroy?.(reason, true)?.catch?.(() => null);
        if (leaveGuard) await leaveGuard.promise;
        return { destroyed: true, returnedTo247: false, disabled: true, validationReason: validation.reason };
      }

      // Seamless destroy: drop Lavalink player WITHOUT sending OP 4 channel_id: null
      await player.destroy?.(reason, false)?.catch?.(() => null);

      if (currentChId === stayChannelId) {
        return { destroyed: true, returnedTo247: true, seamless: true, channelId: stayChannelId };
      }

      // Direct move B -> A without going through null
      const joined = await joinChannelViaOp4(guild, stayChannelId, `return_247_${reason}`, timeoutMs);
      return { destroyed: true, returnedTo247: joined.ok, channelId: stayChannelId };
    }

    let leaveGuard = null;
    if (currentChId) {
      leaveGuard = expectVoiceTransition(guildId, {
        expectedFrom: currentChId,
        expectedTo: null,
        reason: `destroy_${reason}`,
        timeoutMs,
      });
    }
    await player.destroy?.(reason, true)?.catch?.(() => null);
    if (leaveGuard) {
      await leaveGuard.promise;
    }
    return { destroyed: true, returnedTo247: false };
  });
}

/**
 * Ensure the bot returns to its configured 24/7 channel after a non-player event
 * (e.g., TempVC deletion while bot was seated inside).
 */
export async function returnToVoice247AfterPlayerEnd(
  client,
  guildId,
  { configStore = null, redis = null, reason = 'restore', getPlayer = null, timeoutMs = VOICE247_TRANSITION_TIMEOUT_MS } = {}
) {
  if (!client || !guildId) return { restored: false };
  return withVoice247Lock(guildId, async () => {
    const guild = client.guilds?.cache?.get(guildId) ?? null;
    const effectiveConfigStore = configStore ?? client.configStore ?? null;
    const effectiveRedis = redis ?? client.redis ?? null;
    if (!guild || !effectiveConfigStore) return { restored: false };

    const activePlayer = typeof getPlayer === 'function' ? getPlayer(guildId) : null;
    if (isPlayerActive(activePlayer)) return { restored: false, skipped: 'player_active' };

    const cfg = await readFreshGuildConfig(effectiveConfigStore, guildId);
    const stayEnabled = Boolean(cfg?.music?.stay247Enabled);
    const stayChannelId = String(cfg?.music?.stay247ChannelId ?? '').trim();
    if (!stayEnabled || !stayChannelId) return { restored: false };

    const validation = await validateVoice247Channel(guild, stayChannelId, { redis: effectiveRedis, config: cfg });
    if (!validation.ok) {
      await disableVoice247InConfig(effectiveConfigStore, guildId, validation.reason);
      return { restored: false, disabled: true, validationReason: validation.reason };
    }

    const joined = await joinChannelViaOp4(guild, stayChannelId, reason, timeoutMs);
    return { restored: joined.ok, channelId: stayChannelId };
  });
}

/**
 * Reconcile bot's voice state with the LATEST configStore state for one guild.
 * Always reads fresh config so stale queued sync_voice_247 jobs never override newer state.
 */
export async function syncGuildVoice247(
  client,
  guildId,
  { configStore = null, redis = null, getPlayer = null, timeoutMs = VOICE247_TRANSITION_TIMEOUT_MS } = {}
) {
  if (!client || !guildId) return { ok: false, reason: 'INVALID_ARGS' };

  return withVoice247Lock(guildId, async () => {
    clearGuildTimers(guildId);
    const effectiveConfigStore = configStore ?? client.configStore ?? null;
    const effectiveRedis = redis ?? client.redis ?? null;
    if (!effectiveConfigStore) return { ok: false, reason: 'NO_CONFIG_STORE' };

    let guild = client.guilds?.cache?.get(guildId) ?? null;
    if (!guild && typeof client.guilds?.fetch === 'function') {
      guild = await client.guilds.fetch(guildId).catch(() => null);
    }
    if (!guild) return { ok: false, reason: 'GUILD_NOT_FOUND' };

    const cfg = await readFreshGuildConfig(effectiveConfigStore, guildId);
    const stayEnabled = Boolean(cfg?.music?.stay247Enabled);
    const stayChannelId = String(cfg?.music?.stay247ChannelId ?? '').trim();
    const activePlayer = typeof getPlayer === 'function' ? getPlayer(guildId) : null;

    if (!stayEnabled || !stayChannelId) {
      // If a player is actively playing music, do not cut off playback just because 24/7 was turned off
      if (isPlayerActive(activePlayer)) {
        return { ok: true, action: 'disabled_keep_active_player' };
      }
      if (activePlayer && typeof activePlayer.destroy === 'function') {
        const currentCh = getBotMember(guild)?.voice?.channelId ?? activePlayer.voiceChannelId ?? null;
        const leaveWait = currentCh
          ? expectVoiceTransition(guildId, { expectedFrom: currentCh, expectedTo: null, reason: 'sync_disable_destroy', timeoutMs })
          : null;
        await activePlayer.destroy().catch(() => null);
        if (leaveWait) await leaveWait.promise;
        return { ok: true, action: 'left_destroyed_player' };
      }
      const currentCh = getBotMember(guild)?.voice?.channelId ?? null;
      if (currentCh) {
        const left = await leaveChannelViaOp4(guild, currentCh, 'sync_disable_leave', timeoutMs);
        return { ok: left.ok, action: 'left_op4' };
      }
      return { ok: true, action: 'already_idle' };
    }

    const validation = await validateVoice247Channel(guild, stayChannelId, { redis: effectiveRedis, config: cfg });
    if (!validation.ok) {
      await disableVoice247InConfig(effectiveConfigStore, guildId, validation.reason);
      if (!isPlayerActive(activePlayer)) {
        const currentCh = getBotMember(guild)?.voice?.channelId ?? null;
        if (currentCh) await leaveChannelViaOp4(guild, currentCh, 'sync_invalid_channel_leave', timeoutMs);
      }
      return { ok: false, disabled: true, reason: validation.reason, message: validation.message };
    }

    // If music is currently playing on a player, don't yank it mid-song
    if (isPlayerActive(activePlayer)) {
      return { ok: true, action: 'kept_active_player', channelId: stayChannelId };
    }

    const currentCh = getBotMember(guild)?.voice?.channelId ?? null;
    if (activePlayer && typeof activePlayer.destroy === 'function') {
      const leaveWait = currentCh
        ? expectVoiceTransition(guildId, { expectedFrom: currentCh, expectedTo: null, reason: 'sync_move_destroy', timeoutMs })
        : null;
      await activePlayer.destroy().catch(() => null);
      if (leaveWait) await leaveWait.promise;
    }

    const joinRes = await joinChannelViaOp4(guild, stayChannelId, 'sync_enable_join', timeoutMs);
    return {
      ok: joinRes.ok,
      action: joinRes.alreadyInChannel ? 'already_in_channel' : 'joined_op4',
      channelId: stayChannelId,
    };
  });
}

/**
 * Restore 24/7 stays across all cached guilds (called on ClientReady, ShardReady, ShardResume).
 */
export async function restoreAllVoice247(
  client,
  { configStore = null, redis = null, getPlayer = null, paceMs = VOICE247_RESTORE_PACE_MS } = {}
) {
  if (!client?.guilds?.cache) return { restored: 0, disabled: 0, skipped: 0 };
  const effectiveConfigStore = configStore ?? client.configStore ?? null;
  if (!effectiveConfigStore) return { restored: 0, disabled: 0, skipped: 0 };

  let restored = 0;
  let disabled = 0;
  let skipped = 0;

  for (const guild of [...client.guilds.cache.values()]) {
    const cfg = await readFreshGuildConfig(effectiveConfigStore, guild.id);
    if (!cfg?.music?.stay247Enabled || !cfg?.music?.stay247ChannelId) {
      skipped += 1;
      continue;
    }
    const res = await syncGuildVoice247(client, guild.id, { configStore: effectiveConfigStore, redis, getPlayer });
    if (res.disabled) disabled += 1;
    else if (res.ok) restored += 1;
    if (paceMs > 0) await sleep(paceMs);
  }

  return { restored, disabled, skipped };
}

function recordAndCheckMoveLoop(guildId, now = Date.now()) {
  const key = String(guildId);
  const cutoff = now - VOICE247_LOOP_WINDOW_MS;
  const history = (_moveReturnHistory.get(key) ?? []).filter((ts) => ts >= cutoff);
  if (history.length >= VOICE247_LOOP_MAX_RETURNS) {
    _moveReturnHistory.set(key, history);
    return true; // exceeded limit -> pause moving back, keep Channel A config
  }
  history.push(now);
  _moveReturnHistory.set(key, history);
  return false;
}

/**
 * Handle Discord VoiceStateUpdate for 24/7 voice stay:
 * - Consumes exact-match internal transition flags immediately.
 * - Releases Lavalink player early when all humans leave (keeping OP 4 stay).
 * - External disconnect while shard is healthy -> disables 24/7 until next /247 start.
 * - External disconnect while shard is reconnecting -> keeps config intact for ShardResume/ShardReady restore.
 * - External move while idle -> debounced return to Channel A (anti-loop pauses move-back while keeping Channel A config).
 */
export async function handleVoice247StateUpdate(
  oldState,
  newState,
  {
    configStore = null,
    redis = null,
    getPlayer = null,
    moveBackDebounceMs = VOICE247_MOVE_BACK_DEBOUNCE_MS,
    emptyIdleMs = VOICE247_EMPTY_PLAYER_IDLE_MS,
  } = {}
) {
  const guild = newState?.guild ?? oldState?.guild;
  const client = newState?.client ?? oldState?.client;
  const selfId = client?.user?.id;
  if (!guild || !selfId) return { handled: false };

  const guildId = guild.id;
  const effectiveConfigStore = configStore ?? client?.configStore ?? null;
  const effectiveRedis = redis ?? client?.redis ?? null;
  const userId = newState?.id ?? oldState?.id;

  // Non-bot member changed channel: manage idle Lavalink player release when 24/7 is enabled
  if (userId !== selfId) {
    const player = typeof getPlayer === 'function' ? getPlayer(guildId) : null;
    if (!player) return { handled: false };
    const botChId = getBotMember(guild)?.voice?.channelId ?? player.voiceChannelId ?? null;
    if (!botChId) return { handled: false };

    const botChannel = guild.channels?.cache?.get(botChId) ?? null;
    const stillHasOthers = hasNonSelfMembers(botChannel, selfId);
    if (stillHasOthers) {
      const existing = _emptyIdleTimers.get(guildId);
      if (existing) {
        clearTimeout(existing);
        _emptyIdleTimers.delete(guildId);
      }
      return { handled: false };
    }

    if (_emptyIdleTimers.has(guildId)) return { handled: true, action: 'empty_timer_already_running' };
    const cfg = effectiveConfigStore ? await readFreshGuildConfig(effectiveConfigStore, guildId) : null;
    if (!cfg?.music?.stay247Enabled) return { handled: false };

    const timer = setTimeout(() => {
      _emptyIdleTimers.delete(guildId);
      const latestPlayer = typeof getPlayer === 'function' ? getPlayer(guildId) : null;
      if (!latestPlayer) return;
      const latestBotChId = getBotMember(guild)?.voice?.channelId ?? latestPlayer.voiceChannelId ?? null;
      const latestChannel = latestBotChId ? guild.channels?.cache?.get(latestBotChId) : null;
      if (latestChannel && hasNonSelfMembers(latestChannel, selfId)) return;
      destroyPlayerPreserving247(client, latestPlayer, {
        configStore: effectiveConfigStore,
        redis: effectiveRedis,
        reason: 'empty_channel',
      }).catch((err) => console.error('[voice247] empty-channel release error:', err?.message ?? err));
    }, emptyIdleMs);
    timer.unref?.();
    _emptyIdleTimers.set(guildId, timer);
    return { handled: true, action: 'empty_timer_scheduled' };
  }

  // Bot's own VoiceStateUpdate
  const oldChId = oldState?.channelId ?? null;
  const newChId = newState?.channelId ?? null;

  // 1. Exact-match internal transition guard
  const matchedReason = consumeVoiceTransition(guildId, oldChId, newChId);
  if (matchedReason) {
    return { handled: true, action: 'internal_transition', reason: matchedReason };
  }

  if (!effectiveConfigStore) return { handled: false };

  // 2. Unexpected disconnect (channel -> null)
  if (oldChId && !newChId) {
    clearGuildTimers(guildId);
    const cfg = await readFreshGuildConfig(effectiveConfigStore, guildId);
    if (!cfg?.music?.stay247Enabled) {
      return { handled: false };
    }
    if (isShardReconnecting(guild)) {
      console.log(`[voice247] Guild ${guildId} voice dropped during shard reconnect — preserving 24/7 config.`);
      return { handled: true, action: 'deferred_shard_reconnect' };
    }
    const activePlayer = typeof getPlayer === 'function' ? getPlayer(guildId) : null;
    if (activePlayer && typeof activePlayer.destroy === 'function') {
      await activePlayer.destroy().catch(() => null);
    }
    _moveReturnHistory.delete(guildId);
    await disableVoice247InConfig(effectiveConfigStore, guildId, 'external_disconnect');
    return { handled: true, action: 'disabled_external_disconnect' };
  }

  // 3. Unexpected move to another channel while idle
  if (oldChId && newChId && oldChId !== newChId) {
    const cfg = await readFreshGuildConfig(effectiveConfigStore, guildId);
    const stayEnabled = Boolean(cfg?.music?.stay247Enabled);
    const stayChannelId = String(cfg?.music?.stay247ChannelId ?? '').trim();
    if (!stayEnabled || !stayChannelId) return { handled: false };

    if (newChId === stayChannelId) {
      const pending = _moveBackTimers.get(guildId);
      if (pending) {
        clearTimeout(pending);
        _moveBackTimers.delete(guildId);
      }
      return { handled: true, action: 'returned_to_home' };
    }

    const activePlayer = typeof getPlayer === 'function' ? getPlayer(guildId) : null;
    if (isPlayerActive(activePlayer)) {
      // Do not yank bot back while music is actively playing
      return { handled: true, action: 'move_ignored_player_active' };
    }

    if (recordAndCheckMoveLoop(guildId)) {
      console.warn(`[voice247] Anti-loop triggered in guild ${guildId}: paused moving back from ${newChId} (keeping configured channel ${stayChannelId}).`);
      return { handled: true, action: 'move_back_paused_anti_loop', channelId: newChId, configuredChannelId: stayChannelId };
    }

    const prevTimer = _moveBackTimers.get(guildId);
    if (prevTimer) clearTimeout(prevTimer);

    const timer = setTimeout(() => {
      _moveBackTimers.delete(guildId);
      withVoice247Lock(guildId, async () => {
        const latestPlayer = typeof getPlayer === 'function' ? getPlayer(guildId) : null;
        if (isPlayerActive(latestPlayer)) return;
        const currentCh = getBotMember(guild)?.voice?.channelId ?? null;
        if (currentCh !== newChId) return;
        const latestCfg = await readFreshGuildConfig(effectiveConfigStore, guildId);
        if (!latestCfg?.music?.stay247Enabled || String(latestCfg?.music?.stay247ChannelId ?? '').trim() !== stayChannelId) {
          return;
        }
        const validation = await validateVoice247Channel(guild, stayChannelId, { redis: effectiveRedis, config: latestCfg });
        if (!validation.ok) {
          await disableVoice247InConfig(effectiveConfigStore, guildId, validation.reason);
          return;
        }
        await joinChannelViaOp4(guild, stayChannelId, 'move_back_to_247');
      }).catch((err) => console.error('[voice247] move-back error:', err?.message ?? err));
    }, moveBackDebounceMs);
    timer.unref?.();
    _moveBackTimers.set(guildId, timer);

    return { handled: true, action: 'move_back_scheduled', targetChannelId: stayChannelId };
  }

  return { handled: false };
}

export function cleanupVoice247() {
  for (const entry of _pendingTransitions.values()) {
    clearTimeout(entry.timer);
    entry.resolve({ matched: false, cleanup: true });
  }
  _pendingTransitions.clear();
  for (const timer of _moveBackTimers.values()) clearTimeout(timer);
  _moveBackTimers.clear();
  for (const timer of _emptyIdleTimers.values()) clearTimeout(timer);
  _emptyIdleTimers.clear();
}

export function _resetVoice247ForTest() {
  cleanupVoice247();
  _moveReturnHistory.clear();
  _unhealthyShards.clear();
  _voiceSessionCache.clear();
}
