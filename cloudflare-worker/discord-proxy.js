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
 */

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
};
