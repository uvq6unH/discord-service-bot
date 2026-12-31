import { PermissionFlagsBits } from 'discord.js';

export const BOT_INVITE_PERMISSION_FLAGS = Object.freeze([
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.SendMessagesInThreads,
  PermissionFlagsBits.EmbedLinks,
  PermissionFlagsBits.AttachFiles,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.AddReactions,
  PermissionFlagsBits.UseExternalEmojis,
  PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.ModerateMembers,
  PermissionFlagsBits.Connect,
  PermissionFlagsBits.Speak,
  PermissionFlagsBits.MoveMembers,
]);

export const BOT_INVITE_PERMISSIONS = BOT_INVITE_PERMISSION_FLAGS.reduce(
  (mask, flag) => mask | flag,
  0n
);

export function buildBotInviteUrl({ clientId, guildId } = {}) {
  const cleanClientId = String(clientId ?? '').trim();
  if (!cleanClientId) return null;

  const params = new URLSearchParams({
    client_id: cleanClientId,
    permissions: BOT_INVITE_PERMISSIONS.toString(),
    integration_type: '0',
    scope: 'bot applications.commands',
  });

  const cleanGuildId = String(guildId ?? '').trim();
  if (cleanGuildId) {
    params.set('guild_id', cleanGuildId);
  }

  return `https://discord.com/oauth2/authorize?${params}`;
}

/**
 * Inspect Discord application Guild Install parameters (supports both discord.js camelCase
 * and raw REST snake_case payloads) to warn early if the `bot` scope or permissions are missing.
 */
export function checkApplicationInstallConfig(app) {
  const warnings = [];
  if (!app || typeof app !== 'object') {
    return {
      ok: true,
      missingBotScope: false,
      missingCommandsScope: false,
      zeroPermissions: false,
      scopes: [],
      permissions: null,
      warnings,
    };
  }

  const integrationTypes = app.integrationTypesConfig ?? app.integration_types_config ?? null;
  const guildCfg = integrationTypes?.['0'] ?? integrationTypes?.[0] ?? null;
  const guildParams = guildCfg?.oauth2InstallParams
    ?? guildCfg?.oauth2_install_params
    ?? app.installParams
    ?? app.install_params
    ?? null;

  if (!guildParams) {
    return {
      ok: true,
      missingBotScope: false,
      missingCommandsScope: false,
      zeroPermissions: false,
      scopes: [],
      permissions: null,
      warnings,
    };
  }

  const rawScopes = Array.isArray(guildParams.scopes) ? guildParams.scopes : [];
  const scopes = rawScopes.map((s) => String(s).trim().toLowerCase()).filter(Boolean);
  const scopeSet = new Set(scopes);

  const rawPerms = guildParams.permissions?.bitfield ?? guildParams.permissions ?? '0';
  let permBitfield = 0n;
  try {
    permBitfield = BigInt(String(rawPerms).trim() || '0');
  } catch {
    permBitfield = 0n;
  }

  const missingBotScope = !scopeSet.has('bot');
  const missingCommandsScope = !scopeSet.has('applications.commands');
  const zeroPermissions = permBitfield === 0n;

  if (missingBotScope) {
    warnings.push('Guild Install is missing the "bot" scope — adding the app to a server will not invite the bot user.');
  }
  if (missingCommandsScope) {
    warnings.push('Guild Install is missing the "applications.commands" scope — slash commands may not register on install.');
  }
  if (zeroPermissions) {
    warnings.push(`Guild Install permissions are 0 — expected ${BOT_INVITE_PERMISSIONS.toString()}.`);
  }

  return {
    ok: !missingBotScope && !missingCommandsScope && !zeroPermissions,
    missingBotScope,
    missingCommandsScope,
    zeroPermissions,
    scopes,
    permissions: permBitfield.toString(),
    warnings,
  };
}
