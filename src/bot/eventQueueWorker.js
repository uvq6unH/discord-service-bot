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

export const EVENT_QUEUE = 'event_queue';
export const EVENT_QUEUE_PROCESSING = 'event_queue:processing';
export const EVENT_QUEUE_DLQ = 'event_queue:dlq';
export const EVENT_QUEUE_LEASE_PREFIX = 'event_queue:lease:';
export const EVENT_QUEUE_SLOW_POLL_MS = 60_000;
export const EVENT_QUEUE_FAST_POLL_MS = 2_000;
export const EVENT_QUEUE_JOB_TIMEOUT_MS = 45_000;
export const EVENT_QUEUE_HUNG_ABANDON_MS = 300_000;
export const EVENT_QUEUE_LEASE_TTL_S = 120;
export const EVENT_QUEUE_POST_LEASE_RECOVERY_MS = (EVENT_QUEUE_LEASE_TTL_S * 1000) + 5_000;
export const EVENT_QUEUE_MAX_RETRIES = 3;

async function pushToDlq(redis, job, errorMsg, extra = {}) {
  if (typeof redis?.lpush !== 'function') return;
  await redis.lpush(EVENT_QUEUE_DLQ, JSON.stringify({
    ...job,
    _error: String(errorMsg),
    _failedAt: new Date().toISOString(),
    ...extra,
  })).catch(() => null);
  if (typeof redis.ltrim === 'function') {
    await redis.ltrim(EVENT_QUEUE_DLQ, 0, 99).catch(() => null);
  }
}

/**
 * Recover unleased orphaned jobs left in event_queue:processing after a crash/restart.
 * Jobs with an active Redis lease belong to another live instance (e.g. rolling deploy) and are left untouched.
 * Each recovered job increments _retries; once _retries >= maxRetries it is moved to event_queue:dlq.
 */
export async function recoverProcessingQueue(redis, { maxRetries = EVENT_QUEUE_MAX_RETRIES, ownActiveJobIds = null } = {}) {
  if (!redis || typeof redis.lrange !== 'function') {
    return { recovered: 0, dlq: 0, skippedLeased: 0, skippedOwnActive: 0 };
  }
  const items = await redis.lrange(EVENT_QUEUE_PROCESSING, 0, -1).catch(() => []);
  if (!Array.isArray(items) || items.length === 0) {
    return { recovered: 0, dlq: 0, skippedLeased: 0, skippedOwnActive: 0 };
  }

  let recovered = 0;
  let dlq = 0;
  let skippedLeased = 0;
  let skippedOwnActive = 0;

  for (const raw of items) {
    let job;
    try {
      job = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      if (typeof redis.lrem === 'function') await redis.lrem(EVENT_QUEUE_PROCESSING, 1, raw).catch(() => null);
      await pushToDlq(redis, { raw: String(raw).slice(0, 500) }, 'Corrupt JSON in processing queue');
      dlq += 1;
      continue;
    }

    const jobId = job?._jobId ? String(job._jobId) : '';
    if (jobId && ownActiveJobIds?.has?.(jobId)) {
      skippedOwnActive += 1;
      continue;
    }
    if (jobId && typeof redis.get === 'function') {
      const activeLease = await redis.get(`${EVENT_QUEUE_LEASE_PREFIX}${jobId}`).catch(() => null);
      if (activeLease) {
        skippedLeased += 1;
        continue;
      }
    }

    if (typeof redis.lrem === 'function') {
      await redis.lrem(EVENT_QUEUE_PROCESSING, 1, raw).catch(() => null);
    }

    const nextRetries = Number(job?._retries ?? job?.retries ?? 0) + 1;
    const updatedJob = {
      ...job,
      _retries: nextRetries,
      _recoveredAt: new Date().toISOString(),
    };

    if (nextRetries >= maxRetries) {
      await pushToDlq(redis, updatedJob, 'Exceeded max retries during crash recovery');
      dlq += 1;
    } else if (typeof redis.rpush === 'function') {
      await redis.rpush(EVENT_QUEUE, JSON.stringify(updatedJob)).catch(() => null);
      recovered += 1;
    }
  }

  if (recovered > 0 || dlq > 0 || skippedLeased > 0 || skippedOwnActive > 0) {
    console.log(`[event-queue] Recovery: recovered=${recovered}, dlq=${dlq}, skippedLeased=${skippedLeased}, skippedOwnActive=${skippedOwnActive}`);
  }
  return { recovered, dlq, skippedLeased, skippedOwnActive };
}

export function startEventQueueWorker(client, configStore, redis, deps = {}) {
  if (!redis) return null;

  const {
    writeGuildCache,
    writeGuildMetaCache,
    updatePresence,
    slowPollMs = EVENT_QUEUE_SLOW_POLL_MS,
    fastPollMs = EVENT_QUEUE_FAST_POLL_MS,
    jobTimeoutMs = EVENT_QUEUE_JOB_TIMEOUT_MS,
    hungAbandonMs = EVENT_QUEUE_HUNG_ABANDON_MS,
    postLeaseRecoveryDelayMs = EVENT_QUEUE_POST_LEASE_RECOVERY_MS,
    maxRetries = EVENT_QUEUE_MAX_RETRIES,
  } = deps;

  const MAX_RETRIES = maxRetries;
  let isRunning = true;
  let sleepTimer = null;
  let postLeaseRecoveryTimer = null;
  let resolveSleep = null;
  let lastActiveAt = 0;
  const inFlightJobs = new Map();
  const ownActiveJobIds = new Set();

  const sleepInterruptible = (ms) => new Promise((resolve) => {
    resolveSleep = () => {
      resolveSleep = null;
      if (sleepTimer) {
        clearTimeout(sleepTimer);
        sleepTimer = null;
      }
      resolve();
    };
    sleepTimer = setTimeout(() => {
      sleepTimer = null;
      resolveSleep = null;
      resolve();
    }, ms);
    sleepTimer.unref?.();
  });

  const triggerWake = () => {
    lastActiveAt = Date.now();
    resolveSleep?.();
  };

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
      const config = await configStore.getGuildConfig(guildId);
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
    } else if (type === 'sync_voice_247') {
      if (!guildId) return;
      const { syncGuildVoice247 } = await import('./music/voice247.js');
      const { getLavalinkManager } = await import('./music/lavalink.js');
      const res = await syncGuildVoice247(client, guildId, {
        configStore,
        redis,
        getPlayer: (id) => getLavalinkManager()?.getPlayer(id),
      });
      console.log(`[event-queue] Synced voice 24/7 for ${guildId}:`, res?.action || res?.reason || 'ok');
    } else if (type === 'sync_birthday') {
      if (guildId) {
        configStore?.invalidate?.(guildId);
      }
      const { wakeBirthdayWorker } = await import('./birthdayWorker.js');
      wakeBirthdayWorker();
      console.log(`[event-queue] Triggered birthday sync${guildId ? ` for ${guildId}` : ''}`);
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
        // Idempotent: edit existing panel message if it still exists instead of double-posting
        let msg = null;
        if (panel.messageId && typeof channel.messages?.fetch === 'function') {
          const existingMsg = await channel.messages.fetch(panel.messageId).catch(() => null);
          if (existingMsg && typeof existingMsg.edit === 'function') {
            await existingMsg.edit({ embeds: [embed] });
            msg = existingMsg;
            console.log(`[event-queue] Updated existing reaction self-role panel "${panel.title}" (${panel.messageId}) in ${panel.channelId}`);
          }
        }
        if (!msg) {
          msg = await channel.send({ embeds: [embed] });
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

  const finalizeProcessingItem = async (raw, jobId) => {
    if (raw != null && typeof redis.lrem === 'function') {
      await redis.lrem(EVENT_QUEUE_PROCESSING, 1, raw).catch(() => null);
    }
    if (jobId && typeof redis.del === 'function') {
      await redis.del(`${EVENT_QUEUE_LEASE_PREFIX}${jobId}`).catch(() => null);
    }
  };

  const handleJobFailure = async (job, errMsg) => {
    const retries = Number(job?._retries ?? job?.retries ?? 0);
    if (retries + 1 < MAX_RETRIES && typeof redis.rpush === 'function') {
      await redis.rpush(EVENT_QUEUE, JSON.stringify({
        ...job,
        _retries: retries + 1,
        _lastError: String(errMsg),
        _retriedAt: new Date().toISOString(),
      })).catch(() => null);
    } else {
      await pushToDlq(redis, { ...job, _retries: retries + 1 }, errMsg);
    }
  };

  const loop = async () => {
    const startupRec = await recoverProcessingQueue(redis, { maxRetries: MAX_RETRIES, ownActiveJobIds }).catch((err) => {
      console.warn('[event-queue] Startup recovery failed:', err?.message ?? err);
      return { recovered: 0, dlq: 0, skippedLeased: 0, skippedOwnActive: 0 };
    });

    // One-shot post-lease recovery: if another instance held a lease at startup and died mid-job,
    // recover it once after the lease TTL expires without continuous polling or touching our own active jobs.
    if (startupRec?.skippedLeased > 0 && isRunning) {
      postLeaseRecoveryTimer = setTimeout(async () => {
        postLeaseRecoveryTimer = null;
        if (!isRunning) return;
        const delayedRec = await recoverProcessingQueue(redis, { maxRetries: MAX_RETRIES, ownActiveJobIds }).catch((err) => {
          console.warn('[event-queue] Post-lease recovery failed:', err?.message ?? err);
          return { recovered: 0, dlq: 0, skippedLeased: 0, skippedOwnActive: 0 };
        });
        if (delayedRec?.recovered > 0) {
          triggerWake();
        }
      }, postLeaseRecoveryDelayMs);
      postLeaseRecoveryTimer.unref?.();
    }

    while (isRunning) {
      try {
        const useLmove = typeof redis.lmove === 'function';
        const raw = useLmove
          ? await redis.lmove(EVENT_QUEUE, EVENT_QUEUE_PROCESSING, 'LEFT', 'RIGHT').catch(() => null)
          : await redis.lpop(EVENT_QUEUE).catch(() => null);

        if (raw) {
          lastActiveAt = Date.now();
          let job;
          try {
            job = typeof raw === 'string' ? JSON.parse(raw) : raw;
          } catch {
            job = null;
            if (useLmove) await finalizeProcessingItem(raw, '');
          }

          if (job) {
            const jobId = String(job._jobId || '');
            const jobKey = jobId || `${job.type || 'unknown'}:${job.guildId || 'global'}`;

            // Do not execute a duplicate concurrently while an earlier invocation is still running
            if (inFlightJobs.has(jobKey)) {
              if (useLmove) await finalizeProcessingItem(raw, '');
              if (typeof redis.rpush === 'function') {
                await redis.rpush(EVENT_QUEUE, typeof raw === 'string' ? raw : JSON.stringify(job)).catch(() => null);
              }
              await sleepInterruptible(fastPollMs);
              continue;
            }

            if (jobId && typeof redis.set === 'function') {
              await redis.set(`${EVENT_QUEUE_LEASE_PREFIX}${jobId}`, '1', 'EX', EVENT_QUEUE_LEASE_TTL_S).catch(() => null);
            }

            let settled = false;
            let timedOut = false;
            let abandoned = false;
            let jobTimer = null;
            let abandonTimer = null;

            const jobPromise = Promise.resolve().then(() => processJob(job));
            inFlightJobs.set(jobKey, jobPromise);
            if (jobId) ownActiveJobIds.add(jobId);

            const cleanupAfterSettle = async (err) => {
              if (abandoned) return;
              settled = true;
              if (jobTimer) { clearTimeout(jobTimer); jobTimer = null; }
              if (abandonTimer) { clearTimeout(abandonTimer); abandonTimer = null; }
              inFlightJobs.delete(jobKey);
              if (jobId) ownActiveJobIds.delete(jobId);
              await finalizeProcessingItem(useLmove ? raw : null, jobId);
              if (err) {
                const retries = Number(job?._retries ?? job?.retries ?? 0);
                console.error(`[event-queue] Job ${job.type || 'unknown'} failed (attempt ${retries + 1}):`, err?.message || err);
                await handleJobFailure(job, err?.message || err);
              }
            };

            const settlePromise = jobPromise.then(
              () => cleanupAfterSettle(null),
              (err) => cleanupAfterSettle(err)
            );

            await Promise.race([
              settlePromise,
              new Promise((resolve) => {
                jobTimer = setTimeout(() => {
                  if (settled) { resolve(); return; }
                  timedOut = true;
                  console.warn(`[event-queue] Job ${job.type || 'unknown'} timed out after ${jobTimeoutMs}ms; skipping concurrent retry while still running.`);
                  // Hung job abandon watchdog — prevents permanent slot leak if promise never settles
                  abandonTimer = setTimeout(async () => {
                    if (settled || abandoned) return;
                    abandoned = true;
                    inFlightJobs.delete(jobKey);
                    if (jobId) ownActiveJobIds.delete(jobId);
                    await finalizeProcessingItem(useLmove ? raw : null, jobId);
                    await pushToDlq(redis, job, `Job hung past abandon threshold (${hungAbandonMs}ms)`, {
                      _abandonedAt: new Date().toISOString(),
                    });
                    console.error(`[event-queue] Abandoned permanently hung job ${job.type || 'unknown'} (${jobKey}) to DLQ.`);
                  }, hungAbandonMs);
                  abandonTimer.unref?.();
                  resolve();
                }, jobTimeoutMs);
                jobTimer.unref?.();
              }),
            ]);

            if (timedOut) {
              // Move on to other jobs without re-enqueueing this one concurrently
              await new Promise((resolve) => setImmediate(resolve));
              continue;
            }
          }
          await new Promise((resolve) => setImmediate(resolve));
        } else {
          const inBurst = Date.now() - lastActiveAt < 30_000;
          const waitMs = inBurst ? fastPollMs : slowPollMs;
          await sleepInterruptible(waitMs);
        }
      } catch (err) {
        console.error('[event-queue] Worker error:', err.message);
        await sleepInterruptible(slowPollMs);
      }
    }
  };

  loop();
  console.log('[event-queue] Unified IPC Worker started (LMOVE reliable queue / 60s idle poll + HTTP wake-up)');

  const stopFn = () => {
    isRunning = false;
    if (postLeaseRecoveryTimer) {
      clearTimeout(postLeaseRecoveryTimer);
      postLeaseRecoveryTimer = null;
    }
    resolveSleep?.();
  };
  stopFn.wake = triggerWake;
  return stopFn;
}
