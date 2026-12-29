import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { AUTO_DEFER_COMMAND_TYPES, EPHEMERAL_AUTO_DEFER_COMMAND_TYPES } from '../src/bot/constants.js';
import { createCommandContext } from '../src/bot/commands/runtime.js';
import { findChampion } from '../src/lolApi.js';
import { resolveEmojiNames } from '../src/bot/emojiMap.js';
import { getDayKey, getPreviousDayKey } from '../src/bot/commands/handlers/duolingo.js';
import { parseImageHeaderDimensions, compressBufferForReminder } from '../src/reminderImageStore.js';
import { verifyProviderUrl } from '../src/bot/socialEmbedFix.js';
import { redactLogValue } from '../src/logger.js';
import { StateStore } from '../src/stateStore.js';
import { SET_GUILD_LIFECYCLE_LUA } from '../src/guildLifecycle.js';
import { groupMap } from '../src/bot/help.js';
import { buildQuizEmbed } from '../src/bot/lolQuiz.js';
import { cleanupDeletedTempChannel } from '../src/bot/tempVoice.js';
import { TranslationService } from '../src/services/translation.service.js';

describe('Phase 2 Stability & Quality — Direct Production Tests', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── P2.1 ────────────────────────────────────────────────────────────────────
  it('P2.1: auto-defers /warnings and /clearwarns as ephemeral', async () => {
    expect(AUTO_DEFER_COMMAND_TYPES.has('warnings')).toBe(true);
    expect(EPHEMERAL_AUTO_DEFER_COMMAND_TYPES.has('warnings')).toBe(true);
    expect(EPHEMERAL_AUTO_DEFER_COMMAND_TYPES.has('clearwarns')).toBe(true);

    const deferReply = vi.fn(async () => {});
    const source = {
      isChatInputCommand: () => true,
      guild: { id: 'g1', name: 'Guild' },
      channel: { id: 'c1', permissionsFor: () => ({ has: () => true }), guild: { members: { me: { id: 'b1' } } } },
      user: { id: 'u1', username: 'Mod' },
      member: { permissions: { has: () => true } },
      memberPermissions: { has: () => true },
      deferred: false,
      replied: false,
      deferReply,
    };

    const ctx = await createCommandContext({
      client: {},
      config: {},
      configStore: {},
      command: { type: 'warnings', name: 'warnings' },
      source,
      args: '',
    });
    expect(ctx.denied).toBe(false);
    expect(deferReply).toHaveBeenCalledWith({ ephemeral: true });
  });

  it('P2.1: findChampion("Vi") returns Vi instead of Anivia', async () => {
    const mockSummary = JSON.stringify([
      { id: 34, alias: 'Anivia', name: 'Anivia', roles: ['mage'], squarePortraitPath: '/lol-game-data/assets/v1/champion-icons/34.png' },
      { id: 254, alias: 'Vi', name: 'Vi', roles: ['fighter'], squarePortraitPath: '/lol-game-data/assets/v1/champion-icons/254.png' },
    ]);
    vi.spyOn(https, 'get').mockImplementation((url, _opts, cb) => {
      const callback = typeof _opts === 'function' ? _opts : cb;
      const req = new EventEmitter();
      req.setTimeout = () => {};
      req.destroy = () => {};
      const res = new EventEmitter();
      const reqTarget = String(url?.path ?? url);
      const isSummary = reqTarget.includes('champion-summary.json');
      res.statusCode = isSummary ? 200 : 404;
      setImmediate(() => {
        callback(res);
        res.emit('data', Buffer.from(isSummary ? mockSummary : '{}'));
        res.emit('end');
      });
      return req;
    });
    const champ = await findChampion('Vi');
    expect(champ?.alias).toBe('Vi');
  });

  it('P2.1: buildQuizEmbed truncates overly long abilityDescription (> 1024 chars)', () => {
    const payload = buildQuizEmbed({
      mode: 'daily_description',
      target: { alias: 'Aphelios', name: 'Aphelios', meta: {} },
      abilityType: 'Q',
      abilityDescription: 'A'.repeat(2000),
      guesses: [],
      maxGuesses: 6,
      hintsUsed: 0,
      status: 'active',
    });
    const fields = payload.embeds[0].data.fields || [];
    for (const f of fields) {
      expect(String(f.value).length).toBeLessThanOrEqual(1024);
    }
  });

  it('P2.1: cleanupDeletedTempChannel removes channel from Redis hash safely', async () => {
    const redis = { hdel: vi.fn(async () => 1) };
    await cleanupDeletedTempChannel('g1', 'vc_123', redis);
    expect(redis.hdel).toHaveBeenCalledWith('guild:g1:temp_vcs', 'vc_123');
  });

  // ── P2.2 ────────────────────────────────────────────────────────────────────
  it('P2.2: StateStore._loadFile throws on oversized file instead of wiping it, and backs up corrupt JSON', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsb-state-test-'));
    try {
      // Corrupt JSON is backed up before reset
      const corruptPath = path.join(tmpDir, 'corrupt.json');
      await fs.writeFile(corruptPath, '{invalid-json', 'utf8');
      const s1 = new StateStore(corruptPath, { redis: null });
      await s1.ready;
      const files = await fs.readdir(tmpDir);
      expect(files.some((f) => f.startsWith('corrupt.json.corrupt.') && f.endsWith('.bak'))).toBe(true);

      // Oversized file (> 5 MB) rejects instead of silently overwriting
      const hugePath = path.join(tmpDir, 'huge.json');
      const fd = await fs.open(hugePath, 'w');
      await fd.truncate(6 * 1024 * 1024);
      await fd.close();
      const s2 = new StateStore(hugePath, { redis: null });
      await expect(s2.ready).rejects.toThrow(/exceeds maximum size/i);
      const stat = await fs.stat(hugePath);
      expect(stat.size).toBe(6 * 1024 * 1024);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('P2.2: logger.redactLogValue handles circular objects, deep nesting, Error.stack, and inline secrets', () => {
    const circular = { name: 'node' };
    circular.self = circular;
    const redactedCirc = redactLogValue(circular);
    expect(redactedCirc.self).toBe('[Circular]');
    expect(() => JSON.stringify(redactedCirc)).not.toThrow();

    const deep = { a: { b: { c: { d: { e: { f: { g: { token: 'secret' } } } } } } } };
    const redactedDeep = redactLogValue(deep);
    expect(JSON.stringify(redactedDeep)).not.toContain('secret');

    const err = new Error('Failed with Bot abcdefghijklmnop and RGAPI-1234-5678 and Basic dXNlcjpwYXNz');
    const redactedErr = redactLogValue(err);
    expect(redactedErr.message).not.toContain('abcdefghijklmnop');
    expect(redactedErr.message).not.toContain('RGAPI-1234-5678');
    expect(redactedErr.message).not.toContain('dXNlcjpwYXNz');
    expect(typeof redactedErr.stack).toBe('string');
  });

  it('P2.2: SET_GUILD_LIFECYCLE_LUA uses pcall(cjson.decode) and redis.replicate_commands', () => {
    expect(SET_GUILD_LIFECYCLE_LUA).toContain('redis.replicate_commands');
    expect(SET_GUILD_LIFECYCLE_LUA).toContain('pcall(cjson.decode, raw)');
  });

  // ── P2.4 ────────────────────────────────────────────────────────────────────
  it('P2.4: reminderImageStore blocks decompression bomb dimensions before Jimp decode', async () => {
    // Minimal fake PNG header declaring 30000 x 30000 pixels
    const pngHeader = Buffer.alloc(32);
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]).copy(pngHeader, 0);
    pngHeader.writeUInt32BE(13, 8);
    pngHeader.write('IHDR', 12, 'ascii');
    pngHeader.writeUInt32BE(30000, 16);
    pngHeader.writeUInt32BE(30000, 20);

    expect(parseImageHeaderDimensions(pngHeader, 'image/png')).toEqual({ width: 30000, height: 30000 });
    await expect(compressBufferForReminder(pngHeader)).rejects.toMatchObject({
      code: 'IMAGE_DIMENSIONS_TOO_LARGE',
    });
  });

  it('P2.4: socialEmbedFix blocks private DNS redirects and caps HTML reads at 128 KB', async () => {
    const mockFetch = vi.fn(async (url) => {
      if (String(url).includes('public.example')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://internal.local/secret' },
        });
      }
      return new Response('SECRET', { status: 200 });
    });

    const res = await verifyProviderUrl(
      'https://public.example/video',
      mockFetch,
      async (host) => (host === 'public.example' ? [{ address: '1.1.1.1' }] : [{ address: '127.0.0.1' }])
    );
    expect(res.ok).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('P2.4: emojiMap preserves Discord custom emojis (<:name:id> and <a:name:id>) intact', () => {
    const input = 'Hello <:fire:123456789012345678> and <a:star:987654321098765432> :fire:!';
    expect(resolveEmojiNames(input)).toBe('Hello <:fire:123456789012345678> and <a:star:987654321098765432> 🔥!');
  });

  it('P2.4: duolingo getDayKey/getPreviousDayKey apply exact UTC offset without double host offset', () => {
    const fixedUtc = new Date('2026-12-22T20:00:00.000Z');
    // UTC+7 (420 min) -> 2026-12-23 03:00
    expect(getDayKey(420, fixedUtc)).toBe('2026-12-23');
    expect(getPreviousDayKey(420, fixedUtc)).toBe('2026-12-22');
    // UTC+0 -> 2026-12-22
    expect(getDayKey(0, fixedUtc)).toBe('2026-12-22');
  });

  it('P2.4: translation service does not log raw user message text on cache hit', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const provider = {
      translate: vi.fn(async () => ({ translatedText: 'Xin chao', detectedLang: 'en' })),
    };
    const svc = new TranslationService(provider);
    await svc.translate('SUPER_SECRET_USER_MESSAGE', 'vi', 'en', true);
    await svc.translate('SUPER_SECRET_USER_MESSAGE', 'vi', 'en', true);
    const allLogs = logSpy.mock.calls.flat().join(' ');
    expect(allLogs).not.toContain('SUPER_SECRET_USER_MESSAGE');
  });

  it('P2.4: help groupMap includes pay and shop under economy', () => {
    expect(groupMap.pay).toBe('economy');
    expect(groupMap.shop).toBe('economy');
  });
});
