/**
 * analyticsRoutes.js — Telemetry analytics & audit-log read routes.
 */

import { safeJsonParse } from '../safeJson.js';

const ANALYTICS_CACHE_MAX_ENTRIES = 500;
export const ANALYTICS_DEFAULT_CACHE_TTL_MS = 300_000;
const analyticsCacheByRedis = new WeakMap();
const analyticsInFlightByRedis = new WeakMap();

function getScopedMap(weakMap, keyObj) {
  let map = weakMap.get(keyObj);
  if (!map) {
    map = new Map();
    weakMap.set(keyObj, map);
  }
  return map;
}

function resolveAnalyticsCacheTtlMs(range, options = {}) {
  if (options.cacheTtlMs !== undefined) {
    return Math.max(0, Number(options.cacheTtlMs) || 0);
  }
  if (process.env.ANALYTICS_CACHE_TTL_MS !== undefined) {
    return Math.max(0, Number(process.env.ANALYTICS_CACHE_TTL_MS) || 0);
  }
  if (process.env.NODE_ENV === 'test') {
    return 0;
  }
  return ANALYTICS_DEFAULT_CACHE_TTL_MS;
}

function setBoundedCache(map, key, value) {
  if (map.size >= ANALYTICS_CACHE_MAX_ENTRIES && !map.has(key)) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, value);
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

export function computePercentDelta(current, previous) {
  const curr = Number(current) || 0;
  const prev = Number(previous) || 0;
  if (prev <= 0) {
    return curr > 0 ? 100 : 0;
  }
  return Number((((curr - prev) / prev) * 100).toFixed(1));
}

export async function fetchAnalytics(guildId, range, redis, stateStore, options = {}) {
  const days = range === '90d' ? 90 : range === '30d' ? 30 : 7;
  const cacheTtlMs = resolveAnalyticsCacheTtlMs(range, options);
  const canCache = Boolean(redis && typeof redis === 'object' && cacheTtlMs > 0);
  const cacheKey = `${guildId}:${range}`;

  if (canCache) {
    const cacheMap = getScopedMap(analyticsCacheByRedis, redis);
    const hit = cacheMap.get(cacheKey);
    if (hit && Date.now() < hit.expiresAt) {
      return hit.data;
    }
    const inFlightMap = getScopedMap(analyticsInFlightByRedis, redis);
    if (inFlightMap.has(cacheKey)) {
      return inFlightMap.get(cacheKey);
    }
    const runPromise = fetchAnalyticsUncached(guildId, range, days, redis, stateStore)
      .then((data) => {
        setBoundedCache(cacheMap, cacheKey, { data, expiresAt: Date.now() + cacheTtlMs });
        return data;
      })
      .finally(() => {
        inFlightMap.delete(cacheKey);
      });
    inFlightMap.set(cacheKey, runPromise);
    return runPromise;
  }

  return fetchAnalyticsUncached(guildId, range, days, redis, stateStore);
}

async function fetchAnalyticsUncached(guildId, range, days, redis, stateStore) {
  const now = new Date();

  const dates = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now);
    d.setUTCDate(now.getUTCDate() - i);
    dates.push(d.toISOString().slice(0, 10)); // YYYY-MM-DD
  }

  const prevDates = [];
  for (let i = days * 2 - 1; i >= days; i--) {
    const d = new Date(now);
    d.setUTCDate(now.getUTCDate() - i);
    prevDates.push(d.toISOString().slice(0, 10)); // YYYY-MM-DD
  }

  let auditLogsCount = 0;
  if (stateStore?.getAuditLogs) {
    try {
      const logs = await stateStore.getAuditLogs(guildId, 100);
      auditLogsCount = Array.isArray(logs) ? logs.length : 0;
    } catch { /* non-fatal */ }
  }

  let totalCommands = 0;
  let totalEconomy = 0;
  let dailyMod = 0;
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
      for (const dStr of prevDates) {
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
        dailyMod += modCount;

        if (dailyUsers > 0) {
          activeUsersSum += dailyUsers;
          activeUsersDaysCount++;
        }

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

      let prevCommands = 0;
      let prevEconomy = 0;
      let prevMod = 0;
      let prevUsersSum = 0;
      let prevUsersDaysCount = 0;

      if (results.length >= days * 4 + 1) {
        const prevOffset = days * 2;
        for (let i = 0; i < prevDates.length; i++) {
          const prevDaily = parseHgetallResult(unwrapPipelineEntry(results[prevOffset + i * 2]));
          const prevUsersRaw = unwrapPipelineEntry(results[prevOffset + i * 2 + 1]);
          const prevUsers = parseInt(prevUsersRaw ?? '0', 10) || 0;

          prevCommands += parseInt(prevDaily.commands ?? '0', 10) || 0;
          prevEconomy += parseInt(prevDaily.economy ?? '0', 10) || 0;
          prevMod += parseInt(prevDaily.moderation ?? '0', 10) || 0;

          if (prevUsers > 0) {
            prevUsersSum += prevUsers;
            prevUsersDaysCount++;
          }
        }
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

      const topCommandsArr = Object.entries(commandCountsMap)
        .map(([name, count]) => ({ name: name.startsWith('/') ? name : `/${name}`, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 6);

      const avgActiveUsers = activeUsersDaysCount > 0
        ? Math.round(activeUsersSum / activeUsersDaysCount)
        : 0;
      const prevAvgActiveUsers = prevUsersDaysCount > 0
        ? Math.round(prevUsersSum / prevUsersDaysCount)
        : 0;
      const totalMod = auditLogsCount + dailyMod;

      return {
        summary: {
          commandsExecuted: { value: totalCommands, delta: computePercentDelta(totalCommands, prevCommands) },
          activeUsers: { value: avgActiveUsers, delta: computePercentDelta(avgActiveUsers, prevAvgActiveUsers) },
          economyTransactions: { value: totalEconomy, delta: computePercentDelta(totalEconomy, prevEconomy) },
          moderationActions: { value: totalMod, delta: computePercentDelta(dailyMod, prevMod) }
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

export function registerAnalyticsRoutes(app, deps) {
  const {
    auth,
    readRateLimit,
    requireGuildId,
    redis,
    stateStore,
  } = deps;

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

  app.get('/api/guilds/:guildId/audit-logs', auth.requireAuth, readRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    const guildId = req.guildId;
    if (!redis) {
      return res.json({ logs: [] });
    }
    try {
      const rawLogs = await redis.lrange(`guild:${guildId}:audit_logs`, 0, 99);
      const logs = (rawLogs || []).map(item => safeJsonParse(item, null)).filter(Boolean);
      res.json({ logs });
    } catch {
      res.status(500).json({ error: 'Không thể đọc Audit Logs.' });
    }
  });
}
