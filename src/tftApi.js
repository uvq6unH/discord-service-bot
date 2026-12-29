/**
 * tftApi.js — TFT wrapper using LoL endpoints (Dev API key compatible)
 *
 * Dev API keys do NOT have access to:
 *   ❌ /tft/league/v1/*
 *   ❌ /tft/match/v1/*
 *
 * Instead we use LoL endpoints available to all keys, filtering by TFT queues:
 *   ✅ /lol/league/v4/entries/by-puuid/{puuid}  → filter queueType TFT_*
 *   ✅ /lol/match/v5/matches/by-puuid/{puuid}   → filter queue 1090/1100/1130/1160
 *   ✅ /lol/match/v5/matches/{matchId}           → TFT match data lives here too
 *
 * CDragon static data (no auth needed):
 *   ✅ communitydragon.org — items, traits, champions, augments
 */

import https from 'node:https';
import { URL } from 'node:url';
import { stripHtmlTags } from './utils/stripHtmlTags.js';
import {
  REGIONS,
  cache as _cache,
  riotGetThrottled,
  apiKeyFingerprint,
  getSummonerByPuuid,
  getRankedInfo,
  getMatchHistory,
  getMatchDetail,
} from './lolApi.js';

// ── Re-exports ────────────────────────────────────────────────────────────────
export {
  REGIONS,
  getAccountByRiotId,
  getSummonerByPuuid,
  parseRiotId,
  getRegionChoices,
  formatDuration,
  RANK_EMOJIS,
} from './lolApi.js';

// ── Constants ─────────────────────────────────────────────────────────────────

const CDRAGON_TFT = 'https://raw.communitydragon.org/latest/cdragon/tft';

// TFT queue IDs used in match/v5
export const TFT_QUEUE_IDS = {
  1090: 'TFT Thường',
  1091: 'TFT Thường',
  1092: 'TFT Ranked',
  1100: 'Ranked TFT',
  1130: 'TFT Hyper Roll',
  1160: 'TFT Double Up',
};

const TFT_QUEUE_SET = new Set([1090, 1091, 1092, 1100, 1130, 1160]);

const TFT_RANK_EMOJIS = {
  IRON: '⚫', BRONZE: '🟤', SILVER: '⚪', GOLD: '🟡',
  PLATINUM: '🟢', EMERALD: '💚', DIAMOND: '🔵',
  MASTER: '🟣', GRANDMASTER: '🔴', CHALLENGER: '✨',
};

const TTL = {
  cdragon: 60 * 60 * 1000,  // 1 hour
  profile: 2  * 60 * 1000,  // 2 min
  match:   5  * 60 * 1000,  // 5 min
};

// ── HTTP helper (no auth — CDragon only) ──────────────────────────────────────

function httpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const options = {
      hostname: parsed.hostname,
      path: parsed.pathname + parsed.search,
      headers: { 'User-Agent': 'discord-service-bot/1.0', ...headers },
    };
    const req = https.get(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode === 404) { reject(Object.assign(new Error('Not found'), { status: 404 })); return; }
        if (res.statusCode === 429) { reject(Object.assign(new Error('Rate limited'), { status: 429 })); return; }
        if (res.statusCode >= 400) {
          console.error(`[CDragon] HTTP ${res.statusCode} for ${url}`);
          reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode })); return;
        }
        try { resolve(JSON.parse(body)); } catch { reject(new Error('Invalid JSON')); }
      });
    });
    req.on('error', reject);
    req.setTimeout(15_000, () => { req.destroy(); reject(new Error('Request timeout')); });
  });
}

// ── Riot API — Official /tft/* v1 endpoints with Dev-key /lol/* fallback ───────

/**
 * TFT summoner profile — uses /tft/summoner/v1/summoners/by-puuid (works with TFT keys),
 * falling back to /lol/summoner/v4 on 403/404 for LoL-only Dev keys.
 */
export async function getTftSummonerByPuuid(puuid, region, apiKey) {
  const keyTag = apiKeyFingerprint(apiKey);
  const cacheKey = `tft:summoner:${keyTag}:${region}:${puuid}`;
  const cached = _cache.get(cacheKey);
  if (cached) return cached;

  let data = null;
  try {
    const res = await riotGetThrottled(`/tft/summoner/v1/summoners/by-puuid/${puuid}`, region, apiKey);
    if (res && typeof res === 'object' && res.puuid) {
      data = res;
    }
  } catch (err) {
    if (err?.status !== 403 && err?.status !== 404) {
      throw err;
    }
  }

  if (!data) {
    data = await getSummonerByPuuid(puuid, region, apiKey);
  }
  _cache.set(cacheKey, data, TTL.profile);
  return data;
}

/**
 * TFT rank info — tries official TFT League v1 endpoints (/tft/league/v1/by-puuid,
 * then /tft/league/v1/entries/by-summoner if summonerId exists), falling back to
 * LoL league/v4 only when TFT endpoints return 403/404 (LoL-only Dev key).
 */
export async function getTftRankedInfo(puuid, region, apiKey, summonerId = null) {
  const keyTag = apiKeyFingerprint(apiKey);
  const cacheKey = `tft:ranked:${keyTag}:${region}:${puuid}`;
  const cached = _cache.get(cacheKey);
  if (cached) return cached;

  let entries = null;
  let lastAuthOrNotFoundErr = null;

  try {
    const res = await riotGetThrottled(`/tft/league/v1/by-puuid/${puuid}`, region, apiKey);
    if (Array.isArray(res)) {
      entries = res;
    }
  } catch (err) {
    if (err?.status !== 403 && err?.status !== 404) {
      throw err;
    }
    lastAuthOrNotFoundErr = err;
  }

  if (!entries && summonerId) {
    try {
      const res = await riotGetThrottled(`/tft/league/v1/entries/by-summoner/${summonerId}`, region, apiKey);
      if (Array.isArray(res)) {
        entries = res;
      }
    } catch (err) {
      if (err?.status !== 403 && err?.status !== 404) {
        throw err;
      }
      lastAuthOrNotFoundErr = err;
    }
  }

  if (!entries) {
    try {
      const allEntries = await getRankedInfo(puuid, region, apiKey);
      entries = Array.isArray(allEntries)
        ? allEntries.filter((e) => e.queueType?.startsWith('RANKED_TFT'))
        : [];
    } catch (fallbackErr) {
      if (lastAuthOrNotFoundErr && fallbackErr?.status === 403) {
        throw lastAuthOrNotFoundErr;
      }
      throw fallbackErr;
    }
  }

  _cache.set(cacheKey, entries, TTL.profile);
  return entries;
}

/**
 * TFT match IDs — primary: official /tft/match/v1/matches/by-puuid/{puuid}/ids,
 * falling back to LoL match/v5 queue-filtered queries for LoL-only Dev keys.
 */
export async function getTftMatchHistory(puuid, region, apiKey, count = 5) {
  const keyTag = apiKeyFingerprint(apiKey);
  const cacheKey = `tft:matchids:${keyTag}:${region}:${puuid}:${count}`;
  const cached = _cache.get(cacheKey);
  if (cached) return cached;

  const routing = REGIONS.routing[region] ?? 'sea';
  try {
    const ids = await riotGetThrottled(
      `/tft/match/v1/matches/by-puuid/${puuid}/ids?start=0&count=${count}`,
      routing,
      apiKey
    );
    if (Array.isArray(ids)) {
      _cache.set(cacheKey, ids, TTL.match);
      return ids;
    }
  } catch (err) {
    if (err?.status !== 403 && err?.status !== 404) {
      throw err;
    }
  }

  // Fallback for legacy LoL-only Dev keys using /lol/match/v5
  const TFT_QUEUE_PRIORITY = [1100, 1090, 1130, 1160];
  const seen = new Set();
  const tftIds = [];

  for (const queueId of TFT_QUEUE_PRIORITY) {
    if (tftIds.length >= count) break;
    const needed = count - tftIds.length;
    try {
      const ids = await getMatchHistory(puuid, region, apiKey, needed, queueId);
      console.log(`[TFT] queue=${queueId} returned ${ids.length} ids`);
      for (const id of ids) {
        if (!seen.has(id)) { seen.add(id); tftIds.push(id); }
      }
    } catch (e) {
      console.warn(`[TFT] queue=${queueId} error: ${e.message} (status=${e.status ?? '?'})`);
    }
  }
  console.log(`[TFT] total tftIds after queue filter: ${tftIds.length}`);

  if (tftIds.length === 0) {
    try {
      const allIds = await getMatchHistory(puuid, region, apiKey, 10, null);
      for (const id of allIds.slice(0, 5)) {
        if (tftIds.length >= count) break;
        try {
          const detail = await getMatchDetail(id, region, apiKey);
          if (TFT_QUEUE_SET.has(detail?.info?.queueId)) tftIds.push(id);
        } catch { /* skip */ }
      }
    } catch { /* skip */ }
  }

  _cache.set(cacheKey, tftIds, TTL.match);
  return tftIds;
}

/**
 * TFT match detail — primary: /tft/match/v1/matches/{matchId},
 * falling back to /lol/match/v5/matches/{matchId} on 403/404.
 */
export async function getTftMatchDetail(matchId, region, apiKey) {
  const keyTag = apiKeyFingerprint(apiKey);
  const cacheKey = `tft:match:${keyTag}:${matchId}`;
  const cached = _cache.get(cacheKey);
  if (cached) return cached;

  const routing = REGIONS.routing[region] ?? 'sea';
  try {
    const data = await riotGetThrottled(`/tft/match/v1/matches/${matchId}`, routing, apiKey);
    if (data?.info) {
      _cache.set(cacheKey, data, TTL.match);
      return data;
    }
  } catch (err) {
    if (err?.status !== 403 && err?.status !== 404) {
      throw err;
    }
  }

  const fallback = await getMatchDetail(matchId, region, apiKey);
  if (fallback) {
    _cache.set(cacheKey, fallback, TTL.match);
  }
  return fallback;
}

// ── CDragon TFT Static Data ───────────────────────────────────────────────────

export function cleanTftApiName(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '?';
  const stripped = s
    .replace(/^(?:DA_\d+_|DA_|TFT\d+_(?:Augment_|Item_)?|TFT_(?:Item_|Augment_)?|Set\d+_)/i, '')
    .replace(/(?<=[a-zA-Z])\d{2}$/, '')
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped || s;
}

function _collectAllSets(full) {
  const entries = [];
  if (full?.sets && typeof full.sets === 'object') {
    for (const [k, s] of Object.entries(full.sets)) {
      if (s && typeof s === 'object') {
        entries.push({ num: Number.parseFloat(s.number ?? k) || 0, set: s });
      }
    }
  }
  if (Array.isArray(full?.setData)) {
    for (const s of full.setData) {
      if (s && typeof s === 'object') {
        entries.push({ num: Number(s.number) || 0, set: s });
      }
    }
  }
  entries.sort((a, b) => a.num - b.num);
  return entries.map((e) => e.set);
}

let _tftStaticInFlight = null;

export async function getTftStaticData() {
  const cacheKey = 'cdragon:tft:full';
  const cached = _cache.get(cacheKey);
  if (cached) return cached;

  if (_tftStaticInFlight) {
    return _tftStaticInFlight;
  }

  _tftStaticInFlight = (async () => {
    let data = null;
    let failed = false;
    try {
      data = await httpGet(`${CDRAGON_TFT}/vi_vn.json`);
    } catch {
      try {
        data = await httpGet(`${CDRAGON_TFT}/en_us.json`);
      } catch (e) {
        console.error('[CDragon] Failed to fetch TFT static data:', e.message);
        data = { items: [], augments: [], sets: {} };
        failed = true;
      }
    }
    // Use short negative TTL (60s) on upstream failure instead of caching empty data for 1h
    _cache.set(cacheKey, data, failed ? 60_000 : TTL.cdragon);
    return data;
  })().finally(() => {
    _tftStaticInFlight = null;
  });

  return _tftStaticInFlight;
}

export async function getTftItems() {
  const cacheKey = 'cdragon:tft:items';
  let data = _cache.get(cacheKey);
  if (data) return data;

  const full = await getTftStaticData();
  const map = {};
  for (const item of (full.items ?? [])) {
    const key = item.apiName ?? String(item.id);
    const entry = {
      id: key,
      name: item.name ?? key,
      desc: stripHtmlTags(item.desc ?? item.description ?? '').trim(),
      icon: item.icon ? normalizeCdragonPath(item.icon) : null,
      isComponent: !item.composition || item.composition.length === 0,
    };
    map[key] = entry;
    if (item.id != null) map[String(item.id)] = entry;
    if (item.name) map[item.name.toLowerCase()] = entry;
  }
  _cache.set(cacheKey, map, TTL.cdragon);
  return map;
}

export async function getTftTraits() {
  const cacheKey = 'cdragon:tft:traits';
  let data = _cache.get(cacheKey);
  if (data) return data;

  const full = await getTftStaticData();
  const sets = _collectAllSets(full);
  const map = {};
  const addTrait = (trait) => {
    const apiName = trait?.apiName ?? trait?.name;
    if (!apiName) return;
    const entry = {
      apiName,
      name: trait.name ?? cleanTftApiName(apiName),
      icon: trait.icon ? normalizeCdragonPath(trait.icon) : null,
    };
    map[apiName] = entry;
    map[apiName.toLowerCase()] = entry;
  };

  for (const s of sets) {
    for (const trait of (s.traits ?? [])) {
      addTrait(trait);
    }
  }
  if (Array.isArray(full.traits)) {
    for (const trait of full.traits) {
      addTrait(trait);
    }
  }

  _cache.set(cacheKey, map, TTL.cdragon);
  return map;
}

export async function getTftChampions() {
  const cacheKey = 'cdragon:tft:champions';
  let data = _cache.get(cacheKey);
  if (data) return data;

  const full = await getTftStaticData();
  const sets = _collectAllSets(full);
  const map = {};

  const addUnit = (unit) => {
    const apiName = unit?.apiName ?? unit?.characterName ?? unit?.name;
    if (!apiName) return;
    const entry = {
      apiName,
      name: unit.name ?? cleanTftApiName(apiName),
      cost: unit.cost ?? 1,
      traits: unit.traits ?? [],
      icon: unit.squareIcon ? normalizeCdragonPath(unit.squareIcon)
        : unit.tileIcon ? normalizeCdragonPath(unit.tileIcon)
          : unit.icon ? normalizeCdragonPath(unit.icon) : null,
      ability: {
        name: unit.ability?.name ?? '',
        desc: stripHtmlTags(unit.ability?.desc ?? '').trim(),
      },
    };
    map[apiName] = entry;
    map[apiName.toLowerCase()] = entry;
    if (unit.name) map[unit.name.toLowerCase()] = entry;
  };

  for (const s of sets) {
    for (const unit of (s.champions ?? [])) {
      addUnit(unit);
    }
  }
  for (const unit of (full.champions ?? [])) {
    addUnit(unit);
  }

  _cache.set(cacheKey, map, TTL.cdragon);
  return map;
}

export async function getTftAugments() {
  const cacheKey = 'cdragon:tft:augments';
  let data = _cache.get(cacheKey);
  if (data) return data;

  const full = await getTftStaticData();
  const map = {};
  for (const aug of (full.augments ?? [])) {
    if (!aug.apiName) continue;
    map[aug.apiName] = {
      apiName: aug.apiName,
      name: aug.name ?? aug.apiName,
      desc: stripHtmlTags(aug.desc ?? '').trim(),
      tier: aug.tier ?? 1,  // 1=silver, 2=gold, 3=prismatic
    };
    map[aug.apiName.toLowerCase()] = map[aug.apiName];
  }
  _cache.set(cacheKey, map, TTL.cdragon);
  return map;
}

// ── Formatting helpers ────────────────────────────────────────────────────────

export function formatTftRank(entry) {
  if (!entry) return 'Chưa xếp hạng';

  if (entry.queueType === 'RANKED_TFT_TURBO' || entry.ratedTier) {
    const tier = entry.ratedTier ?? entry.tier ?? 'UNRANKED';
    const rating = entry.ratedRating ?? entry.leaguePoints ?? 0;
    const wins = entry.wins ?? 0;
    const losses = entry.losses ?? 0;
    const games = wins + losses;
    const wr = games > 0 ? ` (${Math.round((wins / games) * 100)}% WR)` : '';
    return `⚡ **${tier}** — ${rating} điểm\n${wins}W/${losses}L${wr} · Hyper Roll`;
  }

  const emoji = TFT_RANK_EMOJIS[entry.tier] ?? '❓';
  const wins = entry.wins ?? 0;
  const losses = entry.losses ?? 0;
  const games = wins + losses;
  const wr = games > 0 ? Math.round((wins / games) * 100) : 0;
  const label = (entry.queueType === 'RANKED_TFT_DOUBLE_UP' || entry.queueType === 'RANKED_TFT_PAIRS')
    ? 'Double Up'
    : 'Ranked TFT';
  const rankPart = entry.rank ? ` ${entry.rank}` : '';
  return `${emoji} **${entry.tier}${rankPart}** — ${entry.leaguePoints ?? 0} LP\n` +
    `${wins}W/${losses}L (${wr}% WR) · ${label}`;
}

export function getTftQueueName(queueId) {
  return TFT_QUEUE_IDS[queueId] ?? `Queue ${queueId}`;
}

export function placementEmoji(placement) {
  return ['🥇', '🥈', '🥉', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣'][placement - 1] ?? `#${placement}`;
}

export function normalizeCdragonPath(path) {
  if (!path) return null;
  const lower = String(path)
    .toLowerCase()
    .replace(/\\/g, '/')
    .replace(/\.(tex|dds)$/i, '.png');
  return `https://raw.communitydragon.org/latest/game/${lower}`;
}

export { TFT_RANK_EMOJIS };
