import { EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import { formatRetryAfter } from '../../../cooldowns.js';
import {
  MAX_REMINDER_UPLOAD_BYTES,
  parseRedisImageRef,
  saveReminderImage,
  deleteReminderImage,
} from '../../../reminderImageStore.js';

function isTrustedDiscordAttachmentUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl ?? ''));
    return u.protocol === 'https:' && (u.hostname === 'cdn.discordapp.com' || u.hostname === 'media.discordapp.net');
  } catch {
    return false;
  }
}

export const MAX_PERSONAL_REMINDERS = 5;

const RELATIVE_TOKEN_RE = /(\d+)\s*(s|sec|secs|giay|giây|m|min|mins|p|phut|phút|h|hr|hrs|gio|giờ|d|day|days|ngay|ngày|w|wk|wks|tuan|tuần)/gi;
const ABS_DATETIME_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s](\d{1,2}):(\d{2}))?$/;

const UNIT_MS = {
  s: 1_000,
  sec: 1_000,
  secs: 1_000,
  giay: 1_000,
  'giây': 1_000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  p: 60_000,
  phut: 60_000,
  'phút': 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  gio: 3_600_000,
  'giờ': 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  ngay: 86_400_000,
  'ngày': 86_400_000,
  w: 604_800_000,
  wk: 604_800_000,
  wks: 604_800_000,
  tuan: 604_800_000,
  'tuần': 604_800_000,
};

/**
 * Parse human reminder time strings ("15m", "1h30m", "2d", "2026-12-20 09:00", or ISO 8601).
 * Interprets bare `YYYY-MM-DD HH:mm` using guild UTC offset (default UTC+7 = 420 minutes).
 */
export function parseReminderTimeInput(rawInput, nowMs = Date.now(), utcOffsetMinutes = 420) {
  const raw = String(rawInput ?? '').trim();
  if (!raw) {
    return { ok: false, error: '❌ Vui lòng nhập thời gian (VD: `15m`, `2h30m`, `1d` hoặc `2026-12-20 09:00`).' };
  }

  // 1. Relative duration tokens (e.g. "15m", "1h 30m", "2d")
  const stripped = raw.replace(RELATIVE_TOKEN_RE, '').trim();
  if (stripped === '' && RELATIVE_TOKEN_RE.test(raw)) {
    RELATIVE_TOKEN_RE.lastIndex = 0;
    let totalMs = 0;
    let match;
    while ((match = RELATIVE_TOKEN_RE.exec(raw)) !== null) {
      const amount = Number.parseInt(match[1], 10);
      const unit = match[2].toLowerCase();
      totalMs += amount * (UNIT_MS[unit] ?? 0);
    }
    RELATIVE_TOKEN_RE.lastIndex = 0;
    if (!Number.isFinite(totalMs) || totalMs < 30_000) {
      return { ok: false, error: '❌ Thời gian tối thiểu là `30s` (khuyên dùng từ `1m` trở lên).' };
    }
    if (totalMs > 365 * 86_400_000) {
      return { ok: false, error: '❌ Thời gian hẹn tối đa là 365 ngày.' };
    }
    const targetMs = nowMs + totalMs;
    return { ok: true, iso: new Date(targetMs).toISOString(), targetMs };
  }
  RELATIVE_TOKEN_RE.lastIndex = 0;

  // 2. Bare "YYYY-MM-DD HH:mm" in local guild offset
  const absMatch = ABS_DATETIME_RE.exec(raw);
  if (absMatch) {
    const year = Number(absMatch[1]);
    const month = Number(absMatch[2]);
    const day = Number(absMatch[3]);
    const hour = absMatch[4] !== undefined ? Number(absMatch[4]) : 9;
    const minute = absMatch[5] !== undefined ? Number(absMatch[5]) : 0;
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
      return { ok: false, error: '❌ Ngày giờ không hợp lệ.' };
    }
    const offsetMs = Number.isFinite(Number(utcOffsetMinutes)) ? Number(utcOffsetMinutes) * 60_000 : 420 * 60_000;
    const utcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0) - offsetMs;
    if (utcMs <= nowMs - 5_000) {
      return { ok: false, error: '❌ Thời điểm nhắc nhở phải nằm trong tương lai.' };
    }
    return { ok: true, iso: new Date(utcMs).toISOString(), targetMs: utcMs };
  }

  // 3. Explicit ISO string with timezone
  const parsedMs = new Date(raw).getTime();
  if (!Number.isFinite(parsedMs)) {
    return { ok: false, error: '❌ Định dạng thời gian không hợp lệ. Ví dụ: `15m`, `2h`, `1h30m`, hoặc `2026-12-20 09:00`.' };
  }
  if (parsedMs <= nowMs - 5_000) {
    return { ok: false, error: '❌ Thời điểm nhắc nhở phải nằm trong tương lai.' };
  }
  return { ok: true, iso: new Date(parsedMs).toISOString(), targetMs: parsedMs };
}

/** @returns {Promise<unknown>|undefined} */
export async function handleRemind(ctx) {
  const { client, config, command, source, args, isInteraction, guild, channel, user, permissions, reply } = ctx;
  if (command.type !== 'remind') return;

  const configStore = client?.configStore;
  if (!configStore) {
    return reply(isInteraction ? { content: '❌ ConfigStore chưa sẵn sàng.', ephemeral: true } : '❌ ConfigStore chưa sẵn sàng.');
  }

  if (config.remindersEnabled === false) {
    return reply(isInteraction
      ? { content: '❌ Hệ thống Reminder đang bị tắt trên server này.', ephemeral: true }
      : '❌ Hệ thống Reminder đang bị tắt trên server này.');
  }

  const isAdmin = Boolean(
    permissions?.has(PermissionFlagsBits.Administrator) ||
    permissions?.has(PermissionFlagsBits.ManageGuild)
  );

  const parts = String(args ?? '').trim().split(/\s+/).filter(Boolean);
  const sub = isInteraction
    ? (source.options.getSubcommand(false) || 'list')
    : (['create', 'list', 'delete'].includes(parts[0]?.toLowerCase()) ? parts[0].toLowerCase() : 'list');

  if (sub === 'list') {
    const freshCfg = await configStore.getGuildConfig(guild.id, { fresh: true, includeSecrets: false });
    const allReminders = Array.isArray(freshCfg?.reminders) ? freshCfg.reminders : [];
    const visible = isAdmin
      ? allReminders
      : allReminders.filter((r) => !r.createdByUserId || r.createdByUserId === user.id);

    if (visible.length === 0) {
      return reply(isInteraction
        ? { content: '📭 Chưa có lời nhắc nhở nào. Dùng `/remind create` để tạo mới.', ephemeral: true }
        : '📭 Chưa có lời nhắc nhở nào.');
    }

    const lines = visible.slice(0, 15).map((r) => {
      const unixSec = Math.floor(new Date(r.time).getTime() / 1000);
      const stateIcon = r.enabled === false ? '⏸️' : '⏰';
      const ownerTag = r.createdByUserId ? ` · Tạo bởi <@${r.createdByUserId}>` : '';
      return `${stateIcon} \`${r.id}\` — <#${r.channelId}> · <t:${unixSec}:R> (${r.repeat || 'none'})${ownerTag}\n   > ${r.message.slice(0, 100)}`;
    });

    return reply({
      embeds: [
        new EmbedBuilder()
          .setTitle(`⏰ Danh Sách Lời Nhắc (${visible.length})`)
          .setDescription(lines.join('\n\n'))
          .setFooter({ text: 'Dùng /remind delete <id> để xóa lời nhắc' })
          .setColor(0x5865f2)
      ],
      ...(isInteraction ? { ephemeral: !isAdmin } : {})
    });
  }

  if (sub === 'delete') {
    const id = isInteraction ? String(source.options.getString('id') ?? '').trim() : String(parts[1] ?? '').trim();
    if (!id) {
      return reply(isInteraction ? { content: '❌ Vui lòng nhập ID lời nhắc cần xóa.', ephemeral: true } : '❌ Vui lòng nhập ID lời nhắc cần xóa.');
    }

    const freshCfg = await configStore.getGuildConfig(guild.id, { fresh: true, includeSecrets: false });
    const existing = (freshCfg?.reminders ?? []).find((r) => r.id === id);
    if (!existing) {
      return reply(isInteraction ? { content: `❌ Không tìm thấy lời nhắc \`${id}\`.`, ephemeral: true } : `❌ Không tìm thấy lời nhắc \`${id}\`.`);
    }

    if (!isAdmin && existing.createdByUserId !== user.id) {
      return reply(isInteraction
        ? { content: '❌ Bạn chỉ có thể xóa lời nhắc do chính bạn tạo.', ephemeral: true }
        : '❌ Bạn chỉ có thể xóa lời nhắc do chính bạn tạo.');
    }

    const delRes = await configStore.deleteReminder(guild.id, id, { expectedVersion: existing.version });
    if (!delRes?.ok) {
      return reply(isInteraction
        ? { content: `❌ Không thể xóa lời nhắc (${delRes?.reason ?? 'CONFLICT'}). Vui lòng thử lại.`, ephemeral: true }
        : `❌ Không thể xóa lời nhắc (${delRes?.reason ?? 'CONFLICT'}).`);
    }

    // Clean up orphaned Redis image if no remaining reminder references it
    const orphanImgId = parseRedisImageRef(existing.imageUrl);
    if (orphanImgId) {
      const stillReferenced = (delRes.reminders ?? []).some((r) => parseRedisImageRef(r?.imageUrl) === orphanImgId);
      if (!stillReferenced) {
        const redis = configStore._redis ?? client?.stateStore?._redis ?? null;
        await deleteReminderImage(redis, guild.id, orphanImgId).catch(() => {});
      }
    }

    return reply(isInteraction
      ? { content: `🗑️ Đã xóa lời nhắc \`${id}\`.`, ephemeral: true }
      : `🗑️ Đã xóa lời nhắc \`${id}\`.`);
  }

  // ── create ────────────────────────────────────────────────────────────────
  let msgText;
  let timeRaw;
  let repeat = 'none';
  let requestedChannel = null;
  let requestedRole = null;
  let attachment = null;

  if (isInteraction) {
    msgText = String(source.options.getString('message') ?? '').trim();
    timeRaw = String(source.options.getString('time') ?? '').trim();
    repeat = String(source.options.getString('repeat') ?? 'none').trim() || 'none';
    requestedChannel = source.options.getChannel('channel');
    requestedRole = source.options.getRole('role');
    attachment = source.options.getAttachment?.('image') ?? null;
  } else {
    timeRaw = parts[1] ?? '';
    msgText = parts.slice(2).join(' ').trim();
  }

  if (!msgText || msgText.length > 500) {
    return reply(isInteraction
      ? { content: '❌ Nội dung lời nhắc phải dài từ 1–500 ký tự.', ephemeral: true }
      : '❌ Cú pháp: `!remind create <15m|2h> <nội dung>`');
  }

  if (!isAdmin && ((requestedChannel && requestedChannel.id !== channel.id) || requestedRole)) {
    return reply(isInteraction
      ? { content: '❌ Thành viên thường chỉ được tạo nhắc nhở cá nhân trong kênh hiện tại và không thể tag Role.', ephemeral: true }
      : '❌ Bạn không có quyền chỉ định kênh khác hoặc tag Role.');
  }

  const parsedTime = parseReminderTimeInput(timeRaw, Date.now(), config.dailyResetUtcOffset ?? 420);
  if (!parsedTime.ok) {
    return reply(isInteraction ? { content: parsedTime.error, ephemeral: true } : parsedTime.error);
  }

  const targetChannelId = requestedChannel?.id ?? channel.id;
  if (requestedRole && requestedRole.id === guild.id) {
    return reply(isInteraction ? { content: '❌ Không thể tag `@everyone` làm role nhắc nhở.', ephemeral: true } : '❌ Không thể tag `@everyone`.');
  }
  const canMentionNonMentionableRole = Boolean(
    permissions?.has(PermissionFlagsBits.Administrator) ||
    permissions?.has(PermissionFlagsBits.MentionEveryone)
  );
  const resolvedRole = requestedRole
    ? (typeof requestedRole.mentionable === 'boolean'
        ? requestedRole
        : (guild?.roles?.cache?.get?.(requestedRole.id) ?? requestedRole))
    : null;
  if (resolvedRole && resolvedRole.mentionable !== true && !canMentionNonMentionableRole) {
    return reply(isInteraction
      ? { content: '❌ Role này không cho phép tag công khai và bạn không có quyền `Mention Everyone` để ping role này.', ephemeral: true }
      : '❌ Bạn không có quyền ping role không cho phép mention.');
  }

  const freshCfg = await configStore.getGuildConfig(guild.id, { fresh: true, includeSecrets: false });
  if (!isAdmin) {
    const personalCount = (freshCfg?.reminders ?? []).filter((r) => r.enabled !== false && r.createdByUserId === user.id).length;
    if (personalCount >= MAX_PERSONAL_REMINDERS) {
      return reply(isInteraction
        ? { content: `❌ Bạn đã đạt giới hạn tối đa **${MAX_PERSONAL_REMINDERS}** lời nhắc cá nhân đang bật. Hãy xóa bớt bằng \`/remind delete\`.`, ephemeral: true }
        : `❌ Bạn đã đạt giới hạn tối đa ${MAX_PERSONAL_REMINDERS} lời nhắc cá nhân.`);
    }
  }

  const redis = configStore._redis ?? client?.stateStore?._redis ?? null;
  let savedImg = null;
  if (attachment) {
    if (!isTrustedDiscordAttachmentUrl(attachment.url)) {
      return reply(isInteraction
        ? { content: '❌ Nguồn ảnh đính kèm không hợp lệ (chỉ chấp nhận Discord CDN).', ephemeral: true }
        : '❌ Nguồn ảnh đính kèm không hợp lệ.');
    }
    if (Number(attachment.size) > MAX_REMINDER_UPLOAD_BYTES) {
      return reply(isInteraction
        ? { content: '❌ Ảnh đính kèm quá lớn (tối đa 2 MB trước khi nén).', ephemeral: true }
        : '❌ Ảnh đính kèm quá lớn (tối đa 2 MB).');
    }

    if (isInteraction && typeof source.deferReply === 'function' && !source.deferred && !source.replied) {
      await source.deferReply().catch(() => {});
    }

    try {
      const resp = await fetch(attachment.url, { signal: AbortSignal.timeout(10_000) });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const rawBuffer = Buffer.from(await resp.arrayBuffer());
      savedImg = await saveReminderImage(redis, guild.id, {
        buffer: rawBuffer,
        name: attachment.name || 'discord-image',
        createdBy: user.id,
      });
    } catch (err) {
      const msg = err?.message || 'Không thể tải hoặc nén ảnh đính kèm.';
      return reply({ content: `❌ Lỗi xử lý ảnh đính kèm: ${msg}`, ...(isInteraction && !source.deferred ? { ephemeral: true } : {}) });
    }
  }

  const created = await configStore.createReminder(guild.id, {
    channelId: targetChannelId,
    message: msgText,
    time: parsedTime.iso,
    repeat: ['none', 'hourly', 'daily', 'weekly'].includes(repeat) ? repeat : 'none',
    userIds: requestedRole && isAdmin ? [] : [user.id],
    roleIds: requestedRole && isAdmin ? [requestedRole.id] : [],
    imageUrl: savedImg?.ref ?? '',
    enabled: true,
    createdByUserId: user.id,
  });

  if (!created?.ok) {
    if (savedImg?.id) {
      await deleteReminderImage(redis, guild.id, savedImg.id).catch(() => {});
    }
    const errText = created?.reason === 'LIMIT_EXCEEDED'
      ? '❌ Server đã đạt giới hạn tối đa 50 reminders.'
      : `❌ Không thể tạo lời nhắc (${created?.reason ?? 'INVALID'}).`;
    return reply(isInteraction && !source.deferred ? { content: errText, ephemeral: true } : errText);
  }

  const unixSec = Math.floor(parsedTime.targetMs / 1000);
  const deltaStr = formatRetryAfter(Math.max(1000, parsedTime.targetMs - Date.now()));
  return reply({
    embeds: [
      new EmbedBuilder()
        .setTitle('✅ Đã Tạo Lời Nhắc Mới')
        .setDescription([
          `**ID:** \`${created.reminder.id}\``,
          `**Nội dung:** ${created.reminder.message}`,
          `**Thời gian:** <t:${unixSec}:F> (<t:${unixSec}:R>, khoảng ${deltaStr} nữa)`,
          `**Kênh:** <#${created.reminder.channelId}> · **Lặp lại:** \`${created.reminder.repeat}\``,
          ...(savedImg ? [`**Ảnh đính kèm:** \`${savedImg.name}\` (${Math.round(savedImg.size / 1024)} KB)`] : [])
        ].join('\n'))
        .setColor(0x3ba55d)
    ]
  });
}
