import { createRateLimiter } from './rateLimit.js';
import helmet from 'helmet';
import express from 'express';
import expressSession from 'express-session';
import { UpstashSessionStore } from './sessionStore.js';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuthRouter } from './auth.js';
import { createCsrfProtection } from './csrf.js';
import { createGuildService } from './guildService.js';
import { buildBotInviteUrl } from './utils/inviteUrl.js';
import { notifyBotWake } from './utils/internalWake.js';
import { GUILD_LIFECYCLE_KEY, getGuildLifecycle } from './guildLifecycle.js';
import { safeJsonParse } from './safeJson.js';
import { createLogger } from './logger.js';
import { GUILD_CACHE_TTL_S } from './bot/guildCache.js';
import { registerAnalyticsRoutes } from './routes/analyticsRoutes.js';
import { registerGuildOperationsRoutes } from './routes/guildOperationsRoutes.js';
import { registerSystemRoutes } from './routes/systemRoutes.js';
import { registerConfigRoutes } from './routes/configRoutes.js';
import { registerApiExplorerRoutes } from './routes/apiExplorerRoutes.js';
const snowflakePattern = /^\d{17,20}$/;
const REQUEST_ID_PATTERN = /^[a-zA-Z0-9._-]{4,128}$/;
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

/**
 * Push a job into event_queue for the Bot worker to pick up and drain.
 */
async function pushEventQueue(redis, job) {
  if (!redis) return;
  const envelope = job && typeof job === 'object'
    ? { ...job, _jobId: job._jobId || crypto.randomUUID() }
    : job;
  await redis.rpush('event_queue', JSON.stringify(envelope));
  notifyBotWake();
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

export function createServer({ configStore, stateStore, redis = null, isShuttingDown = null }) {
  const app = express();
  const serverLogger = createLogger('server');
  app.locals.logger = serverLogger;
  let shuttingDown = false;
  app.locals.markShuttingDown = () => {
    shuttingDown = true;
  };

  const auditLogMetrics = {
    deliverySemantics: 'best-effort',
    written: 0,
    failed: 0,
    lastError: null,
    lastFailureAt: null,
  };
  app.locals.auditLogMetrics = auditLogMetrics;
  const activeSseResponses = new Set();
  const activeSseByUser = new Map();
  app.locals._activeSseResponses = activeSseResponses;
  app.locals._activeSseByUser = activeSseByUser;
  let dashboardHeartbeatTimer = null;
  app.locals.stopBackgroundTasks = () => {
    if (dashboardHeartbeatTimer) {
      clearInterval(dashboardHeartbeatTimer);
      dashboardHeartbeatTimer = null;
    }
    for (const sseRes of activeSseResponses) {
      try {
        if (!sseRes.writableEnded) sseRes.end();
      } catch {
        // ignore close errors during shutdown
      }
    }
    activeSseResponses.clear();
    activeSseByUser.clear();
  };
  const addAuditLog = (r, gid, entry) => writeAuditLog(r, gid, entry, auditLogMetrics);
  const isProduction = process.env.NODE_ENV === 'production';
  const isLocalHttp = !isProduction || /^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(process.env.DISCORD_REDIRECT_URI ?? '');
  const sessionSecret = process.env.SESSION_SECRET;
  const csrf = createCsrfProtection();

  if (!sessionSecret) {
    throw new Error('SESSION_SECRET is required.');
  }

  app.set('trust proxy', 1);

  // Request correlation ID + concise structured HTTP request telemetry
  app.use((req, res, next) => {
    const incomingId = typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'].trim() : '';
    const requestId = REQUEST_ID_PATTERN.test(incomingId) ? incomingId : crypto.randomUUID();
    req.requestId = requestId;
    req.log = serverLogger.child({ requestId });
    res.setHeader('X-Request-Id', requestId);

    const startedAt = Date.now();
    res.on('finish', () => {
      const reqPath = req.path || req.originalUrl || '';
      if (!reqPath.startsWith('/api/') && !reqPath.startsWith('/auth/')) return;
      const statusCode = res.statusCode;
      const fields = {
        method: req.method,
        path: reqPath,
        statusCode,
        durationMs: Date.now() - startedAt,
        ...(req.guildId ? { guildId: req.guildId } : {}),
        ...(req.session?.user?.id ? { userId: req.session.user.id } : {}),
      };
      if (statusCode >= 500) req.log.error('http_request', fields);
      else if (statusCode >= 400) req.log.warn('http_request', fields);
      else req.log.debug('http_request', fields);
    });

    next();
  });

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
  const preAuthApiRateLimit = createRateLimiter({
    windowMs: 60_000,
    max: 240,
    keyPrefix: 'api-preauth-ip',
    redis,
  });
  const preAuthRateLimit = createRateLimiter({
    windowMs: 60_000,
    max: 120,
    keyPrefix: 'auth-ip',
    redis,
  });

  const isLargeBodyPost = (req) => {
    if (req.method !== 'POST') return false;
    const p = String(req.originalUrl || req.path || '').split('?')[0];
    return p === '/api/system/bot-profile' || /^\/api\/guilds\/[^/]+\/reminder-images\/?$/.test(p);
  };
  const jsonDefault = express.json({ limit: '128kb' });
  const json2mb = express.json({ limit: '2mb' });
  const json3mb = express.json({ limit: '3mb' });

  // Rate limit BEFORE body parsers (each request passes each limiter strictly once)
  app.use('/auth', preAuthRateLimit);
  app.use('/api', preAuthApiRateLimit);
  app.use((req, res, next) => {
    if (isLargeBodyPost(req)) return next();
    return jsonDefault(req, res, next);
  });
  const guildService = createGuildService(redis);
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
    const url = buildBotInviteUrl({ clientId, guildId });
    res.json({ url });
  });

  app.get('/health', (_req, res) => {
    if (isProduction) {
      res.json({ status: 'ok' });
      return;
    }
    res.json({ status: 'ok', uptime: process.uptime() });
  });

  app.get('/ready', async (_req, res) => {
    if (shuttingDown || (typeof isShuttingDown === 'function' && isShuttingDown())) {
      res.status(503).json({ status: 'not_ready', reason: 'shutting_down', redis: redis ? 'unknown' : 'disabled' });
      return;
    }
    if (!redis) {
      res.json({ status: 'ready', redis: 'disabled' });
      return;
    }
    try {
      if (typeof redis.ping === 'function') {
        await redis.ping();
      } else {
        await redis.get('heartbeat:bot');
      }
      res.json({ status: 'ready', redis: 'ok' });
    } catch {
      res.status(503).json({ status: 'not_ready', redis: 'error' });
    }
  });

  // React build — serve static assets (JS, CSS, icons)
  app.use(express.static(publicDir, { index: false }));

  // Stealth private API explorer (disabled unless API_CONSOLE_SECRET_PATH is set; falls through identically to unknown paths for non-admins)
  registerApiExplorerRoutes(app, { auth, csrf, readRateLimit, writeRateLimit, redis });

  // SPA catch-all: React Router xử lý /login, /overview, /members, …
  // Tất cả routes không phải /api, /auth, /health hoặc /ready đều trả về index.html
  app.get(/^\/(?!api|auth|health|ready).*$/, (_req, res) => {
    const indexFile = path.join(publicDir, 'index.html');
    if (existsSync(indexFile)) {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.sendFile(indexFile);
    } else {
      res.status(503).send('Dashboard chưa được build. Chạy: pnpm build:ui');
    }
  });

  // CSRF validation for normal /api routes; large-body POSTs run auth + writeRateLimit + CSRF before 2-3MB parser
  app.use('/api', (req, res, next) => {
    if (isLargeBodyPost(req)) return next();
    return csrf.validate(req, res, next);
  });

  app.get('/api/csrf-token', auth.requireAuth, (req, res) => csrf.issueToken(req, res));

  registerSystemRoutes(app, {
    auth,
    readRateLimit,
    writeRateLimit,
    csrfValidate: csrf.validate,
    json2mb,
    configStore,
    redis,
    addAuditLog,
    getAuditActor,
    pushEventQueue,
    isValidHttpUrl,
    safeJsonParse,
    activeSseResponses,
    activeSseByUser,
  });

  registerConfigRoutes(app, {
    auth,
    readRateLimit,
    writeRateLimit,
    csrfValidate: csrf.validate,
    json3mb,
    requireGuildId,
    configStore,
    redis,
    addAuditLog,
    getAuditActor,
    pushEventQueue,
    sanitizeConfigForClient,
    snowflakePattern,
    isValidHttpUrl,
    safeJsonParse,
  });

  app.get('/api/state', auth.requireAuth, readRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      // Đọc thẳng từ stateStore (được inject vào createServer) qua Redis
      const [rankedUsers, ticketRaw] = await Promise.all([
        typeof stateStore.getRankedUserCount === 'function'
          ? stateStore.getRankedUserCount(req.guildId)
          : stateStore.getLeaderboard(req.guildId, 10000).then((lb) => lb.length),
        stateStore._useRedis
          ? stateStore._rGet(stateStore._k.ticketCounter(req.guildId))
          : Promise.resolve(null),
      ]);

      // Count warnings: không có index toàn guild → trả 0 (granular scheme không lưu index warnings)
      // Dashboard chỉ dùng để hiển thị số tổng — acceptable
      res.json({
        warnings: 0,
        rankedUsers: Number(rankedUsers) || 0,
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
              if (raws[j] != null) guildCacheMap.set(slice[j], safeJsonParse(raws[j], null));
            }
          }
        }
        const missingLifecycleIds = manageableIds.filter((id) => !guildCacheMap.get(id));
        for (let i = 0; i < missingLifecycleIds.length; i += CHUNK_SIZE) {
          const slice = missingLifecycleIds.slice(i, i + CHUNK_SIZE);
          const raws = await redis.mget(...slice.map((id) => GUILD_LIFECYCLE_KEY(id)));
          if (Array.isArray(raws)) {
            for (let j = 0; j < slice.length; j += 1) {
              if (raws[j] != null) {
                const parsed = typeof raws[j] === 'string' ? safeJsonParse(raws[j], null) : raws[j];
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
            : safeJsonParse(await redis.get(`guild_cache:${id}`), null);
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
            : await getGuildLifecycle(redis, id);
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
      const isConfigured = configuredSet.has(id);
      const isArchived = isConfigured ? Boolean(archivedMap.get(id)) : false;

      const inviteUrl = !isBotPresent
        ? buildBotInviteUrl({ clientId, guildId: id })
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
          const inviteUrl = !isBotPresent
            ? buildBotInviteUrl({ clientId, guildId })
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
        const inviteUrl = !isBotPresent
          ? buildBotInviteUrl({ clientId, guildId: id })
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

  // GET /api/my-role?guildId=xxx
  // Trả về role của user hiện tại trong guild — dùng cho PermissionGuard trên dashboard.
  // Tái dùng logic đã có sẵn: OAuth guilds cache → Redis fallback.
  // Không fetch member list bulk nên không hit rate limit.
  app.get('/api/my-role', auth.requireAuth, readRateLimit, requireGuildId, async (req, res) => {
    const userId  = req.session.user.id;
    const guildId = req.guildId;

    try {
      // 1. Check via OAuth guilds cache with TTL freshness verification
      let userGuilds = null;
      const cachedEntry = await guildService.getCachedGuilds(userId);
      if (cachedEntry && (Date.now() - Number(cachedEntry.fetchedAt ?? 0)) < 300_000) {
        userGuilds = cachedEntry.guilds;
      } else if (!req.session?.user?.dev && req.session?.user?.accessToken) {
        const refreshed = await guildService.fetchAndCacheUserGuilds(userId, req.session.user.accessToken);
        if (refreshed.status === 'unauthorized') {
          return res.status(401).json({ error: 'Unauthorized', loginUrl: '/auth/login' });
        }
        if (refreshed.status === 'ready') {
          userGuilds = refreshed.guilds;
        }
      }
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
        const meta = safeJsonParse(raw, null);
        if (meta?.ownerId === userId) return res.json({ role: 'owner' });
      }

      // User is not a verified member/owner of this guild
      return res.status(403).json({ error: 'Forbidden' });
    } catch (err) {
      console.error('[my-role] error:', err.message);
      res.status(500).json({ error: 'Không thể xác định quyền.' });
    }
  });

  registerAnalyticsRoutes(app, {
    auth,
    readRateLimit,
    requireGuildId,
    redis,
    stateStore,
  });

  registerGuildOperationsRoutes(app, {
    auth,
    readRateLimit,
    writeRateLimit,
    requireGuildId,
    configStore,
    redis,
    addAuditLog,
    getAuditActor,
    pushEventQueue,
    sanitizeConfigForClient,
    GUILD_CACHE_TTL_S,
    ALLOWED_COUNTER_TYPES,
    snowflakePattern,
  });

  // Central error handler — catches unhandled async errors in Express 5 routes
  app.use((err, req, res, _next) => {
    const statusCode = (typeof err?.status === 'number' && err.status >= 400 && err.status < 600)
      ? err.status
      : (typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600)
        ? err.statusCode
        : 500;
    const log = req.log || serverLogger;
    log.error('unhandled_error', {
      statusCode,
      path: req.path || req.originalUrl || '',
      error: err?.message ?? String(err),
    });
    if (!res.headersSent) {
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
    dashboardHeartbeatTimer = setInterval(writeDashboardHeartbeat, 300_000);
    dashboardHeartbeatTimer.unref();
    console.log('[heartbeat] Dashboard heartbeat started — writing every 300s');
  }

  return app;
}