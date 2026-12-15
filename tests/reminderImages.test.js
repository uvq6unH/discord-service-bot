import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { Jimp } from 'jimp';
import { PermissionFlagsBits } from 'discord.js';
import {
  MAX_REMINDER_IMAGE_BYTES,
  MAX_GUILD_REMINDER_IMAGES,
  parseRedisImageRef,
  isValidReminderImageUrl,
  detectImageFormat,
  compressBufferForReminder,
  listReminderImages,
  saveReminderImage,
  getReminderImage,
  deleteReminderImage,
} from '../src/reminderImageStore.js';
import { ConfigStore } from '../src/configStore.js';
import { createServer } from '../src/server.js';
import { reminderTick, _resetWorkerStateForTest, isValidImageUrl } from '../src/bot/reminderWorker.js';
import { handleRemind } from '../src/bot/commands/handlers/reminders.js';
import { buildSlashCommands } from '../src/bot/slash.js';

function makeKvRedis(initial = {}) {
  const store = new Map(Object.entries(initial));
  const calls = [];
  const client = {
    store,
    calls,
    get: vi.fn(async (k) => {
      calls.push(['GET', k]);
      return store.get(k) ?? null;
    }),
    mget: vi.fn(async (...keys) => {
      calls.push(['MGET', ...keys]);
      return keys.map((k) => store.get(k) ?? null);
    }),
    set: vi.fn(async (k, v, ...opts) => {
      calls.push(['SET', k]);
      if (opts.includes('NX') && store.has(k)) return null;
      store.set(k, typeof v === 'string' ? v : JSON.stringify(v));
      return 'OK';
    }),
    del: vi.fn(async (k) => {
      calls.push(['DEL', k]);
      return store.delete(k) ? 1 : 0;
    }),
    expire: vi.fn(async () => 1),
    sadd: vi.fn(async () => 1),
    lpush: vi.fn(async () => 1),
    ltrim: vi.fn(async () => 1),
    eval: vi.fn(async (script, numKeys, ...rest) => {
      calls.push(['EVAL']);
      const src = String(script);
      const keys = rest.slice(0, numKeys);
      const argv = rest.slice(numKeys);

      if (src.includes('SCRIPT: ACQUIRE_LEASE')) {
        const [claimKey] = keys;
        const [newToken, nowStr, ttlStr] = argv;
        const now = Number(nowStr);
        const leaseExpiresAt = now + Number(ttlStr) * 1000;
        const raw = store.get(claimKey);
        if (!raw) {
          store.set(claimKey, JSON.stringify({
            status: 'pending',
            token: newToken,
            acquiredAt: now,
            leaseExpiresAt,
            retries: 0,
            dispatchAttempts: 0,
            windowStart: now,
          }));
          return 1;
        }
        const claim = JSON.parse(raw);
        if (['dispatched', 'permanent_failure', 'dead_letter'].includes(claim.status)) return -1;
        claim.token = newToken;
        claim.acquiredAt = now;
        claim.leaseExpiresAt = leaseExpiresAt;
        store.set(claimKey, JSON.stringify(claim));
        return 1;
      }

      if (src.includes('SCRIPT: MARK_DISPATCHING')) {
        const [claimKey] = keys;
        const [token, nowStr] = argv;
        const raw = store.get(claimKey);
        if (!raw) return -10;
        const claim = JSON.parse(raw);
        if (claim.token !== token) return -12;
        if (claim.status !== 'pending') return -13;
        claim.status = 'dispatching';
        claim.dispatchedAt = Number(nowStr);
        store.set(claimKey, JSON.stringify(claim));
        return 1;
      }

      if (src.includes('SCRIPT: COMMIT_DISPATCHED')) {
        const [claimKey] = keys;
        const [token, completedAtStr] = argv;
        const raw = store.get(claimKey);
        if (!raw) return -10;
        const claim = JSON.parse(raw);
        if (claim.token !== token) return -12;
        claim.status = 'dispatched';
        claim.completedAt = Number(completedAtStr);
        store.set(claimKey, JSON.stringify(claim));
        return 1;
      }

      if (src.includes('redis.call("del"')) {
        const [key, token] = rest;
        if (store.get(key) === token) {
          store.delete(key);
          return 1;
        }
        return 0;
      }
      if (src.includes('redis.call("set"')) {
        const [lockKey, targetKey, token, val] = rest;
        if (store.get(lockKey) === token) {
          store.set(targetKey, val);
          return 1;
        }
        return 0;
      }
      return 1;
    }),
  };
  return client;
}

async function makePngBuffer(width = 64, height = 64, noisy = false) {
  const img = new Jimp({ width, height, color: 0x3b82f6ff });
  if (noisy) {
    // Fill bitmap with deterministic pseudo-random pixels so PNG/JPEG stays large initially
    const data = img.bitmap.data;
    let seed = 1337;
    for (let i = 0; i < data.length; i += 4) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      data[i] = seed & 0xff;
      data[i + 1] = (seed >>> 8) & 0xff;
      data[i + 2] = (seed >>> 16) & 0xff;
      data[i + 3] = 0xff;
    }
  }
  return img.getBuffer('image/png');
}

describe('Upstash Reminder Images Feature', () => {
  afterEach(() => {
    _resetWorkerStateForTest();
    vi.restoreAllMocks();
  });

  // ── 1. Store & Compression Unit Tests ───────────────────────────────────
  describe('reminderImageStore unit tests', () => {
    it('validates redis-img refs and rejects path traversal or bad protocols', () => {
      expect(parseRedisImageRef('redis-img:ri_abc12345_def0')).toBe('ri_abc12345_def0');
      expect(parseRedisImageRef('  redis-img:ri_m1a2b3c4d5  ')).toBe('ri_m1a2b3c4d5');
      expect(parseRedisImageRef('redis-img:../secret')).toBeNull();
      expect(parseRedisImageRef('redis-img:short')).toBeNull();
      expect(parseRedisImageRef('https://example.com/a.png')).toBeNull();

      expect(isValidReminderImageUrl('redis-img:ri_abc12345_def0')).toBe(true);
      expect(isValidReminderImageUrl('https://cdn.example.com/pic.png')).toBe(true);
      expect(isValidReminderImageUrl('javascript:alert(1)')).toBe(false);
      expect(isValidReminderImageUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false);
    });

    it('detects magic bytes for PNG/JPEG/GIF/WebP and rejects SVG/HTML', async () => {
      const png = await makePngBuffer(16, 16);
      expect(detectImageFormat(png)).toBe('image/png');

      const fakeWebp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(16)]);
      expect(detectImageFormat(fakeWebp)).toBe('image/webp');

      const fakeGif = Buffer.from('GIF89a0000000000');
      expect(detectImageFormat(fakeGif)).toBe('image/gif');

      expect(detectImageFormat(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull();
      expect(detectImageFormat(Buffer.from('<html><script>alert(1)</script></html>'))).toBeNull();
    });

    it('compresses oversized >300KB PNG down to <=300KB JPEG and preserves small PNGs', async () => {
      const smallPng = await makePngBuffer(64, 64, false);
      expect(smallPng.length).toBeLessThan(MAX_REMINDER_IMAGE_BYTES);
      const kept = await compressBufferForReminder(smallPng);
      expect(kept.mimeType).toBe('image/png');
      expect(kept.size).toBe(smallPng.length);

      // Noisy 600x400 RGBA PNG easily exceeds 500 KB
      const hugePng = await makePngBuffer(600, 400, true);
      expect(hugePng.length).toBeGreaterThan(MAX_REMINDER_IMAGE_BYTES);

      const compressed = await compressBufferForReminder(hugePng);
      expect(compressed.mimeType).toBe('image/jpeg');
      expect(compressed.size).toBeLessThanOrEqual(MAX_REMINDER_IMAGE_BYTES);
      expect(detectImageFormat(compressed.buffer)).toBe('image/jpeg');
    });

    it('saves, lists, retrieves, enforces per-guild cap (20), and deletes in Redis', async () => {
      const redis = makeKvRedis();
      const guildId = '111111111111111111';
      const png = await makePngBuffer(40, 40);

      const saved = await saveReminderImage(redis, guildId, {
        buffer: png,
        name: 'banner.png',
        createdBy: '999999999999999999',
      });
      expect(saved.ref).toBe(`redis-img:${saved.id}`);

      const list = await listReminderImages(redis, guildId);
      expect(list).toHaveLength(1);
      expect(list[0].dataBase64).toBeUndefined(); // Index must stay tiny!
      expect(list[0].name).toBe('banner.png');

      const fetched = await getReminderImage(redis, guildId, saved.id);
      expect(fetched?.mimeType).toBe('image/png');
      expect(fetched?.buffer.equals(png)).toBe(true);

      // Guild isolation
      expect(await getReminderImage(redis, '222222222222222222', saved.id)).toBeNull();

      // Fill remaining 19 slots and verify 21st rejects with IMAGE_LIMIT_REACHED
      for (let i = 1; i < MAX_GUILD_REMINDER_IMAGES; i++) {
        await saveReminderImage(redis, guildId, { buffer: png, name: `img-${i}.png` });
      }
      await expect(saveReminderImage(redis, guildId, { buffer: png, name: 'overflow.png' }))
        .rejects.toMatchObject({ code: 'IMAGE_LIMIT_REACHED' });

      const delRes = await deleteReminderImage(redis, guildId, saved.id);
      expect(delRes.deleted).toBe(true);
      expect(await getReminderImage(redis, guildId, saved.id)).toBeNull();
    });
  });

  // ── 2. ConfigStore Compatibility ────────────────────────────────────────
  describe('ConfigStore redis-img reference preservation', () => {
    it('preserves redis-img:<id> in reminders while stripping javascript: and invalid refs', async () => {
      const redis = makeKvRedis({
        'config:_index': JSON.stringify(['111111111111111111']),
      });
      const store = new ConfigStore(null, redis);

      const createdValid = await store.createReminder('111111111111111111', {
        channelId: '222222222222222222',
        message: 'Check banner',
        time: new Date(Date.now() + 60_000).toISOString(),
        imageUrl: 'redis-img:ri_test1234_abcd',
      });
      expect(createdValid.ok).toBe(true);
      expect(createdValid.reminder.imageUrl).toBe('redis-img:ri_test1234_abcd');

      const createdBad = await store.createReminder('111111111111111111', {
        channelId: '222222222222222222',
        message: 'Bad ref',
        time: new Date(Date.now() + 120_000).toISOString(),
        imageUrl: 'redis-img:../bad_path',
      });
      expect(createdBad.ok).toBe(true);
      expect(createdBad.reminder.imageUrl).toBe('');
    });
  });

  // ── 3. HTTP Server Endpoints & Scoped 512kb Limit ───────────────────────
  describe('Server API routes (/api/guilds/:guildId/reminder-images)', () => {
    let serverInstance = null;
    let baseUrl = '';
    let mockRedis = null;
    const TEST_SESSION_ID = 'sess_img_test_001';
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

      mockRedis = makeKvRedis({
        [`sess:${TEST_SESSION_ID}`]: JSON.stringify({
          cookie: { originalMaxAge: 3600000, expires: new Date(Date.now() + 3600000).toISOString(), httpOnly: true },
          user: { id: TEST_USER_ID, username: 'Admin', accessToken: 'tok', expiresAt: Date.now() + 3600000 },
        }),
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

    async function getCsrfHeader() {
      const r = await fetch(`${baseUrl}/api/csrf-token`, { headers: { Cookie: authCookie() } });
      const body = await r.json();
      return { Cookie: authCookie(), 'X-CSRF-Token': body.csrfToken, 'Content-Type': 'application/json' };
    }

    it('rejects unauthenticated GET and cross-guild access, uploads, serves, and deletes', async () => {
      const unauth = await fetch(`${baseUrl}/api/guilds/${TEST_GUILD_ID}/reminder-images`);
      expect(unauth.status).toBe(401);

      const wrongGuild = await fetch(`${baseUrl}/api/guilds/111111111111111111/reminder-images`, {
        headers: { Cookie: authCookie() },
      });
      expect(wrongGuild.status).toBe(403);

      const headers = await getCsrfHeader();

      // SVG upload must fail with 400
      const badUpload = await fetch(`${baseUrl}/api/guilds/${TEST_GUILD_ID}/reminder-images`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: 'xss.svg',
          dataBase64: Buffer.from('<svg onload="alert(1)"></svg>').toString('base64'),
        }),
      });
      expect(badUpload.status).toBe(400);

      // Valid >150KB JPEG base64 upload (~200KB JSON) succeeds on scoped 512kb parser
      const img = new Jimp({ width: 320, height: 180, color: 0x5865f2ff });
      const data = img.bitmap.data;
      let seed = 42;
      for (let i = 0; i < data.length; i += 4) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        data[i] = seed & 0xff;
        data[i + 1] = (seed >>> 8) & 0xff;
        data[i + 2] = (seed >>> 16) & 0xff;
      }
      const jpgBuf = await img.getBuffer('image/jpeg', { quality: 92 });
      const b64 = jpgBuf.toString('base64');
      expect(b64.length).toBeGreaterThan(10_000);

      const uploadRes = await fetch(`${baseUrl}/api/guilds/${TEST_GUILD_ID}/reminder-images`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'hero-banner.jpg', dataBase64: `data:image/jpeg;base64,${b64}` }),
      });
      expect(uploadRes.status).toBe(201);
      const uploaded = await uploadRes.json();
      expect(uploaded.image.ref).toMatch(/^redis-img:ri_/);

      // List returns metadata
      const listRes = await fetch(`${baseUrl}/api/guilds/${TEST_GUILD_ID}/reminder-images`, {
        headers: { Cookie: authCookie() },
      });
      const listData = await listRes.json();
      expect(listData.images).toHaveLength(1);
      expect(listData.images[0].id).toBe(uploaded.image.id);

      // Binary image GET serves bytes with nosniff + private cache
      const binRes = await fetch(`${baseUrl}/api/guilds/${TEST_GUILD_ID}/reminder-images/${uploaded.image.id}`, {
        headers: { Cookie: authCookie() },
      });
      expect(binRes.status).toBe(200);
      expect(binRes.headers.get('content-type')).toBe('image/jpeg');
      expect(binRes.headers.get('x-content-type-options')).toBe('nosniff');
      const binBuf = Buffer.from(await binRes.arrayBuffer());
      expect(detectImageFormat(binBuf)).toBe('image/jpeg');

      // Non-image route still strictly enforces 128kb JSON cap
      const hugeConfig = await fetch(`${baseUrl}/api/config?guildId=${TEST_GUILD_ID}`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ pad: 'a'.repeat(200 * 1024) }),
      });
      expect(hugeConfig.status).toBe(413);

      // DELETE removes image and subsequent GET returns 404
      const delRes = await fetch(`${baseUrl}/api/guilds/${TEST_GUILD_ID}/reminder-images/${uploaded.image.id}`, {
        method: 'DELETE',
        headers,
      });
      expect(delRes.status).toBe(200);

      const afterDel = await fetch(`${baseUrl}/api/guilds/${TEST_GUILD_ID}/reminder-images/${uploaded.image.id}`, {
        headers: { Cookie: authCookie() },
      });
      expect(afterDel.status).toBe(404);
    });
  });

  // ── 4. Worker Delivery with AttachmentBuilder ───────────────────────────
  describe('reminderWorker AttachmentBuilder delivery & fallback', () => {
    it('recognizes redis-img:<id> in isValidImageUrl', () => {
      expect(isValidImageUrl('redis-img:ri_abc12345')).toBe(true);
      expect(isValidImageUrl('https://example.com/a.png')).toBe(true);
      expect(isValidImageUrl('ftp://example.com/a.png')).toBe(false);
    });

    it('attaches Redis-stored image as AttachmentBuilder when due and does not fetch images when idle', async () => {
      const guildId = '111111111111111111';
      const channelId = '222222222222222222';
      const redis = makeKvRedis({
        'config:_index': JSON.stringify([guildId]),
      });
      const png = await makePngBuffer(24, 24);
      const saved = await saveReminderImage(redis, guildId, { buffer: png, name: 'alert.png' });

      const dueIso = new Date(Date.now() - 10_000).toISOString();
      redis.store.set(`config:guild:${guildId}`, JSON.stringify({
        enabled: true,
        remindersEnabled: true,
        reminders: [
          {
            id: 'rem_img_due_1',
            channelId,
            message: 'Time to raid!',
            time: dueIso,
            repeat: 'none',
            enabled: true,
            imageUrl: saved.ref,
          },
        ],
      }));

      const configStore = new ConfigStore(null, redis);
      await configStore.load();

      // Verify idle tick when reminder is NOT due does NOT read reminder:img:* keys
      const futureIso = new Date(Date.now() + 3_600_000).toISOString();
      redis.store.set(`config:guild:${guildId}`, JSON.stringify({
        enabled: true,
        remindersEnabled: true,
        reminders: [
          {
            id: 'rem_img_future_1',
            channelId,
            message: 'Future banner',
            time: futureIso,
            repeat: 'none',
            enabled: true,
            imageUrl: saved.ref,
          },
        ],
      }));
      await configStore.load();
      redis.calls.length = 0;

      const sentPayloads = [];
      const mockChannel = {
        id: channelId,
        name: 'general',
        isTextBased: () => true,
        permissionsFor: () => ({ has: () => true }),
        messages: { fetch: vi.fn(async () => new Map()) },
        send: vi.fn(async (payload) => {
          sentPayloads.push(payload);
          return { id: 'msg_1' };
        }),
      };
      const mockGuild = {
        id: guildId,
        name: 'Raid Guild',
        members: { me: { id: 'bot1' } },
        channels: { cache: new Map([[channelId, mockChannel]]), fetch: vi.fn(async () => mockChannel) },
        roles: { cache: new Map() },
      };
      const mockClient = {
        user: { id: 'bot1' },
        guilds: { cache: new Map([[guildId, mockGuild]]) },
      };

      await reminderTick(mockClient, configStore);
      expect(sentPayloads).toHaveLength(0);
      expect(redis.calls.some(([op, k]) => op === 'GET' && String(k).startsWith('reminder:img:'))).toBe(false);

      // Now make reminder due and confirm attachment delivery
      redis.store.set(`config:guild:${guildId}`, JSON.stringify({
        enabled: true,
        remindersEnabled: true,
        reminders: [
          {
            id: 'rem_img_due_1',
            channelId,
            message: 'Time to raid!',
            time: dueIso,
            repeat: 'none',
            enabled: true,
            imageUrl: saved.ref,
          },
        ],
      }));
      await configStore.load();

      await reminderTick(mockClient, configStore);

      expect(sentPayloads).toHaveLength(1);
      expect(sentPayloads[0].content).toBe('Time to raid!');
      expect(sentPayloads[0].content).not.toContain('[rid:');
      expect(sentPayloads[0].files).toHaveLength(1);
      expect(sentPayloads[0].files[0].name).toBe('reminder-banner.png');
      expect(sentPayloads[0].embeds[0].data.image.url).toBe('attachment://reminder-banner.png');
      expect(sentPayloads[0].embeds[0].data.footer).toBeUndefined();
    });

    it('falls back to text-only if redis-img key was deleted before firing', async () => {
      const guildId = '111111111111111111';
      const channelId = '222222222222222222';
      const dueIso = new Date(Date.now() - 10_000).toISOString();
      const redis = makeKvRedis({
        'config:_index': JSON.stringify([guildId]),
        [`config:guild:${guildId}`]: JSON.stringify({
          enabled: true,
          remindersEnabled: true,
          reminders: [
            {
              id: 'rem_img_missing_1',
              channelId,
              message: 'Text still sends!',
              time: dueIso,
              repeat: 'none',
              enabled: true,
              imageUrl: 'redis-img:ri_deleted999',
            },
          ],
        }),
      });
      const configStore = new ConfigStore(null, redis);
      await configStore.load();

      const sentPayloads = [];
      const mockChannel = {
        id: channelId,
        name: 'general',
        isTextBased: () => true,
        permissionsFor: () => ({ has: () => true }),
        messages: { fetch: vi.fn(async () => new Map()) },
        send: vi.fn(async (payload) => {
          sentPayloads.push(payload);
          return { id: 'msg_2' };
        }),
      };
      const mockGuild = {
        id: guildId,
        name: 'Guild',
        members: { me: { id: 'bot1' } },
        channels: { cache: new Map([[channelId, mockChannel]]), fetch: vi.fn(async () => mockChannel) },
        roles: { cache: new Map() },
      };

      await reminderTick({
        user: { id: 'bot1' },
        guilds: { cache: new Map([[guildId, mockGuild]]) },
      }, configStore);

      expect(sentPayloads).toHaveLength(1);
      expect(typeof sentPayloads[0]).toBe('string');
      expect(sentPayloads[0]).toContain('Text still sends!');
    });
  });

  // ── 5. /remind create Attachment + Orphan Cleanup ───────────────────────
  describe('/remind create image attachment & orphan cleanup on delete', () => {
    it('defines image Attachment option in slash schema and handles create + orphan cleanup', async () => {
      const built = buildSlashCommands({ commands: [{ name: 'remind', type: 'remind', enabled: true, description: 'Remind' }] });
      const createSub = built[0].options.find((s) => s.name === 'create');
      expect(createSub.options.some((o) => o.name === 'image')).toBe(true);

      const guildId = '111111111111111111';
      const redis = makeKvRedis({ 'config:_index': JSON.stringify([guildId]) });
      const configStore = new ConfigStore(null, redis);
      const png = await makePngBuffer(32, 32);

      vi.stubGlobal('fetch', vi.fn(async () => ({
        ok: true,
        arrayBuffer: async () => png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength),
      })));

      const replies = [];
      const mockSource = {
        deferred: false,
        replied: false,
        deferReply: vi.fn(async () => { mockSource.deferred = true; }),
        options: {
          getSubcommand: () => 'create',
          getString: (k) => (k === 'message' ? 'Raid boss' : k === 'time' ? '15m' : k === 'repeat' ? 'none' : null),
          getChannel: () => null,
          getRole: () => null,
          getAttachment: (k) => (k === 'image' ? {
            url: 'https://cdn.discordapp.com/attachments/1/2/boss.png',
            name: 'boss.png',
            size: png.length,
          } : null),
        },
      };

      await handleRemind({
        client: { configStore },
        config: { remindersEnabled: true, dailyResetUtcOffset: 420 },
        command: { type: 'remind' },
        source: mockSource,
        args: '',
        isInteraction: true,
        guild: { id: guildId },
        channel: { id: '222222222222222222' },
        user: { id: '333333333333333333' },
        permissions: { has: (flag) => flag === PermissionFlagsBits.ManageGuild },
        reply: async (p) => { replies.push(p); },
      });

      const cfg = await configStore.getGuildConfig(guildId, { fresh: true });
      expect(cfg.reminders).toHaveLength(1);
      const imgRef = cfg.reminders[0].imageUrl;
      const imgId = parseRedisImageRef(imgRef);
      expect(imgId).toBeTruthy();
      expect(await getReminderImage(redis, guildId, imgId)).not.toBeNull();

      // Rejects untrusted non-Discord attachment URL (SSRF prevention)
      const ssrfReplies = [];
      await handleRemind({
        client: { configStore },
        config: { remindersEnabled: true },
        command: { type: 'remind' },
        source: {
          deferred: false,
          options: {
            getSubcommand: () => 'create',
            getString: (k) => (k === 'message' ? 'SSRF' : k === 'time' ? '15m' : null),
            getChannel: () => null,
            getRole: () => null,
            getAttachment: () => ({ url: 'http://169.254.169.254/latest/meta-data', name: 'bad.png', size: 100 }),
          },
        },
        args: '',
        isInteraction: true,
        guild: { id: guildId },
        channel: { id: '222222222222222222' },
        user: { id: '333333333333333333' },
        permissions: { has: () => true },
        reply: async (p) => { ssrfReplies.push(p); },
      });
      expect(String(ssrfReplies[0]?.content ?? '')).toContain('Discord CDN');

      // Delete reminder and confirm orphan image is automatically cleaned from Redis
      await handleRemind({
        client: { configStore },
        config: { remindersEnabled: true },
        command: { type: 'remind' },
        source: {
          options: {
            getSubcommand: () => 'delete',
            getString: () => cfg.reminders[0].id,
          },
        },
        args: '',
        isInteraction: true,
        guild: { id: guildId },
        channel: { id: '222222222222222222' },
        user: { id: '333333333333333333' },
        permissions: { has: () => true },
        reply: async () => {},
      });
      expect(await getReminderImage(redis, guildId, imgId)).toBeNull();
    });
  });
});
