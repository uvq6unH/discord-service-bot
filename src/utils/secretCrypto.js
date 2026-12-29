import crypto from 'node:crypto';

export function deriveEncryptionKey(rawSecret) {
  return crypto.createHash('sha256').update(rawSecret).digest();
}

export function getSecretEncryptionKeys(env = process.env) {
  const isProd = env.NODE_ENV === 'production';
  const configuredPrimary = env.CONFIG_ENCRYPTION_KEY?.trim() || '';
  const redisFallback = isProd ? '' : (env.UPSTASH_REDIS_REST_TOKEN?.trim() || '');
  const primaryRaw = configuredPrimary || redisFallback;
  if (!primaryRaw) {
    return { primaryKey: null, fallbackKeys: [] };
  }

  const seenSecrets = new Set([primaryRaw]);
  const previousList = String(env.CONFIG_ENCRYPTION_PREVIOUS_KEYS || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  const fallbackRaws = [];
  for (const prev of previousList) {
    if (!seenSecrets.has(prev)) {
      seenSecrets.add(prev);
      fallbackRaws.push(prev);
    }
  }
  if (redisFallback && !seenSecrets.has(redisFallback)) {
    seenSecrets.add(redisFallback);
    fallbackRaws.push(redisFallback);
  }

  return {
    primaryKey: deriveEncryptionKey(primaryRaw),
    fallbackKeys: fallbackRaws.map(deriveEncryptionKey),
  };
}

export function isEncryptedV2(value) {
  return typeof value === 'string' && value.startsWith('v2:');
}

export function isEncryptedPayload(value) {
  return typeof value === 'string' && (value.startsWith('v2:') || value.startsWith('v1:'));
}

export function encryptStringV2(plaintext, keyBuf, aad = '') {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  cipher.setAAD(Buffer.from(String(aad ?? ''), 'utf8'));
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v2:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptStringV2(payload, keyBuf, aad = '', { allowLegacyV1 = false } = {}) {
  if (typeof payload !== 'string' || !keyBuf) return null;
  const isV2 = payload.startsWith('v2:');
  const isV1 = allowLegacyV1 && payload.startsWith('v1:');
  if (!isV2 && !isV1) return null;
  const parts = payload.split(':');
  if (parts.length !== 4) return null;
  try {
    const iv = Buffer.from(parts[1], 'hex');
    const tag = Buffer.from(parts[2], 'hex');
    const data = Buffer.from(parts[3], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
    if (isV2) {
      decipher.setAAD(Buffer.from(String(aad ?? ''), 'utf8'));
    }
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export function decryptStringWithFallback(payload, keys, aad = '', opts = {}) {
  if (!keys?.primaryKey) return null;
  const isLegacyV1 = typeof payload === 'string' && payload.startsWith('v1:');
  const primaryMatch = decryptStringV2(payload, keys.primaryKey, aad, opts);
  if (primaryMatch !== null) {
    return { value: primaryMatch, usedFallback: isLegacyV1 };
  }
  for (const fallbackKey of keys.fallbackKeys ?? []) {
    const fallbackMatch = decryptStringV2(payload, fallbackKey, aad, opts);
    if (fallbackMatch !== null) {
      return { value: fallbackMatch, usedFallback: true };
    }
  }
  return null;
}
