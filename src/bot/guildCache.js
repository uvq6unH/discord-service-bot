/**
 * guildCache.js — Redis guild metadata & chunked member cache synchronization.
 *
 * Splits guild_cache:{id} (small metadata for config UI) from chunked
 * guild_cache:{id}:members:p:{idx} (500 members/chunk) to stay well under
 * Upstash's 1 MB REST payload limit.
 */

const GUILD_CACHE_KEY               = (id) => `guild_cache:${id}`;
const GUILD_CACHE_MEMBERS_KEY       = (id) => `guild_cache:${id}:members`;
const GUILD_CACHE_MEMBERS_META_KEY  = (id) => `guild_cache:${id}:members:meta`;
const GUILD_CACHE_MEMBERS_CHUNK_KEY = (id, idx) => `guild_cache:${id}:members:p:${idx}`;

export const GUILD_CACHE_MEMBER_CHUNK_SIZE = 500;
export const GUILD_CACHE_TTL_S             = 5 * 3600;
export const GUILD_CACHE_REFRESH_MS        = 4 * 60 * 60_000;

export const REDIS_PENDING_RECONCILE_KEY = 'cache:pending_reconcile_guilds';
export const pendingReconcileGuilds = new Set();
export const metaDebounceTimers = new Map();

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
        id: r.id,
        name: r.name,
        rawPosition: r.rawPosition,
        managed: Boolean(r.managed),
        permissions: String(r.permissions?.bitfield ?? '0'),
        color: r.color ? `#${r.color.toString(16).padStart(6, '0')}` : null,
      }))
      .sort((a, b) => b.rawPosition - a.rawPosition);

    const cachedMembers = [...(guild.members?.cache?.values?.() || [])];
    const hasFullMembers = cachedMembers.length > 0 && cachedMembers.length >= (guild.memberCount || 0);
    const humanCount = hasFullMembers ? cachedMembers.filter((m) => !m.user?.bot).length : undefined;
    const botCount = hasFullMembers ? cachedMembers.filter((m) => m.user?.bot).length : undefined;
    const emojiCount = guild.emojis?.cache ? guild.emojis.cache.size : undefined;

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

export async function reconcilePendingGuilds(client, redis) {
  if (!redis || !client?.guilds?.cache) return 0;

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
