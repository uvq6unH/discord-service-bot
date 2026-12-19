import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Routes } from 'discord.js';
import {
  BOT_PROFILE_MAX_IMAGE_BYTES,
  getPublicBotProfilePresets,
  validateBotProfileImageDataUri,
  applyBotProfileUpdate,
} from '../src/bot/botProfile.js';
import { createServer } from '../src/server.js';
import { defaultConfig } from '../src/configDefaults.js';
import { startEventQueueWorker } from '../src/bot/eventQueueWorker.js';

function createMockRedis() {
  const store = new Map();
  const lists = new Map();

  return {
    store,
    lists,
    get: vi.fn(async (k) => store.get(k) ?? null),
    set: vi.fn(async (k, v) => {
      store.set(k, typeof v === 'string' ? v : JSON.stringify(v));
      return 'OK';
    }),
    del: vi.fn(async (k) => (store.delete(k) || lists.delete(k) ? 1 : 0)),
    incr: vi.fn(async (k) => {
      const next = (parseInt(store.get(k) || '0', 10) || 0) + 1;
      store.set(k, String(next));
      return next;
    }),
    expire: vi.fn(async () => 1),
    eval: vi.fn(async () => [1, 60_000]),
    rpush: vi.fn(async (k, val) => {
      const arr = lists.get(k) || [];
      arr.push(val);
      lists.set(k, arr);
      return arr.length;
    }),
    lpush: vi.fn(async (k, val) => {
      const arr = lists.get(k) || [];
      arr.unshift(val);
      lists.set(k, arr);
      return arr.length;
    }),
    lpop: vi.fn(async (k) => {
      const arr = lists.get(k) || [];
      const item = arr.shift() ?? null;
      lists.set(k, arr);
      return item;
    }),
    ltrim: vi.fn(async () => 'OK'),
    lrange: vi.fn(async (k, start, stop) => {
      const arr = lists.get(k) || [];
      return arr.slice(start, stop < 0 ? undefined : stop + 1);
    }),
    llen: vi.fn(async (k) => (lists.get(k) || []).length),
  };
}

describe('Bot Profile Studio (Assets, Discord REST Apply, Split-Mode Routes & Worker)', () => {
  const envBackup = {};
  const envKeys = ['ALLOW_DEV_AUTH', 'DEV_USER_ID', 'DEV_USERNAME', 'ADMIN_USER_IDS', 'SESSION_SECRET'];

  beforeEach(() => {
    for (const key of envKeys) {
      envBackup[key] = process.env[key];
    }
  });

  afterEach(() => {
    for (const key of envKeys) {
      if (envBackup[key] === undefined) delete process.env[key];
      else process.env[key] = envBackup[key];
    }
  });

  it('ships Cyber Tactical branding PNG files in both assets/branding and dashboard/public/branding', async () => {
    const requiredFiles = [
      path.join(process.cwd(), 'assets', 'branding', 'bot-avatar-cyber.png'),
      path.join(process.cwd(), 'assets', 'branding', 'bot-banner-cyber.png'),
      path.join(process.cwd(), 'dashboard', 'public', 'branding', 'bot-avatar-cyber.png'),
      path.join(process.cwd(), 'dashboard', 'public', 'branding', 'bot-banner-cyber.png'),
    ];
    for (const filePath of requiredFiles) {
      const stat = await fs.stat(filePath);
      expect(stat.isFile()).toBe(true);
      expect(stat.size).toBeGreaterThan(5_000);
    }
    const presets = getPublicBotProfilePresets();
    expect(presets.length).toBeGreaterThanOrEqual(1);
    expect(presets[0]).toMatchObject({
      id: 'cyber-tactical',
      avatarPreviewUrl: '/branding/bot-avatar-cyber.png',
      bannerPreviewUrl: '/branding/bot-banner-cyber.png',
    });
  });

  it('validates base64 image data URIs cleanly and enforces size limits', () => {
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    expect(validateBotProfileImageDataUri(tinyPng).valid).toBe(true);
    expect(validateBotProfileImageDataUri('https://example.com/a.png').valid).toBe(false);
    expect(validateBotProfileImageDataUri('data:image/svg+xml;base64,PHN2Zz4=').valid).toBe(false);

    const oversizedB64 = 'A'.repeat(Math.ceil(((BOT_PROFILE_MAX_IMAGE_BYTES + 1024) * 4) / 3));
    expect(validateBotProfileImageDataUri(`data:image/png;base64,${oversizedB64}`).valid).toBe(false);
  });

  it('applies global preset & per-guild overrides via applyBotProfileUpdate', async () => {
    const patchMock = vi.fn(async () => ({}));
    const mockClient = { rest: { patch: patchMock } };

    const globalResult = await applyBotProfileUpdate(mockClient, {
      scope: 'global',
      presetId: 'cyber-tactical',
      usePresetAvatar: true,
      usePresetBanner: true,
      bio: 'Mission Control Bot Bio',
    });

    expect(globalResult.scope).toBe('global');
    expect(globalResult.appliedFields).toEqual(['avatar', 'banner', 'description']);
    expect(patchMock).toHaveBeenNthCalledWith(1, Routes.user(), {
      body: {
        avatar: expect.stringMatching(/^data:image\/png;base64,/),
        banner: expect.stringMatching(/^data:image\/png;base64,/),
      },
    });
    expect(patchMock).toHaveBeenNthCalledWith(2, Routes.currentApplication(), {
      body: { description: 'Mission Control Bot Bio' },
    });

    patchMock.mockClear();
    const guildId = '123456789012345678';
    const guildResult = await applyBotProfileUpdate(mockClient, {
      scope: 'guild',
      guildId,
      nick: 'Mission Sentinel',
      bio: 'Per-server tactical bio',
      clearBanner: true,
    });

    expect(guildResult.scope).toBe('guild');
    expect(guildResult.guildId).toBe(guildId);
    expect(patchMock).toHaveBeenCalledWith(Routes.guildMember(guildId, '@me'), {
      body: {
        nick: 'Mission Sentinel',
        bio: 'Per-server tactical bio',
        banner: null,
      },
    });
  });

  it('guards /api/system/bot-profile/* routes and executes update_bot_profile in eventQueueWorker', async () => {
    process.env.ALLOW_DEV_AUTH = 'true';
    process.env.DEV_USER_ID = '99999999999999999';
    process.env.DEV_USERNAME = 'BotAdmin';
    process.env.ADMIN_USER_IDS = '99999999999999999';
    process.env.SESSION_SECRET = 'test-session-secret-that-is-over-32-chars!';

    const redis = createMockRedis();
    const configStore = {
      getGuildConfig: vi.fn(async () => ({ ...defaultConfig })),
      updateGuildConfig: vi.fn(async (_id, patch) => ({ ...defaultConfig, ...patch })),
      listGuildConfigs: vi.fn(async () => ({})),
    };
    const stateStore = {
      ready: Promise.resolve(),
      recordTelemetryEvent: vi.fn(async () => {}),
    };

    const app = createServer({ configStore, stateStore, redis });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    let stopWorker = null;

    try {
      const meRes = await fetch(`${baseUrl}/auth/me`);
      const cookie = meRes.headers.get('set-cookie')?.split(';')[0] || '';
      const csrfRes = await fetch(`${baseUrl}/api/csrf-token`, { headers: { cookie } });
      const { csrfToken } = await csrfRes.json();

      // Presets endpoint works for bot admin
      const presetsRes = await fetch(`${baseUrl}/api/system/bot-profile/presets`, { headers: { cookie } });
      expect(presetsRes.status).toBe(200);
      const presetsJson = await presetsRes.json();
      expect(presetsJson.presets[0].id).toBe('cyber-tactical');

      // Missing CSRF fails closed
      const noCsrf = await fetch(`${baseUrl}/api/system/bot-profile`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'global', presetId: 'cyber-tactical' }),
      });
      expect(noCsrf.status).toBe(403);

      // Invalid guildId rejected with 400
      const badGuild = await fetch(`${baseUrl}/api/system/bot-profile`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': csrfToken },
        body: JSON.stringify({ scope: 'guild', guildId: 'not-a-snowflake', bio: 'hi' }),
      });
      expect(badGuild.status).toBe(400);

      // Valid global preset apply queues IPC job cleanly
      const applyRes = await fetch(`${baseUrl}/api/system/bot-profile`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': csrfToken },
        body: JSON.stringify({
          scope: 'global',
          presetId: 'cyber-tactical',
          usePresetAvatar: true,
          usePresetBanner: true,
          bio: 'Cyber Tactical Bot Bio',
        }),
      });
      expect(applyRes.status).toBe(202);
      const applyJson = await applyRes.json();
      expect(applyJson.queued).toBe(true);
      expect(applyJson.jobId).toBeTruthy();

      // Before worker runs -> job status is pending
      const pendingRes = await fetch(`${baseUrl}/api/system/bot-profile/jobs/${applyJson.jobId}`, { headers: { cookie } });
      expect(pendingRes.status).toBe(200);
      expect(await pendingRes.json()).toEqual({ status: 'pending' });

      // Start worker to process queued update_bot_profile job
      const mockClient = {
        guilds: { cache: new Map(), fetch: vi.fn(async () => null) },
        rest: { patch: vi.fn(async () => ({})) },
      };
      stopWorker = startEventQueueWorker(mockClient, configStore, redis);
      await new Promise((r) => setTimeout(r, 80));

      expect(mockClient.rest.patch).toHaveBeenCalledTimes(2);
      expect(redis.store.has(`bot_profile_job:${applyJson.jobId}`)).toBe(false);

      const doneRes = await fetch(`${baseUrl}/api/system/bot-profile/jobs/${applyJson.jobId}`, { headers: { cookie } });
      expect(doneRes.status).toBe(200);
      const doneJson = await doneRes.json();
      expect(doneJson).toMatchObject({
        status: 'ok',
        scope: 'global',
        appliedFields: ['avatar', 'banner', 'description'],
      });
    } finally {
      if (stopWorker) stopWorker();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
