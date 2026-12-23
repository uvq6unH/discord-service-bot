import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Jimp, loadFont } from 'jimp';

const FONTS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../assets/fonts');
let _bitmapFontsPromise = null;

/**
 * Load and memoize local Open Sans bitmap fonts (32, 16, 8) once per process.
 */
export function getCachedBitmapFonts() {
  if (!_bitmapFontsPromise) {
    const f32Path = path.join(FONTS_ROOT, 'open-sans-32-white/open-sans-32-white.fnt');
    const f16Path = path.join(FONTS_ROOT, 'open-sans-16-white/open-sans-16-white.fnt');
    const f8Path = path.join(FONTS_ROOT, 'open-sans-8-white/open-sans-8-white.fnt');
    _bitmapFontsPromise = Promise.all([
      loadFont(f32Path),
      loadFont(f16Path),
      loadFont(f8Path),
    ]).catch((err) => {
      _bitmapFontsPromise = null;
      throw err;
    });
  }
  return _bitmapFontsPromise;
}

export function _resetBitmapFontsCacheForTest() {
  _bitmapFontsPromise = null;
}

/**
 * Fetch a remote image with strict timeout & byte limit before decoding via Jimp.fromBuffer.
 */
export async function readRemoteJimpImage(url, { timeoutMs = 4_000, maxBytes = 4 * 1024 * 1024 } = {}) {
  if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    throw new Error('Invalid image URL.');
  }
  const safeTimeout = Math.max(250, Number(timeoutMs) || 4_000);
  const safeMaxBytes = Math.max(1024, Number(maxBytes) || 4 * 1024 * 1024);

  const res = await fetch(url, {
    signal: AbortSignal.timeout(safeTimeout),
  });
  if (!res || !res.ok) {
    throw new Error(`HTTP ${res?.status ?? 'error'} fetching image`);
  }

  const contentLength = Number(res.headers?.get?.('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > safeMaxBytes) {
    throw new Error(`Image exceeds max size (${contentLength} > ${safeMaxBytes} bytes)`);
  }

  let buf;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > safeMaxBytes) {
          await reader.cancel().catch(() => null);
          throw new Error(`Image stream exceeds max size (${safeMaxBytes} bytes)`);
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock?.();
    }
    buf = Buffer.concat(chunks, total);
  } else {
    const arr = await res.arrayBuffer();
    if (arr.byteLength > safeMaxBytes) {
      throw new Error(`Image exceeds max size (${arr.byteLength} > ${safeMaxBytes} bytes)`);
    }
    buf = Buffer.from(arr);
  }

  return Jimp.fromBuffer(buf);
}
