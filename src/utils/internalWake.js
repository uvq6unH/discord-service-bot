import crypto from 'node:crypto';

export const WAKE_PATH = '/internal/wake';
export const WAKE_MAX_SKEW_MS = 30_000;
export const WAKE_DERIVE_CONTEXT = 'discord-bot:internal-wake:v1';

/**
 * Derive a dedicated HMAC key for Dashboard -> Bot wake-up calls.
 * Never transmits CONFIG_ENCRYPTION_KEY or DISCORD_PROXY_SECRET over the network.
 */
export function deriveWakeKey(env = process.env) {
  const master = String(env?.CONFIG_ENCRYPTION_KEY || env?.DISCORD_PROXY_SECRET || '').trim();
  if (!master) return null;
  return crypto.createHmac('sha256', master).update(WAKE_DERIVE_CONTEXT).digest();
}

export function computeWakeSignature(wakeKey, ts) {
  return crypto
    .createHmac('sha256', wakeKey)
    .update(`${ts}:POST:${WAKE_PATH}`)
    .digest('hex');
}

export function signWakeRequest(ts = Date.now(), env = process.env) {
  const wakeKey = deriveWakeKey(env);
  if (!wakeKey) return null;
  const tsStr = String(ts);
  return {
    'x-wake-ts': tsStr,
    'x-wake-sig': computeWakeSignature(wakeKey, tsStr),
  };
}

export function verifyWakeRequest(tsHeader, sigHeader, env = process.env, now = Date.now()) {
  const wakeKey = deriveWakeKey(env);
  if (!wakeKey) {
    return { ok: false, status: 503, error: 'Wake key not configured' };
  }
  const tsStr = String(tsHeader ?? '').trim();
  const sigStr = String(sigHeader ?? '').trim();
  if (!tsStr || !sigStr || !/^\d+$/.test(tsStr) || !/^[0-9a-f]{64}$/i.test(sigStr)) {
    return { ok: false, status: 401, error: 'Missing or malformed wake signature' };
  }
  const ts = Number(tsStr);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > WAKE_MAX_SKEW_MS) {
    return { ok: false, status: 401, error: 'Expired wake timestamp' };
  }
  const expected = Buffer.from(computeWakeSignature(wakeKey, tsStr), 'hex');
  const provided = Buffer.from(sigStr, 'hex');
  if (expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) {
    return { ok: false, status: 401, error: 'Invalid wake signature' };
  }
  return { ok: true, status: 200 };
}

/**
 * Fire-and-forget HTTP wake signal from Dashboard -> Bot after enqueueing a job.
 * Never throws and adds 0 Redis commands.
 */
export function notifyBotWake(env = process.env, fetchImpl = globalThis.fetch) {
  const baseRaw = String(env?.BOT_HEALTH_URL ?? '').trim().replace(/\/+$/, '');
  if (!baseRaw || typeof fetchImpl !== 'function') return Promise.resolve(false);
  let targetUrl;
  try {
    const parsed = new URL(`${baseRaw}${WAKE_PATH}`);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return Promise.resolve(false);
    targetUrl = parsed.toString();
  } catch {
    return Promise.resolve(false);
  }

  const headers = signWakeRequest(Date.now(), env);
  if (!headers) return Promise.resolve(false);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1_500);
  timer.unref?.();

  return Promise.resolve()
    .then(() => fetchImpl(targetUrl, {
      method: 'POST',
      headers,
      signal: ctrl.signal,
    }))
    .then((res) => Boolean(res?.ok))
    .catch(() => false)
    .finally(() => clearTimeout(timer));
}

/**
 * Shared HTTP request handler for Bot service (/health, /ready, and HMAC-protected POST /internal/wake).
 */
export function createBotHealthRequestHandler({ botClient, sharedRedis, isShuttingDown = () => false, env = process.env }) {
  return async (req, res) => {
    const reqUrl = String(req.url || '/');
    const reqPath = reqUrl.split('?')[0];

    // Allow POST strictly on /internal/wake only
    if (req.method === 'POST' && reqPath === WAKE_PATH) {
      const verdict = verifyWakeRequest(req.headers?.['x-wake-ts'], req.headers?.['x-wake-sig'], env);
      if (!verdict.ok) {
        res.writeHead(verdict.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: verdict.error }));
        return;
      }
      botClient?.wakeEventQueue?.();
      botClient?.wakeBirthdayWorker?.();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }

    const isHealth = reqPath.startsWith('/health');
    const isReady = reqPath.startsWith('/ready');
    if (env.NODE_ENV === 'production' && !isHealth && !isReady) {
      res.writeHead(404).end();
      return;
    }

    if (isReady) {
      const botReady = typeof botClient?.isReady === 'function'
        ? Boolean(botClient.isReady())
        : Boolean(botClient?.user);
      let redisStatus = 'disabled';
      let redisOk = true;
      if (sharedRedis) {
        try {
          if (typeof sharedRedis.ping === 'function') {
            await sharedRedis.ping();
          } else {
            await sharedRedis.get('heartbeat:bot');
          }
          redisStatus = 'ok';
        } catch {
          redisOk = false;
          redisStatus = 'error';
        }
      }
      const shuttingDown = Boolean(typeof isShuttingDown === 'function' ? isShuttingDown() : isShuttingDown);
      const ready = !shuttingDown && botReady && redisOk;
      res.writeHead(ready ? 200 : 503, { 'Content-Type': 'application/json' });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.end(JSON.stringify({ status: ready ? 'ready' : 'not_ready', botReady, shuttingDown, redis: redisStatus }));
      return;
    }

    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end();
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      bot: botClient?.user?.tag ?? null,
      guilds: botClient?.guilds?.cache?.size ?? 0,
      uptime: Math.floor(process.uptime()),
    }));
  };
}
