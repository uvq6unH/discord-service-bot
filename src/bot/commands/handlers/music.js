// ── Music Command Handler (Lavalink v4 backend) ────────────────────────────────
// Handles: play/p, skip/s, stop, pause, resume/r, queue/q, np, loop, volume/vol
//
// Requires lavalink.js to have been initialised (initLavalink called in bot.js).

import { EmbedBuilder } from 'discord.js';
import { memberCanUseCommand } from '../../../commandAccess.js';
import {
  getLavalinkManager,
  resolveLavalinkMode,
  ensureLavalinkNodes,
  selectBestLavalinkNode,
  buildLavalinkQuery,
  sourceLabel,
  fmt,
  buildMusicControlRow,
} from '../../music/lavalink.js';
import {
  withVoice247Lock,
  canManageVoice247,
  validateVoice247Channel,
  prepareVoiceHandoffForLavalink,
  destroyPlayerPreserving247,
  syncGuildVoice247,
  getCachedVoiceSession,
  attachLavalinkPlayerInPlace,
} from '../../music/voice247.js';

// ── Limits ────────────────────────────────────────────────────────────────────

export const MAX_PLAYLIST_TRACKS = 50;
export const MAX_QUEUE_TRACKS = 200;

// ── Embed builder ─────────────────────────────────────────────────────────────

export function buildMusicStatusEmbed(player, targetTrack, title, color, extra = {}) {
  const currentTrack = player?.queue?.current ?? targetTrack;
  const info = currentTrack?.info ?? targetTrack?.info ?? {};
  const durationMs = info.duration ?? info.length ?? currentTrack?.duration ?? targetTrack?.duration;
  
  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(title);

  const pos = player?.position ?? 0;
  const len = durationMs ?? 0;

  if (extra.showProgress && len > 0) {
    const barLen = 20;
    const filled = Math.round((pos / len) * barLen);
    const bar = '█'.repeat(Math.max(0, Math.min(barLen, filled))) + '░'.repeat(Math.max(0, barLen - Math.min(barLen, filled)));
    const progress = `\`${fmt(pos)} ${bar} ${fmt(len)}\``;
    embed.setDescription(`**[${info.title ?? 'Unknown Track'}](${info.uri ?? ''})**\n${progress}`);
  } else {
    embed.setDescription(`**[${info.title ?? 'Unknown Track'}](${info.uri ?? ''})**`);
  }

  embed.addFields(
    { name: '⏱️ Duration',    value: info.isStream ? '🔴 Live' : fmt(durationMs), inline: true },
    { name: '🌐 Source',      value: sourceLabel(currentTrack ?? targetTrack), inline: true },
    { name: '👤 Requested by', value: `<@${currentTrack?.requester?.id ?? targetTrack?.requester?.id ?? info.requester ?? '?'}>`, inline: true }
  );

  if (extra.playlistName) {
    embed.addFields({ name: '📜 Playlist', value: `"${extra.playlistName}"`, inline: false });
  }

  // Render upcoming queue items if available
  const upcoming = player?.queue?.tracks ?? [];
  if (upcoming.length > 0) {
    const queueList = upcoming.slice(0, 4).map((t, idx) => {
      const tInfo = t.info ?? {};
      const dur = fmt(tInfo.duration ?? tInfo.length ?? t.duration);
      const reqId = t.requester?.id ?? tInfo.requester;
      const reqStr = reqId ? `<@${reqId}>` : '';
      return `\`${idx + 1}.\` **[${tInfo.title ?? 'Unknown'}](${tInfo.uri ?? ''})** \`${dur}\` ${reqStr}`;
    }).join('\n');

    const remaining = upcoming.length - 4;
    const moreText = remaining > 0 ? `\n*... và **${remaining}** bài nữa trong hàng chờ*` : '';

    embed.addFields({
      name: `📋 Hàng chờ tiếp theo (${upcoming.length} bài)`,
      value: queueList + moreText,
      inline: false
    });
  }

  if (info.artworkUrl) embed.setThumbnail(info.artworkUrl);
  if (extra.footer)    embed.setFooter({ text: extra.footer });
  return embed;
}

function checkSameVoiceChannel(message, player) {
  const memberVoiceId = message.member?.voice?.channel?.id ?? message.member?.voice?.channelId ?? null;
  const botVoiceId = player?.voiceChannelId ?? message.guild?.members?.me?.voice?.channelId ?? null;
  if (!memberVoiceId || (botVoiceId && memberVoiceId !== botVoiceId)) {
    return '❌ Bạn cần ở trong cùng **Voice Channel** với Bot để điều khiển nhạc!';
  }
  return null;
}

// ── Main export ───────────────────────────────────────────────────────────────

export async function handleMusicCommand({ message, subcommand, args, config, configStore = null, redis = null }) {
  const guildId     = message.guild.id;
  const musicPrefix = config.musicPrefix || 'hb';
  const manager     = getLavalinkManager();
  const effectiveConfigStore = configStore ?? message.client?.configStore ?? null;
  const effectiveRedis = redis ?? message.client?.redis ?? null;
  const disabledSet = new Set(
    (config?.disabledCommands ?? []).map((c) => String(c).trim().toLowerCase()).filter(Boolean)
  );
  const subLower = String(subcommand ?? '').trim().toLowerCase();

  if (subLower && disabledSet.has(subLower)) {
    return message.reply('❌ Lệnh này đã bị vô hiệu hóa.');
  }

  if (subLower === 'setup' || subLower === 'voice') {
    if (subLower === 'voice' && config.tempVcEnabled === false) {
      return message.reply('❌ VoiceMaster đang bị tắt trên server này.');
    }
    const matchedCmd = config.commands?.find((item) => item.name === subLower || item.type === subLower);
    if (matchedCmd && !matchedCmd.enabled) {
      return message.reply('❌ Lệnh này đã bị vô hiệu hóa.');
    }
    if (matchedCmd && !memberCanUseCommand(message.member, matchedCmd)) {
      return message.reply('❌ Bạn không có quyền sử dụng lệnh này.');
    }
    const { handleVoiceControl } = await import('./tempVcSetup.js');
    return handleVoiceControl({
      client: message.client,
      command: { name: subLower, type: subLower },
      reply: (p) => message.reply(p),
      args: args ? args.split(/\s+/) : [],
      guild: message.guild,
      actorMember: message.member,
      configStore: message.client.configStore
    });
  }

  if (config.musicEnabled === false) {
    return message.reply('❌ Hệ thống nhạc đang bị tắt trên server này.');
  }

  const musicCommands = config.music?.commands ?? [];
  const cmd = musicCommands.find(c => {
    // Check custom name
    if (c.name === subLower) return true;
    // Check default aliases/names
    if (c.type === 'musicplay' && (subLower === 'play' || subLower === 'p')) return true;
    if (c.type === 'musicskip' && (subLower === 'skip' || subLower === 's')) return true;
    if (c.type === 'musicstop' && subLower === 'stop') return true;
    if (c.type === 'musicpause' && subLower === 'pause') return true;
    if (c.type === 'musicresume' && (subLower === 'resume' || subLower === 'r')) return true;
    if (c.type === 'musicloop' && (subLower === 'loop' || subLower === 'l')) return true;
    if (c.type === 'musicqueue' && (subLower === 'queue' || subLower === 'q')) return true;
    if (c.type === 'musicnp' && (subLower === 'np' || subLower === 'nowplaying')) return true;
    if (c.type === 'musicvolume' && (subLower === 'volume' || subLower === 'vol')) return true;
    if (c.type === 'musicremove' && (subLower === 'remove' || subLower === 'rm' || subLower === 'delete')) return true;
    if (c.type === 'musicautoplay' && (subLower === 'autoplay' || subLower === 'radio' || subLower === 'ap')) return true;
    if (c.type === 'music247' && (subLower === '247' || subLower === '24/7' || subLower === 'stay')) return true;
    return false;
  });

  if (cmd) {
    const cmdNameLower = cmd.name ? String(cmd.name).trim().toLowerCase() : '';
    const cmdTypeLower = cmd.type ? String(cmd.type).trim().toLowerCase() : '';
    if (!cmd.enabled || (cmdNameLower && disabledSet.has(cmdNameLower)) || (cmdTypeLower && disabledSet.has(cmdTypeLower))) {
      return message.reply('❌ Lệnh này đã bị vô hiệu hóa.');
    }
    if (!memberCanUseCommand(message.member, cmd)) {
      return message.reply('❌ Bạn không có quyền sử dụng lệnh này.');
    }
  } else {
    if (subLower && subLower !== 'help') {
      return message.reply(`❌ Lệnh không hợp lệ. Gõ \`${musicPrefix}\` hoặc \`${musicPrefix} help\` để xem hướng dẫn.`);
    }
  }

  // Lavalink not yet connected — give friendly error instead of crash
  // ── 247 (start / stop / status) — works even when Lavalink has 0 connected nodes ──
  if (cmd?.type === 'music247') {
    const tokens = String(args ?? '').trim().split(/\s+/).filter(Boolean);
    const action = (tokens[0] || 'status').toLowerCase();
    const channelArg = tokens[1] ? tokens[1].replace(/[<#>]/g, '').trim() : '';

    if (!canManageVoice247(message.member, message.guild)) {
      return message.reply('❌ Bạn cần quyền **Manage Server**, **Administrator** hoặc là **Chủ server** để dùng lệnh 24/7.');
    }

    if (!effectiveConfigStore) {
      return message.reply('❌ Không thể lưu cấu hình 24/7 (ConfigStore chưa sẵn sàng).');
    }

    if (action === 'status' || action === 'info') {
      const freshCfg = await effectiveConfigStore.getGuildConfig(guildId, { fresh: true }).catch(() => config);
      const stayEnabled = Boolean(freshCfg?.music?.stay247Enabled);
      const stayChannelId = String(freshCfg?.music?.stay247ChannelId ?? '').trim();
      const botVoiceChId = message.guild?.members?.me?.voice?.channelId ?? null;
      if (!stayEnabled || !stayChannelId) {
        return message.reply(`ℹ️ Chế độ treo Voice 24/7 đang **TẮT**.\nDùng \`/247 start\` hoặc \`${musicPrefix} 247 start\` khi đang ở trong Voice Channel để bật.`);
      }
      const inTarget = botVoiceChId === stayChannelId;
      return message.reply(
        `✅ Chế độ treo Voice 24/7 đang **BẬT** tại <#${stayChannelId}>.\n` +
        `• Trạng thái hiện tại: ${inTarget ? '🟢 Đang treo trong kênh' : (botVoiceChId ? `🟡 Đang tạm ở <#${botVoiceChId}>` : '⚪ Chưa vào kênh')}`
      );
    }

    if (action === 'stop' || action === 'off' || action === 'disable') {
      const freshCfg = await effectiveConfigStore.getGuildConfig(guildId, { fresh: true }).catch(() => config);
      await effectiveConfigStore.updateGuildConfig(guildId, {
        music: {
          ...(freshCfg?.music ?? {}),
          stay247Enabled: false,
        },
      });
      await syncGuildVoice247(message.client, guildId, {
        configStore: effectiveConfigStore,
        redis: effectiveRedis,
        getPlayer: (id) => getLavalinkManager()?.getPlayer(id),
      });
      return message.reply('⏹️ Đã **TẮT** treo Voice 24/7 và rời kênh thoại (nếu không đang phát nhạc).');
    }

    if (action === 'start' || action === 'on' || action === 'enable') {
      const targetChannelId = channelArg || message.member?.voice?.channelId || '';
      if (!targetChannelId) {
        return message.reply(`❌ Hãy vào một **Voice Channel** trước hoặc truyền kênh: \`/247 start channel:#kênh\` / \`${musicPrefix} 247 start <channelId>\`.`);
      }
      const freshCfg = await effectiveConfigStore.getGuildConfig(guildId, { fresh: true }).catch(() => config);
      const validation = await validateVoice247Channel(message.guild, targetChannelId, {
        redis: effectiveRedis,
        requireSpeak: false,
        config: freshCfg,
      });
      if (!validation.ok) {
        return message.reply(`❌ ${validation.message}`);
      }
      await effectiveConfigStore.updateGuildConfig(guildId, {
        music: {
          ...(freshCfg?.music ?? {}),
          stay247Enabled: true,
          stay247ChannelId: validation.channel.id,
        },
      });
      const syncRes = await syncGuildVoice247(message.client, guildId, {
        configStore: effectiveConfigStore,
        redis: effectiveRedis,
        getPlayer: (id) => getLavalinkManager()?.getPlayer(id),
      });
      if (syncRes.disabled) {
        return message.reply(`❌ Không thể treo tại <#${validation.channel.id}>: ${syncRes.message || syncRes.reason}`);
      }
      return message.reply(`✅ Đã **BẬT** treo Voice 24/7 tại <#${validation.channel.id}> (chế độ tiết kiệm: chỉ dùng Lavalink khi phát nhạc).`);
    }

    return message.reply(`❌ Hành động không hợp lệ. Dùng: \`/247 start [channel]\`, \`/247 stop\`, hoặc \`/247 status\`.`);
  }

  if (!manager) {
    return message.reply('⚠️ Hệ thống nhạc chưa sẵn sàng — Lavalink đang kết nối, thử lại sau vài giây.');
  }

  // ── play / p ──────────────────────────────────────────────────────────────
  if (cmd?.type === 'musicplay') {
    const input = args.trim();
    if (!input) {
      return message.reply(
        `❌ Thiếu link hoặc tên bài nhạc.\n📌 Ví dụ: \`${musicPrefix} play tên bài\` hoặc \`${musicPrefix} play https://soundcloud.com/...\``
      );
    }

    const voiceChannel = message.member?.voice?.channel;
    if (!voiceChannel) return message.reply('❌ Bạn cần vào một **Voice Channel** trước!');

    const stayEnabled = Boolean(config?.music?.stay247Enabled);
    const stayChannelId = String(config?.music?.stay247ChannelId ?? '').trim();
    if (stayEnabled && stayChannelId && voiceChannel.id !== stayChannelId && !canManageVoice247(message.member, message.guild)) {
      return message.reply(`❌ Bot đang khóa treo 24/7 ở kênh <#${stayChannelId}>. Vui lòng vào đúng kênh đó để dùng \`/play\`!`);
    }

    const existingPlayer = manager.getPlayer(guildId);
    const activeBotVcId = existingPlayer?.voiceChannelId ?? message.guild?.members?.me?.voice?.channelId ?? null;
    if (existingPlayer && (existingPlayer.connected || existingPlayer.playing || existingPlayer.paused) && activeBotVcId && activeBotVcId !== voiceChannel.id) {
      return message.reply('❌ Bot đang phát nhạc ở **Voice Channel** khác. Hãy vào cùng kênh thoại với Bot!');
    }

    // Check Lavalink node is actually connected; trigger on-demand discovery only when public discovery is allowed
    // manager.nodes là MiniMap (extends Map) — dùng .values() thay .filter()
    const lavalinkMode = resolveLavalinkMode();
    let allNodes = [...(manager.nodeManager?.nodes?.values() ?? [])];
    let hasConnected = allNodes.some(n => n.connected);
    if (!hasConnected && (lavalinkMode === 'auto_public' || lavalinkMode === 'hybrid')) {
      await ensureLavalinkNodes({ force: true }).catch(() => 0);
      allNodes = [...(manager.nodeManager?.nodes?.values() ?? [])];
      hasConnected = allNodes.some(n => n.connected);
    }
    if (!hasConnected) {
      if (lavalinkMode === 'disabled') {
        return message.reply('⚠️ Hệ thống nhạc hiện đang tắt (chưa cấu hình node Lavalink riêng và `LAVALINK_PUBLIC_FALLBACK=false`).');
      }
      if (lavalinkMode === 'private' || lavalinkMode === 'local') {
        return message.reply('⚠️ Máy chủ nhạc riêng (Lavalink) hiện không kết nối được. Vui lòng thử lại sau hoặc kiểm tra cấu hình node riêng.');
      }
      return message.reply('⚠️ Lavalink server chưa kết nối. Đang thử tìm & kết nối tự động — vui lòng thử lại sau 10 giây.');
    }

    const botMember = message.guild.members.me;
    const vcPerms = voiceChannel.permissionsFor(botMember);
    if (!vcPerms?.has(['ViewChannel', 'Connect', 'Speak'])) {
      return message.reply('❌ Bot không có quyền **View Channel**, **Connect** hoặc **Speak** trong kênh của bạn!');
    }
    if (voiceChannel.full && botMember?.voice?.channelId !== voiceChannel.id && !vcPerms?.has('MoveMembers')) {
      return message.reply('❌ Kênh Voice đã đầy người nên bot không thể vào!');
    }

    const loadingMsg = await message.reply('🔍 Đang tìm kiếm bài nhạc...').catch(() => null);

    try {
      // Serialize OP 4 -> Lavalink handoff per guild so concurrent /play calls never collide
      const player = await withVoice247Lock(guildId, async () => {
        const defaultVolume = Number.isFinite(Number(config.music?.defaultVolume))
          ? Math.max(0, Math.min(100, Number(config.music.defaultVolume)))
          : 70;
        let currentPlayer = manager.getPlayer(guildId);

        // Seamless attach: replay cached VOICE_STATE_UPDATE -> VOICE_SERVER_UPDATE
        // when bot is already seated in target channel so it never leaves on /play.
        const currentBotChId = message.guild?.members?.me?.voice?.channelId ?? null;
        if (!currentPlayer && currentBotChId === voiceChannel.id && getCachedVoiceSession(guildId, voiceChannel.id)) {
          let inPlacePlayer = null;
          try {
            const bestNode = selectBestLavalinkNode();
            inPlacePlayer = await manager.createPlayer({
              guildId,
              voiceChannelId: voiceChannel.id,
              textChannelId:  message.channel.id,
              selfDeaf:       true,
              volume:         defaultVolume,
              ...(bestNode ? { node: bestNode } : {}),
            });
            inPlacePlayer.set('textChannel', message.channel);
            const attached = await attachLavalinkPlayerInPlace(manager, inPlacePlayer, guildId, voiceChannel.id);
            if (attached.attached) {
              return inPlacePlayer;
            }
            await inPlacePlayer.destroy?.('attach_in_place_empty', false)?.catch?.(() => null);
          } catch (attachErr) {
            console.warn('[voice247] Seamless attach failed, falling back to reconnect:', attachErr?.message ?? attachErr);
            await inPlacePlayer?.destroy?.('attach_in_place_failed', false)?.catch?.(() => null);
          }
          currentPlayer = manager.getPlayer(guildId);
        }

        let handoff = null;
        const needsFreshConnect = !currentPlayer || !currentPlayer.connected || currentPlayer.voiceChannelId !== voiceChannel.id;

        if (needsFreshConnect) {
          handoff = await prepareVoiceHandoffForLavalink(message.guild, voiceChannel.id, {
            configStore: effectiveConfigStore,
            redis: effectiveRedis,
            existingPlayer: currentPlayer,
          });
        }

        try {
          if (!currentPlayer) {
            const bestNode = selectBestLavalinkNode();
            currentPlayer = await manager.createPlayer({
              guildId,
              voiceChannelId: voiceChannel.id,
              textChannelId:  message.channel.id,
              selfDeaf:       true,
              volume:         defaultVolume,
              ...(bestNode ? { node: bestNode } : {}),
            });
          } else if (currentPlayer.voiceChannelId !== voiceChannel.id) {
            currentPlayer.voiceChannelId = voiceChannel.id;
          }

          // Store textChannel ref for event callbacks
          currentPlayer.set('textChannel', message.channel);

          // Connect if not already connected
          const needsConnectCall = !currentPlayer.connected;
          if (needsConnectCall) {
            await currentPlayer.connect();
          }
          if (handoff) {
            if (handoff.leftFromOp4 || needsConnectCall) {
              await handoff.awaitConnect();
            } else {
              handoff.clearConnectGuard();
            }
          }
          return currentPlayer;
        } catch (connectErr) {
          if (handoff) {
            await handoff.restoreOnConnectFailure(currentPlayer).catch(() => null);
          }
          throw connectErr;
        }
      });

      // Resolve query — URL first, then ytsearch, fallback scsearch
      const { query, isUrl, searchTerm } = buildLavalinkQuery(input);

      let res;
      let ytFallbackNeeded = false;

      try {
        res = await player.search({ query }, message.author);
        if (
          !isUrl &&
          (res.loadType === 'empty' || res.loadType === 'error' || !res.tracks?.length)
        ) {
          ytFallbackNeeded = true;
        }
      } catch (err) {
        if (!isUrl) {
          console.warn(`[music] ytsearch failed or timed out for "${searchTerm}":`, err.message || err);
          ytFallbackNeeded = true;
        } else {
          throw err;
        }
      }

      if (ytFallbackNeeded) {
        console.log(`[music] Trying SoundCloud search fallback for "${searchTerm}"...`);
        try {
          res = await player.search({ query: `scsearch:${searchTerm}` }, message.author);
        } catch (scErr) {
          console.error(`[music] scsearch also failed for "${searchTerm}":`, scErr.message || scErr);
          throw new Error('Hết thời gian tìm kiếm trên cả YouTube và SoundCloud. Vui lòng thử lại sau.');
        }
      }

      if (!res || res.loadType === 'error') {
        throw new Error(res?.exception?.message ?? 'Lavalink search error');
      }
      if (res.loadType === 'empty' || !res.tracks?.length) {
        throw new Error('Không tìm thấy bài nhạc nào.');
      }

      const currentQueueSize = Array.isArray(player.queue?.tracks) ? player.queue.tracks.length : 0;
      const remainingSlots = Math.max(0, MAX_QUEUE_TRACKS - currentQueueSize);
      if (remainingSlots <= 0) {
        throw new Error(`Hàng chờ đã đạt giới hạn tối đa ${MAX_QUEUE_TRACKS} bài.`);
      }

      // Add track(s) to queue
      const wasPlaying = player.playing || player.paused;
      let addedCount = 0;
      let totalPlaylistTracks = 0;
      let truncationNotice = '';

      if (res.loadType === 'playlist') {
        // lavalink-client v2: all tracks (including playlist) are on res.tracks
        const playlistTracks = res.tracks ?? res.playlist?.tracks ?? [];
        totalPlaylistTracks = playlistTracks.length;
        const allowedCount = Math.min(totalPlaylistTracks, MAX_PLAYLIST_TRACKS, remainingSlots);
        const tracksToAdd = playlistTracks.slice(0, allowedCount);
        for (const track of tracksToAdd) {
          await player.queue.add(track);
        }
        addedCount = tracksToAdd.length;
        if (addedCount < totalPlaylistTracks) {
          truncationNotice = `⚠️ Đã cắt còn ${addedCount}/${totalPlaylistTracks} bài (giới hạn ${MAX_PLAYLIST_TRACKS} bài/playlist, ${MAX_QUEUE_TRACKS} bài/hàng chờ).`;
        }
      } else {
        await player.queue.add(res.tracks[0]);
        addedCount = 1;
      }

      // Start playback if not already running
      if (!wasPlaying) await player.play();

      const firstTrack = res.loadType === 'playlist'
        ? (res.tracks ?? res.playlist?.tracks ?? [])[0]
        : res.tracks[0];

      const isNowPlaying = !wasPlaying;
      let embedTitle, embedColor;

      if (res.loadType === 'playlist') {
        embedTitle = addedCount < totalPlaylistTracks
          ? `✅ Đã thêm playlist (${addedCount}/${totalPlaylistTracks} bài)`
          : `✅ Đã thêm playlist (${addedCount} bài)`;
        embedColor = 0x57F287;
      } else {
        embedTitle = isNowPlaying ? '🎵 Now Playing' : '✅ Đã thêm vào hàng nhạc';
        embedColor = isNowPlaying ? 0x5865F2 : 0x57F287;
      }

      const ytFallback = !isUrl &&
        ytFallbackNeeded &&
        res.tracks[0]?.info?.sourceName === 'soundcloud';

      const extraOptions = {};
      if (res.loadType === 'playlist') {
        extraOptions.playlistName = res.playlist?.name ?? res.playlistInfo?.name ?? 'Unknown';
      }
      const footerParts = [];
      if (ytFallback) {
        footerParts.push('⚠️ YouTube không có kết quả — đã tìm qua SoundCloud');
      }
      if (truncationNotice) {
        footerParts.push(truncationNotice);
      }
      if (footerParts.length > 0) {
        extraOptions.footer = footerParts.join(' • ');
      }

      const embed = buildMusicStatusEmbed(player, firstTrack, embedTitle, embedColor, extraOptions);

      const components = [buildMusicControlRow(player)];
      return loadingMsg
        ? loadingMsg.edit({ content: '', embeds: [embed], components })
        : message.reply({ embeds: [embed], components });

    } catch (err) {
      console.error('[music] play error:', err.message);
      const errMsg = `❌ ${err.message}`;
      return loadingMsg
        ? loadingMsg.edit(errMsg)
        : message.reply(errMsg);
    }
  }

  // ── Helper: get active player ─────────────────────────────────────────────
  const player = manager.getPlayer(guildId);

  // ── skip / s ──────────────────────────────────────────────────────────────
  if (cmd?.type === 'musicskip') {
    if (!player || (!player.playing && !player.paused)) return message.reply('❌ Không có bài nhạc nào đang phát!');
    const vcErr = checkSameVoiceChannel(message, player);
    if (vcErr) return message.reply(vcErr);
    await player.skip();
    return message.reply('⏭️ Đã bỏ qua bài hiện tại.');
  }

  // ── stop ──────────────────────────────────────────────────────────────────
  if (cmd?.type === 'musicstop') {
    if (!player) return message.reply('❌ Bot đang không phát nhạc!');
    const vcErr = checkSameVoiceChannel(message, player);
    if (vcErr) return message.reply(vcErr);
    const stopRes = await destroyPlayerPreserving247(message.client, player, {
      guildId,
      configStore: effectiveConfigStore,
      redis: effectiveRedis,
      reason: 'stop_command',
    });
    if (stopRes.returnedTo247) {
      return message.reply(`⏹️ Đã dừng phát nhạc. Bot vẫn tiếp tục treo 24/7 tại <#${stopRes.channelId}>.`);
    }
    return message.reply('⏹️ Đã dừng phát nhạc và rời Voice Channel.');
  }

  // ── pause ─────────────────────────────────────────────────────────────────
  if (cmd?.type === 'musicpause') {
    if (!player)          return message.reply('❌ Không có bài nhạc nào đang phát!');
    const vcErr = checkSameVoiceChannel(message, player);
    if (vcErr) return message.reply(vcErr);
    if (player.paused)    return message.reply('⏸️ Đã tạm dừng rồi.');
    if (typeof player.pause === 'function') {
      await player.pause();
    } else {
      await player.pause(true);
    }
    return message.reply('⏸️ Đã tạm dừng.');
  }

  // ── resume / r ────────────────────────────────────────────────────────────
  if (cmd?.type === 'musicresume') {
    if (!player)          return message.reply('❌ Không có hàng nhạc nào!');
    const vcErr = checkSameVoiceChannel(message, player);
    if (vcErr) return message.reply(vcErr);
    if (!player.paused)   return message.reply('▶️ Đang phát rồi!');
    if (typeof player.resume === 'function') {
      await player.resume();
    } else {
      await player.pause(false);
    }
    return message.reply('▶️ Đã tiếp tục phát.');
  }

  // ── loop / l ──────────────────────────────────────────────────────────────
  if (cmd?.type === 'musicloop') {
    if (!player) return message.reply('❌ Không có hàng nhạc nào!');
    const vcErr = checkSameVoiceChannel(message, player);
    if (vcErr) return message.reply(vcErr);
    // Cycle: off → track → queue → off
    const modes = ['off', 'track', 'queue'];
    const current = player.repeatMode ?? 'off';
    const next = modes[(modes.indexOf(current) + 1) % modes.length];
    await player.setRepeatMode(next);
    const label = { off: '❌ TẮT', track: '🔂 Lặp bài', queue: '🔁 Lặp hàng' }[next];
    return message.reply(`Loop: **${label}**`);
  }

  // ── queue / q ─────────────────────────────────────────────────────────────
  if (cmd?.type === 'musicqueue') {
    const current  = player?.queue?.current;
    const upcoming = player?.queue?.tracks ?? [];

    if (!current && !upcoming.length) {
      return message.reply('📭 Hàng nhạc trống!');
    }

    const lines = [];
    if (current) {
      const i = current.info;
      lines.push(`▶️ **Đang phát:** [${i.title}](${i.uri}) \`${fmt(i.duration ?? i.length)}\` — <@${current.requester?.id ?? '?'}>`);
    }
    if (upcoming.length) {
      lines.push('');
      lines.push('**Hàng chờ:**');
      upcoming.slice(0, 10).forEach((t, idx) => {
        lines.push(`\`${idx + 1}.\` [${t.info.title}](${t.info.uri}) \`${fmt(t.info.duration ?? t.info.length)}\` — <@${t.requester?.id ?? '?'}>`);
      });
      if (upcoming.length > 10) lines.push(`*... và **${upcoming.length - 10}** bài nữa*`);
    }

    const embed = new EmbedBuilder()
      .setColor(0x5865F2)
      .setTitle('🎶 Hàng nhạc')
      .setDescription(lines.join('\n') || '*(trống)*')
      .setFooter({ text: `${(upcoming.length + (current ? 1 : 0))} bài tổng cộng` });

    return message.reply({ embeds: [embed] });
  }

  // ── np / nowplaying ───────────────────────────────────────────────────────
  if (cmd?.type === 'musicnp') {
    const current = player?.queue?.current;
    if (!current) return message.reply('❌ Không có bài nhạc nào đang phát!');

    const embed = buildMusicStatusEmbed(player, current, '🎵 Now Playing', 0x5865F2, { showProgress: true });
    return message.reply({ embeds: [embed], components: [buildMusicControlRow(player)] });
  }

  // ── volume / vol ──────────────────────────────────────────────────────────
  if (cmd?.type === 'musicvolume') {
    if (!player) return message.reply('❌ Không có hàng nhạc nào!');
    const vcErr = checkSameVoiceChannel(message, player);
    if (vcErr) return message.reply(vcErr);
    const vol = parseInt(args, 10);
    if (isNaN(vol) || vol < 0 || vol > 200) return message.reply('❌ Volume phải từ **0–200**');
    await player.setVolume(vol);
    return message.reply(`🔊 Volume: **${vol}%**`);
  }

  // ── remove ────────────────────────────────────────────────────────────────
  if (cmd?.type === 'musicremove') {
    if (!player) return message.reply('❌ Không có hàng nhạc nào!');
    const vcErr = checkSameVoiceChannel(message, player);
    if (vcErr) return message.reply(vcErr);
    const upcoming = player.queue.tracks ?? [];
    if (!upcoming.length) return message.reply('📭 Hàng chờ hiện tại đang trống!');

    const indexStr = args.trim();
    if (!indexStr) {
      return message.reply(`❌ Vui lòng cung cấp số thứ tự bài hát cần xóa.\n📌 Ví dụ: \`${musicPrefix} remove 3\``);
    }

    const index = parseInt(indexStr, 10);
    if (isNaN(index) || index < 1 || index > upcoming.length) {
      return message.reply(`❌ Số thứ tự không hợp lệ. Vui lòng nhập từ **1** đến **${upcoming.length}**.`);
    }

    const removedTrack = upcoming[index - 1];
    await player.queue.remove(index - 1);

    return message.reply(`🗑️ Đã xóa bài **${removedTrack.info.title}** khỏi hàng chờ.`);
  }

  // ── autoplay ──────────────────────────────────────────────────────────────
  if (cmd?.type === 'musicautoplay') {
    if (!player) return message.reply('❌ Bot đang không ở trong Voice Channel!');
    const vcErr = checkSameVoiceChannel(message, player);
    if (vcErr) return message.reply(vcErr);
    const nextState = !(player.get('autoplay') ?? false);
    player.set('autoplay', nextState);
    return message.reply(
      nextState
        ? '📻 Đã BẬT chế độ **Tự động phát nhạc liên quan (Radio Mode)**.'
        : '📻 Đã TẮT chế độ **Tự động phát nhạc liên quan (Radio Mode)**.'
    );
  }

  // ── help (fallback) ───────────────────────────────────────────────────────
  const playCmd   = musicCommands.find(c => c.type === 'musicplay');
  const skipCmd   = musicCommands.find(c => c.type === 'musicskip');
  const stopCmd   = musicCommands.find(c => c.type === 'musicstop');
  const pauseCmd  = musicCommands.find(c => c.type === 'musicpause');
  const resumeCmd = musicCommands.find(c => c.type === 'musicresume');
  const loopCmd   = musicCommands.find(c => c.type === 'musicloop');
  const queueCmd  = musicCommands.find(c => c.type === 'musicqueue');
  const npCmd     = musicCommands.find(c => c.type === 'musicnp');
  const volumeCmd = musicCommands.find(c => c.type === 'musicvolume');
  const removeCmd = musicCommands.find(c => c.type === 'musicremove');
  const autoplayCmd = musicCommands.find(c => c.type === 'musicautoplay');

  const p = musicPrefix;
  const embed = new EmbedBuilder()
    .setColor(0x5865F2)
    .setTitle('🎵 Music Commands')
    .setDescription(
      `**Music prefix:** \`${p}\`\n\n` +
      `Hỗ trợ: YouTube, SoundCloud, Spotify\\*, Apple Music\\*, URL trực tiếp\n` +
      `\\* *Lấy metadata Spotify/Apple → phát audio YouTube*`
    )
    .addFields(
      { name: `\`${p} ${playCmd?.name || 'play'} <link hoặc tên>\``, value: playCmd?.description || 'Phát nhạc — YT / SC / Spotify / URL' },
      { name: `\`${p} ${skipCmd?.name || 'skip'}\` / \`${p} s\``,    value: skipCmd?.description || 'Bỏ qua bài hiện tại' },
      { name: `\`${p} ${stopCmd?.name || 'stop'}\``,                  value: stopCmd?.description || 'Dừng phát và rời Voice Channel' },
      { name: `\`${p} ${pauseCmd?.name || 'pause'}\` / \`${p} ${resumeCmd?.name || 'resume'}\``, value: 'Tạm dừng / tiếp tục phát' },
      { name: `\`${p} ${queueCmd?.name || 'queue'}\` / \`${p} q\``,   value: queueCmd?.description || 'Xem danh sách hàng nhạc' },
      { name: `\`${p} ${npCmd?.name || 'np'}\``,                    value: npCmd?.description || 'Xem bài đang phát (+ progress bar)' },
      { name: `\`${p} ${loopCmd?.name || 'loop'}\``,                  value: loopCmd?.description || 'Cycle: TẮT → Lặp bài → Lặp hàng' },
      { name: `\`${p} ${volumeCmd?.name || 'volume'} <0–200>\``,        value: volumeCmd?.description || `Điều chỉnh âm lượng (mặc định ${config.music?.defaultVolume ?? 70}%)` },
      { name: `\`${p} ${removeCmd?.name || 'remove'} <số thứ tự>\``,   value: removeCmd?.description || 'Xóa bài hát khỏi hàng chờ bằng số thứ tự' },
      { name: `\`${p} ${autoplayCmd?.name || 'autoplay'}\``,            value: autoplayCmd?.description || 'Bật/tắt tự động phát nhạc liên quan (Radio Mode)' }
    );

  return message.reply({ embeds: [embed] });
}

const SLASH_SUBCOMMAND_BY_TYPE = {
  musicplay: 'play',
  musicskip: 'skip',
  musicstop: 'stop',
  musicqueue: 'queue',
  musicnp: 'np',
  musicpause: 'pause',
  musicresume: 'resume',
  musicvolume: 'volume',
  music247: '247',
};

/**
 * Adapter allowing built-in music slash commands (/play, /skip, /stop, /queue, /np, /pause, /resume, /volume)
 * to reuse the prefix handleMusicCommand pipeline cleanly.
 * @returns {Promise<unknown>|undefined}
 */
export async function handleMusicSlash(ctx) {
  const { command, source, isInteraction, guild, channel, actorMember, user, client, config, reply } = ctx;
  const subcommand = SLASH_SUBCOMMAND_BY_TYPE[command?.type];
  if (!subcommand) return;

  if (command.type === 'musicplay' && isInteraction && !source.deferred && !source.replied) {
    await source.deferReply();
  }

  let args = '';
  if (isInteraction && source.options) {
    if (command.type === 'musicplay') {
      args = String(source.options.getString('query') ?? '');
    } else if (command.type === 'musicvolume') {
      const level = source.options.getInteger('level');
      args = level !== null && level !== undefined ? String(level) : '';
    } else if (command.type === 'music247') {
      const sub = source.options.getSubcommand(false) || 'status';
      const targetCh = source.options.getChannel('channel');
      args = targetCh ? `${sub} ${targetCh.id}` : sub;
    }
  } else {
    args = String(ctx.args ?? '');
  }

  const adapter = {
    guild,
    channel,
    member: actorMember,
    author: user,
    client,
    reply: async (payload) => {
      const sent = await reply(payload);
      return {
        edit: async (nextPayload) => {
          if (isInteraction) {
            return source.editReply(typeof nextPayload === 'string' ? { content: nextPayload } : nextPayload);
          }
          return sent?.edit?.(nextPayload);
        }
      };
    }
  };

  return handleMusicCommand({
    message: adapter,
    subcommand,
    args,
    config,
    configStore: ctx.client?.configStore ?? null,
    redis: ctx.client?.redis ?? null,
  });
}
