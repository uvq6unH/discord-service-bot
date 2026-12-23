import crypto from 'node:crypto';
import { Jimp } from 'jimp';
import { withRedisLock } from './distributedLock.js';
import { safeJsonParse } from './safeJson.js';

export const REDIS_IMG_PREFIX = 'redis-img:';
export const MAX_REMINDER_IMAGE_BYTES = 300 * 1024; // 300 KB raw binary max
export const MAX_REMINDER_UPLOAD_BYTES = 2 * 1024 * 1024; // 2 MB raw input max
export const MAX_GUILD_REMINDER_IMAGES = 20;
export const MAX_IMAGE_DIMENSION = 4096;
export const MAX_IMAGE_PIXELS = 16_000_000;
export const IMG_ID_PATTERN = /^[a-z0-9_-]{8,40}$/;

/**
 * Parse PNG/JPEG/GIF/WebP pixel dimensions from binary header bytes BEFORE decoding
 * in Jimp, preventing decompression-bomb OOM attacks on 512 MB containers.
 */
export function parseImageHeaderDimensions(buffer, mimeType) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 16) return null;

  if (mimeType === 'image/png' && buffer.length >= 24) {
    return {
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
    };
  }

  if (mimeType === 'image/gif' && buffer.length >= 10) {
    return {
      width: buffer.readUInt16LE(6),
      height: buffer.readUInt16LE(8),
    };
  }

  if (mimeType === 'image/jpeg') {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xFF) {
        offset += 1;
        continue;
      }
      const marker = buffer[offset + 1];
      if (marker === 0xD8 || marker === 0xD9 || (marker >= 0xD0 && marker <= 0xD7)) {
        offset += 2;
        continue;
      }
      const segmentLen = buffer.readUInt16BE(offset + 2);
      if (segmentLen < 2) break;
      // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
      if (
        (marker >= 0xC0 && marker <= 0xC3) ||
        (marker >= 0xC5 && marker <= 0xC7) ||
        (marker >= 0xC9 && marker <= 0xCB) ||
        (marker >= 0xCD && marker <= 0xCF)
      ) {
        return {
          height: buffer.readUInt16BE(offset + 5),
          width: buffer.readUInt16BE(offset + 7),
        };
      }
      offset += 2 + segmentLen;
    }
    return null;
  }

  if (mimeType === 'image/webp' && buffer.length >= 30) {
    const chunk = buffer.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X') {
      return {
        width: 1 + buffer.readUIntLE(24, 3),
        height: 1 + buffer.readUIntLE(27, 3),
      };
    }
    if (chunk === 'VP8L' && buffer.length >= 25) {
      const b0 = buffer[21];
      const b1 = buffer[22];
      const b2 = buffer[23];
      const b3 = buffer[24];
      return {
        width: 1 + (((b1 & 0x3F) << 8) | b0),
        height: 1 + (((b3 & 0x0F) << 10) | (b2 << 2) | ((b1 & 0xC0) >> 6)),
      };
    }
    if (chunk === 'VP8 ' && buffer.length >= 30) {
      return {
        width: buffer.readUInt16LE(26) & 0x3FFF,
        height: buffer.readUInt16LE(28) & 0x3FFF,
      };
    }
  }

  return null;
}

const GUILD_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export const MIME_EXT_MAP = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
});

// Fallback in-memory storage when Redis is unavailable (file mode / isolated unit tests)
const memoryImages = new Map();
const memoryIndexes = new Map();

export function reminderImgKey(guildId, imgId) {
  return `reminder:img:${guildId}:${imgId}`;
}

export function reminderImgIndexKey(guildId) {
  return `reminder:img_index:${guildId}`;
}

export function parseRedisImageRef(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith(REDIS_IMG_PREFIX)) return null;
  const id = trimmed.slice(REDIS_IMG_PREFIX.length);
  return IMG_ID_PATTERN.test(id) ? id : null;
}

export function formatRedisImageRef(imgId) {
  return `${REDIS_IMG_PREFIX}${imgId}`;
}

export function isValidHttpUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500) return false;
  try {
    const u = new URL(trimmed);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isValidReminderImageUrl(raw) {
  if (!raw || typeof raw !== 'string') return false;
  if (parseRedisImageRef(raw) !== null) return true;
  return isValidHttpUrl(raw);
}

/**
 * Validate binary magic bytes directly rather than trusting MIME headers or extensions.
 */
export function detectImageFormat(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4E &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0D &&
    buffer[5] === 0x0A &&
    buffer[6] === 0x1A &&
    buffer[7] === 0x0A
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
    return 'image/jpeg';
  }

  // GIF: GIF87a / GIF89a
  if (
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38 &&
    (buffer[4] === 0x37 || buffer[4] === 0x39) &&
    buffer[5] === 0x61
  ) {
    return 'image/gif';
  }

  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }

  return null;
}

export function parseImageDataUriOrBase64(input) {
  if (typeof input !== 'string') {
    const err = new Error('Dữ liệu ảnh phải là chuỗi base64 hợp lệ.');
    err.code = 'INVALID_IMAGE_INPUT';
    throw err;
  }
  const trimmed = input.trim();
  if (!trimmed) {
    const err = new Error('Dữ liệu ảnh không được để trống.');
    err.code = 'INVALID_IMAGE_INPUT';
    throw err;
  }

  let base64Payload = trimmed;
  if (trimmed.startsWith('data:')) {
    const match = /^data:([^;]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(trimmed);
    if (!match) {
      const err = new Error('Data URI ảnh không hợp lệ.');
      err.code = 'INVALID_IMAGE_FORMAT';
      throw err;
    }
    const declaredMime = match[1].toLowerCase();
    if (!MIME_EXT_MAP[declaredMime]) {
      const err = new Error('Định dạng ảnh không được hỗ trợ (chỉ PNG, JPEG, WebP, GIF).');
      err.code = 'INVALID_IMAGE_FORMAT';
      throw err;
    }
    base64Payload = match[2].replace(/\s+/g, '');
  }

  if (base64Payload.length > Math.ceil(MAX_REMINDER_UPLOAD_BYTES * 1.4)) {
    const err = new Error('Ảnh tải lên quá lớn (tối đa 2 MB trước khi nén).');
    err.code = 'IMAGE_TOO_LARGE';
    throw err;
  }

  return Buffer.from(base64Payload, 'base64');
}

export async function compressBufferForReminder(
  rawBuffer,
  { maxBytes = MAX_REMINDER_IMAGE_BYTES, maxWidth = 1024 } = {}
) {
  if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length === 0) {
    const err = new Error('Buffer ảnh rỗng hoặc không hợp lệ.');
    err.code = 'INVALID_IMAGE_INPUT';
    throw err;
  }
  if (rawBuffer.length > MAX_REMINDER_UPLOAD_BYTES) {
    const err = new Error('Ảnh gốc vượt quá giới hạn 2 MB.');
    err.code = 'IMAGE_TOO_LARGE';
    throw err;
  }

  const detectedMime = detectImageFormat(rawBuffer);
  if (!detectedMime) {
    const err = new Error('File không phải ảnh hợp lệ (chỉ hỗ trợ PNG, JPEG, WebP, GIF).');
    err.code = 'INVALID_IMAGE_FORMAT';
    throw err;
  }

  const dims = parseImageHeaderDimensions(rawBuffer, detectedMime);
  if (
    dims &&
    (dims.width > MAX_IMAGE_DIMENSION ||
      dims.height > MAX_IMAGE_DIMENSION ||
      dims.width * dims.height > MAX_IMAGE_PIXELS)
  ) {
    const err = new Error(`Kích thước ảnh vượt giới hạn an toàn (${MAX_IMAGE_DIMENSION}×${MAX_IMAGE_DIMENSION} / 16 MP).`);
    err.code = 'IMAGE_DIMENSIONS_TOO_LARGE';
    throw err;
  }

  // Keep already-compact uploads (preserves PNG transparency, animated GIF, or client-compressed WebP/JPEG)
  if (rawBuffer.length <= maxBytes) {
    return {
      buffer: rawBuffer,
      mimeType: detectedMime,
      ext: MIME_EXT_MAP[detectedMime],
      size: rawBuffer.length,
    };
  }

  if (detectedMime === 'image/webp') {
    const err = new Error('Ảnh WebP vượt quá 300 KB. Vui lòng nén nhỏ hơn hoặc dùng PNG/JPEG.');
    err.code = 'IMAGE_TOO_LARGE';
    throw err;
  }

  let img;
  try {
    img = await Jimp.fromBuffer(rawBuffer);
  } catch {
    const err = new Error('Không thể giải mã file ảnh để nén.');
    err.code = 'INVALID_IMAGE_FORMAT';
    throw err;
  }

  if (img.width > maxWidth) {
    img.resize({ w: maxWidth });
  }

  for (const quality of [82, 70, 58, 45]) {
    const out = await img.getBuffer('image/jpeg', { quality });
    if (out.length <= maxBytes) {
      return {
        buffer: out,
        mimeType: 'image/jpeg',
        ext: 'jpg',
        size: out.length,
      };
    }
  }

  // Second resize pass if image is still above maxBytes
  if (img.width > 640) {
    img.resize({ w: 640 });
    for (const quality of [70, 55, 42]) {
      const out = await img.getBuffer('image/jpeg', { quality });
      if (out.length <= maxBytes) {
        return {
          buffer: out,
          mimeType: 'image/jpeg',
          ext: 'jpg',
          size: out.length,
        };
      }
    }
  }

  const err = new Error('Không thể nén ảnh xuống dưới 300 KB. Vui lòng chọn ảnh khác.');
  err.code = 'IMAGE_TOO_LARGE';
  throw err;
}

function sanitizeImageName(rawName, ext) {
  const cleaned = String(rawName ?? '')
    .trim()
    .replace(/[\r\n\t<>:"/\\|?*]+/g, '_')
    .slice(0, 64);
  return cleaned || `reminder-image.${ext}`;
}

function parseJsonValue(raw, fallback) {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === 'string') return safeJsonParse(raw, fallback);
  return raw;
}

async function runWithOptionalIndexLock(redis, guildId, fn) {
  if (redis && typeof redis.eval === 'function' && typeof redis.set === 'function') {
    return withRedisLock(redis, `lock:reminder_img_index:${guildId}`, 5, fn, { waitMs: 3000 });
  }
  return fn();
}

async function readIndexRaw(redis, guildId) {
  const key = reminderImgIndexKey(guildId);
  if (!redis) {
    return [...(memoryIndexes.get(key) ?? [])];
  }
  const raw = await redis.get(key);
  const parsed = parseJsonValue(raw, []);
  return Array.isArray(parsed) ? parsed : [];
}

async function writeIndexRaw(redis, guildId, items) {
  const key = reminderImgIndexKey(guildId);
  if (!redis) {
    memoryIndexes.set(key, items);
    return;
  }
  await redis.set(key, JSON.stringify(items));
}

export async function listReminderImages(redis, guildId) {
  if (!GUILD_ID_PATTERN.test(String(guildId ?? ''))) return [];
  const items = await readIndexRaw(redis, guildId);
  return items
    .filter((item) => item && IMG_ID_PATTERN.test(String(item.id ?? '')))
    .map((item) => ({
      id: item.id,
      ref: formatRedisImageRef(item.id),
      name: String(item.name ?? 'reminder-image'),
      mimeType: String(item.mimeType ?? 'image/jpeg'),
      size: Number(item.size ?? 0),
      createdAt: String(item.createdAt ?? ''),
      createdBy: String(item.createdBy ?? ''),
    }));
}

export async function saveReminderImage(redis, guildId, { buffer, name = '', createdBy = '' } = {}) {
  const gid = String(guildId ?? '').trim();
  if (!GUILD_ID_PATTERN.test(gid)) {
    const err = new Error('guildId không hợp lệ.');
    err.code = 'INVALID_GUILD_ID';
    throw err;
  }

  const processed = await compressBufferForReminder(buffer);
  const imgId = `ri_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  const cleanName = sanitizeImageName(name, processed.ext);
  const createdAt = new Date().toISOString();
  const actor = String(createdBy ?? '').slice(0, 32);

  const meta = {
    id: imgId,
    ref: formatRedisImageRef(imgId),
    name: cleanName,
    mimeType: processed.mimeType,
    size: processed.size,
    createdAt,
    createdBy: actor,
  };

  const fullRecord = {
    ...meta,
    guildId: gid,
    dataBase64: processed.buffer.toString('base64'),
  };

  return runWithOptionalIndexLock(redis, gid, async () => {
    const currentIndex = await readIndexRaw(redis, gid);
    if (currentIndex.length >= MAX_GUILD_REMINDER_IMAGES) {
      const err = new Error(`Mỗi server chỉ lưu tối đa ${MAX_GUILD_REMINDER_IMAGES} ảnh nhắc nhở. Vui lòng xóa bớt ảnh cũ.`);
      err.code = 'IMAGE_LIMIT_REACHED';
      throw err;
    }

    const key = reminderImgKey(gid, imgId);
    if (!redis) {
      memoryImages.set(key, fullRecord);
    } else {
      await redis.set(key, JSON.stringify(fullRecord));
    }

    const nextIndex = [meta, ...currentIndex];
    try {
      await writeIndexRaw(redis, gid, nextIndex);
    } catch (err) {
      // Best-effort rollback of orphan payload if index update fails
      if (!redis) {
        memoryImages.delete(key);
      } else if (typeof redis.del === 'function') {
        await redis.del(key).catch(() => {});
      }
      throw err;
    }

    return meta;
  });
}

export async function getReminderImage(redis, guildId, imgId) {
  const gid = String(guildId ?? '').trim();
  const iid = String(imgId ?? '').trim();
  if (!GUILD_ID_PATTERN.test(gid) || !IMG_ID_PATTERN.test(iid)) return null;

  const key = reminderImgKey(gid, iid);
  const raw = !redis ? memoryImages.get(key) : await redis.get(key);
  const record = parseJsonValue(raw, null);
  if (!record || typeof record !== 'object' || typeof record.dataBase64 !== 'string') {
    return null;
  }

  const buffer = Buffer.from(record.dataBase64, 'base64');
  const detectedMime = detectImageFormat(buffer);
  if (!detectedMime) return null;

  return {
    id: iid,
    ref: formatRedisImageRef(iid),
    guildId: gid,
    name: sanitizeImageName(record.name, MIME_EXT_MAP[detectedMime]),
    mimeType: detectedMime,
    ext: MIME_EXT_MAP[detectedMime],
    size: buffer.length,
    createdAt: String(record.createdAt ?? ''),
    createdBy: String(record.createdBy ?? ''),
    buffer,
  };
}

export async function deleteReminderImage(redis, guildId, imgId) {
  const gid = String(guildId ?? '').trim();
  const iid = String(imgId ?? '').trim();
  if (!GUILD_ID_PATTERN.test(gid) || !IMG_ID_PATTERN.test(iid)) {
    return { ok: false, deleted: false, reason: 'INVALID_ID' };
  }

  return runWithOptionalIndexLock(redis, gid, async () => {
    const currentIndex = await readIndexRaw(redis, gid);
    const nextIndex = currentIndex.filter((item) => item && item.id !== iid);
    const removedFromIndex = nextIndex.length !== currentIndex.length;

    const key = reminderImgKey(gid, iid);
    let removedPayload = false;
    if (!redis) {
      removedPayload = memoryImages.delete(key);
    } else {
      const delRes = await redis.del(key);
      removedPayload = Number(delRes) > 0;
    }

    if (removedFromIndex) {
      await writeIndexRaw(redis, gid, nextIndex);
    }

    return { ok: true, deleted: removedFromIndex || removedPayload };
  });
}

export function clearMemoryReminderImages() {
  memoryImages.clear();
  memoryIndexes.clear();
}
