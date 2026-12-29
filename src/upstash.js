/**
 * Minimal Upstash Redis REST client (shared by state + rate limiting).
 *
 * Sử dụng fetch thay vì https.request — gọn hơn, timeout qua AbortController.
 * Retry logic: exponential backoff 200 ms → 400 ms (tối đa 2 lần, MAX_RETRIES=2).
 */

const REQUEST_TIMEOUT_MS = 8_000;
const MAX_RETRIES = 2;

const IDEMPOTENT_READ_COMMANDS = new Set([
  'GET', 'MGET', 'EXISTS', 'TTL', 'PTTL', 'TYPE', 'KEYS', 'SCAN',
  'DBSIZE', 'INFO', 'HGET', 'HGETALL', 'SMEMBERS', 'SCARD', 'SISMEMBER',
  'LRANGE', 'LLEN', 'ZRANGE', 'ZREVRANGE', 'ZSCORE', 'ZCARD', 'PING',
]);

function isCommandSafeToRetry(body) {
  if (!Array.isArray(body) || body.length === 0) return false;
  const cmd = String(body[0] ?? '').toUpperCase();
  return IDEMPOTENT_READ_COMMANDS.has(cmd);
}

function resolveRetryBudget(explicitOrOpts, defaultSafe) {
  if (typeof explicitOrOpts === 'number') return explicitOrOpts;
  if (explicitOrOpts && typeof explicitOrOpts === 'object') {
    if (explicitOrOpts.idempotent === false) return 0;
    if (explicitOrOpts.idempotent === true) return explicitOrOpts.retries ?? MAX_RETRIES;
    if (typeof explicitOrOpts.retries === 'number') return explicitOrOpts.retries;
  }
  return defaultSafe ? MAX_RETRIES : 0;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const DETERMINISTIC_REDIS_ERROR = /^(?:ERR|WRONGTYPE|NOSCRIPT|CROSSSLOT|NOPERM|WRONGPASS|NOAUTH|READONLY)\b/i;

function isDeterministicError(err) {
  if (!err) return false;
  if (typeof err.status === 'number' && err.status >= 400 && err.status < 500 && err.status !== 429) {
    return true;
  }
  return DETERMINISTIC_REDIS_ERROR.test(String(err.message ?? ''));
}

async function parseUpstashResponse(res) {
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      if (!res.ok) {
        const err = new Error(`Upstash HTTP ${res.status} ${res.statusText}`);
        err.status = res.status;
        throw err;
      }
      throw new Error('Invalid JSON response from Upstash');
    }
  }
  if (!res.ok) {
    const msg = (data && !Array.isArray(data) && data.error) ? data.error : `Upstash HTTP ${res.status} ${res.statusText}`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return data;
}

export class UpstashClient {
  constructor(url, token) {
    this.url = url.replace(/\/$/, '');
    this.token = token;
  }

  async _request(body, retriesOrOpts) {
    const retries = resolveRetryBudget(retriesOrOpts, isCommandSafeToRetry(body));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const res = await fetch(this.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const data = await parseUpstashResponse(res);
      if (data?.error) throw new Error(data.error);
      return data?.result;
    } catch (err) {
      if (retries > 0 && !isDeterministicError(err)) {
        const attempt = MAX_RETRIES - retries; // 0-based: 0, 1 (MAX_RETRIES=2 → tối đa 2 lần retry)
        const delay = 200 * Math.pow(2, attempt); // 200ms (attempt=0) → 400ms (attempt=1)
        await sleep(delay);
        return this._request(body, Math.max(0, retries - 1));
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async pipeline(commands, retriesOrOpts) {
    const allSafe = Array.isArray(commands) && commands.length > 0 && commands.every(isCommandSafeToRetry);
    const retries = resolveRetryBudget(retriesOrOpts, allSafe);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const res = await fetch(`${this.url}/pipeline`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(commands),
        signal: controller.signal,
      });

      const data = await parseUpstashResponse(res);
      if (data && !Array.isArray(data) && data.error) throw new Error(data.error);
      const failed = Array.isArray(data) ? data.find((item) => item?.error) : null;
      if (failed) throw new Error(failed.error);
      return data;
    } catch (err) {
      if (retries > 0 && !isDeterministicError(err)) {
        const attempt = MAX_RETRIES - retries; // 0-based: 0, 1 (MAX_RETRIES=2 → tối đa 2 lần retry)
        const delay = 200 * Math.pow(2, attempt); // 200ms (attempt=0) → 400ms (attempt=1)
        await sleep(delay);
        return this.pipeline(commands, Math.max(0, retries - 1));
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  // ── String / key commands ──────────────────────────────────────────────────

  get(key)                          { return this._request(['GET', key]); }
  mget(...keys)                     { return this._request(['MGET', ...keys]); }
  set(key, value, ...options)       { return this._request(['SET', key, String(value), ...options]); }
  del(key)                          { return this._request(['DEL', key]); }
  incr(key)                         { return this._request(['INCR', key]); }
  expire(key, seconds)              { return this._request(['EXPIRE', key, String(seconds)]); }
  ttl(key)                          { return this._request(['TTL', key]); }
  pttl(key)                         { return this._request(['PTTL', key]); }

  /** Trả về mảng key khớp với pattern (ưu tiên scan() để không block Redis). */
  keys(pattern)                     { return this._request(['KEYS', pattern]); }
  type(key)                         { return this._request(['TYPE', key]); }
  scan(cursor = '0', { match, count } = {}) {
    const args = ['SCAN', String(cursor)];
    if (match) args.push('MATCH', String(match));
    if (count) args.push('COUNT', String(count));
    return this._request(args);
  }
  async scanKeys(pattern, { count = 200, maxIterations = 5000 } = {}) {
    const found = new Set();
    let cursor = '0';
    let iterations = 0;
    do {
      const res = await this.scan(cursor, { match: pattern, count });
      iterations += 1;
      const nextCursor = Array.isArray(res) ? String(res[0] ?? '0') : '0';
      const batch = Array.isArray(res) && Array.isArray(res[1]) ? res[1] : [];
      for (const k of batch) {
        if (k != null) found.add(String(k));
      }
      cursor = nextCursor;
    } while (cursor !== '0' && iterations < maxIterations);
    return Array.from(found);
  }
  dbsize()                          { return this._request(['DBSIZE']); }
  ping()                            { return this._request(['PING']); }
  info(section)                     { return section ? this._request(['INFO', section]) : this._request(['INFO']); }

  // ── Hash commands ──────────────────────────────────────────────────────────

  hget(key, field)                  { return this._request(['HGET', key, field]); }
  hset(key, field, value)           { return this._request(['HSET', key, field, String(value)]); }
  hdel(key, ...fields)              { return this._request(['HDEL', key, ...fields]); }
  hgetall(key)                      { return this._request(['HGETALL', key]); }
  hincrby(key, field, increment)    { return this._request(['HINCRBY', key, field, String(increment)]); }

  // ── Set commands ───────────────────────────────────────────────────────────

  smembers(key)                     { return this._request(['SMEMBERS', key]); }
  scard(key)                        { return this._request(['SCARD', key]); }
  sismember(key, member)            { return this._request(['SISMEMBER', key, String(member)]); }
  sadd(key, ...members)             { return this._request(['SADD', key, ...members]); }
  srem(key, ...members)             { return this._request(['SREM', key, ...members]); }

  // ── Sorted Set commands ────────────────────────────────────────────────────

  zadd(key, ...args)                { return this._request(['ZADD', key, ...args.map(String)]); }
  zrange(key, start, stop, withScores = false) {
    const args = ['ZRANGE', key, String(start), String(stop)];
    if (withScores) args.push('WITHSCORES');
    return this._request(args);
  }
  zrevrange(key, start, stop, withScores = false) {
    const args = ['ZREVRANGE', key, String(start), String(stop)];
    if (withScores) args.push('WITHSCORES');
    return this._request(args);
  }

  // ── List commands ──────────────────────────────────────────────────────────

  lpop(key)                         { return this._request(['LPOP', key]); }
  lpush(key, ...values)             { return this._request(['LPUSH', key, ...values]); }
  blpop(key, timeoutSeconds = 1)    { return this._request(['BLPOP', key, String(timeoutSeconds)]); }
  rpush(key, ...values)             { return this._request(['RPUSH', key, ...values]); }
  lmove(source, destination, whereFrom = 'LEFT', whereTo = 'RIGHT') {
    return this._request(['LMOVE', source, destination, whereFrom, whereTo]);
  }
  lrem(key, count, value)           { return this._request(['LREM', key, String(count), value]); }
  lrange(key, start, stop)          { return this._request(['LRANGE', key, String(start), String(stop)]); }
  ltrim(key, start, stop)           { return this._request(['LTRIM', key, String(start), String(stop)]); }
  llen(key)                         { return this._request(['LLEN', key]); }

  // ── Scripting ──────────────────────────────────────────────────────────────

  eval(script, numKeys, ...keysAndArgs) {
    return this._request(['EVAL', script, numKeys, ...keysAndArgs]);
  }
}

export function createUpstashFromEnv(env = process.env) {
  const url   = env.UPSTASH_REDIS_REST_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  return new UpstashClient(url, token);
}
