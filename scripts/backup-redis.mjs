/**
 * backup-redis.mjs — Export critical Discord Bot Redis state to a local JSON snapshot.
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

import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createUpstashFromEnv } from '../src/upstash.js';

export const DEFAULT_BACKUP_PATTERNS = [
  'config:guild:*',
  'config:secrets:*',
  'config:_index',
  '*:economy:*',
  'guild:*:levels:*',
  'guild:*:warnings:*',
  'guild:*:lolAccount:*',
  'guild:*:quizPoints:*',
];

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

/**
 * Collect a structured JSON-serializable backup snapshot from an Upstash Redis client.
 * Secrets under `config:secrets:*` are redacted unless `includeEncryptedSecrets` is true.
 */
export async function collectRedisBackupSnapshot(redis, options = {}) {
  if (!redis || typeof redis.keys !== 'function' || typeof redis.get !== 'function') {
    throw new Error('A Redis client with keys() and get() methods is required.');
  }

  const patterns = options.allKeys
    ? ['*']
    : (Array.isArray(options.patterns) && options.patterns.length > 0
      ? options.patterns
      : DEFAULT_BACKUP_PATTERNS);

  const includeEncryptedSecrets = Boolean(options.includeEncryptedSecrets);
  const keySet = new Set();

  for (const pattern of patterns) {
    const matched = await redis.keys(pattern);
    if (Array.isArray(matched)) {
      for (const k of matched) {
        if (typeof k === 'string' && k.length > 0) keySet.add(k);
      }
    }
  }

  const sortedKeys = [...keySet].sort();
  const keysData = {};
  let redactedCount = 0;

  for (const key of sortedKeys) {
    if (!includeEncryptedSecrets && key.startsWith('config:secrets:')) {
      keysData[key] = '[REDACTED_ENCRYPTED_SECRET]';
      redactedCount += 1;
      continue;
    }

    let rawValue = null;
    try {
      rawValue = await redis.get(key);
    } catch {
      rawValue = null;
    }

    if (typeof rawValue === 'string') {
      try {
        keysData[key] = JSON.parse(rawValue);
      } catch {
        keysData[key] = rawValue;
      }
    } else {
      keysData[key] = rawValue;
    }
  }

  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    patterns,
    redactedSecrets: !includeEncryptedSecrets,
    redactedCount,
    keyCount: sortedKeys.length,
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
      `[backup-redis] Dry run complete: ${snapshot.keyCount} key(s), ~${Math.round(byteSize / 1024)} KB, redactedSecrets=${snapshot.redactedSecrets} (${snapshot.redactedCount} secret key(s)).`
    );
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const defaultOut = path.join(process.cwd(), 'backups', `redis-backup-${stamp}.json`);
  const targetOut = args.outPath ? path.resolve(process.cwd(), args.outPath) : defaultOut;

  await fs.promises.mkdir(path.dirname(targetOut), { recursive: true });
  await fs.promises.writeFile(targetOut, jsonContent, 'utf8');

  console.log(
    `[backup-redis] Wrote ${snapshot.keyCount} key(s) (${Math.round(byteSize / 1024)} KB) to ${targetOut} (redactedSecrets=${snapshot.redactedSecrets}).`
  );
}

const isDirectRun = Boolean(
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
);
if (isDirectRun) {
  main().catch((err) => {
    console.error('[backup-redis] Failed:', err?.message || err);
    process.exitCode = 1;
  });
}
