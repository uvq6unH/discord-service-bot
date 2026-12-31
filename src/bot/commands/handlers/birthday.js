import { EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import {
  DEFAULT_BIRTHDAY_TIMEZONE,
  createBirthdayStore,
  daysUntilNextBirthday,
  getEffectiveBirthdayInYear,
  getLocalDateParts,
  isLeapYear,
  isValidBirthdayDate,
  isValidTimezone,
} from '../../../birthdayStore.js';
import { validateAutomatableRole } from '../../../roleSafety.js';
import { runBirthdaySweepForGuild, wakeBirthdayWorker } from '../../birthdayWorker.js';

const _fallbackStore = createBirthdayStore(null);

function formatDayMonth(day, month) {
  return `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}`;
}

function canConfigureBirthday(member, guild) {
  if (!member) return false;
  if (guild?.ownerId && member.id === guild.ownerId) return true;
  const perms = member.permissions;
  if (!perms || typeof perms.has !== 'function') return false;
  return perms.has(PermissionFlagsBits.Administrator) || perms.has(PermissionFlagsBits.ManageGuild);
}

/**
 * Parse prefix arguments for `<prefix> birthday set ...`.
 * Privacy rule: birth year is NEVER accepted in public prefix messages — users must use slash `/birthday set` (ephemeral).
 */
export function parsePrefixBirthdayArgs(tokens = []) {
  const cleanTokens = tokens.map((t) => String(t ?? '').trim()).filter(Boolean);
  if (!cleanTokens.length) {
    return { ok: false, error: '❌ Vui lòng nhập ngày/tháng. VD: `!birthday set 29/02` hoặc `!birthday set 29 2`.' };
  }

  const joined = cleanTokens.join(' ');

  // Detect any 4-digit year in prefix args (dd/mm/yyyy, dd-mm-yyyy, or dd mm yyyy)
  const withYearSlash = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(cleanTokens[0]);
  const withYearSpace = cleanTokens.length >= 3 && /^\d{4}$/.test(cleanTokens[2]);
  if (withYearSlash || withYearSpace || /\b(19|20)\d{2}\b/.test(joined)) {
    return {
      ok: false,
      yearRejected: true,
      error: '🔒 Để bảo mật năm sinh (tránh lộ trong kênh chat công khai), lệnh prefix chỉ nhận **ngày/tháng** (VD: `!birthday set 15/08`). Hãy dùng lệnh slash **`/birthday set`** (phản hồi ẩn chỉ mình bạn thấy) nếu muốn nhập năm sinh!',
    };
  }

  let day;
  let month;
  const slashMatch = /^(\d{1,2})[/-](\d{1,2})$/.exec(cleanTokens[0]);
  if (slashMatch) {
    day = Number.parseInt(slashMatch[1], 10);
    month = Number.parseInt(slashMatch[2], 10);
  } else if (cleanTokens.length >= 2 && /^\d{1,2}$/.test(cleanTokens[0]) && /^\d{1,2}$/.test(cleanTokens[1])) {
    day = Number.parseInt(cleanTokens[0], 10);
    month = Number.parseInt(cleanTokens[1], 10);
  } else {
    return { ok: false, error: '❌ Định dạng không hợp lệ. Dùng `!birthday set dd/mm` hoặc `!birthday set dd mm`.' };
  }

  if (!isValidBirthdayDate(day, month, null)) {
    return { ok: false, error: '❌ Ngày sinh không hợp lệ (VD đúng: `15/08`, `29/02`).' };
  }

  return { ok: true, day, month, year: null, showYear: false };
}

function getStore(ctx) {
  return ctx.birthdayStore ?? ctx.client?.birthdayStore ?? _fallbackStore;
}

async function replySafe(ctx, payload, { ephemeral = false } = {}) {
  const base = typeof payload === 'string' ? { content: payload } : { ...payload };
  if (ctx.isInteraction && ephemeral) {
    base.ephemeral = true;
  }
  return ctx.reply(base);
}

const BIRTHDAY_CMD_TYPES = new Set([
  'birthday',
  'rememberbirthday',
  'forgetbirthday',
  'nextbirthdays',
  'setuserbirthday',
  'unsetuserbirthday',
]);

/**
 * Parse a flexible birthday date string:
 * - dd/mm, dd-mm, dd.mm, dd mm
 * - dd/mm/yyyy, dd-mm-yyyy, dd.mm.yyyy, dd mm yyyy
 * - yyyy-mm-dd, yyyy/mm/dd
 */
export function parseBirthdayDateString(raw, { allowYear = true } = {}) {
  const clean = String(raw ?? '').trim();
  if (!clean) {
    return { ok: false, error: '❌ Vui lòng nhập ngày sinh (VD: `15/08` hoặc `15/08/2003`).' };
  }

  const isoMatch = /^(\d{4})[./-](\d{1,2})[./-](\d{1,2})$/.exec(clean);
  const dmyYearMatch = /^(\d{1,2})[./\s-]+(\d{1,2})[./\s-]+(\d{4})$/.exec(clean);
  const dmyMatch = /^(\d{1,2})[./\s-]+(\d{1,2})$/.exec(clean);

  let day;
  let month;
  let year = null;

  if (isoMatch) {
    year = Number.parseInt(isoMatch[1], 10);
    month = Number.parseInt(isoMatch[2], 10);
    day = Number.parseInt(isoMatch[3], 10);
  } else if (dmyYearMatch) {
    day = Number.parseInt(dmyYearMatch[1], 10);
    month = Number.parseInt(dmyYearMatch[2], 10);
    year = Number.parseInt(dmyYearMatch[3], 10);
  } else if (dmyMatch) {
    day = Number.parseInt(dmyMatch[1], 10);
    month = Number.parseInt(dmyMatch[2], 10);
  } else {
    if (!allowYear && /\b(19|20)\d{2}\b/.test(clean)) {
      return {
        ok: false,
        yearRejected: true,
        error: '🔒 Để bảo mật năm sinh (tránh lộ trong kênh chat công khai), lệnh prefix chỉ nhận **ngày/tháng** (VD: `15/08`). Hãy dùng lệnh slash (phản hồi ẩn chỉ mình bạn thấy) nếu muốn nhập năm sinh!',
      };
    }
    return { ok: false, error: '❌ Định dạng ngày sinh không hợp lệ. Dùng `dd/mm` hoặc `dd/mm/yyyy` (VD: `15/08`, `15/08/2003`, `29/02`).' };
  }

  if (year !== null && !allowYear) {
    return {
      ok: false,
      yearRejected: true,
      error: '🔒 Để bảo mật năm sinh (tránh lộ trong kênh chat công khai), lệnh prefix chỉ nhận **ngày/tháng** (VD: `15/08`). Hãy dùng lệnh slash (phản hồi ẩn chỉ mình bạn thấy) nếu muốn nhập năm sinh!',
    };
  }

  if (!isValidBirthdayDate(day, month, year)) {
    return {
      ok: false,
      error: '❌ Ngày sinh không hợp lệ (kiểm tra lại ngày/tháng hoặc năm nhuận cho ngày 29/02; năm hợp lệ từ 1900 đến năm hiện tại).',
    };
  }

  return { ok: true, day, month, year };
}

async function executeSetBirthday(ctx, { birthdayStore, configStore, bdayCfg, timeZone, targetUser, day, month, year, showYear, isSelf = true }) {
  const { guild, client } = ctx;
  const saved = await birthdayStore.setBirthday(guild.id, targetUser.id, { day, month, year, showYear });
  const leapNote = saved.month === 2 && saved.day === 29
    ? '\nℹ️ Sinh ngày **29/02**: vào năm không nhuận, bot sẽ chúc mừng vào ngày **28/02**.'
    : '';
  const yearNote = saved.year != null
    ? `\n• Năm sinh: **${saved.year}** (${saved.showYear ? 'đang HIỆN tuổi/năm sinh công khai' : 'đang ẨN tuổi/năm sinh'})`
    : '\n• Năm sinh: *(chưa lưu — tuổi sẽ được ẩn)*';

  const local = getLocalDateParts(Date.now(), timeZone);
  const eff = getEffectiveBirthdayInYear(saved.month, saved.day, local.year);
  if (eff.month === local.month && eff.day === local.day && bdayCfg.enabled && configStore) {
    runBirthdaySweepForGuild(client, guild.id, { configStore, birthdayStore }).catch(() => null);
  }

  const header = isSelf
    ? `✅ Đã lưu sinh nhật của bạn là **${formatDayMonth(saved.day, saved.month)}**.`
    : `✅ Đã đặt sinh nhật cho <@${targetUser.id}> là **${formatDayMonth(saved.day, saved.month)}**.`;

  return replySafe(
    ctx,
    {
      content: `${header}${yearNote}${leapNote}`,
      allowedMentions: { parse: [] },
    },
    { ephemeral: true }
  );
}

async function executeRemoveBirthday(ctx, { birthdayStore, targetUser, targetMember = null, isSelf = true }) {
  const { guild } = ctx;
  const res = await birthdayStore.removeBirthday(guild.id, targetUser.id);

  const activeRoles = await birthdayStore.getActiveRoles(guild.id).catch(() => ({}));
  const activeEntry = activeRoles[targetUser.id];
  if (activeEntry?.roleId) {
    try {
      const me = guild.members?.me ?? null;
      const role = guild.roles?.cache?.get?.(activeEntry.roleId) ?? null;
      const member = targetMember ?? guild.members?.cache?.get?.(targetUser.id) ?? null;
      if (
        role &&
        member?.roles?.cache?.has?.(activeEntry.roleId) &&
        me?.permissions?.has?.(PermissionFlagsBits.ManageRoles) &&
        validateAutomatableRole(role, { guildId: guild.id, botTopPosition: me?.roles?.highest?.position }).ok
      ) {
        await member.roles.remove(activeEntry.roleId, isSelf ? 'User removed birthday' : 'Admin removed birthday');
      }
    } catch { /* non-fatal */ }
    await birthdayStore.removeActiveRole(guild.id, targetUser.id).catch(() => null);
  }

  if (!res.removed) {
    return replySafe(
      ctx,
      {
        content: isSelf
          ? 'ℹ️ Bạn chưa lưu ngày sinh nhật nào trên máy chủ này.'
          : `ℹ️ <@${targetUser.id}> chưa lưu ngày sinh nhật nào trên máy chủ này.`,
        allowedMentions: { parse: [] },
      },
      { ephemeral: true }
    );
  }
  return replySafe(
    ctx,
    {
      content: isSelf
        ? '🗑️ Đã xóa ngày sinh nhật của bạn trên máy chủ này.'
        : `🗑️ Đã xóa ngày sinh nhật của <@${targetUser.id}> trên máy chủ này.`,
      allowedMentions: { parse: [] },
    },
    { ephemeral: true }
  );
}

async function executeListBirthdays(ctx, { birthdayStore, timeZone, rawLimit }) {
  const { guild } = ctx;
  const limit = Number.isInteger(rawLimit) ? Math.max(1, Math.min(15, rawLimit)) : 10;
  const all = await birthdayStore.listBirthdays(guild.id);
  if (!all.length) {
    return replySafe(ctx, 'ℹ️ Chưa có thành viên nào lưu ngày sinh nhật trên máy chủ này.');
  }

  const local = getLocalDateParts(Date.now(), timeZone);
  const sorted = all
    .map((r) => ({
      ...r,
      daysLeft: daysUntilNextBirthday(r.month, r.day, Date.now(), timeZone),
    }))
    .sort((a, b) => a.daysLeft - b.daysLeft || a.month - b.month || a.day - b.day)
    .slice(0, limit);

  const lines = sorted.map((item, idx) => {
    const dateStr = formatDayMonth(item.day, item.month);
    const leapHint = item.month === 2 && item.day === 29 && !isLeapYear(local.year) ? ' *(chúc 28/02)*' : '';
    const ageHint = item.year != null && item.showYear === true
      ? ` — ${local.year - Number(item.year)} tuổi`
      : '';
    const when = item.daysLeft === 0 ? '🎉 **Hôm nay!**' : `còn ${item.daysLeft} ngày`;
    return `${idx + 1}. <@${item.userId}> — **${dateStr}**${leapHint}${ageHint} (${when})`;
  });

  const embed = new EmbedBuilder()
    .setColor(0xFF7EB6)
    .setTitle('🎂 Danh sách sinh nhật sắp tới')
    .setDescription(lines.join('\n'))
    .setFooter({ text: `Múi giờ: ${timeZone} • Hiển thị ${sorted.length}/${all.length}` });

  return replySafe(ctx, {
    embeds: [embed],
    allowedMentions: { parse: [] },
  });
}

export async function handleBirthday(ctx) {
  const cmdType = ctx.command?.type;
  if (!BIRTHDAY_CMD_TYPES.has(cmdType)) return;

  const { source, isInteraction, guild, user, actorMember, client, config } = ctx;
  if (!guild || !user) {
    return replySafe(ctx, '❌ Lệnh này chỉ dùng trong máy chủ Discord.', { ephemeral: true });
  }

  const birthdayStore = getStore(ctx);
  const configStore = ctx.configStore ?? client?.configStore ?? null;
  const bdayCfg = config?.birthday ?? {};
  const timeZone = isValidTimezone(bdayCfg.timezone) ? bdayCfg.timezone : DEFAULT_BIRTHDAY_TIMEZONE;

  // ── Top-level MEE6-style commands ──────────────────────────────────────────
  if (cmdType === 'rememberbirthday') {
    const rawDate = isInteraction
      ? source?.options?.getString?.('date')
      : String(ctx.args ?? '').trim();
    const showYear = Boolean(isInteraction ? (source?.options?.getBoolean?.('show_year') ?? false) : false);
    const parsed = parseBirthdayDateString(rawDate, { allowYear: isInteraction });
    if (!parsed.ok) {
      return replySafe(ctx, parsed.error, { ephemeral: true });
    }
    return executeSetBirthday(ctx, {
      birthdayStore,
      configStore,
      bdayCfg,
      timeZone,
      targetUser: user,
      day: parsed.day,
      month: parsed.month,
      year: isInteraction ? parsed.year : null,
      showYear: isInteraction ? showYear : false,
      isSelf: true,
    });
  }

  if (cmdType === 'forgetbirthday') {
    return executeRemoveBirthday(ctx, {
      birthdayStore,
      targetUser: user,
      targetMember: actorMember,
      isSelf: true,
    });
  }

  if (cmdType === 'nextbirthdays') {
    const rawLimit = isInteraction && source?.options?.getInteger
      ? source.options.getInteger('limit')
      : Number.parseInt(String(ctx.args ?? '').trim().split(/\s+/)[0] ?? '', 10);
    return executeListBirthdays(ctx, { birthdayStore, timeZone, rawLimit });
  }

  if (cmdType === 'setuserbirthday') {
    if (!canConfigureBirthday(actorMember, guild)) {
      return replySafe(ctx, '❌ Bạn cần quyền **Manage Server** hoặc **Administrator** để đặt sinh nhật cho thành viên khác.', { ephemeral: true });
    }
    let targetUser = null;
    let rawDate = '';
    let showYear = false;
    if (isInteraction && source?.options) {
      targetUser = source.options.getUser?.('user') ?? null;
      rawDate = source.options.getString?.('date') ?? '';
      showYear = Boolean(source.options.getBoolean?.('show_year') ?? false);
    } else {
      const tokens = String(ctx.args ?? '').trim().split(/\s+/).filter(Boolean);
      const targetToken = tokens.shift() ?? '';
      const mentionId = targetToken.replace(/[<@!>]/g, '');
      if (/^\d{17,20}$/.test(mentionId)) {
        targetUser = (await client?.users?.fetch?.(mentionId).catch(() => null)) || { id: mentionId, username: `User ${mentionId}`, bot: false };
      }
      rawDate = tokens.join(' ');
    }
    if (!targetUser?.id) {
      return replySafe(ctx, '❌ Vui lòng chọn thành viên hợp lệ.', { ephemeral: true });
    }
    if (targetUser.bot) {
      return replySafe(ctx, '❌ Không thể đặt ngày sinh nhật cho tài khoản Bot.', { ephemeral: true });
    }
    const parsed = parseBirthdayDateString(rawDate, { allowYear: isInteraction });
    if (!parsed.ok) {
      return replySafe(ctx, parsed.error, { ephemeral: true });
    }
    return executeSetBirthday(ctx, {
      birthdayStore,
      configStore,
      bdayCfg,
      timeZone,
      targetUser,
      day: parsed.day,
      month: parsed.month,
      year: isInteraction ? parsed.year : null,
      showYear: isInteraction ? showYear : false,
      isSelf: false,
    });
  }

  if (cmdType === 'unsetuserbirthday') {
    if (!canConfigureBirthday(actorMember, guild)) {
      return replySafe(ctx, '❌ Bạn cần quyền **Manage Server** hoặc **Administrator** để xóa sinh nhật của thành viên khác.', { ephemeral: true });
    }
    let targetUser = null;
    if (isInteraction && source?.options) {
      targetUser = source.options.getUser?.('user') ?? null;
    } else {
      const targetToken = String(ctx.args ?? '').trim().split(/\s+/)[0] ?? '';
      const mentionId = targetToken.replace(/[<@!>]/g, '');
      if (/^\d{17,20}$/.test(mentionId)) {
        targetUser = (await client?.users?.fetch?.(mentionId).catch(() => null)) || { id: mentionId, username: `User ${mentionId}` };
      }
    }
    if (!targetUser?.id) {
      return replySafe(ctx, '❌ Vui lòng chọn thành viên hợp lệ.', { ephemeral: true });
    }
    const targetMember = guild.members?.cache?.get?.(targetUser.id)
      ?? (typeof guild.members?.fetch === 'function' ? await guild.members.fetch(targetUser.id).catch(() => null) : null);
    return executeRemoveBirthday(ctx, {
      birthdayStore,
      targetUser,
      targetMember,
      isSelf: false,
    });
  }

  // ── Legacy /birthday subcommands (set, remove, view, list, config) ─────────

  let action = 'list';
  let prefixTokens = [];
  if (isInteraction && source?.options?.getSubcommand) {
    action = source.options.getSubcommand(false) || 'list';
  } else {
    prefixTokens = String(ctx.args ?? '').trim().split(/\s+/).filter(Boolean);
    action = (prefixTokens.shift() || 'list').toLowerCase();
  }

  // ── SET ────────────────────────────────────────────────────────────────────
  if (action === 'set') {
    let day;
    let month;
    let year = null;
    let showYear = false;

    if (isInteraction && source?.options) {
      day = source.options.getInteger('day');
      month = source.options.getInteger('month');
      year = source.options.getInteger('year');
      showYear = Boolean(source.options.getBoolean('show_year') ?? false);
      if (!isValidBirthdayDate(day, month, year)) {
        return replySafe(
          ctx,
          '❌ Ngày sinh không hợp lệ (kiểm tra lại ngày/tháng hoặc năm nhuận cho ngày 29/02; năm hợp lệ từ 1900 đến năm hiện tại).',
          { ephemeral: true }
        );
      }
    } else {
      const parsed = parsePrefixBirthdayArgs(prefixTokens);
      if (!parsed.ok) {
        return replySafe(ctx, parsed.error);
      }
      day = parsed.day;
      month = parsed.month;
      year = null;
      showYear = false;
    }

    return executeSetBirthday(ctx, {
      birthdayStore,
      configStore,
      bdayCfg,
      timeZone,
      targetUser: user,
      day,
      month,
      year,
      showYear,
      isSelf: true,
    });
  }

  // ── REMOVE ─────────────────────────────────────────────────────────────────
  if (action === 'remove' || action === 'delete' || action === 'del') {
    return executeRemoveBirthday(ctx, {
      birthdayStore,
      targetUser: user,
      targetMember: actorMember,
      isSelf: true,
    });
  }

  // ── VIEW ───────────────────────────────────────────────────────────────────
  if (action === 'view' || action === 'get' || action === 'me') {
    let targetUser = user;
    if (isInteraction && source?.options?.getUser) {
      targetUser = source.options.getUser('user') || user;
    } else if (prefixTokens[0]) {
      const mentionId = prefixTokens[0].replace(/[<@!>]/g, '');
      if (/^\d{17,20}$/.test(mentionId)) {
        targetUser = (await client?.users?.fetch?.(mentionId).catch(() => null)) || { id: mentionId, username: `User ${mentionId}` };
      }
    }

    const record = await birthdayStore.getBirthday(guild.id, targetUser.id);
    if (!record) {
      return replySafe(
        ctx,
        targetUser.id === user.id
          ? 'ℹ️ Bạn chưa đặt ngày sinh nhật. Dùng `/birthday set` để lưu!'
          : `ℹ️ <@${targetUser.id}> chưa đặt ngày sinh nhật trên máy chủ này.`,
        { ephemeral: targetUser.id === user.id }
      );
    }

    const local = getLocalDateParts(Date.now(), timeZone);
    const daysLeft = daysUntilNextBirthday(record.month, record.day, Date.now(), timeZone);
    const dateStr = formatDayMonth(record.day, record.month);
    const showAgeAndYear = record.year != null && record.showYear === true;
    const age = showAgeAndYear ? (local.year - Number(record.year)) : null;

    const lines = [
      `• Ngày sinh: **${dateStr}**${record.month === 2 && record.day === 29 && !isLeapYear(local.year) ? ' *(năm nay chúc ngày 28/02)*' : ''}`,
      daysLeft === 0 ? '• 🎉 **Hôm nay là sinh nhật!**' : `• Còn **${daysLeft} ngày** nữa`,
    ];
    if (showAgeAndYear) {
      lines.push(`• Năm sinh: **${record.year}** (tuổi năm nay: **${age}**)`);
    }

    const embed = new EmbedBuilder()
      .setColor(0xFF7EB6)
      .setTitle(`🎂 Sinh nhật của ${targetUser.username ?? targetUser.tag ?? 'thành viên'}`)
      .setDescription(lines.join('\n'));

    return replySafe(ctx, {
      embeds: [embed],
      allowedMentions: { parse: [] },
    });
  }

  // ── LIST (upcoming birthdays) ──────────────────────────────────────────────
  if (action === 'list' || action === 'upcoming') {
    const rawLimit = isInteraction && source?.options?.getInteger
      ? source.options.getInteger('limit')
      : Number.parseInt(prefixTokens[0] ?? '', 10);
    return executeListBirthdays(ctx, { birthdayStore, timeZone, rawLimit });
  }

  // ── CONFIG (ManageGuild / Admin only) ──────────────────────────────────────
  if (action === 'config') {
    if (!canConfigureBirthday(actorMember, guild)) {
      return replySafe(ctx, '❌ Bạn cần quyền **Manage Server** hoặc **Administrator** để cấu hình tính năng Sinh Nhật.', { ephemeral: true });
    }
    if (!configStore) {
      return replySafe(ctx, '❌ ConfigStore chưa sẵn sàng.', { ephemeral: true });
    }

    const freshCfg = await configStore.getGuildConfig(guild.id, { fresh: true }).catch(() => config);
    const nextBday = { ...(freshCfg?.birthday ?? {}) };
    let changed = false;

    if (isInteraction && source?.options) {
      const enabled = source.options.getBoolean('enabled');
      const channel = source.options.getChannel('channel');
      const role = source.options.getRole('role');
      const clearRole = source.options.getBoolean('clear_role');
      const hour = source.options.getInteger('hour');
      const minute = source.options.getInteger('minute');
      const tz = source.options.getString('timezone');
      const msg = source.options.getString('message');
      const msgNoAge = source.options.getString('message_no_age');

      if (enabled !== null && enabled !== undefined) { nextBday.enabled = enabled; changed = true; }
      if (channel) { nextBday.channelId = channel.id; changed = true; }
      if (clearRole) { nextBday.roleId = ''; changed = true; }
      else if (role) {
        const me = guild.members?.me ?? null;
        const roleCheck = validateAutomatableRole(role, { guildId: guild.id, botTopPosition: me?.roles?.highest?.position });
        if (!roleCheck.ok) {
          return replySafe(ctx, `❌ Role không hợp lệ cho sinh nhật: ${roleCheck.reason}`, { ephemeral: true });
        }
        nextBday.roleId = role.id;
        changed = true;
      }
      if (hour !== null && hour !== undefined) { nextBday.announceHour = Math.max(0, Math.min(23, hour)); changed = true; }
      if (minute !== null && minute !== undefined) { nextBday.announceMinute = Math.max(0, Math.min(59, minute)); changed = true; }
      if (tz !== null && tz !== undefined) {
        if (!isValidTimezone(tz)) {
          return replySafe(ctx, '❌ Múi giờ không hợp lệ (VD: `Asia/Ho_Chi_Minh`, `UTC`, `Asia/Tokyo`).', { ephemeral: true });
        }
        nextBday.timezone = tz.trim();
        changed = true;
      }
      if (msg !== null && msg !== undefined) { nextBday.messageTemplate = String(msg).slice(0, 1000); changed = true; }
      if (msgNoAge !== null && msgNoAge !== undefined) { nextBday.messageTemplateNoAge = String(msgNoAge).slice(0, 1000); changed = true; }
    } else if (prefixTokens.length > 0) {
      const sub = prefixTokens[0].toLowerCase();
      if (sub === 'on' || sub === 'enable') { nextBday.enabled = true; changed = true; }
      else if (sub === 'off' || sub === 'disable') { nextBday.enabled = false; changed = true; }
      else if (sub === 'channel' && prefixTokens[1]) {
        const chId = prefixTokens[1].replace(/[<#>]/g, '').trim();
        if (!/^\d{17,20}$/.test(chId)) return replySafe(ctx, '❌ Kênh không hợp lệ.');
        nextBday.channelId = chId;
        changed = true;
      } else if (sub === 'time' && prefixTokens[1] !== undefined) {
        const m = /^(\d{1,2}):(\d{2})$/.exec(prefixTokens[1].trim());
        const h = m ? Number.parseInt(m[1], 10) : NaN;
        const min = m ? Number.parseInt(m[2], 10) : NaN;
        if (!Number.isInteger(h) || h < 0 || h > 23 || !Number.isInteger(min) || min < 0 || min > 59) {
          return replySafe(ctx, '❌ Giờ/phút không hợp lệ. Dùng định dạng `HH:MM` (VD: `02:35`).');
        }
        nextBday.announceHour = h;
        nextBday.announceMinute = min;
        changed = true;
      } else if (sub === 'minute' && prefixTokens[1] !== undefined) {
        const min = Number.parseInt(prefixTokens[1], 10);
        if (!Number.isInteger(min) || min < 0 || min > 59) return replySafe(ctx, '❌ Phút gửi phải từ `0` đến `59`.');
        nextBday.announceMinute = min;
        changed = true;
      } else if (sub === 'hour' && prefixTokens[1] !== undefined) {
        const hm = /^(\d{1,2}):(\d{2})$/.exec(prefixTokens[1].trim());
        if (hm) {
          const h = Number.parseInt(hm[1], 10);
          const min = Number.parseInt(hm[2], 10);
          if (!Number.isInteger(h) || h < 0 || h > 23 || !Number.isInteger(min) || min < 0 || min > 59) {
            return replySafe(ctx, '❌ Giờ/phút không hợp lệ. Dùng định dạng `HH:MM` (VD: `02:35`).');
          }
          nextBday.announceHour = h;
          nextBday.announceMinute = min;
          changed = true;
        } else {
          const h = Number.parseInt(prefixTokens[1], 10);
          if (!Number.isInteger(h) || h < 0 || h > 23) return replySafe(ctx, '❌ Giờ gửi phải từ `0` đến `23`.');
          nextBday.announceHour = h;
          changed = true;
        }
      }
    }

    if (nextBday.enabled && !nextBday.channelId) {
      return replySafe(ctx, '❌ Cần chọn kênh gửi lời chúc trước khi bật Sinh Nhật.', { ephemeral: true });
    }

    if (changed) {
      await configStore.updateGuildConfig(guild.id, { birthday: nextBday });
      wakeBirthdayWorker();
    }

    const embed = new EmbedBuilder()
      .setColor(0xFF7EB6)
      .setTitle(changed ? '✅ Đã cập nhật cấu hình Sinh Nhật' : '⚙️ Cấu hình Sinh Nhật hiện tại')
      .setDescription([
        `• Trạng thái: ${nextBday.enabled ? '🟢 **BẬT**' : '⚪ **TẮT**'}`,
        `• Kênh chúc: ${nextBday.channelId ? `<#${nextBday.channelId}>` : '*(chưa chọn)*'}`,
        `• Role sinh nhật: ${nextBday.roleId ? `<@&${nextBday.roleId}>` : '*(không dùng)*'}`,
        `• Giờ chúc: **${String(nextBday.announceHour ?? 8).padStart(2, '0')}:${String(nextBday.announceMinute ?? 0).padStart(2, '0')}** (${nextBday.timezone ?? DEFAULT_BIRTHDAY_TIMEZONE})`,
      ].join('\n'));

    return replySafe(ctx, { embeds: [embed], allowedMentions: { parse: [] } }, { ephemeral: true });
  }

  return replySafe(ctx, '❌ Dùng: `/birthday set`, `/birthday remove`, `/birthday view`, `/birthday list`, hoặc `/birthday config`.', { ephemeral: true });
}
