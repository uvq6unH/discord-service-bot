import { open, stat } from 'node:fs/promises';

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

export async function readJsonFile(filePath, maxBytes = DEFAULT_MAX_BYTES) {
  const handle = await open(filePath, 'r');
  try {
    const fileStat = await handle.stat();
    if (fileStat.size > maxBytes) {
      throw new Error(`File exceeds maximum size of ${maxBytes} bytes: ${filePath}`);
    }
    const raw = await handle.readFile('utf8');
    return JSON.parse(raw);
  } finally {
    await handle.close();
  }
}

export function safeJsonParse(raw, fallback = null) {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export async function fileExists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    return error.code === 'ENOENT' ? false : Promise.reject(error);
  }
}
