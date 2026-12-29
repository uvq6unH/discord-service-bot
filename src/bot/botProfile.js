/**
 * botProfile.js — Bot Avatar, Banner, Bio & Per-Server Branding helpers.
 *
 * Applies profile presets or custom PNG/JPG/WebP/GIF uploads cleanly via Discord REST API:
 *   - Global bot user avatar/banner -> PATCH /users/@me
 *   - Global application description -> PATCH /applications/@me
 *   - Per-guild bot member profile  -> PATCH /guilds/{guildId}/members/@me
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Routes } from 'discord.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SNOWFLAKE_RE = /^\d{17,20}$/;
const DATA_URI_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/;

export const BOT_PROFILE_MAX_IMAGE_BYTES = 750 * 1024;

export const BOT_PROFILE_PRESETS = {
  'cyber-tactical': {
    id: 'cyber-tactical',
    name: 'Cyber Tribal // U6',
    description: 'Layered monochrome cybersigilism relief + authentic Sectra Chrome U6/UVQ6UNH fused with built-in Alit Design PUA cybersigilism ornaments.',
    avatarFile: 'assets/branding/bot-avatar-cyber.png',
    bannerFile: 'assets/branding/bot-banner-cyber.png',
    avatarPreviewUrl: '/branding/bot-avatar-cyber.png',
    bannerPreviewUrl: '/branding/bot-banner-cyber.png',
    defaultGlobalBio: [
      '✦ `u6`',
      'quiet utility · uvq6unH',
    ].join('\n'),
    defaultGuildBio: [
      '✦ `u6`',
      'quiet utility · uvq6unH',
    ].join('\n'),
  },
};

/**
 * Returns sanitized preset metadata safe to expose to the Dashboard UI.
 */
export function getPublicBotProfilePresets() {
  return Object.values(BOT_PROFILE_PRESETS).map((preset) => ({
    id: preset.id,
    name: preset.name,
    description: preset.description,
    avatarPreviewUrl: preset.avatarPreviewUrl,
    bannerPreviewUrl: preset.bannerPreviewUrl,
    defaultGlobalBio: preset.defaultGlobalBio,
    defaultGuildBio: preset.defaultGuildBio,
  }));
}

/**
 * Validates a base64 image Data URI (PNG/JPEG/WebP/GIF) and enforces decoded byte limit.
 */
export function validateBotProfileImageDataUri(dataUri, maxBytes = BOT_PROFILE_MAX_IMAGE_BYTES) {
  if (typeof dataUri !== 'string') {
    return { valid: false, error: 'Image payload must be a base64 data URI string.' };
  }
  const match = dataUri.trim().match(DATA_URI_RE);
  if (!match) {
    return { valid: false, error: 'Unsupported image format. Allowed: PNG, JPG, WebP, GIF base64 data URI.' };
  }
  const b64 = match[2];
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  const decodedBytes = Math.floor((b64.length * 3) / 4) - padding;
  if (decodedBytes <= 0 || decodedBytes > maxBytes) {
    return {
      valid: false,
      error: `Image exceeds ${Math.round(maxBytes / 1024)} KB decoded limit (${Math.round(decodedBytes / 1024)} KB).`,
    };
  }
  return { valid: true, mime: match[1] === 'jpg' ? 'jpeg' : match[1], bytes: decodedBytes, dataUri: dataUri.trim() };
}

async function readPresetImageDataUri(relPath) {
  const fullPath = path.resolve(REPO_ROOT, relPath);
  const buf = await fs.readFile(fullPath);
  return `data:image/png;base64,${buf.toString('base64')}`;
}

/**
 * Applies a validated bot profile update job through Discord REST API.
 *
 * @param {import('discord.js').Client} client
 * @param {object} job
 */
export async function applyBotProfileUpdate(client, job) {
  if (!client?.rest || typeof client.rest.patch !== 'function') {
    throw new Error('Discord REST client is unavailable.');
  }
  if (!job || typeof job !== 'object') {
    throw new Error('Invalid bot profile job payload.');
  }

  const scope = job.scope === 'guild' ? 'guild' : 'global';
  const preset = job.presetId ? BOT_PROFILE_PRESETS[job.presetId] : null;
  if (job.presetId && !preset) {
    throw new Error(`Unknown presetId: ${job.presetId}`);
  }

  let avatarValue;
  if (job.clearAvatar) {
    avatarValue = null;
  } else if (typeof job.avatarDataUri === 'string' && job.avatarDataUri.length > 0) {
    const check = validateBotProfileImageDataUri(job.avatarDataUri);
    if (!check.valid) throw new Error(check.error);
    avatarValue = check.dataUri;
  } else if (preset && job.usePresetAvatar !== false) {
    avatarValue = await readPresetImageDataUri(preset.avatarFile);
  }

  let bannerValue;
  if (job.clearBanner) {
    bannerValue = null;
  } else if (typeof job.bannerDataUri === 'string' && job.bannerDataUri.length > 0) {
    const check = validateBotProfileImageDataUri(job.bannerDataUri);
    if (!check.valid) throw new Error(check.error);
    bannerValue = check.dataUri;
  } else if (preset && job.usePresetBanner !== false) {
    bannerValue = await readPresetImageDataUri(preset.bannerFile);
  }

  const appliedFields = [];

  if (scope === 'global') {
    const userBody = {};
    if (avatarValue !== undefined) {
      userBody.avatar = avatarValue;
      appliedFields.push(avatarValue === null ? 'avatar:cleared' : 'avatar');
    }
    if (bannerValue !== undefined) {
      userBody.banner = bannerValue;
      appliedFields.push(bannerValue === null ? 'banner:cleared' : 'banner');
    }
    if (Object.keys(userBody).length > 0) {
      await client.rest.patch(Routes.user(), { body: userBody });
    }

    if (typeof job.bio === 'string') {
      const cleanDescription = job.bio.trim().slice(0, 400);
      await client.rest.patch(Routes.currentApplication(), {
        body: { description: cleanDescription },
      });
      appliedFields.push('description');
    }

    return {
      scope: 'global',
      guildId: null,
      appliedFields,
      appliedAt: new Date().toISOString(),
    };
  }

  // Per-guild bot member profile
  const guildId = String(job.guildId || '').trim();
  if (!SNOWFLAKE_RE.test(guildId)) {
    throw new Error('Valid guildId is required for guild profile updates.');
  }

  const memberBody = {};
  if (job.nick === null) {
    memberBody.nick = null;
    appliedFields.push('nick:cleared');
  } else if (typeof job.nick === 'string') {
    const trimmedNick = job.nick.trim().slice(0, 32);
    memberBody.nick = trimmedNick.length > 0 ? trimmedNick : null;
    appliedFields.push(memberBody.nick ? 'nick' : 'nick:cleared');
  }

  if (typeof job.bio === 'string') {
    const cleanBio = job.bio.trim().slice(0, 190);
    memberBody.bio = cleanBio.length > 0 ? cleanBio : null;
    appliedFields.push(memberBody.bio ? 'bio' : 'bio:cleared');
  }

  if (avatarValue !== undefined) {
    memberBody.avatar = avatarValue;
    appliedFields.push(avatarValue === null ? 'avatar:cleared' : 'avatar');
  }
  if (bannerValue !== undefined) {
    memberBody.banner = bannerValue;
    appliedFields.push(bannerValue === null ? 'banner:cleared' : 'banner');
  }

  if (Object.keys(memberBody).length === 0) {
    throw new Error('No profile fields were provided to update.');
  }

  await client.rest.patch(Routes.guildMember(guildId, '@me'), { body: memberBody });

  return {
    scope: 'guild',
    guildId,
    appliedFields,
    appliedAt: new Date().toISOString(),
  };
}
