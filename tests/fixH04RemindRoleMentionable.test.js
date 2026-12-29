import { describe, it, expect, vi } from 'vitest';
import { PermissionFlagsBits } from 'discord.js';
import { handleRemind } from '../src/bot/commands/handlers/reminders.js';
import { processOneReminder } from '../src/bot/reminderWorker.js';
import { defaultConfig } from '../src/configDefaults.js';

function makePermSet(flags = []) {
  const set = new Set(flags);
  return { has: (flag) => set.has(flag) };
}

function makeRemindCtx({ role, permissions, guildRolesCache = new Map() }) {
  const replies = [];
  const createReminder = vi.fn(async (_guildId, data) => ({
    ok: true,
    reminder: { id: 'rem_test_01', ...data },
  }));
  const configStore = {
    _redis: null,
    getGuildConfig: vi.fn(async () => ({ ...defaultConfig, remindersEnabled: true, reminders: [] })),
    createReminder,
    deleteReminder: vi.fn(async () => ({ ok: true, reminders: [] })),
  };
  const futureTime = '20m';
  const ctx = {
    client: { configStore },
    config: { ...defaultConfig, remindersEnabled: true },
    command: { type: 'remind', name: 'remind' },
    source: {
      options: {
        getSubcommand: () => 'create',
        getString: (k) => (k === 'message' ? 'Test reminder' : k === 'time' ? futureTime : k === 'repeat' ? 'none' : null),
        getChannel: () => null,
        getRole: () => role,
        getAttachment: () => null,
      },
    },
    args: '',
    isInteraction: true,
    guild: {
      id: '111111111111111111',
      roles: { cache: guildRolesCache },
    },
    channel: { id: '222222222222222222' },
    user: { id: '333333333333333333', username: 'Member' },
    permissions,
    reply: async (payload) => {
      replies.push(payload);
      return payload;
    },
  };
  return { ctx, replies, createReminder };
}

function makeGuildWithChannel(guildId = '111111111111111111') {
  const sentPayloads = [];
  const channel = {
    id: '222222222222222222',
    name: 'general',
    isTextBased: () => true,
    messages: { fetch: vi.fn(async () => new Map()) },
    send: vi.fn(async (payload) => {
      sentPayloads.push(payload);
      return { id: 'msg_sent_1' };
    }),
  };
  const guild = {
    id: guildId,
    name: 'Test Guild',
    channels: {
      cache: new Map([[channel.id, channel]]),
      fetch: vi.fn(async (id) => (id === channel.id ? channel : null)),
    },
  };
  return { guild, sentPayloads };
}

describe('H-04 follow-up: non-mentionable role ping guard in /remind without MentionEveryone', () => {
  it('Case A: rejects regular member (no ManageGuild/MentionEveryone/Admin) creating /remind with role option', async () => {
    const role = { id: '444444444444444444', name: 'Staff', mentionable: false };
    const { ctx, replies, createReminder } = makeRemindCtx({
      role,
      permissions: makePermSet([]),
    });

    await handleRemind(ctx);
    expect(createReminder).not.toHaveBeenCalled();
    expect(replies.at(-1)?.content ?? '').toMatch(/Role|quyền/i);
  });

  it('Case B: rejects ManageGuild member WITHOUT MentionEveryone/Admin from creating /remind with non-mentionable role', async () => {
    const role = { id: '444444444444444444', name: 'LockedRole', mentionable: false };
    const { ctx, replies, createReminder } = makeRemindCtx({
      role,
      permissions: makePermSet([PermissionFlagsBits.ManageGuild]),
    });

    await handleRemind(ctx);
    expect(createReminder).not.toHaveBeenCalled();
    expect(replies.at(-1)?.content ?? '').toMatch(/Mention Everyone|mention|tag công khai/i);
  });

  it('Case C: fails closed when role.mentionable is undefined and missing or false in guild.roles.cache', async () => {
    const partialRole = { id: '555555555555555555', name: 'UnknownRole' };

    const missingCache = makeRemindCtx({
      role: partialRole,
      permissions: makePermSet([PermissionFlagsBits.ManageGuild]),
      guildRolesCache: new Map(),
    });
    await handleRemind(missingCache.ctx);
    expect(missingCache.createReminder).not.toHaveBeenCalled();

    const falseCache = makeRemindCtx({
      role: partialRole,
      permissions: makePermSet([PermissionFlagsBits.ManageGuild]),
      guildRolesCache: new Map([[partialRole.id, { id: partialRole.id, mentionable: false }]]),
    });
    await handleRemind(falseCache.ctx);
    expect(falseCache.createReminder).not.toHaveBeenCalled();
  });

  it('Case D: allows ManageGuild member WITHOUT MentionEveryone when role is publicly mentionable', async () => {
    const role = { id: '666666666666666666', name: 'Events', mentionable: true };
    const { ctx, createReminder } = makeRemindCtx({
      role,
      permissions: makePermSet([PermissionFlagsBits.ManageGuild]),
    });

    await handleRemind(ctx);
    expect(createReminder).toHaveBeenCalledTimes(1);
    expect(createReminder.mock.calls[0][1].roleIds).toEqual([role.id]);
  });

  it('Case E: allows ManageGuild+MentionEveryone or Administrator to ping non-mentionable role and dispatches allowedMentions.roles', async () => {
    const role = { id: '777777777777777777', name: 'SecretPing', mentionable: false };

    const withMentionEveryone = makeRemindCtx({
      role,
      permissions: makePermSet([PermissionFlagsBits.ManageGuild, PermissionFlagsBits.MentionEveryone]),
    });
    await handleRemind(withMentionEveryone.ctx);
    expect(withMentionEveryone.createReminder).toHaveBeenCalledTimes(1);
    expect(withMentionEveryone.createReminder.mock.calls[0][1].roleIds).toEqual([role.id]);

    const withAdmin = makeRemindCtx({
      role,
      permissions: makePermSet([PermissionFlagsBits.Administrator]),
    });
    await handleRemind(withAdmin.ctx);
    expect(withAdmin.createReminder).toHaveBeenCalledTimes(1);
    expect(withAdmin.createReminder.mock.calls[0][1].roleIds).toEqual([role.id]);

    const { guild, sentPayloads } = makeGuildWithChannel();
    await processOneReminder(
      {
        id: 'rem_allowed_role',
        channelId: '222222222222222222',
        message: 'Meeting now',
        time: new Date(Date.now() - 1000).toISOString(),
        repeat: 'none',
        userIds: [],
        roleIds: [role.id],
      },
      guild,
      Date.now(),
      null,
      null
    );
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0].allowedMentions).toEqual({
      parse: [],
      users: [],
      roles: [role.id],
    });
  });

  it('Case F: reminderWorker strips guild.id from reminder.roleIds so @everyone role cannot be pinged', async () => {
    const { guild, sentPayloads } = makeGuildWithChannel('111111111111111111');
    const safeRoleId = '888888888888888888';

    await processOneReminder(
      {
        id: 'rem_strip_everyone_role',
        channelId: '222222222222222222',
        message: 'Check roles',
        time: new Date(Date.now() - 1000).toISOString(),
        repeat: 'none',
        userIds: [],
        roleIds: [guild.id, safeRoleId],
      },
      guild,
      Date.now(),
      null,
      null
    );

    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0].content).not.toContain(`<@&${guild.id}>`);
    expect(sentPayloads[0].allowedMentions).toEqual({
      parse: [],
      users: [],
      roles: [safeRoleId],
    });
  });
});
