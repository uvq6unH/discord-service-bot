import crypto from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import { resolveAndValidatePublicHost } from './music/lavalink.js';

export const SOCIAL_PLATFORM_KEYS = ['tiktok', 'twitter', 'instagram', 'facebook', 'reddit', 'threads'];

export const SOCIAL_PLATFORMS = {
  tiktok: {
    key: 'tiktok',
    label: 'TikTok',
    color: 0x010101,
    providers: ['tiktokez.com', 'tnktok.com'],
  },
  twitter: {
    key: 'twitter',
    label: 'X / Twitter',
    color: 0x1da1f2,
    providers: ['fixupx.com', 'vxtwitter.com', 'xeezz.com'],
  },
  instagram: {
    key: 'instagram',
    label: 'Instagram',
    color: 0xe1306c,
    providers: ['oginstagram.com', 'eeinstagram.com', 'zzinstagram.com'],
  },
  facebook: {
    key: 'facebook',
    label: 'Facebook',
    color: 0x0866ff,
    providers: ['facebed.com', 'facebed.seria.moe'],
  },
  reddit: {
    key: 'reddit',
    label: 'Reddit',
    color: 0xff4500,
    providers: ['redditez.com', 'vxreddit.com', 'rxddit.com'],
  },
  threads: {
    key: 'threads',
    label: 'Threads',
    color: 0x101010,
    providers: ['fzthreads.com', 'fixthreads.seria.moe'],
  },
};

const LEGACY_PROXY_HOSTS = [
  'vxtiktok.com', 'ddinstagram.com', 'kkinstagram.com', 'fxfb.com', 'fxfb.seria.moe',
  'vxthreads.net', 'fixthreads.net', 'fxtwitter.com', 'instagramez.com', 'facebookez.com',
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
const MAX_INLINE_VIDEO_BYTES = 50 * 1024 * 1024;
const REDIRECT_TIMEOUT_MS = 4_500;
const PROXY_VERIFY_TIMEOUT_MS = 6_500;
const VIDEO_HEAD_TIMEOUT_MS = 3_500;
const DISCORD_BOT_UA = 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)';
const STATE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_STATE_ENTRIES = 1_000;

const STUB_TITLES = /^(notice|embed failed|post unavailable|fixupx|fixthreads\.net|vxtwitter \/ fixvx|error|not found)$/i;
const STUB_DESCRIPTIONS = /due to a legal request|this service is no longer available/i;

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

const NAMED_HTML_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
});

export function decodeHtmlEntities(str) {
  if (!str) return '';
  return String(str).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] === '#') {
      const isHex = entity[1] === 'x' || entity[1] === 'X';
      const cp = Number.parseInt(isHex ? entity.slice(2) : entity.slice(1), isHex ? 16 : 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    const named = NAMED_HTML_ENTITIES[entity.toLowerCase()];
    return named !== undefined ? named : match;
  });
}

function parseOpenGraphMeta(html) {
  const map = new Map();
  const text = String(html || '');
  const tagRegex = /<meta\s+([\s\S]*?)>/gi;
  let tagMatch;
  while ((tagMatch = tagRegex.exec(text)) !== null) {
    const attrs = tagMatch[1];
    const keyMatch = attrs.match(/(?:property|name)=["']([^"']+)["']/i);
    const valMatch = attrs.match(/content=["']([\s\S]*?)["']/i);
    if (!keyMatch || !valMatch) continue;
    const key = keyMatch[1].toLowerCase();
    if (!map.has(key)) {
      map.set(key, decodeHtmlEntities(valMatch[1]).trim());
    }
  }
  return {
    title: map.get('og:title') || map.get('twitter:title') || '',
    description: map.get('og:description') || map.get('twitter:description') || '',
    siteName: map.get('og:site_name') || '',
    image: map.get('og:image') || map.get('og:image:secure_url') || map.get('twitter:image') || '',
    video: map.get('og:video') || map.get('og:video:secure_url') || map.get('twitter:player:stream') || '',
    card: map.get('twitter:card') || '',
  };
}

function getOrderedProviders(platformKey, canonicalPath = '') {
  const base = SOCIAL_PLATFORMS[platformKey]?.providers || [];
  if (platformKey === 'instagram' && /^\/(?:[^/\s]+\/)?(?:reels?|tv)|^\/share\/reel/i.test(canonicalPath)) {
    return ['eeinstagram.com', 'oginstagram.com', 'zzinstagram.com'];
  }
  return [...base];
}

function isFacebookSupportedPath(urlObj) {
  const path = urlObj.pathname;
  if (/^\/reel\/\d+\/?$/i.test(path)) return true;
  if (/^\/videos\/\d+\/?$/i.test(path)) return true;
  if (/^\/watch\/?$/i.test(path) && /^\d+$/.test(urlObj.searchParams.get('v') || '')) return true;
  if (/^\/share\/(?:r|v|p)\/[\w-]+\/?$/i.test(path)) return true;
  if (/^\/[^/\s]+\/(?:posts|videos)\/[\w.-]+\/?$/i.test(path)) return true;
  if (/^\/groups\/[^/\s]+\/(?:posts|permalink)\/\d+\/?$/i.test(path)) return true;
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
    if (/^\/@[^/\s]+\/post\/[\w-]+\/?$/i.test(urlObj.pathname) || /^\/share\/[\w-]+\/?$/i.test(urlObj.pathname)) {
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
  const providers = descriptor.providers || SOCIAL_PLATFORMS[descriptor.platform]?.providers || [];
  if (providers.length === 0) return null;
  if (descriptor.shortSubdomain) {
    return `https://${descriptor.shortSubdomain}.tnktok.com${descriptor.canonicalPath}${descriptor.search || ''}`;
  }
  const idx = ((providerIndex % providers.length) + providers.length) % providers.length;
  const providerHost = providers[idx];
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

const MAX_HTML_READ_BYTES = 128 * 1024;
const MAX_SAFE_REDIRECT_HOPS = 3;

async function readTextCapped(res, maxBytes = MAX_HTML_READ_BYTES) {
  if (!res) return '';
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let total = 0;
    let out = '';
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        const remaining = maxBytes - total;
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        total += slice.byteLength;
        out += decoder.decode(slice, { stream: total < maxBytes });
        if (value.byteLength > remaining) {
          await reader.cancel().catch(() => null);
          break;
        }
      }
      out += decoder.decode();
      return out;
    } finally {
      reader.releaseLock?.();
    }
  }
  const full = typeof res.text === 'function' ? await res.text() : '';
  return full.length > maxBytes ? full.slice(0, maxBytes) : full;
}

async function safeExternalFetch(url, options, fetchImpl, dnsLookupImpl = null) {
  const shouldCheckDns = Boolean(dnsLookupImpl) || fetchImpl === globalThis.fetch;
  let currentUrl = url;
  for (let hop = 0; hop <= MAX_SAFE_REDIRECT_HOPS; hop += 1) {
    let parsed;
    try {
      parsed = new URL(currentUrl);
    } catch {
      throw new Error('invalid_url');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('unsafe_protocol');
    }
    if (shouldCheckDns) {
      const ok = await resolveAndValidatePublicHost(parsed.hostname, dnsLookupImpl || undefined);
      if (!ok) throw new Error('blocked_private_host');
    }
    const res = await fetchImpl(currentUrl, { ...options, redirect: 'manual' });
    if (res && res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location');
      if (!location || hop === MAX_SAFE_REDIRECT_HOPS) return res;
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    return res;
  }
  throw new Error('too_many_redirects');
}

function makeTimeoutSignal(ms) {
  return typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(ms) : undefined;
}

/**
 * Probe a proxy URL with Discordbot UA to verify it returns real media metadata
 * and check whether an embedded mp4 exceeds Discord's 50 MB inline limit.
 */
export async function verifyProviderUrl(url, fetchImpl = globalThis.fetch, dnsLookupImpl = null) {
  if (typeof fetchImpl !== 'function') {
    return { ok: true, metadata: {} };
  }

  try {
    const res = await safeExternalFetch(
      url,
      {
        method: 'GET',
        headers: { 'User-Agent': DISCORD_BOT_UA },
        signal: makeTimeoutSignal(PROXY_VERIFY_TIMEOUT_MS),
      },
      fetchImpl,
      dnsLookupImpl
    );

    if (!res || !res.ok || (typeof res.status === 'number' && res.status >= 400)) {
      return { ok: false, reason: `http_${res?.status ?? 'error'}` };
    }

    const html = await readTextCapped(res, MAX_HTML_READ_BYTES);
    const meta = parseOpenGraphMeta(html);

    if (STUB_TITLES.test(meta.title) || STUB_DESCRIPTIONS.test(meta.description)) {
      return { ok: false, reason: 'stub_error_page' };
    }

    if (!meta.video && !meta.image && meta.description.length < 5) {
      return { ok: false, reason: 'empty_og_metadata' };
    }

    if (meta.video && /^https?:\/\//i.test(meta.video)) {
      try {
        const headRes = await safeExternalFetch(
          meta.video,
          {
            method: 'HEAD',
            signal: makeTimeoutSignal(VIDEO_HEAD_TIMEOUT_MS),
          },
          fetchImpl,
          dnsLookupImpl
        );
        if (headRes && (headRes.status === 404 || headRes.status === 410)) {
          return { ok: false, reason: `video_http_${headRes.status}` };
        }
        const len = Number(headRes?.headers?.get?.('content-length') || 0);
        if (Number.isFinite(len) && len > MAX_INLINE_VIDEO_BYTES) {
          return {
            ok: false,
            oversized: true,
            reason: 'video_too_large',
            metadata: {
              ...meta,
              sizeBytes: len,
              sizeMb: Number((len / (1024 * 1024)).toFixed(1)),
            },
          };
        }
      } catch {
        // Non-fatal if CDN blocks HEAD; keep proxy candidate
      }
    }

    return { ok: true, metadata: meta };
  } catch {
    return { ok: false, reason: 'fetch_error' };
  }
}

function isTransientVerifyFailure(reason) {
  return /^(fetch_error|http_(403|408|429|5\d\d|error))$/.test(String(reason || ''));
}

async function fetchOriginalThumbnail(originalUrl, fetchImpl) {
  if (!originalUrl || typeof fetchImpl !== 'function') return '';
  try {
    const res = await safeExternalFetch(
      originalUrl,
      {
        method: 'GET',
        headers: { 'User-Agent': DISCORD_BOT_UA },
        signal: makeTimeoutSignal(REDIRECT_TIMEOUT_MS),
      },
      fetchImpl
    );
    if (!res || !res.ok) return '';
    const html = await readTextCapped(res, MAX_HTML_READ_BYTES);
    const meta = parseOpenGraphMeta(html);
    return /^https?:\/\//i.test(meta.image) ? meta.image : '';
  } catch {
    return '';
  }
}

async function selectBestProvider(item, fetchImpl, skipVerify) {
  if (skipVerify) {
    return { mode: 'inline', providerIndex: 0 };
  }

  if (item.shortSubdomain) {
    const url = buildProviderUrl(item, 0);
    const check = await verifyProviderUrl(url, fetchImpl);
    if (check.ok) return { mode: 'inline', providerIndex: 0 };
    if (isTransientVerifyFailure(check.reason)) {
      return { mode: 'inline', providerIndex: 0, unverified: true };
    }
    return { mode: 'failed', reasons: [check.reason] };
  }

  let bestOversized = null;
  let firstTransientIndex = -1;
  const reasons = [];
  const providers = item.providers || [];

  for (let i = 0; i < providers.length; i += 1) {
    const url = buildProviderUrl(item, i);
    if (!url) continue;
    const check = await verifyProviderUrl(url, fetchImpl);
    if (check.ok) {
      return { mode: 'inline', providerIndex: i };
    }
    if (check.oversized && !bestOversized) {
      bestOversized = check.metadata;
    } else if (!check.oversized && isTransientVerifyFailure(check.reason) && firstTransientIndex === -1) {
      firstTransientIndex = i;
    }
    if (check.reason) reasons.push(check.reason);
  }

  if (bestOversized) {
    if (!bestOversized.image && item.originalUrl) {
      const thumb = await fetchOriginalThumbnail(item.originalUrl, fetchImpl);
      if (thumb) bestOversized.image = thumb;
    }
    return { mode: 'card', metadata: bestOversized };
  }

  if (firstTransientIndex !== -1) {
    return { mode: 'inline', providerIndex: firstTransientIndex, unverified: true };
  }

  return { mode: 'failed', reasons };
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
      color: SOCIAL_PLATFORMS[descriptor.platform].color,
      providers: getOrderedProviders(descriptor.platform, descriptor.canonicalPath),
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

function formatSocialReplyContent(items, offset = 0) {
  const hasSpoiler = items.some((item) => item.spoiler);
  const parts = items
    .map((item) => {
      const url = buildProviderUrl(item, (item.initialProviderIndex ?? 0) + offset);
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
  const maxProviders = Math.max(...items.map((item) => (item.shortSubdomain ? 1 : item.providers?.length || 1)), 1);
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

function cleanCardStatsLine(siteName) {
  if (!siteName) return '';
  const lines = String(siteName)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^facebed\b|^embedez\b/i.test(l));
  return lines.join(' · ').slice(0, 150);
}

function buildOversizedFallbackCard(item, meta, authorId) {
  const embed = new EmbedBuilder()
    .setColor(item.color || 0x5865f2)
    .setTitle(String(meta.title || `${item.label} Video`).slice(0, 200))
    .setURL(item.originalUrl);

  const descParts = [];
  if (meta.description) {
    const trimmedDesc = meta.description.length > 280 ? `${meta.description.slice(0, 277)}…` : meta.description;
    descParts.push(trimmedDesc);
  }
  const stats = cleanCardStatsLine(meta.siteName);
  if (stats) {
    descParts.push(`-# ${stats}`);
  }
  if (descParts.length > 0) {
    embed.setDescription(descParts.join('\n\n'));
  }

  if (meta.image && /^https?:\/\//i.test(meta.image)) {
    embed.setImage(meta.image);
  }

  const sizeLabel = meta.sizeMb ? `${meta.sizeMb} MB` : '>50 MB';
  embed.setFooter({
    text: `📹 Video dài (${sizeLabel}) — vượt giới hạn phát trực tiếp 50 MB của Discord`,
  });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel(`Xem trên ${item.label}`)
      .setEmoji('▶️')
      .setStyle(ButtonStyle.Link)
      .setURL(item.originalUrl),
    new ButtonBuilder()
      .setCustomId(`sfx:del:${authorId}`)
      .setEmoji('🗑️')
      .setStyle(ButtonStyle.Secondary)
  );

  return { embeds: [embed], components: [row], allowedMentions: { parse: [] } };
}

async function sendCleanMessage(message, payload) {
  if (typeof message.channel?.send === 'function') {
    await message.channel.send(payload);
  } else {
    await message.reply({
      ...payload,
      allowedMentions: { repliedUser: false, parse: [] },
    });
  }
}

/**
 * Detect broken social links in a Discord message, verify live proxy providers,
 * auto-failover across engines, and fall back to a Rich Card when video exceeds 50 MB.
 * @returns {Promise<boolean>} true if at least one embed or fallback card was sent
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
  const skipVerify = Boolean(options.skipVerify);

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
      color: SOCIAL_PLATFORMS[item.platform].color,
      providers: resolved.shortSubdomain
        ? ['tnktok.com']
        : getOrderedProviders(item.platform, resolved.canonicalPath || item.canonicalPath),
    });
  }

  if (resolvedItems.length === 0) return false;

  const selections = await Promise.all(
    resolvedItems.map((item) => selectBestProvider(item, fetchImpl, skipVerify))
  );

  const inlineItems = [];
  const cardItems = [];

  for (let i = 0; i < resolvedItems.length; i += 1) {
    const item = resolvedItems[i];
    const sel = selections[i];
    if (sel.mode === 'inline') {
      inlineItems.push({ ...item, initialProviderIndex: sel.providerIndex });
    } else if (sel.mode === 'card') {
      cardItems.push({ item, metadata: sel.metadata });
    }
  }

  if (inlineItems.length === 0 && cardItems.length === 0) {
    console.warn('[socialEmbedFix] Skipped message: all proxy providers failed', resolvedItems.map((i) => i.platform));
    return false;
  }

  const authorId = message.author?.id || '0';

  if (inlineItems.length > 0) {
    const content = formatSocialReplyContent(inlineItems, 0);
    if (content) {
      const hasSwitchable = inlineItems.some((i) => !i.shortSubdomain && i.providers.length > 1);
      const token = hasSwitchable
        ? saveReplyState({ authorId, items: inlineItems, offset: 0 })
        : null;
      const row = buildSocialActionRow(authorId, inlineItems, token);
      await sendCleanMessage(message, {
        content,
        components: [row],
        allowedMentions: { parse: [] },
      });
    }
  }

  for (const entry of cardItems) {
    const cardPayload = buildOversizedFallbackCard(entry.item, entry.metadata, authorId);
    await sendCleanMessage(message, cardPayload);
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
    const nextOffset = (state.offset + 1) % maxProviders;
    state.offset = nextOffset;
    state.createdAt = Date.now();

    const content = formatSocialReplyContent(state.items, nextOffset);
    const row = buildSocialActionRow(state.authorId, state.items, token);

    return interaction.update({
      content,
      components: [row],
    });
  }
}
