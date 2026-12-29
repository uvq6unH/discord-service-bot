/**
 * backup-redis.mjs — Export critical Discord Bot Redis state to a local JSON snapshot.
 *
 * Uses non-blocking SCAN (with KEYS fallback only for minimal test mocks),
 * exports keys according to their Redis TYPE (string, set, hash, list, zset) + TTL,
 * covers hash-tagged `{guild:*}:*` namespaces, and ALWAYS excludes sensitive ephemeral
 * keys (`sess:*`, `oauth:state:*`, `auth:guilds:*`, `lock:*`, `ratelimit:*`, etc.)
 * even when `--all` is specified.
 *
 * Usage:
 *   node scripts/backup-redis.mjs
 *   node scripts/backup-redis.mjs --out backups/my-backup.json
 *   node scripts/backup-redis.mjs --dry-run
 *   node scripts/backup-redis.mjs --include-encrypted-secrets
 *   node scripts/backup-redis.mjs --all
 *
 * Requires UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN in env / .env.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createUpstashFromEnv } from '../src/upstash.js';

export const DEFAULT_BACKUP_PATTERNS = [
  'config:guild:*',
  'config:secrets:*',
  'config:_index',
  '{guild:*}:*',
  'guild:*:audit_logs',
  'guild:*:economy:*',
  'guild:*:levels:*',
  'guild:*:warnings:*',
  'guild:*:lolAccount:*',
  'quiz:points:*',
  'duolingo:*',
  'reminder:img:*',
  'reminder:img_index:*',
  'economy:schema_state',
  'bot:owned_channels:*',
];

export const ALWAYS_EXCLUDED_PREFIXES = [
  'sess:',
  'oauth:state:',
  'auth:guilds:',
  'lock:',
  'revalidate:',
  'ratelimit:',
  'cooldown:',
  'rename_budget:',
];

const HASH_TAGGED_EPHEMERAL_RE = /^\{[^}]+\}:(?:lock|ratelimit|cooldown|revalidate):/;

export function isAlwaysExcludedKey(key) {
  if (typeof key !== 'string') return true;
  if (ALWAYS_EXCLUDED_PREFIXES.some((prefix) => key.startsWith(prefix))) return true;
  return HASH_TAGGED_EPHEMERAL_RE.test(key);
}

function parseCliArgs(argv = []) {
  const opts = {
    outPath: null,
    dryRun: false,
    includeEncryptedSecrets: false,
    allKeys: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--include-encrypted-secrets') {
      opts.includeEncryptedSecrets = true;
    } else if (arg === '--all') {
      opts.allKeys = true;
    } else if (arg === '--out' && argv[i + 1]) {
      opts.outPath = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--out=')) {
      opts.outPath = arg.slice('--out='.length);
    }
  }

  return opts;
}

function normalizeRedisType(rawType) {
  if (!rawType) return 'string';
  if (typeof rawType === 'object' && typeof rawType.ok === 'string') {
    return rawType.ok.toLowerCase();
  }
  return String(rawType).toLowerCase();
}

function parseFlatHash(raw) {
  if (!raw) return {};
  if (!Array.isArray(raw) && typeof raw === 'object') return raw;
  const obj = {};
  for (let i = 0; i + 1 < raw.length; i += 2) {
    obj[String(raw[i])] = raw[i + 1];
  }
  return obj;
}

function parseZsetWithScores(raw) {
  if (!Array.isArray(raw)) return [];
  const entries = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    entries.push([String(raw[i]), Number(raw[i + 1])]);
  }
  return entries;
}

async function scanPattern(redis, pattern) {
  if (typeof redis.scan === 'function') {
    const found = [];
    const seenCursors = new Set();
    let cursor = '0';
    for (let step = 0; step < 10_000; step += 1) {
      if (seenCursors.has(cursor)) break;
      seenCursors.add(cursor);
      const res = await redis.scan(cursor, { match: pattern, count: 200 });
      if (!Array.isArray(res) || res.length < 2) break;
      const nextCursor = String(res[0]);
      const batch = Array.isArray(res[1]) ? res[1] : [];
      for (const key of batch) {
        if (typeof key === 'string' && key.length > 0) found.push(key);
      }
      if (nextCursor === '0') break;
      cursor = nextCursor;
    }
    return found;
  }
  const matched = await redis.keys(pattern);
  return Array.isArray(matched) ? matched.filter((k) => typeof k === 'string' && k.length > 0) : [];
}

/**
 * Collect a structured JSON-serializable backup snapshot from an Upstash Redis client.
 * Secrets under `config:secrets:*` are redacted unless `includeEncryptedSecrets` is true.
 * Sensitive ephemeral prefixes (`sess:*`, `oauth:state:*`, etc.) are ALWAYS excluded.
 */
export async function collectRedisBackupSnapshot(redis, options = {}) {
  if (!redis || (typeof redis.scan !== 'function' && typeof redis.keys !== 'function') || typeof redis.get !== 'function') {
    throw new Error('A Redis client with scan() or keys() and get() methods is required.');
  }

  const patterns = options.allKeys
    ? ['*']
    : (Array.isArray(options.patterns) && options.patterns.length > 0
      ? options.patterns
      : DEFAULT_BACKUP_PATTERNS);

  const includeEncryptedSecrets = Boolean(options.includeEncryptedSecrets);
  const keySet = new Set();
  let excludedSensitiveCount = 0;

  for (const pattern of patterns) {
    const matched = await scanPattern(redis, pattern);
    for (const k of matched) {
      if (isAlwaysExcludedKey(k)) {
        if (!keySet.has(k)) excludedSensitiveCount += 1;
        continue;
      }
      keySet.add(k);
    }
  }

  const sortedKeys = [...keySet].sort();
  const keysData = {};
  const typesMap = {};
  const ttlsMap = {};
  let redactedCount = 0;

  for (const key of sortedKeys) {
    if (!includeEncryptedSecrets && key.startsWith('config:secrets:')) {
      keysData[key] = '[REDACTED_ENCRYPTED_SECRET]';
      typesMap[key] = 'string';
      redactedCount += 1;
      continue;
    }

    let keyType = 'string';
    if (typeof redis.type === 'function') {
      try {
        keyType = normalizeRedisType(await redis.type(key));
      } catch {
        keyType = 'string';
      }
    }
    if (keyType === 'none') continue;

    let value = null;
    try {
      if (keyType === 'string') {
        const rawValue = await redis.get(key);
        if (typeof rawValue === 'string') {
          try {
            value = JSON.parse(rawValue);
          } catch {
            value = rawValue;
          }
        } else {
          value = rawValue;
        }
      } else if (keyType === 'set' && typeof redis.smembers === 'function') {
        const members = await redis.smembers(key);
        value = Array.isArray(members) ? [...members].sort() : [];
      } else if (keyType === 'hash' && typeof redis.hgetall === 'function') {
        value = parseFlatHash(await redis.hgetall(key));
      } else if (keyType === 'list' && typeof redis.lrange === 'function') {
        const items = await redis.lrange(key, 0, -1);
        value = Array.isArray(items) ? items : [];
      } else if (keyType === 'zset' && typeof redis.zrange === 'function') {
        value = parseZsetWithScores(await redis.zrange(key, 0, -1, true));
      } else {
        throw new Error(`Unsupported or unavailable Redis type handler for "${keyType}"`);
      }
    } catch (err) {
      console.warn(`[backup-redis] Failed to export key "${key}" (type=${keyType}): ${err?.message || err}`);
      continue;
    }

    typesMap[key] = keyType;
    keysData[key] = value;

    if (typeof redis.ttl === 'function') {
      try {
        const ttlSec = Number(await redis.ttl(key));
        if (Number.isFinite(ttlSec) && ttlSec > 0) {
          ttlsMap[key] = Math.floor(ttlSec);
        }
      } catch {
        // non-fatal
      }
    }
  }

  const exportedKeys = Object.keys(keysData);
  return {
    version: 2,
    exportedAt: new Date().toISOString(),
    patterns,
    redactedSecrets: !includeEncryptedSecrets,
    redactedCount,
    excludedSensitiveCount,
    keyCount: exportedKeys.length,
    types: typesMap,
    ttls: ttlsMap,
    keys: keysData,
  };
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const redis = createUpstashFromEnv();
  if (!redis) {
    console.error('[backup-redis] UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be set.');
    process.exitCode = 1;
    return;
  }

  const snapshot = await collectRedisBackupSnapshot(redis, {
    includeEncryptedSecrets: args.includeEncryptedSecrets,
    allKeys: args.allKeys,
  });

  const jsonContent = JSON.stringify(snapshot, null, 2);
  const byteSize = Buffer.byteLength(jsonContent, 'utf8');

  if (args.dryRun) {
    console.log(
      `[backup-redis] Dry run complete: ${snapshot.keyCount} key(s), ~${Math.round(byteSize / 1024)} KB, redactedSecrets=${snapshot.redactedSecrets} (${snapshot.redactedCount} secret key(s)), excludedSensitive=${snapshot.excludedSensitiveCount}.`
    );
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const defaultOut = path.join(process.cwd(), 'backups', `redis-backup-${stamp}.json`);
  const targetOut = args.outPath ? path.resolve(process.cwd(), args.outPath) : defaultOut;

  await fs.promises.mkdir(path.dirname(targetOut), { recursive: true });
  await fs.promises.writeFile(targetOut, jsonContent, 'utf8');

  console.log(
    `[backup-redis] Wrote ${snapshot.keyCount} key(s) (${Math.round(byteSize / 1024)} KB) to ${targetOut} (redactedSecrets=${snapshot.redactedSecrets}, excludedSensitive=${snapshot.excludedSensitiveCount}).`
  );
}

const isDirectRun = Boolean(
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
);
if (isDirectRun) {
  await import('dotenv/config');
  main().catch((err) => {
    console.error('[backup-redis] Failed:', err?.message || err);
    process.exitCode = 1;
  });
}
