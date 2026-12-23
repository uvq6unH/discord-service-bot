/**
 * Discord OAuth2 middleware + routes.
 */

import { Router } from 'express';
import crypto from 'node:crypto';

function getDiscordApiBaseUrl() {
  const raw = process.env.DISCORD_API_BASE_URL?.trim();
  if (!raw) return 'https://discord.com/api/v10';
  const clean = raw.replace(/\/+$/, '');
  if (clean.endsWith('/api')) {
    return `${clean}/v10`;
  }
  if (!clean.includes('/api')) {
    return `${clean}/api/v10`;
  }
  return clean;
}
const DISCORD_USER_AGENT = 'DiscordBot (https://github.com/uvq6unH/discord-service-bot, 1.0.0)';

export function getDiscordFetchHeaders(customHeaders = {}) {
  const headers = {
    'User-Agent': DISCORD_USER_AGENT,
    ...customHeaders,
  };
  const secret = process.env.DISCORD_PROXY_SECRET?.trim();
  if (secret) {
    headers['x-proxy-secret'] = secret;
  }
  return headers;
}

function safeReturnTo(value) {
  const fallback = '/';
  if (typeof value !== 'string') {
    return fallback;
  }

  // Reject ASCII control chars (tabs/CR/LF) which WHATWG URL strips to create "//evil.com"
  if (/[\x00-\x1f\x7f]/.test(value) || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) {
    return fallback;
  }

  try {
    const parsed = new URL(value, 'http://localhost');
    if (parsed.origin !== 'http://localhost' || parsed.pathname.startsWith('//')) {
      return fallback;
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}

export function parseAdminUserIds(envValue = process.env.ADMIN_USER_IDS) {
  return new Set(
    String(envValue ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

export function createAuthRouter(redis = null, guildService = null, options = {}) {
  const clientId = process.env.DISCORD_CLIENT_ID;
  const clientSecret = process.env.DISCORD_CLIENT_SECRET;
  const redirectUri = process.env.DISCORD_REDIRECT_URI;
  const discordApi = getDiscordApiBaseUrl();
  const isProduction = process.env.NODE_ENV === 'production';

  const allowDevAuth = process.env.ALLOW_DEV_AUTH === 'true';
  const hostedRuntime = Boolean(process.env.RENDER) || Boolean(process.env.RAILWAY_ENVIRONMENT);

  let cachedOwnerIds = null;
  let cachedOwnerAt = 0;

  async function getRedisOwnerIds() {
    if (!redis || typeof redis.get !== 'function') return [];
    const now = Date.now();
    if (cachedOwnerIds !== null && now - cachedOwnerAt < 60_000) {
      return cachedOwnerIds;
    }
    try {
      const raw = await redis.get('bot:app_owner_ids');
      let parsed = [];
      if (raw) {
        const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (Array.isArray(data)) {
          parsed = data.map((id) => String(id).trim()).filter(Boolean);
        }
      }
      cachedOwnerIds = parsed;
      cachedOwnerAt = now;
      return parsed;
    } catch {
      return cachedOwnerIds ?? [];
    }
  }

  async function isBotAdmin(userId, userObj = null) {
    if (!userId) return false;
    const uid = String(userId);
    if (parseAdminUserIds().has(uid)) return true;
    const redisOwnerIds = await getRedisOwnerIds();
    if (redisOwnerIds.includes(uid)) return true;
    if (allowDevAuth && !isProduction && !hostedRuntime && userObj?.dev === true) {
      return true;
    }
    return false;
  }

  async function requireBotAdmin(req, res, next) {
    if (!req.session?.user) {
      return res.status(401).json({ error: 'Unauthorized', loginUrl: '/auth/login' });
    }
    const admin = await isBotAdmin(req.session.user.id, req.session.user);
    if (!admin) {
      return res.status(403).json({ error: 'Forbidden: Bot administrator access required.' });
    }
    return next();
  }

  const csrfValidate = typeof options?.csrfValidate === 'function'
    ? options.csrfValidate
    : (_req, _res, next) => next();

  if (!clientId || !clientSecret || !redirectUri) {
    if (isProduction || hostedRuntime) {
      throw new Error('Missing Discord OAuth env vars in production: DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, DISCORD_REDIRECT_URI.');
    }

    if (!allowDevAuth) {
      throw new Error(
        'Discord OAuth is not configured. Set DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, DISCORD_REDIRECT_URI, or set ALLOW_DEV_AUTH=true for local development only.'
      );
    }

    console.warn('[auth] ALLOW_DEV_AUTH=true — dashboard is UNPROTECTED (local dev only).');
    const devRouter = Router();
    const devUser = {
      id: process.env.DEV_USER_ID || 'dev-user',
      username: process.env.DEV_USERNAME || 'Dev User',
      avatar: null,
      dev: true,
    };

    function ensureDevSession(req, _res, next) {
      req.session.user ??= devUser;
      next();
    }

    devRouter.use(ensureDevSession);
    devRouter.get('/auth/login', (_req, res) => res.redirect('/'));
    devRouter.post('/auth/logout', csrfValidate, (_req, res) => res.json({ success: true, redirectTo: '/' }));
    devRouter.get('/auth/logout', (_req, res) => res.status(405).json({ error: 'Method Not Allowed. Use POST /auth/logout.' }));
    devRouter.get('/auth/me', async (req, res) => {
      const { id, username, avatar, dev } = req.session.user;
      const admin = await isBotAdmin(id, req.session.user);
      res.json({ loggedIn: true, id, username, avatar, dev, isBotAdmin: admin });
    });

    return {
      router: devRouter,
      attachTo: (app) => app.use(devRouter),
      requireAuth: ensureDevSession,
      requirePage: ensureDevSession,
      requireGuildAccess: ensureDevSession,
      isBotAdmin,
      requireBotAdmin,
    };
  }

  const router = Router();

  // Active single-use OAuth states tracker (cluster-wide via Redis or local atomic Map)
  const activeOAuthStates = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [st, info] of activeOAuthStates.entries()) {
      if (info.expiresAt < now) activeOAuthStates.delete(st);
    }
  }, 60_000).unref?.();

  const CONSUME_OAUTH_STATE_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then return -1 end
local ok, data = pcall(cjson.decode, raw)
if not ok or type(data) ~= 'table' then
  if raw == '1' then
    redis.call('DEL', KEYS[1])
    return 1
  end
  return -3
end
if ARGV[1] ~= '' and data.sessionId and data.sessionId ~= ARGV[1] then
  return -2
end
redis.call('DEL', KEYS[1])
return 1
`;

  // GET /auth/login
  router.get('/auth/login', (req, res) => {
    const returnTo = safeReturnTo(req.query.returnTo);
    const state    = crypto.randomBytes(32).toString('base64url');

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'identify guilds guilds.members.read',
      state,
    });
    // Allow explicitly passing prompt=consent or prompt=none, but omit by default
    // so Discord performs standard OAuth2 (auto-redirect if authorized, show consent if not)
    if (req.query.prompt === 'consent' || req.query.prompt === 'none') {
      params.set('prompt', req.query.prompt);
    }

    // Regenerate session on each login attempt to:
    //   1. Prevent session fixation attacks
    //   2. Ensure a fresh session ID so concurrent logins (different users,
    //      different browsers) never share oauthState
    // Then save to Redis BEFORE redirecting to Discord so /auth/callback
    // can read back oauthState reliably.
    return new Promise((resolve) => {
      req.session.regenerate(async (err) => {
        if (err) {
          console.error('[auth] session regenerate error:', err);
          res.status(500).send('Login failed. Please try again.');
          return resolve();
        }
        const sessionId = req.session.id || crypto.randomUUID();
        req.session.oauthState = state;
        req.session.returnTo   = returnTo;

        // Cryptographically bind OAuth state to initiating session ID
        const statePayload = JSON.stringify({ sessionId, expiresAt: Date.now() + 600_000 });
        if (redis) {
          try {
            await redis.set(`oauth:state:${state}`, statePayload, 'EX', '600');
          } catch (setErr) {
            console.error('[auth] Failed to persist OAuth state to Redis on login:', setErr.message);
            res.status(500).send('Authentication service temporarily unavailable. Please try again.');
            return resolve();
          }
        } else {
          activeOAuthStates.set(state, { sessionId, expiresAt: Date.now() + 600_000 });
        }

        req.session.save((saveErr) => {
          if (saveErr) {
            console.error('[auth] session save error on login:', saveErr);
            res.status(500).send('Login failed. Please try again.');
            return resolve();
          }
          res.redirect(`https://discord.com/oauth2/authorize?${params}`);
          resolve();
        });
      });
    });
  });

  async function recordAuthError(endpoint, status, errorCode) {
    if (!redis || typeof redis.set !== 'function') return;
    try {
      await redis.set(
        'debug:last_auth_error',
        JSON.stringify({
          endpoint,
          status: typeof status === 'number' ? status : null,
          errorCode: String(errorCode || 'unknown').slice(0, 120),
          time: new Date().toISOString(),
        }),
        'EX',
        3600
      );
    } catch { /* non-fatal */ }
  }

  // In-flight authorization code exchange cache to prevent race conditions & duplicate token burn
  const inFlightExchanges = new Map();

  // GET /auth/callback
  router.get('/auth/callback', async (req, res) => {
    // 1. Ignore prefetch requests (Chrome / Edge / Firefox speculative prefetch)
    const isPrefetch = req.headers['purpose'] === 'prefetch' ||
      req.headers['sec-purpose'] === 'prefetch' ||
      req.headers['x-moz'] === 'prefetch';
    if (isPrefetch) {
      return res.status(204).end();
    }

    // 2. If user already has an active authenticated session, redirect smoothly to dashboard
    if (req.session?.user?.id) {
      const returnTo = safeReturnTo(req.session.returnTo);
      return res.redirect(returnTo);
    }

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

    const { code, state, error, error_description } = req.query;

    // 3. Validate state parameter first with constant-time comparison (RFC 6749 Section 10.12 - CSRF defense)
    if (!state || typeof state !== 'string' || state.length < 16 || state.length > 512 || !req.session?.oauthState || !timingSafeEqualStr(state, req.session.oauthState)) {
      console.warn(`[auth] state mismatch or missing state: query state=${String(state).slice(0, 8)}..., session state=${String(req.session?.oauthState).slice(0, 8)}...`);
      return res.redirect('/login?error=state_mismatch');
    }

    // 4. Atomic single-use state consumption with session binding check
    let stateConsumed = false;
    let sessionMismatch = false;
    const currentSessionId = req.session?.id || '';

    if (redis) {
      try {
        let resLua;
        if (typeof redis.eval === 'function') {
          resLua = await redis.eval(CONSUME_OAUTH_STATE_LUA, 1, `oauth:state:${state}`, currentSessionId);
        } else {
          // Fallback inspect-before-del: never delete key before verifying session match
          const raw = await redis.get(`oauth:state:${state}`);
          if (!raw) {
            resLua = -1;
          } else {
            let data = null;
            try { data = JSON.parse(raw); } catch { data = { sessionId: null }; }
            if (currentSessionId && data?.sessionId && data.sessionId !== currentSessionId) {
              resLua = -2;
            } else {
              await redis.del(`oauth:state:${state}`);
              resLua = 1;
            }
          }
        }

        if (resLua === 1) {
          stateConsumed = true;
        } else if (resLua === -2) {
          sessionMismatch = true;
        } else {
          stateConsumed = false;
        }
      } catch (redisErr) {
        console.error('[auth] Redis error during OAuth callback state verification:', redisErr.message);
        // FAIL CLOSED: Khi Redis đã được cấu hình mà gặp lỗi, tuyệt đối KHÔNG fallback sang RAM!
        return res.redirect('/login?error=auth_service_unavailable');
      }
    } else {
      const localEntry = activeOAuthStates.get(state);
      if (localEntry) {
        if (currentSessionId && localEntry.sessionId && localEntry.sessionId !== currentSessionId) {
          sessionMismatch = true;
        } else {
          activeOAuthStates.delete(state);
          stateConsumed = true;
        }
      }
    }

    req.session.oauthState = null;
    let sessionSaveFailed = false;
    await new Promise((resolve) => req.session.save((err) => {
      if (err) sessionSaveFailed = true;
      resolve();
    }));

    if (sessionSaveFailed) {
      console.error('[auth] Failed to persist session after consuming oauthState');
      return res.status(500).send('Session persistence error. Please retry login.');
    }

    if (sessionMismatch) {
      console.warn(`[auth] OAuth state session mismatch: initiated by different session. Possible CSRF!`);
      return res.redirect('/login?error=session_mismatch');
    }

    if (!stateConsumed) {
      console.warn(`[auth] State already consumed or replayed for state=${state.slice(0, 8)}...`);
      return res.redirect('/login?error=state_already_consumed');
    }

    // 4. Handle OAuth error returned from Discord (e.g. prompt=none failure, access_denied)
    if (error) {
      req.session.oauthState = null;
      await new Promise((resolve) => req.session.save(resolve));

      console.warn(`[auth] Discord OAuth error callback: ${error} (${error_description || 'no description'})`);
      if (error === 'consent_required' || error === 'interaction_required' || error === 'login_required') {
        // Prevent infinite redirect loop: if consent was already retried in this session, abort with error
        if (req.session?.consentRetried) {
          req.session.consentRetried = null;
          await new Promise((resolve) => req.session.save(resolve));
          return res.redirect('/login?error=consent_required');
        }
        req.session.consentRetried = true;
        await new Promise((resolve) => req.session.save(resolve));
        const returnTo = safeReturnTo(req.session.returnTo);
        return res.redirect(`/auth/login?prompt=consent&returnTo=${encodeURIComponent(returnTo)}`);
      }
      if (error === 'access_denied') {
        return res.redirect('/login?error=access_denied');
      }
      return res.redirect(`/login?error=${encodeURIComponent(error)}`);
    }

    // 5. Validate authorization code parameter
    if (!code || typeof code !== 'string') {
      return res.redirect('/login?error=missing_code');
    }

    const hasInFlight = inFlightExchanges.has(code);
    if (!hasInFlight) {
      // Clear oauthState and persist immediately so duplicate requests cannot pass state validation
      req.session.oauthState = null;
      await new Promise((resolve) => req.session.save(resolve));
    }

    try {
      // 4. In-flight promise deduplication for concurrent requests with identical code
      let exchangePromise = inFlightExchanges.get(code);
      if (!exchangePromise) {
        exchangePromise = (async () => {
          let tokenRes;
          let attempt = 0;
          let lastToken429 = '';
          let lastTokenRetryAfter = 0;
          while (attempt < 3) {
            attempt++;
            const tokenController = new AbortController();
            const tokenTimeout = setTimeout(() => tokenController.abort(), 12_000);
            try {
              tokenRes = await fetch(`${discordApi}/oauth2/token`, {
                method: 'POST',
                headers: getDiscordFetchHeaders({
                  'Content-Type': 'application/x-www-form-urlencoded',
                }),
                body: new URLSearchParams({
                  client_id: clientId,
                  client_secret: clientSecret,
                  grant_type: 'authorization_code',
                  code,
                  redirect_uri: redirectUri,
                }),
                signal: tokenController.signal,
              });
            } finally {
              clearTimeout(tokenTimeout);
            }

            if (tokenRes.status === 429 && attempt < 3) {
              let retryAfter = parseFloat(tokenRes.headers.get('retry-after') || '0');
              try {
                const clone = await tokenRes.clone().json();
                if (typeof clone?.retry_after === 'number') {
                  retryAfter = clone.retry_after;
                }
              } catch {
                try {
                  lastToken429 = await tokenRes.clone().text();
                } catch {}
              }
              lastTokenRetryAfter = retryAfter;
              if (retryAfter > 15) {
                console.warn(`[auth] Global Discord IP ban detected (retryAfter: ${retryAfter}s). Failing fast.`);
                break;
              }
              const waitSec = (retryAfter > 0 && retryAfter <= 10) ? retryAfter : Math.min(attempt * 2.5, 6);
              console.warn(`[auth] Discord token rate limit (429), waiting ${waitSec}s (attempt ${attempt}/3)...`);
              await new Promise((r) => setTimeout(r, Math.ceil(waitSec * 1000) + 200));
              continue;
            }
            break;
          }

          if (tokenRes.status === 429) {
            const errText = lastToken429 || await tokenRes.text().catch(() => '');
            console.error('[auth] Discord token 429 after retries:', errText);
            if (redis) {
              await redis.set('debug:last_auth_429', JSON.stringify({
                endpoint: 'token',
                time: new Date().toISOString(),
                headers: Object.fromEntries(tokenRes.headers.entries()),
                body: errText.slice(0, 500)
              }), 'EX', 86400).catch(() => null);
            }
            const err = new Error('RATE_LIMITED');
            err.retryAfter = lastTokenRetryAfter || parseFloat(tokenRes.headers.get('retry-after') || '0');
            throw err;
          }

          const rawTokenText = await tokenRes.text();
          let tokens;
          try {
            tokens = JSON.parse(rawTokenText);
          } catch {
            tokens = null;
          }

          if (!tokenRes.ok || !tokens) {
            console.error('[auth] token exchange failed:', tokenRes.status, tokens?.error || 'no_json');
            if (tokens?.error === 'invalid_grant') {
              await recordAuthError('oauth2/token', tokenRes.status, 'invalid_grant');
              throw new Error('INVALID_GRANT');
            }
            if (tokens?.error === 'redirect_uri_mismatch') {
              await recordAuthError('oauth2/token', tokenRes.status, 'redirect_uri_mismatch');
              throw new Error('REDIRECT_URI_MISMATCH');
            }
            if (tokens?.error === 'invalid_client' || tokens?.error === 'unauthorized_client' || tokenRes.status === 401) {
              await recordAuthError('oauth2/token', tokenRes.status, tokens?.error || 'invalid_client');
              throw new Error('INVALID_CLIENT');
            }
            if (tokenRes.status === 403) {
              await recordAuthError('oauth2/token', tokenRes.status, 'discord_blocked');
              throw new Error('DISCORD_BLOCKED');
            }
            if (tokenRes.status >= 500) {
              await recordAuthError('oauth2/token', tokenRes.status, 'discord_upstream_error');
              throw new Error('DISCORD_UPSTREAM_ERROR');
            }
            await recordAuthError('oauth2/token', tokenRes.status, tokens?.error || 'token_exchange_failed');
            throw new Error(tokens?.error_description ?? tokens?.error ?? 'TOKEN_EXCHANGE_FAILED');
          }

          // Fetch Discord User Info with retry
          let userRes;
          let userAttempt = 0;
          let lastUser429 = '';
          let lastUserRetryAfter = 0;
          while (userAttempt < 3) {
            userAttempt++;
            const userController = new AbortController();
            const userTimeout = setTimeout(() => userController.abort(), 12_000);
            try {
              userRes = await fetch(`${discordApi}/users/@me`, {
                headers: getDiscordFetchHeaders({
                  Authorization: `Bearer ${tokens.access_token}`,
                }),
                signal: userController.signal,
              });
            } finally {
              clearTimeout(userTimeout);
            }

            if (userRes.status === 429 && userAttempt < 3) {
              let retryAfter = parseFloat(userRes.headers.get('retry-after') || '0');
              try {
                const clone = await userRes.clone().json();
                if (typeof clone?.retry_after === 'number') {
                  retryAfter = clone.retry_after;
                }
              } catch {
                try {
                  lastUser429 = await userRes.clone().text();
                } catch {}
              }
              lastUserRetryAfter = retryAfter;
              if (retryAfter > 15) {
                console.warn(`[auth] Global Discord IP ban detected on user fetch (retryAfter: ${retryAfter}s). Failing fast.`);
                break;
              }
              const waitSec = (retryAfter > 0 && retryAfter <= 10) ? retryAfter : Math.min(userAttempt * 2.5, 6);
              console.warn(`[auth] Discord user fetch rate limit (429), waiting ${waitSec}s (attempt ${userAttempt}/3)...`);
              await new Promise((r) => setTimeout(r, Math.ceil(waitSec * 1000) + 200));
              continue;
            }
            break;
          }

          if (userRes.status === 429) {
            const errText = lastUser429 || await userRes.text().catch(() => '');
            console.error('[auth] Discord user fetch 429 after retries:', errText);
            if (redis) {
              await redis.set('debug:last_auth_429', JSON.stringify({
                endpoint: 'users/@me',
                time: new Date().toISOString(),
                headers: Object.fromEntries(userRes.headers.entries()),
                body: errText.slice(0, 500)
              }), 'EX', 86400).catch(() => null);
            }
            const err = new Error('RATE_LIMITED');
            err.retryAfter = lastUserRetryAfter || parseFloat(userRes.headers.get('retry-after') || '0');
            throw err;
          }

          if (!userRes.ok) {
            console.error('[auth] user fetch failed:', userRes.status);
            if (userRes.status === 403) {
              await recordAuthError('users/@me', userRes.status, 'discord_blocked');
              throw new Error('DISCORD_BLOCKED');
            }
            if (userRes.status >= 500) {
              await recordAuthError('users/@me', userRes.status, 'discord_upstream_error');
              throw new Error('DISCORD_UPSTREAM_ERROR');
            }
            await recordAuthError('users/@me', userRes.status, 'user_fetch_failed');
            throw new Error('USER_FETCH_FAILED');
          }

          const user = await userRes.json();
          return {
            tokens,
            user,
          };
        })();

        inFlightExchanges.set(code, exchangePromise);
        exchangePromise
          .finally(() => {
            setTimeout(() => inFlightExchanges.delete(code), 6_000);
          })
          .catch(() => {});
      }

      const { tokens, user } = await exchangePromise;

      const newUser = {
        id: user.id,
        username: user.username,
        avatar: user.avatar,
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiresAt: Date.now() + (tokens.expires_in ?? 604800) * 1000,
      };
      const returnTo = safeReturnTo(req.session.returnTo);

      // Regenerate session ID after successful auth to prevent session fixation.
      req.session.regenerate((err) => {
        if (err) {
          console.error('[auth] session regenerate error after login:', err);
          return res.redirect('/login?error=session_error');
        }
        req.session.user = newUser;
        req.session.save((saveErr) => {
          if (saveErr) {
            console.error('[auth] session save error after login:', saveErr);
            return res.redirect('/login?error=session_error');
          }
          console.log('[auth] session set for', newUser.username);
          res.redirect(returnTo);
        });
      });
    } catch (err) {
      console.error('[auth] callback error:', err.message);
      if (err.message === 'RATE_LIMITED') {
        const sec = err.retryAfter ? Math.ceil(err.retryAfter) : 0;
        return res.redirect(`/login?error=rate_limited${sec > 0 ? `&retry_after=${sec}` : ''}`);
      }
      if (err.message === 'INVALID_GRANT') {
        return res.redirect('/login?error=code_expired');
      }
      if (err.message === 'REDIRECT_URI_MISMATCH') {
        return res.redirect('/login?error=redirect_uri_mismatch');
      }
      if (err.message === 'INVALID_CLIENT') {
        return res.redirect('/login?error=invalid_client');
      }
      if (err.message === 'DISCORD_BLOCKED') {
        return res.redirect('/login?error=discord_blocked');
      }
      if (err.message === 'DISCORD_UPSTREAM_ERROR') {
        return res.redirect('/login?error=discord_upstream_error');
      }
      if (err.message === 'USER_FETCH_FAILED') {
        return res.redirect('/login?error=user_fetch_failed');
      }
      if (err.name === 'AbortError' || /fetch failed|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(err.message ?? '')) {
        await recordAuthError('oauth2/network', null, 'discord_timeout');
        return res.redirect('/login?error=discord_timeout');
      }
      return res.redirect('/login?error=login_failed');
    }
  });

  const diagRateLimit = typeof options?.writeRateLimit === 'function'
    ? options.writeRateLimit
    : (_req, _res, next) => next();

  // GET /auth/diag — host connectivity and Discord API rate-limit probe
  router.get('/auth/diag', requireAuth, requireBotAdmin, diagRateLimit, async (_req, res) => {
    if (isProduction && process.env.ENABLE_AUTH_DIAG !== 'true') {
      return res.status(404).json({ error: 'Not found' });
    }
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10_000);
      let discordRes;
      try {
        discordRes = await fetch(`${discordApi}/oauth2/token`, {
          method: 'POST',
          headers: getDiscordFetchHeaders({
            'Content-Type': 'application/x-www-form-urlencoded',
          }),
          body: new URLSearchParams({
            client_id: clientId || 'missing',
            client_secret: clientSecret || 'missing',
            grant_type: 'authorization_code',
            code: 'diag_probe_test_code',
            redirect_uri: redirectUri || 'missing',
          }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }

      const bodyText = await discordRes.text();
      let parsedBody;
      try {
        parsedBody = JSON.parse(bodyText);
      } catch {
        parsedBody = bodyText.slice(0, 500);
      }

      const [last429, lastErr] = redis
        ? await Promise.all([
            redis.get('debug:last_auth_429').catch(() => null),
            redis.get('debug:last_auth_error').catch(() => null),
          ])
        : [null, null];
      const parseDebugJson = (val) => {
        if (!val) return null;
        if (typeof val === 'string') {
          try { return JSON.parse(val); } catch { return val; }
        }
        return val;
      };
      const parsedLast429 = parseDebugJson(last429);
      const parsedLastError = parseDebugJson(lastErr);

      res.json({
        ok: true,
        host: process.env.RENDER_SERVICE_NAME || process.env.RENDER_INSTANCE_ID || 'render/local',
        discordStatus: discordRes.status,
        headers: {
          'retry-after': discordRes.headers.get('retry-after'),
          'cf-ray': discordRes.headers.get('cf-ray'),
          server: discordRes.headers.get('server'),
          'x-ratelimit-remaining': discordRes.headers.get('x-ratelimit-remaining'),
          'x-ratelimit-reset-after': discordRes.headers.get('x-ratelimit-reset-after'),
        },
        discordBody: parsedBody,
        lastRecorded429: parsedLast429,
        lastRecordedError: parsedLastError,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /auth/logout (CSRF-protected)
  router.post('/auth/logout', csrfValidate, async (req, res) => {
    const userId = req.session?.user?.id;
    if (userId && guildService?.invalidateUserGuildsCache) {
      await guildService.invalidateUserGuildsCache(userId).catch(() => null);
    }
    if (!req.session) {
      return res.json({ success: true, redirectTo: '/login' });
    }
    req.session.destroy(() => {
      res.clearCookie?.('dsession');
      res.json({ success: true, redirectTo: '/login' });
    });
  });

  // GET /auth/logout rejected to prevent logout CSRF
  router.get('/auth/logout', (_req, res) => {
    res.status(405).json({ error: 'Method Not Allowed. Use POST /auth/logout.' });
  });

  // GET /auth/me
  router.get('/auth/me', async (req, res) => {
    console.log('[auth/me] user:', req.session?.user?.username ?? 'none', '| cookies:', req.headers.cookie ? 'present' : 'MISSING');
    if (!req.session?.user) {
      return res.status(401).json({ loggedIn: false });
    }
    const { id, username, avatar } = req.session.user;
    const admin = await isBotAdmin(id, req.session.user);
    res.json({ loggedIn: true, id, username, avatar, isBotAdmin: admin });
  });

  // ── Middleware ──────────────────────────────────────────────────────────────

  function requireAuth(req, res, next) {
    if (!req.session?.user) {
      return res.status(401).json({ error: 'Unauthorized', loginUrl: '/auth/login' });
    }
    next();
  }

  function requirePage(req, res, next) {
    if (!req.session?.user) {
      return res.redirect(`/auth/login?returnTo=${encodeURIComponent(req.originalUrl)}`);
    }
    next();
  }

  // Fetch danh sách guilds của user qua OAuth token, có cache ngắn hạn trong session
  async function refreshAccessToken(req) {
    const refreshToken = req.session?.user?.refreshToken;
    if (!refreshToken) return null;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 10_000);
    timer.unref?.();
    try {
      const res = await fetch(`${discordApi}/oauth2/token`, {
        method: 'POST',
        headers: getDiscordFetchHeaders({
          'Content-Type': 'application/x-www-form-urlencoded',
        }),
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
        }),
        signal: ac.signal,
      });
      if (!res.ok) return null;
      const tokens = await res.json();
      if (!tokens?.access_token) return null;
      req.session.user.accessToken  = tokens.access_token;
      req.session.user.refreshToken = tokens.refresh_token || refreshToken;
      req.session.user.expiresAt    = Date.now() + (tokens.expires_in ?? 604800) * 1000;
      await new Promise((resolve) => req.session.save(resolve));
      console.log('[auth] Access token refreshed for', req.session.user.id);
      return tokens.access_token;
    } catch (err) {
      const reason = err?.name === 'AbortError' ? 'request timed out after 10s' : err.message;
      console.warn('[auth] refreshAccessToken failed:', reason);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  // Removed old fetchUserGuilds in favor of guildService.fetchAndCacheUserGuilds

  // Kiểm tra user có permission ManageGuild (0x20) hoặc Administrator (0x8) trong guild không
  function hasManagePermission(userGuilds, guildId) {
    const g = userGuilds?.find(g => g.id === guildId);
    if (!g) return false;
    if (g.owner) return true; // server owner luôn có toàn quyền
    const perms = BigInt(g.permissions ?? 0);
    const ADMINISTRATOR = 0x8n;
    const MANAGE_GUILD   = 0x20n;
    return (perms & ADMINISTRATOR) === ADMINISTRATOR || (perms & MANAGE_GUILD) === MANAGE_GUILD;
  }

  async function requireGuildAccess(req, res, next) {
    if (!req.session?.user) {
      return res.status(401).json({ error: 'Unauthorized', loginUrl: '/auth/login' });
    }

    const guildId = String(req.guildId ?? req.params?.guildId ?? req.query.guildId ?? req.body?.guildId ?? '').trim();
    if (!guildId) {
      return res.status(400).json({ error: 'guildId is required' });
    }

    try {
      if (!req.session.user.accessToken && !req.session.user.refreshToken) {
        return res.status(401).json({ error: 'Phiên đăng nhập hết hạn, vui lòng đăng nhập lại.', loginUrl: '/auth/login' });
      }

      const userId = req.session.user.id;
      let accessToken = req.session.user.accessToken;
      const expiresAt = req.session.user.expiresAt ?? 0;
      if (Date.now() > expiresAt - 60_000) {
        const newToken = await refreshAccessToken(req);
        if (!newToken) {
          await guildService?.invalidateUserGuildsCache?.(userId);
          return res.status(401).json({ error: 'Phiên đăng nhập hết hạn, vui lòng đăng nhập lại.', loginUrl: '/auth/login' });
        }
        accessToken = newToken;
      }

      if (!guildService) {
        return res.status(500).json({ error: 'Guild service is not initialized.' });
      }

      // Authoritative unified pipeline call; mutating routes synchronously revalidate soft-expired perms
      const isMutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
      const resState = await guildService.fetchAndCacheUserGuilds(userId, accessToken, {
        syncRevalidate: isMutating,
      });

      if (resState.status === 'unauthorized') {
        await guildService?.invalidateUserGuildsCache?.(userId);
        return res.status(401).json({ error: 'Phiên Discord đã bị thu hồi hoặc hết hạn, vui lòng đăng nhập lại.', loginUrl: '/auth/login' });
      }

      if (resState.status === 'rate-limited') {
        return res.status(429).json({ error: 'Discord đang giới hạn tốc độ. Vui lòng thử lại sau ít giây.' });
      }

      if (resState.status === 'syncing') {
        return res.status(202).json({ status: 'syncing', retryAfter: resState.retryAfter ?? 2 });
      }

      if (resState.status === 'error' && (!resState.guilds || resState.guilds.length === 0)) {
        return res.status(503).json({ error: 'Không thể tải danh sách server từ Discord. Vui lòng thử lại.' });
      }

      const userGuilds = resState.guilds || [];
      if (!hasManagePermission(userGuilds, guildId)) {
        return res.status(403).json({ error: 'Bạn cần quyền Quản lý Máy chủ để cấu hình bot.' });
      }

      next();
    } catch (err) {
      console.error('[auth] guild access check error:', err.message);
      res.status(500).json({ error: 'Không thể kiểm tra quyền truy cập.' });
    }
  }

  function attachTo(app) {
    app.use(router);
  }

  return { router, attachTo, requireAuth, requirePage, requireGuildAccess, isBotAdmin, requireBotAdmin };
}