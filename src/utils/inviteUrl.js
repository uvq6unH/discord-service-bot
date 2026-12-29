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
