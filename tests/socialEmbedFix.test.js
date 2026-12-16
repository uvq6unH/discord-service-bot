import crypto from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PermissionFlagsBits } from 'discord.js';
import {
  extractSocialLinks,
  handleSocialEmbedFix,
  handleSocialEmbedButton,
  _resetSocialFixStateForTest,
} from '../src/bot/socialEmbedFix.js';
import { ConfigStore } from '../src/configStore.js';
import { createServer } from '../src/server.js';

function createMemoryRedis() {
  const store = new Map();
  const lists = new Map();
  const hashes = new Map();

  return {
    store,
    lists,
    hashes,
    get: vi.fn(async (key) => store.get(key) ?? null),
    set: vi.fn(async (key, val, ...args) => {
      if (args.includes('NX') && store.has(key)) return null;
      store.set(key, typeof val === 'string' ? val : JSON.stringify(val));
      return 'OK';
    }),
    del: vi.fn(async (key) => {
      const existed = store.delete(key) || lists.delete(key) || hashes.delete(key);
      return existed ? 1 : 0;
    }),
    expire: vi.fn(async () => 1),
    incr: vi.fn(async (key) => {
      const next = (parseInt(store.get(key) || '0', 10) || 0) + 1;
      store.set(key, String(next));
      return next;
    }),
    ttl: vi.fn(async () => 45),
    rpush: vi.fn(async (key, ...vals) => {
      if (!lists.has(key)) lists.set(key, []);
      lists.get(key).push(...vals);
      return lists.get(key).length;
    }),
    lpush: vi.fn(async (key, ...vals) => {
      if (!lists.has(key)) lists.set(key, []);
      lists.get(key).unshift(...vals);
      return lists.get(key).length;
    }),
    ltrim: vi.fn(async (key, start, stop) => {
      const list = lists.get(key) || [];
      lists.set(key, list.slice(start, stop + 1));
      return 'OK';
    }),
    eval: vi.fn(async (script, _numKeys, ...args) => {
      if (typeof script === 'string' && script.includes('del') && args.length >= 2) {
        if (store.get(args[0]) === args[1]) {
          store.delete(args[0]);
          return 1;
        }
        return 0;
      }
      return 1;
    }),
    _request: vi.fn(async (args) => {
      if (Array.isArray(args) && args[0] === 'HGETALL') {
        const h = hashes.get(args[1]);
        if (!h) return null;
        const out = [];
        for (const [k, v] of Object.entries(h)) out.push(k, v);
        return out;
      }
      return null;
    }),
  };
}

describe('Social Link Auto-Fixer (src/bot/socialEmbedFix.js)', () => {
  beforeEach(() => {
    _resetSocialFixStateForTest();
  });

  describe('extractSocialLinks', () => {
    it('extracts and normalizes all 6 supported platforms while stripping tracking query params', () => {
      const msg1 = extractSocialLinks(
        'Check https://www.tiktok.com/@faker/video/7123456789012345678?is_from_webapp=1&sender_device=pc ' +
        'and https://x.com/lolesports/status/1899999999999999999?s=20&t=abc ' +
        'and https://www.instagram.com/reel/C8AbCdEf123/?igsh=xyz&img_index=2'
      );
      expect(msg1.map((x) => `${x.platform}:${x.canonicalPath}${x.search}`)).toEqual([
        'tiktok:/@faker/video/7123456789012345678',
        'twitter:/lolesports/status/1899999999999999999',
        'instagram:/reel/C8AbCdEf123/?img_index=2',
      ]);

      const msg2 = extractSocialLinks(
        'Look https://www.facebook.com/watch/?v=123456789&mibextid=xyz ' +
        'and https://redd.it/1abcde ' +
        'and https://www.threads.net/@zuck/post/C999aaaBBB'
      );
      expect(msg2.map((x) => `${x.platform}:${x.canonicalPath}${x.search}`)).toEqual([
        'facebook:/watch/?v=123456789',
        'reddit:/comments/1abcde',
        'threads:/@zuck/post/C999aaaBBB',
      ]);
    });

    it('skips <suppressed>, inline code, fenced code blocks, and already-fixed domains', () => {
      const content = [
        '<https://x.com/user/status/111111>',
        '`https://tiktok.com/@a/video/222222`',
        '```js\nhttps://instagram.com/reel/333333\n```',
        'https://fxtwitter.com/user/status/444444',
        'https://tnktok.com/@a/video/555555',
        'https://reddit.com/r/leagueoflegends/comments/abc123/post_title/',
      ].join('\n');

      const items = extractSocialLinks(content);
      expect(items).toHaveLength(1);
      expect(items[0].platform).toBe('reddit');
      expect(items[0].canonicalPath).toBe('/r/leagueoflegends/comments/abc123/post_title/');
    });

    it('detects spoilers, deduplicates identical URLs, and caps at 3 links per message', () => {
      const content = [
        '||https://x.com/a/status/111?s=20||',
        'https://twitter.com/a/status/111?t=99',
        'https://x.com/a/status/222',
        'https://x.com/a/status/333',
        'https://x.com/a/status/444',
      ].join(' ');

      const items = extractSocialLinks(content);
      expect(items).toHaveLength(3);
      expect(items[0].spoiler).toBe(true);
      expect(items.map((i) => i.canonicalPath)).toEqual([
        '/a/status/111',
        '/a/status/222',
        '/a/status/333',
      ]);
    });

    it('respects per-platform toggles', () => {
      const items = extractSocialLinks(
        'https://tiktok.com/@a/video/111 https://x.com/a/status/222',
        { platforms: { tiktok: false, twitter: true } }
      );
      expect(items).toHaveLength(1);
      expect(items[0].platform).toBe('twitter');
    });
  });

  describe('handleSocialEmbedFix & redirect resolution', () => {
    it('resolves vt.tiktok.com redirect safely and replies with suppressed original embed', async () => {
      const fetchMock = vi.fn(async () => ({
        headers: {
          get: () => 'https://www.tiktok.com/@t1/video/7999888777?is_copy_url=1',
        },
      }));
      const channelSend = vi.fn(async () => ({ id: 'msg_1' }));
      const reply = vi.fn(async () => ({ id: 'reply_1' }));
      const suppressEmbeds = vi.fn(async () => undefined);

      const sent = await handleSocialEmbedFix(
        {
          content: 'Check this out https://vt.tiktok.com/ZSN123abc/',
          author: { id: 'user_1' },
          channel: { id: 'ch_1', send: channelSend },
          reply,
          suppressEmbeds,
        },
        {
          socialEmbedFix: {
            enabled: true,
            suppressOriginalEmbed: true,
            platforms: { tiktok: true },
            ignoredChannelIds: [],
          },
        },
        { fetchImpl: fetchMock }
      );

      expect(sent).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(channelSend).toHaveBeenCalledTimes(1);
      expect(reply).not.toHaveBeenCalled();
      const payload = channelSend.mock.calls[0][0];
      expect(payload.content).toBe('-# [TikTok](https://tiktokez.com/@t1/video/7999888777)');
      expect(payload.allowedMentions).toEqual({ parse: [] });
      expect(payload.components).toHaveLength(1);
      expect(payload.components[0].components.map((b) => b.data.emoji?.name)).toEqual(['🔄', '🗑️']);
      expect(suppressEmbeds).toHaveBeenCalledWith(true);
    });

    it('blocks non-TikTok redirect targets (SSRF guard) and falls back to vt.tnktok.com', async () => {
      const fetchMock = vi.fn(async () => ({
        headers: {
          get: () => 'http://169.254.169.254/latest/meta-data',
        },
      }));
      const reply = vi.fn(async () => ({ id: 'reply_2' }));

      const sent = await handleSocialEmbedFix(
        {
          content: 'https://vt.tiktok.com/ZSNevil/',
          author: { id: 'user_1' },
          channel: { id: 'ch_1' },
          reply,
        },
        { socialEmbedFix: { enabled: true, suppressOriginalEmbed: false, platforms: { tiktok: true }, ignoredChannelIds: [] } },
        { fetchImpl: fetchMock }
      );

      expect(sent).toBe(true);
      expect(reply.mock.calls[0][0].content).toBe('-# [TikTok](https://vt.tnktok.com/ZSNevil/)');
    });

    it('resolves fb.watch redirect only when target is valid facebook.com URL, and skips on failure', async () => {
      const goodFetch = vi.fn(async () => ({
        headers: {
          get: () => 'https://www.facebook.com/reel/987654321?mibextid=abc',
        },
      }));
      const replyOk = vi.fn(async () => ({}));
      const ok = await handleSocialEmbedFix(
        {
          content: 'https://fb.watch/abcDEF123/',
          author: { id: 'u1' },
          channel: { id: 'c1' },
          reply: replyOk,
        },
        { socialEmbedFix: { enabled: true, suppressOriginalEmbed: false, platforms: { facebook: true }, ignoredChannelIds: [] } },
        { fetchImpl: goodFetch }
      );
      expect(ok).toBe(true);
      expect(replyOk.mock.calls[0][0].content).toBe('-# [Facebook](https://facebed.com/reel/987654321)');
      // Single-provider platform only shows delete button
      expect(replyOk.mock.calls[0][0].components[0].components).toHaveLength(1);

      const badFetch = vi.fn(async () => {
        throw new Error('timeout');
      });
      const replySkip = vi.fn(async () => ({}));
      const skipped = await handleSocialEmbedFix(
        {
          content: 'https://fb.watch/deadLink/',
          author: { id: 'u1' },
          channel: { id: 'c1' },
          reply: replySkip,
        },
        { socialEmbedFix: { enabled: true, suppressOriginalEmbed: false, platforms: { facebook: true }, ignoredChannelIds: [] } },
        { fetchImpl: badFetch }
      );
      expect(skipped).toBe(false);
      expect(replySkip).not.toHaveBeenCalled();
    });

    it('skips when disabled or channel/parent thread is ignored', async () => {
      const reply = vi.fn();
      const cfgDisabled = { socialEmbedFix: { enabled: false } };
      expect(await handleSocialEmbedFix({ content: 'https://x.com/a/status/1', channel: { id: '1' }, reply }, cfgDisabled)).toBe(false);

      const cfgIgnored = {
        socialEmbedFix: {
          enabled: true,
          ignoredChannelIds: ['111111111111111111'],
          platforms: { twitter: true },
        },
      };
      expect(await handleSocialEmbedFix({
        content: 'https://x.com/a/status/1',
        channel: { id: '222222222222222222', parentId: '111111111111111111' },
        reply,
      }, cfgIgnored)).toBe(false);
      expect(reply).not.toHaveBeenCalled();
    });
  });

  describe('handleSocialEmbedButton', () => {
    it('cycles provider proxies for author, enforces permissions, and handles delete & expired tokens', async () => {
      const reply = vi.fn(async () => ({ id: 'msg_1' }));
      await handleSocialEmbedFix(
        {
          content: 'https://x.com/faker/status/777777',
          author: { id: 'author_1' },
          channel: { id: 'c_1' },
          reply,
        },
        { socialEmbedFix: { enabled: true, suppressOriginalEmbed: false, platforms: { twitter: true }, ignoredChannelIds: [] } }
      );

      const row = reply.mock.calls[0][0].components[0];
      const altId = row.components[0].data.custom_id;
      const delId = row.components[1].data.custom_id;

      // Unauthorized third party blocked
      const strangerReply = vi.fn(async () => ({}));
      await handleSocialEmbedButton({
        customId: altId,
        user: { id: 'stranger_99' },
        memberPermissions: { has: () => false },
        reply: strangerReply,
      });
      expect(strangerReply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));

      // Author cycles proxy 1 -> 2 -> 3 -> 1 (fixupx -> vxtwitter -> fxtwitter)
      const update1 = vi.fn(async () => ({}));
      await handleSocialEmbedButton({
        customId: altId,
        user: { id: 'author_1' },
        update: update1,
      });
      expect(update1.mock.calls[0][0].content).toBe('-# [X / Twitter](https://vxtwitter.com/faker/status/777777)');

      const update2 = vi.fn(async () => ({}));
      await handleSocialEmbedButton({
        customId: altId,
        user: { id: 'author_1' },
        update: update2,
      });
      expect(update2.mock.calls[0][0].content).toBe('-# [X / Twitter](https://fxtwitter.com/faker/status/777777)');

      // Expired/unknown token gives friendly ephemeral message
      const expiredReply = vi.fn(async () => ({}));
      await handleSocialEmbedButton({
        customId: 'sfx:alt:author_1:deadbeef',
        user: { id: 'author_1' },
        reply: expiredReply,
      });
      expect(expiredReply.mock.calls[0][0].content).toContain('hết hạn');
      expect(expiredReply.mock.calls[0][0].ephemeral).toBe(true);

      // Moderator with ManageMessages can delete
      const deferUpdate = vi.fn(async () => ({}));
      const msgDelete = vi.fn(async () => ({}));
      await handleSocialEmbedButton({
        customId: delId,
        user: { id: 'mod_1' },
        memberPermissions: { has: (flag) => flag === PermissionFlagsBits.ManageMessages },
        deferUpdate,
        message: { delete: msgDelete },
      });
      expect(deferUpdate).toHaveBeenCalledTimes(1);
      expect(msgDelete).toHaveBeenCalledTimes(1);
    });
  });
});

describe('Social Link Auto-Fixer ConfigStore & API Validation', () => {
  let serverInstance = null;
  let baseUrl = '';
  let redis = null;
  let configStore = null;

  const GUILD_ID = '987654321098765432';
  const ADMIN_ID = '100000000000000001';
  const SESS_ID = 'sess_sfx_admin';

  beforeEach(() => {
    process.env.SESSION_SECRET = 'super_secret_session_key_that_is_at_least_32_characters_long';
    process.env.DISCORD_CLIENT_ID = '123456789012345678';
    process.env.DISCORD_CLIENT_SECRET = 'client_secret_xyz';
    process.env.DISCORD_REDIRECT_URI = 'http://localhost/callback';
    process.env.CONFIG_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    redis = createMemoryRedis();
    configStore = new ConfigStore(null, redis);
  });

  afterEach(async () => {
    if (serverInstance) {
      await serverInstance.app?.locals?.stopBackgroundTasks?.();
      await new Promise((resolve) => serverInstance.close(resolve));
      serverInstance = null;
    }
  });

  async function startAuthedServer() {
    const app = createServer({ configStore, stateStore: null, redis });
    redis.store.set(`sess:${SESS_ID}`, JSON.stringify({
      cookie: { originalMaxAge: 3600000, expires: new Date(Date.now() + 3600000).toISOString(), httpOnly: true },
      user: { id: ADMIN_ID, username: 'AdminSfx', accessToken: 'tok', expiresAt: Date.now() + 3600000 },
    }));
    redis.hashes.set(`auth:guilds:${ADMIN_ID}`, {
      data: JSON.stringify([{ id: GUILD_ID, name: 'Test Guild', isAdmin: true, owner: true, permissions: '8' }]),
      version: '1',
      fetchedAt: String(Date.now()),
    });

    await new Promise((resolve) => {
      serverInstance = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${serverInstance.address().port}`;
        resolve();
      });
    });

    const hash = crypto.createHmac('sha256', process.env.SESSION_SECRET).update(SESS_ID).digest('base64').replace(/=+$/, '');
    const cookie = `dsession=s%3A${SESS_ID}.${hash}`;
    const csrfRes = await fetch(`${baseUrl}/api/csrf-token`, { headers: { Cookie: cookie } });
    const { csrfToken } = await csrfRes.json();
    return { cookie, csrfToken };
  }

  it('persists and normalizes socialEmbedFix in ConfigStore and validates in PUT /api/config', async () => {
    const initial = await configStore.getGuildConfig(GUILD_ID);
    expect(initial.socialEmbedFix).toEqual({
      enabled: true,
      suppressOriginalEmbed: true,
      platforms: {
        tiktok: true,
        twitter: true,
        instagram: true,
        facebook: true,
        reddit: true,
        threads: true,
      },
      ignoredChannelIds: [],
    });

    const { cookie, csrfToken } = await startAuthedServer();

    // Invalid payload rejected with 400
    const badRes = await fetch(`${baseUrl}/api/config?guildId=${GUILD_ID}`, {
      method: 'PUT',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        'x-csrf-token': csrfToken,
      },
      body: JSON.stringify({
        expectedConfigVersion: initial.configVersion,
        socialEmbedFix: {
          enabled: true,
          platforms: { tiktok: 'yes-please' },
          ignoredChannelIds: ['invalid-channel'],
        },
      }),
    });
    expect(badRes.status).toBe(400);

    // Valid payload persisted cleanly
    const goodRes = await fetch(`${baseUrl}/api/config?guildId=${GUILD_ID}`, {
      method: 'PUT',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        'x-csrf-token': csrfToken,
      },
      body: JSON.stringify({
        expectedConfigVersion: initial.configVersion,
        socialEmbedFix: {
          enabled: true,
          suppressOriginalEmbed: false,
          platforms: {
            tiktok: true,
            twitter: true,
            instagram: false,
            facebook: true,
            reddit: true,
            threads: false,
          },
          ignoredChannelIds: ['111222333444555666', '111222333444555666'],
        },
      }),
    });
    expect(goodRes.status).toBe(200);
    const updated = await goodRes.json();
    expect(updated.config.socialEmbedFix).toEqual({
      enabled: true,
      suppressOriginalEmbed: false,
      platforms: {
        tiktok: true,
        twitter: true,
        instagram: false,
        facebook: true,
        reddit: true,
        threads: false,
      },
      ignoredChannelIds: ['111222333444555666'],
    });
  });
});
