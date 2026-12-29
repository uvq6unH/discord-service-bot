import http from 'node:http';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { UpstashClient } from '../src/upstash.js';
import {
  EVENT_QUEUE,
  EVENT_QUEUE_PROCESSING,
  EVENT_QUEUE_DLQ,
  EVENT_QUEUE_LEASE_PREFIX,
  recoverProcessingQueue,
  startEventQueueWorker,
} from '../src/bot/eventQueueWorker.js';
import { executeSetupDefault } from '../src/bot/commands/handlers/tempVcSetup.js';
import {
  deriveWakeKey,
  signWakeRequest,
  verifyWakeRequest,
  notifyBotWake,
  createBotHealthRequestHandler,
} from '../src/utils/internalWake.js';

function createListRedis() {
  const lists = new Map();
  const kv = new Map();

  const getList = (k) => {
    if (!lists.has(k)) lists.set(k, []);
    return lists.get(k);
  };

  return {
    lists,
    kv,
    get: vi.fn(async (k) => kv.get(k) ?? null),
    set: vi.fn(async (k, v) => { kv.set(k, String(v)); return 'OK'; }),
    del: vi.fn(async (k) => { kv.delete(k); return 1; }),
    mget: vi.fn(async (...keys) => keys.map((k) => kv.get(k) ?? null)),
    rpush: vi.fn(async (k, ...vals) => {
      const l = getList(k);
      l.push(...vals);
      return l.length;
    }),
    lpush: vi.fn(async (k, ...vals) => {
      const l = getList(k);
      for (const v of vals) l.unshift(v);
      return l.length;
    }),
    lpop: vi.fn(async (k) => {
      const l = getList(k);
      return l.length ? l.shift() : null;
    }),
    lmove: vi.fn(async (src, dest, from = 'LEFT', to = 'RIGHT') => {
      const s = getList(src);
      if (s.length === 0) return null;
      const item = from === 'RIGHT' ? s.pop() : s.shift();
      const d = getList(dest);
      if (to === 'LEFT') d.unshift(item);
      else d.push(item);
      return item;
    }),
    lrem: vi.fn(async (k, count, val) => {
      const l = getList(k);
      let removed = 0;
      for (let i = 0; i < l.length && (count === 0 || removed < Math.abs(count)); ) {
        if (l[i] === val) {
          l.splice(i, 1);
          removed += 1;
        } else {
          i += 1;
        }
      }
      return removed;
    }),
    lrange: vi.fn(async (k, start, stop) => {
      const l = getList(k);
      const end = stop === -1 ? l.length : stop + 1;
      return l.slice(start, end);
    }),
    ltrim: vi.fn(async (k, start, stop) => {
      const l = getList(k);
      const end = stop === -1 ? l.length : stop + 1;
      lists.set(k, l.slice(start, end));
      return 'OK';
    }),
  };
}

describe('Item 6: Reliable event_queue, recovery DLQ, idempotency & HMAC /internal/wake', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('UpstashClient.lmove and lrem emit exact Redis REST commands', async () => {
    const client = new UpstashClient('http://127.0.0.1:1', 'fake-token');
    const reqSpy = vi.spyOn(client, '_request').mockResolvedValue('ok');

    await client.lmove('event_queue', 'event_queue:processing', 'LEFT', 'RIGHT');
    expect(reqSpy).toHaveBeenCalledWith(['LMOVE', 'event_queue', 'event_queue:processing', 'LEFT', 'RIGHT']);

    await client.lrem('event_queue:processing', 1, '{"_jobId":"j1"}');
    expect(reqSpy).toHaveBeenCalledWith(['LREM', 'event_queue:processing', '1', '{"_jobId":"j1"}']);
  });

  it('uses LMOVE to processing, holds lease, and calls LREM only after job completes', async () => {
    const redis = createListRedis();
    const job = { _jobId: 'job-1', type: 'refresh_guild', guildId: '111111111111111101' };
    await redis.rpush(EVENT_QUEUE, JSON.stringify(job));

    let resolveFetch;
    const fetchGate = new Promise((resolve) => { resolveFetch = resolve; });
    const client = {
      guilds: {
        cache: new Map(),
        fetch: vi.fn(async () => {
          await fetchGate;
          return { id: '111111111111111101' };
        }),
      },
    };
    const configStore = { invalidate: vi.fn() };

    const stop = startEventQueueWorker(client, configStore, redis, { slowPollMs: 5_000, fastPollMs: 50 });
    try {
      await new Promise((r) => setTimeout(r, 40));
      // Mid-execution: job MUST still be in processing and leased
      expect(redis.lists.get(EVENT_QUEUE_PROCESSING)).toHaveLength(1);
      expect(redis.kv.has(`${EVENT_QUEUE_LEASE_PREFIX}job-1`)).toBe(true);

      // Finish job -> removed from processing and lease released
      resolveFetch();
      await new Promise((r) => setTimeout(r, 50));
      expect(redis.lists.get(EVENT_QUEUE_PROCESSING)).toHaveLength(0);
      expect(redis.kv.has(`${EVENT_QUEUE_LEASE_PREFIX}job-1`)).toBe(false);
    } finally {
      stop();
    }
  });

  it('recoverProcessingQueue skips leased jobs (rolling deploy) and moves unleased jobs exceeding retries to DLQ', async () => {
    const redis = createListRedis();
    const leasedJob = { _jobId: 'live-1', type: 'sync_commands', guildId: 'g1', _retries: 0 };
    const orphanRetry = { _jobId: 'orphan-1', type: 'sync_commands', guildId: 'g2', _retries: 1 };
    const orphanExhausted = { _jobId: 'orphan-2', type: 'sync_commands', guildId: 'g3', _retries: 2 };

    await redis.rpush(
      EVENT_QUEUE_PROCESSING,
      JSON.stringify(leasedJob),
      JSON.stringify(orphanRetry),
      JSON.stringify(orphanExhausted)
    );
    redis.kv.set(`${EVENT_QUEUE_LEASE_PREFIX}live-1`, '1');

    const res = await recoverProcessingQueue(redis, { maxRetries: 3 });
    expect(res).toEqual({ recovered: 1, dlq: 1, skippedLeased: 1, skippedOwnActive: 0 });

    // live-1 stays untouched in processing
    expect(redis.lists.get(EVENT_QUEUE_PROCESSING)).toHaveLength(1);
    expect(JSON.parse(redis.lists.get(EVENT_QUEUE_PROCESSING)[0])._jobId).toBe('live-1');

    // orphan-1 re-enqueued with _retries = 2
    expect(redis.lists.get(EVENT_QUEUE)).toHaveLength(1);
    const requeued = JSON.parse(redis.lists.get(EVENT_QUEUE)[0]);
    expect(requeued._jobId).toBe('orphan-1');
    expect(requeued._retries).toBe(2);
    expect(requeued._recoveredAt).toBeTruthy();

    // orphan-2 moved to DLQ with _retries = 3
    expect(redis.lists.get(EVENT_QUEUE_DLQ)).toHaveLength(1);
    const dlqItem = JSON.parse(redis.lists.get(EVENT_QUEUE_DLQ)[0]);
    expect(dlqItem._jobId).toBe('orphan-2');
    expect(dlqItem._retries).toBe(3);
  });

  it('does not retry concurrently after timeout while old job is still running, and abandons hung job to DLQ', async () => {
    const redis = createListRedis();
    const job = { _jobId: 'hung-1', type: 'refresh_guild', guildId: '111111111111111101' };
    await redis.rpush(EVENT_QUEUE, JSON.stringify(job));

    const client = {
      guilds: {
        cache: new Map(),
        fetch: vi.fn(() => new Promise(() => {})), // never settles
      },
    };
    const configStore = { invalidate: vi.fn() };

    const stop = startEventQueueWorker(client, configStore, redis, {
      slowPollMs: 5_000,
      fastPollMs: 50,
      jobTimeoutMs: 40,
      hungAbandonMs: 120,
    });
    try {
      // After jobTimeoutMs (40ms) but before hungAbandonMs (120ms): NO concurrent retry queued!
      await new Promise((r) => setTimeout(r, 85));
      expect(client.guilds.fetch).toHaveBeenCalledTimes(1);
      expect(redis.lists.get(EVENT_QUEUE) || []).toHaveLength(0);
      expect(redis.lists.get(EVENT_QUEUE_PROCESSING) || []).toHaveLength(1);

      // After hungAbandonMs: abandoned to DLQ and slot cleaned up
      await new Promise((r) => setTimeout(r, 140));
      expect(redis.lists.get(EVENT_QUEUE_PROCESSING) || []).toHaveLength(0);
      expect(redis.kv.has(`${EVENT_QUEUE_LEASE_PREFIX}hung-1`)).toBe(false);
      expect(redis.lists.get(EVENT_QUEUE_DLQ) || []).toHaveLength(1);
      const dlqItem = JSON.parse(redis.lists.get(EVENT_QUEUE_DLQ)[0]);
      expect(dlqItem._jobId).toBe('hung-1');
      expect(dlqItem._error).toContain('hung');
    } finally {
      stop();
    }
  });

  it('idempotent post_selfrole_panel edits existing message instead of double-posting', async () => {
    const redis = createListRedis();
    const editFn = vi.fn(async () => null);
    const sendFn = vi.fn(async () => ({ id: 'new-msg-999', react: vi.fn(async () => null) }));
    const channel = {
      id: 'ch-panel',
      isTextBased: () => true,
      send: sendFn,
      messages: {
        fetch: vi.fn(async (id) => (id === 'existing-msg-1' ? { id, edit: editFn } : null)),
      },
    };
    const guild = {
      id: '111111111111111101',
      iconURL: () => null,
      channels: { cache: new Map([['ch-panel', channel]]), fetch: vi.fn(async () => channel) },
    };
    const client = {
      guilds: { cache: new Map([[guild.id, guild]]), fetch: vi.fn(async () => guild) },
    };
    const configStore = {
      invalidate: vi.fn(),
      getGuildConfig: vi.fn(async () => ({
        selfRolePanels: [{
          id: 'p1',
          channelId: 'ch-panel',
          messageId: 'existing-msg-1',
          title: 'Roles',
          roles: [{ roleId: 'r1', label: 'Gamer', emoji: '🎮' }],
        }],
      })),
      updateGuildConfig: vi.fn(async () => null),
    };

    await redis.rpush(EVENT_QUEUE, JSON.stringify({ _jobId: 'panel-1', type: 'post_selfrole_panel', guildId: guild.id, panelId: 'p1' }));
    const stop = startEventQueueWorker(client, configStore, redis, { slowPollMs: 5_000, fastPollMs: 50 });
    try {
      await new Promise((r) => setTimeout(r, 60));
      expect(channel.messages.fetch).toHaveBeenCalledWith('existing-msg-1');
      expect(editFn).toHaveBeenCalledTimes(1);
      expect(sendFn).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it('idempotent executeSetupDefault reuses existing VoiceMaster master channel', async () => {
    const existingMaster = { id: 'mc-1', name: '➕ Join to Create' };
    const existingCat = { id: 'cat-1', name: '🔊 Voice Channels' };
    const guild = {
      id: '111111111111111101',
      channels: {
        cache: new Map([['mc-1', existingMaster], ['cat-1', existingCat]]),
        fetch: vi.fn(async (id) => (id === 'mc-1' ? existingMaster : (id === 'cat-1' ? existingCat : null))),
        create: vi.fn(),
      },
      roles: { everyone: { id: '111111111111111101' } },
      members: { me: { id: 'bot-1' } },
    };
    const configStore = {
      getGuildConfig: vi.fn(async () => ({ tempVcMasterChannelId: 'mc-1', tempVcCategoryId: 'cat-1' })),
      updateGuildConfig: vi.fn(),
    };

    const res = await executeSetupDefault(guild, configStore);
    expect(res.reused).toBe(true);
    expect(res.masterChannel.id).toBe('mc-1');
    expect(guild.channels.create).not.toHaveBeenCalled();
  });

  it('wake() immediately interrupts 60s idle sleep to process a newly pushed job', async () => {
    const redis = createListRedis();
    const fetchSpy = vi.fn(async () => ({ id: '111111111111111101' }));
    const client = { guilds: { cache: new Map(), fetch: fetchSpy } };
    const configStore = { invalidate: vi.fn() };

    const stop = startEventQueueWorker(client, configStore, redis, { slowPollMs: 60_000, fastPollMs: 50 });
    try {
      await new Promise((r) => setTimeout(r, 30)); // worker enters 60s sleep
      await redis.rpush(EVENT_QUEUE, JSON.stringify({ _jobId: 'wake-1', type: 'refresh_guild', guildId: '111111111111111101' }));
      stop.wake();
      await new Promise((r) => setTimeout(r, 60));
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it('verifies HMAC wake signatures with derived key, rejects replay/tamper, and allows POST only on /internal/wake', async () => {
    const env = { CONFIG_ENCRYPTION_KEY: 'super-secret-master-key-never-sent-over-http', NODE_ENV: 'production' };
    const now = 1_700_000_000_000;
    const derived = deriveWakeKey(env);
    expect(derived).toBeInstanceOf(Buffer);
    expect(derived.toString('utf8')).not.toContain('super-secret-master-key');

    const headers = signWakeRequest(now, env);
    expect(JSON.stringify(headers)).not.toContain('super-secret-master-key');
    expect(verifyWakeRequest(headers['x-wake-ts'], headers['x-wake-sig'], env, now).ok).toBe(true);
    expect(verifyWakeRequest(headers['x-wake-ts'], headers['x-wake-sig'], env, now + 31_000).status).toBe(401);
    expect(verifyWakeRequest(headers['x-wake-ts'], '0'.repeat(64), env, now).status).toBe(401);
    expect(verifyWakeRequest(headers['x-wake-ts'], headers['x-wake-sig'], {}, now).status).toBe(503);

    const wakeSpy = vi.fn();
    const server = http.createServer(
      createBotHealthRequestHandler({
        botClient: { user: { tag: 'Bot#0001' }, guilds: { cache: new Map() }, wakeEventQueue: wakeSpy },
        sharedRedis: null,
        env,
      })
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      // POST /health must be 405
      const healthPost = await fetch(`${base}/health`, { method: 'POST' });
      expect(healthPost.status).toBe(405);

      // POST /internal/wake without valid signature -> 401
      const badWake = await fetch(`${base}/internal/wake`, { method: 'POST' });
      expect(badWake.status).toBe(401);
      expect(wakeSpy).not.toHaveBeenCalled();

      // Valid notifyBotWake -> 200 and calls wakeEventQueue
      const ok = await notifyBotWake({ ...env, BOT_HEALTH_URL: base });
      expect(ok).toBe(true);
      expect(wakeSpy).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
    }
  });

  it('runs one-shot post-lease recovery for a dead old instance without stealing jobs active in this instance', async () => {
    const redis = createListRedis();
    const oldJob = { _jobId: 'old-inst-job', type: 'refresh_guild', guildId: '111111111111111101', _retries: 0 };
    const ownJob = { _jobId: 'own-inst-job', type: 'refresh_guild', guildId: '111111111111111102', _retries: 0 };

    // Simulate rolling deploy: old instance left a leased job in processing, while ownJob is queued for this worker
    await redis.rpush(EVENT_QUEUE_PROCESSING, JSON.stringify(oldJob));
    redis.kv.set(`${EVENT_QUEUE_LEASE_PREFIX}old-inst-job`, '1');
    await redis.rpush(EVENT_QUEUE, JSON.stringify(ownJob));

    let resolveOwn;
    const ownGate = new Promise((resolve) => { resolveOwn = resolve; });
    const handledIds = [];
    const client = {
      guilds: {
        cache: new Map(),
        fetch: vi.fn(async (id) => {
          handledIds.push(id);
          if (id === '111111111111111102') {
            await ownGate;
          }
          return { id };
        }),
      },
    };
    const configStore = { invalidate: vi.fn() };

    const stop = startEventQueueWorker(client, configStore, redis, {
      slowPollMs: 60_000,
      fastPollMs: 50,
      jobTimeoutMs: 55,
      hungAbandonMs: 10_000,
      postLeaseRecoveryDelayMs: 90,
    });
    try {
      await new Promise((r) => setTimeout(r, 40));
      // ownJob is actively running inside THIS worker instance
      expect(handledIds).toEqual(['111111111111111102']);
      // Simulate both leases expiring (old instance died, own lease expired while still running)
      redis.kv.delete(`${EVENT_QUEUE_LEASE_PREFIX}old-inst-job`);
      redis.kv.delete(`${EVENT_QUEUE_LEASE_PREFIX}own-inst-job`);

      // Wait for one-shot post-lease recovery timer (90ms) to fire & wake worker
      await new Promise((r) => setTimeout(r, 150));

      // old-inst-job MUST have been recovered (with _retries=1) and processed exactly once!
      expect(handledIds.filter((id) => id === '111111111111111101')).toHaveLength(1);
      // own-inst-job MUST NOT have been recovered/duplicated by its own worker!
      expect(handledIds.filter((id) => id === '111111111111111102')).toHaveLength(1);

      // Count lrange calls: 1 at startup + 1 one-shot post-lease = exactly 2 (no continuous polling)
      const lrangeAfterFirst = redis.lrange.mock.calls.length;
      expect(lrangeAfterFirst).toBe(2);
      await new Promise((r) => setTimeout(r, 150));
      expect(redis.lrange.mock.calls.length).toBe(2);

      // Finish own job cleanly
      resolveOwn();
      await new Promise((r) => setTimeout(r, 50));
      expect(redis.lists.get(EVENT_QUEUE_PROCESSING) || []).toHaveLength(0);
    } finally {
      stop();
    }
  });
});
