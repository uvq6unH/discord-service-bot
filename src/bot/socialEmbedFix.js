import crypto from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits } from 'discord.js';

export const SOCIAL_PLATFORM_KEYS = ['tiktok', 'twitter', 'instagram', 'facebook', 'reddit', 'threads'];

export const SOCIAL_PLATFORMS = {
  tiktok: {
    key: 'tiktok',
    label: 'TikTok',
    providers: ['tiktokez.com', 'tnktok.com'],
  },
  twitter: {
    key: 'twitter',
    label: 'X / Twitter',
    providers: ['fixupx.com', 'vxtwitter.com', 'fxtwitter.com'],
  },
  instagram: {
    key: 'instagram',
    label: 'Instagram',
    providers: ['eeinstagram.com', 'kkinstagram.com'],
  },
  facebook: {
    key: 'facebook',
    label: 'Facebook',
    providers: ['facebed.com'],
  },
  reddit: {
    key: 'reddit',
    label: 'Reddit',
    providers: ['rxddit.com', 'vxreddit.com', 'redditez.com'],
  },
  threads: {
    key: 'threads',
    label: 'Threads',
    providers: ['fixthreads.net'],
  },
};

const LEGACY_PROXY_HOSTS = [
  'vxtiktok.com', 'ddinstagram.com', 'fxfb.com', 'vxthreads.net',
  'fxtwitter.com', 'instagramez.com', 'facebookez.com',
];

const ALL_PROXY_HOSTS = new Set([
  ...Object.values(SOCIAL_PLATFORMS).flatMap((p) => p.providers.flatMap((h) => [h, `www.${h}`, `vt.${h}`, `vm.${h}`])),
  ...LEGACY_PROXY_HOSTS.flatMap((h) => [h, `www.${h}`, `vt.${h}`, `vm.${h}`]),
]);

const ESSENTIAL_QUERY_PARAMS = {
  instagram: new Set(['img_index']),
  facebook: new Set(['v', 'story_fbid', 'id', 'fbid']),
};

const MAX_LINKS_PER_MESSAGE = 3;
const REDIRECT_TIMEOUT_MS = 2_500;
const STATE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_STATE_ENTRIES = 1_000;

const _replyStateMap = new Map();

export function _resetSocialFixStateForTest() {
  _replyStateMap.clear();
}

function pruneReplyState(now = Date.now()) {
  for (const [token, entry] of _replyStateMap.entries()) {
    if (!entry || now - entry.createdAt >= STATE_TTL_MS) {
      _replyStateMap.delete(token);
    }
  }
  while (_replyStateMap.size >= MAX_STATE_ENTRIES) {
    const oldest = _replyStateMap.keys().next().value;
    if (oldest === undefined) break;
    _replyStateMap.delete(oldest);
  }
}

function saveReplyState(state) {
  pruneReplyState();
  const token = crypto.randomBytes(4).toString('hex');
  _replyStateMap.set(token, {
    ...state,
    createdAt: Date.now(),
  });
  return token;
}

function hostMatches(hostname, rootDomain) {
  const h = String(hostname || '').toLowerCase();
  return h === rootDomain || h.endsWith(`.${rootDomain}`);
}

function isFacebookSupportedPath(urlObj) {
  const path = urlObj.pathname;
  if (/^\/reel\/\d+\/?$/i.test(path)) return true;
  if (/^\/watch\/?$/i.test(path) && /^\d+$/.test(urlObj.searchParams.get('v') || '')) return true;
  if (/^\/share\/(?:r|v|p)\/[\w-]+\/?$/i.test(path)) return true;
  if (/^\/[^/\s]+\/(?:posts|videos)\/[\w.-]+\/?$/i.test(path)) return true;
  if (/^\/permalink\.php$/i.test(path) && Boolean(urlObj.searchParams.get('story_fbid'))) return true;
  if (/^\/photo\/?$/i.test(path) && /^\d+$/.test(urlObj.searchParams.get('fbid') || '')) return true;
  return false;
}

function filterUrlSearchParams(urlObj, platformKey) {
  const allowed = ESSENTIAL_QUERY_PARAMS[platformKey];
  const kept = new URLSearchParams();
  if (allowed) {
    for (const [k, v] of urlObj.searchParams.entries()) {
      if (allowed.has(k) && v) {
        kept.set(k, v);
      }
    }
  }
  const qs = kept.toString();
  return qs ? `?${qs}` : '';
}

function matchSocialUrl(rawUrl) {
  let urlObj;
  try {
    urlObj = new URL(rawUrl);
  } catch {
    return null;
  }

  if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') return null;

  const host = urlObj.hostname.toLowerCase();
  if (ALL_PROXY_HOSTS.has(host)) return null;

  // 1. TikTok
  if (hostMatches(host, 'tiktok.com')) {
    if (host === 'vt.tiktok.com' || host === 'vm.tiktok.com') {
      if (!/^\/[\w-]+\/?$/.test(urlObj.pathname)) return null;
      const subPrefix = host.startsWith('vt.') ? 'vt' : 'vm';
      return {
        platform: 'tiktok',
        needsRedirectResolve: true,
        shortSubdomain: subPrefix,
        canonicalPath: urlObj.pathname,
        search: '',
        originalUrl: urlObj.toString(),
      };
    }
    if (/^\/@[^/\s]+\/(?:video|photo)\/\d+\/?$/i.test(urlObj.pathname) || /^\/t\/[\w-]+\/?$/i.test(urlObj.pathname)) {
      return {
        platform: 'tiktok',
        needsRedirectResolve: false,
        shortSubdomain: '',
        canonicalPath: urlObj.pathname,
        search: '',
        originalUrl: urlObj.toString(),
      };
    }
    return null;
  }

  // 2. X / Twitter
  if (hostMatches(host, 'x.com') || hostMatches(host, 'twitter.com')) {
    const cleanHost = host.replace(/^(www|mobile|m)\./, '');
    if (cleanHost !== 'x.com' && cleanHost !== 'twitter.com') return null;
    if (/^\/(?:[^/\s]+|i\/web|i)\/status\/\d+(?:\/(?:photo|video)\/\d+)?\/?$/i.test(urlObj.pathname)) {
      return {
        platform: 'twitter',
        needsRedirectResolve: false,
        canonicalPath: urlObj.pathname,
        search: '',
        originalUrl: urlObj.toString(),
      };
    }
    return null;
  }

  // 3. Instagram
  if (hostMatches(host, 'instagram.com')) {
    const cleanHost = host.replace(/^(www|m)\./, '');
    if (cleanHost !== 'instagram.com') return null;
    if (/^\/(?:(?:[^/\s]+\/)?(?:p|reel|reels|tv)|share\/(?:p|reel))\/[\w-]+\/?$/i.test(urlObj.pathname)) {
      return {
        platform: 'instagram',
        needsRedirectResolve: false,
        canonicalPath: urlObj.pathname,
        search: filterUrlSearchParams(urlObj, 'instagram'),
        originalUrl: urlObj.toString(),
      };
    }
    return null;
  }

  // 4. Facebook & fb.watch
  if (host === 'fb.watch') {
    if (!/^\/[\w-]+\/?$/i.test(urlObj.pathname)) return null;
    return {
      platform: 'facebook',
      needsRedirectResolve: true,
      requiresResolvedRedirect: true,
      canonicalPath: urlObj.pathname,
      search: '',
      originalUrl: urlObj.toString(),
    };
  }
  if (hostMatches(host, 'facebook.com')) {
    const cleanHost = host.replace(/^(www|m|web|mbasic)\./, '');
    if (cleanHost !== 'facebook.com') return null;
    if (isFacebookSupportedPath(urlObj)) {
      return {
        platform: 'facebook',
        needsRedirectResolve: false,
        canonicalPath: urlObj.pathname,
        search: filterUrlSearchParams(urlObj, 'facebook'),
        originalUrl: urlObj.toString(),
      };
    }
    return null;
  }

  // 5. Reddit & redd.it
  if (host === 'redd.it') {
    const postId = urlObj.pathname.replace(/^\/+|\/+$/g, '');
    if (!/^[\w-]+$/.test(postId)) return null;
    return {
      platform: 'reddit',
      needsRedirectResolve: false,
      canonicalPath: `/comments/${postId}`,
      search: '',
      originalUrl: urlObj.toString(),
    };
  }
  if (hostMatches(host, 'reddit.com')) {
    const cleanHost = host.replace(/^(www|old|new|np|m)\./, '');
    if (cleanHost !== 'reddit.com') return null;
    if (/^\/(?:r\/[^/\s]+\/(?:comments|s)|user\/[^/\s]+\/comments)\/[\w-]+(?:\/.*)?$/i.test(urlObj.pathname)) {
      return {
        platform: 'reddit',
        needsRedirectResolve: false,
        canonicalPath: urlObj.pathname,
        search: '',
        originalUrl: urlObj.toString(),
      };
    }
    return null;
  }

  // 6. Meta Threads
  if (host === 'threads.net' || host === 'www.threads.net' || host === 'threads.com' || host === 'www.threads.com') {
    if (/^\/@[^/\s]+\/post\/[\w-]+\/?$/i.test(urlObj.pathname)) {
      return {
        platform: 'threads',
        needsRedirectResolve: false,
        canonicalPath: urlObj.pathname,
        search: '',
        originalUrl: urlObj.toString(),
      };
    }
    return null;
  }

  return null;
}

function buildProviderUrl(descriptor, providerIndex = 0) {
  const meta = SOCIAL_PLATFORMS[descriptor.platform];
  if (!meta) return null;
  if (descriptor.shortSubdomain) {
    // Only tnktok.com preserves vt./vm. short subdomains cleanly without redirect expansion
    return `https://${descriptor.shortSubdomain}.tnktok.com${descriptor.canonicalPath}${descriptor.search || ''}`;
  }
  const idx = ((providerIndex % meta.providers.length) + meta.providers.length) % meta.providers.length;
  const providerHost = meta.providers[idx];
  return `https://${providerHost}${descriptor.canonicalPath}${descriptor.search || ''}`;
}

async function resolveShortSocialRedirect(descriptor, fetchImpl = globalThis.fetch) {
  if (!descriptor.needsRedirectResolve || typeof fetchImpl !== 'function') {
    return descriptor.requiresResolvedRedirect ? null : descriptor;
  }

  const allowedRoot = descriptor.platform === 'tiktok' ? 'tiktok.com' : 'facebook.com';
  try {
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(REDIRECT_TIMEOUT_MS) : undefined;
    const response = await fetchImpl(descriptor.originalUrl, {
      method: 'HEAD',
      redirect: 'manual',
      signal,
    });
    const location = response?.headers?.get?.('location');
    if (location) {
      const targetUrl = new URL(location, descriptor.originalUrl);
      if (
        (targetUrl.protocol === 'http:' || targetUrl.protocol === 'https:') &&
        hostMatches(targetUrl.hostname, allowedRoot)
      ) {
        const resolved = matchSocialUrl(targetUrl.toString());
        if (resolved && resolved.platform === descriptor.platform && !resolved.needsRedirectResolve) {
          return resolved;
        }
      }
    }
  } catch {
    // Non-fatal: keep short-link fallback for TikTok or skip for fb.watch
  }

  return descriptor.requiresResolvedRedirect ? null : descriptor;
}

function maskCodeBlocks(content) {
  return String(content || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ');
}

function trimTrailingUrlPunctuation(raw) {
  let clean = raw;
  while (clean.length > 0 && /[.,;!?)}\]'"]/.test(clean[clean.length - 1])) {
    if (clean.endsWith(')') && (clean.match(/\(/g) || []).length >= (clean.match(/\)/g) || []).length) {
      break;
    }
    clean = clean.slice(0, -1);
  }
  return clean;
}

/**
 * Extract supported social URLs from message content.
 * Skips inline/fenced code, `<url>` embed suppression, already-fixed domains, and disabled platforms.
 */
export function extractSocialLinks(content, socialConfig = {}) {
  const platformsCfg = socialConfig?.platforms || {};
  const sanitized = maskCodeBlocks(content);
  const urlPattern = /(?:<)?(?:\|\|)?(https?:\/\/[^\s<>|]+)(?:\|\|)?(?:>)?/gi;

  const matches = [];
  const seenCanonical = new Set();

  let m;
  while ((m = urlPattern.exec(sanitized)) !== null) {
    const fullToken = m[0];
    if (fullToken.startsWith('<') && fullToken.endsWith('>')) {
      continue;
    }

    const cleanedRaw = trimTrailingUrlPunctuation(m[1]);
    const descriptor = matchSocialUrl(cleanedRaw);
    if (!descriptor) continue;

    if (platformsCfg[descriptor.platform] === false) continue;

    const dedupeKey = `${descriptor.platform}:${descriptor.canonicalPath}${descriptor.search}`;
    if (seenCanonical.has(dedupeKey)) continue;
    seenCanonical.add(dedupeKey);

    const spoiler = fullToken.includes('||') || isWrappedInSpoiler(sanitized, m.index, fullToken.length);
    matches.push({
      ...descriptor,
      label: SOCIAL_PLATFORMS[descriptor.platform].label,
      providers: SOCIAL_PLATFORMS[descriptor.platform].providers,
      spoiler,
    });

    if (matches.length >= MAX_LINKS_PER_MESSAGE) break;
  }

  return matches;
}

function isWrappedInSpoiler(text, startIdx, length) {
  const before = text.slice(0, startIdx);
  const after = text.slice(startIdx + length);
  const openCount = (before.match(/\|\|/g) || []).length;
  return openCount % 2 === 1 && after.includes('||');
}

function formatSocialReplyContent(items, providerIndex) {
  const hasSpoiler = items.some((item) => item.spoiler);
  const parts = items
    .map((item) => {
      const url = buildProviderUrl(item, providerIndex);
      if (!url) return null;
      if (item.spoiler) return `||${url}||`;
      return hasSpoiler ? `-# [${item.label}](${url})` : `[${item.label}](${url})`;
    })
    .filter(Boolean);

  if (parts.length === 0) return '';
  if (hasSpoiler) return parts.join('\n');
  return `-# ${parts.join(' · ')}`;
}

function buildSocialActionRow(authorId, items, token) {
  const maxProviders = Math.max(...items.map((item) => item.providers?.length || 1), 1);
  const buttons = [];

  if (maxProviders > 1 && token) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`sfx:alt:${authorId}:${token}`)
        .setEmoji('🔄')
        .setStyle(ButtonStyle.Secondary)
    );
  }

  buttons.push(
    new ButtonBuilder()
      .setCustomId(`sfx:del:${authorId}`)
      .setEmoji('🗑️')
      .setStyle(ButtonStyle.Secondary)
  );

  return new ActionRowBuilder().addComponents(...buttons);
}

/**
 * Detect broken social links in a Discord message and send inline-playable proxy embeds.
 * @returns {Promise<boolean>} true if a message was sent
 */
export async function handleSocialEmbedFix(message, config, options = {}) {
  const socialConfig = config?.socialEmbedFix;
  if (!socialConfig || socialConfig.enabled === false) return false;

  const ignored = Array.isArray(socialConfig.ignoredChannelIds) ? socialConfig.ignoredChannelIds : [];
  const channelId = message?.channel?.id;
  const parentId = message?.channel?.parentId;
  if ((channelId && ignored.includes(channelId)) || (parentId && ignored.includes(parentId))) {
    return false;
  }

  const rawMatches = extractSocialLinks(message?.content || '', socialConfig);
  if (rawMatches.length === 0) return false;

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const resolvedItems = [];
  for (const item of rawMatches) {
    const resolved = item.needsRedirectResolve
      ? await resolveShortSocialRedirect(item, fetchImpl)
      : item;
    if (!resolved) continue;
    resolvedItems.push({
      ...item,
      ...resolved,
      label: SOCIAL_PLATFORMS[item.platform].label,
      providers: SOCIAL_PLATFORMS[item.platform].providers,
    });
  }

  if (resolvedItems.length === 0) return false;

  const providerIndex = 0;
  const content = formatSocialReplyContent(resolvedItems, providerIndex);
  if (!content) return false;

  const authorId = message.author?.id || '0';
  const hasSwitchable = resolvedItems.some((i) => !i.shortSubdomain && i.providers.length > 1);
  const token = hasSwitchable
    ? saveReplyState({ authorId, items: resolvedItems, providerIndex })
    : null;

  const row = buildSocialActionRow(authorId, resolvedItems, token);

  if (typeof message.channel?.send === 'function') {
    await message.channel.send({
      content,
      components: [row],
      allowedMentions: { parse: [] },
    });
  } else {
    await message.reply({
      content,
      components: [row],
      allowedMentions: { repliedUser: false, parse: [] },
    });
  }

  if (socialConfig.suppressOriginalEmbed !== false && typeof message.suppressEmbeds === 'function') {
    await message.suppressEmbeds(true).catch(() => null);
  }

  return true;
}

/**
 * Handle `sfx:*` button interactions (`sfx:del:<authorId>` and `sfx:alt:<authorId>:<token>`).
 */
export async function handleSocialEmbedButton(interaction) {
  const parts = String(interaction?.customId || '').split(':');
  const action = parts[1];
  const authorId = parts[2];
  const token = parts[3];

  const isAuthor = Boolean(authorId && interaction.user?.id === authorId);
  const isModerator = Boolean(
    interaction.memberPermissions?.has?.(PermissionFlagsBits.ManageMessages) ||
    interaction.memberPermissions?.has?.(PermissionFlagsBits.Administrator)
  );

  if (!isAuthor && !isModerator) {
    return interaction.reply({
      content: '❌ Chỉ người gửi link gốc hoặc Moderator mới có quyền thao tác nút này.',
      ephemeral: true,
    });
  }

  if (action === 'del') {
    if (typeof interaction.deferUpdate === 'function') {
      await interaction.deferUpdate().catch(() => null);
    }
    await interaction.message?.delete?.().catch(() => null);
    return;
  }

  if (action === 'alt') {
    const state = token ? _replyStateMap.get(token) : null;
    if (!state || Date.now() - state.createdAt >= STATE_TTL_MS) {
      if (token) _replyStateMap.delete(token);
      return interaction.reply({
        content: '⏳ Phiên đổi nguồn đã hết hạn (quá 6 giờ hoặc bot vừa khởi động lại).',
        ephemeral: true,
      });
    }

    const maxProviders = Math.max(...state.items.map((i) => i.providers.length), 1);
    const nextIndex = (state.providerIndex + 1) % maxProviders;
    state.providerIndex = nextIndex;
    state.createdAt = Date.now();

    const content = formatSocialReplyContent(state.items, nextIndex);
    const row = buildSocialActionRow(state.authorId, state.items, token);

    return interaction.update({
      content,
      components: [row],
    });
  }
}
