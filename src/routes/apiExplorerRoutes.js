/**
 * apiExplorerRoutes.js — Stealth, server-rendered Private API Explorer (Swagger-style).
 *
 * Security invariants:
 *   1. Completely disabled when API_CONSOLE_SECRET_PATH is unset or invalid (<3 chars).
 *   2. Zero traces in dashboard/src/ or public-react/ SPA bundles.
 *   3. Constant-time URL segment matching (crypto.timingSafeEqual).
 *   4. Zero existence oracle: calls next() without modifying any response headers so
 *      unauthenticated or non-Bot-Admin callers receive the exact same SPA/Express
 *      response as any non-existent path.
 *   5. No inline <script> tags (CSP script-src 'self' compliant — serves /<slug>/app.js).
 *   6. Server-side /probe accepts ONLY a strict allowlist of read-only probes with
 *      redirect: 'manual', 5s timeout, 16KB cap, CSRF, and zero secret leakage.
 */

import crypto from 'node:crypto';

const SLUG_RE = /^[A-Za-z0-9_-]{3,128}$/;
const RESERVED_SEGMENTS = new Set([
  'api', 'auth', 'health', 'ready', 'assets', 'overview', 'login', 'system',
  'members', 'commands', 'utilities', 'audit-logs', 'economy', 'moderation',
  'analytics', 'riot', 'esports', 'music', 'voice', 'reminders',
]);
const MAX_PROBE_BYTES = 16 * 1024;
const PROBE_TIMEOUT_MS = 5_000;

const ALLOWED_PROBES = new Set([
  'dash_health',
  'redis_ping',
  'bot_health',
  'bot_ready',
  'cf_health',
  'cf_auth_reject',
  'cf_auth_valid',
]);

function timingSafeSegmentEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function getSafeOrigin(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function setStealthHeaders(res) {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

export function buildApiExplorerSpec(env = process.env) {
  const botOrigin = getSafeOrigin(env.BOT_HEALTH_URL);
  const cfOrigin = getSafeOrigin(env.DISCORD_API_BASE_URL);

  return {
    meta: {
      title: 'Private Service API Explorer',
      generatedAt: new Date().toISOString(),
      botHealthConfigured: Boolean(botOrigin),
      botHealthHost: botOrigin ? new URL(botOrigin).host : null,
      cfWorkerConfigured: Boolean(cfOrigin),
      cfWorkerHost: cfOrigin ? new URL(cfOrigin).host : null,
    },
    probes: [
      { id: 'dash_health', label: 'Dashboard /health', service: 'dashboard', description: 'Server-side Dashboard liveness check (immune to browser AdBlock /health filters).' },
      { id: 'redis_ping', label: 'Redis PING', service: 'redis', description: 'Direct Upstash REST PING from Dashboard server.' },
      { id: 'bot_health', label: 'Bot GET /health', service: 'bot', description: 'Server-side probe to BOT_HEALTH_URL/health.' },
      { id: 'bot_ready', label: 'Bot GET /ready', service: 'bot', description: 'Server-side probe to BOT_HEALTH_URL/ready (Discord + Redis + drain).' },
      { id: 'cf_health', label: 'CF Worker GET /health', service: 'cloudflare', description: 'Server-side probe to DISCORD_API_BASE_URL origin /health.' },
      { id: 'cf_auth_reject', label: 'CF Worker Auth Reject', service: 'cloudflare', description: 'Security test (expect 401): intentionally omits x-proxy-secret to verify Worker blocks unauthorized callers.' },
      { id: 'cf_auth_valid', label: 'CF Worker Auth Valid', service: 'cloudflare', description: 'Sends x-proxy-secret server-side (never exposed) to verify DISCORD_PROXY_SECRET matches Worker PROXY_SECRET.' },
    ],
    groups: [
      {
        name: 'Health & Probes',
        service: 'dashboard',
        endpoints: [
          { id: 'dash_health', service: 'dashboard', method: 'GET', path: '/health', auth: 'none', csrf: false, probeId: 'dash_health', summary: 'Liveness check (Dashboard — runs via server probe to avoid browser AdBlock false positives).' },
          { id: 'dash_ready', service: 'dashboard', method: 'GET', path: '/ready', auth: 'none', csrf: false, summary: 'Readiness check (Redis ping + graceful shutdown flag).' },
        ],
      },
      {
        name: 'Auth & Session',
        service: 'dashboard',
        endpoints: [
          { id: 'auth_me', service: 'dashboard', method: 'GET', path: '/auth/me', auth: 'none', csrf: false, summary: 'Current session user + isBotAdmin flag.' },
          { id: 'auth_diag', service: 'dashboard', method: 'GET', path: '/auth/diag', auth: 'bot_admin', csrf: false, summary: 'Redacted OAuth diagnostics (returns 404 in production unless ENABLE_AUTH_DIAG=true).' },
          { id: 'csrf_token', service: 'dashboard', method: 'GET', path: '/api/csrf-token', auth: 'session', csrf: false, summary: 'Issue/fetch session CSRF token.' },
          { id: 'invite_url', service: 'dashboard', method: 'GET', path: '/api/invite-url', auth: 'session', csrf: false, queryParams: { guildId: '{guildId}' }, summary: 'Generate Discord bot invite URL.' },
          { id: 'auth_logout', service: 'dashboard', method: 'POST', path: '/auth/logout', auth: 'session', csrf: true, destructive: true, summary: 'Destroy session and clear OAuth guild cache.' },
        ],
      },
      {
        name: 'Guilds, State & Config (OCC)',
        service: 'dashboard',
        endpoints: [
          { id: 'guilds_list', service: 'dashboard', method: 'GET', path: '/api/guilds', auth: 'session', csrf: false, queryParams: { refresh: '0' }, summary: 'List manageable guilds (batched MGET cache + lifecycle).' },
          { id: 'my_role', service: 'dashboard', method: 'GET', path: '/api/my-role', auth: 'session', csrf: false, queryParams: { guildId: '{guildId}' }, summary: 'Resolve caller role in selected guild.' },
          { id: 'guild_state', service: 'dashboard', method: 'GET', path: '/api/state', auth: 'guild_access', csrf: false, queryParams: { guildId: '{guildId}' }, summary: 'Guild summary (SCARD rankedUsers + nextTicketNumber).' },
          { id: 'guild_data', service: 'dashboard', method: 'GET', path: '/api/guild-data', auth: 'guild_access', csrf: false, queryParams: { guildId: '{guildId}' }, summary: 'Cached Discord roles/channels metadata from guild_cache.' },
          { id: 'guild_members', service: 'dashboard', method: 'GET', path: '/api/members', auth: 'guild_access', csrf: false, queryParams: { guildId: '{guildId}', page: '1', limit: '25', search: '' }, summary: 'Paginated guild member directory.' },
          { id: 'config_get', service: 'dashboard', method: 'GET', path: '/api/config', auth: 'guild_access', csrf: false, queryParams: { guildId: '{guildId}' }, summary: 'Fetch guild config (API keys redacted).' },
          { id: 'config_put', service: 'dashboard', method: 'PUT', path: '/api/config', auth: 'guild_admin', csrf: true, queryParams: { guildId: '{guildId}' }, sampleBody: { expectedConfigVersion: 1, prefix: '!' }, summary: 'Update guild config with OCC version guard (428/409).' },
          { id: 'slash_sync', service: 'dashboard', method: 'POST', path: '/api/slash-sync', auth: 'guild_admin', csrf: true, queryParams: { guildId: '{guildId}' }, sampleBody: {}, summary: 'Enqueue sync_commands job to Bot via event_queue.' },
          { id: 'cmd_toggle', service: 'dashboard', method: 'POST', path: '/api/guilds/:guildId/command-toggle', auth: 'guild_admin', csrf: true, pathParams: { guildId: '{guildId}' }, sampleBody: { commandName: 'ping', enabled: true }, summary: 'Enable/disable a command for a guild.' },
          { id: 'guild_archive', service: 'dashboard', method: 'POST', path: '/api/guilds/:guildId/archive', auth: 'guild_admin', csrf: true, destructive: true, pathParams: { guildId: '{guildId}' }, sampleBody: {}, summary: 'Archive guild config.' },
          { id: 'guild_restore', service: 'dashboard', method: 'POST', path: '/api/guilds/:guildId/restore', auth: 'guild_admin', csrf: true, pathParams: { guildId: '{guildId}' }, sampleBody: {}, summary: 'Restore archived guild config.' },
          { id: 'guild_reset', service: 'dashboard', method: 'POST', path: '/api/guilds/:guildId/reset', auth: 'guild_admin', csrf: true, destructive: true, pathParams: { guildId: '{guildId}' }, sampleBody: { confirmGuildId: '{guildId}' }, summary: 'DESTRUCTIVE: Reset guild config to defaults.' },
        ],
      },
      {
        name: 'Reminders & Images',
        service: 'dashboard',
        endpoints: [
          { id: 'rem_create', service: 'dashboard', method: 'POST', path: '/api/guilds/:guildId/reminders', auth: 'guild_admin', csrf: true, pathParams: { guildId: '{guildId}' }, sampleBody: { channelId: '123456789012345678', message: 'Test reminder', time: '2030-01-01T00:00:00.000Z', repeat: 'none', enabled: false }, summary: 'Create a scheduled reminder.' },
          { id: 'rem_patch', service: 'dashboard', method: 'PATCH', path: '/api/guilds/:guildId/reminders/:reminderId', auth: 'guild_admin', csrf: true, pathParams: { guildId: '{guildId}', reminderId: 'rem_id' }, sampleBody: { expectedVersion: 1, enabled: false }, summary: 'Update a reminder with OCC version.' },
          { id: 'rem_delete', service: 'dashboard', method: 'DELETE', path: '/api/guilds/:guildId/reminders/:reminderId', auth: 'guild_admin', csrf: true, destructive: true, pathParams: { guildId: '{guildId}', reminderId: 'rem_id' }, queryParams: { expectedVersion: '1' }, summary: 'Delete a reminder with OCC version.' },
          { id: 'rem_img_list', service: 'dashboard', method: 'GET', path: '/api/guilds/:guildId/reminder-images', auth: 'guild_access', csrf: false, pathParams: { guildId: '{guildId}' }, summary: 'List guild reminder images.' },
          { id: 'rem_img_upload', service: 'dashboard', method: 'POST', path: '/api/guilds/:guildId/reminder-images', auth: 'guild_admin', csrf: true, pathParams: { guildId: '{guildId}' }, sampleBody: { name: 'sample.png', dataUri: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=' }, summary: 'Upload reminder image (3MB JSON body limit, header-dimension checked).' },
          { id: 'rem_img_get', service: 'dashboard', method: 'GET', path: '/api/guilds/:guildId/reminder-images/:imgId', auth: 'guild_access', csrf: false, pathParams: { guildId: '{guildId}', imgId: 'img_id' }, summary: 'Fetch reminder image binary.' },
          { id: 'rem_img_del', service: 'dashboard', method: 'DELETE', path: '/api/guilds/:guildId/reminder-images/:imgId', auth: 'guild_admin', csrf: true, destructive: true, pathParams: { guildId: '{guildId}', imgId: 'img_id' }, summary: 'Delete reminder image.' },
        ],
      },
      {
        name: 'Counters, VoiceMaster & Panels',
        service: 'dashboard',
        endpoints: [
          { id: 'counters_list', service: 'dashboard', method: 'GET', path: '/api/guilds/:guildId/counters', auth: 'guild_access', csrf: false, pathParams: { guildId: '{guildId}' }, summary: 'List stat counter channels.' },
          { id: 'counters_save', service: 'dashboard', method: 'POST', path: '/api/guilds/:guildId/counters', auth: 'guild_admin', csrf: true, pathParams: { guildId: '{guildId}' }, sampleBody: { countersEnabled: true, counter: { type: 'members', template: 'Members: {count}' } }, summary: 'Create/update stat counter (channelId protected).' },
          { id: 'counters_del', service: 'dashboard', method: 'DELETE', path: '/api/guilds/:guildId/counters/:counterId', auth: 'guild_admin', csrf: true, destructive: true, pathParams: { guildId: '{guildId}', counterId: 'counter_id' }, summary: 'Delete stat counter (bot-owned channels only).' },
          { id: 'counters_sync', service: 'dashboard', method: 'POST', path: '/api/guilds/:guildId/counters/sync', auth: 'guild_admin', csrf: true, pathParams: { guildId: '{guildId}' }, sampleBody: {}, summary: 'Enqueue sync_counters job.' },
          { id: 'vc_setup', service: 'dashboard', method: 'POST', path: '/api/guilds/:guildId/temp-vc-setup', auth: 'guild_admin', csrf: true, pathParams: { guildId: '{guildId}' }, sampleBody: {}, summary: 'Enqueue setup_temp_vc job.' },
          { id: 'vc_reset', service: 'dashboard', method: 'POST', path: '/api/guilds/:guildId/temp-vc-reset', auth: 'guild_admin', csrf: true, destructive: true, pathParams: { guildId: '{guildId}' }, sampleBody: {}, summary: 'Enqueue reset_temp_vc job (bot-owned channels only).' },
          { id: 'selfrole_post', service: 'dashboard', method: 'POST', path: '/api/config/post-selfrole-panel', auth: 'guild_admin', csrf: true, queryParams: { guildId: '{guildId}' }, sampleBody: { panelId: 'panel_id' }, summary: 'Post reaction self-role panel to Discord.' },
          { id: 'esports_test', service: 'dashboard', method: 'POST', path: '/api/esports/test-notify', auth: 'guild_admin', csrf: true, queryParams: { guildId: '{guildId}' }, sampleBody: {}, summary: 'Send sample Esports alert embed (uses esportsChannelId configured in guild config).' },
        ],
      },
      {
        name: 'Analytics & Audit Logs',
        service: 'dashboard',
        endpoints: [
          { id: 'analytics_get', service: 'dashboard', method: 'GET', path: '/api/analytics', auth: 'guild_access', csrf: false, queryParams: { guildId: '{guildId}', range: '7d' }, summary: 'Telemetry analytics (7d/30d/90d, cached + deduped).' },
          { id: 'audit_logs_get', service: 'dashboard', method: 'GET', path: '/api/guilds/:guildId/audit-logs', auth: 'guild_access', csrf: false, pathParams: { guildId: '{guildId}' }, summary: 'Recent redacted guild audit logs (up to 100).' },
        ],
      },
      {
        name: 'System & Bot Profile (Bot Admin)',
        service: 'dashboard',
        endpoints: [
          { id: 'sys_status', service: 'dashboard', method: 'GET', path: '/api/status', auth: 'session', csrf: false, summary: 'Bot heartbeat, Upstash metrics & UptimeRobot (extra fields for Bot Admin).' },
          { id: 'sys_keepalive', service: 'dashboard', method: 'GET', path: '/api/keepalive-status', auth: 'session', csrf: false, summary: 'Keepalive channel status.' },
          { id: 'sys_logs', service: 'dashboard', method: 'GET', path: '/api/system/logs', auth: 'bot_admin', csrf: false, summary: 'Fetch recent bot/dashboard logs.' },
          { id: 'sys_logs_stream', service: 'dashboard', method: 'GET', path: '/api/system/logs/stream', auth: 'bot_admin', csrf: false, sse: true, summary: 'SSE live console stream (text/event-stream, captures first chunk safely).' },
          { id: 'sys_presence', service: 'dashboard', method: 'POST', path: '/api/system/presence', auth: 'bot_admin', csrf: true, sampleBody: { text: '/help | {guilds} servers', type: 'WATCHING' }, summary: 'Update global bot presence.' },
          { id: 'sys_profile_presets', service: 'dashboard', method: 'GET', path: '/api/system/bot-profile/presets', auth: 'bot_admin', csrf: false, summary: 'List built-in Bot Profile presets.' },
          { id: 'sys_profile_apply', service: 'dashboard', method: 'POST', path: '/api/system/bot-profile', auth: 'bot_admin', csrf: true, sampleBody: { scope: 'global', bio: '' }, summary: 'Enqueue bot profile update job (2MB limit).' },
          { id: 'sys_profile_job', service: 'dashboard', method: 'GET', path: '/api/system/bot-profile/jobs/:jobId', auth: 'bot_admin', csrf: false, pathParams: { jobId: '00000000-0000-4000-8000-000000000000' }, summary: 'Poll bot profile update job status (UUID jobId).' },
        ],
      },
      {
        name: 'Bot Service (Reference & Server Probe)',
        service: 'bot',
        endpoints: [
          { id: 'bot_health_ref', service: 'bot', method: 'GET', path: '/health', auth: 'none', csrf: false, probeId: 'bot_health', summary: 'Bot HTTP liveness (tag, guilds, uptime).' },
          { id: 'bot_ready_ref', service: 'bot', method: 'GET', path: '/ready', auth: 'none', csrf: false, probeId: 'bot_ready', summary: 'Bot readiness (Discord + Redis + !isShuttingDown).' },
        ],
      },
      {
        name: 'Cloudflare Worker Proxy (Reference & Probe)',
        service: 'cloudflare',
        endpoints: [
          { id: 'cf_health_ref', service: 'cloudflare', method: 'GET', path: '/health', auth: 'none', csrf: false, probeId: 'cf_health', summary: 'Edge proxy liveness + authConfigured flag.' },
          { id: 'cf_auth_reject_ref', service: 'cloudflare', method: 'GET', path: '/api/v10/users/@me (no secret)', auth: 'none', csrf: false, probeId: 'cf_auth_reject', summary: 'Verify fail-closed 401 when x-proxy-secret is absent.' },
          { id: 'cf_auth_valid_ref', service: 'cloudflare', method: 'GET', path: '/api/v10/users/@me (with server secret)', auth: 'proxy_secret', csrf: false, probeId: 'cf_auth_valid', summary: 'Verify DISCORD_PROXY_SECRET matches Worker PROXY_SECRET without leaking secret.' },
          { id: 'cf_oauth_token', service: 'cloudflare', method: 'POST', path: '/api/v10/oauth2/token', auth: 'proxy_secret', csrf: false, summary: 'OAuth2 token exchange forwarder (whitelisted).' },
          { id: 'cf_user_me', service: 'cloudflare', method: 'GET', path: '/api/v10/users/@me', auth: 'proxy_secret', csrf: false, summary: 'Current Discord user forwarder.' },
          { id: 'cf_user_guilds', service: 'cloudflare', method: 'GET', path: '/api/v10/users/@me/guilds', auth: 'proxy_secret', csrf: false, summary: 'User guilds list forwarder.' },
          { id: 'cf_interaction_cb', service: 'cloudflare', method: 'POST', path: '/api/v10/interactions/:id/:token/callback', auth: 'proxy_secret', csrf: false, summary: 'Discord interaction callback forwarder (redirect: manual).' },
          { id: 'cf_webhook_msg', service: 'cloudflare', method: 'PATCH', path: '/api/v10/webhooks/:id/:token/messages/:msgId', auth: 'proxy_secret', csrf: false, summary: 'Interaction followup/webhook edit forwarder (GET/POST/PATCH/DELETE).' },
        ],
      },
    ],
  };
}

async function readBoundedText(res, maxBytes = MAX_PROBE_BYTES) {
  if (!res) return '';
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let total = 0;
    let out = '';
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        const remaining = maxBytes - total;
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        total += slice.byteLength;
        out += decoder.decode(slice, { stream: true });
        if (value.byteLength > remaining) {
          await reader.cancel().catch(() => null);
          break;
        }
      }
      out += decoder.decode();
    } finally {
      reader.releaseLock?.();
    }
    return out;
  }
  const text = await res.text();
  return text.length > maxBytes ? text.slice(0, maxBytes) : text;
}

function pickSafeHeaders(res) {
  const safeHeaders = {};
  for (const h of ['content-type', 'x-request-id', 'cf-ray', 'server']) {
    const val = res?.headers?.get?.(h);
    if (val) safeHeaders[h] = val;
  }
  return safeHeaders;
}

async function runAllowlistedProbe(target, redis, env = process.env) {
  const startedAt = Date.now();
  if (target === 'dash_health') {
    const isProd = env.NODE_ENV === 'production';
    return {
      target,
      ok: true,
      status: 200,
      durationMs: Date.now() - startedAt,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: isProd
        ? { status: 'ok', via: 'server_probe' }
        : { status: 'ok', uptime: process.uptime(), via: 'server_probe' },
    };
  }
  if (target === 'redis_ping') {
    if (!redis) {
      return { target, ok: false, status: 503, durationMs: Date.now() - startedAt, headers: {}, body: { error: 'Redis not configured' } };
    }
    const res = typeof redis.ping === 'function' ? await redis.ping() : await redis.get('heartbeat:bot');
    return { target, ok: true, status: 200, durationMs: Date.now() - startedAt, headers: {}, body: { result: res } };
  }

  let url;
  const fetchHeaders = {};
  let hasHeaders = false;
  let expectStatus = (s) => s >= 200 && s < 300;
  if (target === 'bot_health' || target === 'bot_ready') {
    const origin = getSafeOrigin(env.BOT_HEALTH_URL);
    if (!origin) {
      return { target, ok: false, status: 0, durationMs: Date.now() - startedAt, headers: {}, body: { error: 'BOT_HEALTH_URL is not configured on Dashboard.' } };
    }
    url = `${origin}${target === 'bot_health' ? '/health' : '/ready'}`;
  } else if (target === 'cf_health' || target === 'cf_auth_reject' || target === 'cf_auth_valid') {
    const origin = getSafeOrigin(env.DISCORD_API_BASE_URL);
    if (!origin) {
      return { target, ok: false, status: 0, durationMs: Date.now() - startedAt, headers: {}, body: { error: 'DISCORD_API_BASE_URL is not configured on Dashboard.' } };
    }
    url = `${origin}${target === 'cf_health' ? '/health' : '/api/v10/users/@me'}`;
    if (target === 'cf_auth_reject') {
      expectStatus = (s) => s === 401;
    } else if (target === 'cf_auth_valid') {
      const proxySecret = String(env.DISCORD_PROXY_SECRET ?? '').trim();
      if (!proxySecret) {
        return {
          target,
          ok: false,
          status: 0,
          durationMs: Date.now() - startedAt,
          headers: {},
          body: { verified: false, error: 'DISCORD_PROXY_SECRET is not configured on Dashboard.' },
        };
      }
      fetchHeaders['x-proxy-secret'] = proxySecret;
      hasHeaders = true;
    }
  } else {
    throw new Error('UNSUPPORTED_PROBE');
  }

  const fetchOpts = {
    method: 'GET',
    redirect: 'manual',
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  };
  if (hasHeaders) fetchOpts.headers = fetchHeaders;
  const res = await fetch(url, fetchOpts);
  const text = await readBoundedText(res, MAX_PROBE_BYTES);
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {
    // keep plain text preview
  }
  const safeHeaders = pickSafeHeaders(res);
  if (target === 'cf_auth_valid') {
    const isProxyReject = typeof body === 'object'
      && body !== null
      && /proxy secret missing or invalid/i.test(String(body.error || ''));
    const ok = !isProxyReject && (res.status === 401 || (res.status >= 200 && res.status < 300));
    return {
      target,
      ok,
      status: res.status,
      durationMs: Date.now() - startedAt,
      headers: safeHeaders,
      body: {
        verified: ok,
        note: ok
          ? 'PASS: Worker accepted x-proxy-secret and forwarded to Discord API (Discord returned 401 only because no user Bearer token was sent).'
          : 'FAIL: Worker rejected x-proxy-secret — verify DISCORD_PROXY_SECRET matches Worker PROXY_SECRET.',
        upstreamResponse: body,
      },
    };
  }
  if (target === 'cf_auth_reject') {
    const ok = expectStatus(res.status);
    return {
      target,
      ok,
      status: res.status,
      durationMs: Date.now() - startedAt,
      headers: safeHeaders,
      body: {
        verified: ok,
        note: ok
          ? 'PASS (Expected 401): Worker properly blocked unauthenticated request without x-proxy-secret.'
          : 'FAIL: Worker did not reject unauthenticated request with HTTP 401.',
        workerResponse: body,
      },
    };
  }
  return {
    target,
    ok: expectStatus(res.status),
    status: res.status,
    durationMs: Date.now() - startedAt,
    headers: safeHeaders,
    body,
  };
}

function buildHtml(slug) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="robots" content="noindex,nofollow,noarchive" />
  <title>Private API Explorer</title>
  <style>
    :root { --bg:#0a0b0e; --s1:#12141a; --s2:#181b23; --bd:rgba(255,255,255,.1); --t1:#eef0f4; --t2:#9ca3af; --t3:#6b7280; --acc:#4ade80; --get:#38bdf8; --post:#4ade80; --put:#facc15; --patch:#fb923c; --del:#f87171; }
    * { box-sizing:border-box; margin:0; padding:0; }
    body { background:var(--bg); color:var(--t1); font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:13px; line-height:1.45; }
    header { position:sticky; top:0; z-index:20; background:var(--s1); border-bottom:1px solid var(--bd); padding:14px 20px; display:flex; flex-wrap:wrap; gap:12px; align-items:center; justify-content:space-between; }
    h1 { font-size:15px; letter-spacing:.06em; }
    .badge { font-size:11px; padding:2px 8px; border:1px solid var(--bd); background:var(--s2); color:var(--t2); }
    .controls { display:flex; flex-wrap:wrap; gap:8px; align-items:center; padding:12px 20px; border-bottom:1px solid var(--bd); background:var(--s1); }
    input, select, textarea, button { background:var(--bg); color:var(--t1); border:1px solid var(--bd); padding:6px 10px; font:inherit; }
    button { cursor:pointer; background:var(--s2); }
    button:hover { border-color:var(--acc); color:var(--acc); }
    button.primary { border-color:var(--acc); color:var(--acc); }
    main { max-width:1280px; margin:0 auto; padding:16px 20px 60px; display:flex; flex-direction:column; gap:18px; }
    .probe-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(230px,1fr)); gap:10px; }
    .probe-card { background:var(--s1); border:1px solid var(--bd); padding:10px 12px; display:flex; flex-direction:column; gap:6px; }
    .probe-status.ok { color:var(--acc); }
    .probe-status.fail { color:var(--del); }
    .group h2 { font-size:12px; color:var(--t2); text-transform:uppercase; letter-spacing:.08em; margin-bottom:8px; }
    .ep { background:var(--s1); border:1px solid var(--bd); margin-bottom:8px; }
    .ep-head { width:100%; display:flex; align-items:center; gap:10px; padding:9px 12px; background:transparent; border:0; text-align:left; }
    .method { min-width:62px; text-align:center; font-weight:700; font-size:11px; padding:2px 6px; border:1px solid currentColor; }
    .m-GET { color:var(--get); } .m-POST { color:var(--post); } .m-PUT { color:var(--put); } .m-PATCH { color:var(--patch); } .m-DELETE { color:var(--del); }
    .path { font-weight:700; color:var(--t1); }
    .summary { color:var(--t2); margin-left:auto; font-size:12px; }
    .ep-body { display:none; border-top:1px solid var(--bd); padding:12px; background:var(--s2); flex-direction:column; gap:10px; }
    .ep.open .ep-body { display:flex; }
    .row { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
    textarea { width:100%; min-height:110px; resize:vertical; }
    pre { background:var(--bg); border:1px solid var(--bd); padding:10px; overflow:auto; max-height:320px; white-space:pre-wrap; word-break:break-word; }
    .muted { color:var(--t3); font-size:11px; }
    .hidden { display:none !important; }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>PRIVATE API EXPLORER // STEALTH OPS</h1>
      <div class="muted" id="metaLine">Loading specification...</div>
    </div>
    <div class="row">
      <span class="badge" id="csrfBadge">CSRF: pending</span>
      <button type="button" class="primary" id="runSmokeBtn">RUN SAFE GET SMOKE</button>
      <button type="button" class="primary" id="runAllProbesBtn">RUN ALL PROBES</button>
    </div>
  </header>
  <div class="controls">
    <select id="guildSelect"><option value="">Guild ID (auto-load...)</option></select>
    <input id="manualGuildInput" placeholder="Manual guildId override" size="22" />
    <select id="serviceFilter">
      <option value="all">Service: All</option>
      <option value="dashboard">Dashboard</option>
      <option value="bot">Bot</option>
      <option value="cloudflare">Cloudflare Worker</option>
    </select>
    <select id="methodFilter">
      <option value="all">Method: All</option>
      <option value="GET">GET</option>
      <option value="POST">POST</option>
      <option value="PUT">PUT</option>
      <option value="PATCH">PATCH</option>
      <option value="DELETE">DELETE</option>
    </select>
    <input id="searchInput" placeholder="Search path or summary..." size="28" />
  </div>
  <main>
    <section id="smokeSection" class="hidden">
      <h2 style="font-size:12px;color:var(--t2);margin-bottom:8px;letter-spacing:.08em;">SAFE READ-ONLY API SMOKE TEST RESULTS</h2>
      <pre id="smokeOut">—</pre>
    </section>
    <section>
      <h2 style="font-size:12px;color:var(--t2);margin-bottom:8px;letter-spacing:.08em;">SERVER-SIDE INFRASTRUCTURE PROBES (NO SECRETS EXPOSED)</h2>
      <div class="probe-grid" id="probeGrid"></div>
    </section>
    <section id="groupsContainer"></section>
  </main>
  <script src="/${slug}/app.js" defer></script>
</body>
</html>`;
}

function buildClientJs() {
  return `(() => {
  'use strict';
  const basePath = window.location.pathname.replace(/\\/+$/, '');
  const state = { spec: null, csrfToken: '', guilds: [] };

  const el = (tag, attrs = {}, text = '') => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'className') node.className = v;
      else if (k === 'text') node.textContent = v;
      else node.setAttribute(k, v);
    }
    if (text) node.textContent = text;
    return node;
  };

  function activeGuildId() {
    return document.getElementById('manualGuildInput').value.trim()
      || document.getElementById('guildSelect').value.trim()
      || '';
  }

  function formatQueryParams(params) {
    if (!params) return '';
    return Object.entries(params).map(([k, v]) => {
      const str = String(v);
      return encodeURIComponent(k) + '=' + (str === '{guildId}' ? '{guildId}' : encodeURIComponent(str));
    }).join('&');
  }

  function substituteGuild(str) {
    const gid = activeGuildId();
    return gid ? String(str).replace(/\\{guildId\\}|%7BguildId%7D/gi, gid) : String(str);
  }

  async function refreshCsrf() {
    try {
      const res = await fetch('/api/csrf-token', { credentials: 'same-origin' });
      const data = await res.json();
      if (res.ok && data?.csrfToken) {
        state.csrfToken = data.csrfToken;
        document.getElementById('csrfBadge').textContent = 'CSRF: ready';
      }
    } catch {
      document.getElementById('csrfBadge').textContent = 'CSRF: error';
    }
  }

  async function loadGuilds() {
    const sel = document.getElementById('guildSelect');
    try {
      const res = await fetch('/api/guilds', { credentials: 'same-origin' });
      const data = await res.json();
      state.guilds = Array.isArray(data?.guilds) ? data.guilds : [];
      sel.innerHTML = '';
      sel.appendChild(el('option', { value: '' }, state.guilds.length ? 'Select guild...' : 'No guilds'));
      for (const g of state.guilds) {
        sel.appendChild(el('option', { value: g.id }, g.name + ' (' + g.id + ')'));
      }
      if (state.guilds[0]) sel.value = state.guilds[0].id;
    } catch {
      sel.innerHTML = '';
      sel.appendChild(el('option', { value: '' }, 'Failed to load guilds'));
    }
  }

  async function runProbe(probeId, cardStatus, cardOut) {
    cardStatus.textContent = 'probing...';
    cardStatus.className = 'probe-status muted';
    if (!state.csrfToken) await refreshCsrf();
    try {
      const res = await fetch(basePath + '/probe', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': state.csrfToken },
        body: JSON.stringify({ target: probeId }),
      });
      const data = await res.json();
      cardStatus.textContent = (data.ok ? 'PASS' : 'FAIL') + ' HTTP ' + data.status + ' (' + data.durationMs + 'ms)';
      cardStatus.className = 'probe-status ' + (data.ok ? 'ok' : 'fail');
      cardOut.textContent = typeof data.body === 'string' ? data.body : JSON.stringify(data.body, null, 2);
    } catch (err) {
      cardStatus.textContent = 'ERROR';
      cardStatus.className = 'probe-status fail';
      cardOut.textContent = String(err?.message || err);
    }
  }

  function renderProbes() {
    const grid = document.getElementById('probeGrid');
    grid.innerHTML = '';
    const runners = [];
    for (const p of state.spec.probes || []) {
      const card = el('div', { className: 'probe-card' });
      const top = el('div', { className: 'row' });
      top.appendChild(el('strong', {}, p.label));
      const status = el('span', { className: 'probe-status muted' }, 'idle');
      const btn = el('button', { type: 'button' }, 'Probe');
      const out = el('pre', {}, '—');
      btn.addEventListener('click', () => runProbe(p.id, status, out));
      runners.push(() => runProbe(p.id, status, out));
      card.appendChild(top);
      card.appendChild(el('div', { className: 'muted' }, p.description));
      const actions = el('div', { className: 'row' });
      actions.appendChild(btn);
      actions.appendChild(status);
      card.appendChild(actions);
      card.appendChild(out);
      grid.appendChild(card);
    }
    document.getElementById('runAllProbesBtn').onclick = () => runners.forEach((fn) => fn());
  }

  function renderGroups() {
    const container = document.getElementById('groupsContainer');
    container.innerHTML = '';
    const svc = document.getElementById('serviceFilter').value;
    const mth = document.getElementById('methodFilter').value;
    const q = document.getElementById('searchInput').value.trim().toLowerCase();

    for (const group of state.spec.groups || []) {
      const eps = (group.endpoints || []).filter((ep) => {
        if (svc !== 'all' && ep.service !== svc) return false;
        if (mth !== 'all' && ep.method !== mth) return false;
        if (q && !(ep.path + ' ' + ep.summary + ' ' + group.name).toLowerCase().includes(q)) return false;
        return true;
      });
      if (!eps.length) continue;

      const sec = el('div', { className: 'group' });
      sec.appendChild(el('h2', {}, group.name + ' (' + eps.length + ')'));
      for (const ep of eps) {
        const card = el('div', { className: 'ep' });
        const head = el('button', { type: 'button', className: 'ep-head' });
        head.appendChild(el('span', { className: 'method m-' + ep.method }, ep.method));
        head.appendChild(el('span', { className: 'path' }, ep.path));
        head.appendChild(el('span', { className: 'badge' }, ep.auth));
        head.appendChild(el('span', { className: 'summary' }, ep.summary));
        head.addEventListener('click', () => card.classList.toggle('open'));

        const body = el('div', { className: 'ep-body' });
        const pathInput = el('input', { value: ep.path, size: '44' });
        const queryInput = el('input', {
          placeholder: 'Query string e.g. guildId=...',
          value: formatQueryParams(ep.queryParams),
          size: '34',
        });
        const bodyInput = el('textarea', {});
        if (ep.sampleBody !== undefined) {
          bodyInput.value = JSON.stringify(ep.sampleBody, null, 2);
        }
        const out = el('pre', {}, 'Click Execute to send request.');
        const statusLine = el('span', { className: 'muted' }, '');

        const actions = el('div', { className: 'row' });
        const execBtn = el('button', { type: 'button', className: 'primary' }, ep.probeId ? 'Run Server Probe' : 'Execute');
        const copyBtn = el('button', { type: 'button' }, 'Copy cURL');

        const buildTargetUrl = () => {
          let p = substituteGuild(pathInput.value.trim());
          if (ep.pathParams) {
            for (const [k, v] of Object.entries(ep.pathParams)) {
              p = p.replace(':' + k, encodeURIComponent(substituteGuild(v)));
            }
          }
          const qs = substituteGuild(queryInput.value.trim().replace(/^\\?/, ''));
          return qs ? p + '?' + qs : p;
        };

        copyBtn.addEventListener('click', async () => {
          const url = window.location.origin + buildTargetUrl();
          const lines = ['curl -i -X ' + ep.method + ' "' + url + '"'];
          if (ep.csrf) lines.push('  -H "X-CSRF-Token: <csrf>"');
          if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(ep.method) && bodyInput.value.trim()) {
            const sq = String.fromCharCode(39);
            const escaped = bodyInput.value.trim().split(sq).join(sq + String.fromCharCode(92) + sq + sq);
            lines.push('  -H "Content-Type: application/json" -d ' + sq + escaped + sq);
          }
          await navigator.clipboard?.writeText(lines.join(' ' + String.fromCharCode(92, 10))).catch(() => null);
          statusLine.textContent = 'cURL copied';
        });

        execBtn.addEventListener('click', async () => {
          if (ep.probeId) {
            await runProbe(ep.probeId, statusLine, out);
            return;
          }
          if (ep.service !== 'dashboard') {
            out.textContent = 'Reference-only upstream route (use server-side Probes above to test without exposing proxy secrets).';
            return;
          }
          if (ep.destructive && !window.confirm('Execute destructive request ' + ep.method + ' ' + buildTargetUrl() + '?')) {
            return;
          }
          const targetUrl = buildTargetUrl();
          const isMutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(ep.method);
          const buildOpts = () => {
            const headers = {};
            const opts = { method: ep.method, credentials: 'same-origin', headers };
            if ((ep.csrf || isMutating) && state.csrfToken) {
              headers['X-CSRF-Token'] = state.csrfToken;
            }
            if (['POST', 'PUT', 'PATCH'].includes(ep.method) && bodyInput.value.trim()) {
              headers['Content-Type'] = 'application/json';
              opts.body = substituteGuild(bodyInput.value.trim());
            }
            return opts;
          };

          if ((ep.csrf || isMutating) && !state.csrfToken) {
            await refreshCsrf();
          }

          const t0 = performance.now();
          const controller = new AbortController();
          const timeoutMs = ep.sse ? 2500 : 15000;
          let sseIntentionalAbort = false;
          const timer = window.setTimeout(() => {
            if (ep.sse) sseIntentionalAbort = true;
            controller.abort();
          }, timeoutMs);

          try {
            let opts = buildOpts();
            opts.signal = controller.signal;
            let res = await fetch(targetUrl, opts);
            let contentType = String(res.headers.get('content-type') || '').toLowerCase();

            // Retry once with refreshed CSRF token if a mutating request hit stale CSRF 403
            if (isMutating && res.status === 403 && !contentType.startsWith('image/')) {
              const probeTxt = await res.clone().text().catch(() => '');
              if (/csrf/i.test(probeTxt)) {
                await refreshCsrf();
                opts = buildOpts();
                opts.signal = controller.signal;
                res = await fetch(targetUrl, opts);
                contentType = String(res.headers.get('content-type') || '').toLowerCase();
              }
            }

            const ms = Math.round(performance.now() - t0);
            if (ep.id === 'auth_logout' && res.status === 200) {
              state.csrfToken = '';
              document.getElementById('csrfBadge').textContent = 'CSRF: logged out';
            }

            if (ep.sse || contentType.includes('text/event-stream')) {
              let captured = '';
              if (res.body && typeof res.body.getReader === 'function') {
                const reader = res.body.getReader();
                const decoder = new TextDecoder('utf-8');
                const deadline = Date.now() + 2000;
                try {
                  while (Date.now() < deadline && captured.length < 4096) {
                    const chunk = await reader.read();
                    if (chunk.done) break;
                    captured += decoder.decode(chunk.value, { stream: true });
                    if (captured.includes(String.fromCharCode(10, 10)) || captured.trim().length > 0) break;
                  }
                } catch (streamErr) {
                  if (streamErr?.name !== 'AbortError') throw streamErr;
                } finally {
                  sseIntentionalAbort = true;
                  controller.abort();
                  await reader.cancel().catch(() => null);
                }
              }
              statusLine.textContent = 'HTTP ' + res.status + ' (' + ms + 'ms - SSE sample)';
              out.textContent = captured.trim() || '(SSE stream opened cleanly; no event emitted within 2s)';
              return;
            }

            if (contentType.startsWith('image/')) {
              const buf = await res.arrayBuffer();
              statusLine.textContent = 'HTTP ' + res.status + ' (' + ms + 'ms)';
              out.textContent = '[Binary image: ' + contentType + ', ' + buf.byteLength + ' bytes]';
              return;
            }

            const txt = await res.text();
            statusLine.textContent = 'HTTP ' + res.status + ' (' + ms + 'ms)';
            try {
              out.textContent = JSON.stringify(JSON.parse(txt), null, 2);
            } catch {
              out.textContent = txt.slice(0, 16000);
            }
          } catch (err) {
            if (err?.name === 'AbortError' && sseIntentionalAbort) {
              statusLine.textContent = 'SSE SAMPLE CLOSED';
              out.textContent = '(SSE stream aborted after sample window)';
            } else if (err?.name === 'AbortError') {
              statusLine.textContent = 'TIMEOUT (15s)';
              out.textContent = 'Request timed out: ' + ep.method + ' ' + targetUrl;
            } else {
              const healthHint = targetUrl.includes('/health')
                ? ' (Hint: browser AdBlock/Privacy filters often block /health — use Server Probe.)'
                : '';
              statusLine.textContent = 'NETWORK ERROR';
              out.textContent = 'Failed to fetch ' + ep.method + ' ' + targetUrl + ': ' + String(err?.message || err) + healthHint;
            }
          } finally {
            window.clearTimeout(timer);
          }
        });

        actions.appendChild(execBtn);
        actions.appendChild(copyBtn);
        actions.appendChild(statusLine);

        if (ep.service === 'dashboard' && !ep.probeId) {
          const row1 = el('div', { className: 'row' });
          row1.appendChild(pathInput);
          row1.appendChild(queryInput);
          body.appendChild(row1);
          if (['POST', 'PUT', 'PATCH'].includes(ep.method)) {
            body.appendChild(bodyInput);
          }
        }
        body.appendChild(actions);
        body.appendChild(out);
        card.appendChild(head);
        card.appendChild(body);
        sec.appendChild(card);
      }
      container.appendChild(sec);
    }
  }

  async function runSafeSmokeTest() {
    const sec = document.getElementById('smokeSection');
    const out = document.getElementById('smokeOut');
    sec.classList.remove('hidden');
    out.textContent = 'Running safe read-only probes & GET checks...';
    if (!state.csrfToken) await refreshCsrf();

    const lines = [];
    let passed = 0;
    let warned = 0;
    let failed = 0;

    for (const p of state.spec.probes || []) {
      const t0 = performance.now();
      try {
        const res = await fetch(basePath + '/probe', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': state.csrfToken },
          body: JSON.stringify({ target: p.id }),
        });
        const data = await res.json();
        const ms = Math.round(performance.now() - t0);
        if (data.ok) {
          passed += 1;
          lines.push('[PASS] PROBE ' + p.id + ' -> HTTP ' + data.status + ' (' + ms + 'ms)');
        } else {
          failed += 1;
          lines.push('[FAIL] PROBE ' + p.id + ' -> HTTP ' + data.status + ' (' + ms + 'ms)');
        }
      } catch (err) {
        failed += 1;
        lines.push('[FAIL] PROBE ' + p.id + ' -> ' + String(err?.message || err));
      }
    }

    const gid = activeGuildId();
    for (const group of state.spec.groups || []) {
      for (const ep of group.endpoints || []) {
        if (ep.service !== 'dashboard' || ep.method !== 'GET' || ep.sse || ep.probeId) continue;
        if (ep.path.includes(':imgId')) {
          lines.push('[SKIP] GET ' + ep.path + ' (requires uploaded imgId)');
          continue;
        }
        const needsGuild = ep.path.includes(':guildId') || (ep.queryParams && Object.values(ep.queryParams).some((v) => String(v) === '{guildId}'));
        if (needsGuild && !gid) {
          lines.push('[SKIP] GET ' + ep.path + ' (select a guild first)');
          continue;
        }
        let target = substituteGuild(ep.path);
        if (ep.pathParams) {
          for (const [k, v] of Object.entries(ep.pathParams)) {
            target = target.replace(':' + k, encodeURIComponent(substituteGuild(v)));
          }
        }
        const qs = substituteGuild(formatQueryParams(ep.queryParams));
        const url = qs ? target + '?' + qs : target;
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 10000);
        const t0 = performance.now();
        try {
          const res = await fetch(url, { credentials: 'same-origin', signal: controller.signal });
          const ms = Math.round(performance.now() - t0);
          if (res.ok) {
            passed += 1;
            lines.push('[PASS] GET ' + url + ' -> HTTP ' + res.status + ' (' + ms + 'ms)');
          } else if (ep.id === 'auth_diag' && res.status === 404) {
            passed += 1;
            lines.push('[PASS] GET ' + url + ' -> HTTP 404 (prod disabled, expected) (' + ms + 'ms)');
          } else if (ep.id === 'guild_data' && res.status === 503) {
            warned += 1;
            lines.push('[WARN] GET ' + url + ' -> HTTP 503 (bot guild_cache cold) (' + ms + 'ms)');
          } else {
            failed += 1;
            lines.push('[FAIL] GET ' + url + ' -> HTTP ' + res.status + ' (' + ms + 'ms)');
          }
        } catch (err) {
          failed += 1;
          lines.push('[FAIL] GET ' + url + ' -> ' + String(err?.message || err));
        } finally {
          window.clearTimeout(timer);
        }
      }
    }

    lines.unshift('SUMMARY: ' + passed + ' PASS | ' + warned + ' WARN | ' + failed + ' FAIL', '');
    out.textContent = lines.join(String.fromCharCode(10));
  }

  async function init() {
    await Promise.all([refreshCsrf(), loadGuilds()]);
    const specRes = await fetch(basePath + '/spec.json', { credentials: 'same-origin' });
    state.spec = await specRes.json();
    const m = state.spec.meta || {};
    document.getElementById('metaLine').textContent =
      'Bot Probe: ' + (m.botHealthConfigured ? m.botHealthHost : 'unset (set BOT_HEALTH_URL)') +
      ' | CF Worker: ' + (m.cfWorkerConfigured ? m.cfWorkerHost : 'unset (set DISCORD_API_BASE_URL)');
    renderProbes();
    renderGroups();
    document.getElementById('runSmokeBtn').addEventListener('click', runSafeSmokeTest);
    document.getElementById('serviceFilter').addEventListener('change', renderGroups);
    document.getElementById('methodFilter').addEventListener('change', renderGroups);
    document.getElementById('searchInput').addEventListener('input', renderGroups);
  }

  init().catch((err) => {
    document.getElementById('metaLine').textContent = 'Failed to initialize: ' + String(err?.message || err);
  });
})();`;
}

export function registerApiExplorerRoutes(app, { auth, csrf, writeRateLimit, redis }) {
  const rawSlug = String(process.env.API_CONSOLE_SECRET_PATH ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (!rawSlug || !SLUG_RE.test(rawSlug) || RESERVED_SEGMENTS.has(rawSlug.toLowerCase())) {
    return;
  }

  const cachedHtml = buildHtml(rawSlug);
  const cachedJs = buildClientJs();

  const stealthGuard = async (req, res, next) => {
    const normalizedPath = String(req.path || '');
    if (!normalizedPath.startsWith('/') || normalizedPath.startsWith('//')) {
      return next();
    }
    const firstSeg = normalizedPath.slice(1).split('/')[0] || '';
    if (!timingSafeSegmentEqual(firstSeg, rawSlug)) {
      return next();
    }

    const userId = req.session?.user?.id;
    if (!userId) {
      return next();
    }
    let isAdmin = false;
    try {
      isAdmin = await auth.isBotAdmin(userId, req.session.user);
    } catch {
      isAdmin = false;
    }
    if (!isAdmin) {
      return next();
    }

    const subPath = normalizedPath.slice(`/${rawSlug}`.length) || '/';
    if (req.method === 'GET' && (subPath === '/' || subPath === '')) {
      setStealthHeaders(res);
      return res.type('text/html; charset=utf-8').send(cachedHtml);
    }
    if (req.method === 'GET' && subPath === '/app.js') {
      setStealthHeaders(res);
      return res.type('application/javascript; charset=utf-8').send(cachedJs);
    }
    if (req.method === 'GET' && subPath === '/spec.json') {
      setStealthHeaders(res);
      return res.json(buildApiExplorerSpec(process.env));
    }
    if (req.method === 'POST' && subPath === '/probe') {
      setStealthHeaders(res);
      return writeRateLimit(req, res, () => {
        csrf.validate(req, res, async () => {
          const target = String(req.body?.target ?? '').trim();
          if (!ALLOWED_PROBES.has(target)) {
            return res.status(400).json({ error: 'Invalid probe target.' });
          }
          try {
            const result = await runAllowlistedProbe(target, redis, process.env);
            return res.json(result);
          } catch (err) {
            return res.status(502).json({
              target,
              ok: false,
              status: 0,
              durationMs: 0,
              headers: {},
              body: { error: err?.name === 'TimeoutError' ? 'Probe timed out (5s).' : 'Probe request failed.' },
            });
          }
        });
      });
    }

    return next();
  };

  app.use(stealthGuard);
}
