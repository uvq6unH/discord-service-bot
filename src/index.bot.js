/**
 * index.bot.js — Bot process entry point (Render Web Service)
 *
 * Render Free yêu cầu bind HTTP port NGAY LẬP TỨC sau khi process start.
 * → HTTP server phải listen TRƯỚC khi login Discord.
 * → Sau khi login xong, /health trả về bot tag + guild count thực.
 *
 * Giao tiếp với dashboard qua Redis:
 *   Bot writes  → guild_cache, heartbeat:bot, stats:*
 *   Bot reads   → slash_sync_queue (consumer)
 *   Bot writes  → config:guild:* (qua configStore)
 *
 * Render: type = web, startCommand = node src/index.bot.js
 */

import 'dotenv/config';
import http from 'http';

// libsodium phải ready trước khi @discordjs/voice mã hoá audio
import sodium from 'libsodium-wrappers';
await sodium.ready;

import { ConfigStore } from './configStore.js';
import { StateStore } from './stateStore.js';
import { createBot } from './bot.js';
import { loginWithRetry } from './utils/loginWithRetry.js';
import { validateBotEnvironment } from './env.js';
import { createUpstashFromEnv } from './upstash.js';
import { cleanupQuizTempDir } from './bot/lolQuiz.js';
import { createLogger } from './logger.js';
import { WAKE_PATH, verifyWakeRequest } from './utils/internalWake.js';

const log = createLogger('bot-boot');

// ── Validate ─────────────────────────────────────────────────────────────────
try {
  validateBotEnvironment();
} catch (error) {
  console.error(error.message);
  console.error('Copy .env.example to .env, hoặc set biến môi trường trên host.');
  process.exit(1);
}

// ── Global error guards ───────────────────────────────────────────────────────
function isTransientWsCloseBeforeOpenError(error) {
  const msg = typeof error?.message === 'string' ? error.message : String(error ?? '');
  return msg.includes('WebSocket was closed before the connection was established');
}

process.on('unhandledRejection', (reason) => {
  log.error('unhandled_rejection', { error: reason });
});

process.on('uncaughtException', (error) => {
  if (isTransientWsCloseBeforeOpenError(error)) {
    log.warn('transient_ws_close_before_open', { error });
    return;
  }
  log.error('uncaught_exception', { error });
  setTimeout(() => process.exit(1), 500);
});

// ── Boot singletons ───────────────────────────────────────────────────────────
const configPath = process.env.CONFIG_PATH ?? './data/configs.json';
const statePath  = process.env.STATE_PATH  ?? './data/state.json';
const token      = process.env.DISCORD_TOKEN;
const botPort    = Number(process.env.PORT ?? 10000);

const sharedRedis = createUpstashFromEnv();
const configStore = new ConfigStore(configPath, sharedRedis);
const stateStore  = new StateStore(statePath, { redis: sharedRedis });
const botClient   = createBot(configStore, stateStore, sharedRedis);

// ── HTTP server — bind TRƯỚC khi login để Render detect port ngay ─────────────
// Render zero-downtime deploy scan port ngay sau process start.
// Nếu bind sau login (~4-5s) → Render không thấy port → deploy fail → SIGTERM.
//
// /health trả về bot status thực sau khi login xong.
// Trước khi login: bot: null, guilds: 0 — vẫn trả 200 để Render pass health check.
let isShuttingDown = false;

const healthServer = http.createServer(async (req, res) => {
  const reqUrl = String(req.url || '/');
  const reqPath = reqUrl.split('?')[0];

  // Allow POST strictly on /internal/wake only (HMAC-protected with derived key + timestamp)
  if (req.method === 'POST' && reqPath === WAKE_PATH) {
    const verdict = verifyWakeRequest(req.headers?.['x-wake-ts'], req.headers?.['x-wake-sig']);
    if (!verdict.ok) {
      res.writeHead(verdict.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: verdict.error }));
      return;
    }
    botClient?.wakeEventQueue?.();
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
  if (process.env.NODE_ENV === 'production' && !isHealth && !isReady) {
    res.writeHead(404).end();
    return;
  }
  if (isReady) {
    const botReady = Boolean(botClient?.isReady?.() || botClient?.user);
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
    const ready = !isShuttingDown && botReady && redisOk;
    res.writeHead(ready ? 200 : 503, { 'Content-Type': 'application/json' });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(JSON.stringify({ status: ready ? 'ready' : 'not_ready', botReady, shuttingDown: isShuttingDown, redis: redisStatus }));
    return;
  }
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    status: 'ok',
    bot:    botClient?.user?.tag   ?? null,
    guilds: botClient?.guilds?.cache?.size ?? 0,
    uptime: Math.floor(process.uptime()),
  }));
}).listen(botPort, '0.0.0.0', () => {
  console.log(`[bot:health] HTTP health server listening on 0.0.0.0:${botPort}`);
});

// ── Graceful shutdown ─────────────────────────────────────────────────────────
async function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  log.info('shutdown_started', { signal });
  const forceExitTimer = setTimeout(() => {
    log.warn('shutdown_force_timeout');
    process.exit(1);
  }, 10_000);
  forceExitTimer.unref?.();

  try {
    await botClient?.stopBackgroundWorkers?.();
    log.info('shutdown_workers_stopped');
  } catch (err) {
    log.error('shutdown_workers_error', { error: err });
  }

  try {
    await new Promise((resolve) => healthServer.close(() => resolve()));
    log.info('shutdown_health_closed');
  } catch (err) {
    log.error('shutdown_health_error', { error: err });
  }

  try {
    await botClient?.destroy();
    log.info('shutdown_discord_destroyed');
  } catch (err) {
    log.error('shutdown_discord_error', { error: err });
  }
  try {
    await Promise.allSettled([
      configStore?._saveQueue,
      stateStore?._saveQueue,
    ]);
  } catch { /* non-fatal */ }
  clearTimeout(forceExitTimer);
  process.exit(0);
}

process.on('SIGINT',  () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// ── Clean orphaned quiz temp PNGs before Discord login ──────────────────────
cleanupQuizTempDir(undefined, 0).catch(() => null);

// ── Login Discord — SAU khi HTTP server đã bind ───────────────────────────────
await loginWithRetry(botClient, token, { logPrefix: 'bot' });
