// ── Lavalink Client Wrapper (Hybrid Auto-Discovery & Self-Healing) ────────────
// Audio pipeline:
//   Bot (Node.js)  ──sendVoiceUpdate──►  Discord Gateway
//   Bot (Node.js)  ──REST/WS──────────►  Lavalink / NodeLink Server
//                                              ↓
//                                        youtube-source / LavaSrc
//
// Modes (resolved automatically from environment):
//   1. auto_public (when LAVALINK_HOST is unset or "auto", unless LAVALINK_PUBLIC_FALLBACK="false"):
//      Auto-discovers, probes (/v4/info + ytsearch/scsearch), and maintains up
//      to 3 healthy public Lavalink v4 nodes from distinct providers.
//   2. disabled (when LAVALINK_HOST is unset or "auto" and LAVALINK_PUBLIC_FALLBACK="false"):
//      No Lavalink nodes connected; music commands reply gracefully.
//   3. private (default when LAVALINK_HOST is set to a private host/IP):
//      Connects private "main" node only — NO public directory requests or fallback.
//   4. hybrid (when LAVALINK_HOST is set to a private host/IP AND LAVALINK_PUBLIC_FALLBACK="true"):
//      Connects private "main" node with highest priority and falls back to public pool.
//   5. local (when LAVALINK_HOST is "localhost" or "127.0.0.1"):
//      Connects local node only (no external directory requests).

import dns from 'node:dns';
import net from 'node:net';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { LavalinkManager } from 'lavalink-client';
import { destroyPlayerPreserving247 } from './voice247.js';

export const PUBLIC_LAVALINK_DIRECTORY_URLS = [
  'https://lavalink-list.ajieblogs.eu.org/All',
  'https://lavalink-list-api.pages.dev/nodes.json',
];

export const MAX_PUBLIC_NODES = 3;
export const MIN_HEALTHY_NODES = 2;
export const MAINTENANCE_INTERVAL_MS = 15 * 60_000;
export const DISCOVERY_COOLDOWN_MS = 60_000;
export const FORCE_DISCOVERY_FLOOR_MS = 15_000;
export const MAX_DISCOVERY_BACKOFF_MS = 10 * 60_000;
export const ERROR_DECAY_MS = 10 * 60_000;
export const CONNECTING_GRACE_MS = 15_000;

const TWO_LEVEL_PUBLIC_SUFFIXES = new Set(['co', 'com', 'net', 'org', 'my', 'eu', 'gov', 'edu']);

/** @type {LavalinkManager | null} */
let _manager = null;
let _lavalinkClient = null;
let _maintenanceTimer = null;
let _recoveryTimer = null;
let _discoveryInFlight = null;
let _lastDiscoveryAt = 0;
let _consecutiveDiscoveryFailures = 0;

/** @type {Map<string, { isPrivate: boolean, score: number, host: string, port: number, secure: boolean, providerKey: string, trackErrors: number, lastErrorAt: number, createdAt?: number }>} */
const _nodeMeta = new Map();

function attachSocketErrorNoop(sock) {
  if (sock && typeof sock.on === 'function') {
    sock.on('error', () => {});
  }
}

export function safeDeletePublicNode(nodeManager, node) {
  const id = getNodeId(node);
  const sock = node?.socket;
  try {
    nodeManager?.deleteNode?.(id, true);
  } catch {
    // ignore if player move not needed or already removed
  } finally {
    // lavalink-client removes all listeners right after socket.close(); re-attach a no-op
    // error handler so ws's deferred "closed before connection established" event cannot crash Node.
    attachSocketErrorNoop(sock);
  }
}

function wrapNodeDestroyWithSocketGuard(node) {
  if (!node || typeof node.destroy !== 'function' || node._wsDestroyGuarded) return;
  const originalDestroy = node.destroy.bind(node);
  node.destroy = (...args) => {
    const sock = node.socket;
    try {
      return originalDestroy(...args);
    } finally {
      attachSocketErrorNoop(sock);
    }
  };
  node._wsDestroyGuarded = true;
}

// ── Mode & Validation Helpers ─────────────────────────────────────────────────

export function getDirectoryUrls(env = process.env) {
  const custom = String(env?.LAVALINK_DIRECTORY_URLS ?? '').trim();
  if (!custom) return [...PUBLIC_LAVALINK_DIRECTORY_URLS];
  const parsed = custom
    .split(',')
    .map((u) => u.trim())
    .filter((u) => /^https?:\/\//i.test(u));
  return parsed.length > 0 ? parsed : [...PUBLIC_LAVALINK_DIRECTORY_URLS];
}

export function resolveLavalinkMode(env = process.env) {
  const host = String(env?.LAVALINK_HOST ?? '').trim();
  const lower = host.toLowerCase();
  const publicFallback = String(env?.LAVALINK_PUBLIC_FALLBACK ?? '').trim().toLowerCase();
  if (lower === 'localhost' || lower === '127.0.0.1') return 'local';
  if (host && lower !== 'auto') {
    return publicFallback === 'true' ? 'hybrid' : 'private';
  }
  if (publicFallback === 'false') return 'disabled';
  return 'auto_public';
}

function isPrivateOrReservedIpv4(ip) {
  const octets = ip.split('.').map(Number);
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

/**
 * SSRF guard for public Lavalink directory candidates.
 * Rejects loopback, private, link-local, metadata, IPv6, and malformed hosts.
 */
export function isSafePublicLavalinkHost(rawHost) {
  if (typeof rawHost !== 'string') return false;
  const host = rawHost.trim().toLowerCase();
  if (!host || host.length > 253) return false;
  if (/[\s/\\?#@:[\]]/.test(host)) return false;

  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    host.endsWith('.arpa')
  ) {
    return false;
  }

  const ipType = net.isIP(host);
  if (ipType === 6) return false;
  if (ipType === 4) return !isPrivateOrReservedIpv4(host);

  return host.includes('.') && /^[a-z0-9.-]+$/.test(host) && !host.startsWith('.') && !host.endsWith('.');
}

export function rootProviderKey(host) {
  const parts = String(host ?? '').trim().toLowerCase().split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const tld = parts[parts.length - 1];
  const sld = parts[parts.length - 2];
  if ((tld.length === 2 && TWO_LEVEL_PUBLIC_SUFFIXES.has(sld)) || (sld === 'eu' && tld === 'org')) {
    return parts.slice(-3).join('.');
  }
  return parts.slice(-2).join('.');
}

function makePublicNodeId(host, port, secure) {
  return `pub:${host.toLowerCase()}:${port}${secure ? ':tls' : ''}`;
}

function expandIpv6ToGroups(rawIp) {
  const ip = String(rawIp ?? '').split('%')[0].trim().toLowerCase();
  if (!ip) return null;

  // Handle trailing dotted-quad IPv4 segment (e.g., ::ffff:127.0.0.1, 64:ff9b::127.0.0.1)
  let working = ip;
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const ipv4Part = working.slice(lastColon + 1);
    if (net.isIP(ipv4Part) !== 4) return null;
    const o = ipv4Part.split('.').map(Number);
    const high = ((o[0] << 8) | o[1]).toString(16);
    const low = ((o[2] << 8) | o[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const parts = working.split('::');
  if (parts.length > 2) return null;

  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (parts.length === 1 ? missing !== 0 : missing < 0) return null;

  const full = parts.length === 2
    ? [...left, ...Array(missing).fill('0'), ...right]
    : left;
  if (full.length !== 8) return null;

  const groups = full.map((g) => {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return NaN;
    return Number.parseInt(g, 16);
  });
  return groups.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff) ? null : groups;
}

function groupsToTrailingIpv4(groups) {
  const o0 = (groups[6] >> 8) & 0xff;
  const o1 = groups[6] & 0xff;
  const o2 = (groups[7] >> 8) & 0xff;
  const o3 = groups[7] & 0xff;
  return `${o0}.${o1}.${o2}.${o3}`;
}

function isPrivateOrReservedIpv6(ip) {
  const groups = expandIpv6ToGroups(ip);
  if (!groups) return true;

  const allZeroPrefix6 = groups.slice(0, 6).every((g) => g === 0);
  const allZeroPrefix5 = groups.slice(0, 5).every((g) => g === 0);

  // Unspecified ::, loopback ::1
  if (allZeroPrefix6 && groups[6] === 0 && (groups[7] === 0 || groups[7] === 1)) return true;

  // IPv4-mapped IPv6 (::ffff:0:0/96) — covers BOTH dotted (::ffff:127.0.0.1) & hex (::ffff:7f00:1)
  if (allZeroPrefix5 && groups[5] === 0xffff) {
    return isPrivateOrReservedIpv4(groupsToTrailingIpv4(groups));
  }

  // Deprecated IPv4-compatible IPv6 (::a.b.c.d)
  if (allZeroPrefix6) {
    return isPrivateOrReservedIpv4(groupsToTrailingIpv4(groups));
  }

  // NAT64 well-known (64:ff9b::/96) & local-use (64:ff9b:1::/48)
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && (groups[2] === 0x0000 || groups[2] === 0x0001)) {
    if (groups[2] === 0x0001) return true;
    return isPrivateOrReservedIpv4(groupsToTrailingIpv4(groups));
  }

  // Unique local fc00::/7, link-local fe80::/10, multicast ff00::/8
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  if ((groups[0] & 0xff00) === 0xff00) return true;

  // Documentation 2001:db8::/32, Teredo 2001:0::/32, 6to4 2002::/16
  if (groups[0] === 0x2001 && (groups[1] === 0x0db8 || groups[1] === 0x0000)) return true;
  if (groups[0] === 0x2002) return true;

  return false;
}

export function isPublicIpAddress(ip) {
  const ipType = net.isIP(String(ip ?? '').trim());
  if (ipType === 4) return !isPrivateOrReservedIpv4(String(ip).trim());
  if (ipType === 6) return !isPrivateOrReservedIpv6(String(ip).trim());
  return false;
}

/**
 * Resolves a public Lavalink hostname via DNS and verifies every returned IP
 * is publicly routable (blocks DNS-based SSRF / rebinding to private/metadata IPs).
 */
export async function resolveAndValidatePublicHost(rawHost, dnsLookupImpl = dns.promises.lookup) {
  if (!isSafePublicLavalinkHost(rawHost)) return false;
  const host = rawHost.trim().toLowerCase();
  if (net.isIP(host) !== 0) {
    return isPublicIpAddress(host);
  }
  try {
    const records = await dnsLookupImpl(host, { all: true });
    if (!Array.isArray(records) || records.length === 0) return false;
    return records.every((rec) => rec && isPublicIpAddress(rec.address));
  } catch {
    return false;
  }
}

export function normalizePublicNodeCandidate(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.version != null && String(raw.version).trim().toLowerCase() !== 'v4') {
    return null;
  }
  if (!isSafePublicLavalinkHost(raw.host)) return null;

  // Enforce TLS (https / wss) for all public community Lavalink nodes
  if (raw.secure !== true) return null;

  const host = raw.host.trim();
  const port = Number(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  const password = typeof raw.password === 'string' ? raw.password : '';
  if (!password) return null;

  const secure = true;
  return {
    host,
    port,
    password,
    secure,
    providerKey: rootProviderKey(host),
    id: makePublicNodeId(host, port, secure),
  };
}

// ── Public Node Probing & Discovery ───────────────────────────────────────────

function isRedirectStatus(status) {
  return status >= 300 && status < 400;
}

async function fetchDirectoryWithSafeRedirects(initialUrl, fetchImpl, dnsLookupImpl = null, maxHops = 2) {
  let currentUrl = String(initialUrl);
  const shouldCheckDns = Boolean(dnsLookupImpl) || fetchImpl === globalThis.fetch;

  for (let hop = 0; hop <= maxHops; hop++) {
    const res = await fetchImpl(currentUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(5_000),
    });

    if (!isRedirectStatus(Number(res?.status))) {
      return res;
    }

    if (hop >= maxHops) {
      throw new Error(`Too many redirects (${maxHops}) fetching directory URL`);
    }

    const location = res?.headers?.get?.('location');
    if (!location) {
      throw new Error(`Redirect (${res?.status}) missing Location header`);
    }

    let nextUrl;
    try {
      nextUrl = new URL(location, currentUrl);
    } catch {
      throw new Error('Invalid redirect URL');
    }

    if (nextUrl.protocol !== 'https:') {
      throw new Error(`Blocked non-HTTPS directory redirect: ${nextUrl.protocol}`);
    }
    if (!isSafePublicLavalinkHost(nextUrl.hostname)) {
      throw new Error(`Blocked unsafe directory redirect host: ${nextUrl.hostname}`);
    }
    if (shouldCheckDns) {
      const safeDns = await resolveAndValidatePublicHost(nextUrl.hostname, dnsLookupImpl || dns.promises.lookup);
      if (!safeDns) {
        throw new Error(`Blocked directory redirect resolving to non-public IP: ${nextUrl.hostname}`);
      }
    }

    currentUrl = nextUrl.toString();
  }

  throw new Error('Exceeded directory redirect limit');
}

/**
 * Probe a candidate Lavalink v4 node with /v4/info + quick ytsearch / scsearch checks.
 * Never logs node authorization passwords.
 */
export async function probeLavalinkNode(candidate, fetchImpl = globalThis.fetch, dnsLookupImpl = null) {
  if (!candidate || typeof fetchImpl !== 'function') return null;
  if (candidate.secure !== true) return null;

  // Always resolve & validate DNS before fetching at runtime (or when caller supplies dnsLookupImpl).
  // Offline unit tests that inject a mock fetchImpl without dnsLookupImpl bypass OS DNS lookups.
  const shouldCheckDns = Boolean(dnsLookupImpl) || fetchImpl === globalThis.fetch;
  if (shouldCheckDns) {
    const safeDns = await resolveAndValidatePublicHost(candidate.host, dnsLookupImpl || dns.promises.lookup);
    if (!safeDns) return null;
  }

  const proto = 'https';
  const base = `${proto}://${candidate.host}:${candidate.port}`;
  const headers = { Authorization: candidate.password };

  const startMs = Date.now();
  try {
    const infoRes = await fetchImpl(`${base}/v4/info`, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(3_500),
    });
    if (!infoRes?.ok || isRedirectStatus(Number(infoRes?.status))) return null;

    const info = await infoRes.json().catch(() => null);
    if (!info || !Array.isArray(info.sourceManagers)) return null;
    const latencyMs = Date.now() - startMs;
    const sources = info.sourceManagers.map((s) => String(s).toLowerCase());

    let ytOk = false;
    if (sources.length === 0 || sources.some((s) => s.includes('youtube'))) {
      try {
        const ytRes = await fetchImpl(
          `${base}/v4/loadtracks?identifier=${encodeURIComponent('ytsearch:lofi')}`,
          { headers, redirect: 'manual', signal: AbortSignal.timeout(3_500) }
        );
        if (ytRes?.ok && !isRedirectStatus(Number(ytRes?.status))) {
          const yt = await ytRes.json().catch(() => null);
          ytOk = yt?.loadType === 'search' && Array.isArray(yt?.data) && yt.data.length > 0;
        }
      } catch {
        ytOk = false;
      }
    }

    let scOk = false;
    if (sources.includes('soundcloud')) {
      try {
        const scRes = await fetchImpl(
          `${base}/v4/loadtracks?identifier=${encodeURIComponent('scsearch:lofi')}`,
          { headers, redirect: 'manual', signal: AbortSignal.timeout(3_000) }
        );
        if (scRes?.ok && !isRedirectStatus(Number(scRes?.status))) {
          const sc = await scRes.json().catch(() => null);
          scOk = sc?.loadType === 'search' && Array.isArray(sc?.data) && sc.data.length > 0;
        }
      } catch {
        scOk = false;
      }
    }

    if (!ytOk && !scOk) return null;

    const hasRichSources = ['spotify', 'applemusic', 'deezer', 'jiosaavn'].some((s) => sources.includes(s));
    const score =
      (ytOk ? 50 : 0) +
      (scOk ? 20 : 0) +
      (hasRichSources ? 15 : 0) +
      (candidate.secure ? 10 : 0) -
      Math.min(30, latencyMs / 100);

    return {
      ...candidate,
      infoOk: true,
      latencyMs,
      ytOk,
      scOk,
      hasRichSources,
      score: Number(score.toFixed(2)),
    };
  } catch {
    return null;
  }
}

/**
 * Fetch public Lavalink v4 directories, probe candidates concurrently,
 * deduplicate by root provider domain, and return top N healthy nodes.
 */
export async function discoverPublicLavalinkNodes(options = {}) {
  const {
    maxNodes = MAX_PUBLIC_NODES,
    directoryUrls = getDirectoryUrls(),
    fetchImpl = globalThis.fetch,
    dnsLookupImpl = null,
    excludeEndpoints = new Set(),
    excludeProviders = new Set(),
  } = options;

  if (typeof fetchImpl !== 'function' || maxNodes <= 0) return [];

  const dirSettled = await Promise.allSettled(
    directoryUrls.map(async (url) => {
      const res = await fetchDirectoryWithSafeRedirects(url, fetchImpl, dnsLookupImpl);
      if (!res?.ok) throw new Error(`HTTP ${res?.status ?? '?'}`);
      const json = await res.json();
      if (!Array.isArray(json)) throw new Error('Expected JSON array');
      return json;
    })
  );

  const uniqueCandidates = new Map();
  for (const entry of dirSettled) {
    if (entry.status !== 'fulfilled') continue;
    for (const raw of entry.value) {
      const norm = normalizePublicNodeCandidate(raw);
      if (!norm) continue;
      const endpointKey = `${norm.host.toLowerCase()}:${norm.port}:${norm.secure}`;
      if (excludeEndpoints.has(endpointKey) || excludeProviders.has(norm.providerKey)) continue;
      if (!uniqueCandidates.has(endpointKey)) {
        uniqueCandidates.set(endpointKey, norm);
      }
    }
  }

  const candidates = [...uniqueCandidates.values()].slice(0, 20);
  if (candidates.length === 0) return [];

  const probeSettled = await Promise.allSettled(
    candidates.map((cand) => probeLavalinkNode(cand, fetchImpl, dnsLookupImpl))
  );

  const bestByProvider = new Map();
  for (const res of probeSettled) {
    if (res.status !== 'fulfilled' || !res.value) continue;
    const probed = res.value;
    const prev = bestByProvider.get(probed.providerKey);
    if (!prev || probed.score > prev.score) {
      bestByProvider.set(probed.providerKey, probed);
    }
  }

  return [...bestByProvider.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, maxNodes);
}

// ── Node Scoring & Selection ──────────────────────────────────────────────────

function getNodeId(node) {
  return String(node?.options?.id ?? node?.id ?? 'unknown');
}

function getRecentTrackErrors(meta, now = Date.now()) {
  if (!meta || !meta.trackErrors) return 0;
  if (now - (meta.lastErrorAt || 0) > ERROR_DECAY_MS) {
    meta.trackErrors = 0;
    return 0;
  }
  return meta.trackErrors;
}

function getEffectiveNodeScore(node, now = Date.now()) {
  const id = getNodeId(node);
  const meta = _nodeMeta.get(id);
  const baseScore = meta?.score ?? 0;
  const errors = getRecentTrackErrors(meta, now);
  const players = Number(node?.stats?.players ?? 0);
  return baseScore - errors * 25 - players * 5;
}

/**
 * Pick the healthiest connected node (preferring private node, then highest-scoring public node).
 */
export function selectBestLavalinkNode(excludeNodeId = null) {
  if (!_manager?.nodeManager?.nodes) return null;
  const connected = [..._manager.nodeManager.nodes.values()].filter((n) => {
    if (!n?.connected) return false;
    if (excludeNodeId && getNodeId(n) === excludeNodeId) return false;
    return true;
  });
  if (connected.length === 0) return null;

  const now = Date.now();
  const privateHealthy = connected.filter((n) => {
    const meta = _nodeMeta.get(getNodeId(n));
    return meta?.isPrivate && getRecentTrackErrors(meta, now) < 5;
  });
  if (privateHealthy.length > 0) {
    return privateHealthy.sort((a, b) => (a.stats?.players ?? 0) - (b.stats?.players ?? 0))[0];
  }

  return connected.sort((a, b) => getEffectiveNodeScore(b, now) - getEffectiveNodeScore(a, now))[0];
}

/**
 * Migrate active players off a disconnected/destroyed node to a healthy replacement.
 * Destroys unrecoverable players so voice channels never hang silently.
 */
export async function migratePlayersFromNode(deadNodeId) {
  const players = [...(_manager?.players?.values?.() ?? [])];
  if (!players.length) return { migrated: 0, destroyed: 0 };
  let migrated = 0;
  let destroyed = 0;
  for (const player of players) {
    const pNodeId = player?.node ? getNodeId(player.node) : null;
    if (!pNodeId || pNodeId !== deadNodeId) continue;
    const replacement = selectBestLavalinkNode(deadNodeId);
    if (replacement && typeof player.changeNode === 'function') {
      try {
        await player.changeNode(replacement);
        migrated += 1;
        continue;
      } catch (err) {
        console.warn(`[lavalink] Failed to migrate player ${player.guildId} from "${deadNodeId}":`, err?.message ?? err);
      }
    }
    const ch = player.get?.('textChannel');
    ch?.send?.('⚠️ Máy chủ nhạc hiện tại mất kết nối và không có node dự phòng — vui lòng dùng `/play` để phát lại.').catch?.(() => null);
    await destroyPlayerPreserving247(_lavalinkClient, player, { reason: 'node_lost' }).catch?.(() => player.destroy?.().catch?.(() => null));
    destroyed += 1;
  }
  return { migrated, destroyed };
}

// ── Initial Node Config Builder ───────────────────────────────────────────────

function buildInitialNodeConfigs(env = process.env) {
  const mode = resolveLavalinkMode(env);
  if (mode === 'auto_public' || mode === 'disabled') return [];

  const password = String(env.LAVALINK_PASSWORD ?? '').trim();
  if (!password) {
    console.warn(`[lavalink] LAVALINK_PASSWORD is not set; skipping private node "${mode}".`);
    return [];
  }

  if (mode === 'local') {
    const port = Number(env.LAVALINK_PORT ?? 2333);
    const nodeCfg = {
      id: 'local',
      host: String(env.LAVALINK_HOST).trim(),
      port,
      authorization: password,
      secure: false,
      retryAmount: 3,
      retryDelay: 5_000,
    };
    _nodeMeta.set('local', {
      isPrivate: true,
      score: 200,
      host: nodeCfg.host,
      port: nodeCfg.port,
      secure: false,
      providerKey: 'local',
      trackErrors: 0,
      lastErrorAt: 0,
    });
    return [nodeCfg];
  }

  const secure = env.LAVALINK_SECURE === 'true';
  const port = Number(env.LAVALINK_PORT ?? (secure ? 443 : 2333));
  const nodeCfg = {
    id: 'main',
    host: String(env.LAVALINK_HOST).trim(),
    port,
    authorization: password,
    secure,
    retryAmount: 5,
    retryDelay: 10_000,
  };
  _nodeMeta.set('main', {
    isPrivate: true,
    score: 200,
    host: nodeCfg.host,
    port: nodeCfg.port,
    secure,
    providerKey: rootProviderKey(nodeCfg.host),
    trackErrors: 0,
    lastErrorAt: 0,
  });
  return [nodeCfg];
}

// ── Self-Healing Pool Refresh ─────────────────────────────────────────────────

function getConnectedNodes() {
  if (!_manager?.nodeManager?.nodes) return [];
  return [..._manager.nodeManager.nodes.values()].filter((n) => Boolean(n?.connected));
}

function waitForAnyConnectedNode(timeoutMs = 2_500) {
  if (getConnectedNodes().length > 0) return Promise.resolve(true);
  if (!_manager?.nodeManager) return Promise.resolve(false);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      _manager?.nodeManager?.off?.('connect', onConnect);
      resolve(ok);
    };
    const onConnect = () => finish(true);
    _manager.nodeManager.on?.('connect', onConnect);
    const timer = setTimeout(() => finish(getConnectedNodes().length > 0), timeoutMs);
    timer.unref?.();
  });
}

function scheduleDiscoveryRecovery(delayMs = 2_000) {
  if (_recoveryTimer || !_manager) return;
  _recoveryTimer = setTimeout(() => {
    _recoveryTimer = null;
    ensureLavalinkNodes({ force: false }).catch((err) =>
      console.warn('[lavalink] Scheduled recovery failed:', err?.message ?? err)
    );
  }, delayMs);
  _recoveryTimer.unref?.();
}

/**
 * Ensure healthy Lavalink nodes are connected.
 * Skips network discovery when already healthy (>= MIN_HEALTHY_NODES or connected private node).
 */
export async function ensureLavalinkNodes({
  force = false,
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (_discoveryInFlight) return _discoveryInFlight;

  _discoveryInFlight = (async () => {
    if (!_manager?.nodeManager) return 0;

    const mode = resolveLavalinkMode(env);
    const connectedBefore = getConnectedNodes();

    if (mode === 'local' || mode === 'private' || mode === 'disabled') return connectedBefore.length;
    if (mode === 'hybrid') {
      const privateConnected = connectedBefore.some((n) => _nodeMeta.get(getNodeId(n))?.isPrivate);
      if (privateConnected) return connectedBefore.length;
      if (String(env?.LAVALINK_PUBLIC_FALLBACK ?? '').trim().toLowerCase() !== 'true') {
        return connectedBefore.length;
      }
    }

    if (!force && connectedBefore.length >= MIN_HEALTHY_NODES) {
      return connectedBefore.length;
    }

    const now = Date.now();
    const minWindow = force
      ? FORCE_DISCOVERY_FLOOR_MS
      : Math.min(MAX_DISCOVERY_BACKOFF_MS, DISCOVERY_COOLDOWN_MS * (2 ** _consecutiveDiscoveryFailures));
    if (_lastDiscoveryAt > 0 && now - _lastDiscoveryAt < minWindow) {
      return connectedBefore.length;
    }
    _lastDiscoveryAt = now;

    // Prune dead public nodes before adding fresh replacements.
    // Skip freshly-created nodes still mid-handshake (readyState === 0 / CONNECTING).
    for (const node of [..._manager.nodeManager.nodes.values()]) {
      const id = getNodeId(node);
      if (!node?.connected && id.startsWith('pub:')) {
        const meta = _nodeMeta.get(id);
        const isFreshlyConnecting =
          node?.socket?.readyState === 0 &&
          meta?.createdAt != null &&
          now - meta.createdAt < CONNECTING_GRACE_MS;
        if (isFreshlyConnecting) continue;

        safeDeletePublicNode(_manager.nodeManager, node);
        _nodeMeta.delete(id);
      }
    }

    const remainingConnected = getConnectedNodes();
    const needed = Math.max(0, MAX_PUBLIC_NODES - remainingConnected.length);
    if (needed === 0) return remainingConnected.length;

    const excludeEndpoints = new Set();
    const excludeProviders = new Set();
    for (const node of remainingConnected) {
      const id = getNodeId(node);
      const meta = _nodeMeta.get(id);
      const host = meta?.host ?? node?.options?.host;
      const port = meta?.port ?? node?.options?.port;
      const secure = meta?.secure ?? Boolean(node?.options?.secure);
      if (host && port) {
        excludeEndpoints.add(`${String(host).toLowerCase()}:${port}:${secure}`);
        excludeProviders.add(meta?.providerKey ?? rootProviderKey(host));
      }
    }

    const discovered = await discoverPublicLavalinkNodes({
      maxNodes: needed,
      directoryUrls: getDirectoryUrls(env),
      fetchImpl,
      excludeEndpoints,
      excludeProviders,
    });

    if (discovered.length === 0) {
      _consecutiveDiscoveryFailures = Math.min(4, _consecutiveDiscoveryFailures + 1);
      console.warn('[lavalink] Auto-discovery found 0 reachable v4 nodes (will retry after backoff).');
      return remainingConnected.length;
    }

    _consecutiveDiscoveryFailures = 0;

    const connectPromises = [];
    for (const cand of discovered) {
      if (_manager.nodeManager.nodes.has(cand.id)) continue;
      _nodeMeta.set(cand.id, {
        isPrivate: false,
        score: cand.score,
        host: cand.host,
        port: cand.port,
        secure: cand.secure,
        providerKey: cand.providerKey,
        trackErrors: 0,
        lastErrorAt: 0,
        createdAt: Date.now(),
      });

      try {
        const created = _manager.nodeManager.createNode({
          id: cand.id,
          host: cand.host,
          port: cand.port,
          authorization: cand.password,
          secure: cand.secure,
          retryAmount: 2,
          retryDelay: 10_000,
        });
        wrapNodeDestroyWithSocketGuard(created);
        console.log(
          `[lavalink] 🌐 Selected public node "${cand.id}" (latency=${cand.latencyMs}ms, yt=${cand.ytOk}, sc=${cand.scOk}, score=${cand.score})`
        );
        if (typeof created?.connect === 'function') {
          connectPromises.push(Promise.resolve(created.connect()).catch(() => null));
        }
      } catch (err) {
        console.warn(`[lavalink] Failed to register public node ${cand.id}: ${err?.message ?? err}`);
      }
    }

    if (connectPromises.length > 0 && (force || remainingConnected.length === 0)) {
      await Promise.race([
        Promise.allSettled(connectPromises),
        waitForAnyConnectedNode(2_500),
      ]);
      if (getConnectedNodes().length > 0) {
        _manager.initiated = true;
      }
    }

    return getConnectedNodes().length;
  })().finally(() => {
    _discoveryInFlight = null;
  });

  return _discoveryInFlight;
}

// ── Init & Lifecycle ──────────────────────────────────────────────────────────

/**
 * Call once inside ClientReady.
 * Never throws — connection failures & public discovery run without blocking startup.
 * @param {import('discord.js').Client} client
 * @returns {Promise<LavalinkManager>}
 */
export async function initLavalink(client) {
  if (_manager) return _manager;
  _lavalinkClient = client;

  const initialNodes = buildInitialNodeConfigs();
  const mode = resolveLavalinkMode();

  _manager = new LavalinkManager({
    nodes: initialNodes,

    nodeResolver: () => selectBestLavalinkNode(),

    sendToShard: (guildId, payload) => {
      const guild = client.guilds.cache.get(guildId);
      if (guild?.shard) guild.shard.send(payload);
    },

    client: {
      id: client.user?.id,
      username: client.user?.username ?? 'Bot',
    },

    playerOptions: {
      leaveOnEnd: true,
      leaveOnEndCooldown: 90_000,
      leaveOnEmpty: true,
      leaveOnEmptyCooldown: 20_000,
      selfDeaf: true,
      defaultVolume: 70,
      volumeDecrementer: 0.85,
      clientBasedPositionUpdateInterval: 1000,
    },
  });

  // ── Node events on NodeManager ─────────────────────────────────────────────

  _manager.nodeManager.on('connect', (node) => {
    _manager.initiated = true;
    const id = getNodeId(node);
    const meta = _nodeMeta.get(id);
    if (meta) {
      meta.trackErrors = 0;
    }
    console.log(`[lavalink] ✅ Node "${id}" connected → ${node.options.host}:${node.options.port}`);
  });

  _manager.nodeManager.on('disconnect', (node, reason) => {
    const id = getNodeId(node);
    console.warn(`[lavalink] ⚠️ Node "${id}" disconnected — code ${reason?.code ?? '?'}`);
    migratePlayersFromNode(id).catch(() => null);
    if (getConnectedNodes().length < MIN_HEALTHY_NODES && resolveLavalinkMode() !== 'local') {
      scheduleDiscoveryRecovery(2_000);
    }
  });

  _manager.nodeManager.on('error', (node, error) => {
    if (error == null || typeof error === 'function' || typeof error?.message === 'function') return;
    console.error(`[lavalink] ❌ Node "${getNodeId(node)}" error: ${error?.message ?? error}`);
  });

  _manager.nodeManager.on('reconnecting', (node) => {
    console.log(`[lavalink] 🔄 Node "${getNodeId(node)}" reconnecting…`);
  });

  _manager.nodeManager.on('destroy', (node, destroyReason) => {
    const id = getNodeId(node);
    console.warn(`[lavalink] 💀 Node "${id}" destroyed — reason: ${destroyReason ?? 'unknown'}`);
    if (id.startsWith('pub:')) {
      _nodeMeta.delete(id);
    }
    migratePlayersFromNode(id).catch(() => null);
    if (getConnectedNodes().length < MIN_HEALTHY_NODES && resolveLavalinkMode() !== 'local') {
      scheduleDiscoveryRecovery(1_500);
    }
  });

  // ── Player events ──────────────────────────────────────────────────────────

  _manager.on('trackStart', (player, track) => {
    console.log(`[lavalink] ▶️ trackStart: "${track.info.title}" | guild ${player.guildId}`);
    player.set?.('consecutiveTrackErrors', 0);
    const ch = player.get('textChannel');
    ch?.send(`▶️ Bắt đầu phát: **${track.info.title}**`).catch(() => null);

    const stateStore = client.stateStore;
    if (stateStore && player.guildId) {
      const queueData = {
        current: { title: track.info.title, uri: track.info.uri, author: track.info.author, duration: track.info.duration },
        tracks: (player.queue.tracks || []).map((t) => ({ title: t.info?.title, uri: t.info?.uri, author: t.info?.author, duration: t.info?.duration })),
        updatedAt: new Date().toISOString(),
      };
      stateStore.saveMusicQueue(player.guildId, queueData).catch(() => null);
    }
  });

  _manager.on('trackEnd', (player, track, payload) => {
    console.log(`[lavalink] ⏹ trackEnd: "${track.info.title}" | reason: ${payload.reason}`);
  });

  _manager.on('trackError', (player, track, payload) => {
    const nodeId = player?.node ? getNodeId(player.node) : null;
    if (nodeId && _nodeMeta.has(nodeId)) {
      const meta = _nodeMeta.get(nodeId);
      const now = Date.now();
      meta.trackErrors = getRecentTrackErrors(meta, now) + 1;
      meta.lastErrorAt = now;
    }

    console.error(`[lavalink] ❌ trackError: "${track?.info?.title}" | ${payload?.exception?.message}`);
    const ch = player.get('textChannel');
    const consecutive = (Number(player.get?.('consecutiveTrackErrors')) || 0) + 1;
    player.set?.('consecutiveTrackErrors', consecutive);
    if (consecutive >= 3) {
      ch?.send?.('⚠️ Nhiều bài liên tiếp bị lỗi — đã tạm dừng hàng phát để tránh lặp lỗi.').catch?.(() => null);
      if (Array.isArray(player.queue?.tracks)) {
        player.queue.tracks.length = 0;
      }
      if (typeof player.stopPlaying === 'function') {
        player.stopPlaying(true, false).catch?.(() => null);
        destroyPlayerPreserving247(_lavalinkClient, player, { reason: 'track_errors' }).catch?.(() => null);
      } else {
        destroyPlayerPreserving247(_lavalinkClient, player, { reason: 'track_errors' }).catch?.(() => player.destroy?.().catch?.(() => null));
      }
      return;
    }
    ch?.send({
      content: `⚠️ Lỗi phát nhạc: ${payload?.exception?.message ?? 'unknown error'}`,
      allowedMentions: { parse: [] },
    }).catch(() => null);
    player.skip().catch(() => null);
  });

  _manager.on('trackStuck', (player, track, payload) => {
    console.warn(`[lavalink] ⚠️ trackStuck: "${track.info.title}" | ${payload.thresholdMs}ms — skipping`);
    player.skip().catch(() => null);
  });

  _manager.on('queueEnd', async (player) => {
    console.log(`[lavalink] 📭 queueEnd | guild ${player.guildId}`);
    const stateStore = client.stateStore;
    if (stateStore && player.guildId) {
      stateStore.clearMusicQueue(player.guildId).catch(() => null);
    }
    const isAutoplay = player.get('autoplay') ?? true;
    if (isAutoplay && player.queue.previous?.length > 0) {
      const lastTrack = player.queue.previous[player.queue.previous.length - 1];
      const author = lastTrack?.info?.author ?? '';
      const title = lastTrack?.info?.title ?? '';

      if (author || title) {
        try {
          const searchQuery = `ytsearch:${author} ${title} audio`;
          console.log(`[lavalink] 📻 Auto-Play triggering search for "${searchQuery}"...`);
          const res = await player.search({ query: searchQuery }, lastTrack.requester);
          if (res?.tracks?.length > 0) {
            const nextTrack = res.tracks.find((t) => t.info.identifier !== lastTrack.info.identifier) ?? res.tracks[0];
            await player.queue.add(nextTrack);
            const ch = player.get('textChannel');
            const safeUri = typeof nextTrack.info?.uri === 'string' && /^https?:\/\//i.test(nextTrack.info.uri)
              ? nextTrack.info.uri
              : '';
            const trackLabel = safeUri
              ? `**[${nextTrack.info.title}](${safeUri})**`
              : `**${nextTrack.info.title ?? 'Unknown'}**`;
            ch?.send({
              content: `📻 **Auto-Play (Radio Mode):** Tự động phát bài liên quan tiếp theo: ${trackLabel}`,
              allowedMentions: { parse: [] },
            }).catch(() => null);
            await player.play();
            return;
          }
        } catch (err) {
          console.error('[lavalink] Auto-Play search error:', err.message);
        }
      }
    }
    const ch = player.get('textChannel');
    ch?.send('📭 Hàng nhạc đã hết.').catch(() => null);
    if (_lavalinkClient?.configStore) {
      const cfg = await _lavalinkClient.configStore.getGuildConfig(player.guildId, { fresh: true }).catch(() => null);
      if (cfg?.music?.stay247Enabled && cfg?.music?.stay247ChannelId) {
        await destroyPlayerPreserving247(_lavalinkClient, player, { reason: 'queue_end' }).catch(() => null);
      }
    }
  });

  _manager.on('playerCreate', (player) => {
    console.log(`[lavalink] playerCreate | guild ${player.guildId}`);
    player.set('autoplay', true);
    if (player.volume == null || !Number.isFinite(Number(player.volume))) {
      Promise.resolve(player.setVolume?.(70)).catch(() => null);
    }
  });

  _manager.on('playerDestroy', (player) => {
    console.log(`[lavalink] playerDestroy | guild ${player.guildId}`);
    const stateStore = client.stateStore;
    if (stateStore && player.guildId) {
      stateStore.clearMusicQueue(player.guildId).catch(() => null);
    }
  });

  _manager.on('error', (err) => {
    console.error('[lavalink] manager error (caught):', err?.message ?? err);
  });

  // ── Init manager ───────────────────────────────────────────────────────────
  if (initialNodes.length > 0) {
    try {
      await _manager.init({
        id: client.user.id,
        username: client.user.username,
      });
      console.log(`[lavalink] Manager initialised in ${mode} mode.`);
    } catch (err) {
      console.error('[lavalink] Initial node connection failed (will retry):', err?.message ?? err);
    }
    if (mode === 'hybrid' && getConnectedNodes().length === 0) {
      ensureLavalinkNodes({ force: false }).catch((err) =>
        console.warn('[lavalink] Hybrid public fallback failed:', err?.message ?? err)
      );
    }
  } else if (mode === 'auto_public') {
    console.log('[lavalink] Manager initialised in auto_public mode. Discovering healthy nodes in background…');
    try {
      await _manager.init({
        id: client.user.id,
        username: client.user.username,
      });
    } catch (err) {
      console.warn('[lavalink] auto_public init warning (will continue discovery):', err?.message ?? err);
    }
    ensureLavalinkNodes({ force: false }).catch((err) =>
      console.warn('[lavalink] Background auto-discovery failed:', err?.message ?? err)
    );
  } else if (mode === 'disabled') {
    console.log('[lavalink] Music disabled (LAVALINK_HOST unset and LAVALINK_PUBLIC_FALLBACK=false).');
  } else {
    console.warn(`[lavalink] Manager started in ${mode} mode with 0 configured nodes (check LAVALINK_PASSWORD).`);
  }

  if (!_maintenanceTimer && (mode === 'auto_public' || mode === 'hybrid')) {
    _maintenanceTimer = setInterval(() => {
      if (getConnectedNodes().length < MIN_HEALTHY_NODES) {
        ensureLavalinkNodes({ force: false }).catch(() => null);
      }
    }, MAINTENANCE_INTERVAL_MS);
    _maintenanceTimer.unref?.();
  }

  return _manager;
}

export function stopLavalinkAutoDiscovery() {
  if (_maintenanceTimer) {
    clearInterval(_maintenanceTimer);
    _maintenanceTimer = null;
  }
  if (_recoveryTimer) {
    clearTimeout(_recoveryTimer);
    _recoveryTimer = null;
  }
}

export function _resetLavalinkForTest() {
  stopLavalinkAutoDiscovery();
  _manager = null;
  _lavalinkClient = null;
  _discoveryInFlight = null;
  _lastDiscoveryAt = 0;
  _consecutiveDiscoveryFailures = 0;
  _nodeMeta.clear();
}

export function _setLavalinkManagerForTest(mgr, metaEntries = []) {
  _manager = mgr;
  _nodeMeta.clear();
  for (const [id, meta] of metaEntries) {
    _nodeMeta.set(id, {
      isPrivate: false,
      score: 0,
      host: 'test',
      port: 2333,
      secure: false,
      providerKey: 'test',
      trackErrors: 0,
      lastErrorAt: 0,
      ...meta,
    });
  }
}

// ── Getters ───────────────────────────────────────────────────────────────────

/**
 * Returns the LavalinkManager.
 * Returns null if initLavalink() hasn't been called yet — callers must handle null.
 */
export function getLavalinkManager() {
  return _manager;
}

/**
 * Return real-time Lavalink node connectivity health for heartbeats & dashboard status.
 */
export function getLavalinkHealthStatus() {
  if (!_manager || !_manager.nodeManager) {
    return {
      initialized: false,
      totalNodes: 0,
      connectedNodes: 0,
      nodes: [],
    };
  }

  const rawNodes = _manager.nodeManager.nodes;
  const nodeIterable = typeof rawNodes?.values === 'function' ? [...rawNodes.values()] : [];
  const nodes = nodeIterable.map((node) => ({
    id: getNodeId(node),
    connected: Boolean(node?.connected),
    sessionId: node?.sessionId ?? null,
  }));

  return {
    initialized: true,
    totalNodes: nodes.length,
    connectedNodes: nodes.filter((n) => n.connected).length,
    nodes,
  };
}

/**
 * Forward raw Discord gateway packets to Lavalink.
 * Call from bot.js raw event listener.
 */
export function forwardVoiceEvent(packet, _shardId) {
  if (_manager && (packet.t === 'VOICE_STATE_UPDATE' || packet.t === 'VOICE_SERVER_UPDATE')) {
    _manager.sendRawData(packet).catch(() => null);
  }
}

// ── Source detection ──────────────────────────────────────────────────────────

/**
 * Build Lavalink search query from user input.
 * Priority: direct URL → ytsearch (fallback to scsearch handled in music.js)
 */
export function buildLavalinkQuery(input) {
  const trimmed = input.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return { query: trimmed, isUrl: true };
  }
  return { query: `ytsearch:${trimmed}`, isUrl: false, searchTerm: trimmed };
}

// ── Display helpers ───────────────────────────────────────────────────────────

export function sourceLabel(track) {
  const src = track?.info?.sourceName ?? '';
  if (src === 'youtube') return '▶️ YouTube';
  if (src === 'soundcloud') return '🔶 SoundCloud';
  if (src === 'spotify') return '💚 Spotify';
  if (src === 'applemusic') return '🍎 Apple Music';
  if (src === 'deezer') return '🎵 Deezer';
  if (src === 'http') return '🔗 Direct';
  return '🎵';
}

export function fmt(msOrTrack) {
  let ms = msOrTrack;
  if (typeof msOrTrack === 'object' && msOrTrack !== null) {
    const info = msOrTrack.info ?? msOrTrack;
    ms = info.duration ?? info.length ?? msOrTrack.duration ?? 0;
  }
  const num = Number(ms);
  if (!num || isNaN(num) || num <= 0) return '?:??';
  const total = Math.floor(num / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;

  if (h > 0) {
    return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  }
  return `${m}:${s.toString().padStart(2, '0')}`;
}

/**
 * Tạo ActionRow chứa các nút bấm tương tác phát nhạc (Pause, Skip, Stop, Shuffle, Auto-Play)
 * @param {import('lavalink-client').Player} [player]
 */
export function buildMusicControlRow(player) {
  const isPaused = player?.paused ?? false;
  const isAutoplay = player?.get('autoplay') ?? true;

  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('music:control:pause_resume')
      .setLabel(isPaused ? '▶️ Tiếp tục' : '⏸️ Tạm dừng')
      .setStyle(isPaused ? ButtonStyle.Success : ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('music:control:skip')
      .setLabel('⏭️ Bỏ qua')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('music:control:stop')
      .setLabel('⏹️ Dừng')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId('music:control:shuffle')
      .setLabel('🔀 Trộn bài')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('music:control:autoplay')
      .setLabel(isAutoplay ? '📻 Radio: ON' : '📻 Radio: OFF')
      .setStyle(isAutoplay ? ButtonStyle.Success : ButtonStyle.Secondary)
  );
}
