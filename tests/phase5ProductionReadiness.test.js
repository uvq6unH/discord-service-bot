import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import React from '../dashboard/node_modules/react/index.js';
import { renderToStaticMarkup } from '../dashboard/node_modules/react-dom/server.js';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createServer } from '../src/server.js';
import { createBotHealthRequestHandler } from '../src/utils/internalWake.js';
import discordProxyWorker from '../cloudflare-worker/discord-proxy.js';
import { LanguageProvider } from '../dashboard/src/shared/context/LanguageContext.jsx';
import { isValidAppPath } from '../dashboard/src/app/router/routeUtils.js';
import UptimeRobotStatus from '../dashboard/src/domains/core/components/UptimeRobotStatus.jsx';
import UpstashMetrics from '../dashboard/src/domains/core/components/UpstashMetrics.jsx';

describe('Phase 5 Production Readiness & Honest Widgets', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('GET /ready reports 200 when Redis ping succeeds and 503 when Redis ping fails', async () => {
    const saved = {
      SESSION_SECRET: process.env.SESSION_SECRET,
      DISCORD_CLIENT_ID: process.env.DISCORD_CLIENT_ID,
      DISCORD_CLIENT_SECRET: process.env.DISCORD_CLIENT_SECRET,
      DISCORD_REDIRECT_URI: process.env.DISCORD_REDIRECT_URI,
    };
    process.env.SESSION_SECRET = 'phase5-test-session-secret-at-least-32-characters!';
    process.env.DISCORD_CLIENT_ID = '111111111111111111';
    process.env.DISCORD_CLIENT_SECRET = 'phase5_client_secret';
    process.env.DISCORD_REDIRECT_URI = 'http://localhost/auth/callback';
    const redis = {
      ping: vi.fn().mockResolvedValueOnce('PONG').mockRejectedValueOnce(new Error('redis down')),
      get: vi.fn(async () => null),
      set: vi.fn(async () => 'OK'),
      del: vi.fn(async () => 1),
      expire: vi.fn(async () => 1),
      incr: vi.fn(async () => 1),
    };
    const app = createServer({
      configStore: { listGuildIds: vi.fn(async () => []), getGuildConfig: vi.fn(async () => ({})), ready: Promise.resolve() },
      stateStore: { _useRedis: true },
      redis,
    });
    const server = app.listen(0);
    const { port } = server.address();
    try {
      const okRes = await fetch(`http://127.0.0.1:${port}/ready`);
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ status: 'ready', redis: 'ok' });

      const failRes = await fetch(`http://127.0.0.1:${port}/ready`);
      expect(failRes.status).toBe(503);
      expect(await failRes.json()).toEqual({ status: 'not_ready', redis: 'error' });

      app.locals.markShuttingDown();
      const drainRes = await fetch(`http://127.0.0.1:${port}/ready`);
      expect(drainRes.status).toBe(503);
      expect(await drainRes.json()).toEqual({ status: 'not_ready', reason: 'shutting_down', redis: 'unknown' });
    } finally {
      server.close();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('cloudflare-worker uses redirect: manual and rejects wrong-length or same-length mismatched secrets', async () => {
    const origFetch = global.fetch;
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const env = { PROXY_SECRET: 'exact_secret_1234' };
    try {
      const shortRes = await discordProxyWorker.fetch(
        new Request('https://proxy.workers.dev/api/v10/users/@me', { headers: { 'x-proxy-secret': 'short' } }),
        env
      );
      expect(shortRes.status).toBe(401);

      const sameLenRes = await discordProxyWorker.fetch(
        new Request('https://proxy.workers.dev/api/v10/users/@me', { headers: { 'x-proxy-secret': 'exact_secret_1235' } }),
        env
      );
      expect(sameLenRes.status).toBe(401);
      expect(global.fetch).not.toHaveBeenCalled();

      const okRes = await discordProxyWorker.fetch(
        new Request('https://proxy.workers.dev/api/v10/users/@me', { headers: { 'x-proxy-secret': env.PROXY_SECRET } }),
        env
      );
      expect(okRes.status).toBe(200);
      expect(global.fetch.mock.calls[0][1].redirect).toBe('manual');
    } finally {
      global.fetch = origFetch;
    }
  });

  it('Dockerfile targets node:22-alpine, excludes dashboard deps from runtime, and defines HEALTHCHECK + CMD', () => {
    const dockerfile = fs.readFileSync(path.join(process.cwd(), 'Dockerfile'), 'utf8');
    expect(dockerfile.match(/FROM node:22-alpine/g)?.length).toBeGreaterThanOrEqual(2);
    expect(dockerfile).not.toContain('node:20-alpine');
    expect(dockerfile).toContain('--filter discord-service-bot');
    expect(dockerfile).toContain('HEALTHCHECK');
    expect(dockerfile).toContain('CMD ["node", "src/index.server.js"]');
  });

  it('UptimeRobotStatus & UpstashMetrics show honest telemetry and router removes orphan /ai route', () => {
    const uptimeHtml = renderToStaticMarkup(
      React.createElement(LanguageProvider, null, React.createElement(UptimeRobotStatus, { uptimeRobot: [], botOnline: true }))
    );
    expect(uptimeHtml).not.toContain('discord-bot-sn8v.onrender.com');
    expect(uptimeHtml).not.toContain('HTTPS 200 OK');
    expect(uptimeHtml).toContain('NOT CONFIGURED');

    const upstashHtml = renderToStaticMarkup(
      React.createElement(
        LanguageProvider,
        null,
        React.createElement(UpstashMetrics, {
          redisConnected: true,
          commandsToday: 42,
          upstash: {
            commands: { formatted: '1,200 / 500k', percent: 0.24, writes: 400, reads: 800 },
            bandwidth: { formatted: '1 MB / 50 GB', percent: 0.01 },
            storage: { formatted: '100 KB / 256 MB', percent: 0.04 },
            cost: '$0.00',
            keys: 123,
            tier: 'Free',
            provider: 'AWS',
            region: 'us-east-1',
          },
        })
      )
    );
    expect(upstashHtml).not.toContain('~2,880 cmds/day');
    expect(upstashHtml).not.toContain('50,000');
    expect(upstashHtml).toContain('DISCORD COMMANDS TODAY');

    const routerSrc = fs.readFileSync(path.join(process.cwd(), 'dashboard/src/app/router/router.jsx'), 'utf8');
    expect(routerSrc).not.toContain('path="/ai"');
    expect(routerSrc).not.toContain('AiServicesPage');
    expect(isValidAppPath('/ai')).toBe(false);

    const lavalinkSrc = fs.readFileSync(path.join(process.cwd(), 'src/bot/music/lavalink.js'), 'utf8');
    expect(lavalinkSrc).not.toContain('youshallnotpass');

    const botEntrySrc = fs.readFileSync(path.join(process.cwd(), 'src/index.bot.js'), 'utf8');
    expect(botEntrySrc).toContain('createBotHealthRequestHandler');

    const stagingSrc = fs.readFileSync(path.join(process.cwd(), 'scripts/staging-redis-integration.mjs'), 'utf8');
    expect(stagingSrc).toContain('REGISTER_CONFIG_INDEX_LUA');
    expect(stagingSrc).toContain('levels:_zset_ready');
    expect(stagingSrc).toContain('restoreRedisBackupSnapshot');
    expect(stagingSrc).toContain('snapshot.keys');
    expect(stagingSrc).not.toContain('snapshot.data');
    expect(stagingSrc).toContain('restoreRes.restoredCount');
    expect(stagingSrc).not.toContain('restoreRes.restored >= 3');
  });

  it('createBotHealthRequestHandler (used by index.bot.js) reports /ready and /health states accurately', async () => {
    let shuttingDown = false;
    let botReady = true;
    const sharedRedis = {
      ping: vi.fn(async () => 'PONG'),
    };
    const botClient = {
      user: { tag: 'Bot#0001' },
      guilds: { cache: new Map([['g1', {}]]) },
      isReady: () => botReady,
    };

    const server = http.createServer(
      createBotHealthRequestHandler({
        botClient,
        sharedRedis,
        isShuttingDown: () => shuttingDown,
      })
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${server.address().port}`;

      // Healthy
      const okHealth = await fetch(`${base}/health`);
      expect(okHealth.status).toBe(200);
      expect(await okHealth.json()).toMatchObject({ status: 'ok', bot: 'Bot#0001', guilds: 1 });
      expect((await fetch(`${base}/health`, { method: 'POST' })).status).toBe(405);

      const okReady = await fetch(`${base}/ready`);
      expect(okReady.status).toBe(200);
      expect(await okReady.json()).toMatchObject({ status: 'ready', botReady: true, shuttingDown: false, redis: 'ok' });

      // Shutting down
      shuttingDown = true;
      const downReady = await fetch(`${base}/ready`);
      expect(downReady.status).toBe(503);
      expect(await downReady.json()).toMatchObject({ status: 'not_ready', shuttingDown: true });
      shuttingDown = false;

      // Bot not ready
      botReady = false;
      const notReady = await fetch(`${base}/ready`);
      expect(notReady.status).toBe(503);
      expect(await notReady.json()).toMatchObject({ status: 'not_ready', botReady: false });
      botReady = true;

      // Redis ping error
      sharedRedis.ping.mockRejectedValueOnce(new Error('redis down'));
      const redisErr = await fetch(`${base}/ready`);
      expect(redisErr.status).toBe(503);
      expect(await redisErr.json()).toMatchObject({ status: 'not_ready', redis: 'error' });
    } finally {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
    }
  });
});
