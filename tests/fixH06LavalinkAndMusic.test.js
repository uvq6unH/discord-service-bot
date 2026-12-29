import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as musicHandler from '../src/bot/commands/handlers/music.js';
import {
  probeLavalinkNode,
  discoverPublicLavalinkNodes,
  _setLavalinkManagerForTest,
} from '../src/bot/music/lavalink.js';

function makeTrack(i) {
  return {
    info: {
      title: `Track ${i}`,
      uri: `https://example.com/track-${i}`,
      duration: 180_000,
      sourceName: 'youtube',
    },
    requester: { id: 'u1' },
  };
}

function makeMusicEnv({ existingTracks = [], searchResult }) {
  const tracks = [...existingTracks];
  const added = [];
  const player = {
    voiceChannelId: 'vc1',
    connected: true,
    playing: existingTracks.length > 0,
    paused: false,
    queue: {
      current: existingTracks[0] ?? null,
      tracks,
      add: vi.fn(async (t) => {
        added.push(t);
        tracks.push(t);
      }),
    },
    set: vi.fn(),
    get: vi.fn(() => null),
    connect: vi.fn(async () => undefined),
    search: vi.fn(async () => searchResult),
    play: vi.fn(async () => undefined),
  };
  const fakeMgr = {
    nodeManager: { nodes: new Map([['n1', { id: 'n1', connected: true }]]) },
    getPlayer: () => player,
  };
  _setLavalinkManagerForTest(fakeMgr, [['n1', { isPrivate: true, score: 100 }]]);

  const loadingEdit = vi.fn(async (payload) => payload);
  const reply = vi.fn(async (payload) => ({ edit: loadingEdit, payload }));
  const message = {
    guild: { id: 'g1', members: { me: { id: 'bot', voice: { channelId: 'vc1' } } } },
    channel: { id: 'ch1' },
    member: { voice: { channel: { id: 'vc1', permissionsFor: () => ({ has: () => true }) } } },
    author: { id: 'u1' },
    reply,
  };
  const config = {
    musicEnabled: true,
    musicPrefix: 'hb',
    music: {
      defaultVolume: 50,
      commands: [{ name: 'play', type: 'musicplay', enabled: true }],
    },
  };
  return { player, added, loadingEdit, reply, message, config };
}

function collectReplyText(loadingEdit, reply) {
  const chunks = [];
  for (const call of [...loadingEdit.mock.calls, ...reply.mock.calls]) {
    const arg = call[0];
    if (typeof arg === 'string') chunks.push(arg);
    else if (arg && typeof arg === 'object') {
      if (arg.content) chunks.push(arg.content);
      for (const emb of arg.embeds ?? []) {
        chunks.push(JSON.stringify(typeof emb.toJSON === 'function' ? emb.toJSON() : emb));
      }
    }
  }
  return chunks.join('\n');
}

function makeRes({ ok = true, status = 200, body = {}, headers = {} }) {
  return {
    ok,
    status,
    headers: {
      get: (name) => {
        const key = String(name).toLowerCase();
        for (const [k, v] of Object.entries(headers)) {
          if (k.toLowerCase() === key) return v;
        }
        return null;
      },
    },
    json: async () => body,
  };
}

describe('H-06: Music playlist/queue caps & Lavalink redirect: manual', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('exports MAX_PLAYLIST_TRACKS = 50 and MAX_QUEUE_TRACKS = 200', () => {
    expect(musicHandler.MAX_PLAYLIST_TRACKS).toBe(50);
    expect(musicHandler.MAX_QUEUE_TRACKS).toBe(200);
  });

  it('caps an 80-track playlist to 50 tracks and notifies the user', async () => {
    const env = makeMusicEnv({
      existingTracks: [],
      searchResult: {
        loadType: 'playlist',
        playlist: { name: 'Big Mix' },
        tracks: Array.from({ length: 80 }, (_, i) => makeTrack(i)),
      },
    });

    await musicHandler.handleMusicCommand({
      message: env.message,
      subcommand: 'play',
      args: 'https://example.com/playlist',
      config: env.config,
    });

    expect(env.added).toHaveLength(50);
    const text = collectReplyText(env.loadingEdit, env.reply);
    expect(text).toMatch(/50/);
    expect(text).toMatch(/80/);
  });

  it('caps playlist additions to remaining queue slots at 200 and rejects single track when full', async () => {
    const envPartial = makeMusicEnv({
      existingTracks: Array.from({ length: 180 }, (_, i) => makeTrack(i)),
      searchResult: {
        loadType: 'playlist',
        playlist: { name: 'Overflow Mix' },
        tracks: Array.from({ length: 40 }, (_, i) => makeTrack(200 + i)),
      },
    });

    await musicHandler.handleMusicCommand({
      message: envPartial.message,
      subcommand: 'play',
      args: 'https://example.com/overflow',
      config: envPartial.config,
    });

    expect(envPartial.added).toHaveLength(20);
    expect(envPartial.player.queue.tracks).toHaveLength(200);
    expect(collectReplyText(envPartial.loadingEdit, envPartial.reply)).toMatch(/200/);

    const envFull = makeMusicEnv({
      existingTracks: Array.from({ length: 200 }, (_, i) => makeTrack(i)),
      searchResult: {
        loadType: 'track',
        tracks: [makeTrack(999)],
      },
    });

    await musicHandler.handleMusicCommand({
      message: envFull.message,
      subcommand: 'play',
      args: 'https://example.com/one-more',
      config: envFull.config,
    });

    expect(envFull.player.queue.add).not.toHaveBeenCalled();
    expect(collectReplyText(envFull.loadingEdit, envFull.reply)).toMatch(/200/);
  });

  it('probeLavalinkNode passes redirect: manual on all 3 fetches and rejects 302 responses', async () => {
    const seenOpts = [];
    const okFetch = vi.fn(async (url, opts) => {
      seenOpts.push({ url, redirect: opts?.redirect });
      if (url.endsWith('/v4/info')) {
        return makeRes({ body: { sourceManagers: ['youtube', 'soundcloud'] } });
      }
      return makeRes({ body: { loadType: 'search', data: [{ encoded: 'abc' }] } });
    });

    const node = await probeLavalinkNode(
      { host: 'lava.example.com', port: 443, password: 'pw', secure: true, providerKey: 'example.com' },
      okFetch,
      async () => [{ address: '93.184.216.34' }]
    );
    expect(node).not.toBeNull();
    expect(seenOpts).toHaveLength(3);
    for (const call of seenOpts) {
      expect(call.redirect).toBe('manual');
    }

    const redirFetch = vi.fn(async () =>
      makeRes({ ok: false, status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data/' } })
    );
    const blocked = await probeLavalinkNode(
      { host: 'lava.example.com', port: 443, password: 'pw', secure: true, providerKey: 'example.com' },
      redirFetch,
      async () => [{ address: '93.184.216.34' }]
    );
    expect(blocked).toBeNull();
    expect(redirFetch).toHaveBeenCalledTimes(1);
  });

  it('discoverPublicLavalinkNodes uses redirect: manual, blocks unsafe redirects, allows safe HTTPS redirect, and stops redirect loops', async () => {
    const publicDns = async () => [{ address: '93.184.216.34' }];

    // 1. Unsafe redirects (http, loopback, metadata IP) must NOT be followed
    for (const badLoc of [
      'http://mirror.example.org/nodes.json',
      'https://127.0.0.1/nodes.json',
      'https://169.254.169.254/latest/meta-data/',
    ]) {
      const calls = [];
      const badFetch = vi.fn(async (url, opts) => {
        calls.push({ url, redirect: opts?.redirect });
        return makeRes({ ok: false, status: 302, headers: { location: badLoc } });
      });

      const res = await discoverPublicLavalinkNodes({
        directoryUrls: ['https://dir.example.com/All'],
        fetchImpl: badFetch,
        dnsLookupImpl: publicDns,
      });
      expect(res).toEqual([]);
      expect(calls).toHaveLength(1);
      expect(calls[0].redirect).toBe('manual');
    }

    // 2. Safe single HTTPS redirect to validated public host succeeds
    const safeCalls = [];
    const safeFetch = vi.fn(async (url, opts) => {
      safeCalls.push({ url, redirect: opts?.redirect });
      if (url === 'https://dir.example.com/All') {
        return makeRes({ ok: false, status: 302, headers: { location: 'https://cdn.example.org/nodes.json' } });
      }
      if (url === 'https://cdn.example.org/nodes.json') {
        return makeRes({
          body: [{ host: 'node.example.net', port: 443, password: 'pw', secure: true, version: 'v4' }],
        });
      }
      if (url.endsWith('/v4/info')) {
        return makeRes({ body: { sourceManagers: ['youtube'] } });
      }
      return makeRes({ body: { loadType: 'search', data: [{ encoded: 'ok' }] } });
    });

    const found = await discoverPublicLavalinkNodes({
      directoryUrls: ['https://dir.example.com/All'],
      fetchImpl: safeFetch,
      dnsLookupImpl: publicDns,
    });
    expect(found).toHaveLength(1);
    expect(found[0].host).toBe('node.example.net');
    expect(safeCalls.every((c) => c.redirect === 'manual')).toBe(true);

    // 3. Redirect loop (> 2 hops) is rejected
    const loopCalls = [];
    const loopFetch = vi.fn(async (url, opts) => {
      loopCalls.push({ url, redirect: opts?.redirect });
      const n = loopCalls.length;
      return makeRes({ ok: false, status: 302, headers: { location: `https://hop${n}.example.org/nodes.json` } });
    });
    const loopRes = await discoverPublicLavalinkNodes({
      directoryUrls: ['https://dir.example.com/All'],
      fetchImpl: loopFetch,
      dnsLookupImpl: publicDns,
    });
    expect(loopRes).toEqual([]);
    expect(loopCalls.length).toBeLessThanOrEqual(3); // initial + at most 2 hops
  });
});
