import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import * as lavalinkMod from '../src/bot/music/lavalink.js';
import { handleMusicCommand } from '../src/bot/commands/handlers/music.js';
import { defaultConfig } from '../src/configDefaults.js';

const {
  resolveLavalinkMode,
  isSafePublicLavalinkHost,
  rootProviderKey,
  normalizePublicNodeCandidate,
  discoverPublicLavalinkNodes,
  selectBestLavalinkNode,
  ensureLavalinkNodes,
  _resetLavalinkForTest,
  _setLavalinkManagerForTest,
} = lavalinkMod;

function makeJsonRes(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Hybrid Lavalink v4 Auto-Discovery & Self-Healing', () => {
  afterEach(() => {
    _resetLavalinkForTest();
    vi.restoreAllMocks();
  });

  it('resolveLavalinkMode resolves auto_public, disabled, local, private, and hybrid accurately', () => {
    expect(resolveLavalinkMode({})).toBe('auto_public');
    expect(resolveLavalinkMode({ LAVALINK_HOST: '' })).toBe('auto_public');
    expect(resolveLavalinkMode({ LAVALINK_HOST: 'auto' })).toBe('auto_public');
    expect(resolveLavalinkMode({ LAVALINK_HOST: 'AUTO' })).toBe('auto_public');
    expect(resolveLavalinkMode({ LAVALINK_PUBLIC_FALLBACK: 'true' })).toBe('auto_public');
    expect(resolveLavalinkMode({ LAVALINK_HOST: '', LAVALINK_PUBLIC_FALLBACK: 'true' })).toBe('auto_public');
    expect(resolveLavalinkMode({ LAVALINK_HOST: 'auto', LAVALINK_PUBLIC_FALLBACK: 'true' })).toBe('auto_public');
    expect(resolveLavalinkMode({ LAVALINK_PUBLIC_FALLBACK: 'false' })).toBe('disabled');
    expect(resolveLavalinkMode({ LAVALINK_HOST: 'auto', LAVALINK_PUBLIC_FALLBACK: 'false' })).toBe('disabled');
    expect(resolveLavalinkMode({ LAVALINK_HOST: 'localhost' })).toBe('local');
    expect(resolveLavalinkMode({ LAVALINK_HOST: '127.0.0.1' })).toBe('local');
    expect(resolveLavalinkMode({ LAVALINK_HOST: 'lava.my-vps.com' })).toBe('private');
    expect(resolveLavalinkMode({ LAVALINK_HOST: 'lava.my-vps.com', LAVALINK_PUBLIC_FALLBACK: 'false' })).toBe('private');
    expect(resolveLavalinkMode({ LAVALINK_HOST: 'lava.my-vps.com', LAVALINK_PUBLIC_FALLBACK: 'true' })).toBe('hybrid');
  });

  it('render.yaml and .env.example enable LAVALINK_PUBLIC_FALLBACK=true while no private node is configured', () => {
    const renderYaml = fs.readFileSync(path.resolve('render.yaml'), 'utf8');
    expect(renderYaml).toMatch(/^\s*-\s*key:\s*LAVALINK_PUBLIC_FALLBACK\s*\r?\n\s*value:\s*"true"/m);

    const envExample = fs.readFileSync(path.resolve('.env.example'), 'utf8');
    expect(envExample).toMatch(/^LAVALINK_PUBLIC_FALLBACK=true\b/m);
  });

  it('ensureLavalinkNodes never calls public directory in private or disabled mode even with 0 connected nodes', async () => {
    const nm = new EventEmitter();
    nm.nodes = new Map();
    nm.deleteNode = vi.fn();
    nm.createNode = vi.fn();
    _setLavalinkManagerForTest({ nodeManager: nm, initiated: false }, []);

    const spyFetch = vi.fn();
    const privateCount = await ensureLavalinkNodes({
      force: true,
      env: { LAVALINK_HOST: 'private.example.com' },
      fetchImpl: spyFetch,
    });
    expect(privateCount).toBe(0);
    expect(spyFetch).not.toHaveBeenCalled();

    const disabledCount = await ensureLavalinkNodes({
      force: true,
      env: { LAVALINK_PUBLIC_FALLBACK: 'false' },
      fetchImpl: spyFetch,
    });
    expect(disabledCount).toBe(0);
    expect(spyFetch).not.toHaveBeenCalled();
  });

  it('musicplay returns a clear message without crashing or discovering public nodes when private node is offline', async () => {
    const prevHost = process.env.LAVALINK_HOST;
    const prevFallback = process.env.LAVALINK_PUBLIC_FALLBACK;
    process.env.LAVALINK_HOST = 'private.example.com';
    delete process.env.LAVALINK_PUBLIC_FALLBACK;

    try {
      const nm = { nodes: new Map() };
      const mgr = {
        nodeManager: nm,
        getPlayer: vi.fn(() => null),
        createPlayer: vi.fn(),
      };
      _setLavalinkManagerForTest(mgr);

      const ensureSpy = vi.spyOn(lavalinkMod, 'ensureLavalinkNodes');
      const replies = [];
      const message = {
        guild: { id: 'g_private_offline', members: { me: { voice: { channelId: null } } } },
        channel: { id: 'txt_1' },
        member: {
          id: 'u1',
          voice: { channel: { id: 'vc1', permissionsFor: () => ({ has: () => true }) }, channelId: 'vc1' },
          permissions: { has: () => true },
        },
        author: { id: 'u1', username: 'Tester' },
        client: { configStore: {}, stateStore: null },
        reply: vi.fn(async (p) => {
          replies.push(p);
          return { edit: vi.fn(async () => null) };
        }),
      };

      await handleMusicCommand({
        message,
        subcommand: 'play',
        args: 'test song',
        config: { ...defaultConfig, musicEnabled: true, musicPrefix: 'hb' },
      });

      expect(ensureSpy).not.toHaveBeenCalled();
      expect(mgr.createPlayer).not.toHaveBeenCalled();
      expect(replies[0]).toMatch(/Lavalink|nhạc riêng/i);
    } finally {
      if (prevHost === undefined) delete process.env.LAVALINK_HOST;
      else process.env.LAVALINK_HOST = prevHost;
      if (prevFallback === undefined) delete process.env.LAVALINK_PUBLIC_FALLBACK;
      else process.env.LAVALINK_PUBLIC_FALLBACK = prevFallback;
    }
  });

  it('isSafePublicLavalinkHost blocks SSRF/private/loopback/internal hosts and allows valid public hosts', () => {
    for (const bad of [
      '',
      null,
      'localhost',
      'sub.localhost',
      'redis.internal',
      'printer.local',
      '127.0.0.1',
      '10.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      '[::1]',
      'http://evil.com',
      'evil.com/path',
    ]) {
      expect(isSafePublicLavalinkHost(bad)).toBe(false);
    }

    expect(isSafePublicLavalinkHost('lavalinkv4.serenetia.com')).toBe(true);
    expect(isSafePublicLavalinkHost('lava-v4.millohost.my.id')).toBe(true);
    expect(isSafePublicLavalinkHost('8.8.8.8')).toBe(true);
  });

  it('rootProviderKey groups subdomains including 2-level public suffixes', () => {
    expect(rootProviderKey('lavalink.triniumhost.com')).toBe('triniumhost.com');
    expect(rootProviderKey('lavalink-v4.triniumhost.com')).toBe('triniumhost.com');
    expect(rootProviderKey('lava-v4.millohost.my.id')).toBe('millohost.my.id');
    expect(rootProviderKey('lava-v4.ajieblogs.eu.org')).toBe('ajieblogs.eu.org');
  });

  it('normalizePublicNodeCandidate enforces v4, valid port, password, and SSRF guard', () => {
    expect(normalizePublicNodeCandidate({ host: 'lava.ex.com', port: 443, password: 'pw', secure: true, version: 'v3' })).toBeNull();
    expect(normalizePublicNodeCandidate({ host: '127.0.0.1', port: 2333, password: 'pw', version: 'v4' })).toBeNull();
    expect(normalizePublicNodeCandidate({ host: 'lava.ex.com', port: 0, password: 'pw', version: 'v4' })).toBeNull();
    expect(normalizePublicNodeCandidate({ host: 'lava.ex.com', port: 443, password: '', version: 'v4' })).toBeNull();
    expect(normalizePublicNodeCandidate({ host: 'lava-v4.ex.com', port: 443, password: 'pw', secure: true, version: 'v4' })).toEqual({
      host: 'lava-v4.ex.com',
      port: 443,
      password: 'pw',
      secure: true,
      providerKey: 'ex.com',
      id: 'pub:lava-v4.ex.com:443:tls',
    });
  });

  it('discoverPublicLavalinkNodes probes /v4/info + ytsearch/scsearch, falls back to mirror, and deduplicates providers', async () => {
    const directoryEntries = [
      // Non-v4 & SSRF should be filtered before probing
      { host: 'lava-v3.old.com', port: 80, password: 'p', secure: false, version: 'v3' },
      { host: '169.254.169.254', port: 80, password: 'p', secure: false, version: 'v4' },
      // Dead node (500 on /v4/info)
      { host: 'dead.example.net', port: 443, password: 'p', secure: true, version: 'v4' },
      // Broken search node (info ok, both yt & sc fail)
      { host: 'broken-search.example.net', port: 443, password: 'p', secure: true, version: 'v4' },
      // Provider A duplicate endpoints (port 80 insecure vs port 443 SSL) -> keep 443 SSL
      { host: 'lava.serenetia.com', port: 80, password: 'p', secure: false, version: 'v4' },
      { host: 'lava.serenetia.com', port: 443, password: 'p', secure: true, version: 'v4' },
      // Provider B (only ytOk, no scOk)
      { host: 'lava-a.triniumhost.com', port: 2333, password: 'p', secure: false, version: 'v4' },
      { host: 'lava-b.triniumhost.com', port: 443, password: 'p', secure: true, version: 'v4' },
      // Provider C (ccTLD .my.id, yt + sc + spotify)
      { host: 'lava-v4.millohost.my.id', port: 443, password: 'p', secure: true, version: 'v4' },
      // Provider D (sc only, lower score than A/B/C -> dropped by maxNodes=3)
      { host: 'sconly.example.org', port: 80, password: 'p', secure: false, version: 'v4' },
    ];

    const probedUrls = [];
    const mockFetch = vi.fn(async (url) => {
      probedUrls.push(url);
      if (url === 'https://primary.invalid/All') {
        return makeJsonRes({ error: 'down' }, 503);
      }
      if (url === 'https://mirror.example/nodes.json') {
        return makeJsonRes(directoryEntries);
      }
      const parsedUrl = new URL(url);
      const host = parsedUrl.hostname;
      const pathname = parsedUrl.pathname;
      if (host === 'dead.example.net') {
        return makeJsonRes({ error: 'dead' }, 500);
      }
      if (host === 'broken-search.example.net') {
        if (pathname.endsWith('/v4/info')) return makeJsonRes({ sourceManagers: ['youtube', 'soundcloud'] });
        return makeJsonRes({ loadType: 'error', data: { message: 'blocked' } });
      }
      if (host === 'lava.serenetia.com' || host === 'lava-v4.millohost.my.id') {
        if (pathname.endsWith('/v4/info')) return makeJsonRes({ sourceManagers: ['youtube', 'soundcloud', 'spotify'] });
        return makeJsonRes({ loadType: 'search', data: [{ encoded: 'track1' }] });
      }
      if (host === 'lava-a.triniumhost.com' || host === 'lava-b.triniumhost.com') {
        if (pathname.endsWith('/v4/info')) return makeJsonRes({ sourceManagers: ['youtube', 'soundcloud'] });
        if (parsedUrl.search.includes('ytsearch')) return makeJsonRes({ loadType: 'search', data: [{ encoded: 'yt1' }] });
        return makeJsonRes({ loadType: 'empty', data: [] });
      }
      if (host === 'sconly.example.org') {
        if (pathname.endsWith('/v4/info')) return makeJsonRes({ sourceManagers: ['soundcloud'] });
        if (parsedUrl.search.includes('scsearch')) return makeJsonRes({ loadType: 'search', data: [{ encoded: 'sc1' }] });
        return makeJsonRes({ loadType: 'empty', data: [] });
      }
      return makeJsonRes({}, 404);
    });

    const nodes = await discoverPublicLavalinkNodes({
      maxNodes: 3,
      directoryUrls: ['https://primary.invalid/All', 'https://mirror.example/nodes.json'],
      fetchImpl: mockFetch,
    });

    expect(probedUrls.some((u) => new URL(u).hostname === '169.254.169.254')).toBe(false);
    expect(probedUrls.some((u) => new URL(u).hostname === 'lava-v3.old.com')).toBe(false);
    expect(nodes).toHaveLength(3);

    // Distinct providers only
    const providers = new Set(nodes.map((n) => n.providerKey));
    expect(providers.size).toBe(3);
    expect(nodes.some((n) => n.host === 'lava.serenetia.com' && n.secure === true && n.port === 443)).toBe(true);
    expect(nodes.some((n) => n.host === 'lava-b.triniumhost.com' && n.secure === true)).toBe(true);
    expect(nodes.some((n) => n.host === 'lava-v4.millohost.my.id')).toBe(true);
  });

  it('selectBestLavalinkNode prefers private node and penalizes public nodes with recent trackErrors', () => {
    const priv = { id: 'main', options: { id: 'main' }, connected: true, stats: { players: 2 } };
    const pubA = { id: 'pub:a:443:tls', options: { id: 'pub:a:443:tls' }, connected: true, stats: { players: 0 } };
    const pubB = { id: 'pub:b:443:tls', options: { id: 'pub:b:443:tls' }, connected: true, stats: { players: 0 } };

    const nodesMap = new Map([
      ['main', priv],
      ['pub:a:443:tls', pubA],
      ['pub:b:443:tls', pubB],
    ]);

    _setLavalinkManagerForTest({ nodeManager: { nodes: nodesMap } }, [
      ['main', { isPrivate: true, score: 200 }],
      ['pub:a:443:tls', { isPrivate: false, score: 90, trackErrors: 0 }],
      ['pub:b:443:tls', { isPrivate: false, score: 85, trackErrors: 0 }],
    ]);

    expect(selectBestLavalinkNode()?.id).toBe('main');

    // When private node disconnects, pubA (score 90) wins over pubB (score 85)
    priv.connected = false;
    expect(selectBestLavalinkNode()?.id).toBe('pub:a:443:tls');

    // When pubA accrues recent trackErrors, penalty (-25 each) switches selection to pubB
    _setLavalinkManagerForTest({ nodeManager: { nodes: nodesMap } }, [
      ['main', { isPrivate: true, score: 200 }],
      ['pub:a:443:tls', { isPrivate: false, score: 90, trackErrors: 2, lastErrorAt: Date.now() }],
      ['pub:b:443:tls', { isPrivate: false, score: 85, trackErrors: 0 }],
    ]);
    expect(selectBestLavalinkNode()?.id).toBe('pub:b:443:tls');
  });

  it('ensureLavalinkNodes prunes dead public nodes, respects hybrid mode, and registers new nodes', async () => {
    const nm = new EventEmitter();
    const deadPub = { id: 'pub:dead.example:443:tls', options: { id: 'pub:dead.example:443:tls', host: 'dead.example', port: 443, secure: true }, connected: false };
    nm.nodes = new Map([[deadPub.id, deadPub]]);
    nm.deleteNode = vi.fn((id) => nm.nodes.delete(id));
    nm.createNode = vi.fn((opts) => {
      const node = {
        id: opts.id,
        options: opts,
        connected: false,
        connect: vi.fn(async () => {
          node.connected = true;
          nm.emit('connect', node);
        }),
      };
      nm.nodes.set(opts.id, node);
      return node;
    });

    const mgr = { nodeManager: nm, initiated: false };
    _setLavalinkManagerForTest(mgr, [[deadPub.id, { isPrivate: false, score: 50, host: 'dead.example', port: 443, secure: true }]]);

    // Hybrid mode with connected private node should skip public discovery completely
    const privNode = { id: 'main', options: { id: 'main' }, connected: true };
    nm.nodes.set('main', privNode);
    _setLavalinkManagerForTest(mgr, [
      ['main', { isPrivate: true, score: 200 }],
      [deadPub.id, { isPrivate: false, score: 50, host: 'dead.example', port: 443, secure: true }],
    ]);
    const spyFetch = vi.fn();
    const hybridCount = await ensureLavalinkNodes({
      env: { LAVALINK_HOST: 'my-node.example.com' },
      fetchImpl: spyFetch,
    });
    expect(hybridCount).toBe(1);
    expect(spyFetch).not.toHaveBeenCalled();

    // Auto public mode prunes dead node and connects healthy discovered node
    nm.nodes.delete('main');
    const mockFetch = vi.fn(async (url) => {
      if (url.endsWith('/All')) {
        return makeJsonRes([{ host: 'fresh.provider.net', port: 443, password: 'pub', secure: true, version: 'v4' }]);
      }
      if (url.endsWith('/v4/info')) {
        return makeJsonRes({ sourceManagers: ['youtube', 'soundcloud'] });
      }
      return makeJsonRes({ loadType: 'search', data: [{ encoded: 't1' }] });
    });

    const count = await ensureLavalinkNodes({
      env: { LAVALINK_DIRECTORY_URLS: 'https://dir.test/All' },
      fetchImpl: mockFetch,
    });

    expect(nm.deleteNode).toHaveBeenCalledWith(deadPub.id, true);
    expect(nm.createNode).toHaveBeenCalledWith(expect.objectContaining({
      id: 'pub:fresh.provider.net:443:tls',
      host: 'fresh.provider.net',
      port: 443,
      secure: true,
    }));
    expect(count).toBe(1);
    expect(mgr.initiated).toBe(true);
  });

  it('musicplay triggers on-demand ensureLavalinkNodes({ force: true }) when 0 nodes are connected', async () => {
    const connectedNode = { id: 'pub:live:443:tls', connected: true };
    const nm = { nodes: new Map() };
    const track = { info: { title: 'Test Song', author: 'Artist', duration: 180000, sourceName: 'youtube', uri: 'https://example.com' }, requester: { id: 'u1' } };
    const player = {
      connected: true,
      playing: false,
      paused: false,
      queue: { current: null, tracks: [], add: vi.fn() },
      get: vi.fn(() => false),
      set: vi.fn(),
      connect: vi.fn(async () => null),
      play: vi.fn(async () => null),
      search: vi.fn(async () => ({ loadType: 'search', tracks: [track] })),
    };

    const mgr = {
      nodeManager: nm,
      getPlayer: vi.fn(() => null),
      createPlayer: vi.fn(async () => player),
    };
    _setLavalinkManagerForTest(mgr);

    const ensureSpy = vi.spyOn(lavalinkMod, 'ensureLavalinkNodes').mockImplementation(async () => {
      nm.nodes.set(connectedNode.id, connectedNode);
      return 1;
    });

    const replies = [];
    const message = {
      guild: { id: 'g_on_demand', members: { me: { voice: { channelId: null } } } },
      channel: { id: 'txt_1' },
      member: {
        id: 'u1',
        voice: { channel: { id: 'vc1', permissionsFor: () => ({ has: () => true }) }, channelId: 'vc1' },
        permissions: { has: () => true },
      },
      author: { id: 'u1', username: 'Tester' },
      client: { configStore: {}, stateStore: null },
      reply: vi.fn(async (p) => {
        replies.push(p);
        return { edit: vi.fn(async () => null) };
      }),
    };

    await handleMusicCommand({
      message,
      subcommand: 'play',
      args: 'lofi beats',
      config: { ...defaultConfig, musicEnabled: true, musicPrefix: 'hb' },
    });

    expect(ensureSpy).toHaveBeenCalledWith({ force: true });
    expect(mgr.createPlayer).toHaveBeenCalledWith(expect.objectContaining({
      guildId: 'g_on_demand',
      node: connectedNode,
    }));
    expect(player.play).toHaveBeenCalled();
  });

  it('swallows deferred WebSocket close-before-open error when pruning a dead public node', async () => {
    const fakeSocket = new EventEmitter();
    fakeSocket.readyState = 0;
    fakeSocket.close = vi.fn(() => {
      process.nextTick(() => {
        fakeSocket.emit('error', new Error('WebSocket was closed before the connection was established'));
      });
    });

    const nm = new EventEmitter();
    const stalePub = {
      id: 'pub:stale.example:443:tls',
      options: { id: 'pub:stale.example:443:tls', host: 'stale.example', port: 443, secure: true },
      connected: false,
      socket: fakeSocket,
    };
    nm.nodes = new Map([[stalePub.id, stalePub]]);
    nm.deleteNode = vi.fn((id) => {
      const target = nm.nodes.get(id);
      target?.socket?.close(1000, 'Node-Destroy');
      target?.socket?.removeAllListeners();
      nm.nodes.delete(id);
    });
    nm.createNode = vi.fn(() => ({ id: 'pub:new', connected: false, connect: vi.fn(async () => null) }));

    const mgr = { nodeManager: nm, initiated: false };
    _setLavalinkManagerForTest(mgr, [
      [stalePub.id, { isPrivate: false, score: 50, host: 'stale.example', port: 443, secure: true, createdAt: Date.now() - 30_000 }],
    ]);

    const uncaughtSpy = vi.fn();
    process.once('uncaughtException', uncaughtSpy);
    try {
      await ensureLavalinkNodes({
        env: { LAVALINK_DIRECTORY_URLS: 'https://dir.test/All' },
        fetchImpl: vi.fn(async () => makeJsonRes([])),
      });
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('uncaughtException', uncaughtSpy);
    }

    expect(nm.deleteNode).toHaveBeenCalledWith(stalePub.id, true);
    expect(fakeSocket.close).toHaveBeenCalledTimes(1);
    expect(uncaughtSpy).not.toHaveBeenCalled();
  });

  it('skips pruning freshly-created public nodes still in CONNECTING state', async () => {
    const connectingSocket = new EventEmitter();
    connectingSocket.readyState = 0;

    const nm = new EventEmitter();
    const connectingPub = {
      id: 'pub:connecting.example:443:tls',
      options: { id: 'pub:connecting.example:443:tls', host: 'connecting.example', port: 443, secure: true },
      connected: false,
      socket: connectingSocket,
    };
    nm.nodes = new Map([[connectingPub.id, connectingPub]]);
    nm.deleteNode = vi.fn((id) => nm.nodes.delete(id));
    nm.createNode = vi.fn();

    const mgr = { nodeManager: nm, initiated: false };
    _setLavalinkManagerForTest(mgr, [
      [connectingPub.id, { isPrivate: false, score: 90, host: 'connecting.example', port: 443, secure: true, createdAt: Date.now() }],
    ]);

    await ensureLavalinkNodes({
      env: { LAVALINK_DIRECTORY_URLS: 'https://dir.test/All' },
      fetchImpl: vi.fn(async () => makeJsonRes([])),
    });

    expect(nm.deleteNode).not.toHaveBeenCalled();
    expect(nm.nodes.has(connectingPub.id)).toBe(true);
  });
});
