import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import fs from 'node:fs/promises';
import path from 'node:path';
import React from '../dashboard/node_modules/react/index.js';
import { renderToStaticMarkup } from '../dashboard/node_modules/react-dom/server.js';

import { createRateLimiter } from '../src/rateLimit.js';
import { createGuildService } from '../src/guildService.js';
import { StateStore } from '../src/stateStore.js';
import { createServer } from '../src/server.js';
import { defaultConfig } from '../src/configDefaults.js';
import { buildControlPanel } from '../src/bot/tempVoice.js';
import { handleEsports } from '../src/bot/commands/handlers/esports.js';
import { handleGeneral } from '../src/bot/commands/handlers/general.js';
import PermissionGuard from '../dashboard/src/domains/core/components/PermissionGuard.jsx';
import CommandConfigRow from '../dashboard/src/shared/components/CommandConfigRow.jsx';
import { LanguageProvider } from '../dashboard/src/shared/context/LanguageContext.jsx';
import { NAVIGATION_SCHEMA } from '../dashboard/src/shared/navigation/navigation.config.ts';
import { translations } from '../dashboard/src/shared/i18n/translations.js';

function createMockRedis(initial = {}) {
  const store = new Map(Object.entries(initial));
  const lists = new Map();
  const sets = new Map();
  const hashes = new Map();

  const redis = {
    store,
    lists,
    sets,
    hashes,
    get: vi.fn(async (k) => store.get(k) ?? null),
    set: vi.fn(async (k, v, ...args) => {
      if (args.includes('NX') && store.has(k)) return null;
      store.set(k, typeof v === 'string' ? v : JSON.stringify(v));
      return 'OK';
    }),
    del: vi.fn(async (k) => (store.delete(k) || hashes.delete(k) || lists.delete(k) ? 1 : 0)),
    incr: vi.fn(async (k) => {
      const next = (parseInt(store.get(k) || '0', 10) || 0) + 1;
      store.set(k, String(next));
      return next;
    }),
    expire: vi.fn(async () => 1),
    ttl: vi.fn(async () => 42),
    keys: vi.fn(async (pattern) => {
      const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
      return [...store.keys()].filter((k) => re.test(k));
    }),
    hset: vi.fn(async (k, ...pairs) => {
      if (!hashes.has(k)) hashes.set(k, new Map());
      for (let i = 0; i < pairs.length; i += 2) {
        hashes.get(k).set(String(pairs[i]), String(pairs[i + 1]));
      }
      return pairs.length / 2;
    }),
    hget: vi.fn(async (k, f) => hashes.get(k)?.get(String(f)) ?? null),
    hincrby: vi.fn(async (k, f, amt) => {
      if (!hashes.has(k)) hashes.set(k, new Map());
      const cur = parseInt(hashes.get(k).get(String(f)) || '0', 10) || 0;
      const next = cur + Number(amt);
      hashes.get(k).set(String(f), String(next));
      return next;
    }),
    hgetall: vi.fn(async (k) => {
      const h = hashes.get(k);
      if (!h) return [];
      const arr = [];
      for (const [f, v] of h.entries()) arr.push(f, v);
      return arr;
    }),
    sadd: vi.fn(async (k, ...members) => {
      if (!sets.has(k)) sets.set(k, new Set());
      for (const m of members) sets.get(k).add(String(m));
      return members.length;
    }),
    smembers: vi.fn(async (k) => [...(sets.get(k) || [])]),
    lpush: vi.fn(async (k, ...vals) => {
      if (!lists.has(k)) lists.set(k, []);
      lists.get(k).unshift(...vals);
      return lists.get(k).length;
    }),
    lrange: vi.fn(async (k, start, stop) => {
      const list = lists.get(k) || [];
      return list.slice(start, stop < 0 ? undefined : stop + 1);
    }),
    ltrim: vi.fn(async (k, start, stop) => {
      const list = lists.get(k) || [];
      lists.set(k, list.slice(start, stop + 1));
      return 'OK';
    }),
    dbsize: vi.fn(async () => store.size),
    eval: vi.fn(async (script, _numKeys, ...args) => {
      if (typeof script === 'string' && script.includes('INCR')) {
        const key = args[0];
        const next = (parseInt(store.get(key) || '0', 10) || 0) + 1;
        store.set(key, String(next));
        return next;
      }
      return 1;
    }),
    pipeline: vi.fn(async (cmds) => {
      const out = [];
      for (const cmd of cmds) {
        const op = String(cmd[0]).toUpperCase();
        if (op === 'HGETALL') {
          out.push({ result: await redis.hgetall(cmd[1]) });
        } else if (op === 'GET') {
          out.push({ result: await redis.get(cmd[1]) });
        } else if (op === 'LRANGE') {
          out.push({ result: await redis.lrange(cmd[1], Number(cmd[2]), Number(cmd[3])) });
        } else if (op === 'HINCRBY') {
          out.push({ result: await redis.hincrby(cmd[1], cmd[2], cmd[3]) });
        } else if (op === 'INCRBY') {
          const cur = parseInt(store.get(cmd[1]) || '0', 10) || 0;
          const next = cur + Number(cmd[2]);
          store.set(cmd[1], String(next));
          out.push({ result: next });
        } else if (op === 'LPUSH') {
          out.push({ result: await redis.lpush(cmd[1], ...cmd.slice(2)) });
        } else if (op === 'SADD') {
          out.push({ result: await redis.sadd(cmd[1], ...cmd.slice(2)) });
        } else if (op === 'SET') {
          out.push({ result: await redis.set(cmd[1], cmd[2]) });
        } else {
          out.push({ result: 'OK' });
        }
      }
      return out;
    }),
  };
  return redis;
}

describe('Phase 4 Coverage Expansion (P2-5, P3-1, P3-2)', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it('enforces Redis atomic rate limits with TTL Retry-After and falls back cleanly if Redis throws', async () => {
    const redis = createMockRedis();
    const middleware = createRateLimiter({ windowMs: 60_000, max: 2, keyPrefix: 'api', redis });
    const req = { ip: '10.0.0.1', session: { user: { id: 'u1' } } };

    const makeRes = () => {
      const res = {
        statusCode: 200,
        headers: {},
        body: null,
        set: (k, v) => { res.headers[k] = v; },
        setHeader: (k, v) => { res.headers[k] = v; },
        status: (code) => { res.statusCode = code; return res; },
        json: (payload) => { res.body = payload; return res; }
      };
      return res;
    };

    const next = vi.fn();
    await middleware(req, makeRes(), next);
    await middleware(req, makeRes(), next);
    expect(next).toHaveBeenCalledTimes(2);

    const blockedRes = makeRes();
    await middleware(req, blockedRes, next);
    expect(blockedRes.statusCode).toBe(429);
    expect(blockedRes.headers['Retry-After']).toBe('42');

    // Graceful memory fallback when Redis eval rejects
    redis.eval.mockRejectedValueOnce(new Error('Redis offline'));
    const fallbackRes = makeRes();
    await middleware({ ip: '10.0.0.2', session: {} }, fallbackRes, next);
    expect(next).toHaveBeenCalledTimes(3);
  });

  it('invalidates auth:guilds:<userId> in Redis via createGuildService.invalidateUserGuildsCache', async () => {
    const redis = createMockRedis({ 'auth:guilds:u99': JSON.stringify([{ id: 'g1' }]) });
    const svc = createGuildService(redis);
    await svc.invalidateUserGuildsCache('u99');
    expect(redis.del).toHaveBeenCalledWith('auth:guilds:u99');
    expect(redis.store.has('auth:guilds:u99')).toBe(false);
  });

  it('persists command telemetry, quiz scores, and duolingo stats in StateStore Redis mode', async () => {
    const redis = createMockRedis();
    const store = new StateStore(path.join(process.cwd(), 'data', 'unused-p4.json'), redis);

    await store.recordTelemetryEvent('g1', 'u1', 'ping', 'general');
    expect(redis.pipeline).toHaveBeenCalled();

    const newPts = await store.adjustQuizPoints('g1', 'u1', 100);
    expect(newPts).toBe(100);
    const lb = await store.getQuizLeaderboard('g1', 10);
    expect(lb[0]).toMatchObject({ userId: 'u1', points: 100 });

    await store.saveDuolingoStats('g1', 'u1', { xp: 50, streak: 3, lastActiveDate: '2026-12-06' });
    const stats = await store.getDuolingoStats('g1', 'u1', 420);
    expect(stats.xp).toBe(50);
  });

  it('serves /api/analytics, /api/keepalive-status, and guards /api/system/presence in server.js', async () => {
    process.env.ALLOW_DEV_AUTH = 'true';
    process.env.DEV_USER_ID = '99999999999999999';
    process.env.DEV_USERNAME = 'DevAdmin';
    process.env.ADMIN_USER_IDS = '99999999999999999';
    process.env.SESSION_SECRET = 'test-session-secret-that-is-over-32-chars!';
    process.env.KEEPALIVE_CHANNEL_ID = '555555555555555555';

    const redis = createMockRedis();
    await redis.lpush('events:hourly:123456789012345678', JSON.stringify({ hour: '2026-12-06T08:00:00Z', type: 'command', name: 'ping' }));

    const configStore = {
      getGuildConfig: vi.fn(async () => ({ ...defaultConfig })),
      updateGuildConfig: vi.fn(async (_id, patch) => ({ ...defaultConfig, ...patch })),
      listGuildConfigs: vi.fn(async () => ({})),
    };
    const stateStore = new StateStore(path.join(process.cwd(), 'data', 'unused-p4-srv.json'), redis);

    const app = createServer({
      configStore,
      stateStore,
      redis
    });

    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      const meRes = await fetch(`${baseUrl}/auth/me`);
      const cookie = meRes.headers.get('set-cookie')?.split(';')[0] || '';
      const csrfRes = await fetch(`${baseUrl}/api/csrf-token`, { headers: { cookie } });
      const { csrfToken } = await csrfRes.json();

      const keepRes = await fetch(`${baseUrl}/api/keepalive-status`, { headers: { cookie } });
      expect(keepRes.status).toBe(200);
      expect(await keepRes.json()).toMatchObject({ enabled: true, channelName: 'ID: 555555555555555555' });

      const analyticsRes = await fetch(`${baseUrl}/api/analytics?guildId=123456789012345678&range=7d`, { headers: { cookie } });
      expect(analyticsRes.status).toBe(200);
      const analyticsBody = await analyticsRes.json();
      expect(Array.isArray(analyticsBody.commandsChart)).toBe(true);
      expect(analyticsBody.activeHours).toHaveLength(24);
      expect(analyticsBody.summary).toBeDefined();

      // Missing CSRF token should be blocked
      const noCsrf = await fetch(`${baseUrl}/api/system/presence`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'test' })
      });
      expect(noCsrf.status).toBe(403);

      // With CSRF token & admin clearance -> enqueues presence command in Redis
      const presenceRes = await fetch(`${baseUrl}/api/system/presence`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': csrfToken },
        body: JSON.stringify({ text: 'Monitoring', type: 'WATCHING' })
      });
      expect(presenceRes.status).toBe(200);

      // CUSTOM ActivityType.Custom with Unicode emoji is accepted and stored
      const customPresenceRes = await fetch(`${baseUrl}/api/system/presence`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': csrfToken },
        body: JSON.stringify({ text: '✨ Drowning in Her Eyes.', type: 'CUSTOM', streamUrl: '' })
      });
      expect(customPresenceRes.status).toBe(200);
      expect(redis.store.get('config:global:bot_status_type')).toBe('CUSTOM');
      expect(redis.store.get('config:global:bot_status_text')).toBe('✨ Drowning in Her Eyes.');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('externalizes DASHBOARD_URL and BOT_BRAND_NAME cleanly across bot embeds/panels', async () => {
    const panelWithoutUrl = buildControlPanel('111', '222');
    expect(panelWithoutUrl.components[2].components).toHaveLength(1);

    process.env.DASHBOARD_URL = 'https://panel.example.com';
    process.env.BOT_BRAND_NAME = 'CustomBrand Bot';

    const panelWithUrl = buildControlPanel('111', '222');
    expect(panelWithUrl.components[2].components).toHaveLength(2);
    expect(panelWithUrl.components[2].components[1].data.url).toBe('https://panel.example.com');

    vi.spyOn(https, 'get').mockImplementation((_url, _options, cb) => {
      const req = new EventEmitter();
      req.setTimeout = vi.fn();
      req.destroy = vi.fn();
      queueMicrotask(() => {
        const res = new EventEmitter();
        res.statusCode = 200;
        cb(res);
        res.emit('data', JSON.stringify({ data: { schedule: { events: [] } } }));
        res.emit('end');
      });
      return req;
    });
    const esportsReplies = [];
    await handleEsports({ command: { name: 'esports' }, args: 'lck', isInteraction: false, reply: (p) => esportsReplies.push(p) });
    expect(esportsReplies[0].embeds[0].data.footer.text).toContain('CustomBrand Bot');

    const generalReplies = [];
    await handleGeneral({
      client: { user: { displayAvatarURL: () => null } },
      config: defaultConfig,
      command: { type: 'config', name: 'config', response: '' },
      args: '',
      guild: { name: 'Server', iconURL: () => null },
      reply: (p) => generalReplies.push(p),
      context: {}
    });
    expect(generalReplies[0].embeds[0].data.footer.text).toContain('CustomBrand Bot');
    expect(generalReplies[0].components[0].components[0].data.url).toBe('https://panel.example.com');
  });

  it('keeps emoji_champions.json free of plain-English placeholder tokens', async () => {
    const raw = await fs.readFile(path.join(process.cwd(), 'src', 'data', 'emoji_champions.json'), 'utf8');
    const data = JSON.parse(raw);
    const badEntries = [];
    for (const [champ, emojis] of Object.entries(data)) {
      for (const token of emojis) {
        if (/^[A-Za-z0-9 ]+$/.test(token)) {
          badEntries.push([champ, token]);
        }
      }
    }
    expect(badEntries).toEqual([]);
  });

  it('renders Dashboard PermissionGuard, CommandConfigRow, CSS domain classes, and complete en/vi i18n keys', async () => {
    const loadingHtml = renderToStaticMarkup(
      React.createElement(
        LanguageProvider,
        null,
        React.createElement(PermissionGuard, { role: null, loading: true }, React.createElement('span', null, 'Secret'))
      )
    );
    expect(loadingHtml).toContain('VERIFYING SECURITY CLEARANCE');
    expect(loadingHtml).not.toContain('ACCESS_DENIED');

    const deniedHtml = renderToStaticMarkup(
      React.createElement(
        LanguageProvider,
        null,
        React.createElement(PermissionGuard, { role: 'viewer', loading: false }, React.createElement('span', null, 'Secret'))
      )
    );
    expect(deniedHtml).toContain('ACCESS_DENIED');

    const allowedHtml = renderToStaticMarkup(
      React.createElement(
        LanguageProvider,
        null,
        React.createElement(PermissionGuard, { role: 'admin', loading: false }, React.createElement('span', null, 'Secret'))
      )
    );
    expect(allowedHtml).toContain('Secret');

    const rowHtml = renderToStaticMarkup(
      React.createElement(
        LanguageProvider,
        null,
        React.createElement(CommandConfigRow, {
          cmd: { name: 'ping', type: 'ping', description: 'Check latency', enabled: true, allowedRoles: [] },
          roles: [],
          onUpdate: () => {}
        })
      )
    );
    expect(rowHtml).toContain('/ping');
    expect(rowHtml).toContain('(ping)');

    const css = await fs.readFile(path.join(process.cwd(), 'dashboard', 'src', 'design', 'index.css'), 'utf8');
    for (const domain of NAVIGATION_SCHEMA) {
      expect(css).toContain(`.domain-${domain.id}`);
    }
    expect(css).toContain('@keyframes spin');
    expect(css).toContain('.loader-spin');
    expect(css).toContain('.hover-accent');

    expect(Object.keys(translations.en).length).toBeGreaterThan(250);
    expect(Object.keys(translations.vi).length).toBeGreaterThan(250);
  });
});
