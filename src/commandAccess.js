import { PermissionFlagsBits } from 'discord.js';

/** Built-in commands that must not be available to everyone when allowedRoles is empty. */
export const STAFF_COMMAND_TYPES = new Set([
  'say',
  'purge',
  'warn',
  'kick',
  'ban',
  'timeout',
  'warnings',
  'clearwarns',
  'announce',
  'ecoadd',
  'ecoset',
  'ecoremove',
  'ticketpanel',
  'rolepanel'
]);

export function hasModerationPermission(permissions, commandType) {
  if (!permissions) {
    return false;
  }
  switch (commandType) {
    case 'warn':
    case 'warnings':
      return permissions.has(PermissionFlagsBits.ManageMessages)
        || permissions.has(PermissionFlagsBits.ModerateMembers);
    case 'clearwarns':
      return permissions.has(PermissionFlagsBits.ManageMessages);
    case 'kick':
      return permissions.has(PermissionFlagsBits.KickMembers);
    case 'ban':
      return permissions.has(PermissionFlagsBits.BanMembers);
    case 'timeout':
      return permissions.has(PermissionFlagsBits.ModerateMembers);
    default:
      return false;
  }
}

export function hasStaffDiscordPermission(member, commandType) {
  if (!member) {
    return false;
  }
  const permissions = member.permissions;
  if (permissions.has(PermissionFlagsBits.Administrator)
    || permissions.has(PermissionFlagsBits.ManageGuild)) {
    return true;
  }

  switch (commandType) {
    case 'say':
    case 'purge':
    case 'clearwarns':
      return permissions.has(PermissionFlagsBits.ManageMessages);
    case 'warn':
    case 'warnings':
      return hasModerationPermission(permissions, commandType);
    case 'kick':
    case 'ban':
    case 'timeout':
      return hasModerationPermission(permissions, commandType);
    case 'announce':
    case 'ecoadd':
    case 'ecoset':
    case 'ecoremove':
    case 'ticketpanel':
    case 'rolepanel':
      return permissions.has(PermissionFlagsBits.ManageGuild);
    default:
      return false;
  }
}

export function memberCanUseCommand(member, command) {
  if (!member) {
    return false;
  }

  const hasRoleAllowList = Array.isArray(command.allowedRoles) && command.allowedRoles.length > 0;
  if (hasRoleAllowList) {
    if (member.permissions.has(PermissionFlagsBits.Administrator)
      || member.permissions.has(PermissionFlagsBits.ManageGuild)) {
      return true;
    }
    return command.allowedRoles.some((roleId) => member.roles.cache.has(roleId));
  }

  if (STAFF_COMMAND_TYPES.has(command.type)) {
    return hasStaffDiscordPermission(member, command.type);
  }

  return true;
}

/** Neutralize @everyone / @here in user-authored announcement text. */
export function sanitizeAnnouncementText(text) {
  return String(text ?? '')
    .replace(/@everyone/gi, '@\u200beveryone')
    .replace(/@here/gi, '@\u200bhere');
}

/** Neutralize @everyone, @here, and raw role mentions (<@&roleId>) in untrusted text. */
export function sanitizeAllMentions(text) {
  return sanitizeAnnouncementText(text)
    .replace(/<@&(\d+)>/g, '<@&\u200b$1>');
}

export function canModerateMember(actorMember, targetMember) {
  if (!targetMember) {
    return { ok: true };
  }
  if (!actorMember) {
    return { ok: false, reason: 'Could not verify your server membership.' };
  }
  if (targetMember.id === actorMember.id) {
    return { ok: false, reason: 'You cannot moderate yourself.' };
  }
  if (targetMember.id === targetMember.guild.ownerId) {
    return { ok: false, reason: 'Cannot moderate the server owner.' };
  }
  if (actorMember.id === actorMember.guild.ownerId) {
    return { ok: true };
  }
  if (targetMember.roles.highest.position >= actorMember.roles.highest.position) {
    return { ok: false, reason: 'You cannot moderate a member with an equal or higher role.' };
  }
  const botMember = targetMember.guild.members.me;
  if (botMember && targetMember.roles.highest.position >= botMember.roles.highest.position) {
    return { ok: false, reason: 'Bot cannot moderate this member (role hierarchy).' };
  }
  return { ok: true };
}

/**
 * Checks whether the bot has all required permissions in a specific channel.
 * Prevents unhandled Discord API 50013 (Missing Permissions) errors on localized channel overrides.
 */
export function canBotExecuteInChannel(channel, requiredPermissions = [PermissionFlagsBits.SendMessages, PermissionFlagsBits.ViewChannel], options = { failClosed: false }) {
  if (!channel) return { ok: true, status: 'NO_CHANNEL' };

  // DMs do not have guild permission overwrites
  if (channel.isDMBased?.()) {
    return { ok: true, status: 'DM_CHANNEL' };
  }

  try {
    const botMember = channel.guild?.members?.me || channel.guild?.members?.cache?.get(channel.client?.user?.id);
    if (!botMember) {
      if (options.failClosed) {
        return { ok: false, indeterminate: true, status: 'BOT_MEMBER_UNCACHED', reason: 'Bot membership could not be resolved in this server.' };
      }
      return { ok: true, indeterminate: true, status: 'BOT_MEMBER_UNCACHED' };
    }

    let perms = channel.permissionsFor?.(botMember);
    // For threads, fallback to parent channel permissions if thread-specific permissions are not available
    if (!perms && channel.isThread?.() && channel.parent) {
      perms = channel.parent.permissionsFor?.(botMember);
    }

    if (!perms) {
      if (options.failClosed) {
        return { ok: false, indeterminate: true, status: 'PERMISSIONS_UNDETERMINED', reason: `Could not verify bot permissions for channel #${channel.name || channel.id}.` };
      }
      return { ok: true, indeterminate: true, status: 'PERMISSIONS_UNDETERMINED' };
    }

    for (const perm of requiredPermissions) {
      if (!perms.has(perm)) {
        return { ok: false, missing: perm, status: 'PERMISSION_DENIED', reason: `Bot is missing required permissions in channel #${channel.name || 'current'}.` };
      }
    }
  } catch (err) {
    console.warn(`[commandAccess] canBotExecuteInChannel error for #${channel.name || channel.id}:`, err.message);
    if (options.failClosed) {
      return { ok: false, indeterminate: true, status: 'ERROR', reason: `Permission verification failed: ${err.message}` };
    }
    return { ok: true, indeterminate: true, status: 'ERROR' };
  }

  return { ok: true, status: 'AUTHORIZED' };
}
