import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { SCRUBBED_ENV_KEYS, TEST_FAKE_ENV, isLocalhostHost } from './setup/testIsolation.js';

describe('Test Isolation: no .env leak & localhost-only network blocker', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('scrubs production/external env vars and provides fake non-real defaults', () => {
    expect(process.env.NODE_ENV).toBe('test');
    expect(process.env.DOTENV_CONFIG_PATH).toBe('__nonexistent_test_env_file__');
    expect(SCRUBBED_ENV_KEYS.length).toBeGreaterThan(20);
    expect(TEST_FAKE_ENV.DISCORD_CLIENT_ID).toBe('000000000000000000');
    expect(isLocalhostHost('127.0.0.1')).toBe(true);
    expect(isLocalhostHost('localhost')).toBe(true);
    expect(isLocalhostHost('::1')).toBe(true);
    expect(isLocalhostHost('api.upstash.com')).toBe(false);
    expect(isLocalhostHost('169.254.169.254')).toBe(false);
  });

  it('importing backup-redis.mjs and restore-redis.mjs does NOT load root .env into process.env', async () => {
    const watched = [
      'UPSTASH_REDIS_REST_URL',
      'UPSTASH_REDIS_REST_TOKEN',
      'UPSTASH_EMAIL',
      'UPSTASH_API_KEY',
      'UPTIMEROBOT_API_KEY',
      'DISCORD_TOKEN',
    ];
    for (const key of watched) {
      delete process.env[key];
    }

    await import('../scripts/backup-redis.mjs');
    await import('../scripts/restore-redis.mjs');

    for (const key of watched) {
      expect(process.env[key]).toBeUndefined();
    }
  });

  it('blocks outbound fetch, https.get, http.request, and net.connect to non-localhost hosts', async () => {
    await expect(fetch('https://example.com/probe')).rejects.toThrow(/TEST_NETWORK_BLOCKED/);
    expect(() => https.get('https://api.upstash.com/v2/redis/databases')).toThrow(/TEST_NETWORK_BLOCKED/);
    expect(() => http.request('http://169.254.169.254/latest/meta-data/')).toThrow(/TEST_NETWORK_BLOCKED/);
    expect(() => net.connect({ host: '93.184.216.34', port: 443 })).toThrow(/TEST_NETWORK_BLOCKED/);
  });

  it('allows real requests to localhost ephemeral servers', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = server.address().port;
      const res = await fetch(`http://127.0.0.1:${port}/ok`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    } finally {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
    }
  });

  it('keeps vi.spyOn(globalThis, "fetch") and vi.spyOn(https, "get") working cleanly', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ mocked: true }), { status: 200 })
    );
    const fRes = await fetch('https://mocked.example.com/data');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(await fRes.json()).toEqual({ mocked: true });

    const httpsSpy = vi.spyOn(https, 'get').mockImplementationOnce((_url, cb) => {
      const req = new EventEmitter();
      const res = new EventEmitter();
      res.statusCode = 200;
      setImmediate(() => {
        cb(res);
        res.emit('data', '{"ok":1}');
        res.emit('end');
      });
      return req;
    });
    const body = await new Promise((resolve) => {
      https.get('https://mocked.example.com/info', (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve(data));
      });
    });
    expect(httpsSpy).toHaveBeenCalledTimes(1);
    expect(body).toBe('{"ok":1}');
  });
});
