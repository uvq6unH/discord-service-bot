import { memberCanUseCommand, canBotExecuteInChannel } from '../../commandAccess.js';
import { PermissionFlagsBits } from 'discord.js';
import { AUTO_DEFER_COMMAND_TYPES, EPHEMERAL_AUTO_DEFER_COMMAND_TYPES } from '../constants.js';

export async function createCommandContext({ client, config, configStore, command, source, args }) {
  const isInteraction = 'isChatInputCommand' in source;
  const guild = source.guild;
  const channel = source.channel;
  const user = isInteraction ? source.user : source.author;
  const permissions = isInteraction ? source.memberPermissions : source.member?.permissions;

  let hasReplied = false;
  const reply = async (payload) => {
    hasReplied = true;
    if (isInteraction) {
      if (source.deferred && !source.replied) {
        if (typeof payload === 'string') return source.editReply(payload);
        const { ephemeral: _ephemeral, ...editablePayload } = payload;
        return source.editReply(editablePayload);
      }
      if (source.replied) return source.followUp(payload);
      return source.reply(payload);
    }
    return source.reply(payload);
  };

  const context = {
    channelId: channel.id,
    guildName: guild.name,
    userId: user.id,
    username: user.username
  };

  const actorMember = isInteraction ? source.member : source.member;
  if (!memberCanUseCommand(actorMember, command)) {
    const denied = isInteraction
      ? { content: 'You do not have permission to use this command.', ephemeral: true }
      : 'You do not have permission to use this command.';
    return { denied: true, deniedResult: reply(denied) };
  }

  // Verify bot channel permissions before command execution (fail-closed for prefix commands)
  const botCanExecute = canBotExecuteInChannel(channel, [
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ViewChannel
  ], { failClosed: !isInteraction });
  if (!botCanExecute.ok) {
    if (isInteraction) {
      return { denied: true, deniedResult: reply({ content: botCanExecute.reason, ephemeral: true }) };
    }
    return { denied: true, deniedResult: Promise.resolve() };
  }

  if (isInteraction && AUTO_DEFER_COMMAND_TYPES.has(command.type) && !source.deferred && !source.replied) {
    const isEphemeral = EPHEMERAL_AUTO_DEFER_COMMAND_TYPES.has(command.type);
    await source.deferReply(isEphemeral ? { ephemeral: true } : undefined);
  }

  return {
    denied: false,
    client, config, configStore, command, source, args, isInteraction, guild, channel, user, permissions,
    reply, context, actorMember,
    get replied() { return hasReplied; }
  };
}
