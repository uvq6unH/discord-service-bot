import { EmbedBuilder } from 'discord.js';
import { getDailyMatchesForLeagues, getEsportsSchedule, getRecentCompletedMatchesForLeagues } from '../esportsApi.js';

const MAX_MEMORY_DEDUP = 1000;
const _postedDailyCache = new Set();
const _postedPre15Cache = new Set();
const _postedResultCache = new Set();

function addBoundedCache(cacheSet, key) {
  if (cacheSet.size >= MAX_MEMORY_DEDUP) {
    const oldest = cacheSet.values().next().value;
    if (oldest !== undefined) cacheSet.delete(oldest);
  }
  cacheSet.add(key);
}

async function claimDedupKey(cacheSet, redis, key, ttlSeconds) {
  if (cacheSet.has(key)) return false;
  if (redis) {
    try {
      if (typeof redis.set === 'function') {
        const res = await redis.set(key, '1', 'NX', 'EX', ttlSeconds);
        if (res !== 'OK') {
          addBoundedCache(cacheSet, key);
          return false;
        }
        addBoundedCache(cacheSet, key);
        return true;
      }
      if (typeof redis.get === 'function') {
        const existing = await redis.get(key);
        if (existing) {
          addBoundedCache(cacheSet, key);
          return false;
        }
      }
    } catch { /* fallback to memory cache */ }
  }
  addBoundedCache(cacheSet, key);
  return true;
}

export function startEsportsWorker(client, configStore, redis) {
  console.log('[esportsWorker] Starting Automated Esports Daily Broadcast, Live Alerts & Match Results Worker...');

  // Check every 5 minutes (300 seconds) to protect Redis API quota
  const handle = setInterval(async () => {
    try {
      await processEsportsWorkerCycle(client, configStore, redis);
    } catch (err) {
      console.error('[esportsWorker] Error in worker cycle:', err.message);
    }
  }, 5 * 60 * 1000);
  handle.unref();
  return handle;
}

let _isCycleRunning = false;

export async function processEsportsWorkerCycle(client, configStore, redis, now = new Date()) {
  if (_isCycleRunning) {
    console.warn('[esportsWorker] Prior cycle still running; skipping overlapping tick.');
    return;
  }
  _isCycleRunning = true;
  try {
    return await _runEsportsWorkerCycle(client, configStore, redis, now);
  } finally {
    _isCycleRunning = false;
  }
}

async function _runEsportsWorkerCycle(client, configStore, redis, now = new Date()) {

  // Get current HH:MM in Asia/Ho_Chi_Minh (UTC+7)
  const timeFormatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  });
  const currentHHMM = timeFormatter.format(now);

  // Get YYYY-MM-DD in Asia/Ho_Chi_Minh (UTC+7)
  const dateFormatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  const todayYMD = dateFormatter.format(now);

  for (const guild of client.guilds.cache.values()) {
    try {
      const config = await configStore.getGuildConfig(guild.id, { includeSecrets: false });
      if (!config || !config.esportsNotifyEnabled || !config.esportsChannelId) {
        continue;
      }

      const channel = guild.channels.cache.get(config.esportsChannelId);
      if (!channel || !channel.isTextBased()) {
        continue;
      }

      const targetLeagues = Array.isArray(config.esportsLeagues) && config.esportsLeagues.length > 0
        ? config.esportsLeagues
        : ['lck', 'lcp', 'lpl', 'lec', 'lcs', 'worlds', 'msi', 'first_stand', 'ewc'];

      // ── Job 1: Daily Schedule Broadcast ───────────────────────────────────
      const configuredDailyTime = config.esportsDailyTime || '08:00';
      if (currentHHMM >= configuredDailyTime) {
        const dailyKey = `guild:${guild.id}:esports_daily:${todayYMD}`;
        if (!_postedDailyCache.has(dailyKey)) {
          // Fetch BEFORE claiming 25h dedup so transient API outages don't lock out the entire day
          let dailyData = null;
          let fetchOk = false;
          try {
            dailyData = await getDailyMatchesForLeagues(targetLeagues, todayYMD);
            fetchOk = true;
          } catch (fetchErr) {
            console.warn(`[esportsWorker] Daily schedule fetch failed for ${guild.id}, will retry next cycle:`, fetchErr?.message || fetchErr);
          }

          if (fetchOk) {
            const claimedDaily = await claimDedupKey(_postedDailyCache, redis, dailyKey, 90_000);
            if (claimedDaily) {
              if (dailyData && dailyData.length > 0) {
                const embeds = dailyData.map((group, idx) => {
                  const matchesText = group.matches.map((m) => {
                    const unixSec = Math.floor(new Date(m.startTime).getTime() / 1000);
                    const timeTag = `<t:${unixSec}:t>`;
                    const relativeTag = `<t:${unixSec}:R>`;

                    let vsStr = `**${m.team1}** 🆚 **${m.team2}**`;
                    let stateBadge = '📅 **SẮP BẮT ĐẦU**';

                    if (m.state === 'inProgress') {
                      stateBadge = '🔴 **ĐANG THI ĐẤU**';
                    } else if (m.state === 'completed') {
                      const scorePart = (m.score1 !== null && m.score2 !== null) ? `[ **${m.score1}** ] 🆚 [ **${m.score2}** ]` : '🆚';
                      vsStr = `**${m.team1}** ${scorePart} **${m.team2}**`;
                      const winnerTag = m.winnerName ? ` 🏆 **${m.winnerName}**` : '';
                      stateBadge = `✅ **ĐÃ KẾT THÚC**${winnerTag}`;
                    }

                    return (
                      `⚔️ ${vsStr}\n` +
                      `⏰ **Thời gian:** ${timeTag} (${relativeTag}) | 🎮 **Thể thức:** \`${m.strategy || 'BO3'}\` | ${stateBadge}\n`
                    );
                  }).join('\n');

                  const card = new EmbedBuilder()
                    .setTitle(`${group.league.icon} ${group.league.name.toUpperCase()}`)
                    .setDescription(matchesText || 'Không có trận đấu nào.')
                    .setColor(idx % 2 === 0 ? 0xFF4655 : 0x00FF88);

                  if (group.league?.logoUrl) card.setThumbnail(group.league.logoUrl);

                  if (idx === dailyData.length - 1) {
                    card.setFooter({ text: `Riot LoL Esports Pipeline • Today (${todayYMD})` }).setTimestamp();
                  }
                  return card;
                });

                for (let i = 0; i < embeds.length; i += 10) {
                  const chunk = embeds.slice(i, i + 10);
                  const content = i === 0 ? `📅 **[LỊCH THI ĐẤU HÀNG NGÀY - ${todayYMD}]**` : undefined;
                  await channel.send({ ...(content ? { content } : {}), embeds: chunk }).catch((err) => console.error('[esportsWorker] Send daily error:', err.message));
                }
              } else {
                const noMatchEmbed = new EmbedBuilder()
                  .setTitle('📅 Lịch thi đấu hôm nay')
                  .setDescription(`Hôm nay (**${todayYMD}**) không có trận đấu nào trong các giải đang theo dõi.\n\n🔍 Các giải: ${targetLeagues.map(l => `\`${l.toUpperCase()}\``).join(', ')}`)
                  .setColor(0x95A5A6)
                  .setFooter({ text: 'Riot LoL Esports Pipeline' })
                  .setTimestamp();
                await channel.send({ embeds: [noMatchEmbed] }).catch((err) => console.error('[esportsWorker] Send no-match daily error:', err.message));
              }
            }
          }
        }
      }

      // ── Job 2: Pre-Match Live Alert (15m, 10m, 5m) ─────────────────────────
      if (config.esportsPreMatchAlert !== false) {
        for (const leagueKey of targetLeagues) {
          const scheduleData = await getEsportsSchedule(leagueKey).catch(() => null);
          const matches = scheduleData?.matches || [];

          for (const match of matches) {
            if (!match.startTime || match.state === 'completed') continue;

            const matchTime = new Date(match.startTime).getTime();
            const diffMinutes = (matchTime - now.getTime()) / (60 * 1000);

            let stage = null;
            let stageLabel = '';
            let stageColor = 0xFF0055;

            if (diffMinutes > 10.0 && diffMinutes <= 15.0) {
              stage = '15m';
              stageLabel = '15 PHÚT';
              stageColor = 0xFF4655;
            } else if (diffMinutes > 5.0 && diffMinutes <= 10.0) {
              stage = '10m';
              stageLabel = '10 PHÚT';
              stageColor = 0xFF8800;
            } else if (diffMinutes > 0.0 && diffMinutes <= 5.0) {
              stage = '5m';
              stageLabel = '5 PHÚT';
              stageColor = 0xFF0055;
            }

            if (!stage) continue;

            const cleanTeam1 = (match.team1 || '').toLowerCase().replace(/[^a-z0-9]/g, '');
            const cleanTeam2 = (match.team2 || '').toLowerCase().replace(/[^a-z0-9]/g, '');
            const matchMin = Math.floor(matchTime / 60000);
            const matchId = match.id || `${leagueKey}_${cleanTeam1}_${cleanTeam2}_${matchMin}`;

            const preKey = `guild:${guild.id}:esports_alert:${stage}:${matchId}`;

            const claimedPre = await claimDedupKey(_postedPre15Cache, redis, preKey, 7200);

            if (claimedPre) {
              const unixSec = Math.floor(matchTime / 1000);

              const alertEmbed = new EmbedBuilder()
                .setTitle(`⚔️ TRẬN ĐẤU SẮP DIỄN RA TRONG ${stageLabel}!`)
                .setDescription(
                  `### ${scheduleData.league.icon} ${scheduleData.league.name.toUpperCase()}\n\n` +
                  `🔥 **Trận đấu:** **${match.team1}** 🆚 **${match.team2}**\n` +
                  `⏰ **Thời gian:** <t:${unixSec}:t> (<t:${unixSec}:R>)\n` +
                  `🎮 **Thể thức:** \`${match.strategy || 'BO3'}\``
                )
                .setColor(stageColor)
                .setTimestamp();

              if (scheduleData?.league?.logoUrl) alertEmbed.setThumbnail(scheduleData.league.logoUrl);

              const leagueRole = config.esportsLeagueRoles?.[leagueKey.toLowerCase()];
              const pingText = leagueRole ? `<@&${leagueRole}>` : '';

              await channel.send({
                content: `🚨 **[ESPORTS LIVE ALERT - ${stageLabel}]** ${pingText}`.trim(),
                embeds: [alertEmbed]
              }).catch((err) => console.error('[esportsWorker] Send pre-match alert error:', err.message));
            }
          }
        }
      }

      // ── Job 3: Automated Match Results Broadcast ───────────────────────────
      if (config.esportsMatchResultAlert !== false) {
        const completedMatches = await getRecentCompletedMatchesForLeagues(targetLeagues, 48).catch(() => []);

        for (const match of completedMatches) {
          const cleanTeam1 = (match.team1 || '').toLowerCase().replace(/[^a-z0-9]/g, '');
          const cleanTeam2 = (match.team2 || '').toLowerCase().replace(/[^a-z0-9]/g, '');
          const matchTimeMin = Math.floor(new Date(match.startTime).getTime() / 60000);
          const matchId = match.id || `${match.leagueKey}_${cleanTeam1}_${cleanTeam2}_${matchTimeMin}`;

          const resultKey = `guild:${guild.id}:esports_result:${matchId}`;
          const claimedResult = await claimDedupKey(_postedResultCache, redis, resultKey, 259_200);

          if (claimedResult) {

            const unixSec = Math.floor(new Date(match.startTime).getTime() / 1000);
            const scoreStr = (match.score1 !== null && match.score2 !== null) ? `[ **${match.score1}** ] 🆚 [ **${match.score2}** ]` : '🆚';
            const winnerStr = match.winnerName ? `🏆 **CHIẾN THẮNG:** **${match.winnerName}**` : '🏁 **HOÀN THÀNH**';

            const resultEmbed = new EmbedBuilder()
              .setTitle(`🏆 KẾT QUẢ THI ĐẤU — ${match.league.name.toUpperCase()}`)
              .setDescription(
                `### ${match.league.icon} **${match.team1}** ${scoreStr} **${match.team2}**\n\n` +
                `> ${winnerStr}\n` +
                `> ⏰ **Thời gian:** <t:${unixSec}:f>\n` +
                `> 🎮 **Thể thức:** \`${match.strategy || 'BO3'}\` | 🏁 **KẾT THÚC**`
              )
              .setColor(0x00FF88)
              .setTimestamp();

            if (match.league?.logoUrl) resultEmbed.setThumbnail(match.league.logoUrl);

            const leagueRole = config.esportsLeagueRoles?.[match.leagueKey];
            const pingText = leagueRole ? `<@&${leagueRole}>` : '';

            await channel.send({
              content: `📊 **[ESPORTS MATCH RESULT]** ${pingText}`.trim(),
              embeds: [resultEmbed]
            }).catch((err) => console.error('[esportsWorker] Send match result error:', err.message));
          }
        }
      }

    } catch (guildErr) {
      console.error(`[esportsWorker] Guild ${guild.id} error:`, guildErr.message);
    }
  }
}
