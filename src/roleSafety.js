/**
 * roleSafety.js — Shared RBAC helpers preventing privilege escalation via
 * self-roles, reaction roles, auto-roles, level rewards, economy shop roles,
 * and arbitrary channel deletion through counters/VoiceMaster configs.
 */

import { PermissionFlagsBits } from 'discord.js';

export const DANGEROUS_ROLE_PERMISSION_BITS = [
  { flag: PermissionFlagsBits.Administrator, name: 'Administrator' },
  { flag: PermissionFlagsBits.ManageGuild, name: 'ManageGuild' },
  { flag: PermissionFlagsBits.ManageRoles, name: 'ManageRoles' },
  { flag: PermissionFlagsBits.ManageChannels, name: 'ManageChannels' },
  { flag: PermissionFlagsBits.KickMembers, name: 'KickMembers' },
  { flag: PermissionFlagsBits.BanMembers, name: 'BanMembers' },
  { flag: PermissionFlagsBits.ManageWebhooks, name: 'ManageWebhooks' },
  { flag: PermissionFlagsBits.MentionEveryone, name: 'MentionEveryone' },
  { flag: PermissionFlagsBits.ModerateMembers, name: 'ModerateMembers' },
];

export const DANGEROUS_ROLE_PERMISSIONS_MASK = DANGEROUS_ROLE_PERMISSION_BITS.reduce(
  (acc, entry) => acc | entry.flag,
  0n
);

export function parsePermissionBitfield(perms) {
  if (perms === null || perms === undefined) return 0n;
  if (typeof perms === 'bigint') return perms;
  if (typeof perms === 'number') {
    return Number.isFinite(perms) && perms >= 0 ? BigInt(Math.floor(perms)) : 0n;
  }
  if (typeof perms === 'object' && perms.bitfield !== undefined) {
    return parsePermissionBitfield(perms.bitfield);
  }
  const str = String(perms).trim();
  if (!str || !/^\d+$/.test(str)) return 0n;
  try {
    return BigInt(str);
  } catch {
    return 0n;
  }
}

export function getDangerousPermissionNames(perms) {
  const bits = parsePermissionBitfield(perms);
  return DANGEROUS_ROLE_PERMISSION_BITS
    .filter((entry) => (bits & entry.flag) === entry.flag)
    .map((entry) => entry.name);
}

export function hasDangerousRolePermissions(perms) {
  return (parsePermissionBitfield(perms) & DANGEROUS_ROLE_PERMISSIONS_MASK) !== 0n;
}

/**
 * Validates whether a role can safely be assigned automatically by the bot
 * (self-role button, reaction role, auto-role, level reward, or shop item).
 */
export function validateAutomatableRole(role, { guildId, botTopPosition } = {}) {
  if (!role) {
    return { ok: false, reason: 'ROLE_NOT_FOUND' };
  }
  if (guildId && role.id === guildId) {
    return { ok: false, reason: 'EVERYONE_ROLE' };
  }
  if (role.managed) {
    return { ok: false, reason: 'MANAGED_ROLE' };
  }
  if (
    Number.isFinite(role.position) &&
    Number.isFinite(botTopPosition) &&
    role.position >= botTopPosition
  ) {
    return { ok: false, reason: 'ROLE_HIERARCHY' };
  }
  if (hasDangerousRolePermissions(role.permissions)) {
    return {
      ok: false,
      reason: 'DANGEROUS_PERMISSIONS',
      permissions: getDangerousPermissionNames(role.permissions),
    };
  }
  return { ok: true };
}

export function BOT_OWNED_CHANNELS_KEY(guildId) {
  return `bot:owned_channels:${guildId}`;
}

export async function markBotOwnedChannel(redis, guildId, channelId) {
  if (!redis || !guildId || !channelId || typeof redis.sadd !== 'function') return false;
  try {
    await redis.sadd(BOT_OWNED_CHANNELS_KEY(guildId), String(channelId));
    return true;
  } catch {
    return false;
  }
}

export async function unmarkBotOwnedChannel(redis, guildId, channelId) {
  if (!redis || !guildId || !channelId || typeof redis.srem !== 'function') return false;
  try {
    await redis.srem(BOT_OWNED_CHANNELS_KEY(guildId), String(channelId));
    return true;
  } catch {
    return false;
  }
}

export async function isBotOwnedChannel(redis, guildId, channelId) {
  if (!redis || !guildId || !channelId) return false;
  const key = BOT_OWNED_CHANNELS_KEY(guildId);
  const id = String(channelId);
  try {
    if (typeof redis.sismember === 'function') {
      const res = await redis.sismember(key, id);
      return res === 1 || res === true;
    }
    if (typeof redis.smembers === 'function') {
      const members = await redis.smembers(key);
      return Array.isArray(members) && members.includes(id);
    }
  } catch {
    return false;
  }
  return false;
}
