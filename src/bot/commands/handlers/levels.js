import { AttachmentBuilder, EmbedBuilder } from 'discord.js';
import { resolveMentionedUser } from '../../embeds.js';
import { calculateLevelProgress, renderRankCardBuffer } from '../../rankCard.js';

/** @returns {Promise<unknown>|undefined} */
export async function handleLevels(ctx) {
  const {
    client, config, command, source, args, isInteraction, guild, user,
    reply
  } = ctx;
  if (!['rank', 'leaderboard'].includes(command.type)) return;

  if (command.type === 'rank') {
    if (!config.levelsEnabled) {
      return reply(isInteraction ? { content: 'Levels are disabled.', ephemeral: true } : 'Levels are disabled.');
    }
    const targetUser = isInteraction ? source.options.getUser('target') ?? user : null;
    const target = targetUser
      ? {
          user: targetUser,
          member: guild.members?.fetch ? await Promise.resolve(guild.members.fetch(targetUser.id)).catch(() => null) : null
        }
      : await resolveMentionedUser(client, guild, args, user);

    const rank = await client.stateStore.getRank(guild.id, target.user.id, config.xpBase, config.xpExponent);
    const progress = calculateLevelProgress(rank.xp, config.xpBase, config.xpExponent);

    let rankPosition = null;
    if (typeof client.stateStore.getLeaderboard === 'function') {
      const board = await client.stateStore.getLeaderboard(guild.id, 100, config.xpBase, config.xpExponent).catch(() => []);
      const idx = Array.isArray(board) ? board.findIndex((e) => e.userId === target.user.id) : -1;
      if (idx !== -1) rankPosition = idx + 1;
    }

    const avatarUrl = typeof target.user.displayAvatarURL === 'function'
      ? target.user.displayAvatarURL({ extension: 'png', size: 256 })
      : null;

    const embed = new EmbedBuilder()
      .setTitle(`${target.user.username}'s rank`)
      .addFields(
        { name: 'Level', value: String(progress.level), inline: true },
        { name: 'XP', value: String(progress.xp), inline: true },
        { name: 'Tiến độ', value: `${progress.intoLevelXp} / ${progress.neededXp} XP (${Math.round(progress.percent * 100)}%)`, inline: true }
      )
      .setColor(0x2864d8);

    try {
      const pngBuffer = await renderRankCardBuffer({
        username: target.member?.displayName || target.user.username,
        avatarUrl,
        xp: progress.xp,
        rankPosition,
        xpBase: config.xpBase,
        xpExponent: config.xpExponent,
      });
      const attachment = new AttachmentBuilder(pngBuffer, { name: 'rank-card.png' });
      embed.setImage('attachment://rank-card.png');
      return reply({ embeds: [embed], files: [attachment] });
    } catch {
      return reply({ embeds: [embed] });
    }
  }

  if (command.type === 'leaderboard') {
    if (!config.levelsEnabled) {
      return reply(isInteraction ? { content: 'Levels are disabled.', ephemeral: true } : 'Levels are disabled.');
    }
    const top = await client.stateStore.getLeaderboard(guild.id, 10, config.xpBase, config.xpExponent);
    const description = top.length
      ? top.map((entry, index) => `${index + 1}. <@${entry.userId}> - level ${entry.level}, ${entry.xp} XP`).join('\n')
      : 'No XP yet.';
    return reply({ embeds: [new EmbedBuilder().setTitle('Leaderboard').setDescription(description).setColor(0x2864d8)] });
  }
}
