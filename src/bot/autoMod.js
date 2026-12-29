/**
 * autoMod.js — AutoMod + mention-react middleware.
 *
 * Tách ra khỏi bot.js để MessageCreate handler dễ đọc hơn.
 * Mỗi hàm trả về `true` nếu đã xử lý (caller nên return sớm).
 */

import { PermissionFlagsBits } from 'discord.js';
import { renderCommandResponse } from './responses.js';
import { sendLog } from './logging.js';

export const ANTI_SPAM_WINDOW_MS = 5_000;
export const ANTI_SPAM_MAX_MESSAGES = 5;

const _spamTimestamps = new Map();
const _spamNoticeCooldown = new Map();

export function _resetAntiSpamForTest() {
  _spamTimestamps.clear();
  _spamNoticeCooldown.clear();
}

function checkAntiSpam(guildId, userId, now = Date.now()) {
  if (!userId) return false;
  const key = `${guildId || 'global'}:${userId}`;
  if (_spamTimestamps.size > 10_000) _spamTimestamps.clear();
  if (_spamNoticeCooldown.size > 10_000) _spamNoticeCooldown.clear();

  const cutoff = now - ANTI_SPAM_WINDOW_MS;
  const recent = (_spamTimestamps.get(key) || []).filter((ts) => ts > cutoff);
  recent.push(now);
  _spamTimestamps.set(key, recent);
  return recent.length >= ANTI_SPAM_MAX_MESSAGES;
}

/**
 * Kiểm tra và xử lý automod (bad words + anti-link + anti-spam).
 * @param {object} [options]
 * @param {boolean} [options.isEdit=false] True khi gọi từ MessageUpdate (không tính vào bộ đếm spam).
 * @returns {Promise<boolean>} true nếu tin nhắn bị block (caller nên return)
 */
export async function runAutoMod(message, config, client, options = {}) {
  if (!config?.autoModEnabled) return false;
  if (message.member?.permissions?.has(PermissionFlagsBits.ManageMessages)) return false;

  const isEdit       = Boolean(options?.isEdit);
  const content      = (message.content ?? '').trim();
  const lowerContent = content.toLowerCase();
  const hasBadWord   = (config.badWords || []).some((w) => w && lowerContent.includes(w.toLowerCase()));
  // Anti-link: bỏ qua nếu user có ManageMessages (đã check ở trên).
  // Regex chỉ match URL có domain thực (tránh false-positive với "https://" bare không có domain).
  const hasBlockedLink = config.antiLinkEnabled && /https?:\/\/\S+\.\S+|discord\.gg\/\S+/i.test(content);
  const now = Date.now();
  const isSpam = !isEdit && Boolean(config.moderation?.antiSpam) && checkAntiSpam(message.guild?.id, message.author?.id, now);

  if (!hasBadWord && !hasBlockedLink && !isSpam) return false;

  if (config.deleteBlockedMessages) {
    await message.delete().catch(() => null);
  }

  const noticeKey = `${message.guild?.id || 'global'}:${message.author?.id}`;
  const lastNotice = _spamNoticeCooldown.get(noticeKey) || 0;
  const shouldSendChannelNotice = !isSpam || (now - lastNotice) >= ANTI_SPAM_WINDOW_MS;

  if (shouldSendChannelNotice) {
    if (isSpam) _spamNoticeCooldown.set(noticeKey, now);
    const blocked = renderCommandResponse(config.blockedMessage, {
      client,
      config,
      args: '',
      context: {
        channelId: message.channel.id,
        guildName: message.guild.name,
        userId:    message.author.id,
        username:  message.author.username,
      },
    });
    await message.channel.send(blocked).catch(() => null);
  }

  const reasonLabel = isSpam ? 'spam' : (hasBlockedLink ? 'link' : 'bad word');
  await sendLog(
    message.guild,
    config,
    `AutoMod blocked ${message.author?.tag ?? message.author?.id}: ${reasonLabel}${isEdit ? ' (edited)' : ''}`
  );
  return true;
}

/**
 * Xử lý sự kiện MessageUpdate cho AutoMod:
 * - Hỗ trợ partial message (fetch nếu cần).
 * - Bỏ qua cập nhật không có editedTimestamp (embed unfurl, pin, v.v.).
 * - Bỏ qua tin của bot, DM, và cập nhật chỉ do embed (nội dung không đổi).
 * - Gọi runAutoMod với isEdit: true (không tính vào bộ đếm spam).
 */
export async function handleAutoModMessageUpdate(oldMessage, newMessage, { configStore, client, autoModFn = runAutoMod } = {}) {
  if (!newMessage) return false;

  let resolved = newMessage;
  if (resolved.partial) {
    resolved = await resolved.fetch?.().catch(() => null);
    if (!resolved) return false;
  }

  if (!resolved.guild || resolved.author?.bot) return false;

  // Bỏ qua cập nhật không phải chỉnh sửa nội dung (vd: embed unfurl trên partial message)
  if (!resolved.editedTimestamp) return false;

  // Nếu có oldMessage đầy đủ và nội dung không thay đổi → cập nhật chỉ do embed/metadata
  if (oldMessage && !oldMessage.partial && oldMessage.content === resolved.content) {
    return false;
  }

  const config = await configStore?.getGuildConfig?.(resolved.guild.id, { includeSecrets: false }).catch(() => null);
  if (!config || config.enabled === false) return false;

  return Boolean(await autoModFn(resolved, config, client, { isEdit: true }));
}

/**
 * Phản ứng emoji khi bot bị mention.
 * Không trả về boolean vì không cần return sớm — luôn fall-through.
 */
export async function runMentionReact(message, config, client) {
  if (!config.mentionReactEnabled || !config.mentionReactEmoji) return;

  const botId  = client.user.id;
  const content = message.content;
  const botRoles = message.guild.members.me?.roles.cache;

  const mentionedBot =
    message.mentions.users.has(botId) ||
    content.includes(`<@${botId}>`) ||
    content.includes(`<@!${botId}>`);
  const mentionedViaRole = botRoles
    ? message.mentions.roles.some((r) => botRoles.has(r.id))
    : false;

  if (!mentionedBot && !mentionedViaRole) return;

  const resolveEmoji = (raw, guild) => {
    const s = raw.trim();
    if (/^<a?:\w+:\d+>$/.test(s)) return s;
    const name  = s.replace(/^:(.+):$/, '$1');
    const found = guild.emojis.cache.find(
      (e) => e.name.toLowerCase() === name.toLowerCase()
    );
    return found ?? s;
  };

  const emoji = resolveEmoji(config.mentionReactEmoji, message.guild);
  await message.react(emoji).catch((err) => {
    console.error('[mention-react] Failed:', err.message, '| raw:', config.mentionReactEmoji);
  });
}
