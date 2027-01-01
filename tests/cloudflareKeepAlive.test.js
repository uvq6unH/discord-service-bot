import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, {
  buildKeepAliveAlertPayload,
  isValidDiscordWebhookUrl,
  parseKeepAliveTargets,
  parseRetryAfterMs,
} from '../cloudflare-worker/discord-proxy.js';

const BOT_URL = 'https://discord-bot.example.onrender.com/health';
const DASH_URL = 'https://discord-dashboard.example.onrender.com/health';
const WEBHOOK_URL = 'https://discord.com/api/webhooks/123456789012345678/test_webhook_token_abc';
const FAST_ENV = {
  KEEP_ALIVE_RETRY_DELAY_MS: '0',
  KEEP_ALIVE_JITTER_MS: '0',
  KEEP_ALIVE_STAGGER_MS: '0',
};

describe('Cloudflare Worker Keep-Alive Cron & Discord Alerts', () => {
  let origFetch;
  let origConsoleError;

  beforeEach(() => {
    origFetch = globalThis.fetch;
    origConsoleError = console.error;
    console.error = vi.fn();
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    console.error = origConsoleError;
    vi.restoreAllMocks();
  });

  it('parses plain URLs, label=url pairs, separators, rejects invalid schemes, deduplicates, and caps at 10', () => {
    const raw = [
      `bot=${BOT_URL}`,
      DASH_URL,
      `duplicate=${BOT_URL}`,
      'ftp://invalid.example.com/health',
      'javascript:alert(1)',
      'not-a-url',
      ...Array.from({ length: 12 }, (_, i) => `svc${i}=https://svc${i}.example.com/health`),
    ].join(',\n; ');

    const targets = parseKeepAliveTargets(raw);
    expect(targets).toHaveLength(10);
    expect(targets[0]).toEqual({ label: 'bot', url: BOT_URL });
    expect(targets[1]).toEqual({ label: 'discord-dashboard', url: DASH_URL });
    expect(targets.filter((t) => t.url === BOT_URL)).toHaveLength(1);
    expect(targets.every((t) => t.url.startsWith('https://'))).toBe(true);
    expect(parseKeepAliveTargets('')).toEqual([]);
  });

  it('validates Discord webhook URLs strictly', () => {
    expect(isValidDiscordWebhookUrl(WEBHOOK_URL)).toBe(true);
    expect(isValidDiscordWebhookUrl('https://discordapp.com/api/webhooks/12345/tok-1_2.3')).toBe(true);
    expect(isValidDiscordWebhookUrl('https://canary.discord.com/api/webhooks/12345/tok')).toBe(true);
    expect(isValidDiscordWebhookUrl('https://ptb.discord.com/api/webhooks/12345/tok')).toBe(true);

    expect(isValidDiscordWebhookUrl('http://discord.com/api/webhooks/12345/tok')).toBe(false);
    expect(isValidDiscordWebhookUrl('https://evil.example.com/api/webhooks/12345/tok')).toBe(false);
    expect(isValidDiscordWebhookUrl('https://discord.com.evil.com/api/webhooks/12345/tok')).toBe(false);
    expect(isValidDiscordWebhookUrl('https://discord.com/api/v10/users/@me')).toBe(false);
    expect(isValidDiscordWebhookUrl('')).toBe(false);
  });

  it('parseRetryAfterMs parses numeric seconds, clamps to 12000ms, and ignores invalid values', () => {
    expect(parseRetryAfterMs('0')).toBe(0);
    expect(parseRetryAfterMs('2.5')).toBe(2500);
    expect(parseRetryAfterMs('30')).toBe(12000);
    expect(parseRetryAfterMs('')).toBeNull();
    expect(parseRetryAfterMs(null)).toBeNull();
    expect(parseRetryAfterMs('invalid')).toBeNull();
    expect(parseRetryAfterMs('-5')).toBeNull();
  });

  it('scheduled() sends GET to bot and dashboard and does not alert on 200', async () => {
    globalThis.fetch = vi.fn(async () => new Response('{"status":"ok"}', { status: 200 }));
    const env = {
      KEEP_ALIVE_URLS: `bot=${BOT_URL},dashboard=${DASH_URL}`,
      ALERT_WEBHOOK_URL: WEBHOOK_URL,
      ...FAST_ENV,
    };

    const summary = await worker.scheduled({}, env, {});
    expect(summary).toMatchObject({ targets: 2, ok: 2, failed: 0, alerted: 0 });
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);

    const calledUrls = globalThis.fetch.mock.calls.map(([u]) => u).sort();
    expect(calledUrls).toEqual([BOT_URL, DASH_URL].sort());
    for (const [, init] of globalThis.fetch.mock.calls) {
      expect(init.method).toBe('GET');
      expect(init.redirect).toBe('manual');
    }
  });

  it('scheduled() retries transient 503 once and stays silent when retry returns 200', async () => {
    let attempts = 0;
    globalThis.fetch = vi.fn(async (url) => {
      if (url === BOT_URL) {
        attempts += 1;
        return attempts === 1
          ? new Response('starting', { status: 503, statusText: 'Service Unavailable' })
          : new Response('{"status":"ok"}', { status: 200 });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const summary = await worker.scheduled({}, {
      KEEP_ALIVE_URLS: `bot=${BOT_URL}`,
      ALERT_WEBHOOK_URL: WEBHOOK_URL,
      ...FAST_ENV,
    }, {});

    expect(summary).toMatchObject({ targets: 1, ok: 1, failed: 0, alerted: 0 });
    expect(attempts).toBe(2);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('scheduled() retries transient HTTP 429 and stays silent when retry succeeds', async () => {
    let attempts = 0;
    globalThis.fetch = vi.fn(async (url) => {
      if (url === BOT_URL) {
        attempts += 1;
        return attempts === 1
          ? new Response('rate limited', {
            status: 429,
            statusText: 'Too Many Requests',
            headers: { 'Retry-After': '0' },
          })
          : new Response('{"status":"ok"}', { status: 200 });
      }
      throw new Error(`Unexpected fetch to ${url}`);
    });

    const summary = await worker.scheduled({}, {
      KEEP_ALIVE_URLS: `bot=${BOT_URL}`,
      ALERT_WEBHOOK_URL: WEBHOOK_URL,
      ...FAST_ENV,
    }, {});

    expect(summary).toMatchObject({ targets: 1, ok: 1, failed: 0, alerted: 0 });
    expect(summary.results[0].attempts).toBe(2);
    expect(attempts).toBe(2);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('scheduled() retries persistent HTTP 429 up to 3 attempts before alerting once', async () => {
    const webhookBodies = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      if (url === WEBHOOK_URL) {
        webhookBodies.push(JSON.parse(init.body));
        return new Response(null, { status: 204 });
      }
      return new Response('rate limited', {
        status: 429,
        statusText: 'Too Many Requests',
        headers: { 'Retry-After': '0' },
      });
    });

    const summary = await worker.scheduled({}, {
      KEEP_ALIVE_URLS: `dash=${DASH_URL}`,
      ALERT_WEBHOOK_URL: WEBHOOK_URL,
      ...FAST_ENV,
    }, {});

    expect(summary).toMatchObject({ targets: 1, ok: 0, failed: 1, alerted: 1 });
    expect(summary.results[0].attempts).toBe(3);
    expect(globalThis.fetch).toHaveBeenCalledTimes(4); // 3 GET attempts + 1 webhook POST
    expect(webhookBodies).toHaveLength(1);
    expect(webhookBodies[0].embeds[0].description).toContain('**HTTP_429**');
    expect(webhookBodies[0].embeds[0].description).toContain('failed after 3 attempt(s)');
  });

  it('scheduled() sends red embed alert matching Reminder Alert style on persistent 503', async () => {
    const webhookCalls = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      if (url === WEBHOOK_URL) {
        webhookCalls.push({ url, init, body: JSON.parse(init.body) });
        return new Response(null, { status: 204 });
      }
      return new Response('down', { status: 503, statusText: 'Service Unavailable' });
    });

    const summary = await worker.scheduled({}, {
      KEEP_ALIVE_URLS: `bot=${BOT_URL}`,
      ALERT_WEBHOOK_URL: WEBHOOK_URL,
      ALERT_WEBHOOK_USERNAME: 'Monitor Bot',
      ...FAST_ENV,
    }, {});

    expect(summary).toMatchObject({ targets: 1, ok: 0, failed: 1, alerted: 1 });
    expect(summary.results[0].attempts).toBe(3);
    expect(globalThis.fetch).toHaveBeenCalledTimes(4); // 3 GET attempts + 1 webhook POST
    expect(webhookCalls).toHaveLength(1);
    const { init, body } = webhookCalls[0];
    expect(init.method).toBe('POST');
    expect(body.username).toBe('Monitor Bot');
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(body.embeds).toHaveLength(1);
    expect(body.embeds[0].title).toBe('⚠️ Keep-Alive Alert: Service Unreachable / Health Failure');
    expect(body.embeds[0].color).toBe(0xff0000);
    expect(body.embeds[0].description).toContain('**bot**');
    expect(body.embeds[0].description).toContain(BOT_URL);
    expect(body.embeds[0].description).toContain('**HTTP_503**');
    expect(body.embeds[0].description).toContain('failed after 3 attempt(s)');
    expect(typeof body.embeds[0].timestamp).toBe('string');
    expect(Number.isNaN(Date.parse(body.embeds[0].timestamp))).toBe(false);
  });

  it('scheduled() does not retry non-retryable 404 and alerts immediately with HTTP_404', async () => {
    const webhookBodies = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      if (url === WEBHOOK_URL) {
        webhookBodies.push(JSON.parse(init.body));
        return new Response(null, { status: 204 });
      }
      return new Response('not found', { status: 404, statusText: 'Not Found' });
    });

    const summary = await worker.scheduled({}, {
      KEEP_ALIVE_URLS: `bot=${BOT_URL}`,
      ALERT_WEBHOOK_URL: WEBHOOK_URL,
      ...FAST_ENV,
    }, {});

    expect(summary).toMatchObject({ targets: 1, ok: 0, failed: 1, alerted: 1 });
    expect(summary.results[0].attempts).toBe(1);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(webhookBodies[0].embeds[0].description).toContain('**HTTP_404**');
  });

  it('scheduled() alerts with REQUEST_TIMEOUT on AbortError and NETWORK_ERROR on fetch failure', async () => {
    const webhookBodies = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      if (url === WEBHOOK_URL) {
        webhookBodies.push(JSON.parse(init.body));
        return new Response(null, { status: 204 });
      }
      if (url === BOT_URL) {
        const abortErr = new Error('The operation was aborted.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      throw new TypeError('fetch failed');
    });

    const summary = await worker.scheduled({}, {
      KEEP_ALIVE_URLS: `bot=${BOT_URL},dashboard=${DASH_URL}`,
      ALERT_WEBHOOK_URL: WEBHOOK_URL,
      ...FAST_ENV,
    }, {});

    expect(summary).toMatchObject({ targets: 2, ok: 0, failed: 2, alerted: 2 });
    const descriptions = webhookBodies.map((b) => b.embeds[0].description);
    expect(descriptions.some((d) => d.includes('**REQUEST_TIMEOUT**'))).toBe(true);
    expect(descriptions.some((d) => d.includes('**NETWORK_ERROR**'))).toBe(true);
  });

  it('never posts to missing or non-Discord ALERT_WEBHOOK_URL and does not throw', async () => {
    globalThis.fetch = vi.fn(async () => new Response('err', { status: 503 }));

    const badRes = await worker.scheduled({}, {
      KEEP_ALIVE_URLS: `bot=${BOT_URL}`,
      ALERT_WEBHOOK_URL: 'https://evil.example.com/api/webhooks/123/abc',
      ...FAST_ENV,
    }, {});
    expect(badRes).toMatchObject({ targets: 1, ok: 0, failed: 1, alerted: 0 });
    expect(globalThis.fetch.mock.calls.every(([u]) => u === BOT_URL)).toBe(true);

    const noUrlRes = await worker.scheduled({}, {
      KEEP_ALIVE_URLS: `bot=${BOT_URL}`,
      ...FAST_ENV,
    }, {});
    expect(noUrlRes).toMatchObject({ targets: 1, ok: 0, failed: 1, alerted: 0 });

    const payload = buildKeepAliveAlertPayload(
      { label: 'bot', url: BOT_URL },
      { code: 'HTTP_503', detail: 'Down' }
    );
    expect(payload.username).toBeUndefined();
  });

  it('/health exposes keepAliveConfigured and alertWebhookConfigured booleans without leaking values', async () => {
    const res = await worker.fetch(new Request('https://proxy.example.workers.dev/health'), {
      PROXY_SECRET: 'secret_val',
      KEEP_ALIVE_URLS: `bot=${BOT_URL}`,
      ALERT_WEBHOOK_URL: WEBHOOK_URL,
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    const json = JSON.parse(text);
    expect(json).toEqual({
      status: 'ok',
      proxy: 'discord-service-bot-proxy',
      authConfigured: true,
      keepAliveConfigured: true,
      alertWebhookConfigured: true,
    });
    expect(text).not.toContain(BOT_URL);
    expect(text).not.toContain('test_webhook_token_abc');

    const emptyRes = await worker.fetch(new Request('https://proxy.example.workers.dev/health'), {});
    expect(await emptyRes.json()).toEqual({
      status: 'ok',
      proxy: 'discord-service-bot-proxy',
      authConfigured: false,
      keepAliveConfigured: false,
      alertWebhookConfigured: false,
    });
  });
});
