import { createRateLimiter } from './rateLimit.js';
import helmet from 'helmet';
import express from 'express';
import expressSession from 'express-session';
import { UpstashSessionStore } from './sessionStore.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuthRouter } from './auth.js';
import { createCsrfProtection } from './csrf.js';
import { createGuildService } from './guildService.js';
import { getGuildLifecycle, setGuildLifecycle } from './guildLifecycle.js';
const snowflakePattern = /^\d{17,20}$/;
// React build output (pnpm build:ui → public-react/)
// Build trước khi deploy: pnpm build:ui
import { existsSync } from 'node:fs';
const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public-react');

function sanitizeConfigForClient(config) {
  const { riotApiKey, tftApiKey, ...safeConfig } = config;
  return {
    ...safeConfig,
    riotApiKey: '',
    tftApiKey: '',
    riotApiKeyConfigured: Boolean(riotApiKey),
    tftApiKeyConfigured: Boolean(tftApiKey),
  };
}

const SENSITIVE_AUDIT_PATTERN = /secret|token|password|apikey|api_key|privatekey|private_key|encryptionkey|authorization/i;
const SAFE_AUDIT_FLAG_KEYS = new Set([
  'riotapikeyupdated', 'riotapikeyconfigured', 'tftapikeyupdated', 'tftapikeyconfigured'
]);

export function sanitizeAuditValue(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeAuditValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const lower = k.toLowerCase();
      if (!SAFE_AUDIT_FLAG_KEYS.has(lower) && SENSITIVE_AUDIT_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeAuditValue(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

function getAuditActor(req) {
  return {
    user: req.session?.user?.username ?? 'Admin',
    userId: req.session?.user?.id ?? null,
  };
}

/**
 * Best-effort audit log writer (non-transactional).
 * Config mutations succeed independently of audit log Redis persistence;
 * failures are surfaced via `metrics` and structured `WRITE_FAILED` logs.
 */
async function writeAuditLog(redis, guildId, entry, metrics = null) {
  if (!redis || !guildId) return { ok: false, skipped: true };
  try {
    const key = guildId === 'system' ? 'system:audit_logs' : `guild:${guildId}:audit_logs`;
    const payload = JSON.stringify({
      id: Date.now().toString(36) + Math.random().toString(36).substring(2, 5),
      timestamp: new Date().toISOString(),
      guildId,
      user: entry.user ?? 'Admin',
      userId: entry.userId ?? null,
      action: entry.action ?? 'UPDATE_CONFIG',
      details: sanitizeAuditValue(entry.details ?? {}),
    });
    await redis.lpush(key, payload);
    await redis.ltrim(key, 0, 99);
    if (metrics) metrics.written += 1;
    return { ok: true };
  } catch (err) {
    if (metrics) {
      metrics.failed += 1;
      metrics.lastError = err.message;
      metrics.lastFailureAt = new Date().toISOString();
    }
    console.error(`[audit-log] WRITE_FAILED guildId=${guildId} action=${entry?.action ?? 'UNKNOWN'} userId=${entry?.userId ?? 'unknown'}: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

const ALLOWED_REMINDER_REPEATS = new Set(['none', 'hourly', 'daily', 'weekly', 'monthly']);
const ALLOWED_COUNTER_TYPES = new Set([
  'members', 'users', 'bots', 'roles', 'channels',
  'textChannels', 'voiceChannels', 'categoryChannels', 'announcementChannels', 'stageChannels',
  'membersWithRole', 'membersWithoutRole', 'emojis', 'nitroBoosts', 'nitroBoostTier',
  'onlineMembers', 'offlineMembers', 'static'
]);

function isValidHttpUrl(raw) {
  if (!raw) return true;
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (trimmed.length > 500) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function validateReminderPayload(item, { partial = false, label = 'Lời nhắc' } = {}) {
  const errors = [];
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return [`${label} không hợp lệ.`];
  }
  if (!partial || item.channelId !== undefined) {
    const chId = String(item.channelId ?? '').trim();
    if (!chId || !snowflakePattern.test(chId)) {
      errors.push(`${label}: Kênh phát sóng chưa được chọn hoặc không hợp lệ.`);
    }
  }
  if (!partial || item.message !== undefined) {
    const msg = String(item.message ?? '').trim();
    if (!msg) {
      errors.push(`${label}: Nội dung thông báo không được để trống.`);
    } else if (msg.length > 500) {
      errors.push(`${label}: Nội dung thông báo vượt quá 500 ký tự.`);
    }
  }
  if (!partial || item.time !== undefined) {
    const t = String(item.time ?? '').trim();
    if (!t || Number.isNaN(new Date(t).getTime())) {
      errors.push(`${label}: Thời gian không hợp lệ.`);
    }
  }
  if (item.repeat !== undefined && !ALLOWED_REMINDER_REPEATS.has(item.repeat)) {
    errors.push(`${label}: Chu kỳ lặp lại không hợp lệ.`);
  }
  if (item.enabled !== undefined && typeof item.enabled !== 'boolean') {
    errors.push(`${label}: Trạng thái enabled phải là boolean.`);
  }
  if (item.imageUrl !== undefined && !isValidHttpUrl(item.imageUrl)) {
    errors.push(`${label}: imageUrl phải là URL http/https hợp lệ (tối đa 500 ký tự).`);
  }
  if (item.userIds !== undefined) {
    if (!Array.isArray(item.userIds) || item.userIds.length > 25 || item.userIds.some((u) => !snowflakePattern.test(String(u ?? '').trim()))) {
      errors.push(`${label}: userIds phải là mảng tối đa 25 Discord ID hợp lệ.`);
    }
  }
  if (item.roleIds !== undefined) {
    if (!Array.isArray(item.roleIds) || item.roleIds.length > 25 || item.roleIds.some((r) => !snowflakePattern.test(String(r ?? '').trim()))) {
      errors.push(`${label}: roleIds phải là mảng tối đa 25 Role ID hợp lệ.`);
    }
  }
  return errors;
}

function parseOptionalVersion(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const cleaned = typeof raw === 'string' ? raw.replace(/^W\//i, '').replace(/^"|"$/g, '').trim() : raw;
  const num = Number(cleaned);
  return Number.isInteger(num) && num >= 1 ? num : NaN;
}

/**
 * Push a job into event_queue AND set a signal key so the bot worker wakes up
 * from its idle-sleep within ~3 seconds instead of waiting up to 30 seconds.
 */
async function pushEventQueue(redis, job) {
  if (!redis) return;
  await redis.rpush('event_queue', JSON.stringify(job));
  // Signal key with 15s TTL — bot worker checks this to fast-poll
  await redis.set('event_queue:signal', '1', 'EX', 15).catch(() => null);
}

async function mapWithConcurrency(items, limit, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function requireGuildId(req, res, next) {
  const paramGuildId = String(req.params.guildId ?? '').trim();
  const queryGuildId = String(req.query.guildId ?? '').trim();
  const bodyGuildId = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? String(req.body.guildId ?? '').trim()
    : '';
  const urlGuildId = paramGuildId || queryGuildId;

  if (paramGuildId && queryGuildId && paramGuildId !== queryGuildId) {
    res.status(400).json({ error: 'guildId mismatch between path and query.' });
    return;
  }
  if (urlGuildId && bodyGuildId && urlGuildId !== bodyGuildId) {
    res.status(400).json({ error: 'guildId mismatch between URL and request body.' });
    return;
  }

  const guildId = urlGuildId || bodyGuildId;
  if (!guildId) {
    res.status(400).json({ error: 'guildId is required' });
    return;
  }
  if (!snowflakePattern.test(guildId)) {
    res.status(400).json({ error: 'guildId must be a Discord snowflake' });
    return;
  }
  req.guildId = guildId;
  next();
}

function unwrapPipelineEntry(entry) {
  if (entry && typeof entry === 'object' && !Array.isArray(entry) && 'result' in entry) {
    return entry.result;
  }
  if (Array.isArray(entry) && entry.length >= 2) {
    return entry[1];
  }
  return entry;
}

function parseHgetallResult(raw) {
  if (!raw) return {};
  if (Array.isArray(raw)) {
    const obj = {};
    for (let i = 0; i + 1 < raw.length; i += 2) {
      obj[String(raw[i])] = raw[i + 1];
    }
    return obj;
  }
  if (typeof raw === 'object') return raw;
  return {};
}

async function fetchAnalytics(guildId, range, redis, stateStore) {
  const days = range === '90d' ? 90 : range === '30d' ? 30 : 7;
  const now = new Date();

  const dates = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now);
    d.setUTCDate(now.getUTCDate() - i);
    dates.push(d.toISOString().slice(0, 10)); // YYYY-MM-DD
  }

  // Fetch actual audit logs count for moderation telemetry
  let auditLogsCount = 0;
  if (stateStore?.getAuditLogs) {
    try {
      const logs = await stateStore.getAuditLogs(guildId, 100);
      auditLogsCount = Array.isArray(logs) ? logs.length : 0;
    } catch {}
  }

  let totalCommands = 0;
  let totalEconomy = 0;
  let totalMod = auditLogsCount;
  const commandCountsMap = {};
  const commandsChart = [];
  const activeHoursMap = {};

  if (redis) {
    try {
      const pipeline = [];
      for (const dStr of dates) {
        pipeline.push(['HGETALL', `telemetry:guild:${guildId}:daily:${dStr}`]);
        pipeline.push(['SCARD', `telemetry:guild:${guildId}:users:${dStr}`]);
      }
      pipeline.push(['HGETALL', `telemetry:guild:${guildId}:active_hours`]);

      const results = await redis.pipeline(pipeline);
      if (!Array.isArray(results)) {
        throw new Error('Invalid Redis pipeline response');
      }

      let activeUsersSum = 0;
      let activeUsersDaysCount = 0;

      for (let i = 0; i < dates.length; i++) {
        const dStr = dates[i];
        const dayStr = dStr.slice(8, 10) + '/' + dStr.slice(5, 7); // DD/MM

        const dailyData = parseHgetallResult(unwrapPipelineEntry(results[i * 2]));
        const dailyUsersRaw = unwrapPipelineEntry(results[i * 2 + 1]);
        const dailyUsers = parseInt(dailyUsersRaw ?? '0', 10) || 0;

        const cmdCount = parseInt(dailyData.commands ?? '0', 10) || 0;
        const econCount = parseInt(dailyData.economy ?? '0', 10) || 0;
        const modCount = parseInt(dailyData.moderation ?? '0', 10) || 0;

        totalCommands += cmdCount;
        totalEconomy += econCount;
        totalMod += modCount;

        if (dailyUsers > 0) {
          activeUsersSum += dailyUsers;
          activeUsersDaysCount++;
        }

        // Aggregate command breakdown
        for (const [k, v] of Object.entries(dailyData)) {
          if (k.startsWith('cmd:')) {
            const cName = k.slice(4);
            const val = parseInt(v ?? '0', 10) || 0;
            commandCountsMap[cName] = (commandCountsMap[cName] || 0) + val;
          }
        }

        commandsChart.push({
          date: dayStr,
          count: cmdCount
        });
      }

      const rawActiveHours = parseHgetallResult(unwrapPipelineEntry(results[results.length - 1]));
      Object.assign(activeHoursMap, rawActiveHours);

      const activeHours = [];
      for (let h = 0; h < 24; h++) {
        const hourStr = `${String(h).padStart(2, '0')}:00`;
        activeHours.push({
          hour: hourStr,
          users: parseInt(activeHoursMap[hourStr] ?? '0', 10) || 0
        });
      }

      // Build topCommands sorted array
      const topCommandsArr = Object.entries(commandCountsMap)
        .map(([name, count]) => ({ name: name.startsWith('/') ? name : `/${name}`, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 6);

      const avgActiveUsers = activeUsersDaysCount > 0
        ? Math.round(activeUsersSum / activeUsersDaysCount)
        : 0;

      return {
        summary: {
          commandsExecuted: { value: totalCommands, delta: 0 },
          activeUsers: { value: avgActiveUsers, delta: 0 },
          economyTransactions: { value: totalEconomy, delta: 0 },
          moderationActions: { value: totalMod, delta: 0 }
        },
        commandsChart,
        topCommands: topCommandsArr,
        activeHours
      };

    } catch (err) {
      console.error('[analytics] Failed to fetch real telemetry from Redis:', err.message);
      throw err;
    }
  }

  return {
    summary: {
      commandsExecuted: { value: 0, delta: 0 },
      activeUsers: { value: 0, delta: 0 },
      economyTransactions: { value: 0, delta: 0 },
      moderationActions: { value: auditLogsCount, delta: 0 }
    },
    commandsChart: dates.map(dStr => ({ date: dStr.slice(8, 10) + '/' + dStr.slice(5, 7), count: 0 })),
    topCommands: [],
    activeHours: Array.from({ length: 24 }, (_, h) => ({ hour: `${String(h).padStart(2, '0')}:00`, users: 0 }))
  };
}

export function createServer({ configStore, stateStore, redis = null }) {
  const app = express();
  const auditLogMetrics = {
    deliverySemantics: 'best-effort',
    written: 0,
    failed: 0,
    lastError: null,
    lastFailureAt: null,
  };
  app.locals.auditLogMetrics = auditLogMetrics;
  const addAuditLog = (r, gid, entry) => writeAuditLog(r, gid, entry, auditLogMetrics);
  const isProduction = process.env.NODE_ENV === 'production';
  const isLocalHttp = !isProduction || /^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(process.env.DISCORD_REDIRECT_URI ?? '');
  const sessionSecret = process.env.SESSION_SECRET;
  const csrf = createCsrfProtection();

  if (!sessionSecret) {
    throw new Error('SESSION_SECRET is required.');
  }

  app.set('trust proxy', 1);

  // Apply security headers with proper Content-Security-Policy
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net', 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'https://cdn.jsdelivr.net'],
        imgSrc: ["'self'", 'https:', 'data:', 'blob:'],
        connectSrc: ["'self'", 'https://cdn.jsdelivr.net'],
        frameSrc: ["'none'"],
        objectSrc: ["'none'"],
        upgradeInsecureRequests: isLocalHttp ? null : [],
      },
    },
  }));

  // Session: server-side store in Upstash Redis (when available) so the session
  // data is never serialised into the cookie. Falls back to in-memory MemoryStore
  // for local dev (no Redis configured). In production, trust proxy = 1 ensures
  // that cookie.secure works correctly behind Render's TLS-terminating proxy.
  const sessionStore = redis ? new UpstashSessionStore(redis) : undefined;
  app.use(expressSession({
    name: 'dsession',
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    store: sessionStore,
    cookie: {
      maxAge: 7 * 24 * 60 * 60 * 1000,
      secure: 'auto',
      httpOnly: true,
      sameSite: 'lax',
    },
  }));

  app.use(express.json({ limit: '128kb' }));
  const writeRateLimit = createRateLimiter({
    windowMs: 60_000,
    max: 20,
    keyPrefix: 'api-write',
    redis
  });
  const readRateLimit = createRateLimiter({
    windowMs: 60_000,
    max: 60,
    keyPrefix: 'api-read',
    redis
  });

  // Redis guild_cache TTL — phải khớp với GUILD_CACHE_TTL_S trong bot.js (900s)
  const GUILD_CACHE_TTL_S = 900;

  const guildService = createGuildService(redis);

  const getCachedGuilds = async (uid) => {
    const cache = await guildService.getCachedGuilds(uid);
    return cache ? cache.guilds : null;
  };

  const auth = createAuthRouter(redis, guildService, { writeRateLimit, csrfValidate: csrf.validate });
  if (auth.attachTo) auth.attachTo(app);

  // GET /api/invite-url?guildId=xxx — trả về link mời bot vào server cụ thể
  app.get('/api/invite-url', auth.requireAuth, readRateLimit, (req, res) => {
    const clientId = process.env.DISCORD_CLIENT_ID;
    if (!clientId) return res.status(500).json({ error: 'DISCORD_CLIENT_ID chưa được cấu hình.' });
    const guildId = String(req.query.guildId ?? '').trim();
    if (guildId && !snowflakePattern.test(guildId)) {
      return res.status(400).json({ error: 'guildId must be a Discord snowflake' });
    }
    const params = new URLSearchParams({
      client_id: clientId,
      permissions: '8', // Administrator — có thể giới hạn hơn nếu cần
      integration_type: '0',
      scope: 'bot applications.commands',
    });
    if (guildId) params.set('guild_id', guildId);
    res.json({ url: `https://discord.com/oauth2/authorize?${params}` });
  });

  app.get('/health', (_req, res) => {
    if (isProduction) {
      res.json({ status: 'ok' });
      return;
    }
    res.json({ status: 'ok', uptime: process.uptime() });
  });

  // React build — serve static assets (JS, CSS, icons)
  app.use(express.static(publicDir, { index: false }));

  // SPA catch-all: React Router xử lý /login, /overview, /members, …
  // Tất cả routes không phải /api hoặc /auth đều trả về index.html
  app.get(/^\/(?!api|auth|health).*$/, (_req, res) => {
    const indexFile = path.join(publicDir, 'index.html');
    if (existsSync(indexFile)) {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.sendFile(indexFile);
    } else {
      res.status(503).send('Dashboard chưa được build. Chạy: pnpm build:ui');
    }
  });

  app.use('/api', csrf.validate);

  app.get('/api/csrf-token', auth.requireAuth, (req, res) => csrf.issueToken(req, res));

  async function getUptimeRobotMonitors(apiKey) {
    try {
      const keys = apiKey.split(',');
      const fetchPromises = keys.map(async (key) => {
        try {
          const trimmedKey = key.trim();
          if (!trimmedKey) return [];
          const res = await fetch('https://api.uptimerobot.com/v2/getMonitors', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              api_key: trimmedKey,
              format: 'json',
            }),
          });
          if (!res.ok) return [];
          const data = await res.json();
          if (data.stat === 'ok') {
            return data.monitors || [];
          }
          return [];
        } catch (err) {
          console.error(`Failed to fetch UptimeRobot monitor for key ${key}:`, err);
          return [];
        }
      });
      const results = await Promise.all(fetchPromises);
      return results.flat();
    } catch (err) {
      console.error('Failed to resolve UptimeRobot monitors:', err);
      return null;
    }
  }

  let upstashDbCacheId = null;
  let cachedOfficialStats = null;
  let lastOfficialStatsTime = 0;
  async function getUpstashOfficialStats(email, apiKey) {
    if (cachedOfficialStats && Date.now() - lastOfficialStatsTime < 60_000) {
      return cachedOfficialStats;
    }
    try {
      const auth = Buffer.from(`${email.trim()}:${apiKey.trim()}`).toString('base64');
      let dbId = upstashDbCacheId;
      let dbInfo = null;

      if (!dbId) {
        const resDbs = await fetch('https://api.upstash.com/v2/redis/databases', {
          headers: { 'Authorization': `Basic ${auth}` }
        });
        if (resDbs.ok) {
          const dbs = await resDbs.json();
          if (Array.isArray(dbs) && dbs.length > 0) {
            const targetUrl = process.env.UPSTASH_REDIS_REST_URL || '';
            const found = dbs.find(d => targetUrl.includes(d.endpoint)) || dbs[0];
            dbId = found.database_id || found.id;
            upstashDbCacheId = dbId;
            dbInfo = found;
          }
        }
      }

      if (!dbId) return null;

      if (!dbInfo) {
        const resDb = await fetch(`https://api.upstash.com/v2/redis/database/${dbId}`, {
          headers: { 'Authorization': `Basic ${auth}` }
        });
        if (resDb.ok) dbInfo = await resDb.json();
      }

      const resStats = await fetch(`https://api.upstash.com/v2/redis/stats/${dbId}`, {
        headers: { 'Authorization': `Basic ${auth}` }
      });
      if (!resStats.ok) return null;
      const stats = await resStats.json();

      const usedCmds = Number(stats.total_monthly_requests ?? 0);
      const reads = Number(stats.total_monthly_read_requests ?? 0);
      const writes = Number(stats.total_monthly_write_requests ?? 0);
      const storageLimit = Number(dbInfo?.db_disk_threshold ?? 268435456);
      const usedBytes = Number(stats.current_storage ?? dbInfo?.current_storage ?? 0);
      const usedKb = (usedBytes / 1024).toFixed(1);
      const cmdLimit = Number(dbInfo?.db_request_limit ?? 500000);

      const dailyCmds = Array.isArray(stats.dailyrequests) && stats.dailyrequests.length > 0
        ? Number(stats.dailyrequests[stats.dailyrequests.length - 1]?.y ?? 0)
        : 0;
      const dailyBwBytes = Number(stats.dailybandwidth ?? 0);
      const dailyBwHuman = dailyBwBytes >= 1048576
        ? `${(dailyBwBytes / (1024 * 1024)).toFixed(1)} MB`
        : `${(dailyBwBytes / 1024).toFixed(1)} KB`;
      const cmdLimitFormatted = cmdLimit >= 1000 ? `${Math.round(cmdLimit / 1000)}k` : String(cmdLimit);
      const storageLimitMb = Math.round(storageLimit / (1024 * 1024));
      const bandwidthLimitGb = Number(dbInfo?.db_monthly_bandwidth_limit ?? 50);

      const result = {
        connected: true,
        region: dbInfo?.region ?? 'global',
        provider: 'Upstash Official API',
        tier: (dbInfo?.database_type || dbInfo?.type || 'free').toUpperCase() + ' TIER',
        cost: '$0.00',
        dailyCommands: dailyCmds,
        commands: {
          used: usedCmds,
          reads,
          writes,
          engineTotal: usedCmds,
          limit: cmdLimit,
          percent: Number(((usedCmds / cmdLimit) * 100).toFixed(1)),
          formatted: `${usedCmds >= 1000 ? Math.floor(usedCmds / 1000) + 'K' : usedCmds} / ${cmdLimitFormatted} per month`
        },
        storage: {
          usedBytes,
          usedHuman: `${usedKb} KB`,
          limitMb: storageLimitMb,
          percent: Number(((usedBytes / storageLimit) * 100).toFixed(2)),
          formatted: `${usedKb} KB / ${storageLimitMb} MB`
        },
        bandwidth: {
          usedHuman: dailyBwHuman,
          limitGb: bandwidthLimitGb,
          percent: 0,
          formatted: `${dailyBwHuman} / ${bandwidthLimitGb} GB`
        },
        keys: dbInfo?.user_key_count ?? 45
      };
      cachedOfficialStats = result;
      lastOfficialStatsTime = Date.now();
      return result;
    } catch (err) {
      console.warn('[upstash-api] Failed to fetch official Upstash stats:', err.message);
      return null;
    }
  }

  app.get('/api/status', auth.requireAuth, readRateLimit, async (req, res) => {
    const isBotAdmin = await auth.isBotAdmin(req.session?.user?.id, req.session?.user);
    const guildIds = typeof configStore.listGuildIds === 'function' ? await configStore.listGuildIds() : [];

    // Read heartbeats + stats counters from Redis.
    // All reads are parallel and non-fatal.
    let botHeartbeat = null;
    let dashboardHeartbeat = null;
    let stats = null;
    let redisConnected = false;
    let upstashMetrics = null;
    let dbText = null, dbType = null, dbStreamUrl = null;

    if (redis) {
      try {
        const [rawBot, rawDash, slashSynced, cacheRefresh, discordErrors, eventLen, legacyLen, rawDbsize, rawInfo, redisText, redisType, redisStreamUrl] = await Promise.all([
          redis.get('heartbeat:bot').catch(() => null),
          isBotAdmin ? redis.get('heartbeat:dashboard').catch(() => null) : Promise.resolve(null),
          redis.get('stats:slash_sync_processed').catch(() => null),
          redis.get('stats:guild_cache_refresh').catch(() => null),
          redis.get('stats:discord_errors').catch(() => null),
          typeof redis.llen === 'function' ? redis.llen('event_queue').catch(() => 0) : Promise.resolve(0),
          typeof redis.llen === 'function' ? redis.llen('slash_sync_queue').catch(() => 0) : Promise.resolve(0),
          isBotAdmin && typeof redis.dbsize === 'function' ? redis.dbsize().catch(() => null) : Promise.resolve(null),
          isBotAdmin && typeof redis.info === 'function' ? redis.info().catch(() => null) : Promise.resolve(null),
          isBotAdmin ? redis.get('config:global:bot_status_text').catch(() => null) : Promise.resolve(null),
          isBotAdmin ? redis.get('config:global:bot_status_type').catch(() => null) : Promise.resolve(null),
          isBotAdmin ? redis.get('config:global:bot_status_stream_url').catch(() => null) : Promise.resolve(null),
        ]);
        const queueLen = (eventLen || 0) + (legacyLen || 0);
        redisConnected = true;
        dbText = redisText;
        dbType = redisType;
        dbStreamUrl = redisStreamUrl;
        if (rawBot) botHeartbeat = typeof rawBot === 'string' ? JSON.parse(rawBot) : rawBot;
        if (rawDash) dashboardHeartbeat = typeof rawDash === 'string' ? JSON.parse(rawDash) : rawDash;

        stats = {
          slashSyncProcessed: slashSynced ? parseInt(slashSynced, 10) : 0,
          guildCacheRefresh: cacheRefresh ? parseInt(cacheRefresh, 10) : 0,
          discordErrors: discordErrors ? parseInt(discordErrors, 10) : 0,
          slashQueueLength: queueLen ? parseInt(queueLen, 10) : 0,
          commandsToday: 0,
        };

        // 1. Official Upstash Developer API (only for bot admins)
        if (isBotAdmin && process.env.UPSTASH_EMAIL && process.env.UPSTASH_API_KEY) {
          const officialMetrics = await getUpstashOfficialStats(process.env.UPSTASH_EMAIL, process.env.UPSTASH_API_KEY);
          if (officialMetrics) {
            upstashMetrics = officialMetrics;
            redis.set('telemetry:cached_official_stats', JSON.stringify(officialMetrics)).catch(() => null);
          }
        }

        // Try reading cached official stats if direct API fetch failed or for commandsToday
        if (!upstashMetrics) {
          const cached = await redis.get('telemetry:cached_official_stats').catch(() => null);
          if (cached) {
            try {
              upstashMetrics = typeof cached === 'string' ? JSON.parse(cached) : cached;
            } catch { /* ignore parse error */ }
          }
        }

        if (upstashMetrics && typeof upstashMetrics.dailyCommands === 'number') {
          stats.commandsToday = upstashMetrics.dailyCommands;
        }

        // 2. Fallback to raw Redis INFO if Developer API is unconfigured (only for bot admins)
        if (isBotAdmin && !upstashMetrics) {
          const infoMap = {};
          if (typeof rawInfo === 'string') {
            for (const line of rawInfo.split(/\r?\n/)) {
              if (!line.startsWith('#') && line.includes(':')) {
                const [k, v] = line.split(':');
                infoMap[k.trim()] = v.trim();
              }
            }
          }

          const usedBytes = Number(infoMap.total_data_size ?? infoMap.used_memory ?? 0);
          const usedHuman = infoMap.total_data_size_human ?? infoMap.used_memory_human ?? `${(usedBytes / 1024).toFixed(1)} KB`;
          const totalCmds = Number(infoMap.total_commands_processed ?? 0);
          const totalReads = Number(infoMap.total_reads_processed ?? (Number(infoMap.keyspace_hits || 0) + Number(infoMap.keyspace_misses || 0)));
          const totalWrites = Number(infoMap.total_writes_processed ?? Math.max(0, totalCmds - totalReads));

          const storageLimit = 256 * 1024 * 1024;
          const cmdLimit = 500000;

          upstashMetrics = {
            connected: true,
            region: process.env.UPSTASH_REDIS_REGION ?? 'ap-southeast-1 (Singapore)',
            provider: 'AWS',
            tier: 'Free Tier',
            cost: '$0.00',
            commands: {
              used: totalCmds,
              reads: totalReads,
              writes: totalWrites,
              engineTotal: totalCmds,
              limit: cmdLimit,
              percent: Number(((totalCmds / cmdLimit) * 100).toFixed(1)),
              formatted: `${totalCmds >= 1000 ? Math.floor(totalCmds / 1000) + 'K' : totalCmds} / 500k per month`
            },
            storage: {
              usedBytes,
              usedHuman,
              limitMb: 256,
              percent: Number(((usedBytes / storageLimit) * 100).toFixed(2)),
              formatted: `${usedHuman} / 256 MB`
            },
            bandwidth: {
              usedHuman: '0 B',
              limitGb: 50,
              percent: 0,
              formatted: '0 B / 50 GB'
            },
            keys: rawDbsize ?? Number(infoMap.keys ?? 45)
          };
        }
      } catch { /* non-fatal — return partial status */ }
    }

    // botOnline: true if Redis heartbeat:bot is fresh (< 420s)
    const nowMs = Date.now();
    const botHeartbeatAgeMs = botHeartbeat?.ts ? nowMs - new Date(botHeartbeat.ts).getTime() : null;
    const heartbeatFresh = Boolean(botHeartbeat?.ready) && botHeartbeatAgeMs !== null && Number.isFinite(botHeartbeatAgeMs) && botHeartbeatAgeMs < 420_000;
    const botOnline = heartbeatFresh;

    const currentMem = process.memoryUsage();
    const currentCpu = process.cpuUsage();
    const totalCpuUs = currentCpu.user + currentCpu.system;
    const dashCpuPercent = Number(Math.min(100, (totalCpuUs / Math.max(1, process.uptime() * 1_000_000)) * 100).toFixed(1));

    const botPayload = botHeartbeat ? {
      online: heartbeatFresh,
      uptimeS: botHeartbeat.uptimeS,
      uptime: botHeartbeat.uptime ?? ((botHeartbeat.uptimeS ?? 0) * 1000),
      cpu: botHeartbeat.cpu ?? 0.2,
      memory: botHeartbeat.memory ?? currentMem.rss,
      ping: botHeartbeat.ping ?? 35,
      guilds: botHeartbeat.guilds,
      lastSeenMs: botHeartbeatAgeMs,
      ts: botHeartbeat.ts,
      commit: botHeartbeat.commit ?? null,
      version: botHeartbeat.version ?? null,
    } : null;

    if (!isBotAdmin) {
      return res.json({
        isBotAdmin: false,
        botReady: botOnline,
        botUser: botHeartbeat?.tag ?? null,
        guildCount: botHeartbeat?.guilds ?? 0,
        configuredGuilds: guildIds.length,
        redisConnected,
        bot: botPayload ? {
          online: botPayload.online,
          uptime: botPayload.uptime,
          ping: botPayload.ping,
          guilds: botPayload.guilds,
        } : null,
        dashboard: null,
        stats,
        upstash: null,
        uptimeRobot: null,
        presence: null,
      });
    }

    res.json({
      isBotAdmin: true,
      // Legacy fields (kept for backwards compat)
      botReady: botOnline,
      botUser: botHeartbeat?.tag ?? null,
      guildCount: botHeartbeat?.guilds ?? 0,
      configuredGuilds: guildIds.length,
      redisConnected,
      // Heartbeat fields (meaningful in split mode)
      bot: botPayload,
      dashboard: {
        online: true,
        uptimeS: dashboardHeartbeat?.uptimeS ?? Math.floor(process.uptime()),
        uptime: dashboardHeartbeat?.uptime ?? Math.floor(process.uptime() * 1000),
        cpu: dashboardHeartbeat?.cpu ?? dashCpuPercent,
        memory: dashboardHeartbeat?.memory ?? currentMem.rss,
        ts: dashboardHeartbeat?.ts ?? new Date().toISOString(),
        commit: dashboardHeartbeat?.commit ?? null,
        version: dashboardHeartbeat?.version ?? null,
      },
      // Observability counters (Phase 3.3)
      stats,
      // Upstash Cloud Redis quota metrics
      upstash: upstashMetrics,
      // UptimeRobot live monitors
      uptimeRobot: process.env.UPTIMEROBOT_API_KEY ? await getUptimeRobotMonitors(process.env.UPTIMEROBOT_API_KEY) : null,
      // Global Bot presence status
      presence: {
        text: dbText ?? process.env.BOT_STATUS_TEXT ?? '/help | {guilds} servers',
        type: dbType ?? process.env.BOT_STATUS_TYPE ?? 'PLAYING',
        streamUrl: dbStreamUrl ?? process.env.BOT_STATUS_STREAM_URL ?? ''
      }
    });
  });

  app.post('/api/system/presence', auth.requireAuth, auth.requireBotAdmin, writeRateLimit, async (req, res) => {
    try {
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        return res.status(400).json({ error: 'Request body must be a JSON object.' });
      }
      const { text, type, streamUrl } = req.body;
      if (typeof text !== 'string' || typeof type !== 'string') {
        return res.status(400).json({ error: 'Invalid parameters: text and type are required strings.' });
      }

      const cleanText = text.trim().slice(0, 100);
      const cleanType = type.trim().toUpperCase();
      const cleanStreamUrl = typeof streamUrl === 'string' ? streamUrl.trim().slice(0, 200) : '';

      const validTypes = ['PLAYING', 'STREAMING', 'LISTENING', 'WATCHING', 'COMPETING'];
      if (!validTypes.includes(cleanType)) {
        return res.status(400).json({ error: 'Invalid activity type. Supported types: PLAYING, STREAMING, LISTENING, WATCHING, COMPETING.' });
      }
      if (cleanStreamUrl && !isValidHttpUrl(cleanStreamUrl)) {
        return res.status(400).json({ error: 'streamUrl must be a valid http/https URL.' });
      }

      let queued = false;
      if (redis) {
        await Promise.all([
          redis.set('config:global:bot_status_text', cleanText),
          redis.set('config:global:bot_status_type', cleanType),
          redis.set('config:global:bot_status_stream_url', cleanStreamUrl)
        ]);
        try {
          await pushEventQueue(redis, {
            type: 'update_presence',
            requestedAt: new Date().toISOString(),
          });
          queued = true;
        } catch (queueErr) {
          console.warn('[server] Failed to enqueue update_presence event:', queueErr.message);
        }
        await addAuditLog(redis, 'system', {
          ...getAuditActor(req),
          action: 'UPDATE_SYSTEM_PRESENCE',
          details: { type: cleanType, textLength: cleanText.length, queued }
        });
      } else {
        process.env.BOT_STATUS_TEXT = cleanText;
        process.env.BOT_STATUS_TYPE = cleanType;
        process.env.BOT_STATUS_STREAM_URL = cleanStreamUrl;
      }

      res.json({ success: true, queued });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/system/logs', auth.requireAuth, auth.requireBotAdmin, readRateLimit, async (_req, res) => {
    try {
      const { getLiveLogs } = await import('./bot/logging.js');
      const logs = await getLiveLogs(redis);
      res.json({ logs });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/system/logs/stream', auth.requireAuth, auth.requireBotAdmin, readRateLimit, async (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    let pollTimer = null;
    let unsubscribe = () => {};

    try {
      const { getLiveLogs, subscribeLiveLogs } = await import('./bot/logging.js');
      const initialLogs = await getLiveLogs(redis);
      const seenIds = new Set(initialLogs.map((item) => item?.id).filter(Boolean));
      const emitLog = (logItem) => {
        if (!logItem || res.writableEnded) return;
        if (logItem.id) {
          if (seenIds.has(logItem.id)) return;
          seenIds.add(logItem.id);
          if (seenIds.size > 400) {
            const first = seenIds.values().next().value;
            seenIds.delete(first);
          }
        }
        res.write(`data: ${JSON.stringify({ type: 'log', log: logItem })}\n\n`);
      };

      res.write(`data: ${JSON.stringify({ type: 'init', logs: initialLogs })}\n\n`);
      unsubscribe = subscribeLiveLogs(emitLog);

      if (redis && typeof redis.lrange === 'function') {
        pollTimer = setInterval(async () => {
          if (res.writableEnded) return;
          try {
            const latest = await getLiveLogs(redis);
            for (let i = latest.length - 1; i >= 0; i--) {
              emitLog(latest[i]);
            }
          } catch { /* non-fatal */ }
        }, 3000);
        pollTimer.unref?.();
      }

      req.on('close', () => {
        unsubscribe();
        if (pollTimer) clearInterval(pollTimer);
      });
    } catch (err) {
      unsubscribe();
      if (pollTimer) clearInterval(pollTimer);
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ type: 'error', error: err.message })}\n\n`);
        res.end();
      }
    }
  });

  app.get('/api/config', auth.requireAuth, readRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    const config = await configStore.getGuildConfig(req.guildId, { fresh: true });
    const sanitized = sanitizeConfigForClient(config);
    // Split mode: riotApiKey có thể từ env var của bot process.
    // Dashboard process không có env đó → tính sai riotApiKeyConfigured.
    // Đọc từ bot heartbeat để lấy trạng thái đúng.
    if (!sanitized.riotApiKeyConfigured && redis) {
      try {
        const raw = await redis.get('heartbeat:bot');
        if (raw) {
          const hb = JSON.parse(raw);
          if (hb.riotApiKeyConfigured) sanitized.riotApiKeyConfigured = true;
          if (hb.tftApiKeyConfigured)  sanitized.tftApiKeyConfigured  = true;
        }
      } catch { /* non-fatal */ }
    }
    res.json(sanitized);
  });

  app.put('/api/config', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    // ── API-layer validation — fail fast với lỗi rõ ràng trước khi vào configStore ──
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'Request body phải là object.' });
    }

    const errors = [];

    // Optimistic Concurrency Control version validation
    const rawExpectedVersion = body.expectedConfigVersion !== undefined
      ? body.expectedConfigVersion
      : req.headers['if-match'];
    const expectedConfigVersion = parseOptionalVersion(rawExpectedVersion);
    if (Number.isNaN(expectedConfigVersion)) {
      errors.push('expectedConfigVersion phải là số nguyên dương.');
    }

    // Array length limits (aligned with ConfigStore normalization limits)
    const arrayLimits = {
      commands: 100,
      autoReplies: 100,
      reminders: 50,
      counters: 30,
      selfRoles: 25,
      selfRolePanels: 10,
      badWords: 100,
      esportsLeagues: 20,
    };
    for (const [key, limit] of Object.entries(arrayLimits)) {
      if (body[key] !== undefined && !Array.isArray(body[key])) {
        errors.push(`${key} phải là array.`);
      } else if (Array.isArray(body[key]) && body[key].length > limit) {
        errors.push(`${key} vượt giới hạn ${limit} entries.`);
      }
    }

    // Reminders validation (prevent silent omission of incomplete reminders)
    if (Array.isArray(body.reminders)) {
      for (const [idx, item] of body.reminders.entries()) {
        errors.push(...validateReminderPayload(item, { partial: false, label: `Lời nhắc #${idx + 1}` }));
      }
    }

    // String field type & length limits (enforced cleanly before store)
    const strLimits = {
      prefix: 5,
      musicPrefix: 10,
      blockedMessage: 500,
      welcomeMessage: 500,
      levelUpMessage: 500,
      announcementMention: 100,
      selfRolePanelTitle: 100,
      selfRolePanelMessage: 1000,
      ticketPanelTitle: 100,
      ticketPanelMessage: 1000,
    };
    for (const [key, max] of Object.entries(strLimits)) {
      if (body[key] !== undefined) {
        if (typeof body[key] !== 'string') {
          errors.push(`${key} phải là string.`);
        } else if (body[key].trim().length > max) {
          errors.push(`${key} vượt quá giới hạn ${max} ký tự.`);
        }
      }
    }

    // Optional Discord snowflake channel/role ID fields (allow empty string to clear)
    const snowflakeFields = [
      'welcomeChannelId',
      'logChannelId',
      'announcementChannelId',
      'esportsChannelId',
      'autoRoleId',
      'ticketCategoryId',
      'ticketLogChannelId',
      'levelUpAnnouncementChannelId',
      'tempVcMasterChannelId',
      'tempVcCategoryId',
      'tempVcControlChannelId',
    ];
    for (const field of snowflakeFields) {
      if (body[field] !== undefined) {
        if (typeof body[field] !== 'string') {
          errors.push(`${field} phải là string.`);
        } else {
          const trimmed = body[field].trim();
          if (trimmed !== '' && !snowflakePattern.test(trimmed)) {
            errors.push(`${field} phải là Discord snowflake hợp lệ hoặc chuỗi rỗng.`);
          }
        }
      }
    }

    // Numeric range checks
    if (body.xpPerMessage !== undefined) {
      const v = Number(body.xpPerMessage);
      if (!Number.isInteger(v) || v < 1 || v > 100) errors.push('xpPerMessage phải là số nguyên 1–100.');
    }
    if (body.dailyCooldownHours !== undefined) {
      const v = Number(body.dailyCooldownHours);
      if (!Number.isInteger(v) || v < 1 || v > 168) errors.push('dailyCooldownHours phải là số nguyên 1–168.');
    }
    if (body.xpBase !== undefined) {
      const v = Number(body.xpBase);
      if (!Number.isInteger(v) || v < 1 || v > 100000) errors.push('xpBase phải là số nguyên 1–100.000.');
    }
    if (body.xpExponent !== undefined) {
      const v = Number(body.xpExponent);
      if (Number.isNaN(v) || v < 0.5 || v > 10.0) errors.push('xpExponent phải là số từ 0.5 đến 10.0.');
    }
    if (body.levelUpAnnouncementEnabled !== undefined && typeof body.levelUpAnnouncementEnabled !== 'boolean') {
      errors.push('levelUpAnnouncementEnabled phải là boolean.');
    }

    // Economy min/max bet bounds validation
    const betPairs = [
      ['blackjackMinBet', 'blackjackMaxBet'],
      ['pokerMinBet', 'pokerMaxBet'],
      ['coinflipMinBet', 'coinflipMaxBet'],
      ['diceMinBet', 'diceMaxBet'],
      ['slotsMinBet', 'slotsMaxBet'],
    ];
    for (const [minKey, maxKey] of betPairs) {
      const minVal = body[minKey] !== undefined ? Number(body[minKey]) : undefined;
      const maxVal = body[maxKey] !== undefined ? Number(body[maxKey]) : undefined;
      if (minVal !== undefined && (!Number.isInteger(minVal) || minVal < 1 || minVal > 1_000_000)) {
        errors.push(`${minKey} phải là số nguyên từ 1 đến 1.000.000.`);
      }
      if (maxVal !== undefined && (!Number.isInteger(maxVal) || maxVal < 1 || maxVal > 1_000_000)) {
        errors.push(`${maxKey} phải là số nguyên từ 1 đến 1.000.000.`);
      }
      if (minVal !== undefined && maxVal !== undefined && minVal > maxVal) {
        errors.push(`${minKey} không được lớn hơn ${maxKey}.`);
      }
    }

    if (errors.length) {
      return res.status(400).json({ error: errors.join(' ') });
    }

    // Require explicit OCC version on PUT /api/config so legacy/stale clients cannot
    // perform silent last-write-wins overwrites or bypass per-reminder version checks.
    if (expectedConfigVersion === undefined) {
      return res.status(428).json({
        error: 'expectedConfigVersion (hoặc header If-Match) là bắt buộc để cập nhật cấu hình an toàn.',
        code: 'VERSION_REQUIRED',
      });
    }

    const oldConfig = await configStore.getGuildConfig(req.guildId, { fresh: true }).catch(() => ({}));

    // ── Protect reminder times from being overwritten by stale dashboard state ──
    const updateBody = { ...body };
    delete updateBody.expectedConfigVersion;
    if (Array.isArray(updateBody.reminders) && Array.isArray(oldConfig.reminders)) {
      const dbTimeMap = new Map(oldConfig.reminders.map(r => [r.id, r.time]));
      updateBody.reminders = updateBody.reminders.map(r => {
        if (r.id && dbTimeMap.has(r.id)) {
          const dbTime = new Date(dbTimeMap.get(r.id)).getTime();
          const bodyTime = new Date(r.time).getTime();
          if (!isNaN(dbTime) && !isNaN(bodyTime) && dbTime > bodyTime) {
            return { ...r, time: dbTimeMap.get(r.id) };
          }
        }
        return r;
      });
    }

    let config;
    try {
      config = await configStore.updateGuildConfig(req.guildId, updateBody, {
        expectedVersion: expectedConfigVersion,
      });
    } catch (err) {
      if (err?.code === 'CONFIG_VERSION_CONFLICT' || err?.code === 'REMINDER_VERSION_CONFLICT' || err?.status === 409) {
        return res.status(409).json({
          error: err?.code === 'REMINDER_VERSION_CONFLICT'
            ? 'Lời nhắc trong cấu hình đã được cập nhật ở nơi khác. Vui lòng tải lại trước khi lưu.'
            : 'Cấu hình đã được cập nhật bởi quản trị viên hoặc tiến trình khác. Vui lòng tải lại trước khi lưu.',
          code: err?.code || 'CONFIG_VERSION_CONFLICT',
          ...(err?.reminderId ? { reminderId: err.reminderId } : {}),
          currentVersion: err.currentVersion,
          serverConfig: err.serverConfig ? sanitizeConfigForClient(err.serverConfig) : undefined,
        });
      }
      throw err;
    }

    if (redis) {
      const changedFields = Object.keys(updateBody).filter((key) => {
        if (key === 'riotApiKey' || key === 'tftApiKey') return Boolean(updateBody[key]);
        try {
          return JSON.stringify(oldConfig?.[key]) !== JSON.stringify(config?.[key]);
        } catch {
          return true;
        }
      });
      await addAuditLog(redis, req.guildId, {
        ...getAuditActor(req),
        action: 'UPDATE_GUILD_CONFIG',
        details: {
          fields: changedFields.length ? changedFields : Object.keys(updateBody),
          previousVersion: oldConfig?.configVersion ?? 1,
          newVersion: config?.configVersion ?? 1,
          ...(typeof updateBody.riotApiKey === 'string' && updateBody.riotApiKey ? { riotApiKeyUpdated: true } : {}),
          ...(typeof updateBody.tftApiKey === 'string' && updateBody.tftApiKey ? { tftApiKeyUpdated: true } : {}),
        }
      });
    }

    // Sync counter channels with Discord via Redis event_queue if counters were updated
    if (Array.isArray(updateBody.counters) || updateBody.countersEnabled !== undefined) {
      try {
        const oldCounters = Array.isArray(oldConfig.counters) ? oldConfig.counters : [];
        const newCounters = Array.isArray(config.counters) ? config.counters : [];
        const newChannelIds = new Set(newCounters.map(c => c.channelId).filter(Boolean));

        const deletedCounters = oldCounters.filter(c => c.channelId && !newChannelIds.has(c.channelId));
        for (const dc of deletedCounters) {
          if (redis) {
            await pushEventQueue(redis, {
              type: 'delete_counter_channel',
              guildId: req.guildId,
              channelId: dc.channelId,
              requestedAt: new Date().toISOString()
            }).catch(() => null);
          }
        }

        const missingChannels = newCounters.filter(c => !c.channelId && c.enabled !== false && config.countersEnabled !== false);
        if (missingChannels.length > 0 && redis) {
          await pushEventQueue(redis, {
            type: 'create_counter_channels',
            guildId: req.guildId,
            requestedAt: new Date().toISOString()
          }).catch(() => null);
        }
      } catch (counterSyncErr) {
        console.warn('[server] Error syncing counter channels during config update:', counterSyncErr.message);
      }
    }

    let slashSync;
    if (redis) {
      try {
        await pushEventQueue(redis, { type: 'sync_commands', guildId: req.guildId, requestedAt: new Date().toISOString() });
        slashSync = { synced: false, queued: true, reason: 'bot_not_in_process' };
      } catch (queueErr) {
        console.warn('[server] Config saved but failed to enqueue sync_commands:', queueErr.message);
        slashSync = { synced: false, queued: false, reason: 'queue_unavailable' };
      }
    } else {
      slashSync = { synced: false, reason: 'bot_not_available' };
    }

    res.json({ config: sanitizeConfigForClient(config), slashSync });
  });

  // ── Per-Reminder Atomic CRUD Endpoints (prevents Dashboard-vs-Dashboard Lost Update) ──
  app.post('/api/guilds/:guildId/reminders', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    const errors = validateReminderPayload(req.body, { partial: false, label: 'Lời nhắc' });
    if (errors.length) {
      return res.status(400).json({ error: errors.join(' ') });
    }
    const result = await configStore.createReminder(req.guildId, req.body);
    if (!result.ok) {
      if (result.reason === 'DUPLICATE_ID') {
        return res.status(409).json({ error: 'ID lời nhắc đã tồn tại.', code: 'DUPLICATE_ID' });
      }
      if (result.reason === 'LIMIT_EXCEEDED') {
        return res.status(400).json({ error: `Đã đạt giới hạn tối đa ${result.limit ?? 50} lời nhắc.`, code: 'LIMIT_EXCEEDED' });
      }
      return res.status(400).json({ error: 'Dữ liệu lời nhắc không hợp lệ.', code: result.reason });
    }
    if (redis) {
      await addAuditLog(redis, req.guildId, {
        ...getAuditActor(req),
        action: 'CREATE_REMINDER',
        details: { reminderId: result.reminder.id, channelId: result.reminder.channelId, repeat: result.reminder.repeat }
      });
    }
    return res.status(201).json({
      reminder: result.reminder,
      reminders: result.reminders,
      configVersion: result.configVersion,
    });
  });

  app.patch('/api/guilds/:guildId/reminders/:reminderId', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    const reminderId = String(req.params.reminderId ?? '').trim();
    if (!reminderId || reminderId.length > 128) {
      return res.status(400).json({ error: 'reminderId không hợp lệ.' });
    }
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ error: 'Request body phải là object.' });
    }

    const expectedVersion = parseOptionalVersion(
      req.body.expectedVersion !== undefined ? req.body.expectedVersion : req.headers['if-match']
    );
    if (Number.isNaN(expectedVersion)) {
      return res.status(400).json({ error: 'expectedVersion phải là số nguyên dương.' });
    }
    if (expectedVersion === undefined) {
      return res.status(428).json({
        error: 'expectedVersion (hoặc header If-Match) là bắt buộc để cập nhật lời nhắc an toàn.',
        code: 'VERSION_REQUIRED',
      });
    }

    const patch = { ...req.body };
    delete patch.expectedVersion;
    delete patch.id;
    delete patch.version;

    const errors = validateReminderPayload(patch, { partial: true, label: 'Lời nhắc' });
    if (errors.length) {
      return res.status(400).json({ error: errors.join(' ') });
    }

    const result = await configStore.mutateReminder(req.guildId, reminderId, {
      expectedVersion,
      mutation: (existing) => ({ ...existing, ...patch }),
    });

    if (!result.ok) {
      if (result.reason === 'NOT_FOUND') {
        return res.status(404).json({ error: 'Không tìm thấy lời nhắc.', code: 'NOT_FOUND' });
      }
      if (result.reason === 'VERSION_CONFLICT') {
        return res.status(409).json({
          error: 'Lời nhắc đã được chỉnh sửa bởi quản trị viên hoặc bot khác. Vui lòng tải lại.',
          code: 'VERSION_CONFLICT',
          currentVersion: result.currentVersion,
          reminder: result.reminder,
          reminders: result.reminders,
        });
      }
      return res.status(400).json({ error: 'Không thể cập nhật lời nhắc.', code: result.reason });
    }

    if (redis) {
      await addAuditLog(redis, req.guildId, {
        ...getAuditActor(req),
        action: 'UPDATE_REMINDER',
        details: { reminderId, fields: Object.keys(patch), version: result.reminder?.version }
      });
    }
    return res.json({
      reminder: result.reminder,
      reminders: result.reminders,
      configVersion: result.configVersion,
    });
  });

  app.delete('/api/guilds/:guildId/reminders/:reminderId', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    const reminderId = String(req.params.reminderId ?? '').trim();
    if (!reminderId || reminderId.length > 128) {
      return res.status(400).json({ error: 'reminderId không hợp lệ.' });
    }
    const expectedVersion = parseOptionalVersion(
      req.query.expectedVersion ?? req.body?.expectedVersion ?? req.headers['if-match']
    );
    if (Number.isNaN(expectedVersion)) {
      return res.status(400).json({ error: 'expectedVersion phải là số nguyên dương.' });
    }
    if (expectedVersion === undefined) {
      return res.status(428).json({
        error: 'expectedVersion (hoặc header If-Match) là bắt buộc để xóa lời nhắc an toàn.',
        code: 'VERSION_REQUIRED',
      });
    }

    const result = await configStore.deleteReminder(req.guildId, reminderId, { expectedVersion });
    if (!result.ok) {
      if (result.reason === 'NOT_FOUND') {
        return res.status(404).json({ error: 'Không tìm thấy lời nhắc để xóa.', code: 'NOT_FOUND' });
      }
      if (result.reason === 'VERSION_CONFLICT') {
        return res.status(409).json({
          error: 'Lời nhắc đã được chỉnh sửa trước khi xóa. Vui lòng tải lại.',
          code: 'REMINDER_VERSION_CONFLICT',
          currentVersion: result.currentVersion,
          reminder: result.reminder,
          reminders: result.reminders,
        });
      }
      return res.status(400).json({ error: 'Không thể xóa lời nhắc.', code: result.reason });
    }

    if (redis) {
      await addAuditLog(redis, req.guildId, {
        ...getAuditActor(req),
        action: 'DELETE_REMINDER',
        details: { reminderId }
      });
    }
    return res.json({
      success: true,
      reminders: result.reminders,
      configVersion: result.configVersion,
    });
  });

  app.post('/api/slash-sync', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    if (!redis) {
      return res.status(503).json({ error: 'No Redis queue configured.' });
    }

    try {
      await pushEventQueue(redis, { type: 'sync_commands', guildId: req.guildId, requestedAt: new Date().toISOString() });
    } catch (err) {
      console.error('[server] slash-sync Redis queue error:', err.message);
      return res.status(503).json({ error: 'Redis event queue is currently unavailable.' });
    }
    await addAuditLog(redis, req.guildId, {
      ...getAuditActor(req),
      action: 'SLASH_SYNC',
      details: { guildId: req.guildId }
    });
    res.json({ queued: true, message: 'Slash sync event dispatched to real-time IPC queue. Bot will process instantly.' });
  });

  app.post('/api/config/post-selfrole-panel', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    const { panelId } = req.body ?? {};
    if (!panelId || typeof panelId !== 'string') {
      return res.status(400).json({ error: 'panelId là bắt buộc.' });
    }

    const config = await configStore.getGuildConfig(req.guildId, { fresh: true });
    const panels = config.selfRolePanels ?? [];
    const panel = panels.find(p => p.id === panelId);

    if (!panel) {
      return res.status(404).json({ error: 'Không tìm thấy thông tin nhóm Self-Role Panel này.' });
    }

    if (!panel.channelId) {
      return res.status(400).json({ error: 'Nhóm Panel này chưa được chọn Kênh Discord target.' });
    }

    if (!panel.roles || panel.roles.length === 0) {
      return res.status(400).json({ error: 'Nhóm Panel này chưa có Role nào.' });
    }

    if (redis) {
      try {
        await pushEventQueue(redis, {
          type: 'post_selfrole_panel',
          guildId: req.guildId,
          panelId: panel.id,
          requestedAt: new Date().toISOString()
        });
      } catch (err) {
        console.error('[server] post-selfrole-panel queue error:', err.message);
        return res.status(503).json({ error: 'Redis event queue không khả dụng, không thể gửi yêu cầu đăng Panel.' });
      }

      await addAuditLog(redis, req.guildId, {
        ...getAuditActor(req),
        action: 'QUEUED_POST_SELFROLE_PANEL',
        details: { panelId: panel.id, channelId: panel.channelId }
      });

      return res.json({ success: true, queued: true, message: 'Đã gửi yêu cầu đăng Panel tới Discord Bot.' });
    }
    return res.status(503).json({ error: 'Bot Discord hiện chưa online hoặc không khả dụng.' });
  });

  app.post('/api/esports/test-notify', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      const config = await configStore.getGuildConfig(req.guildId, { fresh: true });
      if (!config.esportsChannelId) {
        return res.status(400).json({ error: 'Chưa cài đặt Kênh nhận thông báo Esports.' });
      }

      if (redis) {
        try {
          await pushEventQueue(redis, {
            type: 'esports_test_notify',
            guildId: req.guildId,
            channelId: config.esportsChannelId,
            requestedAt: new Date().toISOString()
          });
        } catch (queueErr) {
          console.error('[server] esports/test-notify queue error:', queueErr.message);
          return res.status(503).json({ error: 'Redis event queue không khả dụng.' });
        }
        await addAuditLog(redis, req.guildId, {
          ...getAuditActor(req),
          action: 'ESPORTS_TEST_NOTIFY',
          details: { channelId: config.esportsChannelId }
        });
        return res.json({ success: true, message: 'Đã gửi yêu cầu test thông báo tới Bot Worker!' });
      }

      return res.status(503).json({ error: 'Bot Client hiện chưa kết nối.' });
    } catch (err) {
      console.error('[server] Error sending test esports notify:', err.message);
      res.status(500).json({ error: `Lỗi khi gửi thông báo: ${err.message}` });
    }
  });

  app.get('/api/state', auth.requireAuth, readRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      // Đọc thẳng từ stateStore (được inject vào createServer) qua Redis
      const [leaderboard, ticketRaw] = await Promise.all([
        stateStore.getLeaderboard(req.guildId, 10000),
        stateStore._useRedis
          ? stateStore._rGet(stateStore._k.ticketCounter(req.guildId))
          : Promise.resolve(null),
      ]);

      // Count warnings: không có index toàn guild → trả 0 (granular scheme không lưu index warnings)
      // Dashboard chỉ dùng để hiển thị số tổng — acceptable
      res.json({
        warnings: 0,
        rankedUsers: leaderboard.length,
        nextTicketNumber: ticketRaw ? Number(ticketRaw) : 1,
      });
    } catch (err) {
      console.error('[api/state] error:', err.message);
      res.json({ warnings: 0, rankedUsers: 0, nextTicketNumber: 1 });
    }
  });

  async function processGuildsList(userGuilds, isDev) {
    const configuredGuildIds = await configStore.listGuildIds();
    const guildsById = new Map();

    const ADMINISTRATOR = 0x8n;
    const MANAGE_GUILD = 0x20n;

    // User's manageable guilds from Discord OAuth
    const userManageableMap = new Map();
    for (const g of (userGuilds ?? [])) {
      const p = BigInt(g.permissions ?? 0);
      const canManage = g.owner || (p & ADMINISTRATOR) === ADMINISTRATOR || (p & MANAGE_GUILD) === MANAGE_GUILD;
      if (canManage) {
        userManageableMap.set(g.id, g);
      }
    }

    const clientId = process.env.DISCORD_CLIENT_ID;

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
          const raw = await redis.get(`guild_cache:${id}`);
          if (raw) {
            const meta = typeof raw === 'string' ? JSON.parse(raw) : raw;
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
          const lifecycle = await getGuildLifecycle(redis, id);
          if (lifecycle) {
            if (lifecycle.botPresent) {
              isBotPresent = true;
              presence = 'present';
            } else if (lifecycle.reason === 'kicked' || lifecycle.reason === 'inaccessible') {
              isBotPresent = false;
              presence = 'absent';
            } else if (lifecycle.reason === 'outage') {
              // Discord temporary outage: do not treat as confirmed absence
              isBotPresent = false;
              presence = 'unknown';
            }
          }
        } catch { /* ignore */ }
      }

      // IMPORTANT: Never infer `botPresent = true` solely from configuredGuildIds!
      // Bot presence and saved configuration are independent concepts.
      const isConfigured = configuredGuildIds.includes(id);
      let isArchived = false;
      if (isConfigured) {
        try {
          const config = await configStore.getGuildConfig(id);
          isArchived = Boolean(config?.archived);
        } catch { /* ignore */ }
      }

      const inviteUrl = !isBotPresent && clientId
        ? `https://discord.com/oauth2/authorize?client_id=${clientId}&permissions=8&integration_type=0&scope=bot%20applications.commands&guild_id=${id}`
        : null;

      guildsById.set(id, {
        id,
        name: guildName,
        icon: iconUrl,
        configured: isConfigured,
        archived: isArchived,
        botPresent: isBotPresent,
        presence,
        inviteUrl
      });
    }

    // Fallback in dev mode when user has no OAuth guilds
    if (isDev && userManageableMap.size === 0) {
      for (const guildId of configuredGuildIds) {
        if (!guildsById.has(guildId)) {
          let isBotPresent = false;
          let presence = 'unknown';
          const lifecycle = await getGuildLifecycle(redis, guildId).catch(() => null);
          if (lifecycle) {
            isBotPresent = Boolean(lifecycle.botPresent);
            presence = lifecycle.botPresent ? 'present' : (lifecycle.reason === 'kicked' ? 'absent' : 'unknown');
          }
          const config = await configStore.getGuildConfig(guildId).catch(() => null);
          const inviteUrl = !isBotPresent && clientId
            ? `https://discord.com/oauth2/authorize?client_id=${clientId}&permissions=8&integration_type=0&scope=bot%20applications.commands&guild_id=${guildId}`
            : null;
          guildsById.set(guildId, {
            id: guildId,
            name: `Server ${guildId}`,
            icon: null,
            configured: true,
            archived: Boolean(config?.archived),
            botPresent: isBotPresent,
            presence,
            inviteUrl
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

  app.get('/api/guilds', auth.requireAuth, readRateLimit, async (req, res) => {
    const isDev = Boolean(req.session?.user?.dev);
    const userId = req.session.user?.id;
    const accessToken = req.session.user?.accessToken;
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';

    if (forceRefresh && userId) {
      await guildService.invalidateUserGuildsCache(userId);
    }

    if (isDev) {
      const configuredGuildIds = await configStore.listGuildIds();
      const clientId = process.env.DISCORD_CLIENT_ID;
      const guilds = await Promise.all(configuredGuildIds.map(async id => {
        let isBotPresent = false;
        let presence = 'unknown';
        const lifecycle = await getGuildLifecycle(redis, id).catch(() => null);
        if (lifecycle) {
          isBotPresent = Boolean(lifecycle.botPresent);
          presence = lifecycle.botPresent ? 'present' : (lifecycle.reason === 'kicked' ? 'absent' : 'unknown');
        }
        const config = await configStore.getGuildConfig(id).catch(() => null);
        const inviteUrl = !isBotPresent && clientId
          ? `https://discord.com/oauth2/authorize?client_id=${clientId}&permissions=8&integration_type=0&scope=bot%20applications.commands&guild_id=${id}`
          : null;
        return {
          id,
          name: `Server ${id}`,
          icon: null,
          configured: true,
          archived: Boolean(config?.archived),
          botPresent: isBotPresent,
          presence,
          inviteUrl
        };
      }));
      return res.json({ status: 'ready', guilds });
    }

    const resState = await guildService.fetchAndCacheUserGuilds(userId, accessToken);

    if (resState.status === 'syncing') {
      return res.json({ status: 'syncing', guilds: [], retryAfter: resState.retryAfter ?? 2 });
    }

    if (resState.status === 'rate-limited') {
      const cached = await guildService.getCachedGuilds(userId);
      const guilds = cached ? cached.guilds : [];
      return res.json({
        status: 'rate-limited',
        guilds: await processGuildsList(guilds, isDev),
        retryAfter: 15
      });
    }

    if (resState.status === 'error') {
      return res.json({ status: 'error', guilds: [], error: resState.error || 'Unknown error' });
    }

    const processedGuilds = await processGuildsList(resState.guilds || [], isDev);
    res.json({ status: 'ready', guilds: processedGuilds });
  });

  app.get('/api/members', auth.requireAuth, readRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const search = (req.query.search ?? '').toLowerCase().trim();
    const limit = Math.max(1, Math.min(1000, parseInt(req.query.limit) || 20));

    // Phase 1: Try Redis guild_cache:{id}:members (dedicated key — meta key no longer contains members[])
    if (redis) {
      try {
        const raw = await redis.get(`guild_cache:${req.guildId}:members`);
        if (raw) {
          let members = typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (search) {
            members = members.filter(m =>
              m.username.toLowerCase().includes(search) ||
              m.displayName.toLowerCase().includes(search)
            );
          }
          members.sort((a, b) => (a.joinedAt ?? '').localeCompare(b.joinedAt ?? ''));
          const total = members.length;
          // Lấy updatedAt từ meta key để tính cache age (members key không chứa updatedAt riêng)
          let cacheAgeMs = null;
          try {
            const meta = await redis.get(`guild_cache:${req.guildId}`);
            const metaData = meta ? (typeof meta === 'string' ? JSON.parse(meta) : meta) : null;
            if (metaData?.updatedAt) cacheAgeMs = Date.now() - new Date(metaData.updatedAt).getTime();
          } catch { /* non-fatal */ }
          return res.json({
            total, page,
            members: members.slice((page - 1) * limit, page * limit),
            source: 'redis_cache',
            cacheAgeMs,
            stale: cacheAgeMs !== null ? cacheAgeMs > GUILD_CACHE_TTL_S * 1000 : false,
          });
        }
      } catch (err) {
        console.warn('[members] Redis cache read failed:', err.message);
      }
    }

    return res.status(503).json({
      error: 'Guild cache not available. Bot may be offline or guild not yet cached.',
      hint: 'The bot writes guild_cache to Redis on startup. Wait a few seconds and retry.',
    });
  });

  app.get('/api/guild-data', auth.requireAuth, readRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    if (redis) {
      try {
        const raw = await redis.get(`guild_cache:${req.guildId}`);
        if (raw) {
          const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
          const cacheAgeMs = data.updatedAt ? Date.now() - new Date(data.updatedAt).getTime() : null;
          return res.json({
            ...data,
            source: 'redis_cache',
            cacheAgeMs,
            stale: cacheAgeMs !== null ? cacheAgeMs > GUILD_CACHE_TTL_S * 1000 : false,
          });
        }
      } catch (err) {
        console.warn('[guild-data] Redis cache read failed:', err.message);
      }
    }

    return res.status(503).json({
      error: 'Guild cache not available. Bot may be offline or guild not yet cached.',
      hint: 'The bot writes guild_cache to Redis on startup. Wait a few seconds and retry.',
    });
  });

  app.get('/api/analytics', auth.requireAuth, readRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      const range = req.query.range !== undefined ? String(req.query.range).trim() : '7d';
      if (!['7d', '30d', '90d'].includes(range)) {
        return res.status(400).json({ error: 'range phải là 7d, 30d hoặc 90d.' });
      }
      const data = await fetchAnalytics(req.guildId, range, redis, stateStore);
      res.json(data);
    } catch (err) {
      console.error('[analytics] Endpoint error:', err.message);
      res.status(500).json({ error: 'Failed to load analytics telemetry.' });
    }
  });


  // GET /api/my-role?guildId=xxx
  // Trả về role của user hiện tại trong guild — dùng cho PermissionGuard trên dashboard.
  // Tái dùng logic đã có sẵn: OAuth guilds cache → Redis fallback.
  // Không fetch member list bulk nên không hit rate limit.
  app.get('/api/my-role', auth.requireAuth, readRateLimit, requireGuildId, async (req, res) => {
    const userId  = req.session.user.id;
    const guildId = req.guildId;

    try {
      // 1. Check via OAuth guilds cache (đã có sẵn từ /api/guilds, không tốn request mới)
      const userGuilds = await getCachedGuilds(userId);
      if (userGuilds) {
        const g = userGuilds.find(g => g.id === guildId);
        if (g) {
          if (g.owner) return res.json({ role: 'owner' });
          const perms = BigInt(g.permissions ?? 0);
          if ((perms & 0x8n) === 0x8n) return res.json({ role: 'admin' });       // ADMINISTRATOR
          if ((perms & 0x20n) === 0x20n) return res.json({ role: 'admin' });     // MANAGE_GUILD
          if ((perms & 0x2n) === 0x2n) return res.json({ role: 'moderator' });   // KICK_MEMBERS
          if ((perms & 0x4n) === 0x4n) return res.json({ role: 'moderator' });   // BAN_MEMBERS
          if ((perms & 0x2000n) === 0x2000n) return res.json({ role: 'moderator' }); // MANAGE_MESSAGES
          return res.json({ role: 'viewer' });
        }
      }

      // 2. Fallback: Redis guild_cache (owner check only)
      if (redis) {
        const raw = await redis.get(`guild_cache:${guildId}`).catch(() => null);
        if (raw) {
          const meta = JSON.parse(raw);
          if (meta.ownerId === userId) return res.json({ role: 'owner' });
        }
      }

      // Không xác định được — trả viewer để không block hoàn toàn
      return res.json({ role: 'viewer' });
    } catch (err) {
      console.error('[my-role] error:', err.message);
      res.status(500).json({ error: 'Không thể xác định quyền.' });
    }
  });

  app.get('/api/keepalive-status', auth.requireAuth, readRateLimit, async (req, res) => {
    const channelId = process.env.KEEPALIVE_CHANNEL_ID ?? null;
    const isBotAdmin = await auth.isBotAdmin(req.session?.user?.id, req.session?.user);
    res.json({
      enabled: Boolean(channelId),
      channelName: isBotAdmin && channelId ? `ID: ${channelId}` : null,
      intervalMinutes: 14,
    });
  });

  app.get('/api/guilds/:guildId/audit-logs', auth.requireAuth, readRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    const guildId = req.guildId;
    if (!redis) {
      return res.json({ logs: [] });
    }
    try {
      const rawLogs = await redis.lrange(`guild:${guildId}:audit_logs`, 0, 99);
      const logs = (rawLogs || []).map(item => typeof item === 'string' ? JSON.parse(item) : item);
      res.json({ logs });
    } catch (err) {
      res.status(500).json({ error: 'Không thể đọc Audit Logs.' });
    }
  });

  app.post('/api/guilds/:guildId/command-toggle', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    const guildId = req.guildId;
    const { commandName, enabled } = req.body ?? {};
    const normalizedCmd = String(commandName ?? '').trim().toLowerCase().replace(/^!+/, '');
    if (!normalizedCmd || normalizedCmd.length > 64 || typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'Cần truyền commandName và enabled (boolean).' });
    }

    let disabledCommands;
    if (typeof configStore.toggleCommand === 'function') {
      const result = await configStore.toggleCommand(guildId, normalizedCmd, enabled);
      disabledCommands = result.disabledCommands;
    } else {
      const currentConfig = await configStore.getGuildConfig(guildId, { fresh: true });
      const disabledSet = new Set((currentConfig.disabledCommands ?? []).map((c) => String(c).trim().toLowerCase()).filter(Boolean));
      if (enabled) disabledSet.delete(normalizedCmd);
      else disabledSet.add(normalizedCmd);
      const updatedConfig = await configStore.updateGuildConfig(guildId, {
        disabledCommands: Array.from(disabledSet)
      });
      disabledCommands = updatedConfig.disabledCommands;
    }

    if (redis) {
      await addAuditLog(redis, guildId, {
        ...getAuditActor(req),
        action: enabled ? 'ENABLE_COMMAND' : 'DISABLE_COMMAND',
        details: { commandName: normalizedCmd }
      });
    }

    res.json({ success: true, disabledCommands });
  });

  app.post('/api/guilds/:guildId/temp-vc-setup', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      await configStore.updateGuildConfig(req.guildId, {
        tempVcEnabled: true
      });

      if (redis) {
        await addAuditLog(redis, req.guildId, {
          ...getAuditActor(req),
          action: 'TEMP_VC_SETUP',
          details: { tempVcEnabled: true }
        });
      }

      return res.json({
        success: true,
        message: 'Đã kích hoạt cấu hình VoiceMaster thành công! Bạn có thể gõ hb setup hoặc /setup trên Discord để khởi tạo kênh tự động.'
      });
    } catch (err) {
      console.error('[server] temp-vc-setup error:', err);
      const isPermErr = err?.code === 50013 || /permission/i.test(err?.message ?? '');
      const detail = isPermErr
        ? 'Bot thiếu quyền Manage Channels (Quản lý kênh) trong Server Discord.'
        : (err?.message || 'Internal server error');
      return res.status(500).json({ error: `Lỗi khi tự động khởi tạo VoiceMaster: ${detail}` });
    }
  });

  app.post('/api/guilds/:guildId/temp-vc-reset', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      await configStore.updateGuildConfig(req.guildId, {
        tempVcEnabled: false,
        tempVcMasterChannelId: '',
        tempVcCategoryId: '',
        tempVcControlChannelId: ''
      });
      if (redis) {
        await addAuditLog(redis, req.guildId, {
          ...getAuditActor(req),
          action: 'TEMP_VC_RESET',
          details: { tempVcEnabled: false }
        });
      }
      return res.json({ success: true, message: 'Đã reset cấu hình VoiceMaster thành công.' });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Guild Configuration Lifecycle Endpoints (Archive / Restore / Reset) ────
  app.post('/api/guilds/:guildId/archive', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      const config = await configStore.archiveGuildConfig(req.guildId);

      if (redis) {
        await addAuditLog(redis, req.guildId, {
          ...getAuditActor(req),
          action: 'ARCHIVE_CONFIG',
          details: { guildId: req.guildId }
        });
      }

      return res.json({
        success: true,
        archived: true,
        message: 'Cấu hình guild đã được lưu trữ (archived).',
        config: sanitizeConfigForClient(config)
      });
    } catch (err) {
      console.error('[server] archive config error:', err);
      return res.status(500).json({ error: err.message || 'Internal server error' });
    }
  });

  app.post('/api/guilds/:guildId/restore', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      const config = await configStore.restoreGuildConfig(req.guildId);

      if (redis) {
        await addAuditLog(redis, req.guildId, {
          ...getAuditActor(req),
          action: 'RESTORE_CONFIG',
          details: { guildId: req.guildId }
        });
      }

      return res.json({
        success: true,
        archived: false,
        message: 'Cấu hình guild đã được khôi phục thành công.',
        config: sanitizeConfigForClient(config)
      });
    } catch (err) {
      console.error('[server] restore config error:', err);
      return res.status(500).json({ error: err.message || 'Internal server error' });
    }
  });

  app.post('/api/guilds/:guildId/reset', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      const { confirmGuildId } = req.body ?? {};
      if (confirmGuildId !== req.guildId) {
        return res.status(400).json({
          error: 'Thao tác reset cấu hình có tính phá hủy. Vui lòng gửi confirmGuildId trùng khớp với guildId để xác nhận.'
        });
      }

      const config = await configStore.resetGuildConfig(req.guildId);

      if (redis) {
        await addAuditLog(redis, req.guildId, {
          ...getAuditActor(req),
          action: 'RESET_CONFIG',
          details: { guildId: req.guildId }
        });
      }

      return res.json({
        success: true,
        message: 'Cấu hình guild đã được reset về mặc định thành công.',
        config: sanitizeConfigForClient(config)
      });
    } catch (err) {
      console.error('[server] reset config error:', err);
      return res.status(500).json({ error: err.message || 'Internal server error' });
    }
  });

  // ── Counters Plugin REST Endpoints ─────────────────────────────────────────
  app.get('/api/guilds/:guildId/counters', auth.requireAuth, readRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      const { enrichCounterWithLiveStats } = await import('./bot/services/countersEngine.js');
      const config = await configStore.getGuildConfig(req.guildId, { fresh: true });
      const rawCounters = config.counters || [];
      const enrichedCounters = await Promise.all(rawCounters.map(c => enrichCounterWithLiveStats(null, c, redis, req.guildId)));

      return res.json({
        success: true,
        countersEnabled: config.countersEnabled !== false,
        counters: enrichedCounters
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/guilds/:guildId/counters', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      let bodyData = req.body || {};
      if (typeof bodyData === 'string') {
        try {
          bodyData = JSON.parse(bodyData);
        } catch {
          return res.status(400).json({ error: 'Invalid JSON request body.' });
        }
      }
      if (!bodyData || typeof bodyData !== 'object' || Array.isArray(bodyData)) {
        return res.status(400).json({ error: 'Request body must be a JSON object.' });
      }
      const { mode, counter, countersEnabled } = bodyData;
      if (mode !== undefined && mode !== null && mode !== 'default') {
        return res.status(400).json({ error: 'Invalid mode. Supported mode: default.' });
      }
      if (countersEnabled !== undefined && typeof countersEnabled !== 'boolean') {
        return res.status(400).json({ error: 'countersEnabled must be a boolean.' });
      }

      let counterObj = null;
      if (counter !== undefined && counter !== null) {
        counterObj = counter;
        if (typeof counter === 'string') {
          try {
            counterObj = JSON.parse(counter);
          } catch {
            return res.status(400).json({ error: 'Invalid JSON payload for counter.' });
          }
        }
        if (!counterObj || typeof counterObj !== 'object' || Array.isArray(counterObj) || !counterObj.type) {
          return res.status(400).json({ error: 'Invalid counter object: type is required.' });
        }
        if (!ALLOWED_COUNTER_TYPES.has(String(counterObj.type))) {
          return res.status(400).json({ error: `Invalid counter type: ${counterObj.type}` });
        }
        if (counterObj.roleId && !snowflakePattern.test(String(counterObj.roleId).trim())) {
          return res.status(400).json({ error: 'Invalid counter roleId snowflake.' });
        }
      }

      let latestConfig;
      if (typeof configStore.upsertCounter === 'function') {
        const upserted = await configStore.upsertCounter(req.guildId, {
          mode: mode ?? null,
          counter: counterObj,
          countersEnabled,
        });
        latestConfig = upserted.config;
      } else {
        const current = await configStore.getGuildConfig(req.guildId, { fresh: true });
        let updatedCounters = [...(current.counters || [])];
        if (counterObj) {
          if (!counterObj.id) counterObj.id = `counter_${counterObj.type}_${Date.now()}`;
          const idx = updatedCounters.findIndex(c => c.id === counterObj.id);
          if (idx >= 0) updatedCounters[idx] = { ...updatedCounters[idx], ...counterObj };
          else updatedCounters.push(counterObj);
        }
        const nextEnabled = typeof countersEnabled === 'boolean'
          ? countersEnabled
          : (mode === 'default' || Boolean(counterObj) ? true : (current.countersEnabled !== false));
        latestConfig = await configStore.updateGuildConfig(req.guildId, {
          countersEnabled: nextEnabled,
          counters: updatedCounters,
        });
      }

      if (redis) {
        await addAuditLog(redis, req.guildId, {
          ...getAuditActor(req),
          action: 'UPSERT_COUNTER',
          details: {
            mode: mode ?? null,
            counterId: counterObj?.id ?? null,
            counterType: counterObj?.type ?? null,
            countersEnabled: latestConfig.countersEnabled,
          }
        });
      }

      const { enrichCounterWithLiveStats } = await import('./bot/services/countersEngine.js');

      let queued = false;
      let queueWarning = null;
      if (redis && latestConfig.countersEnabled !== false && (mode === 'default' || counterObj)) {
        try {
          await pushEventQueue(redis, {
            type: 'create_counter_channels',
            guildId: req.guildId,
            requestedAt: new Date().toISOString()
          });
          queued = true;
        } catch (queueErr) {
          console.warn('[server] Counter saved but failed to enqueue create_counter_channels:', queueErr.message);
          queueWarning = 'queue_unavailable';
        }
      }

      const enrichedCounters = await Promise.all((latestConfig.counters || []).map(c => enrichCounterWithLiveStats(null, c, redis, req.guildId)));

      return res.status(queued ? 202 : 200).json({
        success: true,
        queued,
        ...(queueWarning ? { warning: queueWarning } : {}),
        countersEnabled: latestConfig.countersEnabled !== false,
        counters: enrichedCounters
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/guilds/:guildId/counters/:counterId', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      const counterId = String(req.params.counterId ?? '').trim();
      if (!counterId || counterId.length > 128) {
        return res.status(400).json({ error: 'Invalid counterId.' });
      }

      let targetCounter = null;
      let updatedCounters = [];
      if (typeof configStore.deleteCounter === 'function') {
        const resDel = await configStore.deleteCounter(req.guildId, counterId);
        targetCounter = resDel.deletedCounter;
        updatedCounters = resDel.counters || [];
      } else {
        const config = await configStore.getGuildConfig(req.guildId, { fresh: true });
        targetCounter = (config.counters || []).find(c => c.id === counterId) ?? null;
        updatedCounters = (config.counters || []).filter(c => c.id !== counterId);
        await configStore.updateGuildConfig(req.guildId, { counters: updatedCounters });
      }

      if (redis) {
        await addAuditLog(redis, req.guildId, {
          ...getAuditActor(req),
          action: 'DELETE_COUNTER',
          details: { counterId, channelId: targetCounter?.channelId ?? null }
        });
      }

      let channelDeleteQueued = false;
      if (targetCounter?.channelId && redis) {
        try {
          await pushEventQueue(redis, {
            type: 'delete_counter_channel',
            guildId: req.guildId,
            channelId: targetCounter.channelId,
            requestedAt: new Date().toISOString()
          });
          channelDeleteQueued = true;
          await new Promise(resolve => setTimeout(resolve, 1200));
        } catch (queueErr) {
          console.warn('[server] Counter deleted from config but failed to enqueue delete_counter_channel:', queueErr.message);
        }
      }

      const { enrichCounterWithLiveStats } = await import('./bot/services/countersEngine.js');
      const enrichedCounters = await Promise.all(updatedCounters.map(c => enrichCounterWithLiveStats(null, c, redis, req.guildId)));

      return res.json({ success: true, channelDeleteQueued, counters: enrichedCounters });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/guilds/:guildId/counters/sync', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      const { enrichCounterWithLiveStats } = await import('./bot/services/countersEngine.js');

      if (!redis) {
        return res.status(503).json({ error: 'Redis event queue is not configured.' });
      }

      try {
        await pushEventQueue(redis, {
          type: 'create_counter_channels',
          guildId: req.guildId,
          requestedAt: new Date().toISOString()
        });
      } catch (queueErr) {
        console.error('[server] counters/sync queue error:', queueErr.message);
        return res.status(503).json({ error: 'Redis event queue is currently unavailable.' });
      }

      await addAuditLog(redis, req.guildId, {
        ...getAuditActor(req),
        action: 'SYNC_COUNTERS',
        details: { guildId: req.guildId }
      });

      const latestConfig = await configStore.getGuildConfig(req.guildId, { fresh: true });
      const enrichedCounters = await Promise.all((latestConfig.counters || []).map(c => enrichCounterWithLiveStats(null, c, redis, req.guildId)));

      return res.status(202).json({
        success: true,
        queued: true,
        counters: enrichedCounters,
        message: `Đã gửi yêu cầu tạo/cập nhật ${enrichedCounters.length} kênh Counter.`
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  // Central error handler — catches unhandled async errors in Express 5 routes
  app.use((err, req, res, _next) => {
    console.error('[server] Unhandled error:', err?.message ?? err);
    if (!res.headersSent) {
      const statusCode = (typeof err?.status === 'number' && err.status >= 400 && err.status < 600)
        ? err.status
        : (typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600)
          ? err.statusCode
          : 500;
      res.status(statusCode).json({ error: statusCode === 500 ? 'Internal server error' : (err.message || 'Error') });
    }
  });

  // ── Dashboard heartbeat ────────────────────────────────────────────────────
  // Writes heartbeat:dashboard to Redis every 300 s (TTL 600 s).
  // Allows the bot (or any consumer) to know the dashboard is alive.
  if (redis) {
    const writeDashboardHeartbeat = async () => {
      try {
        await redis.set('heartbeat:dashboard', JSON.stringify({
          ts: new Date().toISOString(),
          uptimeS: Math.floor(process.uptime()),
          commit: process.env.RENDER_GIT_COMMIT?.slice(0, 7) ?? process.env.GIT_COMMIT?.slice(0, 7) ?? 'unknown',
          version: process.env.npm_package_version ?? 'unknown',
        }), 'EX', 600);
      } catch { /* non-fatal */ }
    };
    writeDashboardHeartbeat();
    setInterval(writeDashboardHeartbeat, 300_000).unref();
    console.log('[heartbeat] Dashboard heartbeat started — writing every 300s');
  }

  return app;
}