import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

export const SCRUBBED_ENV_KEYS = Object.freeze([
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'STAGING_UPSTASH_REDIS_REST_URL',
  'STAGING_UPSTASH_REDIS_REST_TOKEN',
  'UPSTASH_EMAIL',
  'UPSTASH_API_KEY',
  'UPSTASH_REDIS_REGION',
  'UPTIMEROBOT_API_KEY',
  'DISCORD_TOKEN',
  'DISCORD_CLIENT_ID',
  'DISCORD_CLIENT_SECRET',
  'DISCORD_REDIRECT_URI',
  'DISCORD_API_BASE_URL',
  'DISCORD_PROXY_SECRET',
  'RIOT_API_KEY',
  'TFT_API_KEY',
  'ESPORTS_API_KEY',
  'CONFIG_ENCRYPTION_KEY',
  'CONFIG_ENCRYPTION_PREVIOUS_KEYS',
  'SESSION_SECRET',
  'ADMIN_USER_IDS',
  'API_CONSOLE_SECRET_PATH',
  'BOT_HEALTH_URL',
  'LAVALINK_HOST',
  'LAVALINK_PORT',
  'LAVALINK_PASSWORD',
  'LAVALINK_SECURE',
  'LAVALINK_DIRECTORY_URLS',
  'KEEPALIVE_CHANNEL_ID',
  'BOT_STATUS_TEXT',
  'BOT_STATUS_TYPE',
  'BOT_STATUS_STREAM_URL',
  'ALLOW_DEV_AUTH',
  'DEV_USER_ID',
  'DEV_USERNAME',
  'ENABLE_AUTH_DIAG',
  'ANALYTICS_CACHE_TTL_MS',
  'TELEMETRY_FLUSH_INTERVAL_MS',
  'RENDER_GIT_COMMIT',
  'GIT_COMMIT',
]);

// Non-real placeholder env values for tests that opt in to fake defaults
export const TEST_FAKE_ENV = Object.freeze({
  NODE_ENV: 'test',
  SESSION_SECRET: 'test-only-fake-session-secret-not-real-32chars',
  CONFIG_ENCRYPTION_KEY: 'test-only-fake-config-key-not-real-32chars',
  DISCORD_CLIENT_ID: '000000000000000000',
  DISCORD_CLIENT_SECRET: 'test-only-fake-discord-client-secret',
  DISCORD_REDIRECT_URI: 'http://127.0.0.1/auth/callback',
  DISCORD_TOKEN: 'test-only-fake-discord-bot-token',
  UPSTASH_REDIS_REST_URL: 'http://127.0.0.1:1',
  UPSTASH_REDIS_REST_TOKEN: 'test-only-fake-upstash-token',
  RIOT_API_KEY: 'RGAPI-test-fake-00000000-0000-0000-0000-000000000000',
});

// Scrub any inherited production/external env vars and prevent dotenv/config from reading root .env
for (const key of SCRUBBED_ENV_KEYS) {
  delete process.env[key];
}
process.env.NODE_ENV = 'test';
process.env.DOTENV_CONFIG_PATH = '__nonexistent_test_env_file__';

const LOCALHOST_NAMES = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '::ffff:127.0.0.1',
  '0.0.0.0',
]);

export function isLocalhostHost(rawHost) {
  if (!rawHost) return false;
  const cleaned = String(rawHost).trim().toLowerCase().replace(/^\[|\]$/g, '');
  return LOCALHOST_NAMES.has(cleaned);
}

function sanitizeUrlTarget(rawUrl) {
  try {
    const u = new URL(String(rawUrl));
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return String(rawUrl).split('?')[0].slice(0, 120);
  }
}

function parseHttpArgs(input, defaultProtocol = 'http:') {
  if (typeof input === 'string' || input instanceof URL) {
    try {
      const u = new URL(String(input));
      return {
        hostname: u.hostname,
        protocol: u.protocol,
        target: `${u.protocol}//${u.host}${u.pathname}`,
        method: 'GET',
      };
    } catch {
      return {
        hostname: '',
        protocol: defaultProtocol,
        target: String(input).split('?')[0].slice(0, 120),
        method: 'GET',
      };
    }
  }
  if (input && typeof input === 'object') {
    const rawHost = input.hostname || (input.host ? String(input.host).replace(/:\d+$/, '') : '');
    const proto = input.protocol || defaultProtocol;
    const pathPart = String(input.path || '/').split('?')[0];
    const portPart = input.port ? `:${input.port}` : '';
    const displayHost = input.host || `${rawHost || 'localhost'}${portPart}`;
    return {
      hostname: rawHost || 'localhost',
      protocol: proto,
      target: `${proto}//${displayHost}${pathPart}`,
      method: String(input.method || 'GET').toUpperCase(),
    };
  }
  return { hostname: 'localhost', protocol: defaultProtocol, target: `${defaultProtocol}//localhost/`, method: 'GET' };
}

function createBlockedError(label, target) {
  const err = new Error(`[TEST_NETWORK_BLOCKED] ${label} ${target} is blocked in tests (localhost only)`);
  err.code = 'TEST_NETWORK_BLOCKED';
  return err;
}

const GUARD_SYMBOL = Symbol.for('discord_bot.test_net_guard');

if (!globalThis[GUARD_SYMBOL]) {
  globalThis[GUARD_SYMBOL] = true;

  // 1. Guard globalThis.fetch (preserves vi.spyOn / reassignment compatibility)
  const originalFetch = globalThis.fetch?.bind(globalThis);
  if (typeof originalFetch === 'function') {
    globalThis.fetch = function guardedFetch(input, init) {
      let rawUrl = '';
      let method = 'GET';
      if (typeof input === 'string' || input instanceof URL) {
        rawUrl = String(input);
        if (init?.method) method = String(init.method).toUpperCase();
      } else if (input && typeof input === 'object' && 'url' in input) {
        rawUrl = String(input.url);
        method = String(init?.method || input.method || 'GET').toUpperCase();
      }
      let hostname = '';
      try {
        hostname = new URL(rawUrl).hostname;
      } catch {
        hostname = '';
      }
      if (!isLocalhostHost(hostname)) {
        return Promise.reject(createBlockedError(`fetch ${method}`, sanitizeUrlTarget(rawUrl)));
      }
      return originalFetch(input, init);
    };
  }

  // 2. Guard http.request / http.get / https.request / https.get
  const wrapNodeHttpFn = (origFn, defaultProtocol, fnName) =>
    function guardedNodeHttp(input, ...rest) {
      const info = parseHttpArgs(input, defaultProtocol);
      const maybeOpts = rest[0] && typeof rest[0] === 'object' ? rest[0] : null;
      const method = maybeOpts?.method ? String(maybeOpts.method).toUpperCase() : info.method;
      if (!isLocalhostHost(info.hostname)) {
        throw createBlockedError(`${fnName} ${method}`, info.target);
      }
      return origFn.call(this, input, ...rest);
    };

  http.request = wrapNodeHttpFn(http.request, 'http:', 'http.request');
  http.get = wrapNodeHttpFn(http.get, 'http:', 'http.get');
  https.request = wrapNodeHttpFn(https.request, 'https:', 'https.request');
  https.get = wrapNodeHttpFn(https.get, 'https:', 'https.get');

  // 3. Guard net.Socket.prototype.connect (allow IPC pipes and localhost)
  const originalSocketConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedSocketConnect(...args) {
    let options = args[0];
    if (Array.isArray(options)) {
      options = options[0];
    }
    if (typeof options === 'string') {
      // Named pipe / Unix domain socket path (non-numeric)
      if (!/^\d+$/.test(options)) {
        return originalSocketConnect.apply(this, args);
      }
      // Numeric port string implies localhost
      return originalSocketConnect.apply(this, args);
    }
    if (typeof options === 'number') {
      const maybeHost = typeof args[1] === 'string' ? args[1] : '127.0.0.1';
      if (!isLocalhostHost(maybeHost)) {
        throw createBlockedError('socket connect', `${maybeHost}:${options}`);
      }
      return originalSocketConnect.apply(this, args);
    }
    if (options && typeof options === 'object') {
      if (typeof options.path === 'string') {
        return originalSocketConnect.apply(this, args);
      }
      const host = options.host || options.hostname || '127.0.0.1';
      const port = options.port ?? '';
      if (!isLocalhostHost(host)) {
        throw createBlockedError('socket connect', `${host}:${port}`);
      }
    }
    return originalSocketConnect.apply(this, args);
  };

  // 4. Guard tls.connect
  const originalTlsConnect = tls.connect;
  tls.connect = function guardedTlsConnect(...args) {
    const first = args[0];
    if (typeof first === 'number') {
      const maybeHost = typeof args[1] === 'string' ? args[1] : '127.0.0.1';
      if (!isLocalhostHost(maybeHost)) {
        throw createBlockedError('tls.connect', `${maybeHost}:${first}`);
      }
      return originalTlsConnect.apply(this, args);
    }
    if (first && typeof first === 'object') {
      if (typeof first.path === 'string' || first.socket) {
        return originalTlsConnect.apply(this, args);
      }
      const host = first.host || first.hostname || first.servername || '127.0.0.1';
      const port = first.port ?? '';
      if (!isLocalhostHost(host)) {
        throw createBlockedError('tls.connect', `${host}:${port}`);
      }
    }
    return originalTlsConnect.apply(this, args);
  };
}
