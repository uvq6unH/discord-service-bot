import { pickBoolean, pickFlag } from './configPatch.js';
import { createUpstashFromEnv } from './upstash.js';
import {
  getSecretEncryptionKeys,
  encryptStringV2,
  decryptStringV2,
  decryptStringWithFallback,
} from './utils/secretCrypto.js';

import { defaultConfig, COMMAND_TYPES, builtInTypesByName } from './configDefaults.js';
import { createMutexPool } from './asyncMutex.js';
import { withRedisLock } from './distributedLock.js';
import { parseRedisImageRef, formatRedisImageRef } from './reminderImageStore.js';
import {
  DEFAULT_BIRTHDAY_ANNOUNCE_HOUR,
  DEFAULT_BIRTHDAY_ANNOUNCE_MINUTE,
  DEFAULT_BIRTHDAY_TEMPLATE,
  DEFAULT_BIRTHDAY_TEMPLATE_NO_AGE,
  DEFAULT_BIRTHDAY_TIMEZONE,
  isValidTimezone,
} from './birthdayStore.js';
const snowflakePattern = /^\d{17,20}$/;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function normalizeDailyTime(val, fallback = '08:00') {
  const clean = String(val ?? '').trim().slice(0, 5);
  return HHMM_RE.test(clean) ? clean : fallback;
}
export const CONFIG_INDEX_CACHE_TTL_MS = 5 * 60 * 1000;

function clone(value) {
  return structuredClone(value);
}

function normalizeEsportsLeagues(leagues) {
  if (!Array.isArray(leagues)) return defaultConfig.esportsLeagues;
  const valid = new Set(['lck', 'lcp', 'lpl', 'lec', 'lcs', 'worlds', 'msi', 'first_stand', 'ewc']);
  return Array.from(new Set(leagues.map(l => String(l).toLowerCase()).filter(l => valid.has(l))));
}

function normalizeAutoReplies(autoReplies) {
  if (!Array.isArray(autoReplies)) {
    return [];
  }

  return autoReplies
    .map((item) => ({
      keyword: String(item?.keyword ?? '').trim(),
      response: String(item?.response ?? '').trim()
    }))
    .filter((item) => item.keyword && item.response)
    .slice(0, 50);
}

function parseIntOrDefault(val, fallback) {
  const n = Number.parseInt(val, 10);
  return Number.isFinite(n) ? n : fallback;
}

function parseFiniteOrDefault(val, fallback) {
  if (val === undefined || val === null || String(val).trim() === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function sanitizeHttpUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().slice(0, 500);
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return trimmed;
    }
  } catch {}
  return '';
}

function normalizeQuizScoring(val) {
  const d = defaultConfig.quizScoring;
  if (!val || typeof val !== 'object' || Array.isArray(val)) return d;
  return {
    guess1: Math.max(0, Math.min(10000, parseIntOrDefault(val.guess1, d.guess1))),
    guess2: Math.max(0, Math.min(10000, parseIntOrDefault(val.guess2, d.guess2))),
    guess3: Math.max(0, Math.min(10000, parseIntOrDefault(val.guess3, d.guess3))),
    guess4: Math.max(0, Math.min(10000, parseIntOrDefault(val.guess4, d.guess4))),
    guess5: Math.max(0, Math.min(10000, parseIntOrDefault(val.guess5, d.guess5))),
    guess6: Math.max(0, Math.min(10000, parseIntOrDefault(val.guess6, d.guess6))),
    guess7: Math.max(0, Math.min(10000, parseIntOrDefault(val.guess7, d.guess7))),
    guess8: Math.max(0, Math.min(10000, parseIntOrDefault(val.guess8, d.guess8))),
    fail: Math.max(0, Math.min(10000, parseIntOrDefault(val.fail, d.fail)))
  };
}

function normalizeBirthday(val, fallback = defaultConfig.birthday) {
  const d = defaultConfig.birthday;
  const base = fallback && typeof fallback === 'object' && !Array.isArray(fallback) ? fallback : d;
  const src = val && typeof val === 'object' && !Array.isArray(val) ? val : base;
  const rawChannelId = Object.prototype.hasOwnProperty.call(src, 'channelId') ? src.channelId : base.channelId;
  const rawRoleId = Object.prototype.hasOwnProperty.call(src, 'roleId') ? src.roleId : base.roleId;
  const rawTz = String(src.timezone ?? base.timezone ?? DEFAULT_BIRTHDAY_TIMEZONE).trim();
  const timeMatch = typeof src.announceTime === 'string' ? HHMM_RE.exec(src.announceTime.trim()) : null;
  const parsedTimeHour = timeMatch ? Number(timeMatch[1]) : undefined;
  const parsedTimeMin = timeMatch ? Number(timeMatch[2]) : undefined;
  const rawHour = src.announceHour !== undefined
    ? Number(src.announceHour)
    : (parsedTimeHour ?? Number(base.announceHour ?? DEFAULT_BIRTHDAY_ANNOUNCE_HOUR));
  const cleanHour = Number.isInteger(rawHour) ? Math.max(0, Math.min(23, rawHour)) : DEFAULT_BIRTHDAY_ANNOUNCE_HOUR;
  const rawMinute = src.announceMinute !== undefined
    ? Number(src.announceMinute)
    : (parsedTimeMin ?? Number(base.announceMinute ?? DEFAULT_BIRTHDAY_ANNOUNCE_MINUTE));
  const cleanMinute = Number.isInteger(rawMinute) ? Math.max(0, Math.min(59, rawMinute)) : DEFAULT_BIRTHDAY_ANNOUNCE_MINUTE;
  const msgWithAge = src.messageTemplate !== undefined ? String(src.messageTemplate).slice(0, 1000) : String(base.messageTemplate ?? DEFAULT_BIRTHDAY_TEMPLATE);
  const msgNoAge = src.messageTemplateNoAge !== undefined ? String(src.messageTemplateNoAge).slice(0, 1000) : String(base.messageTemplateNoAge ?? DEFAULT_BIRTHDAY_TEMPLATE_NO_AGE);
  return {
    enabled: pickBoolean(src, 'enabled', base),
    channelId: normalizeSnowflakeId(rawChannelId ?? ''),
    roleId: normalizeSnowflakeId(rawRoleId ?? ''),
    timezone: isValidTimezone(rawTz) ? rawTz : DEFAULT_BIRTHDAY_TIMEZONE,
    announceHour: cleanHour,
    announceMinute: cleanMinute,
    messageTemplate: msgWithAge || DEFAULT_BIRTHDAY_TEMPLATE,
    messageTemplateNoAge: msgNoAge || DEFAULT_BIRTHDAY_TEMPLATE_NO_AGE,
  };
}

function normalizeMusic(val, fallback = defaultConfig.music) {
  const d = defaultConfig.music;
  const base = fallback && typeof fallback === 'object' && !Array.isArray(fallback) ? fallback : d;
  if (!val || typeof val !== 'object' || Array.isArray(val)) {
    const rawStayId = String(base.stay247ChannelId ?? '').trim();
    return {
      defaultVolume: Math.max(0, Math.min(100, parseIntOrDefault(base.defaultVolume, d.defaultVolume))),
      stay247Enabled: Boolean(base.stay247Enabled),
      stay247ChannelId: snowflakePattern.test(rawStayId) ? rawStayId : '',
    };
  }
  const hasStayChannel = Object.prototype.hasOwnProperty.call(val, 'stay247ChannelId');
  const rawChannelId = String(hasStayChannel ? val.stay247ChannelId ?? '' : base.stay247ChannelId ?? '').trim();
  const normalizedChannelId = rawChannelId === '' ? '' : (snowflakePattern.test(rawChannelId) ? rawChannelId : '');
  const stay247Enabled = Object.prototype.hasOwnProperty.call(val, 'stay247Enabled')
    ? Boolean(val.stay247Enabled)
    : Boolean(base.stay247Enabled);
  return {
    defaultVolume: Math.max(0, Math.min(100, parseIntOrDefault(val.defaultVolume, base.defaultVolume ?? d.defaultVolume))),
    stay247Enabled: stay247Enabled && Boolean(normalizedChannelId),
    stay247ChannelId: normalizedChannelId,
  };
}

function normalizeModeration(val) {
  const d = defaultConfig.moderation;
  if (!val || typeof val !== 'object' || Array.isArray(val)) return d;
  return {
    enabled: pickBoolean(val, 'enabled', d),
    antiSpam: pickBoolean(val, 'antiSpam', d),
    antiLink: pickBoolean(val, 'antiLink', d),
    antiRaid: pickBoolean(val, 'antiRaid', d),
    warnThreshold: Math.max(1, Math.min(100, parseIntOrDefault(val.warnThreshold, d.warnThreshold)))
  };
}

const SOCIAL_PLATFORM_KEYS = ['tiktok', 'twitter', 'instagram', 'facebook', 'reddit', 'threads'];

function normalizeSocialEmbedFix(val, fallback = defaultConfig.socialEmbedFix) {
  const base = fallback && typeof fallback === 'object' && !Array.isArray(fallback)
    ? fallback
    : defaultConfig.socialEmbedFix;
  const fallbackPlatforms = base.platforms && typeof base.platforms === 'object'
    ? base.platforms
    : defaultConfig.socialEmbedFix.platforms;

  if (!val || typeof val !== 'object' || Array.isArray(val)) {
    return {
      enabled: pickBoolean(base, 'enabled', defaultConfig.socialEmbedFix),
      suppressOriginalEmbed: pickBoolean(base, 'suppressOriginalEmbed', defaultConfig.socialEmbedFix),
      platforms: Object.fromEntries(
        SOCIAL_PLATFORM_KEYS.map((key) => [key, pickBoolean(fallbackPlatforms, key, defaultConfig.socialEmbedFix.platforms)])
      ),
      ignoredChannelIds: Array.isArray(base.ignoredChannelIds)
        ? Array.from(new Set(base.ignoredChannelIds.map((id) => String(id ?? '').trim()).filter((id) => snowflakePattern.test(id)))).slice(0, 50)
        : []
    };
  }

  const rawPlatforms = val.platforms && typeof val.platforms === 'object' && !Array.isArray(val.platforms)
    ? val.platforms
    : {};
  const platforms = {};
  for (const key of SOCIAL_PLATFORM_KEYS) {
    platforms[key] = pickBoolean(rawPlatforms, key, fallbackPlatforms);
  }

  const ignoredSource = Array.isArray(val.ignoredChannelIds)
    ? val.ignoredChannelIds
    : (Array.isArray(base.ignoredChannelIds) ? base.ignoredChannelIds : []);
  const ignoredChannelIds = Array.from(
    new Set(ignoredSource.map((id) => String(id ?? '').trim()).filter((id) => snowflakePattern.test(id)))
  ).slice(0, 50);

  return {
    enabled: pickBoolean(val, 'enabled', base),
    suppressOriginalEmbed: pickBoolean(val, 'suppressOriginalEmbed', base),
    platforms,
    ignoredChannelIds
  };
}

function resolveSyncedModerationFlag(patchModVal, patchFlatVal, curModVal, curFlatVal, fallbackVal) {
  const modProvided = patchModVal !== undefined;
  const flatProvided = patchFlatVal !== undefined;
  const modChanged = modProvided && Boolean(patchModVal) !== Boolean(curModVal);
  const flatChanged = flatProvided && Boolean(patchFlatVal) !== Boolean(curFlatVal);
  if (flatChanged && !modChanged) return Boolean(patchFlatVal);
  if (modChanged && !flatChanged) return Boolean(patchModVal);
  if (modProvided) return Boolean(patchModVal);
  if (flatProvided) return Boolean(patchFlatVal);
  return Boolean(fallbackVal);
}

function normalizeReminders(reminders, previousReminders = []) {
  if (!Array.isArray(reminders)) {
    return [];
  }

  const prevById = new Map(
    (Array.isArray(previousReminders) ? previousReminders : [])
      .filter((r) => r && typeof r === 'object' && r.id)
      .map((r) => [String(r.id), r])
  );

  const seenIds = new Set();
  const seenContent = new Set();
  const result = [];

  for (const item of reminders) {
    // Backward-compat: migrate legacy single userId → userIds array
    let userIds;
    if (Array.isArray(item?.userIds)) {
      userIds = item.userIds.map(normalizeSnowflakeId).filter(Boolean);
    } else if (item?.userId) {
      const single = normalizeSnowflakeId(item.userId);
      userIds = single ? [single] : [];
    } else {
      userIds = [];
    }

    let roleIds;
    if (Array.isArray(item?.roleIds)) {
      roleIds = item.roleIds.map(normalizeSnowflakeId).filter(Boolean);
    } else if (item?.roleId) {
      const single = normalizeSnowflakeId(item.roleId);
      roleIds = single ? [single] : [];
    } else {
      roleIds = [];
    }

    const rawId = String(item?.id ?? '').trim();
    const id = rawId || `rem_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const channelId = normalizeSnowflakeId(item?.channelId);
    const message = String(item?.message ?? '').trim();
    let time = String(item?.time ?? '').trim();
    const repeat = ['none', 'hourly', 'daily', 'weekly', 'monthly'].includes(item?.repeat) ? item.repeat : 'none';
    const enabled = item?.enabled !== false;

    const trimmedImg = typeof item?.imageUrl === 'string' ? item.imageUrl.trim() : '';
    const redisImgId = parseRedisImageRef(trimmedImg);
    const imageUrl = redisImgId ? formatRedisImageRef(redisImgId) : sanitizeHttpUrl(trimmedImg);

    if (!id || !channelId || !message || !time) continue;

    // Deduplicate duplicate IDs only; preserve distinct IDs even if content matches
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const prev = prevById.get(id);
    if (prev && Number.isFinite(Number(prev.lastOccurrenceMs))) {
      const incomingMs = new Date(time).getTime();
      const prevMs = new Date(prev.time).getTime();
      // Guard inside distributed lock: if a stale Dashboard PUT carries the exact
      // pre-tick occurrence timestamp that the worker already fired and advanced,
      // preserve the worker's advanced `prev.time` so Split Mode cannot roll it back.
      if (Number.isFinite(incomingMs) && Number.isFinite(prevMs) && incomingMs === Number(prev.lastOccurrenceMs) && prevMs > incomingMs) {
        time = prev.time;
      }
    }

    // Deduplicate identical reminder occurrences (same channel, message, time, imageUrl)
    const contentKey = `${channelId}:${message}:${time}:${imageUrl}`;
    if (seenContent.has(contentKey)) continue;
    seenContent.add(contentKey);

    const incomingVersion = Number.isInteger(item?.version) && item.version >= 1 ? item.version : 1;
    let version = prev ? Math.max(Number(prev.version) || 1, incomingVersion) : incomingVersion;
    if (prev) {
      const changed =
        prev.channelId !== channelId ||
        prev.message !== message ||
        prev.time !== time ||
        prev.repeat !== repeat ||
        (prev.imageUrl || '') !== (imageUrl || '') ||
        (prev.enabled !== false) !== enabled ||
        JSON.stringify(prev.userIds ?? []) !== JSON.stringify(userIds) ||
        JSON.stringify(prev.roleIds ?? []) !== JSON.stringify(roleIds);
      if (changed) {
        version = Math.max(Number(prev.version) || 1, incomingVersion) + 1;
      }
    }

    const lastOccurrenceMs = Number.isFinite(Number(item?.lastOccurrenceMs))
      ? Number(item.lastOccurrenceMs)
      : (Number.isFinite(Number(prev?.lastOccurrenceMs)) ? Number(prev.lastOccurrenceMs) : undefined);

    const createdByUserId = normalizeSnowflakeId(item?.createdByUserId ?? prev?.createdByUserId);

    result.push({
      id,
      userIds,
      roleIds,
      channelId,
      message,
      time,
      repeat,
      imageUrl: imageUrl || '',
      enabled,
      version,
      ...(lastOccurrenceMs !== undefined ? { lastOccurrenceMs } : {}),
      ...(createdByUserId ? { createdByUserId } : {})
    });

    if (result.length >= 50) break;
  }

  return result;
}

function normalizeCounters(items, currentCounters = []) {
  if (!Array.isArray(items)) {
    return Array.isArray(currentCounters) ? currentCounters : [];
  }

  const currentMap = new Map((Array.isArray(currentCounters) ? currentCounters : []).map(c => [c?.id, c]));

  return items
    .filter(item => item && typeof item === 'object')
    .map(item => {
      const existing = currentMap.get(item.id);
      return {
        id: String(item.id || `counter_${item.type || 'members'}_${Date.now()}`),
        type: String(item.type || 'members'),
        channelNameTemplate: String(item.channelNameTemplate ?? existing?.channelNameTemplate ?? '').trim() || '👥 Members: {count}',
        isGoal: Boolean(item.isGoal ?? existing?.isGoal),
        goals: Array.isArray(item.goals)
          ? item.goals.map(Number).filter(n => Number.isInteger(n) && n > 0)
          : (Array.isArray(existing?.goals) ? existing.goals : []),
        currentGoalIndex: typeof item.currentGoalIndex === 'number'
          ? item.currentGoalIndex
          : (existing?.currentGoalIndex || 0),
        roleId: normalizeSnowflakeId(item.roleId || existing?.roleId),
        enabled: item.enabled !== false,
        channelId: item.channelId === null
          ? null
          : (normalizeSnowflakeId(item.channelId || existing?.channelId) || null),
        staticValue: typeof item.staticValue === 'number' ? item.staticValue : (existing?.staticValue ?? 0),
        lastSyncError: (item.lastSyncError !== undefined
          ? String(item.lastSyncError ?? '')
          : String(existing?.lastSyncError ?? '')).trim().slice(0, 200),
      };
    })
    .slice(0, 30);
}

function normalizeStringList(items, limit = 100) {
  if (!Array.isArray(items)) {
    return [];
  }

  return items.map((item) => String(item ?? '').trim()).filter(Boolean).slice(0, limit);
}

function normalizeSnowflakeId(value) {
  const id = String(value ?? '').trim();
  return snowflakePattern.test(id) ? id : '';
}

function normalizeSelfRoles(items) {
  if (!Array.isArray(items)) {
    return [];
  }

  return items
    .map((item) => ({
      label: String(item?.label ?? '').trim().slice(0, 80),
      roleId: normalizeSnowflakeId(item?.roleId),
      emoji: String(item?.emoji ?? '').trim().slice(0, 10),
      style: ['Primary', 'Secondary', 'Success', 'Danger'].includes(item?.style) ? item.style : 'Secondary'
    }))
    .filter((item) => item.label && item.roleId)
    .slice(0, 25);
}

const ALLOWED_SHOP_CURRENCIES = new Set(['silver', 'gold', 'diamond']);

function normalizeShopItems(items) {
  if (!Array.isArray(items)) return [];
  const seenIds = new Set();
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const roleId = normalizeSnowflakeId(item.roleId);
    const price = Math.round(Number(item.price));
    if (!roleId || !Number.isInteger(price) || price < 1 || price > 10_000_000) continue;
    const rawId = String(item.id ?? '').trim().slice(0, 48);
    const id = rawId && !seenIds.has(rawId) ? rawId : `shop_${roleId}_${out.length + 1}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const name = String(item.name ?? '').trim().slice(0, 60) || `Role ${out.length + 1}`;
    const currency = ALLOWED_SHOP_CURRENCIES.has(item.currency) ? item.currency : 'silver';
    const description = String(item.description ?? '').trim().slice(0, 160);
    const enabled = item.enabled !== false;
    out.push({ id, roleId, name, price, currency, description, enabled });
    if (out.length >= 25) break;
  }
  return out;
}

function normalizeLevelRoleRewards(rewards) {
  if (!Array.isArray(rewards)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rewards) {
    if (!item || typeof item !== 'object') continue;
    const level = Math.round(Number(item.level));
    const roleId = normalizeSnowflakeId(item.roleId);
    if (!roleId || !Number.isInteger(level) || level < 1 || level > 500) continue;
    const dedupeKey = `${level}:${roleId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({ level, roleId });
    if (out.length >= 25) break;
  }
  return out.sort((a, b) => a.level - b.level);
}

function normalizeSelfRolePanels(panels, fallbackSelfRoles = [], fallbackTitle = 'Choose roles', fallbackMessage = 'Click a button to toggle a role.') {
  if (!Array.isArray(panels) || panels.length === 0) {
    if (Array.isArray(fallbackSelfRoles) && fallbackSelfRoles.length > 0) {
      return [
        {
          id: 'panel_default',
          title: fallbackTitle || 'Choose roles',
          description: fallbackMessage || 'Click a button to toggle a role.',
          channelId: '',
          color: '#5865F2',
          thumbnailUrl: '',
          imageUrl: '',
          roles: normalizeSelfRoles(fallbackSelfRoles)
        }
      ];
    }
    return [];
  }

  return panels.slice(0, 10).map((panel, idx) => {
    const roles = Array.isArray(panel?.roles)
      ? panel.roles.map((r) => ({
          label: String(r?.label ?? '').trim().slice(0, 80),
          roleId: normalizeSnowflakeId(r?.roleId),
          emoji: String(r?.emoji ?? '').trim().slice(0, 10),
          style: ['Primary', 'Secondary', 'Success', 'Danger'].includes(r?.style) ? r.style : 'Secondary'
        })).filter(r => r.label && r.roleId).slice(0, 25)
      : [];

    return {
      id: String(panel?.id ?? `panel_${idx}`).trim(),
      title: String(panel?.title ?? '').trim().slice(0, 100) || 'Choose roles',
      description: String(panel?.description ?? '').trim().slice(0, 1000) || 'Click a button to toggle a role.',
      channelId: normalizeSnowflakeId(panel?.channelId),
      messageId: normalizeSnowflakeId(panel?.messageId),
      color: /^#[0-9A-Fa-f]{6}$/.test(String(panel?.color ?? '')) ? panel.color : '#5865F2',
      thumbnailUrl: sanitizeHttpUrl(panel?.thumbnailUrl),
      imageUrl: sanitizeHttpUrl(panel?.imageUrl),
      roles
    };
  });
}

function normalizeDisabledCommands(items) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  const result = [];
  for (const item of items) {
    const name = normalizeCommandName(item);
    if (name && !seen.has(name)) {
      seen.add(name);
      result.push(name);
      if (result.length >= 200) break;
    }
  }
  return result;
}

function normalizeCommandName(name) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\!+/, '')
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 32);
}

function normalizeCommands(commands, defaultFallback = []) {
  const source = Array.isArray(commands) ? commands : defaultFallback;
  const seen = new Set();
  const seenBuiltInTypes = new Set();

  return source
    .filter((item) => {
      const reqType = String(item?.type ?? '').trim().toLowerCase();
      const reqName = normalizeCommandName(item?.name);
      const reqResp = String(item?.response ?? '').trim();
      if (reqType === 'birthday' && reqName === 'birthday' && !reqResp) return false;
      return true;
    })
    .map((item) => {
      const name = normalizeCommandName(item?.name);
      const requestedType = String(item?.type ?? '').trim().toLowerCase();
      const builtInType = builtInTypesByName.get(name);
      const type = builtInType ?? (COMMAND_TYPES.has(requestedType) ? requestedType : 'custom');

      return {
        enabled: item?.enabled !== false,
        type,
        name,
        description: String(item?.description ?? '').trim().slice(0, 100),
        response: String(item?.response ?? '').trim().slice(0, 1800),
        allowedRoles: Array.isArray(item?.allowedRoles) ? item.allowedRoles.map((r) => String(r).trim()).filter(Boolean) : []
      };
    })
    .filter((item) => {
      // custom commands require a name, but can be saved with an empty response while being drafted
      if (!item.name || seen.has(item.name)) {
        return false;
      }
      if (item.type !== 'custom') {
        if (seenBuiltInTypes.has(item.type)) return false;
        seenBuiltInTypes.add(item.type);
      }
      seen.add(item.name);
      return true;
    })
    .slice(0, 100);
}

const COMMAND_TO_MODULE = {
  // core
  ping: 'core',
  help: 'core',
  config: 'core',
  server: 'core',
  user: 'core',
  avatar: 'core',
  say: 'core',
  announce: 'core',
  translate: 'core',
  duolingo: 'core',
  voice: 'core',
  setup: 'core',
  counters: 'core',
  remind: 'core',
  rememberbirthday: 'core',
  forgetbirthday: 'core',
  nextbirthdays: 'core',
  setuserbirthday: 'core',
  unsetuserbirthday: 'core',
  esports: 'riot',
  
  // moderation
  purge: 'moderation',
  warn: 'moderation',
  kick: 'moderation',
  ban: 'moderation',
  timeout: 'moderation',
  warnings: 'moderation',
  clearwarns: 'moderation',
  ticketpanel: 'moderation',
  rolepanel: 'moderation',
  
  // levels
  rank: 'levels',
  leaderboard: 'levels',
  
  // economy
  balance: 'economy',
  daily: 'economy',
  pay: 'economy',
  shop: 'economy',
  economyleaderboard: 'economy',
  blackjack: 'economy',
  poker: 'economy',
  coinflip: 'economy',
  dice: 'economy',
  slots: 'economy',
  taixiu: 'economy',
  ecoadd: 'economy',
  ecoset: 'economy',
  ecoremove: 'economy',
  
  // riot
  lsd: 'riot',
  lolprofile: 'riot',
  lolmatch: 'riot',
  lolchamp: 'riot',
  lolitem: 'riot',
  lolrunes: 'riot',
  lolpatch: 'riot',
  lollink: 'riot',
  lolunlink: 'riot',
  tftlsd: 'riot',
  tftprofile: 'riot',
  tftmatch: 'riot',
  tftlink: 'riot',
  tftunlink: 'riot',
  lolquiz: 'riot',
  
  // music
  musicplay: 'music',
  musicskip: 'music',
  musicstop: 'music',
  musicpause: 'music',
  musicresume: 'music',
  musicloop: 'music',
  musicqueue: 'music',
  musicnp: 'music',
  musicvolume: 'music',
  musicremove: 'music',
  musicautoplay: 'music',
  music247: 'music'
};

function getModuleCommands(stored, moduleName, defaultModuleCommands) {
  if (stored?.[moduleName] && Array.isArray(stored[moduleName].commands)) {
    return stored[moduleName].commands;
  }
  
  if (Array.isArray(stored?.commands) && stored.commands.length > 0) {
    const moduleCommands = stored.commands.filter((cmd) => {
      const type = String(cmd?.type ?? '').trim().toLowerCase();
      const mappedModule = COMMAND_TO_MODULE[type] || (type === 'custom' ? 'core' : 'core');
      return mappedModule === moduleName;
    });
    if (moduleCommands.length > 0) {
      return moduleCommands;
    }
  }
  
  return defaultModuleCommands;
}

function normalizeEsportsLeagueRoles(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const clean = {};
  for (const [key, val] of Object.entries(obj)) {
    if (typeof key === 'string' && typeof val === 'string') {
      const cleanKey = key.toLowerCase().trim();
      const cleanVal = normalizeSnowflakeId(val);
      if (cleanKey && cleanVal) clean[cleanKey] = cleanVal;
    }
  }
  return clean;
}

function mergeModuleCommands(storedCommands, defaultModuleCommands, moduleName) {
  const merged = [...(Array.isArray(storedCommands) ? storedCommands : (defaultModuleCommands || []))];
  const existingTypes = new Set(merged.map((command) => String(command?.type ?? '').toLowerCase()).filter(Boolean));
  const existingNames = new Set(merged.map((command) => normalizeCommandName(command?.name)).filter(Boolean));

  for (const command of (defaultModuleCommands || [])) {
    if (!existingTypes.has(command.type) && !existingNames.has(command.name)) {
      merged.push(command);
    }
  }

  if (moduleName === 'core') {
    for (const command of merged) {
      if (command.type === 'config' && command.response && !command.response.includes('{riotKeyStatus}')) {
        command.response = command.response + '\nRiot API: {riotKeyStatus}\nTFT API: {tftKeyStatus}';
      }
    }
  }

  return merged;
}

function resolveSecretPatch(patchValue, currentValue, clearFlag = false) {
  if (clearFlag === true || patchValue === null) {
    return '';
  }
  if (typeof patchValue !== 'string') {
    return currentValue ?? '';
  }

  const nextValue = patchValue.trim();
  return nextValue ? nextValue.slice(0, 100) : (currentValue ?? '');
}

function redactServerConfigSecrets(cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  const copy = { ...cfg };
  delete copy.riotApiKey;
  delete copy.tftApiKey;
  return copy;
}

function readStoredApiSecrets(stored) {
  const riotApiKey = String(stored?.riotApiKey ?? '').trim();
  const tftApiKey = String(stored?.tftApiKey ?? '').trim();
  const out = {};
  if (riotApiKey) out.riotApiKey = riotApiKey;
  if (tftApiKey) out.tftApiKey = tftApiKey;
  return out;
}

function decryptGuildSecretsWithFallback(payload, keys, guildId = '') {
  const res = decryptStringWithFallback(payload, keys, guildId, { allowLegacyV1: true });
  if (!res) {
    if (keys?.primaryKey) {
      console.warn(`[ConfigStore] Failed to decrypt guild secrets${guildId ? ` for guild ${guildId}` : ''} (auth-tag or key mismatch).`);
    }
    return null;
  }
  try {
    return { secrets: readStoredApiSecrets(JSON.parse(res.value)), usedFallback: res.usedFallback };
  } catch {
    console.warn(`[ConfigStore] Failed to parse decrypted guild secrets${guildId ? ` for guild ${guildId}` : ''}.`);
    return null;
  }
}

export function encryptGuildSecrets(secrets, keyBuf, guildId = '') {
  const plaintext = JSON.stringify({
    riotApiKey: secrets?.riotApiKey || undefined,
    tftApiKey: secrets?.tftApiKey || undefined,
  });
  return encryptStringV2(plaintext, keyBuf, guildId);
}

export function decryptGuildSecrets(payload, keyBuf, guildId = '') {
  const decrypted = decryptStringV2(payload, keyBuf, guildId, { allowLegacyV1: true });
  if (decrypted === null) return null;
  try {
    const parsed = JSON.parse(decrypted);
    return readStoredApiSecrets(parsed);
  } catch {
    return null;
  }
}

export const REGISTER_CONFIG_INDEX_LUA = `
local raw = redis.call('GET', KEYS[1])
local ids = {}
if raw and raw ~= '' then
  local ok, decoded = pcall(cjson.decode, raw)
  if ok and type(decoded) == 'table' then
    ids = decoded
  else
    return redis.error_reply('ERR_CORRUPT_CONFIG_INDEX')
  end
end
local target = ARGV[1]
local found = false
for i = 1, #ids do
  if tostring(ids[i]) == target then
    found = true
    break
  end
end
if not found then
  table.insert(ids, target)
  redis.call('SET', KEYS[1], cjson.encode(ids))
end
return cjson.encode(ids)
`;

export class ConfigStore {
  constructor(_filePath, redisClient = null) {
    // _filePath kept for API compat but ignored — storage is Upstash Redis.
    const resolvedRedis = (redisClient && typeof redisClient.get === 'function')
      ? redisClient
      : (redisClient?.redis && typeof redisClient.redis.get === 'function')
        ? redisClient.redis
        : createUpstashFromEnv();
    this._redis = resolvedRedis;
    if (!this._redis) {
      throw new Error('ConfigStore requires UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.');
    }
    this._KEY_INDEX = 'config:_index';        // SET of guildIds
    this._keyFor = (guildId) => `config:guild:${guildId}`;
    this.cache = {};
    /** @type {Map<string, number>} */
    this._cacheTimestamps = new Map();
    /** @type {Map<string, { riotApiKey?: string, tftApiKey?: string }>} */
    this._runtimeSecrets = new Map();
    /** @type {Set<string>} */
    this._legacyEncryptedGuilds = new Set();
    /** @type {Set<string>} */
    this._knownIndexIds = new Set();
    this._indexFetchedAt = 0;
    this._secretsKeyFor = (guildId) => `config:secrets:${guildId}`;
    this._saveQueue = Promise.resolve();
    this._withLock = createMutexPool();
    this.ready = this.load();
  }

  async _withDistributedLock(guildId, fn) {
    if (this._redis) {
      return this._withLock(guildId, async () => {
        return withRedisLock(this._redis, `lock:config:${guildId}`, 10, async () => {
          return fn();
        }, { waitMs: 5000 });
      });
    }
    return this._withLock(guildId, fn);
  }

  _applyRuntimeSecrets(guildId, config) {
    const runtime = this._runtimeSecrets.get(guildId);
    if (runtime?.riotApiKey) {
      config.riotApiKey = runtime.riotApiKey;
    }
    if (runtime?.tftApiKey) {
      config.tftApiKey = runtime.tftApiKey;
    }
    if (!config.riotApiKey && process.env.RIOT_API_KEY) {
      config.riotApiKey = process.env.RIOT_API_KEY.trim();
    }
    if (!config.tftApiKey && process.env.TFT_API_KEY) {
      config.tftApiKey = process.env.TFT_API_KEY.trim();
    }
    return config;
  }

  _migrateSecretsOffDisk() {
    let migrated = false;
    for (const [guildId, stored] of Object.entries(this.cache)) {
      const secrets = readStoredApiSecrets(stored);
      if (!secrets.riotApiKey && !secrets.tftApiKey) {
        continue;
      }
      const existing = this._runtimeSecrets.get(guildId) ?? {};
      this._runtimeSecrets.set(guildId, {
        riotApiKey: secrets.riotApiKey ?? existing.riotApiKey,
        tftApiKey: secrets.tftApiKey ?? existing.tftApiKey
      });
      delete stored.riotApiKey;
      delete stored.tftApiKey;
      migrated = true;
    }
    if (migrated) {
      console.warn('[ConfigStore] Riot API keys were removed from disk config and kept in memory only. Use RIOT_API_KEY/TFT_API_KEY env vars for persistence across restarts.');
    }
    return migrated;
  }

  // Serialize one guild's config for storage (strip secrets, add status flags)
  _serializeForStorage(guildId, stored) {
    const { riotApiKey, tftApiKey, ...rest } = stored;
    return {
      ...rest,
      riotApiKeyConfigured: Boolean(this._runtimeSecrets.get(guildId)?.riotApiKey ?? riotApiKey),
      tftApiKeyConfigured: Boolean(this._runtimeSecrets.get(guildId)?.tftApiKey ?? tftApiKey)
    };
  }

  async _fetchGuildWithRetry(guildId, attempts = 3) {
    for (let i = 0; i < attempts; i++) {
      try {
        const val = await this._redis.get(this._keyFor(guildId));
        if (!val) return null;
        const stored = JSON.parse(val);
        delete stored.riotApiKeyConfigured;
        delete stored.tftApiKeyConfigured;
        return [guildId, stored];
      } catch (err) {
        if (i < attempts - 1) {
          const delay = 500 * (i + 1);
          console.warn(`[ConfigStore] Retrying guild ${guildId} load (attempt ${i + 2}/${attempts}) after ${delay}ms: ${err.message}`);
          await new Promise((r) => setTimeout(r, delay));
        } else {
          console.error(`[ConfigStore] Failed to load guild ${guildId} after ${attempts} attempts: ${err.message}`);
        }
      }
    }
    return null;
  }

  async load() {
    try {
      // Load the index of all known guild IDs
      const raw = await this._redis.get(this._KEY_INDEX).catch(() => null);
      const guildIds = raw ? JSON.parse(raw) : [];

      if (guildIds.length === 0) {
        console.log('[ConfigStore] No guild configs in index — fresh start.');
        this.cache = {};
        return;
      }

      const entries = [];
      if (typeof this._redis.mget === 'function') {
        const CHUNK_SIZE = 50;
        for (let i = 0; i < guildIds.length; i += CHUNK_SIZE) {
          const chunk = guildIds.slice(i, i + CHUNK_SIZE);
          try {
            const raws = await this._redis.mget(...chunk.map((id) => this._keyFor(id)));
            for (let j = 0; j < chunk.length; j += 1) {
              const gId = chunk[j];
              const val = Array.isArray(raws) ? raws[j] : null;
              if (!val) continue;
              try {
                const parsed = typeof val === 'string' ? JSON.parse(val) : val;
                entries.push([gId, parsed]);
              } catch {
                const retryEntry = await this._fetchGuildWithRetry(gId);
                if (retryEntry) entries.push(retryEntry);
              }
            }
          } catch {
            // Per-chunk fallback keeps retry semantics on transient mget failures
            for (const gId of chunk) {
              const entry = await this._fetchGuildWithRetry(gId);
              if (entry) entries.push(entry);
            }
          }
        }
      } else {
        // Fallback for Redis mocks without mget
        for (const guildId of guildIds) {
          const entry = await this._fetchGuildWithRetry(guildId);
          if (entry) entries.push(entry);
        }
      }

      this.cache = Object.fromEntries(entries);
      const loadedAt = Date.now();
      for (const [gId] of entries) {
        this._cacheTimestamps.set(gId, loadedAt);
      }
      this._knownIndexIds = new Set(guildIds);
      this._indexFetchedAt = loadedAt;
      if (this._migrateSecretsOffDisk()) {
        await this._flushAll();
      }
      console.log(`[ConfigStore] Loaded ${Object.keys(this.cache).length}/${guildIds.length} guild config(s) from Redis.`);
    } catch (error) {
      console.warn(`[ConfigStore] Failed to load from Redis, starting empty. ${error.message}`);
      this.cache = {};
    }
  }

  async _flushAll() {
    const guildIds = Object.keys(this.cache);
    await Promise.all(
      guildIds.map((guildId) =>
        this._redis.set(this._keyFor(guildId), JSON.stringify(this._serializeForStorage(guildId, this.cache[guildId])))
      )
    );
    await this._redis.set(this._KEY_INDEX, JSON.stringify(guildIds));
  }

  // Save a single guild config to Redis (much cheaper than flushing all)
  async _saveGuild(guildId) {
    const stored = this.cache[guildId];
    if (!stored) return;
    await this._redis.set(this._keyFor(guildId), JSON.stringify(this._serializeForStorage(guildId, stored)));
    this._cacheTimestamps.set(guildId, Date.now());
    if (this._knownIndexIds.has(guildId)) return;

    // Atomically register new guildId into config:_index via Lua CAS (fallback to distributed lock)
    if (typeof this._redis.eval === 'function') {
      try {
        const res = await this._redis.eval(REGISTER_CONFIG_INDEX_LUA, 1, this._KEY_INDEX, String(guildId));
        if (typeof res === 'string') {
          const ids = JSON.parse(res);
          if (Array.isArray(ids) && ids.map(String).includes(String(guildId))) {
            for (const id of ids) this._knownIndexIds.add(id);
            this._indexFetchedAt = Date.now();
            return;
          }
        }
      } catch (luaErr) {
        if (!/NOSCRIPT|unknown command/i.test(String(luaErr?.message ?? ''))) {
          // If the index itself is corrupt or Redis failed non-trivially, let the caller see or lock fallback handle carefully
          if (/ERR_CORRUPT_CONFIG_INDEX/i.test(String(luaErr?.message ?? ''))) {
            throw luaErr;
          }
        }
      }
    }

    await withRedisLock(this._redis, 'lock:config:_index', 15, async () => {
      const raw = await this._redis.get(this._KEY_INDEX);
      const ids = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : [];
      if (Array.isArray(ids)) {
        for (const id of ids) this._knownIndexIds.add(id);
      }
      if (!Array.isArray(ids) || !ids.includes(guildId)) {
        const merged = Array.from(new Set([...(Array.isArray(ids) ? ids : []), guildId]));
        await this._redis.set(this._KEY_INDEX, JSON.stringify(merged));
      }
      this._knownIndexIds.add(guildId);
      this._indexFetchedAt = Date.now();
    }, { waitMs: 5000 });
  }

  save(guildId) {
    const opPromise = this._saveQueue.then(() =>
      guildId ? this._saveGuild(guildId) : this._flushAll()
    );
    // Keep internal save queue alive so one failure does not poison future writes,
    // while returning the rejecting opPromise so callers never mistake Redis errors for success.
    this._saveQueue = opPromise.catch((err) => {
      console.error('[ConfigStore] Save error:', err);
    });
    return opPromise;
  }

  async _commitGuildState(guildId, nextStored) {
    const clean = { ...nextStored };
    delete clean.commands;
    delete clean.guildId;
    delete clean.riotApiKey;
    delete clean.tftApiKey;
    delete clean.expectedConfigVersion;

    const hasPrev = Object.prototype.hasOwnProperty.call(this.cache, guildId);
    const prevCache = hasPrev ? this.cache[guildId] : undefined;
    const prevTs = this._cacheTimestamps.get(guildId);

    this.cache[guildId] = clean;
    try {
      await this.save(guildId);
    } catch (err) {
      // Roll back in-memory cache so process memory never diverges from Redis
      if (hasPrev) {
        this.cache[guildId] = prevCache;
      } else {
        delete this.cache[guildId];
      }
      if (prevTs !== undefined) {
        this._cacheTimestamps.set(guildId, prevTs);
      } else {
        this._cacheTimestamps.delete(guildId);
      }
      throw err;
    }
  }

  invalidate(guildId) {
    if (guildId) {
      delete this.cache[guildId];
      this._cacheTimestamps.delete(guildId);
    } else {
      this.cache = {};
      this._cacheTimestamps.clear();
    }
  }

  async getGuildConfig(guildId, options = {}) {
    await this.ready;
    const now = Date.now();
    const cacheTtlMs = Math.max(5_000, Number(process.env.CONFIG_CACHE_TTL_MS) || 60_000);
    const lastCached = this._cacheTimestamps.get(guildId) || 0;
    const isCacheStale = (now - lastCached) > cacheTtlMs;

    let stored = (options?.fresh || (this._redis && isCacheStale)) ? null : this.cache[guildId];
    if (!stored && this._redis) {
      const includeSecrets = options?.includeSecrets !== false;
      const encKeys = includeSecrets ? getSecretEncryptionKeys() : null;
      const shouldFetchSecrets = Boolean(encKeys?.primaryKey);
      let rawSecrets = undefined;
      let secretFetchFailed = false;

      if (shouldFetchSecrets && typeof this._redis.mget === 'function') {
        try {
          const pair = await this._redis.mget(this._keyFor(guildId), this._secretsKeyFor(guildId));
          const val = Array.isArray(pair) ? pair[0] : null;
          rawSecrets = Array.isArray(pair) ? pair[1] : null;
          if (val) {
            stored = typeof val === 'string' ? JSON.parse(val) : val;
            this.cache[guildId] = stored;
            this._cacheTimestamps.set(guildId, now);
          }
        } catch (err) {
          console.warn(`[ConfigStore] Failed to fetch fresh config for guild ${guildId}: ${err.message}`);
          stored = this.cache[guildId] ?? {};
          secretFetchFailed = true;
        }
      } else {
        try {
          const val = await this._redis.get(this._keyFor(guildId));
          if (val) {
            stored = typeof val === 'string' ? JSON.parse(val) : val;
            this.cache[guildId] = stored;
            this._cacheTimestamps.set(guildId, now);
          }
        } catch (err) {
          console.warn(`[ConfigStore] Failed to fetch fresh config for guild ${guildId}: ${err.message}`);
          stored = this.cache[guildId] ?? {};
        }
        if (shouldFetchSecrets) {
          try {
            rawSecrets = await this._redis.get(this._secretsKeyFor(guildId));
          } catch {
            secretFetchFailed = true;
          }
        }
      }

      if (shouldFetchSecrets && !secretFetchFailed) {
        try {
          if (rawSecrets) {
            const decrypted = decryptGuildSecretsWithFallback(rawSecrets, encKeys, guildId);
            if (decrypted?.secrets && (decrypted.secrets.riotApiKey || decrypted.secrets.tftApiKey)) {
              this._runtimeSecrets.set(guildId, decrypted.secrets);
              if (decrypted.usedFallback) {
                this._legacyEncryptedGuilds.add(guildId);
              } else {
                this._legacyEncryptedGuilds.delete(guildId);
              }
            }
          } else {
            this._runtimeSecrets.delete(guildId);
            this._legacyEncryptedGuilds.delete(guildId);
          }
        } catch { /* non-fatal */ }
      }
    }
    if (!stored) {
      stored = this.cache[guildId] ?? {};
    }

    let coreCmds = normalizeCommands(
      mergeModuleCommands(getModuleCommands(stored, 'core', defaultConfig.core?.commands), defaultConfig.core?.commands, 'core'),
      defaultConfig.core?.commands
    );
    let modCmds = normalizeCommands(
      mergeModuleCommands(getModuleCommands(stored, 'moderation', defaultConfig.moderation?.commands), defaultConfig.moderation?.commands, 'moderation'),
      defaultConfig.moderation?.commands
    );
    let levelsCmds = normalizeCommands(
      mergeModuleCommands(getModuleCommands(stored, 'levels', defaultConfig.levels?.commands), defaultConfig.levels?.commands, 'levels'),
      defaultConfig.levels?.commands
    );
    let ecoCmds = normalizeCommands(
      mergeModuleCommands(getModuleCommands(stored, 'economy', defaultConfig.economy?.commands), defaultConfig.economy?.commands, 'economy'),
      defaultConfig.economy?.commands
    );
    let riotCmds = normalizeCommands(
      mergeModuleCommands(getModuleCommands(stored, 'riot', defaultConfig.riot?.commands), defaultConfig.riot?.commands, 'riot'),
      defaultConfig.riot?.commands
    );
    let musicCmds = normalizeCommands(
      mergeModuleCommands(getModuleCommands(stored, 'music', defaultConfig.music?.commands), defaultConfig.music?.commands, 'music'),
      defaultConfig.music?.commands
    );

    const disabledSet = new Set(normalizeDisabledCommands(stored.disabledCommands ?? defaultConfig.disabledCommands));
    if (disabledSet.size > 0) {
      const applyDisabled = (arr) => arr.map((cmd) => (disabledSet.has(cmd.name) ? { ...cmd, enabled: false } : cmd));
      coreCmds = applyDisabled(coreCmds);
      modCmds = applyDisabled(modCmds);
      levelsCmds = applyDisabled(levelsCmds);
      ecoCmds = applyDisabled(ecoCmds);
      riotCmds = applyDisabled(riotCmds);
      musicCmds = applyDisabled(musicCmds);
    }
    for (const cmd of [...coreCmds, ...modCmds, ...levelsCmds, ...ecoCmds, ...riotCmds, ...musicCmds]) {
      if (cmd.enabled === false) {
        disabledSet.add(cmd.name);
      }
    }
    const mergedDisabledCommands = Array.from(disabledSet).slice(0, 200);

    const resolvedModeration = {
      ...normalizeModeration(stored.moderation ?? defaultConfig.moderation),
      commands: modCmds
    };
    if (stored.moderation?.enabled === undefined && stored.autoModEnabled !== undefined) {
      resolvedModeration.enabled = Boolean(stored.autoModEnabled);
    }
    if (stored.moderation?.antiLink === undefined && stored.antiLinkEnabled !== undefined) {
      resolvedModeration.antiLink = Boolean(stored.antiLinkEnabled);
    }

    const base = {
      guildId,
      ...clone(defaultConfig),
      ...clone(stored),
      core: {
        ...(defaultConfig.core ?? {}),
        ...(stored.core ?? {}),
        commands: coreCmds
      },
      moderation: resolvedModeration,
      levels: {
        ...(defaultConfig.levels ?? {}),
        ...(stored.levels ?? {}),
        commands: levelsCmds
      },
      economy: {
        ...(defaultConfig.economy ?? {}),
        ...(stored.economy ?? {}),
        commands: ecoCmds
      },
      riot: {
        ...(defaultConfig.riot ?? {}),
        ...(stored.riot ?? {}),
        commands: riotCmds
      },
      music: {
        ...normalizeMusic(stored.music ?? defaultConfig.music, defaultConfig.music),
        commands: musicCmds
      },
      commands: [
        ...coreCmds,
        ...modCmds,
        ...levelsCmds,
        ...ecoCmds,
        ...riotCmds,
        ...musicCmds
      ],
      disabledCommands: mergedDisabledCommands,
      badWords: normalizeStringList(stored.badWords ?? defaultConfig.badWords),
      selfRoles: normalizeSelfRoles(stored.selfRoles ?? defaultConfig.selfRoles),
      selfRolePanels: normalizeSelfRolePanels(stored.selfRolePanels, stored.selfRoles, stored.selfRolePanelTitle, stored.selfRolePanelMessage),
      shopItems: normalizeShopItems(stored.shopItems ?? defaultConfig.shopItems),
      levelRoleRewards: normalizeLevelRoleRewards(stored.levelRoleRewards ?? defaultConfig.levelRoleRewards),
      autoReplies: normalizeAutoReplies(stored.autoReplies ?? defaultConfig.autoReplies),
      socialEmbedFix: normalizeSocialEmbedFix(stored.socialEmbedFix ?? defaultConfig.socialEmbedFix),
      reminders: normalizeReminders(stored.reminders ?? defaultConfig.reminders),
      birthday: normalizeBirthday(stored.birthday ?? defaultConfig.birthday, defaultConfig.birthday),
      countersEnabled: pickBoolean(stored, 'countersEnabled', defaultConfig),
      counterCategoryId: normalizeSnowflakeId(stored.counterCategoryId ?? defaultConfig.counterCategoryId),
      counters: normalizeCounters(stored.counters),
      quizScoring: normalizeQuizScoring(stored.quizScoring ?? defaultConfig.quizScoring),
      esportsNotifyEnabled: pickBoolean(stored, 'esportsNotifyEnabled', defaultConfig),
      esportsChannelId: normalizeSnowflakeId(stored.esportsChannelId ?? defaultConfig.esportsChannelId),
      esportsLeagues: normalizeEsportsLeagues(stored.esportsLeagues ?? defaultConfig.esportsLeagues),
      esportsDailyTime: normalizeDailyTime(stored.esportsDailyTime, defaultConfig.esportsDailyTime ?? '08:00'),
      esportsPreMatchAlert: pickBoolean(stored, 'esportsPreMatchAlert', defaultConfig),
      esportsMatchResultAlert: pickBoolean(stored, 'esportsMatchResultAlert', defaultConfig),
      esportsLeagueRoles: normalizeEsportsLeagueRoles(stored.esportsLeagueRoles ?? defaultConfig.esportsLeagueRoles),
      lolEnabled: pickBoolean(stored, 'lolEnabled', defaultConfig),
      tftEnabled: pickBoolean(stored, 'tftEnabled', defaultConfig),
      autoModEnabled: resolvedModeration.enabled,
      antiLinkEnabled: resolvedModeration.antiLink,
      riotApiKey: '',
      tftApiKey: '',
      // musicEnabled defaulted false in older versions — force true unless admin
      // explicitly disabled it after the feature was properly introduced.
      musicEnabled: stored.musicEnabled ?? true,
      configVersion: Number.isInteger(Number(stored.configVersion)) && Number(stored.configVersion) >= 1
        ? Number(stored.configVersion)
        : 1,
    };
    return options?.includeSecrets === false ? base : this._applyRuntimeSecrets(guildId, base);
  }

  /**
   * Lightweight single-MGET pre-check for reminderWorker so idle ticks skip
   * distributed locks, secret reads, and per-guild Redis roundtrips when 0 reminders are due.
   */
  async peekGuildReminderConfigs(guildIds) {
    await this.ready;
    const ids = Array.isArray(guildIds) ? guildIds.filter(Boolean) : [];
    if (ids.length === 0) return [];

    const now = Date.now();
    const summaries = [];

    if (this._redis && typeof this._redis.mget === 'function') {
      try {
        const keys = ids.map((id) => this._keyFor(id));
        const rawValues = await this._redis.mget(...keys);
        for (let i = 0; i < ids.length; i += 1) {
          const guildId = ids[i];
          const val = Array.isArray(rawValues) ? rawValues[i] : null;
          let stored = null;
          if (val) {
            try {
              stored = typeof val === 'string' ? JSON.parse(val) : val;
            } catch {
              stored = null;
            }
          }
          if (stored && typeof stored === 'object') {
            this.cache[guildId] = stored;
            this._cacheTimestamps.set(guildId, now);
          } else {
            stored = this.cache[guildId] ?? {};
          }
          summaries.push({
            guildId,
            enabled: pickBoolean(stored, 'enabled', defaultConfig),
            remindersEnabled: pickBoolean(stored, 'remindersEnabled', defaultConfig),
            archived: Boolean(stored?.archived),
            reminders: normalizeReminders(stored?.reminders ?? defaultConfig.reminders),
          });
        }
        return summaries;
      } catch (err) {
        console.warn(`[ConfigStore] peekGuildReminderConfigs MGET fallback: ${err.message}`);
      }
    }

    for (const guildId of ids) {
      const cfg = await this.getGuildConfig(guildId, { fresh: true, includeSecrets: false });
      summaries.push({
        guildId,
        enabled: cfg.enabled !== false,
        remindersEnabled: cfg.remindersEnabled !== false,
        archived: Boolean(cfg.archived),
        reminders: Array.isArray(cfg.reminders) ? cfg.reminders : [],
      });
    }
    return summaries;
  }

  async updateGuildConfig(guildId, rawPatch, options = {}) {
    // Guard against prototype pollution from JSON body
    if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
      throw new Error('Invalid patch');
    }
    const patch = Object.fromEntries(
      Object.entries(rawPatch).filter(([k]) => !['__proto__', 'constructor', 'prototype'].includes(k))
    );
    const expectedVersion = options?.expectedVersion ?? patch.expectedConfigVersion;
    delete patch.expectedConfigVersion;

    return this._withDistributedLock(guildId, async () => {
      await this.ready;
      const current = await this.getGuildConfig(guildId, { fresh: true });
      const currentVersion = Number.isInteger(current.configVersion) && current.configVersion >= 1
        ? current.configVersion
        : 1;

      if (expectedVersion !== undefined && expectedVersion !== null) {
        const parsedExpected = Number(expectedVersion);
        if (!Number.isInteger(parsedExpected) || parsedExpected !== currentVersion) {
          const conflictErr = new Error(
            `Config version conflict: expected ${expectedVersion}, current is ${currentVersion}.`
          );
          conflictErr.code = 'CONFIG_VERSION_CONFLICT';
          conflictErr.status = 409;
          conflictErr.currentVersion = currentVersion;
          conflictErr.serverConfig = redactServerConfigSecrets(current);
          throw conflictErr;
        }
      }

      // Defense-in-depth: prevent stale full-array reminders writes from bypassing per-reminder versions
      if (Array.isArray(patch.reminders) && Array.isArray(current.reminders) && options?.enforceReminderVersions !== false) {
        const currentById = new Map(current.reminders.map((r) => [r.id, r]));
        for (const incoming of patch.reminders) {
          const existing = incoming?.id ? currentById.get(incoming.id) : null;
          if (!existing) continue;
          const existingVer = Number(existing.version) || 1;
          if (incoming.version !== undefined && Number(incoming.version) < existingVer) {
            // Allow untouched reminder whose ONLY difference is a Bot schedule advance
            // (exact match on admin-owned fields + incoming.time === existing.lastOccurrenceMs),
            // which normalizeReminders transparently upgrades to existing.time.
            const incomingMs = new Date(incoming.time).getTime();
            const isOnlyBotScheduleAdvance =
              Number.isFinite(Number(existing.lastOccurrenceMs)) &&
              Number.isFinite(incomingMs) &&
              incomingMs === Number(existing.lastOccurrenceMs) &&
              String(incoming.channelId ?? '').trim() === existing.channelId &&
              String(incoming.message ?? '').trim() === existing.message &&
              (incoming.repeat ?? 'none') === existing.repeat &&
              String(incoming.imageUrl ?? '').trim() === (existing.imageUrl || '') &&
              (incoming.enabled !== false) === (existing.enabled !== false) &&
              JSON.stringify(incoming.userIds ?? []) === JSON.stringify(existing.userIds ?? []) &&
              JSON.stringify(incoming.roleIds ?? []) === JSON.stringify(existing.roleIds ?? []);
            if (isOnlyBotScheduleAdvance) {
              continue;
            }
            const remConflictErr = new Error(
              `Reminder version conflict for ${incoming.id}: expected ${incoming.version}, current is ${existingVer}.`
            );
            remConflictErr.code = 'REMINDER_VERSION_CONFLICT';
            remConflictErr.status = 409;
            remConflictErr.reminderId = incoming.id;
            remConflictErr.currentVersion = existingVer;
            remConflictErr.serverConfig = redactServerConfigSecrets(current);
            throw remConflictErr;
          }
        }
      }
      const runtimeCurrent = this._runtimeSecrets.get(guildId) ?? {};
      const riotPatchSpecified = patch.riotApiKey !== undefined || patch.clearRiotApiKey === true;
      const tftPatchSpecified = patch.tftApiKey !== undefined || patch.clearTftApiKey === true;
      const nextRiotKey = resolveSecretPatch(patch.riotApiKey, runtimeCurrent.riotApiKey ?? '', patch.clearRiotApiKey === true);
      const nextTftKey = resolveSecretPatch(patch.tftApiKey, runtimeCurrent.tftApiKey ?? '', patch.clearTftApiKey === true);
      const runtimeNext = { ...runtimeCurrent };
      if (riotPatchSpecified) {
        if (nextRiotKey) runtimeNext.riotApiKey = nextRiotKey;
        else delete runtimeNext.riotApiKey;
      }
      if (tftPatchSpecified) {
        if (nextTftKey) runtimeNext.tftApiKey = nextTftKey;
        else delete runtimeNext.tftApiKey;
      }
      const { primaryKey: encKey } = getSecretEncryptionKeys();
      const shouldPersistSecrets = Boolean(
        encKey &&
        this._redis &&
        (riotPatchSpecified || tftPatchSpecified || this._legacyEncryptedGuilds.has(guildId))
      );

      const patchCommands = patch.commands;
      let nextCoreCmds = patch.core?.commands;
      let nextModCmds = patch.moderation?.commands;
      let nextLevelsCmds = patch.levels?.commands;
      let nextEcoCmds = patch.economy?.commands;
      let nextRiotCmds = patch.riot?.commands;
      let nextMusicCmds = patch.music?.commands;

      if (Array.isArray(patchCommands)) {
        const partitioned = {
          core: [], moderation: [], levels: [], economy: [], riot: [], music: []
        };
        for (const cmd of patchCommands) {
          const type = String(cmd?.type ?? '').trim().toLowerCase();
          const moduleName = COMMAND_TO_MODULE[type] || (type === 'custom' ? 'core' : 'core');
          if (partitioned[moduleName]) {
            partitioned[moduleName].push(cmd);
          }
        }
        
        if (nextCoreCmds === undefined) nextCoreCmds = partitioned.core;
        if (nextModCmds === undefined) nextModCmds = partitioned.moderation;
        if (nextLevelsCmds === undefined) nextLevelsCmds = partitioned.levels;
        if (nextEcoCmds === undefined) nextEcoCmds = partitioned.economy;
        if (nextRiotCmds === undefined) nextRiotCmds = partitioned.riot;
        if (nextMusicCmds === undefined) nextMusicCmds = partitioned.music;
      }

      if (nextCoreCmds === undefined) nextCoreCmds = current.core?.commands;
      if (nextModCmds === undefined) nextModCmds = current.moderation?.commands;
      if (nextLevelsCmds === undefined) nextLevelsCmds = current.levels?.commands;
      if (nextEcoCmds === undefined) nextEcoCmds = current.economy?.commands;
      if (nextRiotCmds === undefined) nextRiotCmds = current.riot?.commands;
      if (nextMusicCmds === undefined) nextMusicCmds = current.music?.commands;

      const hasCommandArrayPatch =
        Array.isArray(patchCommands) ||
        Array.isArray(patch.core?.commands) ||
        Array.isArray(patch.moderation?.commands) ||
        Array.isArray(patch.levels?.commands) ||
        Array.isArray(patch.economy?.commands) ||
        Array.isArray(patch.riot?.commands) ||
        Array.isArray(patch.music?.commands);

      let coreCmds = normalizeCommands(nextCoreCmds, defaultConfig.core?.commands);
      let modCmds = normalizeCommands(nextModCmds, defaultConfig.moderation?.commands);
      let levelsCmds = normalizeCommands(nextLevelsCmds, defaultConfig.levels?.commands);
      let ecoCmds = normalizeCommands(nextEcoCmds, defaultConfig.economy?.commands);
      let riotCmds = normalizeCommands(nextRiotCmds, defaultConfig.riot?.commands);
      let musicCmds = normalizeCommands(nextMusicCmds, defaultConfig.music?.commands);

      let nextDisabled;
      if (patch.disabledCommands !== undefined) {
        nextDisabled = normalizeDisabledCommands(patch.disabledCommands);
        const disabledSet = new Set(nextDisabled);
        const syncEnabled = (arr) => arr.map((cmd) => ({ ...cmd, enabled: !disabledSet.has(cmd.name) }));
        coreCmds = syncEnabled(coreCmds);
        modCmds = syncEnabled(modCmds);
        levelsCmds = syncEnabled(levelsCmds);
        ecoCmds = syncEnabled(ecoCmds);
        riotCmds = syncEnabled(riotCmds);
        musicCmds = syncEnabled(musicCmds);
      } else {
        const disabledSet = new Set(normalizeDisabledCommands(current.disabledCommands));
        if (hasCommandArrayPatch) {
          for (const cmd of [...coreCmds, ...modCmds, ...levelsCmds, ...ecoCmds, ...riotCmds, ...musicCmds]) {
            if (cmd.enabled === false) disabledSet.add(cmd.name);
            else disabledSet.delete(cmd.name);
          }
        }
        nextDisabled = Array.from(disabledSet).slice(0, 200);
      }

      const next = {
        ...current,
        enabled: pickBoolean(patch, 'enabled', current),
        prefix: String(patch.prefix ?? current.prefix).replace(/\s+/g, '').slice(0, 5) || defaultConfig.prefix,
        disabledCommands: nextDisabled,
        core: {
          ...(defaultConfig.core ?? {}),
          ...(patch.core ?? current.core ?? {}),
          commands: coreCmds
        },
        levels: {
          ...(defaultConfig.levels ?? {}),
          ...(patch.levels ?? current.levels ?? {}),
          commands: levelsCmds
        },
        economy: {
          ...(defaultConfig.economy ?? {}),
          ...(patch.economy ?? current.economy ?? {}),
          commands: ecoCmds
        },
        riot: {
          ...(defaultConfig.riot ?? {}),
          ...(patch.riot ?? current.riot ?? {}),
          commands: riotCmds
        },
        moderationEnabled: pickBoolean(patch, 'moderationEnabled', current),
        deleteBlockedMessages: pickFlag(patch, 'deleteBlockedMessages', current),
        badWords: normalizeStringList(patch.badWords ?? current.badWords),
        blockedMessage: String(patch.blockedMessage ?? current.blockedMessage ?? '').trim().slice(0, 500) || defaultConfig.blockedMessage,
        rolesEnabled: pickBoolean(patch, 'rolesEnabled', current),
        autoRoleId: normalizeSnowflakeId(patch.autoRoleId ?? current.autoRoleId),
        selfRolePanelTitle: String(patch.selfRolePanelTitle ?? current.selfRolePanelTitle ?? '').trim().slice(0, 100) || defaultConfig.selfRolePanelTitle,
        selfRolePanelMessage: String(patch.selfRolePanelMessage ?? current.selfRolePanelMessage ?? '').trim().slice(0, 1000) || defaultConfig.selfRolePanelMessage,
        selfRoles: normalizeSelfRoles(patch.selfRoles ?? current.selfRoles),
        selfRolePanels: normalizeSelfRolePanels(patch.selfRolePanels ?? current.selfRolePanels, patch.selfRoles ?? current.selfRoles, current.selfRolePanelTitle, current.selfRolePanelMessage),
        ticketsEnabled: pickBoolean(patch, 'ticketsEnabled', current),
        ticketCategoryId: normalizeSnowflakeId(patch.ticketCategoryId ?? current.ticketCategoryId),
        ticketLogChannelId: normalizeSnowflakeId(patch.ticketLogChannelId ?? current.ticketLogChannelId),
        ticketPanelTitle: String(patch.ticketPanelTitle ?? current.ticketPanelTitle ?? '').trim().slice(0, 100) || defaultConfig.ticketPanelTitle,
        ticketPanelMessage: String(patch.ticketPanelMessage ?? current.ticketPanelMessage ?? '').trim().slice(0, 1000) || defaultConfig.ticketPanelMessage,
        levelsEnabled: pickBoolean(patch, 'levelsEnabled', current),
        xpPerMessage: Math.max(1, Math.min(100, parseIntOrDefault(patch.xpPerMessage, current.xpPerMessage ?? defaultConfig.xpPerMessage))),
        levelUpMessage: String(patch.levelUpMessage ?? current.levelUpMessage ?? '').trim().slice(0, 500) || defaultConfig.levelUpMessage,
        levelUpAnnouncementEnabled: pickFlag(patch, 'levelUpAnnouncementEnabled', current, { defaultTrue: true }),
        levelUpAnnouncementChannelId: normalizeSnowflakeId(patch.levelUpAnnouncementChannelId ?? current.levelUpAnnouncementChannelId),
        xpBase: Math.max(1, Math.min(100000, parseIntOrDefault(patch.xpBase, current.xpBase ?? defaultConfig.xpBase))),
        xpExponent: Math.max(0.5, Math.min(10.0, parseFiniteOrDefault(patch.xpExponent, current.xpExponent ?? defaultConfig.xpExponent))),
        levelRoleRewards: patch.levelRoleRewards !== undefined
          ? normalizeLevelRoleRewards(patch.levelRoleRewards)
          : normalizeLevelRoleRewards(current.levelRoleRewards),
        economyEnabled: pickBoolean(patch, 'economyEnabled', current),
        shopItems: patch.shopItems !== undefined
          ? normalizeShopItems(patch.shopItems)
          : normalizeShopItems(current.shopItems),
        currencySilverName: String(patch.currencySilverName ?? current.currencySilverName ?? '').trim().slice(0, 40) || defaultConfig.currencySilverName,
        currencySilverIcon: String(patch.currencySilverIcon ?? current.currencySilverIcon ?? '').trim().slice(0, 8) || defaultConfig.currencySilverIcon,
        currencyGoldName: String(patch.currencyGoldName ?? current.currencyGoldName ?? '').trim().slice(0, 40) || defaultConfig.currencyGoldName,
        currencyGoldIcon: String(patch.currencyGoldIcon ?? current.currencyGoldIcon ?? '').trim().slice(0, 8) || defaultConfig.currencyGoldIcon,
        currencyDiamondName: String(patch.currencyDiamondName ?? current.currencyDiamondName ?? '').trim().slice(0, 40) || defaultConfig.currencyDiamondName,
        currencyDiamondIcon: String(patch.currencyDiamondIcon ?? current.currencyDiamondIcon ?? '').trim().slice(0, 8) || defaultConfig.currencyDiamondIcon,
        dailyEnabled: pickFlag(patch, 'dailyEnabled', current),
        dailyCooldownHours: Math.max(1, Math.min(168, parseIntOrDefault(patch.dailyCooldownHours, current.dailyCooldownHours ?? defaultConfig.dailyCooldownHours))),
        dailyResetUtcOffset: Math.max(-720, Math.min(840, Math.round(parseFiniteOrDefault(patch.dailyResetUtcOffset, current.dailyResetUtcOffset ?? defaultConfig.dailyResetUtcOffset)))),
        dailySilverAmount: Math.max(0, Math.min(1000000, parseIntOrDefault(patch.dailySilverAmount, current.dailySilverAmount ?? 0))),
        dailyGoldAmount: Math.max(0, Math.min(1000000, parseIntOrDefault(patch.dailyGoldAmount, current.dailyGoldAmount ?? 0))),
        dailyDiamondAmount: Math.max(0, Math.min(1000000, parseIntOrDefault(patch.dailyDiamondAmount, current.dailyDiamondAmount ?? 0))),
        blackjackEnabled: pickFlag(patch, 'blackjackEnabled', current),
        blackjackMinBet: Math.max(1, Math.min(1000000, parseIntOrDefault(patch.blackjackMinBet, current.blackjackMinBet ?? defaultConfig.blackjackMinBet))),
        blackjackMaxBet: Math.max(1, Math.min(1000000, parseIntOrDefault(patch.blackjackMaxBet, current.blackjackMaxBet ?? defaultConfig.blackjackMaxBet))),
        pokerEnabled: pickFlag(patch, 'pokerEnabled', current),
        pokerMinBet: Math.max(1, Math.min(1000000, parseIntOrDefault(patch.pokerMinBet, current.pokerMinBet ?? defaultConfig.pokerMinBet))),
        pokerMaxBet: Math.max(1, Math.min(1000000, parseIntOrDefault(patch.pokerMaxBet, current.pokerMaxBet ?? defaultConfig.pokerMaxBet))),
        coinflipEnabled: pickFlag(patch, 'coinflipEnabled', current),
        coinflipMinBet: Math.max(1, Math.min(1000000, parseIntOrDefault(patch.coinflipMinBet, current.coinflipMinBet ?? defaultConfig.coinflipMinBet))),
        coinflipMaxBet: Math.max(1, Math.min(1000000, parseIntOrDefault(patch.coinflipMaxBet, current.coinflipMaxBet ?? defaultConfig.coinflipMaxBet))),
        diceEnabled: pickFlag(patch, 'diceEnabled', current),
        diceMinBet: Math.max(1, Math.min(1000000, parseIntOrDefault(patch.diceMinBet, current.diceMinBet ?? defaultConfig.diceMinBet))),
        diceMaxBet: Math.max(1, Math.min(1000000, parseIntOrDefault(patch.diceMaxBet, current.diceMaxBet ?? defaultConfig.diceMaxBet))),
        slotsEnabled: pickFlag(patch, 'slotsEnabled', current),
        slotsMinBet: Math.max(1, Math.min(1000000, parseIntOrDefault(patch.slotsMinBet, current.slotsMinBet ?? defaultConfig.slotsMinBet))),
        slotsMaxBet: Math.max(1, Math.min(1000000, parseIntOrDefault(patch.slotsMaxBet, current.slotsMaxBet ?? defaultConfig.slotsMaxBet))),
        taixiuEnabled: pickFlag(patch, 'taixiuEnabled', current),
        taixiuMinBet: Math.max(1, Math.min(1000000, parseIntOrDefault(patch.taixiuMinBet, current.taixiuMinBet ?? defaultConfig.taixiuMinBet))),
        taixiuMaxBet: Math.max(1, Math.min(1000000, parseIntOrDefault(patch.taixiuMaxBet, current.taixiuMaxBet ?? defaultConfig.taixiuMaxBet))),
        announcementsEnabled: pickBoolean(patch, 'announcementsEnabled', current),
        announcementChannelId: normalizeSnowflakeId(patch.announcementChannelId ?? current.announcementChannelId),
        announcementMention: String(patch.announcementMention ?? current.announcementMention ?? '').trim().slice(0, 100),
        welcomeEnabled: pickBoolean(patch, 'welcomeEnabled', current),
        welcomeChannelId: normalizeSnowflakeId(patch.welcomeChannelId ?? current.welcomeChannelId),
        welcomeMessage: String(patch.welcomeMessage ?? current.welcomeMessage ?? '').trim().slice(0, 500) || defaultConfig.welcomeMessage,
        logChannelId: normalizeSnowflakeId(patch.logChannelId ?? current.logChannelId),
        autoReplyEnabled: pickBoolean(patch, 'autoReplyEnabled', current),
        autoReplies: normalizeAutoReplies(patch.autoReplies ?? current.autoReplies),
        mentionReactEnabled: pickBoolean(patch, 'mentionReactEnabled', current),
        mentionReactEmoji: String(patch.mentionReactEmoji ?? current.mentionReactEmoji ?? '👋').trim().slice(0, 32) || '👋',
        socialEmbedFix: patch.socialEmbedFix !== undefined
          ? normalizeSocialEmbedFix(patch.socialEmbedFix, current.socialEmbedFix)
          : normalizeSocialEmbedFix(current.socialEmbedFix),
        tempVcEnabled: pickBoolean(patch, 'tempVcEnabled', current),
        tempVcMasterChannelId: normalizeSnowflakeId(patch.tempVcMasterChannelId ?? current.tempVcMasterChannelId),
        tempVcCategoryId: normalizeSnowflakeId(patch.tempVcCategoryId ?? current.tempVcCategoryId),
        tempVcControlChannelId: normalizeSnowflakeId(patch.tempVcControlChannelId ?? current.tempVcControlChannelId),
        esportsNotifyEnabled: pickBoolean(patch, 'esportsNotifyEnabled', current),
        esportsChannelId: normalizeSnowflakeId(patch.esportsChannelId ?? current.esportsChannelId),
        esportsLeagues: normalizeEsportsLeagues(patch.esportsLeagues ?? current.esportsLeagues),
        esportsDailyTime: normalizeDailyTime(patch.esportsDailyTime, normalizeDailyTime(current.esportsDailyTime, defaultConfig.esportsDailyTime ?? '08:00')),
        esportsPreMatchAlert: pickBoolean(patch, 'esportsPreMatchAlert', current),
        esportsMatchResultAlert: pickBoolean(patch, 'esportsMatchResultAlert', current),
        esportsLeagueRoles: normalizeEsportsLeagueRoles(patch.esportsLeagueRoles ?? current.esportsLeagueRoles),
        remindersEnabled: pickBoolean(patch, 'remindersEnabled', current),
        reminders: patch.reminders !== undefined
          ? normalizeReminders(patch.reminders, current.reminders)
          : normalizeReminders(current.reminders),
        countersEnabled: pickBoolean(patch, 'countersEnabled', current),
        counterCategoryId: patch.counterCategoryId === null || patch.counterCategoryId === ''
          ? ''
          : normalizeSnowflakeId(patch.counterCategoryId ?? current.counterCategoryId),
        counters: normalizeCounters(patch.counters !== undefined ? patch.counters : current.counters, current.counters),
        musicEnabled: pickBoolean(patch, 'musicEnabled', current),
        musicPrefix: String(patch.musicPrefix ?? current.musicPrefix ?? 'hb').trim().slice(0, 10) || 'hb',
        quizScoring: normalizeQuizScoring(patch.quizScoring ?? current.quizScoring),
        lolEnabled: pickBoolean(patch, 'lolEnabled', current),
        tftEnabled: pickBoolean(patch, 'tftEnabled', current),
        music: {
          ...normalizeMusic(patch.music ?? current.music, current.music ?? defaultConfig.music),
          commands: musicCmds
        },
        birthday: normalizeBirthday(
          patch.birthday !== undefined ? { ...(current.birthday ?? {}), ...(patch.birthday ?? {}) } : current.birthday,
          current.birthday ?? defaultConfig.birthday
        ),
        moderation: (() => {
          const nextMod = normalizeModeration(patch.moderation ?? current.moderation);
          nextMod.enabled = resolveSyncedModerationFlag(
            patch.moderation?.enabled,
            patch.autoModEnabled,
            current.moderation?.enabled,
            current.autoModEnabled,
            nextMod.enabled
          );
          nextMod.antiLink = resolveSyncedModerationFlag(
            patch.moderation?.antiLink,
            patch.antiLinkEnabled,
            current.moderation?.antiLink,
            current.antiLinkEnabled,
            nextMod.antiLink
          );
          return {
            ...nextMod,
            commands: modCmds
          };
        })(),
        autoModEnabled: resolveSyncedModerationFlag(
          patch.moderation?.enabled,
          patch.autoModEnabled,
          current.moderation?.enabled,
          current.autoModEnabled,
          current.moderation?.enabled ?? current.autoModEnabled
        ),
        antiLinkEnabled: resolveSyncedModerationFlag(
          patch.moderation?.antiLink,
          patch.antiLinkEnabled,
          current.moderation?.antiLink,
          current.antiLinkEnabled,
          current.moderation?.antiLink ?? current.antiLinkEnabled
        ),
        archived: pickBoolean(patch, 'archived', current),
        archivedAt: patch.archived !== undefined ? (patch.archived ? (current.archivedAt || Date.now()) : null) : (current.archivedAt ?? null),
        configVersion: currentVersion + 1
      };

      const prevRuntimeHad = this._runtimeSecrets.has(guildId);
      const prevRuntimeVal = this._runtimeSecrets.get(guildId);
      const hasAnyRuntimeSecret = Boolean(runtimeNext.riotApiKey || runtimeNext.tftApiKey);
      if (hasAnyRuntimeSecret) {
        const cleanRuntime = {};
        if (runtimeNext.riotApiKey) cleanRuntime.riotApiKey = runtimeNext.riotApiKey;
        if (runtimeNext.tftApiKey) cleanRuntime.tftApiKey = runtimeNext.tftApiKey;
        this._runtimeSecrets.set(guildId, cleanRuntime);
      } else {
        this._runtimeSecrets.delete(guildId);
      }
      try {
        await this._commitGuildState(guildId, next);

        // Persist secrets strictly after config commit succeeds; never swallow write errors
        if (shouldPersistSecrets) {
          if (hasAnyRuntimeSecret) {
            await this._redis.set(this._secretsKeyFor(guildId), encryptGuildSecrets(runtimeNext, encKey, guildId));
          } else {
            await this._redis.del(this._secretsKeyFor(guildId));
          }
          this._legacyEncryptedGuilds.delete(guildId);
        }
      } catch (persistErr) {
        if (prevRuntimeHad) this._runtimeSecrets.set(guildId, prevRuntimeVal);
        else this._runtimeSecrets.delete(guildId);
        throw persistErr;
      }
      return this.getGuildConfig(guildId);
    }); // end _withLock
  }

  /**
   * Atomic per-reminder mutation executed inside a short guild config lock.
   * Never overwrites concurrent creations, edits, deletions, or disables on other reminders
   * or admin-owned fields of the target reminder.
   */
  async mutateReminder(guildId, reminderId, options = {}) {
    if (!guildId || !reminderId) {
      throw new Error('guildId and reminderId are required');
    }
    return this._withDistributedLock(guildId, async () => {
      await this.ready;
      const current = await this.getGuildConfig(guildId, { fresh: true });
      const list = Array.isArray(current.reminders) ? [...current.reminders] : [];
      const idx = list.findIndex((r) => r.id === reminderId);
      if (idx === -1) {
        return { ok: false, reason: 'NOT_FOUND', reminders: list };
      }

      const existing = list[idx];
      const existingVersion = Number(existing.version) || 1;

      if (options.expectedVersion !== undefined && existingVersion !== Number(options.expectedVersion)) {
        return { ok: false, reason: 'VERSION_CONFLICT', currentVersion: existingVersion, reminder: existing, reminders: list };
      }

      // Optional claim fencing verification (ensures expired/superseded workers cannot commit)
      if (this._redis && options.claimKey && options.expectedFencingToken) {
        try {
          const rawClaim = await this._redis.get(options.claimKey);
          if (rawClaim) {
            const claim = typeof rawClaim === 'string' ? JSON.parse(rawClaim) : rawClaim;
            if (claim?.token && claim.token !== options.expectedFencingToken) {
              return { ok: false, reason: 'FENCING_TOKEN_MISMATCH', reminder: existing, reminders: list };
            }
          }
        } catch (err) {
          console.warn(`[ConfigStore] mutateReminder claim check warning for ${reminderId}: ${err.message}`);
        }
      }

      let action = 'updated';
      let updatedReminder = null;
      let nextList;

      if (options.mode === 'worker_schedule') {
        if (options.expectedScheduledTime !== undefined) {
          const expectedMs = new Date(options.expectedScheduledTime).getTime();
          const currentMs = new Date(existing.time).getTime();
          if (!Number.isNaN(expectedMs) && !Number.isNaN(currentMs) && currentMs !== expectedMs) {
            return { ok: false, reason: 'SCHEDULE_CHANGED', reminder: existing, reminders: list };
          }
        }

        const nextTime = typeof options.computeNextTime === 'function'
          ? options.computeNextTime({ ...existing })
          : (options.nextTime ?? null);

        if (!nextTime) {
          action = 'deleted';
          nextList = list.filter((r) => r.id !== reminderId);
        } else {
          // Preserve ALL admin-owned fields from fresh `existing`; update scheduling fields only!
          const prevMs = new Date(existing.time).getTime();
          updatedReminder = {
            ...existing,
            time: String(nextTime),
            version: existingVersion + 1,
            ...(Number.isFinite(prevMs) ? { lastOccurrenceMs: prevMs } : {})
          };
          nextList = list.map((r, i) => (i === idx ? updatedReminder : r));
        }
      } else if (typeof options.mutation === 'function') {
        const mutated = options.mutation({ ...existing });
        if (mutated === null) {
          action = 'deleted';
          nextList = list.filter((r) => r.id !== reminderId);
        } else {
          const normalized = normalizeReminders([{ ...existing, ...mutated, id: existing.id, version: existingVersion }], [existing])[0];
          if (!normalized) {
            return { ok: false, reason: 'INVALID_MUTATION', reminder: existing, reminders: list };
          }
          updatedReminder = {
            ...normalized,
            version: Math.max(normalized.version ?? 1, existingVersion + 1)
          };
          nextList = list.map((r, i) => (i === idx ? updatedReminder : r));
        }
      } else {
        throw new Error('mutateReminder requires mode="worker_schedule" or mutation function');
      }

      const nextConfigVersion = (Number.isInteger(current.configVersion) && current.configVersion >= 1 ? current.configVersion : 1) + 1;
      const nextStored = {
        ...(this.cache[guildId] ?? current),
        reminders: nextList,
        configVersion: nextConfigVersion
      };
      await this._commitGuildState(guildId, nextStored);

      return {
        ok: true,
        action,
        reminder: updatedReminder,
        reminders: nextList,
        configVersion: nextConfigVersion
      };
    });
  }

  /**
   * Atomically append a single new reminder inside a short guild config lock.
   * Prevents Dashboard-vs-Dashboard Lost Update when multiple admins create reminders.
   */
  async createReminder(guildId, rawReminder) {
    if (!guildId || !rawReminder || typeof rawReminder !== 'object') {
      throw new Error('guildId and reminder object are required');
    }
    return this._withDistributedLock(guildId, async () => {
      await this.ready;
      const current = await this.getGuildConfig(guildId, { fresh: true });
      const list = Array.isArray(current.reminders) ? [...current.reminders] : [];
      if (list.length >= 50) {
        return { ok: false, reason: 'LIMIT_EXCEEDED', limit: 50, reminders: list };
      }

      const requestedId = String(rawReminder.id ?? '').trim();
      if (requestedId && list.some((r) => r.id === requestedId)) {
        return { ok: false, reason: 'DUPLICATE_ID', reminders: list };
      }

      const [normalized] = normalizeReminders([{ ...rawReminder, version: 1 }], []);
      if (!normalized) {
        return { ok: false, reason: 'INVALID_REMINDER', reminders: list };
      }
      if (list.some((r) => r.id === normalized.id)) {
        return { ok: false, reason: 'DUPLICATE_ID', reminders: list };
      }

      const nextList = [...list, normalized];
      const nextConfigVersion = (Number.isInteger(current.configVersion) && current.configVersion >= 1 ? current.configVersion : 1) + 1;
      const nextStored = {
        ...(this.cache[guildId] ?? current),
        reminders: nextList,
        configVersion: nextConfigVersion
      };
      await this._commitGuildState(guildId, nextStored);

      return {
        ok: true,
        reminder: normalized,
        reminders: nextList,
        configVersion: nextConfigVersion
      };
    });
  }

  /**
   * Atomically delete a single reminder by ID inside a short guild config lock.
   * Supports optional expectedVersion for optimistic concurrency control.
   */
  async deleteReminder(guildId, reminderId, options = {}) {
    if (!guildId || !reminderId) {
      throw new Error('guildId and reminderId are required');
    }
    return this._withDistributedLock(guildId, async () => {
      await this.ready;
      const current = await this.getGuildConfig(guildId, { fresh: true });
      const list = Array.isArray(current.reminders) ? [...current.reminders] : [];
      const idx = list.findIndex((r) => r.id === reminderId);
      if (idx === -1) {
        return { ok: false, reason: 'NOT_FOUND', reminders: list };
      }

      const existing = list[idx];
      const existingVersion = Number(existing.version) || 1;
      if (options.expectedVersion !== undefined && options.expectedVersion !== null && existingVersion !== Number(options.expectedVersion)) {
        return { ok: false, reason: 'VERSION_CONFLICT', currentVersion: existingVersion, reminder: existing, reminders: list };
      }

      const nextList = list.filter((r) => r.id !== reminderId);
      const nextConfigVersion = (Number.isInteger(current.configVersion) && current.configVersion >= 1 ? current.configVersion : 1) + 1;
      const nextStored = {
        ...(this.cache[guildId] ?? current),
        reminders: nextList,
        configVersion: nextConfigVersion
      };
      await this._commitGuildState(guildId, nextStored);

      return {
        ok: true,
        deleted: existing,
        reminders: nextList,
        configVersion: nextConfigVersion
      };
    });
  }

  /**
   * Atomically toggle a single command in disabledCommands inside a short guild config lock.
   */
  async toggleCommand(guildId, commandName, enabled) {
    const normalizedCmd = String(commandName ?? '').trim().toLowerCase().replace(/^!+/, '');
    if (!guildId || !normalizedCmd || typeof enabled !== 'boolean') {
      throw new Error('guildId, commandName, and boolean enabled are required');
    }
    return this._withDistributedLock(guildId, async () => {
      await this.ready;
      const current = await this.getGuildConfig(guildId, { fresh: true });
      const disabledSet = new Set(
        (current.disabledCommands ?? []).map((c) => String(c).trim().toLowerCase()).filter(Boolean)
      );
      if (enabled) {
        disabledSet.delete(normalizedCmd);
      } else {
        disabledSet.add(normalizedCmd);
      }

      const nextDisabled = Array.from(disabledSet);
      const nextConfigVersion = (Number.isInteger(current.configVersion) && current.configVersion >= 1 ? current.configVersion : 1) + 1;
      const nextStored = {
        ...(this.cache[guildId] ?? current),
        disabledCommands: nextDisabled,
        configVersion: nextConfigVersion
      };
      await this._commitGuildState(guildId, nextStored);
      const updated = await this.getGuildConfig(guildId);
      return { config: updated, disabledCommands: updated.disabledCommands, configVersion: nextConfigVersion };
    });
  }

  /**
   * Atomically upsert counters / countersEnabled inside a short guild config lock.
   * Preserves explicit countersEnabled: false instead of forcing true.
   */
  async upsertCounter(guildId, { mode = null, counter = null, countersEnabled = undefined } = {}) {
    if (!guildId) throw new Error('guildId is required');
    return this._withDistributedLock(guildId, async () => {
      await this.ready;
      const current = await this.getGuildConfig(guildId, { fresh: true });
      let updatedCounters = Array.isArray(current.counters) ? [...current.counters] : [];

      if (mode === 'default') {
        const defaultCounters = [
          {
            id: `counter_mem_${Date.now()}_1`,
            type: 'members',
            channelNameTemplate: '👥 Members: {count}',
            enabled: true,
            isGoal: false
          },
          {
            id: `counter_usr_${Date.now()}_2`,
            type: 'users',
            channelNameTemplate: '👤 Users: {count}',
            enabled: true,
            isGoal: false
          }
        ];
        const nonDefaults = updatedCounters.filter((c) => c.type !== 'members' && c.type !== 'users');
        updatedCounters = [...nonDefaults, ...defaultCounters];
      } else if (counter) {
        const counterObj = { ...counter };
        if (!counterObj.id) {
          counterObj.id = `counter_${counterObj.type}_${Date.now()}`;
        }
        const idx = updatedCounters.findIndex((c) => c.id === counterObj.id);
        if (idx >= 0) {
          updatedCounters[idx] = { ...updatedCounters[idx], ...counterObj };
        } else {
          updatedCounters.push(counterObj);
        }
      }

      const normalizedCounters = normalizeCounters(updatedCounters, current.counters);
      const nextEnabled = typeof countersEnabled === 'boolean'
        ? countersEnabled
        : (mode === 'default' || Boolean(counter) ? true : (current.countersEnabled !== false));

      const nextConfigVersion = (Number.isInteger(current.configVersion) && current.configVersion >= 1 ? current.configVersion : 1) + 1;
      const nextStored = {
        ...(this.cache[guildId] ?? current),
        countersEnabled: nextEnabled,
        counters: normalizedCounters,
        configVersion: nextConfigVersion
      };
      await this._commitGuildState(guildId, nextStored);
      const updated = await this.getGuildConfig(guildId);
      return { config: updated, counters: updated.counters, countersEnabled: updated.countersEnabled, configVersion: nextConfigVersion };
    });
  }

  /**
   * Atomically delete a counter by ID inside a short guild config lock.
   */
  async deleteCounter(guildId, counterId) {
    if (!guildId || !counterId) throw new Error('guildId and counterId are required');
    return this._withDistributedLock(guildId, async () => {
      await this.ready;
      const current = await this.getGuildConfig(guildId, { fresh: true });
      const list = Array.isArray(current.counters) ? [...current.counters] : [];
      const targetCounter = list.find((c) => c.id === counterId) ?? null;
      const updatedCounters = list.filter((c) => c.id !== counterId);

      const nextConfigVersion = (Number.isInteger(current.configVersion) && current.configVersion >= 1 ? current.configVersion : 1) + 1;
      const nextStored = {
        ...(this.cache[guildId] ?? current),
        counters: updatedCounters,
        configVersion: nextConfigVersion
      };
      await this._commitGuildState(guildId, nextStored);
      const updated = await this.getGuildConfig(guildId);
      return { deletedCounter: targetCounter, counters: updated.counters, config: updated, configVersion: nextConfigVersion };
    });
  }

  async archiveGuildConfig(guildId) {
    return this.updateGuildConfig(guildId, { archived: true });
  }

  async restoreGuildConfig(guildId) {
    return this.updateGuildConfig(guildId, { archived: false });
  }

  async resetGuildConfig(guildId) {
    return this._withDistributedLock(guildId, async () => {
      await this.ready;
      const current = await this.getGuildConfig(guildId, { fresh: true });
      const nextConfigVersion = (Number.isInteger(current.configVersion) && current.configVersion >= 1 ? current.configVersion : 1) + 1;
      this._runtimeSecrets.delete(guildId);
      if (this._redis) {
        await this._redis.del(this._secretsKeyFor(guildId)).catch(() => null);
      }
      const clean = clone(defaultConfig);
      clean.configVersion = nextConfigVersion;
      await this._commitGuildState(guildId, clean);
      return this.getGuildConfig(guildId, { fresh: true });
    });
  }

  async listGuildIds(options = {}) {
    await this.ready;
    const now = Date.now();
    const isStale = (now - this._indexFetchedAt) > CONFIG_INDEX_CACHE_TTL_MS;
    if (this._redis && (options?.fresh || isStale || Object.keys(this.cache ?? {}).length === 0)) {
      try {
        const raw = await this._redis.get(this._KEY_INDEX);
        if (raw) {
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (Array.isArray(parsed)) {
            this._indexFetchedAt = now;
            for (const id of parsed) this._knownIndexIds.add(id);
            return Array.from(new Set([...parsed, ...Object.keys(this.cache ?? {})]));
          }
        }
        this._indexFetchedAt = now;
      } catch { /* fall back to local cache */ }
    }
    return Object.keys(this.cache ?? {});
  }
}