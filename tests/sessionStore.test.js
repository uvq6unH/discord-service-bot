import { describe, it, expect, vi } from 'vitest';
import { UpstashSessionStore } from '../src/sessionStore.js';

describe('UpstashSessionStore (src/sessionStore.js)', () => {
  function createMockClient() {
    const store = new Map();
    return {
      store,
      get: vi.fn(async (key) => store.get(key) ?? null),
      set: vi.fn(async (key, val, ex, ttl) => {
        store.set(key, val);
        return 'OK';
      }),
      del: vi.fn(async (key) => {
        store.delete(key);
        return 1;
      }),
      expire: vi.fn(async (key, ttl) => {
        return 1;
      }),
    };
  }

  it('sets and gets session correctly with default TTL', async () => {
    const client = createMockClient();
    const store = new UpstashSessionStore(client, { ttl: 3600 });
    const sessionData = { user: { id: 'user_123', name: 'Alice' } };

    await new Promise((resolve, reject) => {
      store.set('sid_abc', sessionData, (err) => (err ? reject(err) : resolve()));
    });

    expect(client.set).toHaveBeenCalledWith('sess:sid_abc', JSON.stringify(sessionData), 'EX', 3600);

    const retrieved = await new Promise((resolve, reject) => {
      store.get('sid_abc', (err, sess) => (err ? reject(err) : resolve(sess)));
    });

    expect(retrieved).toEqual(sessionData);
  });

  it('calculates cookie TTL when cookie.expires is set in the future', async () => {
    const client = createMockClient();
    const store = new UpstashSessionStore(client);
    const expires = new Date(Date.now() + 120_000).toISOString(); // 120 seconds in future
    const sessionData = { cookie: { expires }, foo: 'bar' };

    await new Promise((resolve, reject) => {
      store.set('sid_exp', sessionData, (err) => (err ? reject(err) : resolve()));
    });

    expect(client.set).toHaveBeenCalledTimes(1);
    const calledTTL = client.set.mock.calls[0][3];
    expect(calledTTL).toBeGreaterThanOrEqual(118);
    expect(calledTTL).toBeLessThanOrEqual(122);
  });

  it('handles get for non-existent session by returning null without error', async () => {
    const client = createMockClient();
    const store = new UpstashSessionStore(client);

    const result = await new Promise((resolve, reject) => {
      store.get('sid_nonexistent', (err, sess) => (err ? reject(err) : resolve(sess)));
    });

    expect(result).toBeNull();
  });

  it('handles corrupted JSON in store by passing error to callback', async () => {
    const client = createMockClient();
    client.store.set('sess:sid_corrupt', '{invalid json');
    const store = new UpstashSessionStore(client);

    const error = await new Promise((resolve) => {
      store.get('sid_corrupt', (err, sess) => resolve(err));
    });

    expect(error).toBeInstanceOf(SyntaxError);
  });

  it('destroys session via Redis del', async () => {
    const client = createMockClient();
    client.store.set('sess:sid_del', '{"foo":1}');
    const store = new UpstashSessionStore(client);

    await new Promise((resolve, reject) => {
      store.destroy('sid_del', (err) => (err ? reject(err) : resolve()));
    });

    expect(client.del).toHaveBeenCalledWith('sess:sid_del');
    expect(client.store.has('sess:sid_del')).toBe(false);
  });

  it('touches session to refresh Redis expiration', async () => {
    const client = createMockClient();
    const store = new UpstashSessionStore(client, { ttl: 1800 });

    await new Promise((resolve, reject) => {
      store.touch('sid_touch', {}, (err) => (err ? reject(err) : resolve()));
    });

    expect(client.expire).toHaveBeenCalledWith('sess:sid_touch', 1800);
  });

  it('propagates Redis client errors to callback', async () => {
    const client = createMockClient();
    client.get.mockRejectedValue(new Error('Redis connection failure'));
    const store = new UpstashSessionStore(client);

    const error = await new Promise((resolve) => {
      store.get('sid_err', (err, sess) => resolve(err));
    });

    expect(error.message).toContain('Redis connection failure');
  });

  describe('OAuth token encryption (AES-256-GCM v2)', () => {
    const saveEnv = () => ({
      CONFIG_ENCRYPTION_KEY: process.env.CONFIG_ENCRYPTION_KEY,
      CONFIG_ENCRYPTION_PREVIOUS_KEYS: process.env.CONFIG_ENCRYPTION_PREVIOUS_KEYS,
      UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
      NODE_ENV: process.env.NODE_ENV,
    });
    const restoreEnv = (snap) => {
      for (const [k, v] of Object.entries(snap)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    };

    it('encrypts accessToken and refreshToken at rest without mutating in-memory session', async () => {
      const snap = saveEnv();
      process.env.CONFIG_ENCRYPTION_KEY = 'primary-test-encryption-key-32-chars!!';
      delete process.env.CONFIG_ENCRYPTION_PREVIOUS_KEYS;
      try {
        const client = createMockClient();
        const store = new UpstashSessionStore(client, { ttl: 3600 });
        const sessionData = {
          user: {
            id: 'u1',
            accessToken: 'plain-access-secret-xyz',
            refreshToken: 'plain-refresh-secret-abc',
          },
        };

        await new Promise((resolve, reject) => {
          store.set('sid_enc', sessionData, (err) => (err ? reject(err) : resolve()));
        });

        // In-memory session stays plaintext for active request lifecycle
        expect(sessionData.user.accessToken).toBe('plain-access-secret-xyz');
        expect(sessionData.user.refreshToken).toBe('plain-refresh-secret-abc');

        // Redis payload contains v2: ciphertext only
        const rawStored = client.store.get('sess:sid_enc');
        expect(rawStored).not.toContain('plain-access-secret-xyz');
        expect(rawStored).not.toContain('plain-refresh-secret-abc');
        const parsedStored = JSON.parse(rawStored);
        expect(parsedStored.user.accessToken.startsWith('v2:')).toBe(true);
        expect(parsedStored.user.refreshToken.startsWith('v2:')).toBe(true);

        // Round-trip decrypts back identically
        const retrieved = await new Promise((resolve, reject) => {
          store.get('sid_enc', (err, sess) => (err ? reject(err) : resolve(sess)));
        });
        expect(retrieved.user.accessToken).toBe('plain-access-secret-xyz');
        expect(retrieved.user.refreshToken).toBe('plain-refresh-secret-abc');
      } finally {
        restoreEnv(snap);
      }
    });

    it('supports key rotation via CONFIG_ENCRYPTION_PREVIOUS_KEYS', async () => {
      const snap = saveEnv();
      try {
        const client = createMockClient();
        const store = new UpstashSessionStore(client, { ttl: 3600 });
        process.env.CONFIG_ENCRYPTION_KEY = 'old-key-value-at-least-32-chars-long!';
        delete process.env.CONFIG_ENCRYPTION_PREVIOUS_KEYS;

        const sessionData = { user: { id: 'u2', accessToken: 'tok-rotate', refreshToken: 'ref-rotate' } };
        await new Promise((resolve, reject) => {
          store.set('sid_rot', sessionData, (err) => (err ? reject(err) : resolve()));
        });

        // Rotate key
        process.env.CONFIG_ENCRYPTION_KEY = 'new-key-value-at-least-32-chars-long!';
        process.env.CONFIG_ENCRYPTION_PREVIOUS_KEYS = 'old-key-value-at-least-32-chars-long!';

        const retrieved = await new Promise((resolve, reject) => {
          store.get('sid_rot', (err, sess) => (err ? reject(err) : resolve(sess)));
        });
        expect(retrieved.user.accessToken).toBe('tok-rotate');
        expect(retrieved.user.refreshToken).toBe('ref-rotate');

        // Re-save encrypts under new primary key
        await new Promise((resolve, reject) => {
          store.set('sid_rot', retrieved, (err) => (err ? reject(err) : resolve()));
        });
        delete process.env.CONFIG_ENCRYPTION_PREVIOUS_KEYS;
        const afterReencrypt = await new Promise((resolve, reject) => {
          store.get('sid_rot', (err, sess) => (err ? reject(err) : resolve(sess)));
        });
        expect(afterReencrypt.user.accessToken).toBe('tok-rotate');
      } finally {
        restoreEnv(snap);
      }
    });

    it('reads legacy plaintext sessions and encrypts them on the next write', async () => {
      const snap = saveEnv();
      process.env.CONFIG_ENCRYPTION_KEY = 'primary-test-encryption-key-32-chars!!';
      delete process.env.CONFIG_ENCRYPTION_PREVIOUS_KEYS;
      try {
        const client = createMockClient();
        const store = new UpstashSessionStore(client, { ttl: 3600 });
        const legacy = { user: { id: 'u3', accessToken: 'legacy-tok', refreshToken: 'legacy-ref' } };
        client.store.set('sess:sid_legacy', JSON.stringify(legacy));

        const retrieved = await new Promise((resolve, reject) => {
          store.get('sid_legacy', (err, sess) => (err ? reject(err) : resolve(sess)));
        });
        expect(retrieved.user.accessToken).toBe('legacy-tok');
        expect(retrieved.user.refreshToken).toBe('legacy-ref');

        await new Promise((resolve, reject) => {
          store.set('sid_legacy', retrieved, (err) => (err ? reject(err) : resolve()));
        });
        const rawUpdated = client.store.get('sess:sid_legacy');
        expect(rawUpdated).not.toContain('legacy-tok');
        expect(JSON.parse(rawUpdated).user.accessToken.startsWith('v2:')).toBe(true);
      } finally {
        restoreEnv(snap);
      }
    });

    it('returns null and deletes session when decryption fails (forces re-login)', async () => {
      const snap = saveEnv();
      try {
        const client = createMockClient();
        const store = new UpstashSessionStore(client, { ttl: 3600 });
        process.env.CONFIG_ENCRYPTION_KEY = 'key-one-at-least-32-chars-long-value!!';
        delete process.env.CONFIG_ENCRYPTION_PREVIOUS_KEYS;

        await new Promise((resolve, reject) => {
          store.set('sid_bad', { user: { id: 'u4', accessToken: 'secret-tok' } }, (err) => (err ? reject(err) : resolve()));
        });

        // Wrong key without previous key
        process.env.CONFIG_ENCRYPTION_KEY = 'completely-different-key-32-chars-long';
        const retrieved = await new Promise((resolve, reject) => {
          store.get('sid_bad', (err, sess) => (err ? reject(err) : resolve(sess)));
        });
        expect(retrieved).toBeNull();
        expect(client.del).toHaveBeenCalledWith('sess:sid_bad');
      } finally {
        restoreEnv(snap);
      }
    });

    it('preserves plaintext round-trip in dev mode when no encryption key is configured', async () => {
      const snap = saveEnv();
      process.env.NODE_ENV = 'test';
      delete process.env.CONFIG_ENCRYPTION_KEY;
      delete process.env.CONFIG_ENCRYPTION_PREVIOUS_KEYS;
      delete process.env.UPSTASH_REDIS_REST_TOKEN;
      try {
        const client = createMockClient();
        const store = new UpstashSessionStore(client, { ttl: 3600 });
        const sessionData = { user: { id: 'u5', accessToken: 'dev-plain-tok', refreshToken: 'dev-plain-ref' } };

        await new Promise((resolve, reject) => {
          store.set('sid_dev', sessionData, (err) => (err ? reject(err) : resolve()));
        });
        expect(client.store.get('sess:sid_dev')).toContain('dev-plain-tok');

        const retrieved = await new Promise((resolve, reject) => {
          store.get('sid_dev', (err, sess) => (err ? reject(err) : resolve(sess)));
        });
        expect(retrieved.user.accessToken).toBe('dev-plain-tok');
      } finally {
        restoreEnv(snap);
      }
    });
  });
});
