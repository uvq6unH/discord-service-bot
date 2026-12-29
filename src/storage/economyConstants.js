/**
 * economyConstants.js — Shared schema constants and sanitizers for StateStore submodules.
 */

export const ECONOMY_SCHEMA_VERSION = 3;
export const MIGRATED_BACKUP_TTL_S = 30 * 24 * 60 * 60; // Retain migrated legacy backup 30 days

// Session chưa xử lý KHÔNG bị Redis EX tự xóa nhằm tránh mất tiền cược khi downtime > TTL.
export const GAME_SESSION_TTL_S = 7 * 24 * 60 * 60;
export const GAME_SESSION_STALE_MS = 2 * 60 * 60 * 1000;
export const GAME_REFUND_CLAIM_TTL_S = 7 * 24 * 60 * 60;
export const GAME_TX_STALE_MS = 60 * 1000;
export const ECON_OPS_MAX_KEYS = 64;
export const MAX_ECONOMY_AMOUNT = 10_000_000;
export const ALLOWED_CURRENCIES = new Set(['silver', 'gold', 'diamond']);

export const DEFAULT_ECONOMY_USER = () => ({
  silver: 0,
  gold: 0,
  diamond: 0,
  lastDailyAt: 0,
  lastDailyDay: null,
});

export const DEFAULT_LEVELS_USER = () => ({
  xp: 0,
  level: 0,
  lastMessageAt: 0,
});

export function sanitizePublicBalance(user) {
  if (!user || typeof user !== 'object') return DEFAULT_ECONOMY_USER();
  const { _ops: _ignoredOps, _legacyHash: _ignoredHash, _legacySnapshot: _ignoredSnap, ...rest } = user;
  return { ...DEFAULT_ECONOMY_USER(), ...rest };
}
