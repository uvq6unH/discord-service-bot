import crypto from 'node:crypto';
import { EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import {
  DEFAULT_BIRTHDAY_ANNOUNCE_HOUR,
  DEFAULT_BIRTHDAY_ANNOUNCE_MINUTE,
  DEFAULT_BIRTHDAY_TEMPLATE,
  DEFAULT_BIRTHDAY_TEMPLATE_NO_AGE,
  DEFAULT_BIRTHDAY_TIMEZONE,
  getLocalDateParts,
  isValidTimezone,
} from '../birthdayStore.js';
import { validateAutomatableRole } from '../roleSafety.js';

const MAX_SLEEP_MS = 6 * 60 * 60_000; // cap internal sleep at 6h to avoid timer drift
const MIN_SLEEP_MS = 5_000;

let _timer = null;
let _running = false;
let _pendingWake = false;
let _clientRef = null;
let _configStoreRef = null;
let _birthdayStoreRef = null;
const _workerId = `bday_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;

/**
 * Render the birthday announcement embed with strict non-everyone/non-role allowedMentions.
 * Uses a dedicated no-age template when age is null so text never contains "tròn  tuổi".
 */
export function renderBirthdayAnnouncement(birthdayCfg = {}, { userId, username = 'Member', serverName = 'Server', age = null } = {}) {
  const hasAge = Number.isInteger(age) && age > 0 && age < 150;
  const rawTemplate = hasAge
    ? (String(birthdayCfg.messageTemplate ?? '').trim() || DEFAULT_BIRTHDAY_TEMPLATE)
    : (String(birthdayCfg.messageTemplateNoAge ?? '').trim() || DEFAULT_BIRTHDAY_TEMPLATE_NO_AGE);

  const description = rawTemplate
    .replaceAll('{user}', `<@${userId}>`)
    .replaceAll('{username}', String(username ?? 'Member'))
    .replaceAll('{age}', hasAge ? String(age) : '')
    .replaceAll('{server}', String(serverName ?? 'Server'))
    .slice(0, 4000);

  const embed = new EmbedBuilder()
    .setColor(0xFF7EB6)
    .setTitle('🎉 Chúc Mừng Sinh Nhật!')
    .setDescription(description)
    .setTimestamp();

  return {
    content: '',
    embeds: [embed],
    allowedMentions: {
      users: userId ? [String(userId)] : [],
      roles: [],
      repliedUser: false,
    },
  };
}

function isUnknownMemberError(err) {
  return err?.code === 10007 || /unknown member/i.test(String(err?.message ?? ''));
}

async function fetchGuildMemberSafe(guild, userId) {
  const cached = guild?.members?.cache?.get?.(userId);
  if (cached) return cached;
  if (typeof guild?.members?.fetch !== 'function') return null;
  try {
    return await guild.members.fetch(userId);
  } catch (err) {
    if (isUnknownMemberError(err)) return null;
    throw err;
  }
}

async function cleanupExpiredRolesForGuild(guild, birthdayStore, todayKey) {
  const activeRoles = await birthdayStore.getActiveRoles(guild.id);
  const entries = Object.entries(activeRoles);
  if (!entries.length) return { removed: 0, skipped: 0 };

  let removed = 0;
  let skipped = 0;
  const me = guild.members?.me ?? (typeof guild.members?.fetchMe === 'function' ? await guild.members.fetchMe().catch(() => null) : null);
  const canManageRoles = Boolean(me?.permissions?.has?.(PermissionFlagsBits.ManageRoles));
  const botTopPosition = me?.roles?.highest?.position;

  for (const [userId, entry] of entries) {
    if (!entry?.dateKey || entry.dateKey === todayKey) continue;
    const roleId = String(entry.roleId ?? '').trim();
    if (!roleId) {
      await birthdayStore.removeActiveRole(guild.id, userId).catch(() => null);
      continue;
    }

    try {
      const role = guild.roles?.cache?.get?.(roleId)
        ?? (typeof guild.roles?.fetch === 'function' ? await guild.roles.fetch(roleId).catch(() => null) : null);
      if (!role) {
        // Role was deleted — clear stale entry
        await birthdayStore.removeActiveRole(guild.id, userId).catch(() => null);
        skipped += 1;
        continue;
      }

      const member = await fetchGuildMemberSafe(guild, userId);
      if (!member) {
        // Member left server — clear stale entry
        await birthdayStore.removeActiveRole(guild.id, userId).catch(() => null);
        skipped += 1;
        continue;
      }

      const hasRole = Boolean(member.roles?.cache?.has?.(roleId));
      if (!hasRole) {
        // Already removed (or crash happened before roles.add took effect)
        await birthdayStore.removeActiveRole(guild.id, userId).catch(() => null);
        skipped += 1;
        continue;
      }

      const roleCheck = validateAutomatableRole(role, { guildId: guild.id, botTopPosition });
      if (!canManageRoles || !roleCheck.ok) {
        console.warn(`[birthday] Cannot remove expired role ${roleId} from ${userId} in ${guild.id}: ${!canManageRoles ? 'Missing ManageRoles' : roleCheck.reason}`);
        skipped += 1;
        continue;
      }

      await member.roles.remove(roleId, 'Birthday ended');
      await birthdayStore.removeActiveRole(guild.id, userId);
      removed += 1;
    } catch (err) {
      console.error(`[birthday] Failed to remove expired role ${roleId} for ${userId} in ${guild.id}:`, err?.message ?? err);
      skipped += 1;
    }
  }

  return { removed, skipped };
}

/**
 * Run a single idempotent birthday sweep for one guild:
 *  1. Remove expired bot-assigned birthday roles (including write-ahead `pending` entries from crashes).
 *  2. Send birthday announcements & optionally assign the birthday role at most once per year.
 */
export async function runBirthdaySweepForGuild(
  client,
  guildId,
  { configStore, birthdayStore, nowMs = Date.now(), forceRoleCleanup = false } = {}
) {
  if (!client || !guildId || !configStore || !birthdayStore) {
    return { skipped: true, reason: 'MISSING_DEPS' };
  }

  const config = await configStore.getGuildConfig(guildId).catch(() => null);
  const bdayCfg = config?.birthday;
  const enabled = Boolean(bdayCfg?.enabled);
  const roleId = String(bdayCfg?.roleId ?? '').trim();

  if (!enabled && !roleId && !forceRoleCleanup) {
    return { skipped: true, reason: 'DISABLED' };
  }

  const guild = client.guilds?.cache?.get?.(guildId)
    ?? (typeof client.guilds?.fetch === 'function' ? await client.guilds.fetch(guildId).catch(() => null) : null);
  if (!guild) {
    return { skipped: true, reason: 'GUILD_NOT_FOUND' };
  }

  const timeZone = isValidTimezone(bdayCfg?.timezone) ? bdayCfg.timezone : DEFAULT_BIRTHDAY_TIMEZONE;
  const announceHour = Number.isInteger(bdayCfg?.announceHour) ? Math.max(0, Math.min(23, bdayCfg.announceHour)) : DEFAULT_BIRTHDAY_ANNOUNCE_HOUR;
  const announceMinute = Number.isInteger(bdayCfg?.announceMinute) ? Math.max(0, Math.min(59, bdayCfg.announceMinute)) : DEFAULT_BIRTHDAY_ANNOUNCE_MINUTE;
  const local = getLocalDateParts(nowMs, timeZone);

  let roleCleanup = { removed: 0, skipped: 0 };
  if (roleId || forceRoleCleanup) {
    roleCleanup = await cleanupExpiredRolesForGuild(guild, birthdayStore, local.dateKey);
  }

  if (!enabled) {
    return { skipped: true, reason: 'DISABLED', roleCleanup };
  }

  const currentMinutes = (local.hour * 60) + local.minute;
  const targetMinutes = (announceHour * 60) + announceMinute;
  if (currentMinutes < targetMinutes) {
    return {
      skipped: true,
      reason: 'BEFORE_ANNOUNCE_HOUR',
      localHour: local.hour,
      localMinute: local.minute,
      announceHour,
      announceMinute,
      roleCleanup,
    };
  }

  const celebrants = await birthdayStore.getCelebrantsForLocalDate(guildId, local);
  if (!celebrants.length) {
    return { sent: 0, skipped: 0, roleCleanup };
  }

  const channelId = String(bdayCfg?.channelId ?? '').trim();
  if (!channelId) {
    console.warn(`[birthday] Guild ${guildId} has birthday enabled without channelId.`);
    return { sent: 0, skipped: celebrants.length, reason: 'NO_CHANNEL', roleCleanup };
  }

  const channel = guild.channels?.cache?.get?.(channelId)
    ?? (typeof guild.channels?.fetch === 'function' ? await guild.channels.fetch(channelId).catch(() => null) : null);
  if (!channel || !channel.isTextBased?.()) {
    console.warn(`[birthday] Configured birthday channel ${channelId} missing or not text-based in guild ${guildId}.`);
    return { sent: 0, skipped: celebrants.length, reason: 'CHANNEL_MISSING', roleCleanup };
  }

  const me = guild.members?.me ?? (typeof guild.members?.fetchMe === 'function' ? await guild.members.fetchMe().catch(() => null) : null);
  const perms = me && typeof channel.permissionsFor === 'function' ? channel.permissionsFor(me) : null;
  if (perms) {
    const canSend = perms.has(PermissionFlagsBits.ViewChannel)
      && perms.has(PermissionFlagsBits.SendMessages)
      && perms.has(PermissionFlagsBits.EmbedLinks);
    if (!canSend) {
      console.warn(`[birthday] Missing ViewChannel/SendMessages/EmbedLinks in channel ${channelId} (guild ${guildId}).`);
      return { sent: 0, skipped: celebrants.length, reason: 'MISSING_CHANNEL_PERMS', roleCleanup };
    }
  }

  let sentCount = 0;
  let skippedCount = 0;
  let rolesAssigned = 0;

  for (const userId of celebrants) {
    let member;
    try {
      member = await fetchGuildMemberSafe(guild, userId);
    } catch (err) {
      console.error(`[birthday] Transient error fetching member ${userId} in ${guildId}:`, err?.message ?? err);
      skippedCount += 1;
      continue;
    }

    if (!member) {
      // Member left server — delete stored birthday cleanly and skip wishing
      await birthdayStore.removeBirthday(guildId, userId).catch(() => null);
      await birthdayStore.removeActiveRole(guildId, userId).catch(() => null);
      skippedCount += 1;
      continue;
    }

    const claim = await birthdayStore.claimBirthdaySend(guildId, local.year, userId, {
      workerId: _workerId,
      nowMs,
    });
    if (!claim.claimed) {
      skippedCount += 1;
      continue;
    }

    const record = await birthdayStore.getBirthday(guildId, userId);
    if (!record) {
      await birthdayStore.releaseBirthdayClaim(guildId, local.year, userId).catch(() => null);
      skippedCount += 1;
      continue;
    }

    const age = record.year != null && record.showYear === true
      ? (local.year - Number(record.year))
      : null;

    const payload = renderBirthdayAnnouncement(bdayCfg, {
      userId,
      username: member.displayName ?? member.user?.username ?? 'Member',
      serverName: guild.name ?? 'Server',
      age,
    });

    try {
      await channel.send(payload);
    } catch (err) {
      await birthdayStore.releaseBirthdayClaim(guildId, local.year, userId).catch(() => null);
      console.error(`[birthday] Failed to send birthday message for ${userId} in ${guildId}:`, err?.message ?? err);
      skippedCount += 1;
      continue;
    }

    const sentIso = new Date(nowMs).toISOString();
    await birthdayStore.commitBirthdaySend(guildId, local.year, userId, sentIso);
    sentCount += 1;

    // Optional birthday role: max once per year per user per guild + write-ahead pending marker
    if (roleId) {
      try {
        const alreadyGranted = await birthdayStore.hasBirthdayRoleGrantedInYear(guildId, local.year, userId);
        if (alreadyGranted) {
          continue;
        }
        const role = guild.roles?.cache?.get?.(roleId)
          ?? (typeof guild.roles?.fetch === 'function' ? await guild.roles.fetch(roleId).catch(() => null) : null);
        if (!role) {
          console.warn(`[birthday] Configured birthday role ${roleId} not found in guild ${guildId}.`);
          continue;
        }
        const canManageRoles = Boolean(me?.permissions?.has?.(PermissionFlagsBits.ManageRoles));
        const roleCheck = validateAutomatableRole(role, { guildId, botTopPosition: me?.roles?.highest?.position });
        if (!canManageRoles || !roleCheck.ok) {
          console.warn(`[birthday] Cannot assign birthday role ${roleId} in ${guildId}: ${!canManageRoles ? 'Missing ManageRoles' : roleCheck.reason}`);
          continue;
        }
        if (member.roles?.cache?.has?.(roleId)) {
          // Member already had this role beforehand — do NOT record or remove it later
          continue;
        }

        // Write-ahead marker BEFORE roles.add so a mid-grant crash cannot leave the role stuck forever
        await birthdayStore.setPendingActiveRole(guildId, userId, {
          roleId,
          dateKey: local.dateKey,
          assignedAt: sentIso,
        });
        try {
          await member.roles.add(roleId, 'Happy Birthday!');
        } catch (addErr) {
          await birthdayStore.removeActiveRole(guildId, userId).catch(() => null);
          console.error(`[birthday] Failed to add birthday role ${roleId} to ${userId} in ${guildId}:`, addErr?.message ?? addErr);
          continue;
        }
        await birthdayStore.markActiveRoleAssigned(guildId, userId, {
          roleId,
          dateKey: local.dateKey,
          assignedAt: sentIso,
        });
        await birthdayStore.markBirthdayRoleGrantedInYear(guildId, local.year, userId, sentIso);
        rolesAssigned += 1;
      } catch (roleErr) {
        console.error(`[birthday] Role assignment error for ${userId} in ${guildId}:`, roleErr?.message ?? roleErr);
      }
    }
  }

  return { sent: sentCount, skipped: skippedCount, rolesAssigned, roleCleanup };
}

function msUntilNextLocalTime(nowMs, timeZone, targetHour, targetMinute = 0) {
  const safeTz = isValidTimezone(timeZone) ? timeZone : DEFAULT_BIRTHDAY_TIMEZONE;
  const safeHour = Number.isInteger(targetHour) ? Math.max(0, Math.min(23, targetHour)) : DEFAULT_BIRTHDAY_ANNOUNCE_HOUR;
  const safeMinute = Number.isInteger(targetMinute) ? Math.max(0, Math.min(59, targetMinute)) : 0;
  const local = getLocalDateParts(nowMs, safeTz);
  const secMs = (new Date(nowMs).getUTCSeconds() * 1_000) + new Date(nowMs).getUTCMilliseconds();
  const baseHourStart = nowMs - secMs - (local.minute * 60_000);
  for (let h = 0; h <= 26; h += 1) {
    const hourStart = baseHourStart + (h * 3_600_000);
    const p = getLocalDateParts(hourStart, safeTz);
    if (p.hour === safeHour) {
      const candidate = hourStart + (safeMinute * 60_000);
      if (candidate > nowMs) {
        return candidate - nowMs;
      }
    }
  }
  return MAX_SLEEP_MS;
}

/**
 * Compute milliseconds until the next birthday worker wake-up (00:00 role cleanup or announceHour:announceMinute),
 * capped at 6h to avoid timer drift. Performs 0 Redis calls.
 */
export function computeNextBirthdayWakeMs(birthdayConfigs = [], nowMs = Date.now()) {
  let minMs = MAX_SLEEP_MS;
  for (const cfg of birthdayConfigs) {
    if (!cfg?.enabled) continue;
    const tz = isValidTimezone(cfg.timezone) ? cfg.timezone : DEFAULT_BIRTHDAY_TIMEZONE;
    const announceHour = Number.isInteger(cfg.announceHour) ? Math.max(0, Math.min(23, cfg.announceHour)) : DEFAULT_BIRTHDAY_ANNOUNCE_HOUR;
    const announceMinute = Number.isInteger(cfg.announceMinute) ? Math.max(0, Math.min(59, cfg.announceMinute)) : DEFAULT_BIRTHDAY_ANNOUNCE_MINUTE;
    minMs = Math.min(minMs, msUntilNextLocalTime(nowMs, tz, announceHour, announceMinute));
    if (cfg.roleId) {
      minMs = Math.min(minMs, msUntilNextLocalTime(nowMs, tz, 0, 0));
    }
  }
  return Math.max(MIN_SLEEP_MS, Math.min(MAX_SLEEP_MS, minMs));
}

async function scheduleNextSweep() {
  if (_timer) {
    clearTimeout(_timer);
    _timer = null;
  }
  if (!_clientRef || !_configStoreRef) return;

  const configs = [];
  for (const guild of _clientRef.guilds?.cache?.values?.() ?? []) {
    const cfg = await _configStoreRef.getGuildConfig(guild.id).catch(() => null);
    if (cfg?.birthday) configs.push(cfg.birthday);
  }
  const delayMs = computeNextBirthdayWakeMs(configs);
  _timer = setTimeout(() => {
    runAllGuildBirthdays().catch((err) => console.error('[birthday] Scheduled sweep error:', err?.message ?? err));
  }, delayMs);
  _timer.unref?.();
}

export async function runAllGuildBirthdays({ forceRoleCleanup = false } = {}) {
  if (!_clientRef || !_configStoreRef || !_birthdayStoreRef) return;
  if (_running) {
    _pendingWake = true;
    return;
  }
  _running = true;
  try {
    do {
      _pendingWake = false;
      for (const guild of [...(_clientRef.guilds?.cache?.values?.() ?? [])]) {
        await runBirthdaySweepForGuild(_clientRef, guild.id, {
          configStore: _configStoreRef,
          birthdayStore: _birthdayStoreRef,
          forceRoleCleanup,
        }).catch((err) => console.error(`[birthday] Sweep error for guild ${guild.id}:`, err?.message ?? err));
      }
    } while (_pendingWake);
  } finally {
    _running = false;
    await scheduleNextSweep();
  }
}

export function wakeBirthdayWorker() {
  if (!_clientRef || !_configStoreRef || !_birthdayStoreRef) return;
  runAllGuildBirthdays().catch((err) => console.error('[birthday] Wake sweep error:', err?.message ?? err));
}

export function startBirthdayWorker(client, configStore, birthdayStore) {
  stopBirthdayWorker();
  _clientRef = client;
  _configStoreRef = configStore;
  _birthdayStoreRef = birthdayStore;
  // Immediate startup catch-up (including cleaning up any pending/expired roles from before restart)
  runAllGuildBirthdays({ forceRoleCleanup: true }).catch((err) =>
    console.error('[birthday] Startup catch-up error:', err?.message ?? err)
  );
  return { stop: stopBirthdayWorker, wake: wakeBirthdayWorker };
}

export function stopBirthdayWorker() {
  if (_timer) {
    clearTimeout(_timer);
    _timer = null;
  }
  _clientRef = null;
  _configStoreRef = null;
  _birthdayStoreRef = null;
  _pendingWake = false;
}
