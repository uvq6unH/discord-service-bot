/**
 * bot.js — Discord Client factory
 *
 * createBot(configStore, stateStore, redis?) → discord.js Client
 *
 * Tất cả logic phụ đã tách vào sub-modules:
 *   src/bot/emojiMap.js       → resolveEmojiNames
 *   src/bot/reminderWorker.js → startReminderWorker
 *   src/bot/xpHandler.js      → handleXp
 *   src/bot/autoMod.js        → runAutoMod, runMentionReact
 */

import {
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  PermissionFlagsBits,
  ActivityType,
} from 'discord.js';

import { CommandCooldowns, formatRetryAfter } from './cooldowns.js';
import { buildSlashCommands }                  from './bot/slash.js';
import { formatMessage, sendLog }              from './bot/logging.js';
import { runBuiltInCommand }                   from './bot/commands.js';
import { sanitizeAnnouncementText, memberCanUseCommand } from './commandAccess.js';
import { handleComponentInteraction }          from './bot/interactions.js';
import { handleMusicCommand }                  from './bot/commands/handlers/music.js';
import {
  initLavalink,
  forwardVoiceEvent,
  getLavalinkHealthStatus,
  stopLavalinkAutoDiscovery,
} from './bot/music/lavalink.js';
import { startReminderWorker, stopReminderWorker } from './bot/reminderWorker.js';
import { startEsportsWorker }                  from './bot/esportsWorker.js';
import { startCounterRefreshLoop }              from './bot/services/countersEngine.js';
import { handleVoiceStateUpdate }             from './bot/tempVoice.js';
import { handleXp }                            from './bot/xpHandler.js';
import { runAutoMod, runMentionReact }         from './bot/autoMod.js';
import { activeQuizSessions, buildQuizEmbed }  from './bot/lolQuiz.js';
import { defaultConfig }                       from './configDefaults.js';
import { setGuildLifecycle }                   from './guildLifecycle.js';

export function extractApplicationOwnerIds(botClient) {
  const owner = botClient?.application?.owner;
  if (!owner) return [];

  if (owner.members) {
    const ids = new Set();
    if (owner.ownerId) ids.add(String(owner.ownerId));
    if (typeof owner.members.keys === 'function') {
      for (const memberId of owner.members.keys()) {
        if (memberId) ids.add(String(memberId));
      }
    } else if (Array.isArray(owner.members)) {
      for (const m of owner.members) {
        const id = m?.id ?? m?.user?.id;
        if (id) ids.add(String(id));
      }
    } else if (typeof owner.members === 'object') {
      for (const memberId of Object.keys(owner.members)) {
        if (memberId) ids.add(String(memberId));
      }
    }
    return [...ids];
  }

  return owner.id ? [String(owner.id)] : [];
}

function isCommandDisabled(config, name, type = null) {
  const list = config?.disabledCommands;
  if (!Array.isArray(list) || list.length === 0) return false;
  const disabledSet = new Set(list.map((c) => String(c).trim().toLowerCase()).filter(Boolean));
  if (name && disabledSet.has(String(name).trim().toLowerCase())) return true;
  if (type && disabledSet.has(String(type).trim().toLowerCase())) return true;
  return false;
}

// ── Guild Cache ───────────────────────────────────────────────────────────────
// Hai key tách biệt để tránh Upstash 1 MB REST limit trên guild lớn:
//   guild_cache:{id}         → meta (name, iconURL, channels[], roles[], memberCount)
//   guild_cache:{id}:members → members[] riêng biệt
// TTL: 15 phút. Bot refresh mỗi 10 phút + GuildCreate/GuildUpdate.

const GUILD_CACHE_KEY               = (id) => `guild_cache:${id}`;
const GUILD_CACHE_MEMBERS_KEY       = (id) => `guild_cache:${id}:members`;
const GUILD_CACHE_MEMBERS_META_KEY  = (id) => `guild_cache:${id}:members:meta`;
const GUILD_CACHE_MEMBERS_CHUNK_KEY = (id, idx) => `guild_cache:${id}:members:p:${idx}`;
export const GUILD_CACHE_MEMBER_CHUNK_SIZE = 500;
const GUILD_CACHE_TTL_S             = 2700;
const GUILD_CACHE_REFRESH_MS        = 30 * 60_000;

/**
 * Persist guild member cache in bounded 500-member chunks to respect Upstash 1 MB limits,
 * cleaning up any stale higher-indexed chunks and legacy monolithic :members key.
 */
export async function writeMemberChunksToRedis(
  redis,
  guildId,
  members,
  ttlSeconds = GUILD_CACHE_TTL_S,
  chunkSize = GUILD_CACHE_MEMBER_CHUNK_SIZE
) {
  if (!redis || !guildId) return { chunks: 0, total: 0, totalBytes: 0 };

  const safeList = Array.isArray(members) ? members : [];
  const effectiveChunkSize = Math.max(1, Number(chunkSize) || GUILD_CACHE_MEMBER_CHUNK_SIZE);
  const chunkCount = safeList.length === 0 ? 0 : Math.ceil(safeList.length / effectiveChunkSize);

  let prevChunks = 0;
  try {
    const rawPrevMeta = await redis.get(GUILD_CACHE_MEMBERS_META_KEY(guildId));
    if (rawPrevMeta) {
      const parsedPrev = typeof rawPrevMeta === 'string' ? JSON.parse(rawPrevMeta) : rawPrevMeta;
      if (Number.isInteger(parsedPrev?.chunks) && parsedPrev.chunks > chunkCount) {
        prevChunks = parsedPrev.chunks;
      }
    }
  } catch {
    // non-fatal
  }

  let totalBytes = 0;
  for (let idx = 0; idx < chunkCount; idx += 1) {
    const slice = safeList.slice(idx * effectiveChunkSize, (idx + 1) * effectiveChunkSize);
    const payload = JSON.stringify(slice);
    totalBytes += Buffer.byteLength(payload);
    await redis.set(GUILD_CACHE_MEMBERS_CHUNK_KEY(guildId, idx), payload, 'EX', ttlSeconds);
  }

  const metaPayload = JSON.stringify({
    chunks: chunkCount,
    total: safeList.length,
    chunkSize: effectiveChunkSize,
    updatedAt: new Date().toISOString(),
  });
  await redis.set(GUILD_CACHE_MEMBERS_META_KEY(guildId), metaPayload, 'EX', ttlSeconds);

  // Clean up excess chunks if member count shrank, plus legacy monolithic key
  const staleKeys = [GUILD_CACHE_MEMBERS_KEY(guildId)];
  for (let idx = chunkCount; idx < prevChunks; idx += 1) {
    staleKeys.push(GUILD_CACHE_MEMBERS_CHUNK_KEY(guildId, idx));
  }
  if (typeof redis.del === 'function') {
    await Promise.all(staleKeys.map((k) => redis.del(k).catch(() => null)));
  }

  return { chunks: chunkCount, total: safeList.length, totalBytes };
}

export async function writeGuildMetaCache(guild, redis, retries = 2) {
  if (!redis || !guild) return { ok: false, metaBytes: 0 };
  try {
    let fetchedChannels;
    try {
      fetchedChannels = await guild.channels.fetch();
    } catch {
      fetchedChannels = guild.channels.cache;
    }
    const channels = [...(fetchedChannels?.values?.() || [])]
      .filter((c) => c && c.id)
      .map((c) => ({ id: c.id, name: c.name, type: c.type }));

    let fetchedRoles;
    try {
      fetchedRoles = await guild.roles.fetch();
    } catch {
      fetchedRoles = guild.roles.cache;
    }

    const roles = [...(fetchedRoles?.values?.() || [])]
      .filter((r) => r && r.id)
      .map((r) => ({
        id: r.id, name: r.name, rawPosition: r.rawPosition,
        color: r.color ? `#${r.color.toString(16).padStart(6, '0')}` : null,
      }))
      .sort((a, b) => b.rawPosition - a.rawPosition);

    const cachedMembers = [...(guild.members?.cache?.values?.() || [])];
    const hasFullMembers = cachedMembers.length > 0 && cachedMembers.length >= (guild.memberCount || 0);
    const humanCount = hasFullMembers ? cachedMembers.filter((m) => !m.user?.bot).length : undefined;
    const botCount = hasFullMembers ? cachedMembers.filter((m) => m.user?.bot).length : undefined;
    const emojiCount = guild.emojis?.cache ? guild.emojis.cache.size : undefined;

    // Key 1: meta — kích thước nhỏ, dùng cho /api/guild-data
    const metaPayload = JSON.stringify({
      name:        guild.name,
      iconURL:     guild.iconURL?.({ size: 64 }) ?? null,
      channels,
      roles,
      memberCount: guild.memberCount,
      ...(humanCount !== undefined ? { humanCount, botCount } : {}),
      ...(emojiCount !== undefined ? { emojiCount } : {}),
      ownerId:     guild.ownerId,
      premiumSubscriptionCount: guild.premiumSubscriptionCount ?? 0,
      premiumTier: guild.premiumTier ?? 0,
      updatedAt:   new Date().toISOString(),
    });
    await redis.set(GUILD_CACHE_KEY(guild.id), metaPayload, 'EX', GUILD_CACHE_TTL_S);
    pendingReconcileGuilds.delete(guild.id);
    redis.srem?.(REDIS_PENDING_RECONCILE_KEY, guild.id).catch?.(() => null);
    console.log(`[guild-cache] ⚡ Meta updated for ${guild.name} (${guild.id}): ${channels.length} channels, ${roles.length} roles`);
    return { ok: true, metaBytes: Buffer.byteLength(metaPayload) };
  } catch (err) {
    console.error(`[guild-cache] ❌ Failed to write meta cache for ${guild.id}:`, err.message);
    if (retries > 0) {
      setTimeout(() => writeGuildMetaCache(guild, redis, retries - 1).catch(() => null), 1500).unref?.();
    } else {
      pendingReconcileGuilds.add(guild.id);
      redis.sadd?.(REDIS_PENDING_RECONCILE_KEY, guild.id).catch?.(() => null);
    }
    return { ok: false, metaBytes: 0 };
  }
}

export const REDIS_PENDING_RECONCILE_KEY = 'cache:pending_reconcile_guilds';
export const pendingReconcileGuilds = new Set();
export async function reconcilePendingGuilds(client, redis) {
  if (!redis || !client?.guilds?.cache) return 0;

  // Restore any pending guilds persisted in Redis from prior crashed process
  try {
    const persisted = await redis.smembers?.(REDIS_PENDING_RECONCILE_KEY);
    if (Array.isArray(persisted)) {
      for (const id of persisted) pendingReconcileGuilds.add(id);
    }
  } catch {}

  if (pendingReconcileGuilds.size === 0) return 0;
  let recovered = 0;
  for (const guildId of [...pendingReconcileGuilds]) {
    const guild = client.guilds.cache.get(guildId);
    if (guild) {
      const res = await writeGuildMetaCache(guild, redis, 0);
      if (res?.ok) {
        recovered++;
      }
    } else {
      pendingReconcileGuilds.delete(guildId);
      redis.srem?.(REDIS_PENDING_RECONCILE_KEY, guildId).catch?.(() => null);
    }
  }
  return recovered;
}

export const metaDebounceTimers = new Map();
export function scheduleGuildMetaRefresh(guild, redis, delayMs = 2000) {
  if (!guild || !redis) return;
  const existing = metaDebounceTimers.get(guild.id);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    metaDebounceTimers.delete(guild.id);
    writeGuildMetaCache(guild, redis).catch((err) =>
      console.error(`[guild-cache] Debounced meta update failed for ${guild.id}:`, err.message)
    );
  }, delayMs);
  timer.unref?.();
  metaDebounceTimers.set(guild.id, timer);
  return timer;
}

export async function writeGuildCache(guild, redis) {
  if (!redis) return;
  try {
    const metaRes = await writeGuildMetaCache(guild, redis);

    // Key 2: members — scale theo kích thước guild, dùng cho /api/members
    let membersFetched;
    try {
      membersFetched = await Promise.race([
        guild.members.fetch(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 8_000)),
      ]);
    } catch {
      membersFetched = guild.members.cache;
    }

    const members = [...membersFetched.values()]
      .filter((m) => m?.user?.id)
      .map((m) => ({
        id:          m.user.id,
        username:    m.user.username,
        displayName: m.displayName,
        avatar:      m.user.avatar ?? null,
        joinedAt:    m.joinedAt ? m.joinedAt.toISOString() : null,
      }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));

    const chunkStats = await writeMemberChunksToRedis(redis, guild.id, members, GUILD_CACHE_TTL_S);
    redis.incr('stats:guild_cache_refresh').catch(() => null);

    console.log(
      `[guild-cache] ✅ ${guild.name} (${guild.id})` +
      ` — meta ${Math.round((metaRes?.metaBytes ?? 0) / 1024)}KB,` +
      ` members ${members.length} in ${chunkStats.chunks} chunk(s) (${Math.round(chunkStats.totalBytes / 1024)}KB)`
    );
  } catch (err) {
    console.error(`[guild-cache] ❌ Failed to write cache for ${guild.id}:`, err.message);
  }
}

// ── Bot factory ───────────────────────────────────────────────────────────────

const ECONOMY_GC_INTERVAL_MS = Math.max(
  60_000,
  Number.parseInt(process.env.ECONOMY_GC_INTERVAL_MS, 10) || (60 * 60 * 1000)
);

/**
 * Starts the periodic, bounded economy _ops garbage collector loop.
 */
export function startEconomyGcScheduler(stateStore, intervalMs = ECONOMY_GC_INTERVAL_MS) {
  if (typeof stateStore?.runEconomyOpsGarbageCollection !== 'function') {
    return null;
  }
  const runPass = async () => {
    try {
      await stateStore.runEconomyOpsGarbageCollection({ maxUsersPerPass: 100 });
    } catch (err) {
      console.error('[bot] Economy GC scheduler error:', err?.message ?? err);
    }
  };
  const timer = setInterval(runPass, Math.max(10, Number(intervalMs) || ECONOMY_GC_INTERVAL_MS));
  timer.unref?.();
  return timer;
}

/**
 * Resolve optional Discord REST proxy options for discord.js Client when
 * DISCORD_API_BASE_URL is configured (e.g. Cloudflare Worker proxy).
 */
export function getBotRestOptions(env = process.env) {
  const raw = env?.DISCORD_API_BASE_URL?.trim();
  if (!raw) return undefined;

  let api = raw.replace(/\/+$/, '').replace(/\/v\d+$/i, '');
  if (!api.endsWith('/api')) {
    api = `${api}/api`;
  }

  const secret = env?.DISCORD_PROXY_SECRET?.trim();
  return {
    api,
    ...(secret ? { headers: { 'x-proxy-secret': secret } } : {}),
  };
}

export function createBot(configStore, stateStore, redis = null) {
  // Per-instance cooldown tracker — hybrid Map + Redis for heavy commands across instances.
  const commandCooldowns = new CommandCooldowns({ redis });
  const restOptions = getBotRestOptions();
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.GuildPresences,
    ],
    partials: [
      Partials.Channel,
      Partials.Message,
      Partials.Reaction,
      Partials.User
    ],
    ...(restOptions ? { rest: restOptions } : {}),
  });
  if (restOptions) {
    try {
      console.log(`[bot] Using Discord REST proxy: ${new URL(restOptions.api).host}`);
    } catch {
      console.log('[bot] Using custom Discord REST proxy.');
    }
  }
  client.rest?.on?.('rateLimited', (info) => {
    console.warn(
      `[bot:rest] Rate limited on ${info?.method ?? 'REQ'} ${info?.route ?? ''} (retryAfter=${info?.retryAfter ?? '?'}ms, global=${Boolean(info?.global)})`
    );
  });
  client.stateStore = stateStore;
  client.configStore = configStore;
  client.redis = redis;

  const cleanupCallbacks = new Set();
  cleanupCallbacks.add(() => commandCooldowns.destroy?.());
  cleanupCallbacks.add(() => stopLavalinkAutoDiscovery());
  let isBotShuttingDown = false;

  client.stopBackgroundWorkers = async () => {
    isBotShuttingDown = true;
    for (const stopFn of cleanupCallbacks) {
      try {
        stopFn();
      } catch {
        // non-fatal cleanup error
      }
    }
    cleanupCallbacks.clear();
    await stopReminderWorker().catch(() => null);
  };

  // ── Reaction Roles (Add & Remove) ──────────────────────────────────────────────
  const handleReactionRoleToggle = async (reaction, user, isAdd) => {
    if (user.bot) return;
    try {
      if (reaction.partial) await reaction.fetch();
      if (reaction.message.partial) await reaction.message.fetch();

      const guildId = reaction.message.guildId;
      if (!guildId) return;

      const config = await configStore.getGuildConfig(guildId).catch(() => null);
      if (!config || !config.rolesEnabled) return;

      const panels = config.selfRolePanels ?? [];
      const legacyRoles = config.selfRoles ?? [];
      const messageId = reaction.message.id;
      const hasScopedPanels = panels.some((p) => Boolean(p.messageId));
      const matchingPanelRoles = panels.flatMap((p) => {
        if (p.messageId && p.messageId !== messageId) return [];
        if (hasScopedPanels && !p.messageId) return [];
        return p.roles ?? [];
      });
      const allRoles = hasScopedPanels ? matchingPanelRoles : matchingPanelRoles.concat(legacyRoles);

      const emojiName = reaction.emoji.name;
      const emojiId = reaction.emoji.id;

      const matchedRole = allRoles.find(r => {
        if (!r.roleId) return false;
        if (!r.emoji) return false;
        const clean = r.emoji.trim();
        if (clean === emojiName) return true;
        if (clean.includes(':')) {
          const parts = clean.split(':');
          const lastPart = parts[parts.length - 1].replace('>', '');
          if (lastPart === emojiId || lastPart === emojiName) return true;
        }
        return false;
      });

      if (!matchedRole) return;

      const guild = reaction.message.guild;
      if (!guild) return;
      if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageRoles)) return;

      const member = await guild.members.fetch(user.id).catch(() => null);
      if (!member) return;

      if (isAdd) {
        if (!member.roles.cache.has(matchedRole.roleId)) {
          await member.roles.add(matchedRole.roleId).catch(err => console.error(`[reaction-role] Error adding role ${matchedRole.roleId}:`, err.message));
        }
      } else {
        if (member.roles.cache.has(matchedRole.roleId)) {
          await member.roles.remove(matchedRole.roleId).catch(err => console.error(`[reaction-role] Error removing role ${matchedRole.roleId}:`, err.message));
        }
      }
    } catch (err) {
      console.error('[reaction-role] Error handling reaction toggle:', err.message);
    }
  };

  client.on(Events.MessageReactionAdd, (reaction, user) => handleReactionRoleToggle(reaction, user, true));
  client.on(Events.MessageReactionRemove, (reaction, user) => handleReactionRoleToggle(reaction, user, false));

  // ── ClientReady ─────────────────────────────────────────────────────────────
  client.once(Events.ClientReady, (readyClient) => {
    console.log(`Discord bot logged in as ${readyClient.user.tag}`);
    const heartbeatHandle = _startHeartbeat(readyClient, redis);
    if (heartbeatHandle) cleanupCallbacks.add(() => clearInterval(heartbeatHandle));
    _updatePresence(readyClient);

    (async () => {
      await configStore.ready;
      await stateStore.ready;
      if (isBotShuttingDown) return;

      const guilds = [...readyClient.guilds.cache.values()];

      // Guild cache initial write immediately after ready so Dashboard /api/members is ready right away
      if (redis) {
        console.log(`[guild-cache] Writing initial cache for ${guilds.length} guild(s)...`);
        for (const guild of guilds) {
          await setGuildLifecycle(redis, guild.id, true, Date.now(), 'ready');
          await writeGuildCache(guild, redis);
        }

        const guildCacheTimer = setInterval(async () => {
          for (const guild of [...readyClient.guilds.cache.values()]) {
            await writeGuildCache(guild, redis);
          }
        }, GUILD_CACHE_REFRESH_MS);
        guildCacheTimer.unref();
        cleanupCallbacks.add(() => clearInterval(guildCacheTimer));
      }

      await readyClient.application?.fetch().catch(() => null);
      if (redis) {
        const ownerIds = extractApplicationOwnerIds(readyClient);
        if (ownerIds.length > 0) {
          await redis.set('bot:app_owner_ids', JSON.stringify(ownerIds), 'EX', 86400).catch(() => null);
        }
      }

      await initLavalink(readyClient).catch((err) =>
        console.error('[bot] Failed to init Lavalink:', err.message)
      );

      const runGameRecoveryPass = async (isInitialBoot = false) => {
        try {
          const stats = await stateStore.purgeStaleGameSessions(
            undefined,
            isInitialBoot ? { recoverTxAgeMs: 0 } : {}
          );
          if (stats?.failed > 0) {
            const retryTimer = setTimeout(() => {
              runGameRecoveryPass(isInitialBoot).catch(() => null);
            }, 30_000);
            retryTimer.unref?.();
          }
        } catch (err) {
          console.error('[bot] Failed to purge stale game sessions:', err.message);
          const retryTimer = setTimeout(() => {
            runGameRecoveryPass(isInitialBoot).catch(() => null);
          }, 30_000);
          retryTimer.unref?.();
        }
      };
      await runGameRecoveryPass(true);
      const gameRecoveryTimer = setInterval(() => {
        runGameRecoveryPass(false).catch(() => null);
      }, 15 * 60 * 1000);
      gameRecoveryTimer.unref?.();
      cleanupCallbacks.add(() => clearInterval(gameRecoveryTimer));

      const economyGcTimer = startEconomyGcScheduler(stateStore);
      if (economyGcTimer) cleanupCallbacks.add(() => clearInterval(economyGcTimer));

      // Sync global slash commands once
      console.log(`[bot] Syncing global slash commands...`);
      try {
        const globalResult = await readyClient.syncGlobalCommands();
        console.log(`[bot] ✅ Synced ${globalResult.count} global commands`);
      } catch (error) {
        console.error(`[bot] ❌ Failed to sync global commands: ${error.message}`);
      }

      // Sync custom slash commands for each guild
      let synced = 0;
      console.log(`[bot] Syncing guild-specific custom commands for ${guilds.length} guild(s)...`);
      for (const guild of guilds) {
        try {
          const config = await configStore.getGuildConfig(guild.id);
          const result = await readyClient.syncGuildCommands(guild.id, config);
          console.log(`[bot] ✅ Synced ${result.count} custom commands → ${guild.name} (${guild.id})`);
          synced += 1;
        } catch (error) {
          console.error(`[bot] ❌ Failed to sync custom commands for ${guild.name}: ${error.message}`);
        }
      }
      console.log(`[bot] Guild custom command sync complete: ${synced}/${guilds.length} guilds OK`);

      // Workers
      if (!isBotShuttingDown) {
        startReminderWorker(readyClient, configStore);
        const esportsHandle = startEsportsWorker(readyClient, configStore, redis);
        if (esportsHandle) cleanupCallbacks.add(() => clearInterval(esportsHandle));
        const counterHandle = startCounterRefreshLoop(
          readyClient,
          configStore,
          30 * 60 * 1000,
          redis,
          (guild) => writeGuildMetaCache(guild, redis)
        );
        if (counterHandle) cleanupCallbacks.add(() => clearInterval(counterHandle));
        const stopQueue = _startEventQueueWorker(readyClient, configStore, redis);
        if (typeof stopQueue === 'function') cleanupCallbacks.add(stopQueue);
      }

    })().catch((err) => console.error('[bot] Startup error:', err));
  });

  client.on(Events.VoiceStateUpdate, (oldState, newState) => {
    handleVoiceStateUpdate(oldState, newState, configStore, redis).catch((err) =>
      console.error('[tempVoice] Event error:', err.message)
    );
  });

  // ── Resilience ──────────────────────────────────────────────────────────────
  client.on(Events.ShardDisconnect,   (ev, id) => console.warn(`[bot] Shard ${id} disconnected (code ${ev.code}). Will auto-reconnect.`));
  client.on(Events.ShardReconnecting, (id)      => console.log(`[bot] Shard ${id} reconnecting…`));
  client.on(Events.ShardResume,       (id, n)   => {
    console.log(`[bot] Shard ${id} resumed (${n} events replayed). Reconciling guild cache...`);
    if (redis && client.guilds?.cache) {
      for (const guild of client.guilds.cache.values()) {
        setGuildLifecycle(redis, guild.id, true, Date.now(), 'resumed').catch(() => null);
        scheduleGuildMetaRefresh(guild, redis, 500);
      }
      reconcilePendingGuilds(client, redis).catch(() => null);
    }
  });
  client.on(Events.ShardError,        (err, id) => {
    console.error(`[bot] Shard ${id} error:`, err.message);
    if (redis) redis.incr('stats:discord_errors').catch(() => null);
  });
  client.on(Events.Error, (err) => {
    console.error('[bot] Client error:', err.message);
    if (redis) redis.incr('stats:discord_errors').catch(() => null);
  });
  client.on(Events.Warn, (info) => console.warn('[bot] Warning:', info));

  // Lavalink cần VOICE_STATE_UPDATE / VOICE_SERVER_UPDATE từ raw packet stream
  client.on(Events.Raw, (packet) => {
    if (packet.t === 'VOICE_STATE_UPDATE' || packet.t === 'VOICE_SERVER_UPDATE') {
      forwardVoiceEvent(packet, 0);
    }
  });

  // ── Slash command sync helper ───────────────────────────────────────────────
  const builtInCommandsMap = new Map();
  const builtInSources = [
    ...(defaultConfig.core?.commands || []),
    ...(defaultConfig.moderation?.commands || []),
    ...(defaultConfig.levels?.commands || []),
    ...(defaultConfig.economy?.commands || []),
    ...(defaultConfig.riot?.commands || [])
  ];
  for (const cmd of builtInSources) {
    if (cmd.name) builtInCommandsMap.set(cmd.name, { ...cmd, enabled: true });
  }

  client.syncGlobalCommands = async () => {
    const allCommands = [...builtInCommandsMap.values()];
    const commands = buildSlashCommands({ commands: allCommands });
    const validCommands = commands.filter((cmd) => {
      if (!cmd.name || cmd.name.length > 32) {
        console.warn(`[sync-global] Skipping invalid command name: "${cmd.name}"`);
        return false;
      }
      if (!cmd.description || cmd.description.length > 100) {
        cmd.description = (cmd.description ?? cmd.name).slice(0, 100);
      }
      return true;
    });

    await client.application.commands.set(validCommands);
    return { synced: true, count: validCommands.length };
  };

  client.syncGuildCommands = async (guildId, config) => {
    const guild = await client.guilds.fetch(guildId).catch(() => null);
    if (!guild) return { synced: false, reason: 'guild_not_found' };

    // Guild-specific commands ONLY for custom commands not already registered globally
    const customCommands = (config?.commands || []).filter(cmd => cmd.enabled && cmd.name && !builtInCommandsMap.has(cmd.name));

    if (customCommands.length > 0) {
      const commands = buildSlashCommands({ commands: customCommands });
      const validCommands = commands.filter((cmd) => {
        if (!cmd.name || cmd.name.length > 32) {
          console.warn(`[sync-guild] Skipping invalid custom command name: "${cmd.name}"`);
          return false;
        }
        if (!cmd.description || cmd.description.length > 100) {
          cmd.description = (cmd.description ?? cmd.name).slice(0, 100);
        }
        return true;
      });
      await guild.commands.set(validCommands);
      return { synced: true, count: validCommands.length };
    } else {
      // Clear all guild-level duplicate commands so Discord ONLY displays Global commands!
      await guild.commands.set([]);
      return { synced: true, count: 0 };
    }
  };

  // ── Guild cache: refresh on join / update ───────────────────────────────────
  client.on(Events.GuildCreate, async (guild) => {
    console.log(`[bot] Joined guild: ${guild.name} (${guild.id})`);
    if (redis) {
      await setGuildLifecycle(redis, guild.id, true, Date.now(), 'joined');
      await writeGuildCache(guild, redis).catch(err => console.error(`[bot] Error caching new guild ${guild.id}:`, err.message));
    }
    
    // Auto-initialize config for new guild
    let config = null;
    try {
      config = await configStore.getGuildConfig(guild.id);
    } catch (err) {
      console.error(`[bot] Error initializing config for guild ${guild.id}:`, err.message);
    }

    // Auto-register slash commands for newly joined server
    try {
      const res = await client.syncGuildCommands(guild.id, config);
      console.log(`[bot] Registered ${res.count} slash commands for new guild "${guild.name}" (${guild.id})`);
    } catch (err) {
      console.error(`[bot] Error syncing commands for new guild "${guild.name}":`, err.message);
    }

    _updatePresence(client);
  });
  client.on(Events.GuildDelete, async (guild) => {
    // Check if this is a temporary Discord outage rather than kick/ban/deletion
    if (guild.available === false) {
      console.warn(`[bot] Guild temporarily unavailable due to Discord outage: ${guild.name || guild.id} (${guild.id})`);
      if (redis) {
        await setGuildLifecycle(redis, guild.id, true, Date.now(), 'outage');
      }
      return;
    }

    console.log(`[bot] Left or deleted guild: ${guild.name} (${guild.id})`);
    if (redis) {
      await setGuildLifecycle(redis, guild.id, false, Date.now(), 'kicked');
      const keysToDelete = [
        `guild_cache:${guild.id}`,
        `guild_cache:${guild.id}:members`,
        `guild_cache:${guild.id}:members:meta`,
      ];
      try {
        const rawMeta = await redis.get(`guild_cache:${guild.id}:members:meta`);
        if (rawMeta) {
          const parsedMeta = typeof rawMeta === 'string' ? JSON.parse(rawMeta) : rawMeta;
          const chunkCount = Math.min(100, Math.max(0, Number(parsedMeta?.chunks) || 0));
          for (let i = 0; i < chunkCount; i += 1) {
            keysToDelete.push(`guild_cache:${guild.id}:members:p:${i}`);
          }
        }
      } catch {
        // non-fatal
      }
      await Promise.all(keysToDelete.map((k) => redis.del(k).catch(() => null)));
    }
    _updatePresence(client);
  });
  client.on(Events.GuildUpdate, async (_old, newGuild) => {
    if (redis) await writeGuildCache(newGuild, redis).catch(err => console.error(`[bot] Error updating guild cache:`, err.message));
  });

  // ── Real-time Channel & Role Sync to Redis ────────────────────────────────────
  client.on(Events.ChannelCreate, (channel) => {
    if (channel?.guild) scheduleGuildMetaRefresh(channel.guild, redis);
  });
  client.on(Events.ChannelDelete, (channel) => {
    if (channel?.guild) scheduleGuildMetaRefresh(channel.guild, redis);
  });
  client.on(Events.ChannelUpdate, (oldCh, newCh) => {
    const guild = newCh?.guild ?? oldCh?.guild;
    if (guild) scheduleGuildMetaRefresh(guild, redis);
  });
  client.on(Events.GuildRoleCreate, (role) => {
    if (role?.guild) scheduleGuildMetaRefresh(role.guild, redis);
  });
  client.on(Events.GuildRoleDelete, (role) => {
    if (role?.guild) scheduleGuildMetaRefresh(role.guild, redis);
  });
  client.on(Events.GuildRoleUpdate, (oldRole, newRole) => {
    const guild = newRole?.guild ?? oldRole?.guild;
    if (guild) scheduleGuildMetaRefresh(guild, redis);
  });

  // ── Member auto-role + welcome ──────────────────────────────────────────────
  client.on(Events.GuildMemberAdd, async (member) => {
    const config = await configStore.getGuildConfig(member.guild.id);

    if (config.rolesEnabled && config.autoRoleId) {
      await member.roles.add(config.autoRoleId).catch(() => null);
    }

    if (!config.enabled || !config.welcomeEnabled || !config.welcomeChannelId) return;

    const channel = await member.guild.channels.fetch(config.welcomeChannelId).catch(() => null);
    if (!channel?.isTextBased()) return;

    await channel.send(formatMessage(config.welcomeMessage, member)).catch(() => null);
    await sendLog(member.guild, config, `Welcomed ${member.user.tag}.`);
  });

  // ── Interaction handler ─────────────────────────────────────────────────────
  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      // Autocomplete handling for champion names
      if (interaction.isAutocomplete()) {
        const focusedValue = interaction.options.getFocused().toLowerCase();
        const { getChampionData } = await import('./lolApi.js');
        const champData = await getChampionData('vi_VN');
        const cleanFocused = focusedValue.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
        const filtered = Object.values(champData.data)
          .filter(champ => {
            const nameClean = champ.name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
            return nameClean.includes(cleanFocused) || champ.name.toLowerCase().includes(focusedValue);
          })
          .slice(0, 25);

        await interaction.respond(
          filtered.map(champ => ({ name: champ.name, value: champ.name }))
        );
        return;
      }

      // Modal submit handling
      if (interaction.isModalSubmit()) {
        if (interaction.customId.startsWith('quiz:guess_modal')) {
          const { handleQuizModalSubmit } = await import('./bot/lolQuiz.js');
          await handleQuizModalSubmit(interaction);
          return;
        }
        if (interaction.customId.startsWith('vm:modal:') && interaction.guild) {
          const config = await configStore.getGuildConfig(interaction.guild.id);
          await handleComponentInteraction(interaction, { client, config, stateStore });
          return;
        }
      }

      // Component interactions (buttons, select menus)
      if ((interaction.isStringSelectMenu() || interaction.isButton()) && interaction.guild) {
        const config = await configStore.getGuildConfig(interaction.guild.id);
        await handleComponentInteraction(interaction, { client, config, stateStore });
        return;
      }

      if (!interaction.isChatInputCommand() || !interaction.guild) return;

      const config = await configStore.getGuildConfig(interaction.guild.id);
      if (!config.enabled) {
        await interaction.reply({ content: 'Bot is disabled for this server.', ephemeral: true });
        return;
      }

      const command = config.commands.find(
        (item) => item.enabled && item.name === interaction.commandName && !isCommandDisabled(config, item.name, item.type)
      );
      if (!command) {
        await interaction.reply({ content: 'Command is not enabled.', ephemeral: true });
        return;
      }

      const bypassCooldown =
        interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ||
        interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);

      const cooldown = await commandCooldowns.checkAsync({
        guildId:     interaction.guild.id,
        userId:      interaction.user.id,
        commandType: command.type,
        bypass:      bypassCooldown,
      });
      if (!cooldown.allowed) {
        await interaction.reply({
          content: `Please wait ${formatRetryAfter(cooldown.retryAfterMs)} before using this command again.`,
          ephemeral: true,
        });
        return;
      }

      await runBuiltInCommand({
        client,
        config,
        configStore,
        stateStore,
        redis,
        command,
        source: interaction,
        args: interaction.options.getString('args') ?? '',
      });
    } catch (error) {
      console.error('[bot] Interaction handler error:', error);
      const payload = { content: 'An unexpected error occurred while handling this interaction.', ephemeral: true };
      if (interaction.isRepliable()) {
        if (interaction.deferred || interaction.replied) {
          await interaction.followUp(payload).catch(() => null);
        } else {
          await interaction.reply(payload).catch(() => null);
        }
      }
    }
  });

  // ── Message handler ─────────────────────────────────────────────────────────
  client.on(Events.MessageCreate, async (message) => {
    try {
      if (!message.guild || message.author.bot) return;

      const config = await configStore.getGuildConfig(message.guild.id);
      if (!config.enabled) return;

      const content = message.content.trim();
      const prefix  = config.prefix || '!';

      // 1. AutoMod — block nếu vi phạm
      const blocked = await runAutoMod(message, config, client);
      if (blocked) return;

      // 2. Mention react — luôn chạy, không return sớm
      await runMentionReact(message, config, client);

      // 3. Music & Voice Master prefix
      if (config.musicEnabled !== false || config.tempVcEnabled !== false) {
        const mPrefix = (config.musicPrefix || 'hb').toLowerCase();
        const lc      = content.toLowerCase();
        if (lc === mPrefix || lc.startsWith(mPrefix + ' ')) {
          const musicBody = content.slice(mPrefix.length).trim();
          const [subcommand, ...musicArgParts] = musicBody.split(/\s+/);
          const subLower = (subcommand || '').toLowerCase();

          if (subLower === 'setup' || subLower === 'voice') {
            if (subLower === 'voice' && config.tempVcEnabled === false) {
              await message.reply('❌ VoiceMaster đang bị tắt trên server này.').catch(() => null);
              return;
            }
            const matchedCmd = config.commands?.find((item) => item.name === subLower || item.type === subLower);
            if (isCommandDisabled(config, subLower, matchedCmd?.type || subLower) || (matchedCmd && !matchedCmd.enabled)) {
              await message.reply('❌ Lệnh này đã bị vô hiệu hóa.').catch(() => null);
              return;
            }
            if (matchedCmd && !memberCanUseCommand(message.member, matchedCmd)) {
              await message.reply('❌ Bạn không có quyền sử dụng lệnh này.').catch(() => null);
              return;
            }
            const bypassCooldown =
              message.member?.permissions?.has(PermissionFlagsBits.Administrator) ||
              message.member?.permissions?.has(PermissionFlagsBits.ManageGuild);
            const cooldown = await commandCooldowns.checkAsync({
              guildId:     message.guild.id,
              userId:      message.author.id,
              commandType: matchedCmd?.type || subLower,
              bypass:      bypassCooldown,
            });
            if (!cooldown.allowed) {
              await message.reply(
                `Please wait ${formatRetryAfter(cooldown.retryAfterMs)} before using this command again.`
              ).catch(() => null);
              return;
            }
            const { handleVoiceControl } = await import('./bot/commands/handlers/tempVcSetup.js');
            await handleVoiceControl({
              client,
              command: { name: subLower, type: subLower },
              reply: (p) => message.reply(p),
              args: musicArgParts,
              guild: message.guild,
              actorMember: message.member,
              configStore
            });
            return;
          }

          const bypassMusicCooldown =
            message.member?.permissions?.has(PermissionFlagsBits.Administrator) ||
            message.member?.permissions?.has(PermissionFlagsBits.ManageGuild);
          const musicCooldown = await commandCooldowns.checkAsync({
            guildId:     message.guild.id,
            userId:      message.author.id,
            commandType: `music:${subLower || 'help'}`,
            bypass:      bypassMusicCooldown,
          });
          if (!musicCooldown.allowed) {
            await message.reply(
              `Please wait ${formatRetryAfter(musicCooldown.retryAfterMs)} before using this command again.`
            ).catch(() => null);
            return;
          }

          stateStore?.recordTelemetryEvent?.(
            message.guild.id,
            message.author.id,
            subLower || 'music',
            'music'
          )?.catch?.(() => null);

          await handleMusicCommand({
            message,
            subcommand: subLower,
            args: musicArgParts.join(' '),
            config,
          });
          return;
        }
      }

      // 4. Prefix command
      if (content.startsWith(prefix)) {
        const body = content.slice(prefix.length).trim();
        const [commandName, ...argParts] = body.split(/\s+/);
        const cmdLower = commandName?.toLowerCase();
        const command = config.commands.find(
          (item) => item.enabled && item.name === cmdLower && !isCommandDisabled(config, item.name, item.type)
        );

        if (command) {
          const bypassCooldown =
            message.member?.permissions?.has(PermissionFlagsBits.Administrator) ||
            message.member?.permissions?.has(PermissionFlagsBits.ManageGuild);

          const cooldown = await commandCooldowns.checkAsync({
            guildId:     message.guild.id,
            userId:      message.author.id,
            commandType: command.type,
            bypass:      bypassCooldown,
          });
          if (!cooldown.allowed) {
            await message.reply(
              `Please wait ${formatRetryAfter(cooldown.retryAfterMs)} before using this command again.`
            ).catch(() => null);
            return;
          }

          await runBuiltInCommand({ client, config, configStore, stateStore, redis, command, source: message, args: argParts.join(' ') });
          return;
        }
        // Unknown prefix → fall through to XP + autoReply
      }

      // 5. XP (với in-memory cooldown)
      await handleXp(message, config, stateStore);

      // 6. AutoReply
      const isAutoReplyActive = config.autoReplyEnabled !== false;
      if (isAutoReplyActive && Array.isArray(config.autoReplies) && config.autoReplies.length > 0) {
        const lowerContent = content.toLowerCase();
        const match = config.autoReplies.find((r) => r.keyword && lowerContent.includes(r.keyword.toLowerCase()));
        if (match) {
          await message.reply({
            content: sanitizeAnnouncementText(match.response),
            allowedMentions: { parse: [] },
          }).catch(() => null);
        }
      }

      // 7. Auto reposition active quiz embeds to the bottom of the channel
      //    Session keys are now `channelId:userId`, so iterate to find all sessions in this channel
      if (message.author.id !== client.user.id) {
        for (const [key, session] of activeQuizSessions) {
          if (!key.startsWith(message.channel.id + ':') || session.status !== 'active') continue;

          if (session.moveTimeout) {
            clearTimeout(session.moveTimeout);
          }
          session.moveTimeout = setTimeout(async () => {
            try {
              const currentSession = activeQuizSessions.get(key);
              if (!currentSession || currentSession.status !== 'active') return;

              // Delete old message
              if (currentSession.messageId) {
                const oldMsg = await message.channel.messages.fetch(currentSession.messageId).catch(() => null);
                if (oldMsg) {
                  await oldMsg.delete().catch(() => null);
                }
              }

              // Send new message
              const replyPayload = buildQuizEmbed(currentSession);
              const newMsg = await message.channel.send(replyPayload);
              currentSession.messageId = newMsg.id;
            } catch (err) {
              console.error('[lolQuiz] Error repositioning quiz message:', err);
            } finally {
              if (session) {
                session.moveTimeout = null;
              }
            }
          }, 1500); // 1.5s debounce
        }
      }
    } catch (error) {
      console.error('[bot] Message handler error:', error);
    }
  });

  return client;
}

// ── Internal workers (private) ────────────────────────────────────────────────

function _startEventQueueWorker(client, configStore, redis) {
  if (!redis) return;

  const EVENT_QUEUE = 'event_queue';
  const MAX_RETRIES = 3;
  let isRunning = true;

  const processJob = async (job) => {
    if (!job || typeof job !== 'object') return;
    const type = job.type || 'sync_commands';
    const guildId = job.guildId;

    if (guildId && typeof configStore?.invalidate === 'function') {
      configStore.invalidate(guildId);
    }

    if (type === 'sync_commands') {
      if (!guildId) return;
      const config = await configStore.getGuildConfig(guildId).catch(() => null);
      if (!config) return;

      try {
        const result = await client.syncGuildCommands(guildId, config);
        redis.incr('stats:slash_sync_processed').catch(() => null);
        console.log(`[event-queue] Synced commands for ${guildId}:`, result);
      } catch (err) {
        const retries = job.retries || 0;
        if (retries < MAX_RETRIES) {
          await redis.rpush(EVENT_QUEUE, JSON.stringify({
            ...job,
            retries: retries + 1,
            lastError: err.message,
            retriedAt: new Date().toISOString(),
          }));
          console.warn(`[event-queue] Retry ${retries + 1}/${MAX_RETRIES} for ${guildId}: ${err.message}`);
        } else {
          console.error(`[event-queue] Giving up on ${guildId} after ${MAX_RETRIES} retries: ${err.message}`);
          redis.incr('stats:slash_sync_failed').catch(() => null);
        }
      }
    } else if (type === 'sync_counters' || type === 'create_counter_channels') {
      if (!guildId) return;
      const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
      if (guild) {
        const { syncGuildCounters } = await import('./bot/services/countersEngine.js');
        const res = await syncGuildCounters(guild, configStore, redis);
        await writeGuildCache(guild, redis).catch(() => null);
        console.log(`[event-queue] Counters synced for guild ${guildId}: created=${res.created}, updated=${res.updated}, failed=${res.failed}`);
      } else {
        console.warn(`[event-queue] Could not fetch guild ${guildId} for counter sync`);
      }
    } else if (type === 'delete_counter_channel') {
      if (!guildId || !job.channelId) return;
      const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
      if (guild) {
        const ch = guild.channels.cache.get(job.channelId) || await guild.channels.fetch(job.channelId).catch(() => null);
        if (ch) {
          await ch.delete('Counter deleted via Dashboard').catch(err => console.warn(`[event-queue] Failed to delete channel ${job.channelId}:`, err.message));
          console.log(`[event-queue] Deleted counter channel ${job.channelId} for guild ${guildId}`);
        }
      }
    } else if (type === 'refresh_guild') {
      if (!guildId) return;
      const guild = await client.guilds.fetch(guildId).catch(() => null);
      if (guild) {
        await writeGuildCache(guild, redis).catch(() => null);
        console.log(`[event-queue] Refreshed guild cache for ${guildId}`);
      }
    } else if (type === 'purge_sessions') {
      await client.stateStore?.purgeStaleGameSessions?.().catch(() => null);
      console.log('[event-queue] Purged stale game sessions');
    } else if (type === 'update_presence') {
      const [dbText, dbType, dbStreamUrl] = await redis.mget(
        'config:global:bot_status_text',
        'config:global:bot_status_type',
        'config:global:bot_status_stream_url'
      ).catch(() => [null, null, null]);
      if (dbText !== null) process.env.BOT_STATUS_TEXT = dbText;
      if (dbType !== null) process.env.BOT_STATUS_TYPE = dbType;
      if (dbStreamUrl !== null) process.env.BOT_STATUS_STREAM_URL = dbStreamUrl;
      _updatePresence(client);
    } else if (type === 'esports_test_notify') {
      if (!guildId || !job.channelId) return;
      const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
      if (!guild) return;
      const channel = guild.channels.cache.get(job.channelId) || await guild.channels.fetch(job.channelId).catch(() => null);
      if (!channel || !channel.isTextBased()) return;

      const { EmbedBuilder } = await import('discord.js');
      const nowSec = Math.floor(Date.now() / 1000);
      const match1Time = `<t:${nowSec}:t>`;
      const match1Rel = `<t:${nowSec}:R>`;

      const embed1 = new EmbedBuilder()
        .setTitle('🇰🇷 LCK KOREA 2026 — TRẬN 1')
        .setDescription(
          `⚔️ **T1** 🆚 **Gen.G Esports**\n\n` +
          `⏰ **Thời gian:** ${match1Time} (${match1Rel})\n` +
          `🎮 **Thể thức:** \`BO3\` | 🔴 **TRỰC TIẾP**`
        )
        .setThumbnail('http://static.lolesports.com/leagues/lck-color-on-black.png')
        .setColor(0xFF4655);

      const embedResult = new EmbedBuilder()
        .setTitle('🏆 KẾT QUẢ THI ĐẤU — 🇰🇷 LCK KOREA')
        .setDescription(
          `### 🇰🇷 **T1** [ **2** ] 🆚 [ **1** ] **Gen.G Esports**\n\n` +
          `> 🏆 **CHIẾN THẮNG:** **T1**\n` +
          `> ⏰ **Thời gian:** ${match1Time}\n` +
          `> 🎮 **Thể thức:** \`BO3\` | 🏁 **KẾT THÚC**`
        )
        .setThumbnail('http://static.lolesports.com/leagues/lck-color-on-black.png')
        .setColor(0x00FF88)
        .setFooter({ text: 'Riot Games LoL Esports Pipeline • Real-time Test Result' })
        .setTimestamp();

      await channel.send({
        content: '🧪 **[TEST ESPORTS NOTIFICATION & MATCH RESULT]**',
        embeds: [embed1, embedResult]
      }).catch((err) => console.error('[esportsTest] Error sending test alert:', err.message));
    } else if (type === 'post_selfrole_panel') {
      if (!guildId || !job.panelId) return;
      const config = await configStore.getGuildConfig(guildId).catch(() => null);
      if (!config) return;
      const panels = config.selfRolePanels ?? [];
      const panel = panels.find(p => p.id === job.panelId);
      if (!panel || !panel.channelId || !panel.roles || panel.roles.length === 0) return;

      const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
      if (!guild) return;
      const channel = guild.channels.cache.get(panel.channelId) || await guild.channels.fetch(panel.channelId).catch(() => null);
      if (!channel || !channel.isTextBased()) return;

      const { EmbedBuilder } = await import('discord.js');
      const colorInt = Number.parseInt((panel.color || '#5865F2').replace('#', ''), 16) || 0x5865F2;

      // Build ultra-premium formatted role list text
      const rolesListText = (panel.roles ?? []).map(r => {
        const emojiStr = r.emoji && r.emoji.trim() ? `${r.emoji.trim()} ` : '🔹 ';
        const roleMention = r.roleId ? `<@&${r.roleId}>` : r.label;
        const labelStr = r.label && r.label !== r.roleId ? `  •  \`${r.label.toUpperCase()}\`` : '';
        return `> ${emojiStr}┊ ${roleMention}${labelStr}`;
      }).join('\n');

      const divider = '✦ ───────────────────────────── ✦';

      const fullDescription = [
        panel.description ? `> 📜 *${panel.description}*` : '',
        '',
        divider,
        `### 📌 **DANH SÁCH ROLE & REACTION:**`,
        rolesListText || '> *Chưa cấu hình Role nào*',
        divider,
      ].filter(Boolean).join('\n');

      const embed = new EmbedBuilder()
        .setTitle(panel.title ? `🎮 ║ ${panel.title.toUpperCase()}` : '🎮 ║ SELF ROLE SELECTOR')
        .setDescription(fullDescription)
        .setColor(colorInt)
        .setFooter({
          text: '💡 Thả cảm xúc bên dưới để nhận Role • Gỡ cảm xúc để hủy Role',
          iconURL: guild?.iconURL({ size: 64 }) ?? undefined
        })
        .setTimestamp();

      if (panel.thumbnailUrl) {
        embed.setThumbnail(panel.thumbnailUrl);
      }
      if (panel.imageUrl) {
        embed.setImage(panel.imageUrl);
      }

      try {
        const msg = await channel.send({ embeds: [embed] });
        if (panel.id && msg?.id) {
          const updatedPanels = panels.map((p) => (p.id === panel.id ? { ...p, messageId: msg.id } : p));
          await configStore.updateGuildConfig(guildId, { selfRolePanels: updatedPanels }).catch(() => null);
        }
        console.log(`[event-queue] Posted reaction self-role panel "${panel.title}" to ${panel.channelId}`);

        // React with each configured emoji
        for (const r of panel.roles) {
          if (r.emoji && r.emoji.trim()) {
            await msg.react(r.emoji.trim()).catch(err => console.warn(`[reaction-role] Failed to react ${r.emoji}:`, err.message));
          }
        }
      } catch (err) {
        console.error('[event-queue] Error posting reaction selfrole panel:', err.message);
      }
    } else if (type === 'setup_temp_vc') {
      if (!guildId) return;
      const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
      if (!guild) {
        console.warn(`[event-queue] Could not fetch guild ${guildId} for VoiceMaster setup`);
        return;
      }
      try {
        const { executeSetupDefault } = await import('./bot/commands/handlers/tempVcSetup.js');
        const resSetup = await executeSetupDefault(guild, configStore, {
          categoryId: job.categoryId,
          channelName: job.channelName,
        });
        await writeGuildCache(guild, redis).catch(() => null);
        console.log(`[event-queue] VoiceMaster setup completed for ${guildId}: master=${resSetup?.masterChannel?.id}`);
      } catch (err) {
        console.error(`[event-queue] VoiceMaster setup failed for ${guildId}:`, err.message);
      }
    } else if (type === 'reset_temp_vc') {
      if (!guildId) return;
      const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
      if (!guild) {
        console.warn(`[event-queue] Could not fetch guild ${guildId} for VoiceMaster reset`);
        return;
      }
      try {
        // Delete previously active Master/Control channels if passed before config fields were cleared
        for (const chId of [job.masterChannelId, job.controlChannelId].filter(Boolean)) {
          const ch = guild.channels.cache.get(chId) || await guild.channels.fetch(chId).catch(() => null);
          if (ch) await ch.delete('VoiceMaster reset via Dashboard').catch(() => null);
        }
        const { executeSetupReset } = await import('./bot/commands/handlers/tempVcSetup.js');
        await executeSetupReset(guild, configStore);
        await writeGuildCache(guild, redis).catch(() => null);
        console.log(`[event-queue] VoiceMaster reset completed for ${guildId}`);
      } catch (err) {
        console.error(`[event-queue] VoiceMaster reset failed for ${guildId}:`, err.message);
      }
    }
  };

  const SLOW_POLL_MS = 15_000;  // 15s idle poll for faster Dashboard IPC response
  const FAST_POLL_MS = 2_000;   // 2s burst poll for 30s after activity
  let lastActiveAt = 0;

  const loop = async () => {
    while (isRunning) {
      try {
        const raw = await redis.lpop(EVENT_QUEUE).catch(() => null);

        if (raw) {
          lastActiveAt = Date.now();
          let job;
          try {
            job = typeof raw === 'string' ? JSON.parse(raw) : raw;
          } catch {
            job = null;
          }
          if (job) {
            await processJob(job);
          }
          // Drain remaining jobs immediately
          await new Promise(resolve => setImmediate(resolve));
        } else {
          const inBurst = Date.now() - lastActiveAt < 30_000;
          const waitMs = inBurst ? FAST_POLL_MS : SLOW_POLL_MS;
          await new Promise(resolve => setTimeout(resolve, waitMs));
        }
      } catch (err) {
        console.error('[event-queue] Worker error:', err.message);
        await new Promise(resolve => setTimeout(resolve, SLOW_POLL_MS));
      }
    }
  };

  loop();
  console.log('[event-queue] Unified Real-time IPC Worker started (BLPOP / Fast-drain active)');

  return () => { isRunning = false; };
}

function _startHeartbeat(client, redis) {
  if (!redis) return;

  const write = async () => {
    try {
      const mem = process.memoryUsage();
      const cpuUsage = process.cpuUsage();
      const totalCpuUs = cpuUsage.user + cpuUsage.system;
      const cpuPercent = Number(Math.min(100, (totalCpuUs / Math.max(1, process.uptime() * 1_000_000)) * 100).toFixed(1));

      const payload = JSON.stringify({
        ts:                    new Date().toISOString(),
        uptimeS:               Math.floor(process.uptime()),
        uptime:                Math.floor(process.uptime() * 1000),
        cpu:                   isNaN(cpuPercent) ? 0.2 : cpuPercent,
        memory:                mem.rss,
        ping:                  client.ws?.ping >= 0 ? client.ws.ping : 35,
        guilds:                client.guilds?.cache?.size ?? 0,
        ready:                 Boolean(client.user),
        tag:                   client.user?.tag ?? null,
        commit:                process.env.RENDER_GIT_COMMIT?.slice(0, 7) ?? process.env.GIT_COMMIT?.slice(0, 7) ?? 'unknown',
        version:               process.env.npm_package_version ?? 'unknown',
        riotApiKeyConfigured:  Boolean(process.env.RIOT_API_KEY),
        tftApiKeyConfigured:   Boolean(process.env.TFT_API_KEY),
        lavalink:              getLavalinkHealthStatus(),
      });

      await redis.set('heartbeat:bot', payload, 'EX', 600);

      const ownerIds = extractApplicationOwnerIds(client);
      if (ownerIds.length > 0) {
        await redis.set('bot:app_owner_ids', JSON.stringify(ownerIds), 'EX', 86400).catch(() => null);
      }

      // Periodically sync global bot presence from Redis if available
      try {
        const [dbText, dbType, dbStreamUrl] = await redis.mget(
          'config:global:bot_status_text',
          'config:global:bot_status_type',
          'config:global:bot_status_stream_url'
        ).catch(() => [null, null, null]);
        if (dbText !== null) process.env.BOT_STATUS_TEXT = dbText;
        if (dbType !== null) process.env.BOT_STATUS_TYPE = dbType;
        if (dbStreamUrl !== null) process.env.BOT_STATUS_STREAM_URL = dbStreamUrl;
        _updatePresence(client);
      } catch (err) {
        console.warn('[heartbeat-presence] Error syncing bot status from Redis:', err.message);
      }
    } catch (err) {
      console.warn('[heartbeat] Error writing heartbeat:', err.message);
    }
  };

  write();
  const handle = setInterval(write, 300_000);
  handle.unref();
  console.log('[heartbeat] Bot heartbeat started — writing every 300 s');
  return handle;
}

function _updatePresence(client) {
  try {
    const guildsCount = client.guilds?.cache?.size ?? 0;
    let usersCount = 0;
    try {
      usersCount = client.guilds?.cache?.reduce((acc, g) => acc + (g.memberCount || 0), 0) ?? 0;
    } catch {}

    const ping = Math.round(client.ws?.ping >= 0 ? client.ws.ping : 35);
    const uptimeMs = client.uptime || (process.uptime() * 1000);
    const s = Math.floor(uptimeMs / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const uptimeStr = h > 0 ? `${h}h ${m}m` : `${m}m`;

    const rawText = process.env.BOT_STATUS_TEXT || '/help | {guilds} servers';
    const statusText = rawText
      .replace(/\{guilds\}/gi, guildsCount)
      .replace(/\{servers\}/gi, guildsCount)
      .replace(/\{users\}/gi, usersCount.toLocaleString())
      .replace(/\{members\}/gi, usersCount.toLocaleString())
      .replace(/\{ping\}/gi, `${ping}ms`)
      .replace(/\{uptime\}/gi, uptimeStr)
      .replace(/\{prefix\}/gi, '!');

    const rawType = (process.env.BOT_STATUS_TYPE || 'PLAYING').toUpperCase();
    let activityType = ActivityType.Playing;
    if (rawType === 'STREAMING') activityType = ActivityType.Streaming;
    else if (rawType === 'LISTENING') activityType = ActivityType.Listening;
    else if (rawType === 'WATCHING') activityType = ActivityType.Watching;
    else if (rawType === 'COMPETING') activityType = ActivityType.Competing;

    client.user.setPresence({
      activities: [{
        name: statusText,
        type: activityType,
        url: rawType === 'STREAMING' ? (process.env.BOT_STATUS_STREAM_URL || 'https://www.twitch.tv/discord') : undefined
      }],
      status: 'online'
    });
    console.log(`[bot] Presence updated: ${rawType} "${statusText}"`);
  } catch (err) {
    console.error('[bot] Failed to set presence:', err.message);
  }
}

