import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder
} from 'discord.js';

// ── In-memory store for temp voice channels ──────────────────────────────────
const _tempChannels = new Map(); // channelId -> { ownerId, isLocked }
const _creatingUsers = new Set(); // `${guildId}:${userId}`
const _userCreateCooldown = new Map(); // `${guildId}:${userId}` -> timestamp
const _deletingChannels = new Set(); // channelId
const TEMP_VC_CREATE_COOLDOWN_MS = 3_000;

export async function isTempVoiceChannel(guildId, channelId, redis = null) {
  if (!channelId) return false;
  if (_tempChannels.has(channelId)) return true;
  if (redis && guildId && typeof redis.hexists === 'function') {
    try {
      const inRedis = await redis.hexists(`guild:${guildId}:temp_vcs`, channelId);
      if (inRedis === 1) return true;
    } catch {}
  }
  return false;
}

export async function cleanupDeletedTempChannel(guildId, channelId, redis = null) {
  if (!channelId) return;
  _tempChannels.delete(channelId);
  _deletingChannels.delete(channelId);
  if (redis && guildId && typeof redis.hdel === 'function') {
    await redis.hdel(`guild:${guildId}:temp_vcs`, channelId).catch(() => null);
  }
}

export async function getTempChannelOwner(guildId, channelId, redis = null) {
  const tracked = _tempChannels.get(channelId);
  if (tracked?.ownerId) return tracked.ownerId;
  if (redis && guildId && typeof redis.hget === 'function') {
    const ownerId = await redis.hget(`guild:${guildId}:temp_vcs`, channelId).catch(() => null);
    if (ownerId) return String(ownerId);
  }
  return null;
}

export async function setTempChannelOwner(guildId, channelId, ownerId, redis = null) {
  const existing = _tempChannels.get(channelId) || { isLocked: false };
  _tempChannels.set(channelId, { ...existing, ownerId });
  if (redis && guildId && typeof redis.hset === 'function') {
    await redis.hset(`guild:${guildId}:temp_vcs`, channelId, ownerId).catch(() => null);
  }
}

/**
 * Build the VoiceMaster Control Panel embed + components.
 * Sent into the text chat area of every newly created temp voice channel.
 */
export function buildControlPanel(channelId, ownerId) {
  const embed = new EmbedBuilder()
    .setTitle('⚙️ Temporary Channel Controls Interface')
    .setDescription(
      `Control your channel using the menus below\n` +
      `• Use the dropdowns to manage settings and permissions\n` +
      `• Alternatively use \`/voice\` commands\n` +
      `• Channel Owner: <@${ownerId}>`
    )
    .setColor(0x5865F2)
    .setFooter({ text: 'VoiceMaster Engine' });

  const settingsMenu = new StringSelectMenuBuilder()
    .setCustomId(`vm:settings:${channelId}:${ownerId}`)
    .setPlaceholder('Change channel settings')
    .addOptions(
      new StringSelectMenuOptionBuilder().setLabel('Lock Channel').setValue('lock').setDescription('Prevent new members from joining').setEmoji('🔒'),
      new StringSelectMenuOptionBuilder().setLabel('Unlock Channel').setValue('unlock').setDescription('Allow members to join').setEmoji('🔓'),
      new StringSelectMenuOptionBuilder().setLabel('Rename Channel').setValue('rename').setDescription('Change channel name').setEmoji('✏️'),
      new StringSelectMenuOptionBuilder().setLabel('User Limit').setValue('limit').setDescription('Set max user limit (0–99)').setEmoji('👥'),
      new StringSelectMenuOptionBuilder().setLabel('Bitrate Quality').setValue('bitrate').setDescription('Adjust channel audio bitrate').setEmoji('🔊'),
      new StringSelectMenuOptionBuilder().setLabel('Claim Ownership').setValue('claim').setDescription('Claim ownership if owner left').setEmoji('👑')
    );

  const permissionsMenu = new StringSelectMenuBuilder()
    .setCustomId(`vm:perms:${channelId}:${ownerId}`)
    .setPlaceholder('Change channel permissions')
    .addOptions(
      new StringSelectMenuOptionBuilder().setLabel('Permit Member').setValue('permit').setDescription('Grant a member access to locked channel').setEmoji('🟢'),
      new StringSelectMenuOptionBuilder().setLabel('Reject Member').setValue('reject').setDescription('Kick & ban a member from channel').setEmoji('🔴'),
      new StringSelectMenuOptionBuilder().setLabel('Kick Member').setValue('kick_member').setDescription('Disconnect a member from channel').setEmoji('🥾'),
      new StringSelectMenuOptionBuilder().setLabel('Hide Channel').setValue('hide').setDescription('Hide channel from everyone').setEmoji('👁️'),
      new StringSelectMenuOptionBuilder().setLabel('Unhide Channel').setValue('unhide').setDescription('Make channel visible to everyone').setEmoji('👁️‍🗨️')
    );

  const row1 = new ActionRowBuilder().addComponents(settingsMenu);
  const row2 = new ActionRowBuilder().addComponents(permissionsMenu);
  const dashboardUrl = String(process.env.DASHBOARD_URL || '').trim();
  const row3Buttons = [
    new ButtonBuilder()
      .setCustomId(`vm:refresh:${channelId}:${ownerId}`)
      .setLabel('Load Settings')
      .setEmoji('🔄')
      .setStyle(ButtonStyle.Primary)
  ];
  if (/^https?:\/\//i.test(dashboardUrl)) {
    row3Buttons.push(
      new ButtonBuilder()
        .setLabel('Dashboard')
        .setStyle(ButtonStyle.Link)
        .setURL(dashboardUrl)
    );
  }
  const row3 = new ActionRowBuilder().addComponents(...row3Buttons);

  return { embeds: [embed], components: [row1, row2, row3] };
}

/**
 * Core VoiceStateUpdate handler.
 * 1) User joins Master channel → create temp VC, move user in, post control panel.
 * 2) Temp VC becomes empty → auto-delete it.
 */
export async function handleVoiceStateUpdate(oldState, newState, configStore, redis) {
  const guild = newState.guild || oldState.guild;
  if (!guild) return;

  const config = await configStore.getGuildConfig(guild.id).catch(() => null);
  if (!config || !config.tempVcEnabled) return;

  const masterChannelId = config.tempVcMasterChannelId;
  if (!masterChannelId) return;

  // ── 1. User joined the Master "Join to Create" channel ───────────────────
  if (newState.channelId === masterChannelId && oldState.channelId !== masterChannelId) {
    const member = newState.member;
    if (!member) return;

    const createKey = `${guild.id}:${member.id}`;
    const lastCreated = _userCreateCooldown.get(createKey) ?? 0;
    if (_creatingUsers.has(createKey) || Date.now() - lastCreated < TEMP_VC_CREATE_COOLDOWN_MS) {
      return;
    }
    _creatingUsers.add(createKey);
    _userCreateCooldown.set(createKey, Date.now());
    if (_userCreateCooldown.size > 5_000) {
      const cutoff = Date.now() - TEMP_VC_CREATE_COOLDOWN_MS;
      for (const [k, ts] of _userCreateCooldown.entries()) {
        if (ts < cutoff) _userCreateCooldown.delete(k);
      }
    }

    let createdChannel = null;
    try {
      const masterChannel = newState.channel;
      const parentCategory = config.tempVcCategoryId || masterChannel?.parentId || undefined;
      const roomName = `🔊 ${member.displayName}'s Room`.slice(0, 90);

      // Ensure bot has MoveMembers permission on the Master channel
      const me = guild.members.me || await guild.members.fetchMe().catch(() => null);
      if (me && masterChannel) {
        const botPerms = masterChannel.permissionsFor(me);
        if (!botPerms?.has(PermissionFlagsBits.MoveMembers)) {
          console.warn(`[tempVoice] Bot missing MoveMembers on Master channel ${masterChannelId}, attempting to fix...`);
          await masterChannel.permissionOverwrites.edit(me.id, {
            Connect: true, Speak: true, MoveMembers: true, ManageChannels: true, ViewChannel: true
          }).catch((e) => console.error('[tempVoice] Cannot fix Master channel perms:', e.message));
        }
      }

      // Build permission overwrites for the new temp channel
      const overwrites = [
        {
          id: member.id,
          allow: [
            PermissionFlagsBits.Connect,
            PermissionFlagsBits.Speak,
            PermissionFlagsBits.ManageChannels,
            PermissionFlagsBits.MoveMembers,
            PermissionFlagsBits.ViewChannel,
          ],
        },
      ];
      if (me) {
        overwrites.push({
          id: me.id,
          allow: [
            PermissionFlagsBits.Connect,
            PermissionFlagsBits.Speak,
            PermissionFlagsBits.MoveMembers,
            PermissionFlagsBits.ManageChannels,
            PermissionFlagsBits.ViewChannel,
          ],
        });
      }

      // Create the temporary voice channel
      const tempChannel = await guild.channels.create({
        name: roomName,
        type: ChannelType.GuildVoice,
        parent: parentCategory,
        permissionOverwrites: overwrites,
      });
      createdChannel = tempChannel;

      // Track it
      _tempChannels.set(tempChannel.id, { ownerId: member.id, isLocked: false });
      if (redis) {
        await redis.hset(`guild:${guild.id}:temp_vcs`, tempChannel.id, member.id).catch(() => null);
      }

      // Move member into the new channel — re-fetch to ensure fresh voice state
      const freshMember = await guild.members.fetch(member.id).catch(() => member);
      let moved = false;
      if (freshMember.voice?.channelId) {
        try {
          await freshMember.voice.setChannel(tempChannel);
          moved = true;
          console.log(`[tempVoice] ✅ Moved ${freshMember.user.tag} → "${roomName}" (${tempChannel.id})`);
        } catch (moveErr) {
          console.error(`[tempVoice] ❌ setChannel failed for ${freshMember.user.tag}: ${moveErr.message} (code: ${moveErr.code})`);
          // Fallback: try via newState
          try {
            await newState.setChannel(tempChannel);
            moved = true;
            console.log(`[tempVoice] ✅ Fallback move worked for ${freshMember.user.tag}`);
          } catch (e2) {
            console.error(`[tempVoice] ❌ Fallback also failed: ${e2.message}`);
          }
        }
      } else {
        console.warn(`[tempVoice] ⚠️ ${member.user.tag} left voice before we could move them`);
      }

      if (!moved) {
        await cleanupDeletedTempChannel(guild.id, tempChannel.id, redis);
        await tempChannel.delete('Orphan temp voice channel cleanup').catch(() => null);
        return;
      }

      // Post the control panel into the channel's text chat
      const panel = buildControlPanel(tempChannel.id, member.id);
      await tempChannel.send(panel).catch(() => null);

      console.log(`[tempVoice] Created "${roomName}" (${tempChannel.id}) for ${member.user.tag}`);
    } catch (err) {
      if (createdChannel) {
        await cleanupDeletedTempChannel(guild.id, createdChannel.id, redis);
        await createdChannel.delete('Temp voice setup failed').catch(() => null);
      }
      console.error('[tempVoice] Error creating temp channel:', err.message, err.stack);
    } finally {
      _creatingUsers.delete(createKey);
    }
  }

  // ── 2. User left a channel — delete if temp channel is now empty ─────────
  const prevChannel = oldState.channel;
  if (prevChannel && prevChannel.id !== masterChannelId) {
    const isTempVc = await isTempVoiceChannel(guild.id, prevChannel.id, redis);
    const selfId = prevChannel.client?.user?.id ?? newState?.client?.user?.id ?? oldState?.client?.user?.id ?? null;
    const remainingMembers = selfId && typeof prevChannel.members?.filter === 'function'
      ? prevChannel.members.filter((m) => m.id !== selfId).size
      : prevChannel.members.size;

    if (isTempVc && remainingMembers === 0 && !_deletingChannels.has(prevChannel.id)) {
      _deletingChannels.add(prevChannel.id);
      const botInsideDeletedTemp = Boolean(selfId && prevChannel.members?.has?.(selfId));
      try {
        if (botInsideDeletedTemp) {
          const { expectVoiceTransition } = await import('./music/voice247.js');
          expectVoiceTransition(guild.id, {
            expectedFrom: prevChannel.id,
            expectedTo: null,
            reason: 'tempvc_deleted',
          });
        }
        await cleanupDeletedTempChannel(guild.id, prevChannel.id, redis);
        await prevChannel.delete('Temp voice channel is empty');
        console.log(`[tempVoice] Deleted empty temp channel (${prevChannel.id})`);
        if (botInsideDeletedTemp) {
          const { returnToVoice247AfterPlayerEnd } = await import('./music/voice247.js');
          const { getLavalinkManager } = await import('./music/lavalink.js');
          await returnToVoice247AfterPlayerEnd(prevChannel.client, guild.id, {
            configStore,
            redis,
            reason: 'tempvc_deleted_return',
            getPlayer: (id) => getLavalinkManager()?.getPlayer(id),
          }).catch(() => null);
        }
      } catch (err) {
        console.error('[tempVoice] Error deleting temp channel:', err.message);
      } finally {
        _deletingChannels.delete(prevChannel.id);
      }
    }
  }
}
