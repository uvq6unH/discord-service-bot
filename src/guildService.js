import crypto from 'crypto';
import { GUILD_LIFECYCLE_KEY, getGuildLifecycle } from './guildLifecycle.js';
import { buildBotInviteUrl } from './utils/inviteUrl.js';
import { safeJsonParse } from './safeJson.js';

const ADMINISTRATOR_BIT = 0x8n;
const MANAGE_GUILD_BIT = 0x20n;

/**
 * Shared Discord permission helper: returns true when caller owns the guild
 * or holds Administrator (0x8) or Manage Guild (0x20).
 */
export function hasManageGuildPermission(guild) {
  if (!guild) return false;
  if (guild.owner) return true;
  try {
    const perms = BigInt(guild.permissions ?? 0);
    return (perms & ADMINISTRATOR_BIT) === ADMINISTRATOR_BIT || (perms & MANAGE_GUILD_BIT) === MANAGE_GUILD_BIT;
  } catch {
    return false;
  }
}

/**
 * Build the sorted Dashboard guild selector list from OAuth guilds + Redis cache/lifecycle.
 */
export async function processGuildsList(userGuilds, isDev, deps = {}) {
  const {
    redis = null,
    configStore,
    clientId = process.env.DISCORD_CLIENT_ID,
    lifecycleKeyFn = GUILD_LIFECYCLE_KEY,
    getLifecycleFn = getGuildLifecycle,
    inviteUrlFn = buildBotInviteUrl,
    parseJsonFn = safeJsonParse,
  } = deps;

  const configuredGuildIds = configStore ? await configStore.listGuildIds() : [];
  const guildsById = new Map();

  // User's manageable guilds from Discord OAuth
  const userManageableMap = new Map();
  for (const g of (userGuilds ?? [])) {
    if (hasManageGuildPermission(g)) {
      userManageableMap.set(g.id, g);
    }
  }

  const configuredSet = new Set(configuredGuildIds);
  const manageableIds = Array.from(userManageableMap.keys());
  const guildCacheMap = new Map();
  const lifecycleMap = new Map();
  let batchMetaOk = false;

  if (redis && manageableIds.length > 0 && typeof redis.mget === 'function') {
    try {
      const CHUNK_SIZE = 100;
      for (let i = 0; i < manageableIds.length; i += CHUNK_SIZE) {
        const slice = manageableIds.slice(i, i + CHUNK_SIZE);
        const raws = await redis.mget(...slice.map((id) => `guild_cache:${id}`));
        if (Array.isArray(raws)) {
          for (let j = 0; j < slice.length; j += 1) {
            if (raws[j] != null) guildCacheMap.set(slice[j], parseJsonFn(raws[j], null));
          }
        }
      }
      const missingLifecycleIds = manageableIds.filter((id) => !guildCacheMap.get(id));
      for (let i = 0; i < missingLifecycleIds.length; i += CHUNK_SIZE) {
        const slice = missingLifecycleIds.slice(i, i + CHUNK_SIZE);
        const raws = await redis.mget(...slice.map((id) => lifecycleKeyFn(id)));
        if (Array.isArray(raws)) {
          for (let j = 0; j < slice.length; j += 1) {
            if (raws[j] != null) {
              const parsed = typeof raws[j] === 'string' ? parseJsonFn(raws[j], null) : raws[j];
              if (parsed) lifecycleMap.set(slice[j], parsed);
            }
          }
        }
      }
      batchMetaOk = true;
    } catch {
      batchMetaOk = false;
    }
  }

  const archivedMap = new Map();
  const configuredManageableIds = manageableIds.filter((id) => configuredSet.has(id));
  for (let i = 0; i < configuredManageableIds.length; i += 20) {
    const slice = configuredManageableIds.slice(i, i + 20);
    await Promise.all(slice.map(async (id) => {
      try {
        const config = await configStore.getGuildConfig(id, { includeSecrets: false });
        archivedMap.set(id, Boolean(config?.archived));
      } catch {
        archivedMap.set(id, false);
      }
    }));
  }

  // Determine bot presence for each manageable guild
  for (const [id, oauthMeta] of userManageableMap.entries()) {
    const oauthIcon = oauthMeta?.icon
      ? `https://cdn.discordapp.com/icons/${id}/${oauthMeta.icon}.png?size=64`
      : null;

    let isBotPresent = false;
    let presence = 'unknown'; // 'present' | 'absent' | 'unknown'
    let guildName = oauthMeta.name;
    let iconUrl = oauthIcon;

    // 1. Check Redis gateway cache
    if (redis) {
      try {
        const meta = batchMetaOk
          ? guildCacheMap.get(id) ?? null
          : parseJsonFn(await redis.get(`guild_cache:${id}`), null);
        if (meta) {
          isBotPresent = true;
          presence = 'present';
          guildName = meta?.name ?? oauthMeta.name;
          iconUrl = meta?.iconURL ?? oauthIcon;
        }
      } catch { /* ignore */ }
    }

    // 2. Check distributed lifecycle record in Redis
    if (!isBotPresent) {
      try {
        const lifecycle = batchMetaOk
          ? lifecycleMap.get(id) ?? null
          : await getLifecycleFn(redis, id);
        if (lifecycle) {
          if (lifecycle.botPresent) {
            isBotPresent = true;
            presence = 'present';
          } else if (lifecycle.reason === 'kicked' || lifecycle.reason === 'inaccessible') {
            isBotPresent = false;
            presence = 'absent';
          } else if (lifecycle.reason === 'outage') {
            isBotPresent = false;
            presence = 'unknown';
          }
        }
      } catch { /* ignore */ }
    }

    const isConfigured = configuredSet.has(id);
    const isArchived = isConfigured ? Boolean(archivedMap.get(id)) : false;
    const inviteUrl = !isBotPresent ? inviteUrlFn({ clientId, guildId: id }) : null;

    guildsById.set(id, {
      id,
      name: guildName,
      icon: iconUrl,
      configured: isConfigured,
      archived: isArchived,
      botPresent: isBotPresent,
      presence,
      inviteUrl,
    });
  }

  // Fallback in dev mode when user has no OAuth guilds
  if (isDev && userManageableMap.size === 0) {
    for (const guildId of configuredGuildIds) {
      if (!guildsById.has(guildId)) {
        let isBotPresent = false;
        let presence = 'unknown';
        const lifecycle = await getLifecycleFn(redis, guildId).catch(() => null);
        if (lifecycle) {
          isBotPresent = Boolean(lifecycle.botPresent);
          presence = lifecycle.botPresent ? 'present' : (lifecycle.reason === 'kicked' ? 'absent' : 'unknown');
        }
        const config = await configStore.getGuildConfig(guildId).catch(() => null);
        const inviteUrl = !isBotPresent ? inviteUrlFn({ clientId, guildId }) : null;
        guildsById.set(guildId, {
          id: guildId,
          name: `Server ${guildId}`,
          icon: null,
          configured: true,
          archived: Boolean(config?.archived),
          botPresent: isBotPresent,
          presence,
          inviteUrl,
        });
      }
    }
  }

  return [...guildsById.values()].sort((a, b) => {
    if (a.botPresent !== b.botPresent) return a.botPresent ? -1 : 1;
    if (a.configured !== b.configured) return a.configured ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function getDiscordApiBaseUrl() {
  const raw = process.env.DISCORD_API_BASE_URL?.trim();
  if (!raw) return 'https://discord.com/api/v10';
  const clean = raw.replace(/\/+$/, '');
  if (clean.endsWith('/api')) {
    return `${clean}/v10`;
  }
  if (!clean.includes('/api')) {
    return `${clean}/api/v10`;
  }
  return clean;
}
const DISCORD_API = getDiscordApiBaseUrl();
const DISCORD_USER_AGENT = 'DiscordBot (https://github.com/uvq6unH/discord-service-bot, 1.0.0)';
export const SOFT_TTL_MS = 30 * 1000;          // 30 seconds (Quick refresh for newly created servers)
export const HARD_TTL_SEC = 5 * 60;            // 5 minutes max cache lifetime for OAuth permissions
const REVALIDATE_LEASE_SEC = 60;         // 60 seconds
const MUTEX_LEASE_SEC = 30;              // 30 seconds
const FETCH_TIMEOUT_MS = 10000;          // 10 seconds

// In-memory fallback registries when Redis is offline/undefined
const _guildCacheMem = new Map();
const _rateLimitMem = new Map();
const _revalidateLockMem = new Map();
const _mutexLockMem = new Map();

// Local process-level single-flight cache revalidation Map
const _pendingFetches = new Map();

let _lastVersion = 0;
function getNextMonotonicVersion() {
  const now = Date.now();
  if (now <= _lastVersion) {
    _lastVersion += 1;
  } else {
    _lastVersion = now;
  }
  return _lastVersion;
}

// Lua Script for Monotonic Cache Writes on Redis Hash (checks version field natively)
const WRITE_CACHE_LUA = `
local key = KEYS[1]
local version = tonumber(ARGV[1])
local data = ARGV[2]
local ttl = tonumber(ARGV[3])
local fetchedAt = ARGV[4]

local current_version = redis.call("hget", key, "version")
if not current_version or version > tonumber(current_version) then
    redis.call("hset", key, "version", version, "data", data, "fetchedAt", fetchedAt)
    redis.call("expire", key, ttl)
    return 1
else
    return 0
end
`;

// Lua Script for Atomic Lock Release (compare-and-delete)
const COMPARE_AND_DELETE_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
else
    return 0
end
`;

function parseHash(flatArray) {
  if (!flatArray || !Array.isArray(flatArray)) return null;
  const obj = {};
  for (let i = 0; i < flatArray.length; i += 2) {
    obj[flatArray[i]] = flatArray[i + 1];
  }
  return obj.data ? obj : null;
}

export function createGuildService(redis) {
  // Helper to run Lua scripts on Upstash/Redis
  async function runLua(script, keys, args) {
    if (redis) {
      try {
        return await redis.eval(script, keys.length, ...keys, ...args);
      } catch (err) {
        console.error('[guildService] Lua script execution failed:', err.message);
        return 0;
      }
    }
    return 0;
  }

  // --- Lock Primitives ---

  async function acquireLock(lockKey, token, leaseSec) {
    if (redis) {
      try {
        const res = await redis.set(lockKey, token, 'EX', leaseSec, 'NX');
        return res === 'OK' || res === true || res === 1;
      } catch {
        return false;
      }
    }
    // Fallback in-memory
    const now = Date.now();
    const entry = _mutexLockMem.get(lockKey);
    if (entry && now < entry.expiresAt) return false;
    _mutexLockMem.set(lockKey, { token, expiresAt: now + leaseSec * 1000 });
    return true;
  }

  async function releaseLock(lockKey, token) {
    if (redis) {
      return await runLua(COMPARE_AND_DELETE_LUA, [lockKey], [token]);
    }
    // Fallback in-memory
    const entry = _mutexLockMem.get(lockKey);
    if (entry && entry.token === token) {
      _mutexLockMem.delete(lockKey);
      return true;
    }
    return false;
  }

  // --- Rate Limit Primitives ---

  async function isRateLimited(userId) {
    const key = `ratelimit:discord:guilds:${userId}`;
    if (redis) {
      try {
        const exists = await redis.get(key);
        return !!exists;
      } catch {
        return false;
      }
    }
    const expiresAt = _rateLimitMem.get(userId);
    return expiresAt ? Date.now() < expiresAt : false;
  }

  async function setRateLimit(userId, retryAfterSeconds) {
    const key = `ratelimit:discord:guilds:${userId}`;
    const ttl = Math.max(1, Math.ceil(retryAfterSeconds));
    if (redis) {
      try {
        await redis.set(key, '1', 'EX', ttl);
      } catch { /* ignore */ }
      return;
    }
    _rateLimitMem.set(userId, Date.now() + ttl * 1000);
  }

  // --- Cache Storage Helpers ---

  async function getCachedGuilds(userId) {
    const key = `auth:guilds:${userId}`;
    if (redis) {
      try {
        const raw = typeof redis.hgetall === 'function'
          ? await redis.hgetall(key)
          : await redis._request(['HGETALL', key]);
        const res = parseHash(raw);
        if (res) {
          return {
            guilds: JSON.parse(res.data),
            version: Number(res.version ?? 0),
            fetchedAt: Number(res.fetchedAt ?? 0),
          };
        }
        return null;
      } catch (err) {
        console.warn(`[guildService] getCachedGuilds error: ${err.message}`);
        return null;
      }
    }
    // Fallback in-memory
    const entry = _guildCacheMem.get(userId);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      _guildCacheMem.delete(userId);
      return null;
    }
    return entry.value;
  }

  async function setCachedGuilds(userId, guilds, version) {
    const key = `auth:guilds:${userId}`;
    const payload = {
      guilds,
      version,
      fetchedAt: Date.now()
    };
    const jsonStr = JSON.stringify(guilds);

    if (redis) {
      try {
        const args = [String(version), jsonStr, String(HARD_TTL_SEC), String(Date.now())];
        const res = await runLua(WRITE_CACHE_LUA, [key], args);
        return res === 1;
      } catch (err) {
        console.error(`[guildService] setCachedGuilds error: ${err.message}`);
        return false;
      }
    }
    // Fallback in-memory
    const entry = _guildCacheMem.get(userId);
    if (!entry || version > entry.value.version) {
      _guildCacheMem.set(userId, {
        value: payload,
        expiresAt: Date.now() + HARD_TTL_SEC * 1000
      });
      return true;
    }
    return false;
  }

  // --- Background Revalidation ---

  async function triggerBackgroundRevalidation(userId, accessToken, _currentVersion) {
    const revalKey = `revalidate:guilds:${userId}`;
    const token = crypto.randomUUID();

    // Check rate limit first
    if (await isRateLimited(userId)) return;

    // Acquire revalidation lock
    const acquired = await acquireLock(revalKey, token, REVALIDATE_LEASE_SEC);
    if (!acquired) return; // another instance revalidating

    console.log(`[guildService] Triggering background revalidation for user ${userId}`);
    // Non-blocking background revalidation
    (async () => {
      try {
        // Fetch from Discord
        const guilds = await executeFetch(userId, accessToken);
        if (guilds) {
          const nextVersion = getNextMonotonicVersion();
          await setCachedGuilds(userId, guilds, nextVersion);
          console.log(`[guildService] Background revalidation completed for user ${userId}`);
        }
      } catch (err) {
        if (err?.unauthorized) {
          await invalidateUserGuildsCache(userId);
        }
        console.warn(`[guildService] Background revalidation error: ${err.message}`);
      } finally {
        await releaseLock(revalKey, token);
      }
    })();
  }

  // --- Raw Discord Fetch ---

  async function executeFetch(userId, accessToken) {
    // Process-level single flight deduplication
    if (_pendingFetches.has(userId)) {
      return _pendingFetches.get(userId);
    }

    const promise = (async () => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
      try {
        const headers = {
          Authorization: `Bearer ${accessToken}`,
          'User-Agent': DISCORD_USER_AGENT,
        };
        const proxySecret = process.env.DISCORD_PROXY_SECRET?.trim();
        if (proxySecret) {
          headers['x-proxy-secret'] = proxySecret;
        }

        const res = await fetch(`${DISCORD_API}/users/@me/guilds`, {
          headers,
          signal: ctrl.signal,
        });

        if (res.status === 429) {
          const retryAfter = parseFloat(res.headers.get('retry-after') ?? '5');
          console.warn(`[guildService] Discord 429 hit. Retry-After: ${retryAfter}s`);
          await setRateLimit(userId, retryAfter);
          throw new Error(`Discord Rate Limit (429), retry after ${retryAfter}s`);
        }

        if (res.status === 401 || res.status === 403) {
          await invalidateUserGuildsCache(userId);
          const authErr = new Error(`Discord HTTP ${res.status} ${res.statusText}`);
          authErr.status = res.status;
          authErr.unauthorized = true;
          throw authErr;
        }

        if (!res.ok) {
          throw new Error(`Discord HTTP ${res.status} ${res.statusText}`);
        }

        const data = await res.json();
        return data;
      } finally {
        clearTimeout(t);
      }
    })();

    _pendingFetches.set(userId, promise);
    try {
      return await promise;
    } finally {
      _pendingFetches.delete(userId);
    }
  }

  // --- Authoritative Entry Point ---

  async function fetchAndCacheUserGuilds(userId, accessToken, options = {}) {
    if (!userId) {
      return { status: 'error', guilds: [], error: 'UserId missing' };
    }
    const syncRevalidate = Boolean(options?.syncRevalidate);

    // 1. Read Cache
    const cached = await getCachedGuilds(userId);
    if (cached) {
      const age = Date.now() - cached.fetchedAt;
      if (age < SOFT_TTL_MS) {
        return { status: 'ready', guilds: cached.guilds };
      }
      if (!syncRevalidate) {
        // Soft-expired read path: trigger background revalidation (non-blocking) and return stale immediately
        triggerBackgroundRevalidation(userId, accessToken, cached.version);
        return { status: 'ready', guilds: cached.guilds };
      }
      // Mutating/authorization gate: fall through to synchronous revalidation
    }

    // 2. Hard Miss or Synchronous Revalidation
    // Check Rate limit key before lock
    if (await isRateLimited(userId)) {
      return { status: 'rate-limited', guilds: [] };
    }

    const lockKey = `lock:guilds:${userId}`;
    const token = crypto.randomUUID();

    // Try to acquire distributed lock
    const acquired = await acquireLock(lockKey, token, MUTEX_LEASE_SEC);
    if (!acquired) {
      // Return syncing state immediately (non-blocking)
      return { status: 'syncing', guilds: [], retryAfter: 2 };
    }

    try {
      const guilds = await executeFetch(userId, accessToken);
      const nextVersion = getNextMonotonicVersion();
      await setCachedGuilds(userId, guilds, nextVersion);
      return { status: 'ready', guilds };
    } catch (err) {
      if (err?.unauthorized) {
        return { status: 'unauthorized', guilds: [], error: err.message };
      }
      console.warn(`[guildService] Fetch failed under lock for ${userId}: ${err.message}`);
      return { status: 'error', guilds: [], error: err.message };
    } finally {
      await releaseLock(lockKey, token);
    }
  }

  async function invalidateUserGuildsCache(userId) {
    if (!userId) return;
    _guildCacheMem.delete(userId);
    _rateLimitMem.delete(userId);
    if (redis) {
      try {
        await redis.del(`auth:guilds:${userId}`);
      } catch (err) {
        console.warn(`[guildService] Invalidate cache failed for ${userId}:`, err.message);
      }
    }
  }

  return {
    getCachedGuilds,
    setCachedGuilds,
    fetchAndCacheUserGuilds,
    invalidateUserGuildsCache,
    processGuildsList: (userGuilds, isDev, deps = {}) => processGuildsList(userGuilds, isDev, { redis, ...deps }),
  };
}
