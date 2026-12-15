import { describe, it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runStagingCleanup } from '../scripts/staging-redis-integration.mjs';

const execFileAsync = promisify(execFile);

function globToRegExp(pattern) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function createMockStagingRedis() {
  const kv = new Map();
  const sets = new Map();
  const lists = new Map();

  return {
    kv,
    sets,
    lists,
    async get(key) {
      return kv.has(key) ? kv.get(key) : null;
    },
    async set(key, val, ...args) {
      if (args.includes('NX') && kv.has(key)) return null;
      kv.set(key, typeof val === 'string' ? val : JSON.stringify(val));
      return 'OK';
    },
    async del(key) {
      let deleted = 0;
      if (kv.delete(key)) deleted = 1;
      if (sets.delete(key)) deleted = 1;
      if (lists.delete(key)) deleted = 1;
      return deleted;
    },
    async keys(pattern) {
      const re = globToRegExp(pattern);
      const matched = new Set();
      for (const k of kv.keys()) {
        if (re.test(k)) matched.add(k);
      }
      for (const k of sets.keys()) {
        if (re.test(k)) matched.add(k);
      }
      return Array.from(matched);
    },
    async srem(key, member) {
      const s = sets.get(key);
      if (!s) return 0;
      return s.delete(member) ? 1 : 0;
    },
    async lrange(key, start, stop) {
      const list = lists.get(key) ?? [];
      if (list.length === 0) return [];
      const normStart = start < 0 ? Math.max(0, list.length + start) : start;
      const normStop = stop < 0 ? list.length + stop : stop;
      if (normStart > normStop || normStart >= list.length) return [];
      return list.slice(normStart, normStop + 1);
    },
    async _request(cmd) {
      const [op, key, countRaw, target] = cmd;
      if (op === 'LREM') {
        const list = lists.get(key) ?? [];
        const count = Number(countRaw);
        if (count === 0) {
          const remaining = list.filter((item) => item !== target);
          const removed = list.length - remaining.length;
          lists.set(key, remaining);
          return removed;
        }
      }
      throw new Error(`Unsupported mock command: ${op}`);
    },
    async eval(script, _numKeys, key, arg) {
      if (script.includes('redis.call("del",KEYS[1])')) {
        if (kv.get(key) === arg) {
          kv.delete(key);
          return 1;
        }
        return 0;
      }
      return 0;
    }
  };
}

describe('Staging Harness Cleanup Safety', () => {
  it('runs cleanup cleanly when an early step fails before synthetic users exist', async () => {
    const redis = createMockStagingRedis();
    const gTest = '9901111111111111111';

    redis.kv.set(`{guild:${gTest}}:economy:u1`, JSON.stringify({ silver: 100 }));
    redis.kv.set(`config:guild:${gTest}`, JSON.stringify({ prefix: '!' }));
    redis.kv.set('config:_index', JSON.stringify([gTest]));
    redis.lists.set('event_queue', [JSON.stringify({ type: 'counters', guildId: gTest })]);
    redis.kv.set('economy:schema_state', JSON.stringify({ version: 3, state: 'DRAINING' }));

    const result = await runStagingCleanup({
      redis,
      allTestGuilds: [gTest],
      trackedReminderIds: ['rem_early_fail'],
      trackedExactKeys: [`{guild:${gTest}}:ping`],
      allSyntheticUsers: [], // Simulates failure before Section 4
      preExistingIndexGuilds: new Set(),
      prevConfigIndexRaw: null,
      prevSchemaStateRaw: null,
      prevGcCursorRaw: null
    });

    expect(result.cleanupErrors).toEqual([]);
    expect(result.preExistingIndexPreserved).toBe(true);
    expect(redis.kv.has(`{guild:${gTest}}:economy:u1`)).toBe(false);
    expect(redis.kv.has(`config:guild:${gTest}`)).toBe(false);
    expect(redis.kv.has('config:_index')).toBe(false);
    expect(redis.kv.has('economy:schema_state')).toBe(false);
    expect(redis.lists.get('event_queue')).toEqual([]);
  });

  it('preserves pre-existing staging keys, cleans event_queue beyond 200 items, and locks config:_index against concurrent writers', async () => {
    const redis = createMockStagingRedis();
    const gTest = '9902222222222222222';
    const gReal = '1532078340595519488';
    const gRealConcurrent = '841519618677145612';
    const remTest = 'rem_stg_cleanup_1';
    const syntheticUser = { id: '9903333333333333333' };

    // Pre-existing staging records that MUST survive
    redis.kv.set(`config:guild:${gReal}`, JSON.stringify({ prefix: '!' }));
    redis.kv.set(`config:secrets:${gReal}`, 'encrypted-real-secret');
    redis.kv.set(`lock:config:${gReal}`, 'real-lock-token');
    redis.kv.set(`guild:${gReal}`, JSON.stringify({ legacy: true }));
    redis.kv.set('ratelimit:write:127.0.0.1:real_user_999', '5');
    redis.kv.set('economy:schema_state', JSON.stringify({ version: 3, state: 'ACTIVE', minWriterVersion: 3 }));
    redis.kv.set('economy:gc_cursor', '42');
    redis.sets.set('guild:index', new Set([gReal, gTest]));
    redis.sets.set('config:guild:index', new Set([gReal, gTest]));

    // Synthetic records from current staging run that MUST be removed
    redis.kv.set(`config:guild:${gTest}`, JSON.stringify({ prefix: '?' }));
    redis.kv.set(`config:secrets:${gTest}`, 'encrypted-stg-secret');
    redis.kv.set(`lock:config:${gTest}`, 'stg-lock-token');
    redis.kv.set(`{guild:${gTest}}:economy:u1`, JSON.stringify({ silver: 500 }));
    redis.kv.set(`reminder:claim:${remTest}:1700000000000`, JSON.stringify({ status: 'dispatched' }));
    redis.kv.set(`reminder:cooldown:${remTest}`, '1');
    redis.kv.set(`sess:stg_sess_${remTest}`, '{}');
    redis.kv.set(`ratelimit:write:127.0.0.1:${syntheticUser.id}`, '21');

    // Seed 250 unrelated items BEFORE 2 synthetic items in event_queue
    const preQueue = Array.from({ length: 250 }, (_, i) =>
      JSON.stringify({ type: 'counters', guildId: gReal, seq: i })
    );
    const stgQueueItems = [
      JSON.stringify({ type: 'counters', guildId: gTest, seq: 250 }),
      JSON.stringify({ type: 'counters', guildId: gTest, seq: 251 })
    ];
    redis.lists.set('event_queue', [...preQueue, ...stgQueueItems]);

    // Simulate another writer holding lock:config:_index temporarily, then adding gRealConcurrent
    redis.kv.set('config:_index', JSON.stringify([gReal, gTest]));
    redis.kv.set('lock:config:_index', 'other-writer-token');
    setTimeout(() => {
      redis.kv.set('config:_index', JSON.stringify([gReal, gTest, gRealConcurrent]));
      redis.kv.delete('lock:config:_index');
    }, 80);

    const prevSchemaStateRaw = JSON.stringify({ version: 3, state: 'ACTIVE', minWriterVersion: 3 });
    const prevGcCursorRaw = '42';
    // Mutate economy globals as staging tests do before cleanup restores them
    redis.kv.set('economy:schema_state', JSON.stringify({ version: 4, state: 'ACTIVE', minWriterVersion: 4 }));
    redis.kv.set('economy:gc_cursor', '999');

    const result = await runStagingCleanup({
      redis,
      allTestGuilds: [gTest],
      trackedReminderIds: [remTest],
      trackedExactKeys: [`sess:stg_sess_${remTest}`],
      allSyntheticUsers: [syntheticUser],
      preExistingIndexGuilds: new Set([gReal]),
      prevConfigIndexRaw: JSON.stringify([gReal]),
      prevSchemaStateRaw,
      prevGcCursorRaw
    });

    expect(result.cleanupErrors).toEqual([]);
    expect(result.preExistingIndexPreserved).toBe(true);
    expect(result.removedQueueItems).toBe(2);

    // Pre-existing data untouched
    expect(redis.kv.get(`config:guild:${gReal}`)).toBe(JSON.stringify({ prefix: '!' }));
    expect(redis.kv.get(`config:secrets:${gReal}`)).toBe('encrypted-real-secret');
    expect(redis.kv.get(`lock:config:${gReal}`)).toBe('real-lock-token');
    expect(redis.kv.get(`guild:${gReal}`)).toBe(JSON.stringify({ legacy: true }));
    expect(redis.kv.get('ratelimit:write:127.0.0.1:real_user_999')).toBe('5');
    expect(redis.sets.get('guild:index').has(gReal)).toBe(true);
    expect(redis.sets.get('config:guild:index').has(gReal)).toBe(true);
    expect(redis.lists.get('event_queue')).toEqual(preQueue);

    // Both initial pre-existing and concurrently added guild remain in config:_index; only gTest removed
    expect(JSON.parse(redis.kv.get('config:_index'))).toEqual([gReal, gRealConcurrent]);

    // Synthetic data deleted
    expect(redis.kv.has(`config:guild:${gTest}`)).toBe(false);
    expect(redis.kv.has(`config:secrets:${gTest}`)).toBe(false);
    expect(redis.kv.has(`lock:config:${gTest}`)).toBe(false);
    expect(redis.kv.has(`{guild:${gTest}}:economy:u1`)).toBe(false);
    expect(redis.kv.has(`reminder:claim:${remTest}:1700000000000`)).toBe(false);
    expect(redis.kv.has(`reminder:cooldown:${remTest}`)).toBe(false);
    expect(redis.kv.has(`sess:stg_sess_${remTest}`)).toBe(false);
    expect(redis.kv.has(`ratelimit:write:127.0.0.1:${syntheticUser.id}`)).toBe(false);
    expect(redis.sets.get('guild:index').has(gTest)).toBe(false);
    expect(redis.sets.get('config:guild:index').has(gTest)).toBe(false);

    // Restored economy globals
    expect(redis.kv.get('economy:schema_state')).toBe(prevSchemaStateRaw);
    expect(redis.kv.get('economy:gc_cursor')).toBe(prevGcCursorRaw);
  });

  it('continues running independent cleanup steps when earlier cleanup steps throw', async () => {
    const baseRedis = createMockStagingRedis();
    const gTest = '9904444444444444444';
    const gReal = '1532078340595519488';
    const syntheticUser = { id: '9905555555555555555' };

    baseRedis.kv.set(`config:guild:${gTest}`, JSON.stringify({ prefix: '!' }));
    baseRedis.kv.set('config:_index', JSON.stringify([gReal, gTest]));
    baseRedis.kv.set('economy:schema_state', JSON.stringify({ version: 4 }));
    baseRedis.kv.set('economy:gc_cursor', '77');

    const flakyRedis = {
      ...baseRedis,
      get: baseRedis.get.bind(baseRedis),
      set: baseRedis.set.bind(baseRedis),
      del: baseRedis.del.bind(baseRedis),
      srem: baseRedis.srem.bind(baseRedis),
      eval: baseRedis.eval.bind(baseRedis),
      _request: baseRedis._request.bind(baseRedis),
      async keys(pat) {
        if (pat.startsWith('ratelimit:')) {
          throw new Error('Simulated ratelimit KEYS failure');
        }
        return baseRedis.keys(pat);
      },
      async lrange(key) {
        if (key === 'event_queue') {
          throw new Error('Simulated event_queue LRANGE failure');
        }
        return baseRedis.lrange(key, 0, -1);
      }
    };

    const result = await runStagingCleanup({
      redis: flakyRedis,
      allTestGuilds: [gTest],
      trackedReminderIds: [],
      trackedExactKeys: [],
      allSyntheticUsers: [syntheticUser],
      preExistingIndexGuilds: new Set([gReal]),
      prevConfigIndexRaw: JSON.stringify([gReal]),
      prevSchemaStateRaw: null,
      prevGcCursorRaw: '12'
    });

    expect(result.cleanupErrors.map((e) => e.step)).toEqual(['rateLimitKeys', 'eventQueue']);
    // Subsequent independent steps MUST still have executed
    expect(result.preExistingIndexPreserved).toBe(true);
    expect(JSON.parse(baseRedis.kv.get('config:_index'))).toEqual([gReal]);
    expect(baseRedis.kv.has(`config:guild:${gTest}`)).toBe(false);
    expect(baseRedis.kv.has('economy:schema_state')).toBe(false);
    expect(baseRedis.kv.get('economy:gc_cursor')).toBe('12');
  });

  it('aborts fail-closed with exit code 2 when invoked directly via CLI without staging env vars', async () => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.STAGING_UPSTASH_REDIS_REST_URL;
    delete cleanEnv.STAGING_UPSTASH_REDIS_REST_TOKEN;
    delete cleanEnv.STAGING_INTEGRATION_ALLOW_WRITE;

    let exitCode = 0;
    let stderr = '';
    try {
      await execFileAsync(process.execPath, ['scripts/staging-redis-integration.mjs'], { env: cleanEnv });
    } catch (err) {
      exitCode = err.code;
      stderr = err.stderr || '';
    }

    expect(exitCode).toBe(2);
    expect(stderr).toContain('ABORTED');
  });
});
