/**
 * configRoutes.js — Guild configuration GET/PUT with OCC & validation,
 * atomic per-reminder CRUD, and reminder image library routes.
 */

import express from 'express';
import {
  isValidReminderImageUrl,
  listReminderImages,
  saveReminderImage,
  getReminderImage,
  deleteReminderImage,
  parseImageDataUriOrBase64,
  IMG_ID_PATTERN,
} from '../reminderImageStore.js';
import { hasDangerousRolePermissions, getDangerousPermissionNames } from '../roleSafety.js';

const ALLOWED_REMINDER_REPEATS = new Set(['none', 'hourly', 'daily', 'weekly', 'monthly']);

function validateReminderPayload(item, { partial = false, label = 'Lời nhắc', snowflakePattern, isValidHttpUrl } = {}) {
  const errors = [];
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return [`${label} không hợp lệ.`];
  }
  if (!partial || item.channelId !== undefined) {
    const chId = String(item.channelId ?? '').trim();
    if (!chId || !snowflakePattern.test(chId)) {
      errors.push(`${label}: Kênh phát sóng chưa được chọn hoặc không hợp lệ.`);
    }
  }
  if (!partial || item.message !== undefined) {
    const msg = String(item.message ?? '').trim();
    if (!msg) {
      errors.push(`${label}: Nội dung thông báo không được để trống.`);
    } else if (msg.length > 500) {
      errors.push(`${label}: Nội dung thông báo vượt quá 500 ký tự.`);
    }
  }
  if (!partial || item.time !== undefined) {
    const t = String(item.time ?? '').trim();
    if (!t || Number.isNaN(new Date(t).getTime())) {
      errors.push(`${label}: Thời gian không hợp lệ.`);
    }
  }
  if (item.repeat !== undefined && !ALLOWED_REMINDER_REPEATS.has(item.repeat)) {
    errors.push(`${label}: Chu kỳ lặp lại không hợp lệ.`);
  }
  if (item.enabled !== undefined && typeof item.enabled !== 'boolean') {
    errors.push(`${label}: Trạng thái enabled phải là boolean.`);
  }
  if (item.imageUrl !== undefined && !(isValidHttpUrl(item.imageUrl) || isValidReminderImageUrl(item.imageUrl))) {
    errors.push(`${label}: imageUrl phải là URL http/https hợp lệ hoặc ảnh đã tải lên (redis-img:...).`);
  }
  if (item.userIds !== undefined) {
    if (!Array.isArray(item.userIds) || item.userIds.length > 25 || item.userIds.some((u) => !snowflakePattern.test(String(u ?? '').trim()))) {
      errors.push(`${label}: userIds phải là mảng tối đa 25 Discord ID hợp lệ.`);
    }
  }
  if (item.roleIds !== undefined) {
    if (!Array.isArray(item.roleIds) || item.roleIds.length > 25 || item.roleIds.some((r) => !snowflakePattern.test(String(r ?? '').trim()))) {
      errors.push(`${label}: roleIds phải là mảng tối đa 25 Role ID hợp lệ.`);
    }
  }
  return errors;
}

function parseOptionalVersion(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const cleaned = typeof raw === 'string' ? raw.replace(/^W\//i, '').replace(/^"|"$/g, '').trim() : raw;
  const num = Number(cleaned);
  return Number.isInteger(num) && num >= 1 ? num : NaN;
}

export function registerConfigRoutes(app, deps) {
  const {
    auth,
    readRateLimit,
    writeRateLimit,
    csrfValidate = (_req, _res, next) => next(),
    json3mb = express.json({ limit: '3mb' }),
    requireGuildId,
    configStore,
    redis,
    addAuditLog,
    getAuditActor,
    pushEventQueue,
    sanitizeConfigForClient,
    snowflakePattern,
    isValidHttpUrl,
    safeJsonParse,
  } = deps;

  app.get('/api/config', auth.requireAuth, readRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    const config = await configStore.getGuildConfig(req.guildId, { fresh: true });
    const sanitized = sanitizeConfigForClient(config);
    if (!sanitized.riotApiKeyConfigured && redis) {
      try {
        const raw = await redis.get('heartbeat:bot');
        const hb = safeJsonParse(raw, null);
        if (hb) {
          if (hb.riotApiKeyConfigured) sanitized.riotApiKeyConfigured = true;
          if (hb.tftApiKeyConfigured) sanitized.tftApiKeyConfigured = true;
        }
      } catch { /* non-fatal */ }
    }
    res.json(sanitized);
  });

  app.put('/api/config', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'Request body phải là object.' });
    }

    const errors = [];

    const rawExpectedVersion = body.expectedConfigVersion !== undefined
      ? body.expectedConfigVersion
      : req.headers['if-match'];
    const expectedConfigVersion = parseOptionalVersion(rawExpectedVersion);
    if (Number.isNaN(expectedConfigVersion)) {
      errors.push('expectedConfigVersion phải là số nguyên dương.');
    }

    const arrayLimits = {
      commands: 100,
      autoReplies: 100,
      reminders: 50,
      counters: 30,
      selfRoles: 25,
      selfRolePanels: 10,
      badWords: 100,
      esportsLeagues: 20,
    };
    for (const [key, limit] of Object.entries(arrayLimits)) {
      if (body[key] !== undefined && !Array.isArray(body[key])) {
        errors.push(`${key} phải là array.`);
      } else if (Array.isArray(body[key]) && body[key].length > limit) {
        errors.push(`${key} vượt giới hạn ${limit} entries.`);
      }
    }

    if (Array.isArray(body.reminders)) {
      for (const [idx, item] of body.reminders.entries()) {
        errors.push(...validateReminderPayload(item, { partial: false, label: `Lời nhắc #${idx + 1}`, snowflakePattern, isValidHttpUrl }));
      }
    }

    const strLimits = {
      prefix: 5,
      musicPrefix: 10,
      blockedMessage: 500,
      welcomeMessage: 500,
      levelUpMessage: 500,
      announcementMention: 100,
      selfRolePanelTitle: 100,
      selfRolePanelMessage: 1000,
      ticketPanelTitle: 100,
      ticketPanelMessage: 1000,
    };
    for (const [key, max] of Object.entries(strLimits)) {
      if (body[key] !== undefined) {
        if (typeof body[key] !== 'string') {
          errors.push(`${key} phải là string.`);
        } else if (body[key].trim().length > max) {
          errors.push(`${key} vượt quá giới hạn ${max} ký tự.`);
        }
      }
    }

    const snowflakeFields = [
      'welcomeChannelId',
      'logChannelId',
      'announcementChannelId',
      'esportsChannelId',
      'autoRoleId',
      'ticketCategoryId',
      'ticketLogChannelId',
      'levelUpAnnouncementChannelId',
      'tempVcMasterChannelId',
      'tempVcCategoryId',
      'tempVcControlChannelId',
    ];
    for (const field of snowflakeFields) {
      if (body[field] !== undefined) {
        if (typeof body[field] !== 'string') {
          errors.push(`${field} phải là string.`);
        } else {
          const trimmed = body[field].trim();
          if (trimmed !== '' && !snowflakePattern.test(trimmed)) {
            errors.push(`${field} phải là Discord snowflake hợp lệ hoặc chuỗi rỗng.`);
          }
        }
      }
    }

    if (body.xpPerMessage !== undefined) {
      const v = Number(body.xpPerMessage);
      if (!Number.isInteger(v) || v < 1 || v > 100) errors.push('xpPerMessage phải là số nguyên 1–100.');
    }
    if (body.dailyCooldownHours !== undefined) {
      const v = Number(body.dailyCooldownHours);
      if (!Number.isInteger(v) || v < 1 || v > 168) errors.push('dailyCooldownHours phải là số nguyên 1–168.');
    }
    if (body.xpBase !== undefined) {
      const v = Number(body.xpBase);
      if (!Number.isInteger(v) || v < 1 || v > 100000) errors.push('xpBase phải là số nguyên 1–100.000.');
    }
    if (body.xpExponent !== undefined) {
      const v = Number(body.xpExponent);
      if (Number.isNaN(v) || v < 0.5 || v > 10.0) errors.push('xpExponent phải là số từ 0.5 đến 10.0.');
    }
    if (body.levelUpAnnouncementEnabled !== undefined && typeof body.levelUpAnnouncementEnabled !== 'boolean') {
      errors.push('levelUpAnnouncementEnabled phải là boolean.');
    }

    if (body.levelRoleRewards !== undefined) {
      if (!Array.isArray(body.levelRoleRewards)) {
        errors.push('levelRoleRewards phải là mảng.');
      } else if (body.levelRoleRewards.length > 25) {
        errors.push('Tối đa 25 Level Role Rewards mỗi server.');
      } else {
        for (const r of body.levelRoleRewards) {
          const lvl = Number(r?.level);
          const roleId = String(r?.roleId ?? '').trim();
          if (!Number.isInteger(lvl) || lvl < 1 || lvl > 500 || !snowflakePattern.test(roleId)) {
            errors.push('Level Role Reward phải có level (1–500) và roleId hợp lệ.');
            break;
          }
        }
      }
    }

    if (body.shopItems !== undefined) {
      if (!Array.isArray(body.shopItems)) {
        errors.push('shopItems phải là mảng.');
      } else if (body.shopItems.length > 25) {
        errors.push('Tối đa 25 vật phẩm trong Role Shop mỗi server.');
      } else {
        const shopCurrencies = new Set(['silver', 'gold', 'diamond']);
        for (const item of body.shopItems) {
          const roleId = String(item?.roleId ?? '').trim();
          const price = Number(item?.price);
          if (!snowflakePattern.test(roleId) || !Number.isInteger(price) || price < 1 || price > 10_000_000) {
            errors.push('Vật phẩm Shop phải có roleId hợp lệ và giá nguyên từ 1 đến 10.000.000.');
            break;
          }
          if (item?.currency !== undefined && !shopCurrencies.has(item.currency)) {
            errors.push('Đơn vị tiền của Shop chỉ hỗ trợ silver, gold hoặc diamond.');
            break;
          }
        }
      }
    }

    const betPairs = [
      ['blackjackMinBet', 'blackjackMaxBet'],
      ['pokerMinBet', 'pokerMaxBet'],
      ['coinflipMinBet', 'coinflipMaxBet'],
      ['diceMinBet', 'diceMaxBet'],
      ['slotsMinBet', 'slotsMaxBet'],
      ['taixiuMinBet', 'taixiuMaxBet'],
    ];
    for (const [minKey, maxKey] of betPairs) {
      const minVal = body[minKey] !== undefined ? Number(body[minKey]) : undefined;
      const maxVal = body[maxKey] !== undefined ? Number(body[maxKey]) : undefined;
      if (minVal !== undefined && (!Number.isInteger(minVal) || minVal < 1 || minVal > 1_000_000)) {
        errors.push(`${minKey} phải là số nguyên từ 1 đến 1.000.000.`);
      }
      if (maxVal !== undefined && (!Number.isInteger(maxVal) || maxVal < 1 || maxVal > 1_000_000)) {
        errors.push(`${maxKey} phải là số nguyên từ 1 đến 1.000.000.`);
      }
      if (minVal !== undefined && maxVal !== undefined && minVal > maxVal) {
        errors.push(`${minKey} không được lớn hơn ${maxKey}.`);
      }
    }

    if (body.socialEmbedFix !== undefined) {
      const sfx = body.socialEmbedFix;
      if (!sfx || typeof sfx !== 'object' || Array.isArray(sfx)) {
        errors.push('socialEmbedFix phải là object hợp lệ.');
      } else {
        if (sfx.enabled !== undefined && typeof sfx.enabled !== 'boolean') {
          errors.push('socialEmbedFix.enabled phải là boolean.');
        }
        if (sfx.suppressOriginalEmbed !== undefined && typeof sfx.suppressOriginalEmbed !== 'boolean') {
          errors.push('socialEmbedFix.suppressOriginalEmbed phải là boolean.');
        }
        if (sfx.platforms !== undefined) {
          if (!sfx.platforms || typeof sfx.platforms !== 'object' || Array.isArray(sfx.platforms)) {
            errors.push('socialEmbedFix.platforms phải là object hợp lệ.');
          } else {
            for (const pKey of ['tiktok', 'twitter', 'instagram', 'facebook', 'reddit', 'threads']) {
              if (sfx.platforms[pKey] !== undefined && typeof sfx.platforms[pKey] !== 'boolean') {
                errors.push(`socialEmbedFix.platforms.${pKey} phải là boolean.`);
                break;
              }
            }
          }
        }
        if (sfx.ignoredChannelIds !== undefined) {
          if (!Array.isArray(sfx.ignoredChannelIds)) {
            errors.push('socialEmbedFix.ignoredChannelIds phải là mảng.');
          } else if (sfx.ignoredChannelIds.length > 50) {
            errors.push('Tối đa 50 kênh bỏ qua cho Social Link Auto-Fixer.');
          } else if (sfx.ignoredChannelIds.some((id) => !snowflakePattern.test(String(id ?? '').trim()))) {
            errors.push('socialEmbedFix.ignoredChannelIds chứa channelId không hợp lệ.');
          }
        }
      }
    }

    if (body.birthday !== undefined) {
      const bday = body.birthday;
      if (!bday || typeof bday !== 'object' || Array.isArray(bday)) {
        errors.push('birthday phải là object hợp lệ.');
      } else {
        if (bday.enabled !== undefined && typeof bday.enabled !== 'boolean') {
          errors.push('birthday.enabled phải là boolean.');
        }
        if (bday.channelId !== undefined) {
          const chId = String(bday.channelId ?? '').trim();
          if (chId && !snowflakePattern.test(chId)) {
            errors.push('birthday.channelId phải là Discord snowflake hợp lệ hoặc chuỗi rỗng.');
          }
        }
        if (bday.roleId !== undefined) {
          const rId = String(bday.roleId ?? '').trim();
          if (rId && !snowflakePattern.test(rId)) {
            errors.push('birthday.roleId phải là Discord snowflake hợp lệ hoặc chuỗi rỗng.');
          }
        }
        if (bday.timezone !== undefined) {
          const tz = String(bday.timezone ?? '').trim();
          try {
            if (!tz) throw new Error('empty');
            new Intl.DateTimeFormat('en-US', { timeZone: tz });
          } catch {
            errors.push('birthday.timezone không phải múi giờ IANA hợp lệ.');
          }
        }
        if (bday.announceHour !== undefined) {
          const h = Number(bday.announceHour);
          if (!Number.isInteger(h) || h < 0 || h > 23) {
            errors.push('birthday.announceHour phải là số nguyên 0–23.');
          }
        }
        if (bday.announceMinute !== undefined) {
          const m = Number(bday.announceMinute);
          if (!Number.isInteger(m) || m < 0 || m > 59) {
            errors.push('birthday.announceMinute phải là số nguyên 0–59.');
          }
        }
        if (bday.announceTime !== undefined) {
          if (typeof bday.announceTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(bday.announceTime.trim())) {
            errors.push('birthday.announceTime phải có định dạng HH:MM (00:00–23:59).');
          }
        }
        if (bday.messageTemplate !== undefined && (typeof bday.messageTemplate !== 'string' || bday.messageTemplate.length > 1000)) {
          errors.push('birthday.messageTemplate phải là chuỗi tối đa 1000 ký tự.');
        }
        if (bday.messageTemplateNoAge !== undefined && (typeof bday.messageTemplateNoAge !== 'string' || bday.messageTemplateNoAge.length > 1000)) {
          errors.push('birthday.messageTemplateNoAge phải là chuỗi tối đa 1000 ký tự.');
        }
      }
    }

    if (body.esportsDailyTime !== undefined) {
      if (typeof body.esportsDailyTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(body.esportsDailyTime.trim())) {
        errors.push('esportsDailyTime phải có định dạng HH:MM (00:00–23:59).');
      }
    }

    if (body.music !== undefined) {
      if (!body.music || typeof body.music !== 'object' || Array.isArray(body.music)) {
        errors.push('music phải là object hợp lệ.');
      } else {
        if (body.music.stay247Enabled !== undefined && typeof body.music.stay247Enabled !== 'boolean') {
          errors.push('music.stay247Enabled phải là boolean.');
        }
        if (body.music.stay247ChannelId !== undefined) {
          const chId = String(body.music.stay247ChannelId ?? '').trim();
          if (chId && !snowflakePattern.test(chId)) {
            errors.push('music.stay247ChannelId phải là Discord snowflake hợp lệ hoặc chuỗi rỗng.');
          }
        }
      }
    }

    if (errors.length) {
      return res.status(400).json({ error: errors.join(' ') });
    }

    if (expectedConfigVersion === undefined) {
      return res.status(428).json({
        error: 'expectedConfigVersion (hoặc header If-Match) là bắt buộc để cập nhật cấu hình an toàn.',
        code: 'VERSION_REQUIRED',
      });
    }

    const oldConfig = await configStore.getGuildConfig(req.guildId, { fresh: true }).catch(() => ({}));

    // Validate music.stay247ChannelId against guild channel cache & TempVC state
    if (body.music && typeof body.music === 'object' && !Array.isArray(body.music)) {
      const hasStayChannel = Object.prototype.hasOwnProperty.call(body.music, 'stay247ChannelId');
      const requestedStayChId = String(
        hasStayChannel ? body.music.stay247ChannelId ?? '' : oldConfig?.music?.stay247ChannelId ?? ''
      ).trim();
      const requestedStayEnabled = body.music.stay247Enabled !== undefined
        ? body.music.stay247Enabled
        : Boolean(oldConfig?.music?.stay247Enabled);

      if (requestedStayEnabled && !requestedStayChId) {
        return res.status(400).json({ error: 'Cần chọn Voice Channel hợp lệ khi bật treo 24/7.' });
      }
      if (requestedStayChId) {
        const masterVcId = String(
          body.tempVcMasterChannelId !== undefined ? body.tempVcMasterChannelId : oldConfig?.tempVcMasterChannelId ?? ''
        ).trim();
        if (masterVcId && requestedStayChId === masterVcId) {
          return res.status(400).json({ error: 'Không thể chọn kênh Join-to-Create (TempVC Master) làm kênh treo 24/7.' });
        }
        if (redis) {
          const isTempVc = await redis.hexists?.(`guild:${req.guildId}:temp_vcs`, requestedStayChId).catch(() => 0);
          if (isTempVc === 1) {
            return res.status(400).json({ error: 'Không thể chọn kênh thoại tạm thời (TempVC) làm kênh treo 24/7.' });
          }
          try {
            const rawMeta = await redis.get(`guild_cache:${req.guildId}`);
            const meta = safeJsonParse(rawMeta, null);
            if (Array.isArray(meta?.channels)) {
              const foundCh = meta.channels.find((c) => String(c.id) === requestedStayChId);
              if (foundCh && Number(foundCh.type) !== 2) {
                return res.status(400).json({ error: 'Kênh treo 24/7 bắt buộc phải là Voice Channel thường.' });
              }
            }
          } catch { /* non-fatal */ }
        }
      }
    }

    // Privilege escalation guard: reject @everyone, managed, or dangerous-permission roles
    if (body.birthday && typeof body.birthday === 'object' && !Array.isArray(body.birthday)) {
      const reqBdayEnabled = body.birthday.enabled !== undefined
        ? body.birthday.enabled
        : Boolean(oldConfig?.birthday?.enabled);
      const reqBdayChannelId = String(
        Object.prototype.hasOwnProperty.call(body.birthday, 'channelId')
          ? body.birthday.channelId ?? ''
          : oldConfig?.birthday?.channelId ?? ''
      ).trim();
      if (reqBdayEnabled && !reqBdayChannelId) {
        return res.status(400).json({ error: 'Cần chọn kênh thông báo hợp lệ khi bật Sinh Nhật.' });
      }
    }

    const referencedRoleIds = new Set();
    if (typeof body.birthday?.roleId === 'string' && body.birthday.roleId.trim()) {
      referencedRoleIds.add(body.birthday.roleId.trim());
    }
    if (typeof body.autoRoleId === 'string' && body.autoRoleId.trim()) {
      referencedRoleIds.add(body.autoRoleId.trim());
    }
    for (const r of Array.isArray(body.selfRoles) ? body.selfRoles : []) {
      const rid = String(r?.roleId ?? '').trim();
      if (rid) referencedRoleIds.add(rid);
    }
    for (const panel of Array.isArray(body.selfRolePanels) ? body.selfRolePanels : []) {
      for (const r of Array.isArray(panel?.roles) ? panel.roles : []) {
        const rid = String(r?.roleId ?? '').trim();
        if (rid) referencedRoleIds.add(rid);
      }
    }
    for (const r of Array.isArray(body.levelRoleRewards) ? body.levelRoleRewards : []) {
      const rid = String(r?.roleId ?? '').trim();
      if (rid) referencedRoleIds.add(rid);
    }
    for (const item of Array.isArray(body.shopItems) ? body.shopItems : []) {
      const rid = String(item?.roleId ?? '').trim();
      if (rid) referencedRoleIds.add(rid);
    }
    if (referencedRoleIds.size > 0) {
      if (referencedRoleIds.has(req.guildId)) {
        return res.status(400).json({ error: 'Không thể gán role @everyone cho tính năng tự động cấp role.' });
      }
      if (redis) {
        try {
          const rawMeta = await redis.get(`guild_cache:${req.guildId}`);
          const meta = safeJsonParse(rawMeta, null);
          const rolesById = new Map(
            (Array.isArray(meta?.roles) ? meta.roles : []).map((role) => [String(role.id), role])
          );
          for (const rid of referencedRoleIds) {
            const cachedRole = rolesById.get(rid);
            if (!cachedRole) continue;
            if (cachedRole.managed) {
              return res.status(400).json({
                error: `Role "${cachedRole.name || rid}" là role hệ thống/bot (managed) và không thể tự động cấp.`,
              });
            }
            if (cachedRole.permissions !== undefined && hasDangerousRolePermissions(cachedRole.permissions)) {
              const names = getDangerousPermissionNames(cachedRole.permissions).join(', ');
              return res.status(400).json({
                error: `Role "${cachedRole.name || rid}" chứa quyền nguy hiểm (${names}) và không thể dùng cho tự động cấp role.`,
              });
            }
          }
        } catch { /* non-fatal: runtime bot guards still enforce fail-closed */ }
      }
    }

    const updateBody = { ...body };
    delete updateBody.expectedConfigVersion;
    // Prevent clients from injecting arbitrary channelIds into counters or temp-vc fields
    if (Array.isArray(updateBody.counters)) {
      const existingChannelByCounterId = new Map(
        (Array.isArray(oldConfig.counters) ? oldConfig.counters : [])
          .filter((c) => c && c.id && c.channelId)
          .map((c) => [c.id, c.channelId])
      );
      updateBody.counters = updateBody.counters.map((c) => {
        if (!c || typeof c !== 'object') return c;
        const serverChannelId = c.id ? existingChannelByCounterId.get(c.id) : undefined;
        return { ...c, channelId: serverChannelId ?? null };
      });
    }
    if (updateBody.tempVcMasterChannelId !== undefined) {
      const trimmed = String(updateBody.tempVcMasterChannelId ?? '').trim();
      if (trimmed && trimmed !== String(oldConfig.tempVcMasterChannelId ?? '').trim()) {
        delete updateBody.tempVcMasterChannelId;
      }
    }
    if (updateBody.tempVcControlChannelId !== undefined) {
      const trimmed = String(updateBody.tempVcControlChannelId ?? '').trim();
      if (trimmed && trimmed !== String(oldConfig.tempVcControlChannelId ?? '').trim()) {
        delete updateBody.tempVcControlChannelId;
      }
    }
    if (Array.isArray(updateBody.reminders) && Array.isArray(oldConfig.reminders)) {
      const dbTimeMap = new Map(oldConfig.reminders.map((r) => [r.id, r.time]));
      updateBody.reminders = updateBody.reminders.map((r) => {
        if (r.id && dbTimeMap.has(r.id)) {
          const dbTime = new Date(dbTimeMap.get(r.id)).getTime();
          const bodyTime = new Date(r.time).getTime();
          if (!isNaN(dbTime) && !isNaN(bodyTime) && dbTime > bodyTime) {
            return { ...r, time: dbTimeMap.get(r.id) };
          }
        }
        return r;
      });
    }

    let config;
    try {
      config = await configStore.updateGuildConfig(req.guildId, updateBody, {
        expectedVersion: expectedConfigVersion,
      });
    } catch (err) {
      if (err?.code === 'CONFIG_VERSION_CONFLICT' || err?.code === 'REMINDER_VERSION_CONFLICT' || err?.status === 409) {
        return res.status(409).json({
          error: err?.code === 'REMINDER_VERSION_CONFLICT'
            ? 'Lời nhắc trong cấu hình đã được cập nhật ở nơi khác. Vui lòng tải lại trước khi lưu.'
            : 'Cấu hình đã được cập nhật bởi quản trị viên hoặc tiến trình khác. Vui lòng tải lại trước khi lưu.',
          code: err?.code || 'CONFIG_VERSION_CONFLICT',
          ...(err?.reminderId ? { reminderId: err.reminderId } : {}),
          currentVersion: err.currentVersion,
          serverConfig: err.serverConfig ? sanitizeConfigForClient(err.serverConfig) : undefined,
        });
      }
      throw err;
    }

    if (redis) {
      const changedFields = Object.keys(updateBody).filter((key) => {
        if (key === 'riotApiKey' || key === 'tftApiKey') return Boolean(updateBody[key]);
        try {
          return JSON.stringify(oldConfig?.[key]) !== JSON.stringify(config?.[key]);
        } catch {
          return true;
        }
      });
      await addAuditLog(redis, req.guildId, {
        ...getAuditActor(req),
        action: 'UPDATE_GUILD_CONFIG',
        details: {
          fields: changedFields.length ? changedFields : Object.keys(updateBody),
          previousVersion: oldConfig?.configVersion ?? 1,
          newVersion: config?.configVersion ?? 1,
          ...(typeof updateBody.riotApiKey === 'string' && updateBody.riotApiKey ? { riotApiKeyUpdated: true } : {}),
          ...(typeof updateBody.tftApiKey === 'string' && updateBody.tftApiKey ? { tftApiKeyUpdated: true } : {}),
        },
      });
      await pushEventQueue(redis, {
        type: 'invalidate_config',
        guildId: req.guildId,
        requestedAt: new Date().toISOString(),
      }).catch(() => null);
    }

    if (Array.isArray(updateBody.counters) || updateBody.countersEnabled !== undefined) {
      try {
        const oldCounters = Array.isArray(oldConfig.counters) ? oldConfig.counters : [];
        const newCounters = Array.isArray(config.counters) ? config.counters : [];
        const newChannelIds = new Set(newCounters.map((c) => c.channelId).filter(Boolean));

        const deletedCounters = oldCounters.filter((c) => c.channelId && !newChannelIds.has(c.channelId));
        for (const dc of deletedCounters) {
          if (redis) {
            await pushEventQueue(redis, {
              type: 'delete_counter_channel',
              guildId: req.guildId,
              channelId: dc.channelId,
              requestedAt: new Date().toISOString(),
            }).catch(() => null);
          }
        }

        const missingChannels = newCounters.filter((c) => !c.channelId && c.enabled !== false && config.countersEnabled !== false);
        if (missingChannels.length > 0 && redis) {
          await pushEventQueue(redis, {
            type: 'create_counter_channels',
            guildId: req.guildId,
            requestedAt: new Date().toISOString(),
          }).catch(() => null);
        }
      } catch (counterSyncErr) {
        console.warn('[server] Error syncing counter channels during config update:', counterSyncErr.message);
      }
    }

    if (redis && JSON.stringify(oldConfig?.birthday ?? null) !== JSON.stringify(config?.birthday ?? null)) {
      await pushEventQueue(redis, {
        type: 'sync_birthday',
        guildId: req.guildId,
        requestedAt: new Date().toISOString(),
      }).catch(() => null);
    }

    const oldStay247Enabled = Boolean(oldConfig?.music?.stay247Enabled);
    const oldStay247ChannelId = String(oldConfig?.music?.stay247ChannelId ?? '').trim();
    const newStay247Enabled = Boolean(config?.music?.stay247Enabled);
    const newStay247ChannelId = String(config?.music?.stay247ChannelId ?? '').trim();
    if (redis && (oldStay247Enabled !== newStay247Enabled || oldStay247ChannelId !== newStay247ChannelId)) {
      await pushEventQueue(redis, {
        type: 'sync_voice_247',
        guildId: req.guildId,
        requestedAt: new Date().toISOString(),
      }).catch(() => null);
    }

    let slashSync;
    if (redis) {
      try {
        await pushEventQueue(redis, { type: 'sync_commands', guildId: req.guildId, requestedAt: new Date().toISOString() });
        slashSync = { synced: false, queued: true, reason: 'bot_not_in_process' };
      } catch (queueErr) {
        console.warn('[server] Config saved but failed to enqueue sync_commands:', queueErr.message);
        slashSync = { synced: false, queued: false, reason: 'queue_unavailable' };
      }
    } else {
      slashSync = { synced: false, reason: 'bot_not_available' };
    }

    res.json({ config: sanitizeConfigForClient(config), slashSync });
  });

  app.post('/api/guilds/:guildId/reminders', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    const errors = validateReminderPayload(req.body, { partial: false, label: 'Lời nhắc', snowflakePattern, isValidHttpUrl });
    if (errors.length) {
      return res.status(400).json({ error: errors.join(' ') });
    }
    const result = await configStore.createReminder(req.guildId, req.body);
    if (!result.ok) {
      if (result.reason === 'DUPLICATE_ID') {
        return res.status(409).json({ error: 'ID lời nhắc đã tồn tại.', code: 'DUPLICATE_ID' });
      }
      if (result.reason === 'LIMIT_EXCEEDED') {
        return res.status(400).json({ error: `Đã đạt giới hạn tối đa ${result.limit ?? 50} lời nhắc.`, code: 'LIMIT_EXCEEDED' });
      }
      return res.status(400).json({ error: 'Dữ liệu lời nhắc không hợp lệ.', code: result.reason });
    }
    if (redis) {
      await addAuditLog(redis, req.guildId, {
        ...getAuditActor(req),
        action: 'CREATE_REMINDER',
        details: { reminderId: result.reminder.id, channelId: result.reminder.channelId, repeat: result.reminder.repeat },
      });
      await pushEventQueue(redis, {
        type: 'invalidate_config',
        guildId: req.guildId,
        requestedAt: new Date().toISOString(),
      }).catch(() => null);
    }
    return res.status(201).json({
      reminder: result.reminder,
      reminders: result.reminders,
      configVersion: result.configVersion,
    });
  });

  app.patch('/api/guilds/:guildId/reminders/:reminderId', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    const reminderId = String(req.params.reminderId ?? '').trim();
    if (!reminderId || reminderId.length > 128) {
      return res.status(400).json({ error: 'reminderId không hợp lệ.' });
    }
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ error: 'Request body phải là object.' });
    }

    const expectedVersion = parseOptionalVersion(
      req.body.expectedVersion !== undefined ? req.body.expectedVersion : req.headers['if-match']
    );
    if (Number.isNaN(expectedVersion)) {
      return res.status(400).json({ error: 'expectedVersion phải là số nguyên dương.' });
    }
    if (expectedVersion === undefined) {
      return res.status(428).json({
        error: 'expectedVersion (hoặc header If-Match) là bắt buộc để cập nhật lời nhắc an toàn.',
        code: 'VERSION_REQUIRED',
      });
    }

    const patch = { ...req.body };
    delete patch.expectedVersion;
    delete patch.id;
    delete patch.version;

    const errors = validateReminderPayload(patch, { partial: true, label: 'Lời nhắc', snowflakePattern, isValidHttpUrl });
    if (errors.length) {
      return res.status(400).json({ error: errors.join(' ') });
    }

    const result = await configStore.mutateReminder(req.guildId, reminderId, {
      expectedVersion,
      mutation: (existing) => ({ ...existing, ...patch }),
    });

    if (!result.ok) {
      if (result.reason === 'NOT_FOUND') {
        return res.status(404).json({ error: 'Không tìm thấy lời nhắc.', code: 'NOT_FOUND' });
      }
      if (result.reason === 'VERSION_CONFLICT') {
        return res.status(409).json({
          error: 'Lời nhắc đã được chỉnh sửa bởi quản trị viên hoặc bot khác. Vui lòng tải lại.',
          code: 'VERSION_CONFLICT',
          currentVersion: result.currentVersion,
          reminder: result.reminder,
          reminders: result.reminders,
        });
      }
      return res.status(400).json({ error: 'Không thể cập nhật lời nhắc.', code: result.reason });
    }

    if (redis) {
      await addAuditLog(redis, req.guildId, {
        ...getAuditActor(req),
        action: 'UPDATE_REMINDER',
        details: { reminderId, fields: Object.keys(patch), version: result.reminder?.version },
      });
      await pushEventQueue(redis, {
        type: 'invalidate_config',
        guildId: req.guildId,
        requestedAt: new Date().toISOString(),
      }).catch(() => null);
    }
    return res.json({
      reminder: result.reminder,
      reminders: result.reminders,
      configVersion: result.configVersion,
    });
  });

  app.delete('/api/guilds/:guildId/reminders/:reminderId', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    const reminderId = String(req.params.reminderId ?? '').trim();
    if (!reminderId || reminderId.length > 128) {
      return res.status(400).json({ error: 'reminderId không hợp lệ.' });
    }
    const expectedVersion = parseOptionalVersion(
      req.query.expectedVersion ?? req.body?.expectedVersion ?? req.headers['if-match']
    );
    if (Number.isNaN(expectedVersion)) {
      return res.status(400).json({ error: 'expectedVersion phải là số nguyên dương.' });
    }
    if (expectedVersion === undefined) {
      return res.status(428).json({
        error: 'expectedVersion (hoặc header If-Match) là bắt buộc để xóa lời nhắc an toàn.',
        code: 'VERSION_REQUIRED',
      });
    }

    const result = await configStore.deleteReminder(req.guildId, reminderId, { expectedVersion });
    if (!result.ok) {
      if (result.reason === 'NOT_FOUND') {
        return res.status(404).json({ error: 'Không tìm thấy lời nhắc để xóa.', code: 'NOT_FOUND' });
      }
      if (result.reason === 'VERSION_CONFLICT') {
        return res.status(409).json({
          error: 'Lời nhắc đã được chỉnh sửa trước khi xóa. Vui lòng tải lại.',
          code: 'REMINDER_VERSION_CONFLICT',
          currentVersion: result.currentVersion,
          reminder: result.reminder,
          reminders: result.reminders,
        });
      }
      return res.status(400).json({ error: 'Không thể xóa lời nhắc.', code: result.reason });
    }

    if (redis) {
      await addAuditLog(redis, req.guildId, {
        ...getAuditActor(req),
        action: 'DELETE_REMINDER',
        details: { reminderId },
      });
      await pushEventQueue(redis, {
        type: 'invalidate_config',
        guildId: req.guildId,
        requestedAt: new Date().toISOString(),
      }).catch(() => null);
    }
    return res.json({
      success: true,
      reminders: result.reminders,
      configVersion: result.configVersion,
    });
  });

  app.get('/api/guilds/:guildId/reminder-images', auth.requireAuth, readRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    try {
      const images = await listReminderImages(redis, req.guildId);
      return res.json({ images });
    } catch (err) {
      console.error('[reminder-images:list] error:', err.message);
      return res.status(500).json({ error: 'Không thể tải thư viện ảnh nhắc nhở.' });
    }
  });

  app.post('/api/guilds/:guildId/reminder-images', auth.requireAuth, writeRateLimit, csrfValidate, requireGuildId, auth.requireGuildAccess, json3mb, async (req, res) => {
    try {
      const rawData = req.body?.dataBase64 ?? req.body?.dataUri;
      const rawName = req.body?.name ?? '';
      const rawBuffer = parseImageDataUriOrBase64(rawData);
      const saved = await saveReminderImage(redis, req.guildId, {
        buffer: rawBuffer,
        name: rawName,
        createdBy: req.user?.id ?? req.session?.user?.id ?? 'dashboard',
      });

      if (redis) {
        await addAuditLog(redis, req.guildId, {
          ...getAuditActor(req),
          action: 'UPLOAD_REMINDER_IMAGE',
          details: { imgId: saved.id, name: saved.name, size: saved.size, mimeType: saved.mimeType },
        });
      }

      return res.status(201).json({
        image: saved,
        url: `/api/guilds/${encodeURIComponent(req.guildId)}/reminder-images/${encodeURIComponent(saved.id)}`,
      });
    } catch (err) {
      const code = err?.code || 'UPLOAD_FAILED';
      const status = code === 'IMAGE_TOO_LARGE'
        ? 413
        : code === 'GLOBAL_IMAGE_QUOTA_EXCEEDED'
          ? 507
          : 400;
      return res.status(status).json({ error: err.message || 'Không thể tải ảnh lên.', code });
    }
  });

  app.get('/api/guilds/:guildId/reminder-images/:imgId', auth.requireAuth, readRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    const imgId = String(req.params.imgId ?? '').trim();
    if (!IMG_ID_PATTERN.test(imgId)) {
      return res.status(400).json({ error: 'ID ảnh không hợp lệ.', code: 'INVALID_IMAGE_ID' });
    }
    try {
      const image = await getReminderImage(redis, req.guildId, imgId);
      if (!image) {
        return res.status(404).json({ error: 'Không tìm thấy ảnh.', code: 'NOT_FOUND' });
      }
      res.setHeader('Content-Type', image.mimeType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', `inline; filename="${image.id}.${image.ext}"`);
      res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
      return res.send(image.buffer);
    } catch (err) {
      console.error('[reminder-images:get] error:', err.message);
      return res.status(500).json({ error: 'Lỗi đọc ảnh từ lưu trữ.' });
    }
  });

  app.delete('/api/guilds/:guildId/reminder-images/:imgId', auth.requireAuth, writeRateLimit, requireGuildId, auth.requireGuildAccess, async (req, res) => {
    const imgId = String(req.params.imgId ?? '').trim();
    if (!IMG_ID_PATTERN.test(imgId)) {
      return res.status(400).json({ error: 'ID ảnh không hợp lệ.', code: 'INVALID_IMAGE_ID' });
    }
    try {
      const result = await deleteReminderImage(redis, req.guildId, imgId);
      if (!result.deleted) {
        return res.status(404).json({ error: 'Không tìm thấy ảnh để xóa.', code: 'NOT_FOUND' });
      }
      if (redis) {
        await addAuditLog(redis, req.guildId, {
          ...getAuditActor(req),
          action: 'DELETE_REMINDER_IMAGE',
          details: { imgId },
        });
      }
      return res.json({ success: true, imgId });
    } catch (err) {
      console.error('[reminder-images:delete] error:', err.message);
      return res.status(500).json({ error: 'Không thể xóa ảnh.' });
    }
  });
}
