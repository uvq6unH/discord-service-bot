import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { Jimp } from 'jimp';
import * as reminderImageStore from '../src/reminderImageStore.js';
import { createServer } from '../src/server.js';

function makeScanRedis(initial = {}) {
  const store = new Map(Object.entries(initial));
  const expireCalls = [];
  const delCalls = [];
  const client = {
    store,
    expireCalls,
    delCalls,
    get: vi.fn(async (k) => (store.has(k) ? store.get(k) : null)),
    mget: vi.fn(async (...keys) => keys.map((k) => (store.has(k) ? store.get(k) : null))),
    set: vi.fn(async (k, v, ...opts) => {
      if (opts.includes('NX') && store.has(k)) return null;
      store.set(k, typeof v === 'string' ? v : JSON.stringify(v));
      return 'OK';
    }),
    del: vi.fn(async (k) => {
      delCalls.push(k);
      return store.delete(k) ? 1 : 0;
    }),
    expire: vi.fn(async (k, sec) => {
      expireCalls.push([k, sec]);
      return 1;
    }),
    scanKeys: vi.fn(async (pattern) => {
      const prefix = pattern.replace(/\*$/, '');
      return Array.from(store.keys()).filter((k) => k.startsWith(prefix));
    }),
    sadd: vi.fn(async () => 1),
    lpush: vi.fn(async () => 1),
    ltrim: vi.fn(async () => 1),
    eval: vi.fn(async (script, numKeys, ...rest) => {
      const src = String(script);
      const keys = rest.slice(0, numKeys);
      const argv = rest.slice(numKeys);
      if (src.includes('redis.call("del",KEYS[1])')) {
        if (store.get(keys[0]) === argv[0]) {
          store.delete(keys[0]);
          return 1;
        }
        return 0;
      }
      return 0;
    }),
  };
  return client;
}

async function makeTinyPng() {
  const img = new Jimp({ width: 16, height: 16, color: 0x3366ffff });
  return img.getBuffer('image/png');
}

describe('H-03: Global 50 MB reminder image quota', () => {
  let pngBuffer;

  beforeEach(async () => {
    pngBuffer = await makeTinyPng();
    reminderImageStore.clearMemoryReminderImages?.();
  });

  it('exports MAX_GLOBAL_REMINDER_IMAGE_BYTES = 50 MB and REMINDER_IMG_GLOBAL_BYTES_KEY', () => {
    expect(reminderImageStore.MAX_GLOBAL_REMINDER_IMAGE_BYTES).toBe(50 * 1024 * 1024);
    expect(reminderImageStore.REMINDER_IMG_GLOBAL_BYTES_KEY).toBe('reminder:img:global_bytes');
  });

  it('bootstraps global counter from pre-existing multi-guild indexes and rejects overflow without deleting or setting TTL', async () => {
    const existingG1 = {
      id: 'ri_old_guild1_01',
      ref: 'redis-img:ri_old_guild1_01',
      name: 'old1.png',
      mimeType: 'image/png',
      size: 2000,
      createdAt: '2026-01-01T00:00:00.000Z',
      createdBy: 'u1',
    };
    const existingG2 = {
      id: 'ri_old_guild2_01',
      ref: 'redis-img:ri_old_guild2_01',
      name: 'old2.png',
      mimeType: 'image/png',
      size: 2000,
      createdAt: '2026-01-01T00:00:00.000Z',
      createdBy: 'u2',
    };
    const redis = makeScanRedis({
      'reminder:img_index:111111111111111111': JSON.stringify([existingG1]),
      'reminder:img:111111111111111111:ri_old_guild1_01': JSON.stringify({ ...existingG1, dataBase64: 'AAAA' }),
      'reminder:img_index:222222222222222222': JSON.stringify([existingG2]),
      'reminder:img:222222222222222222:ri_old_guild2_01': JSON.stringify({ ...existingG2, dataBase64: 'BBBB' }),
    });

    await expect(
      reminderImageStore.saveReminderImage(redis, '333333333333333333', {
        buffer: pngBuffer,
        name: 'new.png',
        createdBy: 'u3',
        maxGlobalBytes: 5000,
      })
    ).rejects.toMatchObject({ code: 'GLOBAL_IMAGE_QUOTA_EXCEEDED' });

    // Existing images untouched and no TTL applied
    expect(redis.store.has('reminder:img:111111111111111111:ri_old_guild1_01')).toBe(true);
    expect(redis.store.has('reminder:img:222222222222222222:ri_old_guild2_01')).toBe(true);
    expect(redis.expireCalls).toEqual([]);
    expect(redis.delCalls).toEqual([]);

    // Global counter bootstrapped accurately
    const counter = Number(redis.store.get('reminder:img:global_bytes'));
    expect(counter).toBeGreaterThan(4000);
  });

  it('enforces global quota safely under concurrent uploads across guilds', async () => {
    const redis = makeScanRedis();
    // Measure size of a single stored image record
    const probe = await reminderImageStore.saveReminderImage(redis, 'probe_guild', {
      buffer: pngBuffer,
      name: 'probe.png',
      createdBy: 'u0',
    });
    const oneBytes = Number(probe.storedBytes);
    expect(oneBytes).toBeGreaterThan(pngBuffer.length);
    await reminderImageStore.deleteReminderImage(redis, 'probe_guild', probe.id);
    expect(Number(redis.store.get('reminder:img:global_bytes'))).toBe(0);

    const maxGlobalBytes = oneBytes * 2 + 120; // fits strictly 2 images, not 3
    const uploads = ['g1', 'g2', 'g3', 'g4', 'g5'].map((gid, i) =>
      reminderImageStore.saveReminderImage(redis, gid, {
        buffer: pngBuffer,
        name: `img${i}.png`,
        createdBy: `u${i}`,
        maxGlobalBytes,
      })
    );

    const results = await Promise.allSettled(uploads);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled.length).toBe(2);
    expect(rejected.length).toBe(3);
    for (const r of rejected) {
      expect(r.reason?.code).toBe('GLOBAL_IMAGE_QUOTA_EXCEEDED');
    }

    const expectedSum = fulfilled.reduce((acc, r) => acc + r.value.storedBytes, 0);
    expect(Number(redis.store.get('reminder:img:global_bytes'))).toBe(expectedSum);
  });

  it('decrements global counter accurately on delete and frees space for new upload', async () => {
    const redis = makeScanRedis();
    const first = await reminderImageStore.saveReminderImage(redis, 'g1', {
      buffer: pngBuffer,
      name: 'one.png',
      createdBy: 'u1',
    });
    const limit = first.storedBytes + 20;

    await expect(
      reminderImageStore.saveReminderImage(redis, 'g2', {
        buffer: pngBuffer,
        name: 'two.png',
        createdBy: 'u2',
        maxGlobalBytes: limit,
      })
    ).rejects.toMatchObject({ code: 'GLOBAL_IMAGE_QUOTA_EXCEEDED' });

    const del = await reminderImageStore.deleteReminderImage(redis, 'g1', first.id);
    expect(del.deleted).toBe(true);
    expect(Number(redis.store.get('reminder:img:global_bytes'))).toBe(0);

    const second = await reminderImageStore.saveReminderImage(redis, 'g2', {
      buffer: pngBuffer,
      name: 'two.png',
      createdBy: 'u2',
      maxGlobalBytes: limit,
    });
    expect(second.id).toBeTruthy();
    expect(Number(redis.store.get('reminder:img:global_bytes'))).toBe(second.storedBytes);
  });

  describe('HTTP route status mapping', () => {
    let serverInstance = null;
    let baseUrl = '';
    let mockRedis = null;
    const TEST_SESSION_ID = 'sess_h03_test_001';
    const TEST_USER_ID = '123456789012345678';
    const TEST_GUILD_ID = '987654321098765432';

    function authCookie() {
      const secret = process.env.SESSION_SECRET;
      const hash = crypto.createHmac('sha256', secret).update(TEST_SESSION_ID).digest('base64').replace(/\=+$/, '');
      return `dsession=s%3A${TEST_SESSION_ID}.${hash}`;
    }

    beforeEach(async () => {
      process.env.SESSION_SECRET = 'super_secret_session_key_that_is_at_least_32_characters_long';
      process.env.DISCORD_CLIENT_ID = '123456789012345678';
      process.env.DISCORD_CLIENT_SECRET = 'client_secret_xyz';
      process.env.DISCORD_REDIRECT_URI = 'http://localhost/callback';

      mockRedis = makeScanRedis({
        [`sess:${TEST_SESSION_ID}`]: JSON.stringify({
          cookie: { originalMaxAge: 3600000, expires: new Date(Date.now() + 3600000).toISOString(), httpOnly: true },
          user: { id: TEST_USER_ID, username: 'Admin', accessToken: 'tok', expiresAt: Date.now() + 3600000 },
        }),
        'reminder:img:global_bytes': String(50 * 1024 * 1024),
      });
      mockRedis._request = vi.fn(async (args) => {
        if (Array.isArray(args) && args[0] === 'HGETALL' && args[1] === `auth:guilds:${TEST_USER_ID}`) {
          return ['data', JSON.stringify([{ id: TEST_GUILD_ID, name: 'Test Guild', owner: true, permissions: '8' }]), 'version', '1', 'fetchedAt', String(Date.now())];
        }
        return null;
      });

      const app = createServer({
        configStore: { _redis: mockRedis, getGuildConfig: vi.fn(async () => ({ enabled: true })), updateGuildConfig: vi.fn(async (_g, p) => p) },
        stateStore: { getBalance: vi.fn(async () => ({ silver: 0, gold: 0 })) },
        redis: mockRedis,
      });

      await new Promise((resolve) => {
        serverInstance = app.listen(0, '127.0.0.1', () => {
          baseUrl = `http://127.0.0.1:${serverInstance.address().port}`;
          resolve();
        });
      });
    });

    afterEach(async () => {
      if (serverInstance) {
        await new Promise((resolve) => serverInstance.close(resolve));
        serverInstance = null;
      }
    });

    it('returns HTTP 507 GLOBAL_IMAGE_QUOTA_EXCEEDED when global 50 MB quota is full', async () => {
      const csrfRes = await fetch(`${baseUrl}/api/csrf-token`, { headers: { Cookie: authCookie() } });
      const { csrfToken } = await csrfRes.json();
      const uploadRes = await fetch(`${baseUrl}/api/guilds/${TEST_GUILD_ID}/reminder-images`, {
        method: 'POST',
        headers: {
          Cookie: authCookie(),
          'X-CSRF-Token': csrfToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          dataBase64: pngBuffer.toString('base64'),
          name: 'blocked.png',
        }),
      });
      expect(uploadRes.status).toBe(507);
      const body = await uploadRes.json();
      expect(body.code).toBe('GLOBAL_IMAGE_QUOTA_EXCEEDED');
    });
  });
});
