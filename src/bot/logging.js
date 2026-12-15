import { PermissionFlagsBits } from 'discord.js';
import { canBotExecuteInChannel } from '../commandAccess.js';

export function formatMessage(template, member) {
  return template
    .replaceAll('{user}', `<@${member.id}>`)
    .replaceAll('{username}', member.user.username)
    .replaceAll('{server}', member.guild.name);
}

export async function sendLog(guild, config, message) {
  if (!config.logChannelId) {
    return;
  }

  const channel = await guild.channels.fetch(config.logChannelId).catch(() => null);
  if (channel?.isTextBased()) {
    const perm = canBotExecuteInChannel(channel, [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages
    ], { failClosed: true });
    if (!perm.ok) {
      console.warn(`[logging] Cannot send audit log to #${channel.name || channel.id}: ${perm.reason}`);
      return;
    }
    await channel.send(message).catch((err) => {
      console.warn(`[logging] Failed to send audit log to #${channel.name || channel.id}:`, err.message);
    });
  }
}

export async function sendTicketLog(guild, config, message) {
  const channelId = config.ticketLogChannelId || config.logChannelId;
  if (!channelId) {
    return;
  }

  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (channel?.isTextBased()) {
    const perm = canBotExecuteInChannel(channel, [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages
    ], { failClosed: true });
    if (!perm.ok) {
      console.warn(`[logging] Cannot send ticket log to #${channel.name || channel.id}: ${perm.reason}`);
      return;
    }
    if (message && typeof message === 'object' && Array.isArray(message.files) && message.files.length > 0) {
      const attachPerm = canBotExecuteInChannel(channel, [PermissionFlagsBits.AttachFiles], { failClosed: false });
      if (!attachPerm.ok) {
        const { files: _files, ...withoutFiles } = message;
        await channel.send(withoutFiles).catch((err) => {
          console.warn(`[logging] Failed to send ticket log to #${channel.name || channel.id}:`, err.message);
        });
        return;
      }
    }
    await channel.send(message).catch((err) => {
      console.warn(`[logging] Failed to send ticket log to #${channel.name || channel.id}:`, err.message);
    });
  }
}

// ── Live System Console Logs ──────────────────────────────────────────────────

const LIVE_LOGS_KEY = 'logs:live';
const LIVE_LOGS_MAX = 150;
const LIVE_LOGS_TTL_S = 86_400;

const _inMemoryLiveLogs = [
  {
    id: 'sys-init',
    ts: new Date().toISOString(),
    type: 'INFO',
    message: 'System live telemetry log collector initialized',
    metadata: 'ENGINE_READY'
  }
];

const _sseSubscribers = new Set();

export function subscribeLiveLogs(cb) {
  _sseSubscribers.add(cb);
  return () => _sseSubscribers.delete(cb);
}

export async function pushLiveLog(redis, { type = 'INFO', message = '', metadata = '' }) {
  const item = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    ts: new Date().toISOString(),
    type: String(type).toUpperCase(),
    message: String(message),
    metadata: metadata ? String(metadata) : ''
  };

  _inMemoryLiveLogs.unshift(item);
  if (_inMemoryLiveLogs.length > 100) _inMemoryLiveLogs.pop();

  for (const cb of _sseSubscribers) {
    try { cb(item); } catch {}
  }

  if (redis) {
    const serialized = JSON.stringify(item);
    try {
      if (typeof redis.pipeline === 'function') {
        await redis.pipeline([
          ['LPUSH', LIVE_LOGS_KEY, serialized],
          ['LTRIM', LIVE_LOGS_KEY, 0, LIVE_LOGS_MAX - 1],
          ['EXPIRE', LIVE_LOGS_KEY, LIVE_LOGS_TTL_S],
        ]).catch(() => null);
      } else if (typeof redis.lpush === 'function') {
        await redis.lpush(LIVE_LOGS_KEY, serialized).catch(() => null);
        await redis.ltrim?.(LIVE_LOGS_KEY, 0, LIVE_LOGS_MAX - 1)?.catch?.(() => null);
        await redis.expire?.(LIVE_LOGS_KEY, LIVE_LOGS_TTL_S)?.catch?.(() => null);
      }
    } catch { /* non-fatal */ }
  }

  return item;
}

export async function getLiveLogs(redis = null) {
  if (redis && typeof redis.lrange === 'function') {
    try {
      const raw = await redis.lrange(LIVE_LOGS_KEY, 0, 99);
      if (Array.isArray(raw) && raw.length > 0) {
        const parsed = [];
        for (const entry of raw) {
          if (entry && typeof entry === 'object') {
            parsed.push(entry);
          } else if (typeof entry === 'string') {
            try {
              parsed.push(JSON.parse(entry));
            } catch { /* skip malformed entry */ }
          }
        }
        if (parsed.length > 0) return parsed;
      }
    } catch { /* fallback to memory */ }
  }
  return _inMemoryLiveLogs;
}
