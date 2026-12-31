import { describe, it, expect, vi, afterEach } from 'vitest';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import {
  createBirthdayStore,
  isValidBirthdayDate,
  isValidTimezone,
  getEffectiveBirthdayInYear,
  daysUntilNextBirthday,
  BIRTHDAY_CLAIM_LEASE_MS,
  BIRTHDAY_USERS_KEY,
  BIRTHDAY_DATE_SET_KEY,
  BIRTHDAY_SENT_KEY,
  BIRTHDAY_ROLE_GRANTED_KEY,
  BIRTHDAY_ACTIVE_ROLES_KEY,
} from '../src/birthdayStore.js';
import {
  renderBirthdayAnnouncement,
  runBirthdaySweepForGuild,
  computeNextBirthdayWakeMs,
} from '../src/bot/birthdayWorker.js';
import { parsePrefixBirthdayArgs, parseBirthdayDateString, handleBirthday } from '../src/bot/commands/handlers/birthday.js';
import { ApplicationCommandManager } from 'discord.js';
import { createBotHealthRequestHandler, signWakeRequest } from '../src/utils/internalWake.js';
import { buildSlashCommands } from '../src/bot/slash.js';
import { defaultConfig } from '../src/configDefaults.js';
import { createServer } from '../src/server.js';
import { ConfigStore } from '../src/configStore.js';

const GUILD_ID = '111111111111111111';
const CH_BDAY = '222222222222222222';
const ROLE_BDAY = '333333333333333333';
const USER_1 = '444444444444444444';
const USER_2 = '555555555555555555';
const USER_3 = '666666666666666666';
const BOT_ID = '999999999999999999';

function makePerms(flags = []) {
  const set = new Set(flags);
  return { has: (p) => set.has(p) };
}

function makeFakeRedis() {
  const hashes = new Map();
  const sets = new Map();
  const strings = new Map();
  const lists = new Map();
  const keysSeen = [];

  const getHash = (k) => {
    let h = hashes.get(k);
    if (!h) { h = new Map(); hashes.set(k, h); }
    return h;
  };
  const getSet = (k) => {
    let s = sets.get(k);
    if (!s) { s = new Set(); sets.set(k, s); }
    return s;
  };

  return {
    keysSeen,
    get: async (k) => strings.get(k) ?? null,
    set: async (k, v) => { strings.set(k, String(v)); return 'OK'; },
    del: async (k) => { hashes.delete(k); sets.delete(k); strings.delete(k); return 1; },
    expire: async () => 1,
    rpush: async (k, v) => {
      if (!lists.has(k)) lists.set(k, []);
      lists.get(k).push(v);
      return lists.get(k).length;
    },
    getList: (k) => lists.get(k) ?? [],
    hget: async (k, f) => hashes.get(k)?.get(f) ?? null,
    hset: async (k, f, v) => { getHash(k).set(f, String(v)); return 1; },
    hdel: async (k, f) => { return getHash(k).delete(f) ? 1 : 0; },
    hgetall: async (k) => {
      const h = hashes.get(k);
      if (!h) return {};
      return Object.fromEntries(h.entries());
    },
    smembers: async (k) => Array.from(sets.get(k) ?? []),
    keys: async () => { throw new Error('KEYS * MUST NOT BE CALLED'); },
    eval: async (script, numKeys, ...rest) => {
      const keys = rest.slice(0, numKeys);
      const args = rest.slice(numKeys);
      if (script.includes('SET_BIRTHDAY') || (script.includes('SADD') && script.includes('SREM'))) {
        const [usersKey, oldSetKey, newSetKey] = keys;
        const [uid, expectedOld, newMmDd, payloadJson] = args;
        const existingRaw = getHash(usersKey).get(uid);
        let actualOld = '';
        if (existingRaw) {
          const p = JSON.parse(existingRaw);
          actualOld = `${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
        }
        if (actualOld !== expectedOld) return [0, actualOld];
        if (actualOld && actualOld !== newMmDd) getSet(oldSetKey).delete(uid);
        getHash(usersKey).set(uid, payloadJson);
        getSet(newSetKey).add(uid);
        return [1, newMmDd];
      }
      if (script.includes('HDEL')) {
        const [usersKey, oldSetKey] = keys;
        const [uid, expectedOld] = args;
        const existingRaw = getHash(usersKey).get(uid);
        if (!existingRaw) return [1, ''];
        const p = JSON.parse(existingRaw);
        const actualOld = `${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
        if (actualOld !== expectedOld) return [0, actualOld];
        getHash(usersKey).delete(uid);
        getSet(oldSetKey).delete(uid);
        return [1, actualOld];
      }
      if (script.includes('claiming:')) {
        const [sentKey] = keys;
        const [uid, nowMsStr, leaseMsStr, workerId] = args;
        const nowMs = Number(nowMsStr);
        const leaseMs = Number(leaseMsStr);
        const cur = getHash(sentKey).get(uid);
        if (cur) {
          if (cur.startsWith('sent:')) return [0, cur];
          if (cur.startsWith('claiming:')) {
            const claimTs = Number(cur.slice(9).split(':')[0]) || 0;
            if (nowMs - claimTs < leaseMs) return [0, cur];
          }
        }
        const nextVal = `claiming:${nowMs}:${workerId}`;
        getHash(sentKey).set(uid, nextVal);
        return [1, nextVal];
      }
      throw new Error('Unexpected Lua script');
    },
  };
}

function makeMockGuild({
  members = [],
  channels = [],
  roles = [],
  botPerms = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks,
    PermissionFlagsBits.ManageRoles,
  ],
  botTopPosition = 10,
} = {}) {
  const memberMap = new Map(members.map((m) => [m.id, m]));
  const channelMap = new Map(channels.map((c) => [c.id, c]));
  const roleMap = new Map(roles.map((r) => [r.id, r]));
  const me = {
    id: BOT_ID,
    permissions: makePerms(botPerms),
    roles: { highest: { position: botTopPosition } },
  };
  return {
    id: GUILD_ID,
    name: 'Test Server',
    ownerId: '777777777777777777',
    members: {
      me,
      cache: memberMap,
      fetch: vi.fn(async (id) => {
        const found = memberMap.get(id);
        if (!found) {
          const err = new Error('Unknown Member');
          err.code = 10007;
          throw err;
        }
        return found;
      }),
      fetchMe: vi.fn(async () => me),
    },
    channels: {
      cache: channelMap,
      fetch: vi.fn(async (id) => channelMap.get(id) ?? null),
    },
    roles: {
      cache: roleMap,
      fetch: vi.fn(async (id) => roleMap.get(id) ?? null),
    },
  };
}

function makeMember(id, { roleIds = [], displayName = `User-${id.slice(-3)}` } = {}) {
  const rolesSet = new Set(roleIds);
  return {
    id,
    displayName,
    user: { id, username: displayName },
    roles: {
      cache: {
        has: (rid) => rolesSet.has(rid),
      },
      add: vi.fn(async (rid) => { rolesSet.add(rid); }),
      remove: vi.fn(async (rid) => { rolesSet.delete(rid); }),
    },
  };
}

function makeChannel(id, { perms = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks] } = {}) {
  return {
    id,
    name: 'birthdays',
    type: ChannelType.GuildText,
    isTextBased: () => true,
    permissionsFor: () => makePerms(perms),
    send: vi.fn(async () => ({ id: 'msg-1' })),
  };
}

function makeRole(id, { position = 5, managed = false, permissions = 0n } = {}) {
  return {
    id,
    name: 'Birthday!',
    position,
    managed,
    permissions: { bitfield: permissions },
  };
}

function makeConfigStore(initialCfg) {
  let state = structuredClone(initialCfg);
  return {
    getState: () => state,
    getGuildConfig: vi.fn(async () => structuredClone(state)),
    updateGuildConfig: vi.fn(async (_gid, patch) => {
      state = {
        ...state,
        ...patch,
        birthday: { ...(state.birthday ?? {}), ...(patch.birthday ?? {}) },
      };
      return structuredClone(state);
    }),
  };
}

function baseBdayConfig(overrides = {}) {
  return {
    ...structuredClone(defaultConfig),
    birthday: {
      ...structuredClone(defaultConfig.birthday),
      enabled: true,
      channelId: CH_BDAY,
      roleId: ROLE_BDAY,
      timezone: 'Asia/Ho_Chi_Minh',
      announceHour: 8,
      ...overrides,
    },
  };
}

describe('Birthday feature (/birthday)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('validates dates, leap years (29/2 -> 28/2 in non-leap year), and timezones', () => {
    expect(isValidTimezone('Asia/Ho_Chi_Minh')).toBe(true);
    expect(isValidTimezone('Invalid/Zone')).toBe(false);

    expect(isValidBirthdayDate(29, 2)).toBe(true);
    expect(isValidBirthdayDate(29, 2, 2000)).toBe(true); // leap year
    expect(isValidBirthdayDate(29, 2, 2001)).toBe(false); // non-leap year
    expect(isValidBirthdayDate(31, 4)).toBe(false);
    expect(isValidBirthdayDate(15, 8, 1850)).toBe(false);

    expect(getEffectiveBirthdayInYear(2, 29, 2025)).toEqual({ month: 2, day: 28 });
    expect(getEffectiveBirthdayInYear(2, 29, 2024)).toEqual({ month: 2, day: 29 });

    // On 2025-02-28 09:00 Asia/Ho_Chi_Minh, a 29/02 birthday is today (0 days left)
    const feb28NonLeap = Date.parse('2025-02-28T02:00:00.000Z');
    expect(daysUntilNextBirthday(2, 29, feb28NonLeap, 'Asia/Ho_Chi_Minh')).toBe(0);
    // On 2025-02-27, it is 1 day away
    const feb27NonLeap = Date.parse('2025-02-27T02:00:00.000Z');
    expect(daysUntilNextBirthday(2, 29, feb27NonLeap, 'Asia/Ho_Chi_Minh')).toBe(1);
  });

  it('updates and removes birthdays atomically in Redis (removes userId from old date set, zero KEYS *)', async () => {
    const redis = makeFakeRedis();
    const store = createBirthdayStore(redis);

    await store.setBirthday(GUILD_ID, USER_1, { day: 10, month: 5, year: 2000, showYear: false });
    expect(await store.getUserIdsForDate(GUILD_ID, '05-10')).toEqual([USER_1]);

    // Change birthday -> old set MUST be empty, new set MUST contain USER_1
    await store.setBirthday(GUILD_ID, USER_1, { day: 29, month: 2, year: 2000, showYear: true });
    expect(await store.getUserIdsForDate(GUILD_ID, '05-10')).toEqual([]);
    expect(await store.getUserIdsForDate(GUILD_ID, '02-29')).toEqual([USER_1]);

    // Leap day celebrant appears on 02-28 in non-leap year 2025
    expect(await store.getCelebrantsForLocalDate(GUILD_ID, { year: 2025, month: 2, day: 28 })).toEqual([USER_1]);
    expect(await store.getCelebrantsForLocalDate(GUILD_ID, { year: 2024, month: 2, day: 28 })).toEqual([]);

    // Remove cleans both hash and set
    await store.removeBirthday(GUILD_ID, USER_1);
    expect(await store.getBirthday(GUILD_ID, USER_1)).toBeNull();
    expect(await store.getUserIdsForDate(GUILD_ID, '02-29')).toEqual([]);

    // Purge guild cleans all date sets and keys without KEYS *
    await store.setBirthday(GUILD_ID, USER_2, { day: 15, month: 8 });
    const purged = await store.purgeGuildBirthdays(GUILD_ID, 2025);
    expect(purged).toEqual({ purgedUsers: 1, purgedBuckets: 1 });
    expect(await store.getUserIdsForDate(GUILD_ID, '08-15')).toEqual([]);
    expect(await redis.hgetall(BIRTHDAY_USERS_KEY(GUILD_ID))).toEqual({});
    expect(await redis.hgetall(BIRTHDAY_ACTIVE_ROLES_KEY(GUILD_ID))).toEqual({});
    expect(await redis.hgetall(BIRTHDAY_SENT_KEY(GUILD_ID, 2025))).toEqual({});
    expect(await redis.hgetall(BIRTHDAY_ROLE_GRANTED_KEY(GUILD_ID, 2025))).toEqual({});
    expect(await redis.smembers(BIRTHDAY_DATE_SET_KEY(GUILD_ID, '08-15'))).toEqual([]);
  });

  it('uses dedicated no-age template and strictly blocks @everyone/@here/role mentions', () => {
    const cfg = {
      messageTemplate: '@everyone @here <@&123> Chúc {user} tròn {age} tuổi tại {server}!',
      messageTemplateNoAge: '@everyone @here <@&123> Chúc mừng sinh nhật {user} tại {server}!',
    };

    const withAge = renderBirthdayAnnouncement(cfg, { userId: USER_1, username: 'An', serverName: 'Club', age: 25 });
    expect(withAge.allowedMentions).toEqual({ users: [USER_1], roles: [], repliedUser: false });
    expect(withAge.embeds[0].data.description).toContain('tròn 25 tuổi');

    const hiddenAge = renderBirthdayAnnouncement(cfg, { userId: USER_1, username: 'An', serverName: 'Club', age: null });
    expect(hiddenAge.allowedMentions).toEqual({ users: [USER_1], roles: [], repliedUser: false });
    expect(hiddenAge.embeds[0].data.description).not.toContain('tròn');
    expect(hiddenAge.embeds[0].data.description).toContain('Chúc mừng sinh nhật');
  });

  it('rejects birth year in prefix command, responds ephemeral on slash set, and hides age/year in view & list', async () => {
    expect(parsePrefixBirthdayArgs(['15/08/2000']).ok).toBe(false);
    expect(parsePrefixBirthdayArgs(['15/08/2000']).yearRejected).toBe(true);
    expect(parsePrefixBirthdayArgs(['15', '8', '2000']).yearRejected).toBe(true);
    expect(parsePrefixBirthdayArgs(['29/02'])).toEqual({ ok: true, day: 29, month: 2, year: null, showYear: false });
    expect(parsePrefixBirthdayArgs(['5', '12'])).toEqual({ ok: true, day: 5, month: 12, year: null, showYear: false });

    const birthdayStore = createBirthdayStore(null);
    const configStore = makeConfigStore(baseBdayConfig({ enabled: false }));
    const guild = makeMockGuild();
    const replies = [];
    const reply = vi.fn(async (p) => { replies.push(p); return p; });

    // Slash /birthday set with year & default show_year=false MUST respond ephemeral: true
    await handleBirthday({
      command: { type: 'birthday', name: 'birthday' },
      isInteraction: true,
      source: {
        options: {
          getSubcommand: () => 'set',
          getInteger: (k) => ({ day: 29, month: 2, year: 2000 }[k] ?? null),
          getBoolean: () => null,
        },
      },
      guild,
      user: { id: USER_1, username: 'Minh' },
      actorMember: makeMember(USER_1),
      client: { birthdayStore, configStore },
      config: configStore.getState(),
      reply,
    });
    expect(replies.at(-1).ephemeral).toBe(true);

    // /birthday view MUST NOT reveal 2000 or age
    await handleBirthday({
      command: { type: 'birthday', name: 'birthday' },
      isInteraction: true,
      source: {
        options: {
          getSubcommand: () => 'view',
          getUser: () => ({ id: USER_1, username: 'Minh' }),
        },
      },
      guild,
      user: { id: USER_2, username: 'Viewer' },
      actorMember: makeMember(USER_2),
      client: { birthdayStore, configStore },
      config: configStore.getState(),
      reply,
    });
    const viewDesc = replies.at(-1).embeds[0].data.description;
    expect(viewDesc).toContain('29/02');
    expect(viewDesc).not.toContain('2000');
    expect(viewDesc).not.toContain('tuổi');

    // /birthday list MUST NOT reveal year/age when showYear is false
    await handleBirthday({
      command: { type: 'birthday', name: 'birthday' },
      isInteraction: true,
      source: {
        options: {
          getSubcommand: () => 'list',
          getInteger: () => 10,
        },
      },
      guild,
      user: { id: USER_2, username: 'Viewer' },
      actorMember: makeMember(USER_2),
      client: { birthdayStore, configStore },
      config: configStore.getState(),
      reply,
    });
    expect(replies.at(-1).embeds[0].data.description).not.toContain('tuổi');
    expect(replies.at(-1).allowedMentions).toEqual({ parse: [] });

    // Slash definition exposes all 5 subcommands
    const slash = buildSlashCommands({ commands: defaultConfig.core.commands });
    const bdayCmd = slash.find((c) => c.name === 'birthday');
    expect(bdayCmd.options.map((o) => o.name)).toEqual(['set', 'remove', 'view', 'list', 'config']);
  });

  it('prevents duplicate wishes per year, recovers expired claiming leases, and catches up after restart', async () => {
    const redis = makeFakeRedis();
    const store = createBirthdayStore(redis);
    const channel = makeChannel(CH_BDAY);
    const member = makeMember(USER_1);
    const role = makeRole(ROLE_BDAY);
    const guild = makeMockGuild({ members: [member], channels: [channel], roles: [role] });
    const client = { guilds: { cache: new Map([[GUILD_ID, guild]]) } };
    const configStore = makeConfigStore(baseBdayConfig({ announceHour: 8 }));

    await store.setBirthday(GUILD_ID, USER_1, { day: 15, month: 8 });

    // Before announceHour (07:00 Asia/Ho_Chi_Minh = 00:00 UTC) -> do NOT send yet
    const at7am = Date.parse('2026-08-15T00:00:00.000Z');
    const before = await runBirthdaySweepForGuild(client, GUILD_ID, { configStore, birthdayStore: store, nowMs: at7am });
    expect(before.reason).toBe('BEFORE_ANNOUNCE_HOUR');
    expect(channel.send).not.toHaveBeenCalled();

    // Simulate stale claiming lease (>3 min old) left behind by a crashed worker
    const at10am = Date.parse('2026-08-15T03:00:00.000Z');
    await redis.hset(BIRTHDAY_SENT_KEY(GUILD_ID, 2026), USER_1, `claiming:${at10am - BIRTHDAY_CLAIM_LEASE_MS - 1_000}:dead`);

    // Active claim inside lease window blocks another worker
    const claimBlocked = await store.claimBirthdaySend(GUILD_ID, 2026, USER_1, { nowMs: at10am - BIRTHDAY_CLAIM_LEASE_MS - 500, workerId: 'w2' });
    expect(claimBlocked.claimed).toBe(false);

    // After lease expires, catch-up sweep succeeds and sends exactly once
    const catchup = await runBirthdaySweepForGuild(client, GUILD_ID, { configStore, birthdayStore: store, nowMs: at10am });
    expect(catchup.sent).toBe(1);
    expect(channel.send).toHaveBeenCalledTimes(1);

    // Re-running sweep same day sends 0 duplicates
    const dup = await runBirthdaySweepForGuild(client, GUILD_ID, { configStore, birthdayStore: store, nowMs: at10am + 60_000 });
    expect(dup.sent).toBe(0);
    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  it('grants birthday role at most once per year even if user changes birthday, uses write-ahead pending marker, and never removes pre-existing roles', async () => {
    const store = createBirthdayStore(null);
    const channel = makeChannel(CH_BDAY);
    const role = makeRole(ROLE_BDAY);
    const memberNew = makeMember(USER_1, { roleIds: [] });
    const memberPreExisting = makeMember(USER_2, { roleIds: [ROLE_BDAY] });
    const memberCrash = makeMember(USER_3, { roleIds: [] });
    const guild = makeMockGuild({
      members: [memberNew, memberPreExisting, memberCrash],
      channels: [channel],
      roles: [role],
    });
    const client = { guilds: { cache: new Map([[GUILD_ID, guild]]) } };
    const configStore = makeConfigStore(baseBdayConfig({ announceHour: 8 }));

    await store.setBirthday(GUILD_ID, USER_1, { day: 10, month: 6 });
    await store.setBirthday(GUILD_ID, USER_2, { day: 10, month: 6 });
    await store.setBirthday(GUILD_ID, USER_3, { day: 10, month: 6 });

    // Record exact write-ahead order for USER_1
    const order = [];
    const origPending = store.setPendingActiveRole;
    store.setPendingActiveRole = async (gid, uid, payload) => {
      if (uid === USER_1) order.push('pending');
      return origPending(gid, uid, payload);
    };
    memberNew.roles.add.mockImplementation(async (rid) => {
      order.push('roles.add');
      expect(rid).toBe(ROLE_BDAY);
    });

    // Simulate crash on USER_3 right AFTER Discord added role (pending marker stays in active_roles!)
    memberCrash.roles.add.mockImplementation(async () => {
      // Simulate process crash after roles.add succeeded
      memberCrash.roles.cache = { has: (rid) => rid === ROLE_BDAY };
      throw new Error('STOP_SIMULATED_CRASH');
    });
    // Temporarily override removeActiveRole for USER_3 to simulate hard crash before cleanup
    const origRemoveActive = store.removeActiveRole;
    store.removeActiveRole = async (gid, uid) => {
      if (uid === USER_3 && memberCrash.roles.cache.has(ROLE_BDAY)) return; // simulate hard crash
      return origRemoveActive(gid, uid);
    };

    const day1 = Date.parse('2026-06-10T02:00:00.000Z');
    await runBirthdaySweepForGuild(client, GUILD_ID, { configStore, birthdayStore: store, nowMs: day1 });

    // 1. Write-ahead order verified: pending written BEFORE roles.add
    expect(order).toEqual(['pending', 'roles.add']);
    // 2. Pre-existing role holder (USER_2) was NOT tracked in active_roles
    const activeAfterDay1 = await store.getActiveRoles(GUILD_ID);
    expect(activeAfterDay1[USER_1]?.status).toBe('assigned');
    expect(activeAfterDay1[USER_2]).toBeUndefined();
    expect(activeAfterDay1[USER_3]?.status).toBe('pending');
    expect(memberPreExisting.roles.add).not.toHaveBeenCalled();

    // 3. Next day cleanup removes USER_1 (assigned) AND USER_3 (pending crash recovery), but NEVER touches USER_2
    store.removeActiveRole = origRemoveActive;
    // Reflect USER_1 now holding role
    memberNew.roles.cache = { has: (rid) => rid === ROLE_BDAY };
    const day2 = Date.parse('2026-06-11T02:00:00.000Z');
    await runBirthdaySweepForGuild(client, GUILD_ID, { configStore, birthdayStore: store, nowMs: day2 });
    expect(memberNew.roles.remove).toHaveBeenCalledWith(ROLE_BDAY, 'Birthday ended');
    expect(memberCrash.roles.remove).toHaveBeenCalledWith(ROLE_BDAY, 'Birthday ended');
    expect(memberPreExisting.roles.remove).not.toHaveBeenCalled();

    // 4. Anti-abuse: USER_1 changes birthday to 11/06 in the SAME year -> gets NO second role grant!
    memberNew.roles.add.mockClear();
    memberNew.roles.cache = { has: () => false };
    await store.setBirthday(GUILD_ID, USER_1, { day: 11, month: 6 });
    await runBirthdaySweepForGuild(client, GUILD_ID, { configStore, birthdayStore: store, nowMs: day2 + 60_000 });
    expect(memberNew.roles.add).not.toHaveBeenCalled();
  });

  it('handles deleted channel, missing permissions, unsafe/higher role, and departed member cleanly', async () => {
    const store = createBirthdayStore(null);
    await store.setBirthday(GUILD_ID, USER_1, { day: 15, month: 8 });
    const now = Date.parse('2026-08-15T03:00:00.000Z');

    // Missing channel
    const guildNoCh = makeMockGuild({ members: [makeMember(USER_1)], channels: [] });
    const r1 = await runBirthdaySweepForGuild(
      { guilds: { cache: new Map([[GUILD_ID, guildNoCh]]) } },
      GUILD_ID,
      { configStore: makeConfigStore(baseBdayConfig()), birthdayStore: store, nowMs: now }
    );
    expect(r1.reason).toBe('CHANNEL_MISSING');

    // Missing SendMessages permission
    const chNoPerm = makeChannel(CH_BDAY, { perms: [PermissionFlagsBits.ViewChannel] });
    const guildNoPerm = makeMockGuild({ members: [makeMember(USER_1)], channels: [chNoPerm] });
    const r2 = await runBirthdaySweepForGuild(
      { guilds: { cache: new Map([[GUILD_ID, guildNoPerm]]) } },
      GUILD_ID,
      { configStore: makeConfigStore(baseBdayConfig()), birthdayStore: store, nowMs: now }
    );
    expect(r2.reason).toBe('MISSING_CHANNEL_PERMS');

    // Unsafe role (Administrator) -> wish is still sent, role is NOT added
    const chOk = makeChannel(CH_BDAY);
    const unsafeRole = makeRole(ROLE_BDAY, { permissions: PermissionFlagsBits.Administrator });
    const m1 = makeMember(USER_1);
    const guildUnsafe = makeMockGuild({ members: [m1], channels: [chOk], roles: [unsafeRole] });
    const r3 = await runBirthdaySweepForGuild(
      { guilds: { cache: new Map([[GUILD_ID, guildUnsafe]]) } },
      GUILD_ID,
      { configStore: makeConfigStore(baseBdayConfig()), birthdayStore: store, nowMs: now }
    );
    expect(r3.sent).toBe(1);
    expect(m1.roles.add).not.toHaveBeenCalled();

    // Departed member -> birthday record is removed cleanly
    await store.setBirthday(GUILD_ID, USER_2, { day: 15, month: 8 });
    const guildLeft = makeMockGuild({ members: [], channels: [chOk], roles: [] });
    await runBirthdaySweepForGuild(
      { guilds: { cache: new Map([[GUILD_ID, guildLeft]]) } },
      GUILD_ID,
      { configStore: makeConfigStore(baseBdayConfig()), birthdayStore: store, nowMs: now }
    );
    expect(await store.getBirthday(GUILD_ID, USER_2)).toBeNull();
  });

  it('POST /internal/wake triggers wakeBirthdayWorker and computeNextBirthdayWakeMs respects cap', async () => {
    const wakeEventQueue = vi.fn();
    const wakeBirthdayWorker = vi.fn();
    const env = { CONFIG_ENCRYPTION_KEY: 'wake-secret-key-for-birthday-test', NODE_ENV: 'production' };
    const handler = createBotHealthRequestHandler({
      botClient: { isReady: () => true, wakeEventQueue, wakeBirthdayWorker },
      sharedRedis: null,
      env,
    });
    const headers = signWakeRequest(Date.now(), env);
    let statusCode = 0;
    const res = {
      writeHead: (code) => { statusCode = code; },
      end: () => {},
    };
    await handler({ method: 'POST', url: '/internal/wake', headers }, res);
    expect(statusCode).toBe(200);
    expect(wakeEventQueue).toHaveBeenCalledTimes(1);
    expect(wakeBirthdayWorker).toHaveBeenCalledTimes(1);

    const ms = computeNextBirthdayWakeMs([{ enabled: true, timezone: 'Asia/Ho_Chi_Minh', announceHour: 8, roleId: ROLE_BDAY }], Date.parse('2026-08-15T01:30:00.000Z'));
    expect(ms).toBeGreaterThanOrEqual(5_000);
    expect(ms).toBeLessThanOrEqual(6 * 60 * 60_000);
  });

  it('PUT /api/config validates birthday config, blocks dangerous role, and enqueues sync_birthday', async () => {
    const prevEnv = { ...process.env };
    try {
      process.env.SESSION_SECRET = 'test-session-secret-min-32-characters-long';
      process.env.NODE_ENV = 'test';
      process.env.ALLOW_DEV_AUTH = 'true';
      process.env.DEV_USER_ID = USER_1;
      process.env.DEV_USERNAME = 'Admin';

      const redis = makeFakeRedis();
      await redis.set(`guild_cache:${GUILD_ID}`, JSON.stringify({
        roles: [
          { id: ROLE_BDAY, name: 'Dangerous', managed: false, permissions: String(PermissionFlagsBits.Administrator) },
        ],
      }));

      const configStore = new ConfigStore(null, { redis });
      await configStore.ready;
      const app = createServer({ configStore, stateStore: null, redis });
      const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const csrfRes = await fetch(`${base}/api/csrf-token`);
        const { csrfToken: token } = await csrfRes.json();
        const cookie = csrfRes.headers.getSetCookie?.()?.[0]?.split(';')[0] ?? csrfRes.headers.get('set-cookie')?.split(';')[0] ?? '';

        const getRes = await fetch(`${base}/api/config?guildId=${GUILD_ID}`, { headers: { Cookie: cookie } });
        const cur = await getRes.json();

        // 1. Enabling without channelId -> 400
        const badNoCh = await fetch(`${base}/api/config?guildId=${GUILD_ID}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-csrf-token': token },
          body: JSON.stringify({ expectedConfigVersion: cur.configVersion, birthday: { enabled: true, channelId: '' } }),
        });
        expect(badNoCh.status).toBe(400);

        // 2. Dangerous role -> 400
        const badRole = await fetch(`${base}/api/config?guildId=${GUILD_ID}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-csrf-token': token },
          body: JSON.stringify({ expectedConfigVersion: cur.configVersion, birthday: { enabled: true, channelId: CH_BDAY, roleId: ROLE_BDAY } }),
        });
        expect(badRole.status).toBe(400);

        // 3. Valid config -> 200 and enqueues sync_birthday
        const okRes = await fetch(`${base}/api/config?guildId=${GUILD_ID}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-csrf-token': token },
          body: JSON.stringify({
            expectedConfigVersion: cur.configVersion,
            birthday: { enabled: true, channelId: CH_BDAY, roleId: '', announceHour: 9, announceMinute: 35, timezone: 'Asia/Ho_Chi_Minh' },
            esportsDailyTime: '02:37',
          }),
        });
        expect(okRes.status).toBe(200);
        const { config: okCfg } = await okRes.json();
        expect(okCfg.birthday.announceHour).toBe(9);
        expect(okCfg.birthday.announceMinute).toBe(35);
        expect(okCfg.esportsDailyTime).toBe('02:37');
        const queued = redis.getList('event_queue').map((x) => JSON.parse(x));
        expect(queued.some((job) => job.type === 'sync_birthday' && job.guildId === GUILD_ID)).toBe(true);

        // 4. Invalid minute / invalid esportsDailyTime -> 400
        const badMinute = await fetch(`${base}/api/config?guildId=${GUILD_ID}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-csrf-token': token },
          body: JSON.stringify({ expectedConfigVersion: okCfg.configVersion, birthday: { announceMinute: 60 } }),
        });
        expect(badMinute.status).toBe(400);

        const badEsportsTime = await fetch(`${base}/api/config?guildId=${GUILD_ID}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-csrf-token': token },
          body: JSON.stringify({ expectedConfigVersion: okCfg.configVersion, esportsDailyTime: '25:99' }),
        });
        expect(badEsportsTime.status).toBe(400);
      } finally {
        await new Promise((resolve) => {
          server.close(resolve);
          server.closeAllConnections?.();
        });
      }
    } finally {
      for (const k of Object.keys(process.env)) {
        if (!(k in prevEnv)) delete process.env[k];
      }
      Object.assign(process.env, prevEnv);
    }
  });

  it('supports arbitrary HH:MM scheduling for birthday sweep, wake timer, slash option, and prefix config', async () => {
    const store = createBirthdayStore(null);
    const channel = makeChannel(CH_BDAY);
    const member = makeMember(USER_1, { displayName: 'Minh' });
    const guild = makeMockGuild({ members: [member], channels: [channel], roles: [] });
    const client = { guilds: { cache: new Map([[GUILD_ID, guild]]) } };
    const configStore = makeConfigStore(baseBdayConfig({ roleId: '', announceHour: 8, announceMinute: 35 }));

    await store.setBirthday(GUILD_ID, USER_1, { day: 15, month: 8 });

    // 08:34 Asia/Ho_Chi_Minh = 01:34 UTC -> skip
    const at0834 = Date.parse('2026-08-15T01:34:00.000Z');
    const before = await runBirthdaySweepForGuild(client, GUILD_ID, { configStore, birthdayStore: store, nowMs: at0834 });
    expect(before.reason).toBe('BEFORE_ANNOUNCE_HOUR');
    expect(channel.send).not.toHaveBeenCalled();

    // 08:35 Asia/Ho_Chi_Minh = 01:35 UTC -> send
    const at0835 = Date.parse('2026-08-15T01:35:00.000Z');
    const after = await runBirthdaySweepForGuild(client, GUILD_ID, { configStore, birthdayStore: store, nowMs: at0835 });
    expect(after.sent).toBe(1);
    expect(channel.send).toHaveBeenCalledTimes(1);

    // Exact minute wake scheduling: 08:31:40 -> target 08:33:00 = 80_000 ms
    const wakeMs = computeNextBirthdayWakeMs(
      [{ enabled: true, timezone: 'Asia/Ho_Chi_Minh', announceHour: 8, announceMinute: 33, roleId: '' }],
      Date.parse('2026-08-15T01:31:40.000Z')
    );
    expect(wakeMs).toBe(80_000);

    // Slash /birthday config has minute option 0..59
    const built = buildSlashCommands({ commands: defaultConfig.core.commands });
    const bdayCmd = built.find((c) => c.name === 'birthday');
    const cfgSub = bdayCmd?.options?.find((o) => o.name === 'config');
    const minOpt = cfgSub?.options?.find((o) => o.name === 'minute');
    expect(minOpt).toBeTruthy();
    expect(minOpt.minValue).toBe(0);
    expect(minOpt.maxValue).toBe(59);

    // Prefix !birthday config time 02:35 saves announceHour: 2, announceMinute: 35
    const replies = [];
    const mutableCfgStore = makeConfigStore(baseBdayConfig({ roleId: '' }));
    const adminMember = {
      ...makeMember(USER_2, { displayName: 'Admin' }),
      permissions: { has: (bit) => bit === PermissionFlagsBits.ManageGuild },
    };
    await handleBirthday({
      command: { type: 'birthday', name: 'birthday' },
      isInteraction: false,
      source: { author: { id: USER_2, username: 'Admin' } },
      guild,
      user: { id: USER_2, username: 'Admin' },
      actorMember: adminMember,
      client,
      config: baseBdayConfig({ roleId: '' }),
      configStore: mutableCfgStore,
      birthdayStore: store,
      args: 'config time 02:35',
      reply: async (p) => { replies.push(p); },
    });
    expect(mutableCfgStore.updateGuildConfig).toHaveBeenCalledWith(
      GUILD_ID,
      expect.objectContaining({
        birthday: expect.objectContaining({ announceHour: 2, announceMinute: 35 }),
      })
    );
    expect(replies.length).toBe(1);
  });

  it('supports MEE6-style top-level birthday slash commands with single date input and admin privacy guards', async () => {
    // Date parser flexibility & privacy guard
    expect(parseBirthdayDateString('15/08')).toEqual({ ok: true, day: 15, month: 8, year: null });
    expect(parseBirthdayDateString('15-08-2003')).toEqual({ ok: true, day: 15, month: 8, year: 2003 });
    expect(parseBirthdayDateString('2000-02-29')).toEqual({ ok: true, day: 29, month: 2, year: 2000 });
    expect(parseBirthdayDateString('29/02/2026').ok).toBe(false);
    expect(parseBirthdayDateString('15/08/2003', { allowYear: false }).yearRejected).toBe(true);

    // All 6 birthday commands validate cleanly through discord.js ApplicationCommandManager
    const built = buildSlashCommands({ commands: defaultConfig.core.commands });
    const names = ['birthday', 'remember-birthday', 'forget-birthday', 'next-birthdays', 'set-user-birthday', 'unset-user-birthday'];
    for (const name of names) {
      const cmd = built.find((c) => c.name === name);
      expect(cmd, `Missing slash command ${name}`).toBeTruthy();
      expect(() => ApplicationCommandManager.transformCommand(cmd)).not.toThrow();
    }

    const store = createBirthdayStore(null);
    const guild = makeMockGuild({ members: [makeMember(USER_1), makeMember(USER_2)], channels: [], roles: [] });
    const client = { guilds: { cache: new Map([[GUILD_ID, guild]]) } };
    const cfg = baseBdayConfig({ roleId: '' });

    // /remember-birthday saves own birthday ephemerally
    const remReplies = [];
    await handleBirthday({
      command: { type: 'rememberbirthday', name: 'remember-birthday' },
      isInteraction: true,
      source: {
        options: {
          getString: (k) => (k === 'date' ? '15/08/2003' : null),
          getBoolean: (k) => (k === 'show_year' ? false : null),
        },
      },
      guild,
      user: { id: USER_1, username: 'User1' },
      actorMember: makeMember(USER_1),
      client,
      config: cfg,
      birthdayStore: store,
      reply: async (p) => { remReplies.push(p); },
    });
    expect(remReplies[0].ephemeral).toBe(true);
    expect(await store.getBirthday(GUILD_ID, USER_1)).toMatchObject({ day: 15, month: 8, year: 2003, showYear: false });

    // /next-birthdays lists upcoming birthdays without revealing hidden year
    const listReplies = [];
    await handleBirthday({
      command: { type: 'nextbirthdays', name: 'next-birthdays' },
      isInteraction: true,
      source: { options: { getInteger: () => 10 } },
      guild,
      user: { id: USER_1, username: 'User1' },
      actorMember: makeMember(USER_1),
      client,
      config: cfg,
      birthdayStore: store,
      reply: async (p) => { listReplies.push(p); },
    });
    const listDesc = listReplies[0].embeds[0].toJSON().description;
    expect(listDesc).toContain('15/08');
    expect(listDesc).not.toContain('2003');

    // /set-user-birthday: non-admin rejected ephemerally
    const deniedReplies = [];
    await handleBirthday({
      command: { type: 'setuserbirthday', name: 'set-user-birthday' },
      isInteraction: true,
      source: {
        options: {
          getUser: () => ({ id: USER_2, username: 'User2', bot: false }),
          getString: () => '20/11/2000',
          getBoolean: () => false,
        },
      },
      guild,
      user: { id: USER_1, username: 'User1' },
      actorMember: { ...makeMember(USER_1), permissions: { has: () => false } },
      client,
      config: cfg,
      birthdayStore: store,
      reply: async (p) => { deniedReplies.push(p); },
    });
    expect(deniedReplies[0].ephemeral).toBe(true);
    expect(await store.getBirthday(GUILD_ID, USER_2)).toBeNull();

    // /set-user-birthday: admin sets USER_2 birthday ephemerally & hides year by default
    const adminMember = { ...makeMember(USER_1), permissions: { has: (bit) => bit === PermissionFlagsBits.ManageGuild } };
    const setOtherReplies = [];
    await handleBirthday({
      command: { type: 'setuserbirthday', name: 'set-user-birthday' },
      isInteraction: true,
      source: {
        options: {
          getUser: () => ({ id: USER_2, username: 'User2', bot: false }),
          getString: () => '20/11/2000',
          getBoolean: () => null,
        },
      },
      guild,
      user: { id: USER_1, username: 'Admin' },
      actorMember: adminMember,
      client,
      config: cfg,
      birthdayStore: store,
      reply: async (p) => { setOtherReplies.push(p); },
    });
    expect(setOtherReplies[0].ephemeral).toBe(true);
    expect(setOtherReplies[0].allowedMentions).toEqual({ parse: [] });
    expect(await store.getBirthday(GUILD_ID, USER_2)).toMatchObject({ day: 20, month: 11, year: 2000, showYear: false });

    // /unset-user-birthday: admin removes USER_2 birthday ephemerally
    const unsetReplies = [];
    await handleBirthday({
      command: { type: 'unsetuserbirthday', name: 'unset-user-birthday' },
      isInteraction: true,
      source: { options: { getUser: () => ({ id: USER_2, username: 'User2', bot: false }) } },
      guild,
      user: { id: USER_1, username: 'Admin' },
      actorMember: adminMember,
      client,
      config: cfg,
      birthdayStore: store,
      reply: async (p) => { unsetReplies.push(p); },
    });
    expect(unsetReplies[0].ephemeral).toBe(true);
    expect(await store.getBirthday(GUILD_ID, USER_2)).toBeNull();

    // /forget-birthday: user removes own birthday ephemerally
    const forgetReplies = [];
    await handleBirthday({
      command: { type: 'forgetbirthday', name: 'forget-birthday' },
      isInteraction: true,
      source: { options: {} },
      guild,
      user: { id: USER_1, username: 'User1' },
      actorMember: makeMember(USER_1),
      client,
      config: cfg,
      birthdayStore: store,
      reply: async (p) => { forgetReplies.push(p); },
    });
    expect(forgetReplies[0].ephemeral).toBe(true);
    expect(await store.getBirthday(GUILD_ID, USER_1)).toBeNull();
  });
});
