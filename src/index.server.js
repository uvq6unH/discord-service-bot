/**
 * index.server.js — Dashboard process entry point
 *
 * Chạy RIÊNG BIỆT với bot (index.bot.js).
 * Express + OAuth. Không import Discord.js Client.
 * Giao tiếp read-only với Redis (ConfigStore + StateStore).
 *
 * Start:  node src/index.server.js
 */

import 'dotenv/config';

import { ConfigStore }            from './configStore.js';
import { StateStore }             from './stateStore.js';
import { createServer }           from './server.js';
import { validateServerEnvironment } from './env.js';
import { createUpstashFromEnv }       from './upstash.js';
import { createLogger }               from './logger.js';

const log = createLogger('server-boot');

// ── Validate ──────────────────────────────────────────────────────────────────
try {
  validateServerEnvironment();
} catch (error) {
  console.error(error.message);
  console.error('Copy .env.example to .env, hoặc set biến môi trường trên host.');
  process.exit(1);
}

const port      = Number(process.env.PORT ?? 10001);
const configPath = process.env.CONFIG_PATH ?? './data/configs.json';
const statePath  = process.env.STATE_PATH  ?? './data/state.json';

// ── Global error guards ───────────────────────────────────────────────────────
process.on('unhandledRejection', (reason) => {
  log.error('unhandled_rejection', { error: reason });
});

process.on('uncaughtException', (error) => {
  log.error('uncaught_exception', { error });
  setTimeout(() => process.exit(1), 500);
});

// ── Boot ──────────────────────────────────────────────────────────────────────

// Dashboard chạy độc lập hoàn toàn (Split Mode) — giao tiếp bot qua Redis & event_queue.
const sharedRedis = createUpstashFromEnv();
const configStore = new ConfigStore(configPath, sharedRedis);
const stateStore  = new StateStore(statePath, { redis: sharedRedis });

const app = createServer({
  configStore,
  stateStore,
  redis: sharedRedis,
});

const httpServer = app.listen(port, '0.0.0.0', () => {
  log.info('listening', { host: '0.0.0.0', port });
});

// ── Graceful shutdown ─────────────────────────────────────────────────────────
let isShuttingDown = false;

async function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  app.locals?.markShuttingDown?.();
  log.info('shutdown_started', { signal });
  const forceExitTimer = setTimeout(() => {
    log.warn('shutdown_force_timeout');
    process.exit(1);
  }, 10_000);
  forceExitTimer.unref?.();

  try {
    app.locals?.stopBackgroundTasks?.();
  } catch (err) {
    log.error('shutdown_background_error', { error: err });
  }

  try {
    httpServer.closeIdleConnections?.();
    await new Promise((resolve) => httpServer.close(() => resolve()));
    log.info('shutdown_http_closed');
  } catch (err) {
    log.error('shutdown_http_error', { error: err });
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
