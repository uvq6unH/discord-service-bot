const defaultCooldownMs = Number.parseInt(process.env.COMMAND_COOLDOWN_MS, 10) || 3_000;
const riotCooldownMs = Number.parseInt(process.env.RIOT_COMMAND_COOLDOWN_MS, 10) || 15_000;
const gameCooldownMs = Number.parseInt(process.env.GAME_COMMAND_COOLDOWN_MS, 10) || 5_000;
const cleanupIntervalMs = 60_000;

const riotCommandTypes = new Set([
  'lsd', 'lolprofile', 'lolmatch', 'lolchamp', 'lolitem', 'lolrunes', 'lolpatch', 'lollink', 'lolunlink',
  'tftlsd', 'tftprofile', 'tftmatch', 'tftlink', 'tftunlink'
]);
const gameCommandTypes = new Set(['blackjack', 'poker', 'coinflip', 'dice', 'slots']);
const adminCommandTypes = new Set(['purge', 'say', 'announce', 'warn', 'kick', 'ban', 'timeout', 'ecoadd', 'ecoset', 'ecoremove']);

function normalizeCooldownMode(rawMode) {
  const val = String(rawMode ?? '').trim().toLowerCase();
  if (val === 'all' || val === 'true') return 'all';
  if (val === 'off' || val === 'false' || val === 'local') return 'local';
  return 'heavy';
}

export class CommandCooldowns {
  constructor({ redis = null, mode = process.env.DISTRIBUTED_COOLDOWNS } = {}) {
    this.entries = new Map();
    this.redis = redis;
    this.mode = normalizeCooldownMode(mode);
    this.cleanup = setInterval(() => this.prune(), cleanupIntervalMs);
    this.cleanup.unref?.();
  }

  cooldownFor(commandType) {
    if (riotCommandTypes.has(commandType)) return riotCooldownMs;
    if (gameCommandTypes.has(commandType)) return gameCooldownMs;
    if (adminCommandTypes.has(commandType)) return Math.min(defaultCooldownMs, 2_000);
    return defaultCooldownMs;
  }

  shouldUseRedis(commandType) {
    if (!this.redis || typeof this.redis.set !== 'function') return false;
    if (this.mode === 'local') return false;
    if (this.mode === 'all') return true;
    // Hybrid 'heavy' default: protect rate-limited / financial commands across restarts & instances
    return riotCommandTypes.has(commandType) || gameCommandTypes.has(commandType);
  }

  check({ guildId, userId, commandType, bypass = false }) {
    if (bypass) return { allowed: true, retryAfterMs: 0 };
    const cooldownMs = this.cooldownFor(commandType);
    if (cooldownMs <= 0) return { allowed: true, retryAfterMs: 0 };

    const now = Date.now();
    const key = `${guildId}:${userId}:${commandType}`;
    const nextAllowedAt = this.entries.get(key) ?? 0;
    if (nextAllowedAt > now) {
      return { allowed: false, retryAfterMs: nextAllowedAt - now };
    }

    this.entries.set(key, now + cooldownMs);
    return { allowed: true, retryAfterMs: 0 };
  }

  async checkAsync({ guildId, userId, commandType, bypass = false }) {
    if (bypass) return { allowed: true, retryAfterMs: 0 };
    const cooldownMs = this.cooldownFor(commandType);
    if (cooldownMs <= 0) return { allowed: true, retryAfterMs: 0 };

    const now = Date.now();
    const key = `${guildId}:${userId}:${commandType}`;
    const nextAllowedAt = this.entries.get(key) ?? 0;
    if (nextAllowedAt > now) {
      return { allowed: false, retryAfterMs: nextAllowedAt - now };
    }

    if (!this.shouldUseRedis(commandType)) {
      this.entries.set(key, now + cooldownMs);
      return { allowed: true, retryAfterMs: 0 };
    }

    const redisKey = `cooldown:${key}`;
    try {
      const acquired = await this.redis.set(redisKey, '1', 'PX', String(cooldownMs), 'NX');
      if (acquired === 'OK' || acquired === true) {
        this.entries.set(key, now + cooldownMs);
        return { allowed: true, retryAfterMs: 0 };
      }

      let retryAfterMs = cooldownMs;
      try {
        if (typeof this.redis.pttl === 'function') {
          const pttl = Number(await this.redis.pttl(redisKey));
          if (Number.isFinite(pttl) && pttl > 0) retryAfterMs = pttl;
        } else if (typeof this.redis.ttl === 'function') {
          const ttlSec = Number(await this.redis.ttl(redisKey));
          if (Number.isFinite(ttlSec) && ttlSec > 0) retryAfterMs = ttlSec * 1000;
        }
      } catch {
        // Keep conservative cooldownMs fallback when TTL inspection fails
      }

      this.entries.set(key, now + retryAfterMs);
      return { allowed: false, retryAfterMs };
    } catch (err) {
      console.warn(`[cooldowns] Redis sync failed, failing open to RAM map: ${err?.message ?? err}`);
      this.entries.set(key, now + cooldownMs);
      return { allowed: true, retryAfterMs: 0 };
    }
  }

  prune() {
    const now = Date.now();
    for (const [key, nextAllowedAt] of this.entries.entries()) {
      if (nextAllowedAt <= now) this.entries.delete(key);
    }
  }

  destroy() {
    if (this.cleanup) {
      clearInterval(this.cleanup);
      this.cleanup = null;
    }
    this.entries.clear();
  }
}

export function formatRetryAfter(ms) {
  return `${Math.max(1, Math.ceil(ms / 1000))}s`;
}
