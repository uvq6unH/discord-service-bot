/**
 * systemRoutes.js — Bot/Dashboard health telemetry, Upstash/UptimeRobot metrics,
 * global bot presence controls, bot profile branding controls, live log streaming (SSE), and keepalive status.
 */

import crypto from 'node:crypto';
import express from 'express';
import {
  BOT_PROFILE_PRESETS,
  BOT_PROFILE_MAX_IMAGE_BYTES,
  getPublicBotProfilePresets,
  validateBotProfileImageDataUri,
} from '../bot/botProfile.js';

const SNOWFLAKE_RE = /^\d{17,20}$/;
const JOB_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
export const MAX_SSE_STREAMS_GLOBAL = 5;
export const MAX_SSE_STREAMS_PER_USER = 3;
export const SSE_LOGS_POLL_INTERVAL_MS = 15_000;

export function registerSystemRoutes(app, deps) {
  const {
    auth,
    readRateLimit,
    writeRateLimit,
    csrfValidate = (_req, _res, next) => next(),
    json2mb = express.json({ limit: '2mb' }),
    configStore,
    redis,
    addAuditLog,
    getAuditActor,
    pushEventQueue,
    isValidHttpUrl,
    safeJsonParse,
    activeSseResponses,
    activeSseByUser = new Map(),
  } = deps;

  let uptimeCache = { keyHash: null, monitors: null, fetchedAt: 0 };

  async function getUptimeRobotMonitors(apiKey) {
    try {
      const keyHash = crypto.createHash('sha256').update(String(apiKey || '')).digest('hex');
      if (uptimeCache.keyHash === keyHash && uptimeCache.monitors && Date.now() - uptimeCache.fetchedAt < 60_000) {
        return uptimeCache.monitors;
      }
      const keys = apiKey.split(',');
      const fetchPromises = keys.map(async (key, idx) => {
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
            signal: AbortSignal.timeout(5_000),
          });
          if (!res.ok) return [];
          const data = await res.json();
          if (data.stat === 'ok') {
            return data.monitors || [];
          }
          return [];
        } catch (err) {
          console.error(`Failed to fetch UptimeRobot monitor for key #${idx + 1}:`, err?.message || err);
          return [];
        }
      });
      const results = await Promise.all(fetchPromises);
      const flattened = results.flat();
      uptimeCache = { keyHash, monitors: flattened, fetchedAt: Date.now() };
      return flattened;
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
      const authHeader = Buffer.from(`${email.trim()}:${apiKey.trim()}`).toString('base64');
      let dbId = upstashDbCacheId;
      let dbInfo = null;

      if (!dbId) {
        const resDbs = await fetch('https://api.upstash.com/v2/redis/databases', {
          headers: { Authorization: `Basic ${authHeader}` },
        });
        if (resDbs.ok) {
          const dbs = await resDbs.json();
          if (Array.isArray(dbs) && dbs.length > 0) {
            const targetUrl = process.env.UPSTASH_REDIS_REST_URL || '';
            const found = dbs.find((d) => targetUrl.includes(d.endpoint)) || dbs[0];
            dbId = found.database_id || found.id;
            upstashDbCacheId = dbId;
            dbInfo = found;
          }
        }
      }

      if (!dbId) return null;

      if (!dbInfo) {
        const resDb = await fetch(`https://api.upstash.com/v2/redis/database/${dbId}`, {
          headers: { Authorization: `Basic ${authHeader}` },
        });
        if (resDb.ok) dbInfo = await resDb.json();
      }

      const resStats = await fetch(`https://api.upstash.com/v2/redis/stats/${dbId}`, {
        headers: { Authorization: `Basic ${authHeader}` },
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
          formatted: `${usedCmds >= 1000 ? Math.floor(usedCmds / 1000) + 'K' : usedCmds} / ${cmdLimitFormatted} per month`,
        },
        storage: {
          usedBytes,
          usedHuman: `${usedKb} KB`,
          limitMb: storageLimitMb,
          percent: Number(((usedBytes / storageLimit) * 100).toFixed(2)),
          formatted: `${usedKb} KB / ${storageLimitMb} MB`,
        },
        bandwidth: {
          usedHuman: dailyBwHuman,
          limitGb: bandwidthLimitGb,
          percent: 0,
          formatted: `${dailyBwHuman} / ${bandwidthLimitGb} GB`,
        },
        keys: dbInfo?.user_key_count ?? 45,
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

    let botHeartbeat = null;
    let dashboardHeartbeat = null;
    let stats = null;
    let redisConnected = false;
    let upstashMetrics = null;
    let dbText = null, dbType = null, dbStreamUrl = null;

    if (redis) {
      try {
        const [rawBot, rawDash, slashSynced, cacheRefresh, discordErrors, eventLen, rawDbsize, rawInfo, redisText, redisType, redisStreamUrl] = await Promise.all([
          redis.get('heartbeat:bot').catch(() => null),
          isBotAdmin ? redis.get('heartbeat:dashboard').catch(() => null) : Promise.resolve(null),
          redis.get('stats:slash_sync_processed').catch(() => null),
          redis.get('stats:guild_cache_refresh').catch(() => null),
          redis.get('stats:discord_errors').catch(() => null),
          typeof redis.llen === 'function' ? redis.llen('event_queue').catch(() => 0) : Promise.resolve(0),
          isBotAdmin && typeof redis.dbsize === 'function' ? redis.dbsize().catch(() => null) : Promise.resolve(null),
          isBotAdmin && typeof redis.info === 'function' ? redis.info().catch(() => null) : Promise.resolve(null),
          isBotAdmin ? redis.get('config:global:bot_status_text').catch(() => null) : Promise.resolve(null),
          isBotAdmin ? redis.get('config:global:bot_status_type').catch(() => null) : Promise.resolve(null),
          isBotAdmin ? redis.get('config:global:bot_status_stream_url').catch(() => null) : Promise.resolve(null),
        ]);
        const queueLen = eventLen || 0;
        redisConnected = true;
        dbText = redisText;
        dbType = redisType;
        dbStreamUrl = redisStreamUrl;
        if (rawBot) botHeartbeat = safeJsonParse(rawBot, null);
        if (rawDash) dashboardHeartbeat = safeJsonParse(rawDash, null);

        stats = {
          slashSyncProcessed: slashSynced ? parseInt(slashSynced, 10) : 0,
          guildCacheRefresh: cacheRefresh ? parseInt(cacheRefresh, 10) : 0,
          discordErrors: discordErrors ? parseInt(discordErrors, 10) : 0,
          slashQueueLength: queueLen ? parseInt(queueLen, 10) : 0,
          commandsToday: 0,
        };

        if (isBotAdmin && process.env.UPSTASH_EMAIL && process.env.UPSTASH_API_KEY) {
          const officialMetrics = await getUpstashOfficialStats(process.env.UPSTASH_EMAIL, process.env.UPSTASH_API_KEY);
          if (officialMetrics) {
            upstashMetrics = officialMetrics;
            redis.set('telemetry:cached_official_stats', JSON.stringify(officialMetrics)).catch(() => null);
          }
        }

        if (!upstashMetrics) {
          const cached = await redis.get('telemetry:cached_official_stats').catch(() => null);
          if (cached) {
            upstashMetrics = safeJsonParse(cached, null);
          }
        }

        if (upstashMetrics && typeof upstashMetrics.dailyCommands === 'number') {
          stats.commandsToday = upstashMetrics.dailyCommands;
        }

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
              formatted: `${totalCmds >= 1000 ? Math.floor(totalCmds / 1000) + 'K' : totalCmds} / 500k per month`,
            },
            storage: {
              usedBytes,
              usedHuman,
              limitMb: 256,
              percent: Number(((usedBytes / storageLimit) * 100).toFixed(2)),
              formatted: `${usedHuman} / 256 MB`,
            },
            bandwidth: {
              usedHuman: '0 B',
              limitGb: 50,
              percent: 0,
              formatted: '0 B / 50 GB',
            },
            keys: rawDbsize ?? Number(infoMap.keys ?? 45),
          };
        }
      } catch { /* non-fatal — return partial status */ }
    }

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
        lavalink: null,
      });
    }

    res.json({
      isBotAdmin: true,
      botReady: botOnline,
      botUser: botHeartbeat?.tag ?? null,
      guildCount: botHeartbeat?.guilds ?? 0,
      configuredGuilds: guildIds.length,
      redisConnected,
      bot: botPayload,
      lavalink: heartbeatFresh ? (botHeartbeat?.lavalink ?? null) : null,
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
      stats,
      upstash: upstashMetrics,
      uptimeRobot: process.env.UPTIMEROBOT_API_KEY ? await getUptimeRobotMonitors(process.env.UPTIMEROBOT_API_KEY) : null,
      presence: {
        text: dbText ?? process.env.BOT_STATUS_TEXT ?? '/help | {guilds} servers',
        type: dbType ?? process.env.BOT_STATUS_TYPE ?? 'PLAYING',
        streamUrl: dbStreamUrl ?? process.env.BOT_STATUS_STREAM_URL ?? '',
      },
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

      const cleanText = text.trim().slice(0, 128);
      const cleanType = type.trim().toUpperCase();
      const cleanStreamUrl = typeof streamUrl === 'string' ? streamUrl.trim().slice(0, 200) : '';

      const validTypes = ['PLAYING', 'STREAMING', 'LISTENING', 'WATCHING', 'COMPETING', 'CUSTOM'];
      if (!validTypes.includes(cleanType)) {
        return res.status(400).json({ error: 'Invalid activity type. Supported types: PLAYING, STREAMING, LISTENING, WATCHING, COMPETING, CUSTOM.' });
      }
      if (cleanStreamUrl && !isValidHttpUrl(cleanStreamUrl)) {
        return res.status(400).json({ error: 'streamUrl must be a valid http/https URL.' });
      }

      let queued = false;
      if (redis) {
        await Promise.all([
          redis.set('config:global:bot_status_text', cleanText),
          redis.set('config:global:bot_status_type', cleanType),
          redis.set('config:global:bot_status_stream_url', cleanStreamUrl),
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
          details: { type: cleanType, textLength: cleanText.length, queued },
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

  app.get('/api/system/bot-profile/presets', auth.requireAuth, auth.requireBotAdmin, readRateLimit, async (_req, res) => {
    res.json({ presets: getPublicBotProfilePresets() });
  });

  app.post('/api/system/bot-profile', auth.requireAuth, auth.requireBotAdmin, writeRateLimit, csrfValidate, json2mb, async (req, res) => {
    try {
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        return res.status(400).json({ error: 'Request body must be a JSON object.' });
      }
      const {
        scope,
        guildId,
        presetId,
        usePresetAvatar,
        usePresetBanner,
        clearAvatar,
        clearBanner,
        avatarDataUri,
        bannerDataUri,
        bio,
        nick,
      } = req.body;

      if (scope !== 'global' && scope !== 'guild') {
        return res.status(400).json({ error: 'Invalid scope. Supported scopes: global, guild.' });
      }

      const cleanGuildId = scope === 'guild' ? String(guildId || '').trim() : null;
      if (scope === 'guild' && !SNOWFLAKE_RE.test(cleanGuildId)) {
        return res.status(400).json({ error: 'Valid Discord guildId is required when scope is guild.' });
      }

      let cleanPresetId = null;
      if (presetId !== undefined && presetId !== null && presetId !== '') {
        if (typeof presetId !== 'string' || !BOT_PROFILE_PRESETS[presetId.trim()]) {
          return res.status(400).json({ error: 'Unknown bot profile preset.' });
        }
        cleanPresetId = presetId.trim();
      }

      let cleanAvatarDataUri;
      if (avatarDataUri !== undefined && avatarDataUri !== null && avatarDataUri !== '') {
        const check = validateBotProfileImageDataUri(avatarDataUri, BOT_PROFILE_MAX_IMAGE_BYTES);
        if (!check.valid) return res.status(400).json({ error: `Avatar: ${check.error}` });
        cleanAvatarDataUri = check.dataUri;
      }

      let cleanBannerDataUri;
      if (bannerDataUri !== undefined && bannerDataUri !== null && bannerDataUri !== '') {
        const check = validateBotProfileImageDataUri(bannerDataUri, BOT_PROFILE_MAX_IMAGE_BYTES);
        if (!check.valid) return res.status(400).json({ error: `Banner: ${check.error}` });
        cleanBannerDataUri = check.dataUri;
      }

      let cleanBio;
      if (bio !== undefined && bio !== null) {
        if (typeof bio !== 'string') {
          return res.status(400).json({ error: 'bio must be a string.' });
        }
        cleanBio = bio.trim().slice(0, scope === 'global' ? 400 : 190);
      }

      let cleanNick;
      if (nick !== undefined) {
        if (scope !== 'guild') {
          return res.status(400).json({ error: 'nick is only supported when scope is guild.' });
        }
        if (nick === null) {
          cleanNick = null;
        } else if (typeof nick === 'string') {
          cleanNick = nick.trim().slice(0, 32);
        } else {
          return res.status(400).json({ error: 'nick must be a string or null.' });
        }
      }

      const willUsePresetAvatar = Boolean(cleanPresetId && usePresetAvatar !== false);
      const willUsePresetBanner = Boolean(cleanPresetId && usePresetBanner !== false);
      const hasChange = Boolean(
        clearAvatar
        || clearBanner
        || cleanAvatarDataUri
        || cleanBannerDataUri
        || willUsePresetAvatar
        || willUsePresetBanner
        || cleanBio !== undefined
        || cleanNick !== undefined
      );
      if (!hasChange) {
        return res.status(400).json({ error: 'No profile changes specified.' });
      }

      if (!redis) {
        return res.status(503).json({ error: 'Redis is required for Split-Mode bot profile updates.' });
      }

      const jobId = crypto.randomUUID();
      const jobPayload = {
        scope,
        ...(cleanGuildId ? { guildId: cleanGuildId } : {}),
        ...(cleanPresetId ? { presetId: cleanPresetId } : {}),
        usePresetAvatar: usePresetAvatar !== false,
        usePresetBanner: usePresetBanner !== false,
        ...(clearAvatar ? { clearAvatar: true } : {}),
        ...(clearBanner ? { clearBanner: true } : {}),
        ...(cleanAvatarDataUri ? { avatarDataUri: cleanAvatarDataUri } : {}),
        ...(cleanBannerDataUri ? { bannerDataUri: cleanBannerDataUri } : {}),
        ...(cleanBio !== undefined ? { bio: cleanBio } : {}),
        ...(cleanNick !== undefined ? { nick: cleanNick } : {}),
      };

      await redis.set(`bot_profile_job:${jobId}`, JSON.stringify(jobPayload), 'EX', 120);
      await pushEventQueue(redis, {
        type: 'update_bot_profile',
        jobId,
        requestedAt: new Date().toISOString(),
      });

      await addAuditLog(redis, cleanGuildId || 'system', {
        ...getAuditActor(req),
        action: 'UPDATE_BOT_PROFILE',
        details: {
          scope,
          guildId: cleanGuildId,
          presetId: cleanPresetId,
          hasAvatar: Boolean(cleanAvatarDataUri || willUsePresetAvatar),
          hasBanner: Boolean(cleanBannerDataUri || willUsePresetBanner),
          clearAvatar: Boolean(clearAvatar),
          clearBanner: Boolean(clearBanner),
          hasBio: cleanBio !== undefined,
          hasNick: cleanNick !== undefined,
          jobId,
        },
      });

      res.status(202).json({ success: true, queued: true, jobId });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/system/bot-profile/jobs/:jobId', auth.requireAuth, auth.requireBotAdmin, readRateLimit, async (req, res) => {
    try {
      const jobId = String(req.params.jobId || '').trim();
      if (!JOB_ID_RE.test(jobId)) {
        return res.status(400).json({ error: 'Invalid jobId.' });
      }
      if (!redis) {
        return res.status(503).json({ error: 'Redis is unavailable.' });
      }
      const raw = await redis.get(`bot_profile_result:${jobId}`);
      if (!raw) {
        return res.json({ status: 'pending' });
      }
      const parsed = safeJsonParse(raw, null);
      if (!parsed || typeof parsed !== 'object') {
        return res.json({ status: 'pending' });
      }
      return res.json(parsed);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/system/logs', auth.requireAuth, auth.requireBotAdmin, readRateLimit, async (_req, res) => {
    try {
      const { getLiveLogs } = await import('../bot/logging.js');
      const logs = await getLiveLogs(redis);
      res.json({ logs });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/system/logs/stream', auth.requireAuth, auth.requireBotAdmin, readRateLimit, async (req, res) => {
    const userId = String(req.session?.user?.id ?? req.user?.id ?? '');

    if (activeSseResponses.size >= MAX_SSE_STREAMS_GLOBAL) {
      return res.status(429).json({
        error: 'Đã đạt giới hạn kết nối log stream toàn hệ thống.',
        code: 'SSE_SERVER_LIMIT',
      });
    }

    let userSet = activeSseByUser.get(userId);
    if ((userSet?.size ?? 0) >= MAX_SSE_STREAMS_PER_USER) {
      return res.status(429).json({
        error: 'Bạn đã mở tối đa số kết nối log stream cho phép.',
        code: 'SSE_USER_LIMIT',
      });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    let pollTimer = null;
    let sseHeartbeatTimer = null;
    let unsubscribe = () => {};

    if (!userSet) {
      userSet = new Set();
      activeSseByUser.set(userId, userSet);
    }
    activeSseResponses.add(res);
    userSet.add(res);

    const cleanupStream = () => {
      if (closed) return;
      closed = true;
      unsubscribe();
      unsubscribe = () => {};
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (sseHeartbeatTimer) {
        clearInterval(sseHeartbeatTimer);
        sseHeartbeatTimer = null;
      }
      activeSseResponses.delete(res);
      const currentUserSet = activeSseByUser.get(userId);
      if (currentUserSet) {
        currentUserSet.delete(res);
        if (currentUserSet.size === 0) {
          activeSseByUser.delete(userId);
        }
      }
    };

    // Register close handlers BEFORE any await to prevent leaked streams/timers on early disconnect
    req.on('close', cleanupStream);
    res.on('close', cleanupStream);

    try {
      const { getLiveLogs, subscribeLiveLogs } = await import('../bot/logging.js');
      if (closed || res.writableEnded || res.destroyed) {
        cleanupStream();
        return;
      }

      const initialLogs = await getLiveLogs(redis);
      if (closed || res.writableEnded || res.destroyed) {
        cleanupStream();
        return;
      }

      const seenIds = new Set(initialLogs.map((item) => item?.id).filter(Boolean));
      const emitLog = (logItem) => {
        if (!logItem || closed || res.writableEnded || res.destroyed) return;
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

      const sseHeartbeatMs = Math.max(50, Number(app.locals.sseHeartbeatMs) || 25_000);
      sseHeartbeatTimer = setInterval(() => {
        if (closed || res.writableEnded || res.destroyed) {
          cleanupStream();
          return;
        }
        res.write(': heartbeat\n\n');
      }, sseHeartbeatMs);
      sseHeartbeatTimer.unref?.();

      if (redis && typeof redis.lrange === 'function') {
        const sseLogsPollMs = Math.max(50, Number(app.locals.sseLogsPollMs) || SSE_LOGS_POLL_INTERVAL_MS);
        pollTimer = setInterval(async () => {
          if (closed || res.writableEnded || res.destroyed) {
            cleanupStream();
            return;
          }
          try {
            const latest = await getLiveLogs(redis);
            if (closed || res.writableEnded || res.destroyed) {
              cleanupStream();
              return;
            }
            for (let i = latest.length - 1; i >= 0; i--) {
              emitLog(latest[i]);
            }
          } catch { /* non-fatal */ }
        }, sseLogsPollMs);
        pollTimer.unref?.();
      }
    } catch (err) {
      cleanupStream();
      if (!res.writableEnded && !res.destroyed) {
        res.write(`data: ${JSON.stringify({ type: 'error', error: err.message })}\n\n`);
        res.end();
      }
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
}
