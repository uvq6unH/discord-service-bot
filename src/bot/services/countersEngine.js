import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { markBotOwnedChannel, unmarkBotOwnedChannel, isBotOwnedChannel } from '../../roleSafety.js';

// Cooldown registry: channelId -> nextAllowedAt timestamp (ms)
const MAX_RENAME_CACHE_SIZE = 5_000;
const RENAME_BUDGET_WINDOW_MS = 10 * 60_000; // Discord limit: 2 channel renames per 10 minutes
const RENAME_BUDGET_MAX_PER_WINDOW = 2;
export const channelRenameCooldowns = new Map();
const channelRenameHistory = new Map();

function pruneBoundedMap(map, maxSize, isExpired) {
  for (const [k, v] of map.entries()) {
    if (isExpired(v)) map.delete(k);
  }
  while (map.size > maxSize) {
    const firstKey = map.keys().next().value;
    if (firstKey === undefined) break;
    map.delete(firstKey);
  }
}

export async function isChannelRenameBudgetExhausted(channelId, redis = null, now = Date.now()) {
  if (!channelId) return false;
  const cutoff = now - RENAME_BUDGET_WINDOW_MS;
  if (redis && typeof redis.get === 'function') {
    try {
      const raw = await redis.get(`rename_budget:channel:${channelId}`);
      if (raw) {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        const recent = Array.isArray(parsed) ? parsed.filter((t) => Number.isFinite(t) && t > cutoff) : [];
        if (recent.length >= RENAME_BUDGET_MAX_PER_WINDOW) return true;
      }
    } catch { /* fallback to local budget */ }
  }
  const local = (channelRenameHistory.get(channelId) || []).filter((t) => t > cutoff);
  if (local.length === 0) channelRenameHistory.delete(channelId);
  else channelRenameHistory.set(channelId, local);
  return local.length >= RENAME_BUDGET_MAX_PER_WINDOW;
}

export async function recordChannelRenameAttempt(channelId, redis = null, now = Date.now()) {
  if (!channelId) return;
  const cutoff = now - RENAME_BUDGET_WINDOW_MS;
  let recent = (channelRenameHistory.get(channelId) || []).filter((t) => t > cutoff);
  if (redis && typeof redis.get === 'function') {
    try {
      const raw = await redis.get(`rename_budget:channel:${channelId}`);
      if (raw) {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (Array.isArray(parsed)) {
          recent = [...new Set([...recent, ...parsed])].filter((t) => Number.isFinite(t) && t > cutoff).sort((a, b) => a - b);
        }
      }
    } catch { /* non-fatal */ }
  }
  recent.push(now);
  recent = recent.slice(-RENAME_BUDGET_MAX_PER_WINDOW);
  channelRenameHistory.set(channelId, recent);
  pruneBoundedMap(channelRenameHistory, MAX_RENAME_CACHE_SIZE, (arr) => !arr.some((t) => t > cutoff));
  if (redis && typeof redis.set === 'function') {
    await redis.set(`rename_budget:channel:${channelId}`, JSON.stringify(recent), 'EX', '610').catch(() => null);
  }
}

/**
 * Standardizes retry_after units from Discord API or Discord.js into milliseconds.
 */
export function extractRetryAfterMs(err) {
  if (typeof err?.rawError?.retry_after === 'number') {
    return Math.max(1000, Math.ceil(err.rawError.retry_after * 1000));
  }
  if (typeof err?.retryAfter === 'number') {
    return Math.max(1000, err.retryAfter > 1000 ? Math.ceil(err.retryAfter) : Math.ceil(err.retryAfter * 1000));
  }
  const headerRetryAfter = err?.response?.headers?.get?.('retry-after') ?? err?.headers?.['retry-after'];
  if (headerRetryAfter) {
    const parsedSec = parseFloat(headerRetryAfter);
    if (Number.isFinite(parsedSec) && parsedSec > 0) {
      return Math.max(1000, Math.ceil(parsedSec * 1000));
    }
  }
  if (typeof err?.data?.retry_after === 'number') {
    return Math.max(1000, Math.ceil(err.data.retry_after * 1000));
  }
  return 300_000;
}

export async function isChannelRenameUnderCooldown(channelId, redis = null) {
  if (redis) {
    try {
      const val = await redis.get(`cooldown:channel_rename:${channelId}`);
      if (val) return true;
    } catch {}
  }
  const localCooldown = channelRenameCooldowns.get(channelId) ?? 0;
  return Date.now() < localCooldown;
}

export function handleChannelRenameError(err, channelId, redis = null) {
  const isRateLimit = err?.status === 429 || err?.code === 'RATE_LIMITED' || err?.name === 'RateLimitError';
  if (isRateLimit) {
    const retryAfterMs = extractRetryAfterMs(err);
    const nextAllowedAt = Date.now() + retryAfterMs;
    const now = Date.now();
    channelRenameCooldowns.set(channelId, nextAllowedAt);
    pruneBoundedMap(channelRenameCooldowns, MAX_RENAME_CACHE_SIZE, (exp) => exp <= now);
    if (redis) {
      const ttlSec = Math.max(1, Math.ceil(retryAfterMs / 1000));
      redis.set(`cooldown:channel_rename:${channelId}`, '1', 'EX', String(ttlSec)).catch(() => null);
    }
    console.warn(`[countersEngine] Discord rate limit (429) renaming #${channelId}: backing off for ${Math.ceil(retryAfterMs / 1000)}s`);
    return retryAfterMs;
  }
  console.warn(`[countersEngine] Could not rename channel #${channelId} (Code ${err?.code || 'ERR'}):`, err?.message);
  return null;
}

export async function readGuildCacheMeta(redis, guildId) {
  if (!redis || !guildId) return null;
  try {
    const rawMeta = await redis.get(`guild_cache:${guildId}`).catch(() => null);
    if (!rawMeta) return null;
    const parsed = typeof rawMeta === 'string' ? JSON.parse(rawMeta) : rawMeta;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Calculates current statistic count for a specific counter type in a guild.
 */
export async function calculateCounterStat(guild, counter, redis = null, guildId = null, cachedMeta = null) {
  const targetGuildId = guild?.id || guildId;
  const type = counter.type;
  const roleId = counter.roleId;

  if (guild) {
    if (['users', 'bots', 'membersWithRole', 'membersWithoutRole', 'onlineMembers', 'offlineMembers'].includes(type)) {
      if (guild.members.cache.size < guild.memberCount) {
        await guild.members.fetch().catch(() => null);
      }
    }

    switch (type) {
      case 'members':
        return guild.memberCount || guild.members.cache.size || 0;
      case 'users':
        return guild.members.cache.filter(m => !m.user?.bot).size;
      case 'bots':
        return guild.members.cache.filter(m => m.user?.bot).size;
      case 'roles':
        return guild.roles.cache.size;
      case 'channels':
        return guild.channels.cache.size;
      case 'textChannels':
        return guild.channels.cache.filter(c => c.type === ChannelType.GuildText).size;
      case 'voiceChannels':
        return guild.channels.cache.filter(c => c.type === ChannelType.GuildVoice || c.type === 2).size;
      case 'categoryChannels':
        return guild.channels.cache.filter(c => c.type === ChannelType.GuildCategory || c.type === 4).size;
      case 'announcementChannels':
        return guild.channels.cache.filter(c => c.type === ChannelType.GuildNews || c.type === ChannelType.GuildAnnouncement).size;
      case 'stageChannels':
        return guild.channels.cache.filter(c => c.type === ChannelType.GuildStageVoice).size;
      case 'membersWithRole':
        if (!roleId) return 0;
        return guild.members.cache.filter(m => m.roles.cache.has(roleId)).size;
      case 'membersWithoutRole':
        if (!roleId) return 0;
        return guild.members.cache.filter(m => !m.roles.cache.has(roleId)).size;
      case 'emojis':
        return guild.emojis.cache.size;
      case 'nitroBoosts':
        return guild.premiumSubscriptionCount || 0;
      case 'nitroBoostTier':
        return guild.premiumTier || 0;
      case 'onlineMembers':
        return guild.members.cache.filter(m => ['online', 'idle', 'dnd'].includes(m.presence?.status)).size;
      case 'offlineMembers':
        return Math.max(0, (guild.memberCount || 0) - guild.members.cache.filter(m => ['online', 'idle', 'dnd'].includes(m.presence?.status)).size);
      case 'static':
        return counter.staticValue ?? 0;
      default:
        return guild.memberCount || 0;
    }
  }

  // Fallback if guild is null (read-only from Redis cache in Split Mode)
  const meta = cachedMeta || await readGuildCacheMeta(redis, targetGuildId);
  if (meta) {
    const channels = Array.isArray(meta.channels) ? meta.channels : [];
    switch (type) {
      case 'members': return meta.memberCount || 0;
      case 'users': return typeof meta.humanCount === 'number' ? meta.humanCount : (meta.memberCount || 0);
      case 'bots': return typeof meta.botCount === 'number' ? meta.botCount : 0;
      case 'roles': return meta.roleCount ?? meta.roles?.length ?? 0;
      case 'channels': return meta.channelCount ?? channels.length ?? 0;
      case 'textChannels': return channels.filter(c => c.type === ChannelType.GuildText || c.type === 0).length;
      case 'voiceChannels': return channels.filter(c => c.type === ChannelType.GuildVoice || c.type === 2).length;
      case 'categoryChannels': return channels.filter(c => c.type === ChannelType.GuildCategory || c.type === 4).length;
      case 'announcementChannels': return channels.filter(c => c.type === ChannelType.GuildNews || c.type === ChannelType.GuildAnnouncement || c.type === 5).length;
      case 'stageChannels': return channels.filter(c => c.type === ChannelType.GuildStageVoice || c.type === 13).length;
      case 'emojis': return typeof meta.emojiCount === 'number' ? meta.emojiCount : 0;
      case 'nitroBoosts': return meta.premiumSubscriptionCount || 0;
      case 'nitroBoostTier': return meta.premiumTier || 0;
      case 'static': return counter.staticValue ?? 0;
      default: return meta.memberCount || 0;
    }
  }

  return 0;
}

/**
 * Formats a number for display (e.g., 1500 -> "1,500")
 */
export function formatCountNumber(count) {
  if (typeof count !== 'number' || isNaN(count)) return '0';
  return count.toLocaleString('en-US');
}

/**
 * Resolves goal milestone for goal-type counters.
 */
export function resolveGoalMilestone(counter, currentCount) {
  const goals = Array.isArray(counter.goals) ? counter.goals : [];
  if (goals.length === 0) return { targetGoal: null, updatedIndex: 0 };

  const sortedGoals = [...goals].sort((a, b) => a - b);
  let index = counter.currentGoalIndex || 0;
  while (index < sortedGoals.length && currentCount >= sortedGoals[index]) {
    index++;
  }

  return {
    targetGoal: sortedGoals[index] || 0,
    updatedIndex: index
  };
}

/**
 * Evaluates target channel name for counter based on template.
 */
export function generateCounterChannelName(counter, currentCount, targetGoal = null) {
  const template = counter.channelNameTemplate || (targetGoal !== null ? '\uD83C\uDFAF Goal: {count}/{goal}' : '\uD83D\uDC65 Members: {count}');
  const formattedCount = formatCountNumber(currentCount);
  const formattedGoal = targetGoal !== null ? formatCountNumber(targetGoal) : '';

  const resultName = template
    .replace(/\{count\}/gi, formattedCount)
    .replace(/\{goal\}/gi, formattedGoal);

  return resultName.slice(0, 95);
}

/**
 * Computes live calculated stats for a counter (read-only, no Discord mutations).
 * Works in both Bot process (live guild) and Dashboard Split Mode (guild_cache:<guildId>).
 */
export async function enrichCounterWithLiveStats(guild, counter, redis = null, guildId = null, cachedMeta = null) {
  if (!counter) return counter;
  const targetGuildId = guild?.id || guildId;
  const meta = !guild && redis && targetGuildId
    ? (cachedMeta || await readGuildCacheMeta(redis, targetGuildId))
    : cachedMeta;

  const rawCount = await calculateCounterStat(guild, counter, redis, targetGuildId, meta);
  let targetGoal = null;

  if (counter.isGoal) {
    const goalRes = resolveGoalMilestone(counter, rawCount);
    targetGoal = goalRes.targetGoal;
  }

  const evaluatedName = generateCounterChannelName(counter, rawCount, targetGoal);

  let channelExists = false;
  if (guild && counter.channelId) {
    const ch = guild.channels.cache.get(counter.channelId) || await guild.channels.fetch(counter.channelId).catch(() => null);
    channelExists = Boolean(ch);
  } else if (meta && counter.channelId) {
    channelExists = Array.isArray(meta.channels) &&
      meta.channels.some((c) => c && String(c.id) === String(counter.channelId));
  }

  return {
    ...counter,
    liveCount: rawCount,
    formattedCount: formatCountNumber(rawCount),
    targetGoal,
    formattedGoal: targetGoal !== null ? formatCountNumber(targetGoal) : null,
    evaluatedName,
    channelExists,
    lastSyncError: String(counter.lastSyncError ?? ''),
  };
}

async function persistCounterPatch(guildId, counter, patch, configStore) {
  if (!configStore || !guildId || !counter?.id) return;
  if (typeof configStore.upsertCounter === 'function') {
    await configStore.upsertCounter(guildId, {
      counter: {
        id: counter.id,
        type: counter.type,
        ...patch,
      },
      // Do not implicitly flip countersEnabled when persisting bot sync metadata
      countersEnabled: undefined,
    }).catch(() => null);
    return;
  }

  const latestConfig = await configStore.getGuildConfig(guildId, { fresh: true }).catch(() => null);
  if (!latestConfig) return;
  const updatedCounters = (latestConfig.counters || []).map((c) =>
    c.id === counter.id ? { ...c, ...patch } : c
  );
  await configStore.updateGuildConfig(guildId, { counters: updatedCounters }).catch(() => null);
}

/**
 * Creates (or updates if channelId still exists) a single counter voice channel on Discord.
 * Returns { success, channelId, name } or { success: false, error }.
 */
export async function createCounterChannel(guild, counter, configStore) {
  if (!guild || !counter) return { success: false, error: 'Missing guild or counter' };

  try {
    const rawCount = await calculateCounterStat(guild, counter);
    let targetGoal = null;
    let newGoalIndex = counter.currentGoalIndex;

    if (counter.isGoal) {
      const goalRes = resolveGoalMilestone(counter, rawCount);
      targetGoal = goalRes.targetGoal;
      newGoalIndex = goalRes.updatedIndex;
    }

    const expectedName = generateCounterChannelName(counter, rawCount, targetGoal);
    const redis = configStore?._redis ?? null;

    // If channel already exists on Discord, rename if needed and clear stale errors
    if (counter.channelId) {
      const existing = guild.channels.cache.get(counter.channelId) || await guild.channels.fetch(counter.channelId).catch(() => null);
      if (existing) {
        const underCooldown = await isChannelRenameUnderCooldown(existing.id, redis)
          || await isChannelRenameBudgetExhausted(existing.id, redis);
        if (underCooldown) {
          console.log(`[countersEngine] Channel #${existing.id} is under cluster rate limit backoff. Skipping rename.`);
          return { success: true, channelId: existing.id, name: existing.name, count: rawCount, targetGoal };
        }
        if (existing.name !== expectedName) {
          await recordChannelRenameAttempt(existing.id, redis);
          await existing.setName(expectedName).catch(err => handleChannelRenameError(err, existing.id, redis));
        }
        if (counter.lastSyncError || newGoalIndex !== counter.currentGoalIndex) {
          await persistCounterPatch(guild.id, counter, {
            lastSyncError: '',
            ...(newGoalIndex !== counter.currentGoalIndex ? { currentGoalIndex: newGoalIndex } : {}),
          }, configStore);
        }
        return { success: true, channelId: existing.id, name: expectedName, count: rawCount, targetGoal };
      }
    }

    // Find or create the category
    const config = configStore ? await configStore.getGuildConfig(guild.id, { fresh: true }).catch(() => ({})) : {};
    let category = null;

    if (config.counterCategoryId) {
      category = await guild.channels.fetch(config.counterCategoryId).catch(() => null);
      if (category && category.type !== ChannelType.GuildCategory) category = null;
    }

    if (!category) {
      let fetched;
      try { fetched = await guild.channels.fetch(); } catch { fetched = guild.channels.cache; }
      category = [...fetched.values()].find(c =>
        c.type === ChannelType.GuildCategory && /counter|stat|server stats/i.test(c.name)
      ) || null;
    }

    if (!category) {
      category = await guild.channels.create({
        name: '\uD83D\uDCCA Server Stats',
        type: ChannelType.GuildCategory
      }).catch(() => null);
      if (category) {
        await markBotOwnedChannel(redis, guild.id, category.id);
      }
    }

    if (category && configStore && config.counterCategoryId !== category.id) {
      await configStore.updateGuildConfig(guild.id, { counterCategoryId: category.id }).catch(() => null);
    }

    const everyoneRoleId = guild.roles?.everyone?.id || guild.id;
    let channel = null;

    try {
      channel = await guild.channels.create({
        name: expectedName,
        type: ChannelType.GuildVoice,
        parent: category?.id,
        permissionOverwrites: [
          {
            id: everyoneRoleId,
            deny: [PermissionFlagsBits.Connect],
            allow: [PermissionFlagsBits.ViewChannel]
          }
        ]
      });
    } catch (err1) {
      console.warn(`[countersEngine] Channel create with overwrites failed:`, err1.message);
      try {
        channel = await guild.channels.create({
          name: expectedName,
          type: ChannelType.GuildVoice,
          parent: category?.id
        });
      } catch (err2) {
        console.warn(`[countersEngine] Channel create under category failed:`, err2.message);
        try {
          channel = await guild.channels.create({
            name: expectedName,
            type: ChannelType.GuildVoice
          });
        } catch (err3) {
          const errMsg = err3?.message || 'Channel creation failed';
          console.error(`[countersEngine] CRITICAL: Channel creation failed for counter ${counter.id}:`, errMsg);
          await persistCounterPatch(guild.id, counter, { channelId: null, lastSyncError: errMsg }, configStore);
          return { success: false, error: errMsg };
        }
      }
    }

    if (!channel) {
      const errMsg = 'Channel creation returned null';
      await persistCounterPatch(guild.id, counter, { channelId: null, lastSyncError: errMsg }, configStore);
      return { success: false, error: errMsg };
    }

    await markBotOwnedChannel(redis, guild.id, channel.id);

    await persistCounterPatch(guild.id, counter, {
      channelId: channel.id,
      currentGoalIndex: newGoalIndex,
      lastSyncError: '',
    }, configStore);

    console.log(`[countersEngine] Created counter channel "${channel.name}" (${channel.id})`);

    return {
      success: true,
      channelId: channel.id,
      name: expectedName,
      count: rawCount,
      targetGoal
    };
  } catch (err) {
    const errMsg = err?.message || 'Unknown error';
    console.error(`[countersEngine] Error creating counter channel ${counter.id}:`, err);
    await persistCounterPatch(guild.id, counter, { lastSyncError: errMsg }, configStore);
    return { success: false, error: errMsg };
  }
}

const BOT_STATS_CATEGORY_NAME_RE = /^📊\s*server stats$/i;

/**
 * Deletes the empty bot-created `📊 Server Stats` category when 0 counters remain.
 * Never deletes categories that still contain other channels or when counters remain configured.
 */
export async function cleanupEmptyCounterCategory(
  guild,
  configStore,
  { parentChannelId = null, deletedChannelId = null } = {}
) {
  if (!guild || !configStore) return { deleted: false };

  try {
    const config = await configStore.getGuildConfig(guild.id, { fresh: true, includeSecrets: false }).catch(() => null);
    if (Array.isArray(config?.counters) && config.counters.length > 0) {
      return { deleted: false, reason: 'COUNTERS_REMAIN' };
    }

    const fetched = await guild.channels.fetch().catch(() => guild.channels.cache);
    const allChannels = [...(fetched?.values?.() || guild.channels.cache?.values?.() || [])];

    let category = null;
    if (config?.counterCategoryId) {
      category = allChannels.find(
        (c) => c && c.id === config.counterCategoryId && c.type === ChannelType.GuildCategory
      ) || null;
    }

    if (!category && parentChannelId) {
      const parentCand = allChannels.find(
        (c) => c && c.id === parentChannelId && c.type === ChannelType.GuildCategory
      );
      if (parentCand && BOT_STATS_CATEGORY_NAME_RE.test(String(parentCand.name ?? '').trim())) {
        category = parentCand;
      }
    }

    if (!category) {
      category = allChannels.find(
        (c) => c && c.type === ChannelType.GuildCategory && BOT_STATS_CATEGORY_NAME_RE.test(String(c.name ?? '').trim())
      ) || null;
    }

    if (!category) {
      if (config?.counterCategoryId) {
        await configStore.updateGuildConfig(guild.id, { counterCategoryId: '' }).catch(() => null);
      }
      return { deleted: false, reason: 'CATEGORY_NOT_FOUND' };
    }

    const remainingChildren = allChannels.filter(
      (c) => c && c.id !== deletedChannelId && c.parentId === category.id
    );
    if (remainingChildren.length > 0) {
      return { deleted: false, reason: 'NOT_EMPTY' };
    }

    await category.delete('All counter channels deleted');
    if (config?.counterCategoryId) {
      await configStore.updateGuildConfig(guild.id, { counterCategoryId: '' }).catch(() => null);
    }
    console.log(`[countersEngine] Deleted empty counter category "${category.name}" (${category.id})`);
    return { deleted: true, categoryId: category.id };
  } catch (err) {
    console.warn(`[countersEngine] Could not clean up empty counter category:`, err?.message || err);
    return { deleted: false, reason: err?.message || 'CLEANUP_ERROR' };
  }
}

/**
 * Deletes a counter's voice channel on Discord, and removes the empty counter category if no counters remain.
 */
export async function deleteCounterChannel(guild, channelId, configStore = null, redis = null) {
  if (!guild) return { deletedChannel: false, deletedCategory: false };
  let deletedChannel = false;
  let parentChannelId = null;
  const activeRedis = redis ?? configStore?._redis ?? guild?.client?.redis ?? null;

  if (channelId) {
    try {
      const ch = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
      if (ch) {
        let allowedToDelete = await isBotOwnedChannel(activeRedis, guild.id, ch.id);
        if (!allowedToDelete && ch.type === ChannelType.GuildVoice) {
          // Legacy pre-tracking fallback: only allow voice channels under the Stats category
          const cfg = configStore ? await configStore.getGuildConfig(guild.id, { fresh: true, includeSecrets: false }).catch(() => null) : null;
          if (cfg?.counterCategoryId && ch.parentId === cfg.counterCategoryId) {
            allowedToDelete = true;
          } else if (ch.parentId) {
            const parentCh = guild.channels.cache.get(ch.parentId) || await guild.channels.fetch(ch.parentId).catch(() => null);
            if (parentCh && BOT_STATS_CATEGORY_NAME_RE.test(String(parentCh.name ?? '').trim())) {
              allowedToDelete = true;
            }
          }
        }
        if (!allowedToDelete) {
          console.warn(`[countersEngine] Refused to delete non-bot-owned channel ${channelId} in guild ${guild.id}`);
        } else {
          parentChannelId = ch.parentId ?? null;
          await ch.delete('Counter deleted via Dashboard').then(async () => {
            deletedChannel = true;
            await unmarkBotOwnedChannel(activeRedis, guild.id, channelId);
            console.log(`[countersEngine] Deleted counter channel ${channelId}`);
          }).catch(() => null);
        }
      }
    } catch (err) {
      console.warn(`[countersEngine] Could not delete channel ${channelId}:`, err.message);
    }
  }

  let deletedCategory = false;
  if (configStore) {
    const catRes = await cleanupEmptyCounterCategory(guild, configStore, {
      parentChannelId,
      deletedChannelId: deletedChannel ? channelId : null,
    });
    deletedCategory = Boolean(catRes?.deleted);
  }

  return { deletedChannel, deletedCategory };
}

/**
 * Full reconciliation for a guild's counters:
 * - Creates channels for pending counters (!channelId) or counters whose channel was manually deleted on Discord
 * - Renames existing channels when counts, goals, or templates changed
 * - Cleans up orphaned empty `📊 Server Stats` category when 0 counters exist
 * - Persists goal index advances and sync error diagnostics
 */
export async function syncGuildCounters(guild, configStore, redis = null) {
  if (!guild || !configStore) return { created: 0, updated: 0, failed: 0, errors: [], deletedCategory: false };

  const config = await configStore.getGuildConfig(guild.id, { fresh: true, includeSecrets: false }).catch(() => null);
  if (!config) {
    return { created: 0, updated: 0, failed: 0, errors: [], deletedCategory: false };
  }

  const countersList = Array.isArray(config.counters) ? config.counters : [];
  if (countersList.length === 0) {
    const catCleanup = await cleanupEmptyCounterCategory(guild, configStore);
    return { created: 0, updated: 0, failed: 0, errors: [], deletedCategory: Boolean(catCleanup?.deleted) };
  }

  if (config.countersEnabled === false) {
    return { created: 0, updated: 0, failed: 0, errors: [], deletedCategory: false };
  }

  const enabledCounters = countersList.filter((c) => c && c.enabled !== false);
  if (enabledCounters.length === 0) {
    return { created: 0, updated: 0, failed: 0, errors: [], deletedCategory: false };
  }

  await guild.channels.fetch().catch(() => null);

  let created = 0;
  let updated = 0;
  let failed = 0;
  const errors = [];
  const activeRedis = redis ?? configStore?._redis ?? null;

  for (const counter of enabledCounters) {
    try {
      const existing = counter.channelId
        ? (guild.channels.cache.get(counter.channelId) || await guild.channels.fetch(counter.channelId).catch(() => null))
        : null;

      if (!existing?.id) {
        const res = await createCounterChannel(guild, { ...counter, channelId: null }, configStore);
        if (res?.success) {
          created++;
        } else {
          failed++;
          errors.push({ id: counter.id, error: res?.error || 'CREATE_FAILED' });
        }
        continue;
      }

      const rawCount = await calculateCounterStat(guild, counter);
      let targetGoal = null;
      let newGoalIndex = counter.currentGoalIndex || 0;
      if (counter.isGoal) {
        const goalRes = resolveGoalMilestone(counter, rawCount);
        targetGoal = goalRes.targetGoal;
        newGoalIndex = goalRes.updatedIndex;
      }

      const expectedName = generateCounterChannelName(counter, rawCount, targetGoal);
      const underCooldown = await isChannelRenameUnderCooldown(existing.id, activeRedis)
        || await isChannelRenameBudgetExhausted(existing.id, activeRedis);
      let renameFailedMsg = '';

      if (!underCooldown && existing.name !== expectedName) {
        try {
          await recordChannelRenameAttempt(existing.id, activeRedis);
          await existing.setName(expectedName);
          updated++;
        } catch (renameErr) {
          handleChannelRenameError(renameErr, existing.id, activeRedis);
          renameFailedMsg = renameErr?.message || 'RENAME_FAILED';
        }
      }

      const goalChanged = Boolean(counter.isGoal && newGoalIndex !== (counter.currentGoalIndex || 0));
      if (renameFailedMsg) {
        await persistCounterPatch(guild.id, counter, { lastSyncError: renameFailedMsg }, configStore);
      } else if (goalChanged || counter.lastSyncError) {
        await persistCounterPatch(guild.id, counter, {
          ...(goalChanged ? { currentGoalIndex: newGoalIndex } : {}),
          ...(counter.lastSyncError ? { lastSyncError: '' } : {}),
        }, configStore);
      }
    } catch (err) {
      failed++;
      const msg = err?.message || 'SYNC_ERROR';
      errors.push({ id: counter.id, error: msg });
      console.warn(`[countersEngine] Error syncing counter ${counter.id}:`, msg);
      await persistCounterPatch(guild.id, counter, { lastSyncError: msg }, configStore);
    }
  }

  return { created, updated, failed, errors };
}

/**
 * Updates all existing counter channel names with current stats.
 * Only renames channels that already exist. Does NOT create or delete anything.
 */
export async function refreshCounterNames(guild, configStore) {
  if (!guild || !configStore) return [];

  const config = await configStore.getGuildConfig(guild.id, { fresh: true, includeSecrets: false });
  if (config.countersEnabled === false) return [];

  const countersList = Array.isArray(config.counters) ? config.counters : [];
  const results = [];

  for (const counter of countersList) {
    if (!counter.channelId || counter.enabled === false) continue;

    try {
      const ch = guild.channels.cache.get(counter.channelId) || await guild.channels.fetch(counter.channelId).catch(() => null);
      if (!ch) continue;

      const rawCount = await calculateCounterStat(guild, counter);
      let targetGoal = null;
      let newGoalIndex = counter.currentGoalIndex || 0;
      if (counter.isGoal) {
        const goalRes = resolveGoalMilestone(counter, rawCount);
        targetGoal = goalRes.targetGoal;
        newGoalIndex = goalRes.updatedIndex;
      }

      const expectedName = generateCounterChannelName(counter, rawCount, targetGoal);

      const redis = configStore?._redis;
      const underCooldown = await isChannelRenameUnderCooldown(ch.id, redis);
      if (underCooldown) {
        continue;
      }

      if (ch.name !== expectedName) {
        await ch.setName(expectedName).catch(err => handleChannelRenameError(err, ch.id, redis));
        results.push({ id: counter.id, name: expectedName, count: rawCount });
      }
      if (counter.isGoal && newGoalIndex !== (counter.currentGoalIndex || 0)) {
        await persistCounterPatch(guild.id, counter, { currentGoalIndex: newGoalIndex }, configStore);
      }
    } catch (err) {
      console.warn(`[countersEngine] Error refreshing counter ${counter.id}:`, err.message);
    }
  }

  return results;
}

/**
 * Background reconciliation & refresh loop (every 30 min).
 * Creates pending/deleted counter channels and updates live stats.
 */
export function startCounterRefreshLoop(
  client,
  configStore,
  intervalMs = 30 * 60 * 1000,
  redis = null,
  onGuildMutated = null
) {
  if (!client || !configStore) return;

  console.log('[countersEngine] Counter sync & refresh loop started (every 30 min).');

  const runPass = async () => {
    try {
      for (const [, guild] of client.guilds.cache) {
        const res = await syncGuildCounters(guild, configStore, redis).catch(() => null);
        if ((res?.created > 0 || res?.deletedCategory) && typeof onGuildMutated === 'function') {
          await onGuildMutated(guild).catch(() => null);
        }
      }
    } catch (err) {
      console.error('[countersEngine] Error in counter sync loop:', err.message);
    }
  };

  if (client.guilds?.cache?.size > 0) {
    const startupTimer = setTimeout(() => {
      runPass().catch(() => null);
    }, 10_000);
    startupTimer.unref?.();
  }

  const timer = setInterval(runPass, intervalMs);
  timer.unref();
  return timer;
}
