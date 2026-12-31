import { createMutexPool } from './asyncMutex.js';

export const DEFAULT_BIRTHDAY_TIMEZONE = 'Asia/Ho_Chi_Minh';
export const DEFAULT_BIRTHDAY_ANNOUNCE_HOUR = 8;
export const DEFAULT_BIRTHDAY_ANNOUNCE_MINUTE = 0;
export const DEFAULT_BIRTHDAY_TEMPLATE = '🎂 Chúc mừng sinh nhật {user}! Chúc bạn bước sang tuổi {age} thật nhiều niềm vui và hạnh phúc tại {server}!';
export const DEFAULT_BIRTHDAY_TEMPLATE_NO_AGE = '🎂 Chúc mừng sinh nhật {user}! Chúc bạn một ngày sinh nhật thật nhiều niềm vui và hạnh phúc tại {server}!';

export const BIRTHDAY_SENT_TTL_SECONDS = 400 * 86_400; // ~400 days
export const BIRTHDAY_CLAIM_LEASE_MS = 3 * 60_000;     // 3 minutes

const _localMutex = createMutexPool();

// ── Key helpers (zero KEYS * / SCAN) ─────────────────────────────────────────
export const BIRTHDAY_USERS_KEY = (guildId) => `birthday:users:${guildId}`;
export const BIRTHDAY_DATE_SET_KEY = (guildId, mmDd) => `birthday:by_date:${guildId}:${mmDd}`;
export const BIRTHDAY_SENT_KEY = (guildId, year) => `birthday:sent:${guildId}:${year}`;
export const BIRTHDAY_ROLE_GRANTED_KEY = (guildId, year) => `birthday:role_granted:${guildId}:${year}`;
export const BIRTHDAY_ACTIVE_ROLES_KEY = (guildId) => `birthday:active_roles:${guildId}`;

// ── Date / Timezone helpers ──────────────────────────────────────────────────

export function isValidTimezone(tz) {
  const clean = String(tz ?? '').trim();
  if (!clean) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: clean });
    return true;
  } catch {
    return false;
  }
}

export function isLeapYear(year) {
  const y = Number(year);
  if (!Number.isInteger(y)) return false;
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

export function formatMmDd(month, day) {
  return `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function isValidBirthdayDate(day, month, year = null, nowYear = new Date().getUTCFullYear()) {
  const d = Number(day);
  const m = Number(month);
  if (!Number.isInteger(d) || !Number.isInteger(m)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;

  const daysInMonth = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (d > daysInMonth[m - 1]) return false;

  if (year !== null && year !== undefined && year !== '') {
    const y = Number(year);
    if (!Number.isInteger(y) || y < 1900 || y > nowYear) return false;
    if (m === 2 && d === 29 && !isLeapYear(y)) return false;
  }
  return true;
}

export function getLocalDateParts(nowMs = Date.now(), timeZone = DEFAULT_BIRTHDAY_TIMEZONE) {
  const safeTz = isValidTimezone(timeZone) ? timeZone : DEFAULT_BIRTHDAY_TIMEZONE;
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(new Date(nowMs));
  const map = {};
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  const year = Number(map.year);
  const month = Number(map.month);
  const day = Number(map.day);
  const rawHour = Number(map.hour);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(map.minute);
  const mmDd = formatMmDd(month, day);
  const dateKey = `${year}-${mmDd}`;
  return { year, month, day, hour, minute, mmDd, dateKey, timeZone: safeTz };
}

export function getEffectiveBirthdayInYear(month, day, year) {
  if (Number(month) === 2 && Number(day) === 29 && !isLeapYear(year)) {
    return { month: 2, day: 28 };
  }
  return { month: Number(month), day: Number(day) };
}

export function daysUntilNextBirthday(month, day, nowMs = Date.now(), timeZone = DEFAULT_BIRTHDAY_TIMEZONE) {
  const local = getLocalDateParts(nowMs, timeZone);
  const todayUtc = Date.UTC(local.year, local.month - 1, local.day);

  const effThisYear = getEffectiveBirthdayInYear(month, day, local.year);
  let targetUtc = Date.UTC(local.year, effThisYear.month - 1, effThisYear.day);
  if (targetUtc < todayUtc) {
    const nextYear = local.year + 1;
    const effNextYear = getEffectiveBirthdayInYear(month, day, nextYear);
    targetUtc = Date.UTC(nextYear, effNextYear.month - 1, effNextYear.day);
  }
  return Math.round((targetUtc - todayUtc) / 86_400_000);
}

// ── Lua scripts for atomic Hash + Set updates and lease claims ───────────────

const SET_BIRTHDAY_LUA = `
local usersKey = KEYS[1]
local oldSetKey = KEYS[2]
local newSetKey = KEYS[3]
local userId = ARGV[1]
local expectedOldMmDd = ARGV[2]
local newMmDd = ARGV[3]
local payloadJson = ARGV[4]

local existingRaw = redis.call('HGET', usersKey, userId)
local actualOldMmDd = ''
if existingRaw then
  local ok, parsed = pcall(cjson.decode, existingRaw)
  if ok and parsed and parsed.month and parsed.day then
    actualOldMmDd = string.format('%02d-%02d', tonumber(parsed.month), tonumber(parsed.day))
  end
end

if actualOldMmDd ~= expectedOldMmDd then
  return { 0, actualOldMmDd }
end

if actualOldMmDd ~= '' and actualOldMmDd ~= newMmDd then
  redis.call('SREM', oldSetKey, userId)
end

redis.call('HSET', usersKey, userId, payloadJson)
redis.call('SADD', newSetKey, userId)
return { 1, newMmDd }
`;

const REMOVE_BIRTHDAY_LUA = `
local usersKey = KEYS[1]
local oldSetKey = KEYS[2]
local userId = ARGV[1]
local expectedOldMmDd = ARGV[2]

local existingRaw = redis.call('HGET', usersKey, userId)
if not existingRaw then
  return { 1, '' }
end

local actualOldMmDd = ''
local ok, parsed = pcall(cjson.decode, existingRaw)
if ok and parsed and parsed.month and parsed.day then
  actualOldMmDd = string.format('%02d-%02d', tonumber(parsed.month), tonumber(parsed.day))
end

if actualOldMmDd ~= expectedOldMmDd then
  return { 0, actualOldMmDd }
end

redis.call('HDEL', usersKey, userId)
if actualOldMmDd ~= '' then
  redis.call('SREM', oldSetKey, userId)
end
return { 1, actualOldMmDd }
`;

const CLAIM_BIRTHDAY_LUA = `
local sentKey = KEYS[1]
local userId = ARGV[1]
local nowMs = tonumber(ARGV[2])
local leaseMs = tonumber(ARGV[3])
local workerId = ARGV[4]
local ttlSec = tonumber(ARGV[5])

local cur = redis.call('HGET', sentKey, userId)
if cur then
  if string.sub(cur, 1, 5) == 'sent:' then
    return { 0, cur }
  end
  if string.sub(cur, 1, 9) == 'claiming:' then
    local rest = string.sub(cur, 10)
    local sep = string.find(rest, ':')
    local claimTs = tonumber(sep and string.sub(rest, 1, sep - 1) or rest) or 0
    if (nowMs - claimTs) < leaseMs then
      return { 0, cur }
    end
  end
end

local nextVal = 'claiming:' .. tostring(nowMs) .. ':' .. tostring(workerId)
redis.call('HSET', sentKey, userId, nextVal)
redis.call('EXPIRE', sentKey, ttlSec)
return { 1, nextVal }
`;

function parseHashResult(raw) {
  if (!raw) return {};
  if (Array.isArray(raw)) {
    const out = {};
    for (let i = 0; i < raw.length; i += 2) {
      out[String(raw[i])] = raw[i + 1];
    }
    return out;
  }
  if (typeof raw === 'object') return raw;
  return {};
}

function safeParseJson(raw, fallback = null) {
  if (raw == null) return fallback;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * Create a BirthdayStore backed by Upstash Redis when available,
 * or in-memory Maps for local dev / unit tests.
 */
export function createBirthdayStore(redis = null) {
  const useRedis = Boolean(redis && typeof redis.eval === 'function');

  // Local fallback maps
  const memUsers = new Map();        // guildId -> Map<userId, record>
  const memDateSets = new Map();     // `${guildId}:${mmDd}` -> Set<userId>
  const memSent = new Map();         // `${guildId}:${year}` -> Map<userId, status>
  const memRoleGranted = new Map();  // `${guildId}:${year}` -> Map<userId, iso>
  const memActiveRoles = new Map();  // guildId -> Map<userId, entry>

  const getMap = (store, key) => {
    let m = store.get(key);
    if (!m) {
      m = new Map();
      store.set(key, m);
    }
    return m;
  };
  const getSet = (store, key) => {
    let s = store.get(key);
    if (!s) {
      s = new Set();
      store.set(key, s);
    }
    return s;
  };

  async function getBirthday(guildId, userId) {
    if (!guildId || !userId) return null;
    if (useRedis) {
      const raw = await redis.hget(BIRTHDAY_USERS_KEY(guildId), String(userId));
      return safeParseJson(raw, null);
    }
    const record = memUsers.get(String(guildId))?.get(String(userId));
    return record ? structuredClone(record) : null;
  }

  async function setBirthday(guildId, userId, { day, month, year = null, showYear = false }) {
    const gid = String(guildId);
    const uid = String(userId);
    const cleanYear = year === null || year === undefined || year === '' ? null : Number(year);
    const record = {
      day: Number(day),
      month: Number(month),
      year: Number.isInteger(cleanYear) ? cleanYear : null,
      showYear: Boolean(cleanYear !== null && showYear),
      updatedAt: new Date().toISOString(),
    };
    const newMmDd = formatMmDd(record.month, record.day);

    if (useRedis) {
      const usersKey = BIRTHDAY_USERS_KEY(gid);
      const newSetKey = BIRTHDAY_DATE_SET_KEY(gid, newMmDd);
      const payloadJson = JSON.stringify(record);

      let expectedOldMmDd = '';
      const existing = await getBirthday(gid, uid);
      if (existing?.month && existing?.day) {
        expectedOldMmDd = formatMmDd(existing.month, existing.day);
      }

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const oldSetKey = BIRTHDAY_DATE_SET_KEY(gid, expectedOldMmDd || newMmDd);
        const res = await redis.eval(
          SET_BIRTHDAY_LUA,
          3,
          usersKey,
          oldSetKey,
          newSetKey,
          uid,
          expectedOldMmDd,
          newMmDd,
          payloadJson
        );
        const ok = Array.isArray(res) ? Number(res[0]) === 1 : Number(res) === 1;
        if (ok) return record;
        expectedOldMmDd = Array.isArray(res) ? String(res[1] ?? '') : '';
      }
      throw new Error('Failed to update birthday atomically after concurrent modifications.');
    }

    return _localMutex(`bday:${gid}`, async () => {
      const users = getMap(memUsers, gid);
      const existing = users.get(uid);
      if (existing?.month && existing?.day) {
        const oldMmDd = formatMmDd(existing.month, existing.day);
        if (oldMmDd !== newMmDd) {
          memDateSets.get(`${gid}:${oldMmDd}`)?.delete(uid);
        }
      }
      users.set(uid, record);
      getSet(memDateSets, `${gid}:${newMmDd}`).add(uid);
      return structuredClone(record);
    });
  }

  async function removeBirthday(guildId, userId) {
    const gid = String(guildId);
    const uid = String(userId);

    if (useRedis) {
      const usersKey = BIRTHDAY_USERS_KEY(gid);
      const existing = await getBirthday(gid, uid);
      if (!existing) return { removed: false };
      let expectedOldMmDd = existing.month && existing.day ? formatMmDd(existing.month, existing.day) : '';

      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (!expectedOldMmDd) return { removed: false };
        const oldSetKey = BIRTHDAY_DATE_SET_KEY(gid, expectedOldMmDd);
        const res = await redis.eval(REMOVE_BIRTHDAY_LUA, 2, usersKey, oldSetKey, uid, expectedOldMmDd);
        const ok = Array.isArray(res) ? Number(res[0]) === 1 : Number(res) === 1;
        if (ok) return { removed: true };
        expectedOldMmDd = Array.isArray(res) ? String(res[1] ?? '') : '';
      }
      throw new Error('Failed to remove birthday atomically after concurrent modifications.');
    }

    return _localMutex(`bday:${gid}`, async () => {
      const users = memUsers.get(gid);
      if (!users || !users.has(uid)) return { removed: false };
      const existing = users.get(uid);
      users.delete(uid);
      if (existing?.month && existing?.day) {
        memDateSets.get(`${gid}:${formatMmDd(existing.month, existing.day)}`)?.delete(uid);
      }
      return { removed: true };
    });
  }

  async function listBirthdays(guildId) {
    const gid = String(guildId);
    if (useRedis) {
      const raw = await redis.hgetall(BIRTHDAY_USERS_KEY(gid));
      const hash = parseHashResult(raw);
      const out = [];
      for (const [userId, json] of Object.entries(hash)) {
        const parsed = safeParseJson(json, null);
        if (parsed?.day && parsed?.month) {
          out.push({ userId, ...parsed });
        }
      }
      return out;
    }
    const users = memUsers.get(gid);
    if (!users) return [];
    return Array.from(users.entries()).map(([userId, record]) => ({ userId, ...structuredClone(record) }));
  }

  async function getUserIdsForDate(guildId, mmDd) {
    const gid = String(guildId);
    if (useRedis) {
      const members = await redis.smembers(BIRTHDAY_DATE_SET_KEY(gid, mmDd));
      return Array.isArray(members) ? members.map(String) : [];
    }
    const set = memDateSets.get(`${gid}:${mmDd}`);
    return set ? Array.from(set) : [];
  }

  async function getCelebrantsForLocalDate(guildId, { year, month, day }) {
    const ids = new Set(await getUserIdsForDate(guildId, formatMmDd(month, day)));
    if (Number(month) === 2 && Number(day) === 28 && !isLeapYear(year)) {
      const leapIds = await getUserIdsForDate(guildId, '02-29');
      for (const uid of leapIds) ids.add(uid);
    }
    return Array.from(ids);
  }

  async function claimBirthdaySend(
    guildId,
    year,
    userId,
    { workerId = 'bot', nowMs = Date.now(), leaseMs = BIRTHDAY_CLAIM_LEASE_MS } = {}
  ) {
    const gid = String(guildId);
    const uid = String(userId);
    const y = String(year);

    if (useRedis) {
      const res = await redis.eval(
        CLAIM_BIRTHDAY_LUA,
        1,
        BIRTHDAY_SENT_KEY(gid, y),
        uid,
        String(nowMs),
        String(leaseMs),
        String(workerId),
        String(BIRTHDAY_SENT_TTL_SECONDS)
      );
      const claimed = Array.isArray(res) ? Number(res[0]) === 1 : Number(res) === 1;
      const value = Array.isArray(res) ? String(res[1] ?? '') : '';
      return { claimed, value };
    }

    return _localMutex(`bday-sent:${gid}:${y}`, async () => {
      const map = getMap(memSent, `${gid}:${y}`);
      const cur = map.get(uid);
      if (cur) {
        if (cur.startsWith('sent:')) return { claimed: false, value: cur };
        if (cur.startsWith('claiming:')) {
          const rest = cur.slice('claiming:'.length);
          const sep = rest.indexOf(':');
          const claimTs = Number(sep >= 0 ? rest.slice(0, sep) : rest) || 0;
          if (nowMs - claimTs < leaseMs) {
            return { claimed: false, value: cur };
          }
        }
      }
      const nextVal = `claiming:${nowMs}:${workerId}`;
      map.set(uid, nextVal);
      return { claimed: true, value: nextVal };
    });
  }

  async function commitBirthdaySend(guildId, year, userId, iso = new Date().toISOString()) {
    const gid = String(guildId);
    const uid = String(userId);
    const key = BIRTHDAY_SENT_KEY(gid, year);
    const val = `sent:${iso}`;
    if (useRedis) {
      await redis.hset(key, uid, val);
      await redis.expire(key, BIRTHDAY_SENT_TTL_SECONDS);
      return val;
    }
    getMap(memSent, `${gid}:${year}`).set(uid, val);
    return val;
  }

  async function releaseBirthdayClaim(guildId, year, userId) {
    const gid = String(guildId);
    const uid = String(userId);
    if (useRedis) {
      await redis.hdel(BIRTHDAY_SENT_KEY(gid, year), uid);
      return;
    }
    memSent.get(`${gid}:${year}`)?.delete(uid);
  }

  async function getSentMap(guildId, year) {
    const gid = String(guildId);
    if (useRedis) {
      return parseHashResult(await redis.hgetall(BIRTHDAY_SENT_KEY(gid, year)));
    }
    const map = memSent.get(`${gid}:${year}`);
    return map ? Object.fromEntries(map.entries()) : {};
  }

  async function hasBirthdayRoleGrantedInYear(guildId, year, userId) {
    const gid = String(guildId);
    const uid = String(userId);
    if (useRedis) {
      const val = await redis.hget(BIRTHDAY_ROLE_GRANTED_KEY(gid, year), uid);
      return Boolean(val);
    }
    return Boolean(memRoleGranted.get(`${gid}:${year}`)?.has(uid));
  }

  async function markBirthdayRoleGrantedInYear(guildId, year, userId, iso = new Date().toISOString()) {
    const gid = String(guildId);
    const uid = String(userId);
    const key = BIRTHDAY_ROLE_GRANTED_KEY(gid, year);
    if (useRedis) {
      await redis.hset(key, uid, iso);
      await redis.expire(key, BIRTHDAY_SENT_TTL_SECONDS);
      return true;
    }
    getMap(memRoleGranted, `${gid}:${year}`).set(uid, iso);
    return true;
  }

  async function setPendingActiveRole(guildId, userId, { roleId, dateKey, assignedAt = new Date().toISOString() }) {
    const gid = String(guildId);
    const uid = String(userId);
    const entry = { roleId: String(roleId), dateKey: String(dateKey), status: 'pending', assignedByBot: true, assignedAt };
    if (useRedis) {
      await redis.hset(BIRTHDAY_ACTIVE_ROLES_KEY(gid), uid, JSON.stringify(entry));
      return entry;
    }
    getMap(memActiveRoles, gid).set(uid, entry);
    return structuredClone(entry);
  }

  async function markActiveRoleAssigned(guildId, userId, { roleId, dateKey, assignedAt = new Date().toISOString() }) {
    const gid = String(guildId);
    const uid = String(userId);
    const entry = { roleId: String(roleId), dateKey: String(dateKey), status: 'assigned', assignedByBot: true, assignedAt };
    if (useRedis) {
      await redis.hset(BIRTHDAY_ACTIVE_ROLES_KEY(gid), uid, JSON.stringify(entry));
      return entry;
    }
    getMap(memActiveRoles, gid).set(uid, entry);
    return structuredClone(entry);
  }

  async function removeActiveRole(guildId, userId) {
    const gid = String(guildId);
    const uid = String(userId);
    if (useRedis) {
      await redis.hdel(BIRTHDAY_ACTIVE_ROLES_KEY(gid), uid);
      return;
    }
    memActiveRoles.get(gid)?.delete(uid);
  }

  async function getActiveRoles(guildId) {
    const gid = String(guildId);
    if (useRedis) {
      const hash = parseHashResult(await redis.hgetall(BIRTHDAY_ACTIVE_ROLES_KEY(gid)));
      const out = {};
      for (const [uid, raw] of Object.entries(hash)) {
        const parsed = safeParseJson(raw, null);
        if (parsed?.roleId) out[uid] = parsed;
      }
      return out;
    }
    const map = memActiveRoles.get(gid);
    if (!map) return {};
    const out = {};
    for (const [uid, entry] of map.entries()) out[uid] = structuredClone(entry);
    return out;
  }

  /**
   * Cleanly delete all birthday records for a guild on kick/delete WITHOUT using KEYS *.
   */
  async function purgeGuildBirthdays(guildId, referenceYear = new Date().getUTCFullYear()) {
    const gid = String(guildId);
    const records = await listBirthdays(gid);
    const mmDdSet = new Set();
    for (const r of records) {
      if (r.month && r.day) mmDdSet.add(formatMmDd(r.month, r.day));
    }

    if (useRedis) {
      const keys = [
        BIRTHDAY_USERS_KEY(gid),
        BIRTHDAY_ACTIVE_ROLES_KEY(gid),
        BIRTHDAY_SENT_KEY(gid, referenceYear),
        BIRTHDAY_SENT_KEY(gid, referenceYear - 1),
        BIRTHDAY_ROLE_GRANTED_KEY(gid, referenceYear),
        BIRTHDAY_ROLE_GRANTED_KEY(gid, referenceYear - 1),
        ...Array.from(mmDdSet).map((mmDd) => BIRTHDAY_DATE_SET_KEY(gid, mmDd)),
      ];
      await Promise.all(keys.map((k) => redis.del(k).catch(() => null)));
      return { purgedUsers: records.length, purgedBuckets: mmDdSet.size };
    }

    memUsers.delete(gid);
    memActiveRoles.delete(gid);
    memSent.delete(`${gid}:${referenceYear}`);
    memSent.delete(`${gid}:${referenceYear - 1}`);
    memRoleGranted.delete(`${gid}:${referenceYear}`);
    memRoleGranted.delete(`${gid}:${referenceYear - 1}`);
    for (const mmDd of mmDdSet) {
      memDateSets.delete(`${gid}:${mmDd}`);
    }
    return { purgedUsers: records.length, purgedBuckets: mmDdSet.size };
  }

  return {
    getBirthday,
    setBirthday,
    removeBirthday,
    listBirthdays,
    getUserIdsForDate,
    getCelebrantsForLocalDate,
    claimBirthdaySend,
    commitBirthdaySend,
    releaseBirthdayClaim,
    getSentMap,
    hasBirthdayRoleGrantedInYear,
    markBirthdayRoleGrantedInYear,
    setPendingActiveRole,
    markActiveRoleAssigned,
    removeActiveRole,
    getActiveRoles,
    purgeGuildBirthdays,
  };
}
