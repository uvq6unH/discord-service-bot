/**
 * eventQueueWorker.js — Real-time inter-process Redis event_queue consumer for the Bot service.
 *
 * Processes jobs dispatched by the Dashboard backend:
 *   sync_commands, sync_counters, create_counter_channels, delete_counter_channel,
 *   refresh_guild, purge_sessions, update_presence, update_bot_profile,
 *   esports_test_notify, post_selfrole_panel, setup_temp_vc, reset_temp_vc.
 */

import { ChannelType } from 'discord.js';
import { applyBotProfileUpdate } from './botProfile.js';
import { isBotOwnedChannel, unmarkBotOwnedChannel } from '../roleSafety.js';

export const EVENT_QUEUE_SLOW_POLL_MS = 60_000;
export const EVENT_QUEUE_FAST_POLL_MS = 2_000;

export function startEventQueueWorker(client, configStore, redis, deps = {}) {
  if (!redis) return null;

  const {
    writeGuildCache,
    writeGuildMetaCache,
    updatePresence,
  } = deps;

  const EVENT_QUEUE = 'event_queue';
  const MAX_RETRIES = 3;
  let isRunning = true;

  const processJob = async (job) => {
    if (!job || typeof job !== 'object') return;
    const type = job.type || 'sync_commands';
    const guildId = job.guildId;

    if (guildId && typeof configStore?.invalidate === 'function') {
      configStore.invalidate(guildId);
      import('./reminderWorker.js')
        .then((m) => m.notifyReminderScheduleChanged?.())
        .catch(() => null);
    }

    if (type === 'sync_commands') {
      if (!guildId) return;
      const config = await configStore.getGuildConfig(guildId).catch(() => null);
      if (!config) return;

      try {
        const result = await client.syncGuildCommands(guildId, config);
        redis.incr('stats:slash_sync_processed').catch(() => null);
        console.log(`[event-queue] Synced commands for ${guildId}:`, result);
      } catch (err) {
        const retries = job.retries || 0;
        if (retries < MAX_RETRIES) {
          await redis.rpush(EVENT_QUEUE, JSON.stringify({
            ...job,
            retries: retries + 1,
            lastError: err.message,
            retriedAt: new Date().toISOString(),
          }));
          console.warn(`[event-queue] Retry ${retries + 1}/${MAX_RETRIES} for ${guildId}: ${err.message}`);
        } else {
          console.error(`[event-queue] Giving up on ${guildId} after ${MAX_RETRIES} retries: ${err.message}`);
          redis.incr('stats:slash_sync_failed').catch(() => null);
        }
      }
    } else if (type === 'sync_counters' || type === 'create_counter_channels') {
      if (!guildId) return;
      const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
      if (guild) {
        const { syncGuildCounters } = await import('./services/countersEngine.js');
        const res = await syncGuildCounters(guild, configStore, redis);
        await writeGuildCache?.(guild, redis).catch(() => null);
        console.log(`[event-queue] Counters synced for guild ${guildId}: created=${res.created}, updated=${res.updated}, failed=${res.failed}`);
      } else {
        console.warn(`[event-queue] Could not fetch guild ${guildId} for counter sync`);
      }
    } else if (type === 'delete_counter_channel') {
      if (!guildId) return;
      const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
      if (guild) {
        const { deleteCounterChannel, cleanupEmptyCounterCategory } = await import('./services/countersEngine.js');
        if (job.channelId) {
          await deleteCounterChannel(guild, job.channelId, configStore);
        } else {
          await cleanupEmptyCounterCategory(guild, configStore);
        }
        await writeGuildMetaCache?.(guild, redis).catch(() => null);
      }
    } else if (type === 'refresh_guild') {
      if (!guildId) return;
      const guild = await client.guilds.fetch(guildId).catch(() => null);
      if (guild) {
        await writeGuildCache?.(guild, redis).catch(() => null);
        console.log(`[event-queue] Refreshed guild cache for ${guildId}`);
      }
    } else if (type === 'purge_sessions') {
      await client.stateStore?.purgeStaleGameSessions?.().catch(() => null);
      console.log('[event-queue] Purged stale game sessions');
    } else if (type === 'update_presence') {
      const [dbText, dbType, dbStreamUrl] = await redis.mget(
        'config:global:bot_status_text',
        'config:global:bot_status_type',
        'config:global:bot_status_stream_url'
      ).catch(() => [null, null, null]);
      if (dbText !== null) process.env.BOT_STATUS_TEXT = dbText;
      if (dbType !== null) process.env.BOT_STATUS_TYPE = dbType;
      if (dbStreamUrl !== null) process.env.BOT_STATUS_STREAM_URL = dbStreamUrl;
      updatePresence?.(client);
    } else if (type === 'update_bot_profile') {
      const jobId = String(job.jobId || '').trim();
      if (!jobId) return;
      const jobKey = `bot_profile_job:${jobId}`;
      const resultKey = `bot_profile_result:${jobId}`;
      try {
        const rawPayload = await redis.get(jobKey);
        await redis.del(jobKey).catch(() => null);
        if (!rawPayload) {
          throw new Error('Bot profile job payload expired or missing.');
        }
        const payload = typeof rawPayload === 'string' ? JSON.parse(rawPayload) : rawPayload;
        const result = await applyBotProfileUpdate(client, payload);
        await redis.set(resultKey, JSON.stringify({ status: 'ok', ...result }), 'EX', 120);
        console.log(`[event-queue] Bot profile updated (${result.scope}${result.guildId ? `:${result.guildId}` : ''}): ${result.appliedFields.join(', ')}`);
      } catch (err) {
        console.error('[event-queue] Bot profile update failed:', err.message);
        await redis.set(resultKey, JSON.stringify({ status: 'error', error: err.message }), 'EX', 120).catch(() => null);
      }
    } else if (type === 'esports_test_notify') {
      if (!guildId || !job.channelId) return;
      const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
      if (!guild) return;
      const channel = guild.channels.cache.get(job.channelId) || await guild.channels.fetch(job.channelId).catch(() => null);
      if (!channel || !channel.isTextBased()) return;

      const { EmbedBuilder } = await import('discord.js');
      const nowSec = Math.floor(Date.now() / 1000);
      const match1Time = `<t:${nowSec}:t>`;
      const match1Rel = `<t:${nowSec}:R>`;

      const embed1 = new EmbedBuilder()
        .setTitle('🇰🇷 LCK KOREA 2026 — TRẬN 1')
        .setDescription(
          `⚔️ **T1** 🆚 **Gen.G Esports**\n\n` +
          `⏰ **Thời gian:** ${match1Time} (${match1Rel})\n` +
          `🎮 **Thể thức:** \`BO3\` | 🔴 **TRỰC TIẾP**`
        )
        .setThumbnail('http://static.lolesports.com/leagues/lck-color-on-black.png')
        .setColor(0xFF4655);

      const embedResult = new EmbedBuilder()
        .setTitle('🏆 KẾT QUẢ THI ĐẤU — 🇰🇷 LCK KOREA')
        .setDescription(
          `### 🇰🇷 **T1** [ **2** ] 🆚 [ **1** ] **Gen.G Esports**\n\n` +
          `> 🏆 **CHIẾN THẮNG:** **T1**\n` +
          `> ⏰ **Thời gian:** ${match1Time}\n` +
          `> 🎮 **Thể thức:** \`BO3\` | 🏁 **KẾT THÚC**`
        )
        .setThumbnail('http://static.lolesports.com/leagues/lck-color-on-black.png')
        .setColor(0x00FF88)
        .setFooter({ text: 'Riot Games LoL Esports Pipeline • Real-time Test Result' })
        .setTimestamp();

      await channel.send({
        content: '🧪 **[TEST ESPORTS NOTIFICATION & MATCH RESULT]**',
        embeds: [embed1, embedResult],
      }).catch((err) => console.error('[esportsTest] Error sending test alert:', err.message));
    } else if (type === 'post_selfrole_panel') {
      if (!guildId || !job.panelId) return;
      const config = await configStore.getGuildConfig(guildId).catch(() => null);
      if (!config) return;
      const panels = config.selfRolePanels ?? [];
      const panel = panels.find((p) => p.id === job.panelId);
      if (!panel || !panel.channelId || !panel.roles || panel.roles.length === 0) return;

      const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
      if (!guild) return;
      const channel = guild.channels.cache.get(panel.channelId) || await guild.channels.fetch(panel.channelId).catch(() => null);
      if (!channel || !channel.isTextBased()) return;

      const { EmbedBuilder } = await import('discord.js');
      const colorInt = Number.parseInt((panel.color || '#5865F2').replace('#', ''), 16) || 0x5865F2;

      const rolesListText = (panel.roles ?? []).map((r) => {
        const emojiStr = r.emoji && r.emoji.trim() ? `${r.emoji.trim()} ` : '🔹 ';
        const roleMention = r.roleId ? `<@&${r.roleId}>` : r.label;
        const labelStr = r.label && r.label !== r.roleId ? `  •  \`${r.label.toUpperCase()}\`` : '';
        return `> ${emojiStr}┊ ${roleMention}${labelStr}`;
      }).join('\n');

      const divider = '✦ ───────────────────────────── ✦';

      const fullDescription = [
        panel.description ? `> 📜 *${panel.description}*` : '',
        '',
        divider,
        `### 📌 **DANH SÁCH ROLE & REACTION:**`,
        rolesListText || '> *Chưa cấu hình Role nào*',
        divider,
      ].filter(Boolean).join('\n');

      const embed = new EmbedBuilder()
        .setTitle(panel.title ? `🎮 ║ ${panel.title.toUpperCase()}` : '🎮 ║ SELF ROLE SELECTOR')
        .setDescription(fullDescription)
        .setColor(colorInt)
        .setFooter({
          text: '💡 Thả cảm xúc bên dưới để nhận Role • Gỡ cảm xúc để hủy Role',
          iconURL: guild?.iconURL({ size: 64 }) ?? undefined,
        })
        .setTimestamp();

      try {
        if (panel.thumbnailUrl) {
          embed.setThumbnail(panel.thumbnailUrl);
        }
        if (panel.imageUrl) {
          embed.setImage(panel.imageUrl);
        }
        const msg = await channel.send({ embeds: [embed] });
        if (panel.id && msg?.id) {
          const updatedPanels = panels.map((p) => (p.id === panel.id ? { ...p, messageId: msg.id } : p));
          await configStore.updateGuildConfig(guildId, { selfRolePanels: updatedPanels }).catch(() => null);
        }
        console.log(`[event-queue] Posted reaction self-role panel "${panel.title}" to ${panel.channelId}`);

        for (const r of panel.roles) {
          if (r.emoji && r.emoji.trim()) {
            await msg.react(r.emoji.trim()).catch((err) => console.warn(`[reaction-role] Failed to react ${r.emoji}:`, err.message));
          }
        }
      } catch (err) {
        console.error('[event-queue] Error posting reaction selfrole panel:', err.message);
        throw err;
      }
    } else if (type === 'setup_temp_vc') {
      if (!guildId) return;
      const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
      if (!guild) {
        console.warn(`[event-queue] Could not fetch guild ${guildId} for VoiceMaster setup`);
        return;
      }
      try {
        const { executeSetupDefault } = await import('./commands/handlers/tempVcSetup.js');
        const resSetup = await executeSetupDefault(guild, configStore, {
          categoryId: job.categoryId,
          channelName: job.channelName,
        });
        await writeGuildCache?.(guild, redis).catch(() => null);
        console.log(`[event-queue] VoiceMaster setup completed for ${guildId}: master=${resSetup?.masterChannel?.id}`);
      } catch (err) {
        console.error(`[event-queue] VoiceMaster setup failed for ${guildId}:`, err.message);
        throw err;
      }
    } else if (type === 'reset_temp_vc') {
      if (!guildId) return;
      const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
      if (!guild) {
        console.warn(`[event-queue] Could not fetch guild ${guildId} for VoiceMaster reset`);
        return;
      }
      try {
        const cfg = await configStore.getGuildConfig(guildId, { fresh: true }).catch(() => null);
        for (const chId of [job.masterChannelId, job.controlChannelId].filter(Boolean)) {
          const ch = guild.channels.cache.get(chId) || await guild.channels.fetch(chId).catch(() => null);
          if (!ch) continue;
          const owned = await isBotOwnedChannel(redis, guildId, ch.id);
          const legacyVoiceMatch = ch.type === ChannelType.GuildVoice && Boolean(cfg?.tempVcCategoryId) && ch.parentId === cfg.tempVcCategoryId;
          if (owned || legacyVoiceMatch) {
            await ch.delete('VoiceMaster reset via Dashboard').then(() => unmarkBotOwnedChannel(redis, guildId, ch.id)).catch(() => null);
          } else {
            console.warn(`[event-queue] Refused to delete non-bot-owned channel ${chId} during reset_temp_vc in ${guildId}`);
          }
        }
        const { executeSetupReset } = await import('./commands/handlers/tempVcSetup.js');
        await executeSetupReset(guild, configStore);
        await writeGuildCache?.(guild, redis).catch(() => null);
        console.log(`[event-queue] VoiceMaster reset completed for ${guildId}`);
      } catch (err) {
        console.error(`[event-queue] VoiceMaster reset failed for ${guildId}:`, err.message);
        throw err;
      }
    } else if (type === 'invalidate_config') {
      // Cache invalidation already ran above when guildId is present.
      return;
    }
  };

  const SLOW_POLL_MS = EVENT_QUEUE_SLOW_POLL_MS;
  const FAST_POLL_MS = EVENT_QUEUE_FAST_POLL_MS;
  let lastActiveAt = 0;

  const loop = async () => {
    while (isRunning) {
      try {
        const raw = await redis.lpop(EVENT_QUEUE).catch(() => null);

        if (raw) {
          lastActiveAt = Date.now();
          let job;
          try {
            job = typeof raw === 'string' ? JSON.parse(raw) : raw;
          } catch {
            job = null;
          }
          if (job) {
            let jobTimer = null;
            const jobPromise = Promise.resolve().then(() => processJob(job));
            // Prevent unhandledRejection if the timeout wins before jobPromise rejects.
            jobPromise.catch(() => null);
            try {
              await Promise.race([
                jobPromise,
                new Promise((_, reject) => {
                  jobTimer = setTimeout(() => reject(new Error(`Job ${job.type || 'unknown'} timed out after 45s`)), 45_000);
                  jobTimer.unref?.();
                }),
              ]);
            } catch (jobErr) {
              const retries = Number(job._retries || 0);
              console.error(`[event-queue] Job ${job.type || 'unknown'} failed (attempt ${retries + 1}):`, jobErr?.message || jobErr);
              if (retries < 2 && typeof redis.rpush === 'function') {
                await redis.rpush(EVENT_QUEUE, JSON.stringify({ ...job, _retries: retries + 1 })).catch(() => null);
              } else if (typeof redis.lpush === 'function') {
                await redis.lpush('event_queue:dlq', JSON.stringify({
                  ...job,
                  _error: String(jobErr?.message || jobErr),
                  _failedAt: new Date().toISOString(),
                })).catch(() => null);
                if (typeof redis.ltrim === 'function') {
                  await redis.ltrim('event_queue:dlq', 0, 99).catch(() => null);
                }
              }
            } finally {
              if (jobTimer) clearTimeout(jobTimer);
            }
          }
          await new Promise((resolve) => setImmediate(resolve));
        } else {
          const inBurst = Date.now() - lastActiveAt < 30_000;
          const waitMs = inBurst ? FAST_POLL_MS : SLOW_POLL_MS;
          await new Promise((resolve) => setTimeout(resolve, waitMs));
        }
      } catch (err) {
        console.error('[event-queue] Worker error:', err.message);
        await new Promise((resolve) => setTimeout(resolve, SLOW_POLL_MS));
      }
    }
  };

  loop();
  console.log('[event-queue] Unified Real-time IPC Worker started (BLPOP / Fast-drain active)');

  return () => { isRunning = false; };
}
