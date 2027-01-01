/**
 * Cloudflare Worker: Discord API Reverse Proxy
 *
 * Tác dụng: Chuyển tiếp request từ Render sang Discord API thông qua hạ tầng Cloudflare Edge.
 * Giúp vượt qua 100% lỗi Discord rate limit IP datacenter (HTTP 429 code 0) trên Render.
 *
 * Hướng dẫn triển khai miễn phí (1 phút):
 * 1. Đăng nhập https://dash.cloudflare.com/ -> Chọn "Workers & Pages" -> "Create application" -> "Create Worker".
 * 2. Đặt tên worker (ví dụ: discord-api-proxy) -> bấm "Deploy".
 * 3. Bấm "Edit code", dán toàn bộ nội dung file này vào -> bấm "Deploy".
 * 4. Copy URL của worker: https://<worker-name>.<subdomain>.workers.dev
 * 5. Trên Render Dashboard (cho cả web service dashboard và bot):
 *    Thêm biến môi trường (Environment Variable):
 *    DISCORD_API_BASE_URL = https://<worker-name>.<subdomain>.workers.dev/api/v10
 *
 * Keep-Alive Cron & Discord Alert (tùy chọn — thay thế UptimeRobot):
 * 1. Vào Worker -> Settings -> Variables and Secrets:
 *    - KEEP_ALIVE_URLS (Plain text): bot=https://discord-bot-sn8v.onrender.com/health,dashboard=https://discord-dashboard-g3xb.onrender.com/health
 *    - ALERT_WEBHOOK_URL (Secret): https://discord.com/api/webhooks/<id>/<token> (tùy chọn, nhận embed đỏ khi ping lỗi 2 lần liên tiếp)
 *    - ALERT_WEBHOOK_USERNAME (Plain text, tùy chọn): tên hiển thị của webhook
 *    - KEEP_ALIVE_TIMEOUT_MS (tùy chọn, mặc định 20000, giới hạn 3000..45000)
 *    - KEEP_ALIVE_RETRY_DELAY_MS (tùy chọn, mặc định 5000, giới hạn 0..15000)
 *    - KEEP_ALIVE_MAX_ATTEMPTS (tùy chọn, mặc định 3, giới hạn 1..4)
 *    - KEEP_ALIVE_JITTER_MS (tùy chọn, mặc định 5000, giới hạn 0..15000)
 *    - KEEP_ALIVE_STAGGER_MS (tùy chọn, mặc định 1500, giới hạn 0..5000)
 * 2. Vào Worker -> Settings -> Triggers -> Cron Triggers -> Add: `3,13,23,33,43,53 * * * *` (mỗi 10 phút, lệch giờ cao điểm)
 */

const ALLOWED_DISCORD_WEBHOOK_HOSTS = new Set([
  'discord.com',
  'discordapp.com',
  'canary.discord.com',
  'ptb.discord.com',
]);

const MAX_KEEP_ALIVE_TARGETS = 10;
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 20_000;
const DEFAULT_KEEP_ALIVE_RETRY_DELAY_MS = 5_000;
const DEFAULT_KEEP_ALIVE_MAX_ATTEMPTS = 3;
const DEFAULT_KEEP_ALIVE_JITTER_MS = 5_000;
const DEFAULT_KEEP_ALIVE_STAGGER_MS = 1_500;
const MAX_RETRY_WAIT_MS = 12_000;
const ALERT_WEBHOOK_TIMEOUT_MS = 10_000;

export function parseRetryAfterMs(headerValue) {
  if (headerValue === undefined || headerValue === null) return null;
  const trimmed = String(headerValue).trim();
  if (!trimmed) return null;
  if (/^[-+]?\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(MAX_RETRY_WAIT_MS, Math.round(seconds * 1_000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) return null;
  return Math.min(MAX_RETRY_WAIT_MS, Math.max(0, dateMs - Date.now()));
}

function clampNumber(raw, fallback, min, max) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

function sleep(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseKeepAliveTargets(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const entries = raw.split(/[\r\n,;]+/);
  const seen = new Set();
  const targets = [];

  for (const entryRaw of entries) {
    if (targets.length >= MAX_KEEP_ALIVE_TARGETS) break;
    const entry = entryRaw.trim();
    if (!entry) continue;

    let explicitLabel = null;
    let urlCandidate = entry;
    const pairMatch = /^([^=\s][^=]{0,48})=(https?:\/\/.+)$/i.exec(entry);
    if (pairMatch) {
      explicitLabel = pairMatch[1].trim();
      urlCandidate = pairMatch[2].trim();
    }

    let parsed;
    try {
      parsed = new URL(urlCandidate);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;

    const normalizedUrl = parsed.toString();
    if (seen.has(normalizedUrl)) continue;
    seen.add(normalizedUrl);

    const defaultLabel = parsed.hostname.split('.')[0] || parsed.hostname;
    targets.push({
      label: explicitLabel || defaultLabel,
      url: normalizedUrl,
    });
  }

  return targets;
}

export function isValidDiscordWebhookUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (!ALLOWED_DISCORD_WEBHOOK_HOSTS.has(parsed.hostname.toLowerCase())) return false;
  return /^\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+$/.test(parsed.pathname);
}

export function buildKeepAliveAlertPayload(target, failure, env = {}) {
  const payload = {
    allowed_mentions: { parse: [] },
    embeds: [{
      title: '⚠️ Keep-Alive Alert: Service Unreachable / Health Failure',
      description: `Service **${target.label}** (${target.url}) failed with code **${failure.code}**:\n${failure.detail}`,
      color: 0xff0000,
      timestamp: new Date().toISOString(),
    }],
  };

  const customUsername = typeof env?.ALERT_WEBHOOK_USERNAME === 'string'
    ? env.ALERT_WEBHOOK_USERNAME.trim()
    : '';
  if (customUsername && customUsername.length <= 80) {
    payload.username = customUsername;
  }

  return payload;
}

async function fetchWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function pingOnce(target, timeoutMs) {
  try {
    const res = await fetchWithTimeout(target.url, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': 'discord-service-bot-keepalive/1.0',
        'Cache-Control': 'no-cache',
      },
    }, timeoutMs);
    res.body?.cancel?.().catch(() => {});

    if (res.status >= 200 && res.status < 300) {
      return { ok: true, status: res.status };
    }
    const statusText = res.statusText ? ` ${res.statusText}` : '';
    const retryable = res.status === 408 || res.status === 429 || !(res.status >= 400 && res.status < 500);
    const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'));
    return {
      ok: false,
      status: res.status,
      retryable,
      retryAfterMs,
      code: `HTTP_${res.status}`,
      detail: `Health endpoint returned HTTP ${res.status}${statusText} (GET request).`,
    };
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    const message = typeof err?.message === 'string' && err.message.trim()
      ? err.message.trim().slice(0, 300)
      : (isAbort ? 'Request aborted on timeout' : 'Network fetch error');
    return {
      ok: false,
      status: null,
      retryable: true,
      code: isAbort ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR',
      detail: isAbort
        ? `Timed out after ${timeoutMs}ms waiting for GET response.`
        : `Failed to reach health endpoint: ${message}`,
    };
  }
}

async function sendDiscordWebhookAlert(webhookUrl, payload) {
  try {
    const res = await fetchWithTimeout(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }, ALERT_WEBHOOK_TIMEOUT_MS);
    res.body?.cancel?.().catch(() => {});
    if (!res.ok) {
      console.error(`[keep-alive] Alert webhook returned HTTP ${res.status}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[keep-alive] Alert webhook failed: ${err?.message || err}`);
    return false;
  }
}

export async function runKeepAlive(env = {}) {
  const targets = parseKeepAliveTargets(env?.KEEP_ALIVE_URLS);
  if (targets.length === 0) {
    return { targets: 0, ok: 0, failed: 0, alerted: 0, results: [] };
  }

  const timeoutMs = clampNumber(
    env?.KEEP_ALIVE_TIMEOUT_MS,
    DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
    3_000,
    45_000
  );
  const retryDelayMs = clampNumber(
    env?.KEEP_ALIVE_RETRY_DELAY_MS,
    DEFAULT_KEEP_ALIVE_RETRY_DELAY_MS,
    0,
    15_000
  );
  const maxAttempts = clampNumber(
    env?.KEEP_ALIVE_MAX_ATTEMPTS,
    DEFAULT_KEEP_ALIVE_MAX_ATTEMPTS,
    1,
    4
  );
  const jitterMs = clampNumber(
    env?.KEEP_ALIVE_JITTER_MS,
    DEFAULT_KEEP_ALIVE_JITTER_MS,
    0,
    15_000
  );
  const staggerMs = clampNumber(
    env?.KEEP_ALIVE_STAGGER_MS,
    DEFAULT_KEEP_ALIVE_STAGGER_MS,
    0,
    5_000
  );

  const webhookUrl = typeof env?.ALERT_WEBHOOK_URL === 'string' ? env.ALERT_WEBHOOK_URL.trim() : '';
  const canAlert = isValidDiscordWebhookUrl(webhookUrl);

  if (jitterMs > 0) {
    await sleep(Math.floor(Math.random() * jitterMs));
  }

  const results = [];
  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i];
    if (i > 0 && staggerMs > 0) {
      await sleep(staggerMs);
    }

    let attempts = 1;
    let outcome = await pingOnce(target, timeoutMs);

    while (!outcome.ok && outcome.retryable && attempts < maxAttempts) {
      const jitterExtra = jitterMs > 0 ? Math.floor(Math.random() * Math.min(1_000, jitterMs)) : 0;
      const waitMs = Math.min(
        MAX_RETRY_WAIT_MS,
        Math.max(retryDelayMs * attempts, outcome.retryAfterMs ?? 0) + jitterExtra
      );
      await sleep(waitMs);
      attempts += 1;
      outcome = await pingOnce(target, timeoutMs);
    }

    if (outcome.ok) {
      results.push({
        label: target.label,
        url: target.url,
        ok: true,
        status: outcome.status,
        attempts,
        alerted: false,
      });
      continue;
    }

    const detail = `${outcome.detail} (failed after ${attempts} attempt(s))`;
    let alerted = false;
    if (canAlert) {
      const payload = buildKeepAliveAlertPayload(target, {
        code: outcome.code,
        detail,
      }, env);
      alerted = await sendDiscordWebhookAlert(webhookUrl, payload);
    }

    results.push({
      label: target.label,
      url: target.url,
      ok: false,
      status: outcome.status,
      code: outcome.code,
      detail,
      attempts,
      alerted,
    });
  }

  const ok = results.filter((r) => r.ok).length;
  const failed = results.length - ok;
  const alerted = results.filter((r) => r.alerted).length;
  return { targets: results.length, ok, failed, alerted, results };
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const encoder = new TextEncoder();
  const ab = encoder.encode(a);
  const bb = encoder.encode(b);
  if (ab.byteLength !== bb.byteLength) return false;
  if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.timingSafeEqual === 'function') {
    return crypto.subtle.timingSafeEqual(ab, bb);
  }
  let diff = 0;
  for (let i = 0; i < ab.byteLength; i += 1) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

export default {
  async fetch(request, env, _ctx) {
    const url = new URL(request.url);

    // 1. Health / Diag probe (không proxy, chỉ báo trạng thái worker)
    if (url.pathname === '/health' || url.pathname === '/diag' || url.pathname === '/') {
      return new Response(JSON.stringify({
        status: 'ok',
        proxy: 'discord-service-bot-proxy',
        authConfigured: Boolean(env?.PROXY_SECRET),
        keepAliveConfigured: parseKeepAliveTargets(env?.KEEP_ALIVE_URLS).length > 0,
        alertWebhookConfigured: isValidDiscordWebhookUrl(env?.ALERT_WEBHOOK_URL),
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // 2. Fail-Closed Authentication:
    // Bắt buộc PROXY_SECRET phải được cấu hình trong env VÀ request header x-proxy-secret phải khớp.
    const expectedSecret = env?.PROXY_SECRET;
    const providedSecret = request.headers.get('x-proxy-secret');
    if (!expectedSecret || !providedSecret || !timingSafeEqualStr(providedSecret, expectedSecret)) {
      return new Response(JSON.stringify({ error: 'Unauthorized: proxy secret missing or invalid' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Chuẩn hóa pathname: Thêm /api/v10 nếu caller truyền path ngắn hoặc chỉ có /api/...
    let pathname = url.pathname;
    if (pathname.startsWith('/api/') && !/^\/api\/v\d+(\/|$)/i.test(pathname)) {
      pathname = `/api/v10${pathname.slice('/api'.length)}`;
    } else if (!pathname.startsWith('/api')) {
      pathname = `/api/v10${pathname}`;
    }

    let decodedPathname = pathname;
    try {
      for (let i = 0; i < 3; i += 1) {
        const next = decodeURIComponent(decodedPathname);
        if (next === decodedPathname) break;
        decodedPathname = next;
      }
    } catch {
      // malformed percent-encoding falls through to strict regex/allowlist rejection
    }
    if (pathname.includes('..') || decodedPathname.includes('..')) {
      return new Response(JSON.stringify({
        error: `Forbidden: Invalid path '${pathname}' is not permitted through proxy`,
      }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // 3. Strict Method & Route Whitelisting (v10 only):
    // Cho phép các endpoint OAuth2, interaction/webhook dùng URL token (auth: false),
    // và Bot REST API an toàn (với Bot cần Authorization: Bot ...).
    const method = request.method.toUpperCase();
    const isTokenExchange = method === 'POST' && pathname === '/api/v10/oauth2/token';
    const isUserMe = method === 'GET' && pathname === '/api/v10/users/@me';
    const isUserGuilds = method === 'GET' && pathname === '/api/v10/users/@me/guilds';

    // discord.js sends interaction callbacks & webhook edits/followups with auth: false
    // (authenticated by x-proxy-secret + Discord interaction/webhook {token} in URL).
    const isInteractionCallback = method === 'POST'
      && /^\/api\/v10\/interactions\/\d+\/[^/]+\/callback$/.test(pathname);
    const isInteractionWebhook = ['GET', 'POST', 'PATCH', 'DELETE'].includes(method)
      && /^\/api\/v10\/webhooks\/\d+\/[^/]+(?:\/messages\/[^/]+)?$/.test(pathname);

    const authHeader = request.headers.get('authorization') || '';
    const isBotAuth = authHeader.startsWith('Bot ');
    const BOT_ALLOWED_PREFIXES = [
      '/api/v10/gateway/bot',
      '/api/v10/applications/',
      '/api/v10/oauth2/applications/@me',
      '/api/v10/guilds/',
      '/api/v10/channels/',
      '/api/v10/interactions/',
      '/api/v10/webhooks/',
      '/api/v10/users/',
    ];
    const isBotRoute = isBotAuth && BOT_ALLOWED_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix));

    if (!isTokenExchange && !isUserMe && !isUserGuilds && !isInteractionCallback && !isInteractionWebhook && !isBotRoute) {
      return new Response(JSON.stringify({
        error: `Forbidden: Method '${method}' on path '${pathname}' is not permitted through proxy`,
      }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Chuyển tiếp toàn bộ path và query sang discord.com
    const targetUrl = new URL(pathname + url.search, 'https://discord.com');

    // Clone headers và ghi đè Host header sang discord.com
    const newHeaders = new Headers(request.headers);
    newHeaders.set('Host', 'discord.com');

    // Bắt buộc xoá header xác thực bí mật và các header IP client
    newHeaders.delete('x-proxy-secret');
    newHeaders.delete('cf-connecting-ip');
    newHeaders.delete('x-forwarded-for');
    newHeaders.delete('x-real-ip');

    const response = await fetch(targetUrl.toString(), {
      method: request.method,
      headers: newHeaders,
      body: (method === 'GET' || method === 'HEAD') ? undefined : request.body,
      redirect: 'manual',
    });

    return response;
  },

  async scheduled(_controller, env, _ctx) {
    return await runKeepAlive(env);
  },
};
