import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Jimp } from 'jimp';
import { readRemoteJimpImage, getCachedBitmapFonts, _resetBitmapFontsCacheForTest } from '../src/utils/jimpRemote.js';
import {
  initLavalink,
  migratePlayersFromNode,
  _resetLavalinkForTest,
  _setLavalinkManagerForTest,
} from '../src/bot/music/lavalink.js';
import { handleMusicCommand } from '../src/bot/commands/handlers/music.js';

describe('Phase 3.2–3.4 Performance & Cleanup', () => {
  afterEach(() => {
    _resetLavalinkForTest();
    _resetBitmapFontsCacheForTest();
    vi.restoreAllMocks();
  });

  it('P3.2: removes dead dashboard/src/types.ts, dashboard/tokens, and unused Tailwind v4 with :focus-visible preserved', () => {
    const root = process.cwd();
    expect(fs.existsSync(path.join(root, 'dashboard/src/types.ts'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'dashboard/tokens'))).toBe(false);

    const css = fs.readFileSync(path.join(root, 'dashboard/src/design/index.css'), 'utf8');
    expect(css).not.toContain('@import "tailwindcss"');
    expect(css).toContain(':focus-visible');

    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'dashboard/package.json'), 'utf8'));
    expect(pkg.devDependencies?.tailwindcss).toBeUndefined();
    expect(pkg.devDependencies?.['@tailwindcss/vite']).toBeUndefined();
  });

  it('P3.3: migratePlayersFromNode migrates active players to healthy node and destroys when none exist', async () => {
    const nodeA = { id: 'pub:a:443:tls', options: { id: 'pub:a:443:tls', host: 'a.example', port: 443 }, connected: false, stats: { players: 1 } };
    const nodeB = { id: 'pub:b:443:tls', options: { id: 'pub:b:443:tls', host: 'b.example', port: 443 }, connected: true, stats: { players: 0 } };
    const playerA = {
      guildId: 'g1',
      node: nodeA,
      changeNode: vi.fn(async () => undefined),
      destroy: vi.fn(async () => undefined),
      get: vi.fn(() => ({ send: vi.fn(async () => undefined) })),
    };

    const mgr = {
      nodeManager: { nodes: new Map([[nodeA.id, nodeA], [nodeB.id, nodeB]]) },
      players: new Map([['g1', playerA]]),
    };
    _setLavalinkManagerForTest(mgr, [
      [nodeA.id, { score: 80, trackErrors: 0 }],
      [nodeB.id, { score: 90, trackErrors: 0 }],
    ]);

    const res1 = await migratePlayersFromNode(nodeA.id);
    expect(res1).toEqual({ migrated: 1, destroyed: 0 });
    expect(playerA.changeNode).toHaveBeenCalledWith(nodeB);
    expect(playerA.destroy).not.toHaveBeenCalled();

    // No healthy replacement node left -> destroys player so VC does not hang
    nodeB.connected = false;
    playerA.changeNode.mockClear();
    const res2 = await migratePlayersFromNode(nodeA.id);
    expect(res2).toEqual({ migrated: 0, destroyed: 1 });
    expect(playerA.destroy).toHaveBeenCalledTimes(1);
  });

  it('P3.3: trackError circuit breaker halts skipping at 3 consecutive errors and resets on trackStart; playerCreate preserves custom volume', async () => {
    const prevHost = process.env.LAVALINK_HOST;
    const prevPass = process.env.LAVALINK_PASSWORD;
    process.env.LAVALINK_HOST = 'lava.example.internal';
    process.env.LAVALINK_PASSWORD = 'super-strong-test-password';

    try {
      const client = { user: { id: '123456789012345678', username: 'Bot' }, stateStore: null };
      const manager = await initLavalink(client);
      expect(manager).toBeTruthy();

      // Test playerCreate preserves custom volume
      const customPlayerState = new Map();
      const customPlayer = {
        guildId: 'g_vol',
        volume: 35,
        set: (k, v) => customPlayerState.set(k, v),
        get: (k) => customPlayerState.get(k),
        setVolume: vi.fn(async () => undefined),
      };
      manager.emit('playerCreate', customPlayer);
      expect(customPlayer.setVolume).not.toHaveBeenCalled();

      // Undefined volume defaults to 70
      const defaultPlayer = {
        guildId: 'g_def',
        volume: undefined,
        set: vi.fn(),
        get: vi.fn(),
        setVolume: vi.fn(async () => undefined),
      };
      manager.emit('playerCreate', defaultPlayer);
      expect(defaultPlayer.setVolume).toHaveBeenCalledWith(70);

      // Test trackError circuit breaker
      const state = new Map();
      const send = vi.fn(async () => undefined);
      state.set('textChannel', { send });
      const errPlayer = {
        guildId: 'g_err',
        queue: { tracks: [{ info: { title: 'x' } }] },
        get: (k) => state.get(k),
        set: (k, v) => state.set(k, v),
        skip: vi.fn(async () => undefined),
        stopPlaying: vi.fn(async () => undefined),
        destroy: vi.fn(async () => undefined),
      };
      manager.emit('trackError', errPlayer, { info: { title: 'Bad 1' } }, { exception: { message: 'boom' } });
      manager.emit('trackError', errPlayer, { info: { title: 'Bad 2' } }, { exception: { message: 'boom' } });
      expect(errPlayer.skip).toHaveBeenCalledTimes(2);
      expect(errPlayer.stopPlaying).not.toHaveBeenCalled();

      manager.emit('trackError', errPlayer, { info: { title: 'Bad 3' } }, { exception: { message: 'boom' } });
      expect(errPlayer.skip).toHaveBeenCalledTimes(2);
      expect(errPlayer.stopPlaying).toHaveBeenCalledTimes(1);
      expect(errPlayer.queue.tracks).toHaveLength(0);

      // Reset on trackStart
      manager.emit('trackStart', errPlayer, { info: { title: 'Good', uri: 'https://x', author: 'a', duration: 1000 } });
      expect(errPlayer.get('consecutiveTrackErrors')).toBe(0);
    } finally {
      if (prevHost === undefined) delete process.env.LAVALINK_HOST;
      else process.env.LAVALINK_HOST = prevHost;
      if (prevPass === undefined) delete process.env.LAVALINK_PASSWORD;
      else process.env.LAVALINK_PASSWORD = prevPass;
    }
  });

  it('P3.3: music handler skips while paused, displays info.duration in queue, and awaits player.queue.add', async () => {
    let addResolved = false;
    const player = {
      playing: false,
      paused: true,
      connected: true,
      voiceChannelId: 'vc1',
      queue: {
        current: {
          info: { title: 'Song A', uri: 'https://example.com/a', duration: 185_000, length: undefined },
          requester: { id: 'u1' },
        },
        tracks: [
          { info: { title: 'Song B', uri: 'https://example.com/b', duration: 65_000, length: undefined }, requester: { id: 'u2' } },
        ],
        add: vi.fn(async () => {
          await new Promise((r) => setTimeout(r, 15));
          addResolved = true;
        }),
      },
      set: vi.fn(),
      connect: vi.fn(async () => undefined),
      search: vi.fn(async () => ({
        loadType: 'track',
        tracks: [{ info: { title: 'Song C', uri: 'https://example.com/c', duration: 120_000 } }],
      })),
      play: vi.fn(async () => {
        expect(addResolved).toBe(true);
      }),
      skip: vi.fn(async () => undefined),
    };
    const fakeMgr = {
      nodeManager: { nodes: new Map([['n1', { id: 'n1', connected: true }]]) },
      getPlayer: () => player,
    };
    _setLavalinkManagerForTest(fakeMgr, [['n1', { isPrivate: true, score: 100 }]]);

    const reply = vi.fn(async () => ({ edit: vi.fn(async () => undefined) }));
    const baseMsg = {
      guild: { id: 'g1', members: { me: { id: 'bot' } } },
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
        commands: [
          { name: 'skip', type: 'musicskip', enabled: true },
          { name: 'queue', type: 'musicqueue', enabled: true },
          { name: 'play', type: 'musicplay', enabled: true },
        ],
      },
    };

    await handleMusicCommand({ message: baseMsg, subcommand: 'skip', args: '', config });
    expect(player.skip).toHaveBeenCalledTimes(1);

    reply.mockClear();
    await handleMusicCommand({ message: baseMsg, subcommand: 'queue', args: '', config });
    const queueEmbed = reply.mock.calls[0][0].embeds[0].toJSON();
    expect(queueEmbed.description).toContain('3:05');
    expect(queueEmbed.description).toContain('1:05');
    expect(queueEmbed.description).not.toContain('?:??');

    player.paused = false;
    player.playing = false;
    await handleMusicCommand({ message: baseMsg, subcommand: 'play', args: 'https://example.com/c', config });
    expect(player.queue.add).toHaveBeenCalledTimes(1);
    expect(player.play).toHaveBeenCalledTimes(1);
  });

  it('P3.4: readRemoteJimpImage validates URL, status, size limits, and decodes valid PNG; getCachedBitmapFonts memoizes', async () => {
    await expect(readRemoteJimpImage('ftp://bad.example/x.png')).rejects.toThrow(/Invalid image URL/);

    const tinyImg = new Jimp({ width: 4, height: 4, color: 0xff0000ff });
    const pngBuf = await tinyImg.getBuffer('image/png');

    vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response('nope', { status: 404 }))
      .mockResolvedValueOnce(new Response(pngBuf, { status: 200, headers: { 'content-length': '99999999' } }))
      .mockResolvedValueOnce(new Response(pngBuf, { status: 200, headers: { 'content-type': 'image/png' } }));

    await expect(readRemoteJimpImage('https://example.com/missing.png')).rejects.toThrow(/HTTP 404/);
    await expect(readRemoteJimpImage('https://example.com/huge.png', { maxBytes: 4096 })).rejects.toThrow(/max size/);
    const decoded = await readRemoteJimpImage('https://example.com/ok.png');
    expect(decoded.width).toBe(4);
    expect(decoded.height).toBe(4);

    // Memoization returns the exact same Promise & font tuple
    const p1 = getCachedBitmapFonts();
    const p2 = getCachedBitmapFonts();
    expect(p1).toBe(p2);
    const fonts = await p1;
    expect(fonts).toHaveLength(3);
  });
});
