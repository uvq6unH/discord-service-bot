/**
 * restore-redis.mjs — Restore a JSON backup snapshot produced by backup-redis.mjs.
 *
 * Usage:
 *   node scripts/restore-redis.mjs --in backups/redis-backup-xxx.json --dry-run
 *   node scripts/restore-redis.mjs --in backups/redis-backup-xxx.json
 *   node scripts/restore-redis.mjs --in backups/redis-backup-xxx.json --include-secrets
 *
 * Requires UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN in env / .env.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createUpstashFromEnv } from '../src/upstash.js';
import { isAlwaysExcludedKey } from './backup-redis.mjs';

const REDACTED_MARKER = '[REDACTED_ENCRYPTED_SECRET]';

function parseCliArgs(argv = []) {
  const opts = {
    inPath: null,
    dryRun: false,
    includeSecrets: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--include-secrets') {
      opts.includeSecrets = true;
    } else if (arg === '--in' && argv[i + 1]) {
      opts.inPath = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--in=')) {
      opts.inPath = arg.slice('--in='.length);
    }
  }

  return opts;
}

/**
 * Restore a snapshot produced by `collectRedisBackupSnapshot`.
 * Always refuses sensitive ephemeral keys (`sess:*`, `oauth:state:*`, etc.).
 * Skips redacted secrets and skips `config:secrets:*` unless `includeSecrets: true`.
 */
export async function restoreRedisBackupSnapshot(redis, snapshot, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const includeSecrets = Boolean(options.includeSecrets);

  if (!snapshot || typeof snapshot !== 'object' || !snapshot.keys || typeof snapshot.keys !== 'object' || Array.isArray(snapshot.keys)) {
    throw new Error('Invalid backup snapshot: missing "keys" object.');
  }
  if (snapshot.version !== 1 && snapshot.version !== 2) {
    throw new Error(`Unsupported backup snapshot version: ${snapshot.version}`);
  }
  if (!dryRun && (!redis || typeof redis.set !== 'function')) {
    throw new Error('A Redis client with set() is required when dryRun is false.');
  }

  const types = (snapshot.types && typeof snapshot.types === 'object') ? snapshot.types : {};
  const ttls = (snapshot.ttls && typeof snapshot.ttls === 'object') ? snapshot.ttls : {};

  let restoredCount = 0;
  let skippedRedacted = 0;
  let skippedSecrets = 0;
  let skippedExcluded = 0;
  const countByType = {};

  for (const [key, value] of Object.entries(snapshot.keys)) {
    if (isAlwaysExcludedKey(key)) {
      skippedExcluded += 1;
      continue;
    }
    if (value === REDACTED_MARKER) {
      skippedRedacted += 1;
      continue;
    }
    if (key.startsWith('config:secrets:') && !includeSecrets) {
      skippedSecrets += 1;
      continue;
    }

    const keyType = String(types[key] ?? 'string').toLowerCase();
    countByType[keyType] = (countByType[keyType] ?? 0) + 1;

    if (dryRun) {
      restoredCount += 1;
      continue;
    }

    if (keyType === 'string') {
      const encoded = typeof value === 'string' ? value : JSON.stringify(value);
      await redis.set(key, encoded);
    } else if (keyType === 'set') {
      if (typeof redis.del === 'function') await redis.del(key);
      if (Array.isArray(value) && value.length > 0 && typeof redis.sadd === 'function') {
        await redis.sadd(key, ...value.map(String));
      }
    } else if (keyType === 'hash') {
      if (typeof redis.del === 'function') await redis.del(key);
      if (value && typeof value === 'object' && typeof redis.hset === 'function') {
        for (const [field, fieldVal] of Object.entries(value)) {
          await redis.hset(key, field, typeof fieldVal === 'string' ? fieldVal : JSON.stringify(fieldVal));
        }
      }
    } else if (keyType === 'list') {
      if (typeof redis.del === 'function') await redis.del(key);
      if (Array.isArray(value) && value.length > 0 && typeof redis.rpush === 'function') {
        await redis.rpush(key, ...value.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))));
      }
    } else if (keyType === 'zset') {
      if (typeof redis.del === 'function') await redis.del(key);
      if (Array.isArray(value) && value.length > 0 && typeof redis.zadd === 'function') {
        const flatArgs = [];
        for (const entry of value) {
          if (Array.isArray(entry) && entry.length >= 2) {
            const [member, score] = entry;
            flatArgs.push(String(score), String(member));
          }
        }
        if (flatArgs.length > 0) {
          await redis.zadd(key, ...flatArgs);
        }
      }
    } else {
      console.warn(`[restore-redis] Skipping unsupported type "${keyType}" for key "${key}".`);
      continue;
    }

    const ttlSec = Number(ttls[key]);
    if (Number.isFinite(ttlSec) && ttlSec > 0 && typeof redis.expire === 'function') {
      await redis.expire(key, Math.floor(ttlSec));
    }
    restoredCount += 1;
  }

  return {
    dryRun,
    restoredCount,
    skippedRedacted,
    skippedSecrets,
    skippedExcluded,
    countByType,
  };
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.inPath) {
    console.error('[restore-redis] Usage: node scripts/restore-redis.mjs --in <backup.json> [--dry-run] [--include-secrets]');
    process.exitCode = 1;
    return;
  }

  const resolvedPath = path.resolve(process.cwd(), args.inPath);
  const raw = await fs.promises.readFile(resolvedPath, 'utf8');
  const snapshot = JSON.parse(raw);

  const redis = args.dryRun ? null : createUpstashFromEnv();
  if (!args.dryRun && !redis) {
    console.error('[restore-redis] UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be set.');
    process.exitCode = 1;
    return;
  }

  const result = await restoreRedisBackupSnapshot(redis, snapshot, {
    dryRun: args.dryRun,
    includeSecrets: args.includeSecrets,
  });

  console.log(
    `[restore-redis] ${result.dryRun ? 'Dry run' : 'Restore'} complete: restored=${result.restoredCount}, skippedRedacted=${result.skippedRedacted}, skippedSecrets=${result.skippedSecrets}, skippedExcluded=${result.skippedExcluded}, types=${JSON.stringify(result.countByType)}.`
  );
}

const isDirectRun = Boolean(
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
);
if (isDirectRun) {
  await import('dotenv/config');
  main().catch((err) => {
    console.error('[restore-redis] Failed:', err?.message || err);
    process.exitCode = 1;
  });
}
