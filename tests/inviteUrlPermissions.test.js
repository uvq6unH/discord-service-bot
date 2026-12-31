import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PermissionFlagsBits } from 'discord.js';
import {
  BOT_INVITE_PERMISSION_FLAGS,
  BOT_INVITE_PERMISSIONS,
  buildBotInviteUrl,
  checkApplicationInstallConfig,
} from '../src/utils/inviteUrl.js';
import { createServer } from '../src/server.js';

const EXPECTED_FLAGS = [
  ['ViewChannel', PermissionFlagsBits.ViewChannel],
  ['SendMessages', PermissionFlagsBits.SendMessages],
  ['SendMessagesInThreads', PermissionFlagsBits.SendMessagesInThreads],
  ['EmbedLinks', PermissionFlagsBits.EmbedLinks],
  ['AttachFiles', PermissionFlagsBits.AttachFiles],
  ['ReadMessageHistory', PermissionFlagsBits.ReadMessageHistory],
  ['AddReactions', PermissionFlagsBits.AddReactions],
  ['UseExternalEmojis', PermissionFlagsBits.UseExternalEmojis],
  ['ManageMessages', PermissionFlagsBits.ManageMessages],
  ['ManageChannels', PermissionFlagsBits.ManageChannels],
  ['ManageRoles', PermissionFlagsBits.ManageRoles],
  ['KickMembers', PermissionFlagsBits.KickMembers],
  ['BanMembers', PermissionFlagsBits.BanMembers],
  ['ModerateMembers', PermissionFlagsBits.ModerateMembers],
  ['Connect', PermissionFlagsBits.Connect],
  ['Speak', PermissionFlagsBits.Speak],
  ['MoveMembers', PermissionFlagsBits.MoveMembers],
];

describe('Bot Invite URL — Least-Privilege 17 Permissions', () => {
  const prevEnv = {};

  beforeEach(() => {
    for (const k of ['DISCORD_CLIENT_ID', 'SESSION_SECRET', 'NODE_ENV', 'ALLOW_DEV_AUTH', 'DEV_USER_ID', 'DEV_USERNAME']) {
      prevEnv[k] = process.env[k];
    }
    process.env.DISCORD_CLIENT_ID = '111111111111111111';
    process.env.SESSION_SECRET = 'test-session-secret-min-32-characters-long';
    process.env.NODE_ENV = 'test';
    process.env.ALLOW_DEV_AUTH = 'true';
    process.env.DEV_USER_ID = '222222222222222222';
    process.env.DEV_USERNAME = 'InviteTester';
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('computes exact 17-permission bitmask from PermissionFlagsBits without Administrator or MentionEveryone', () => {
    expect(BOT_INVITE_PERMISSION_FLAGS).toHaveLength(17);
    expect(BOT_INVITE_PERMISSIONS).toBe(1374678281302n);

    for (const [_name, flag] of EXPECTED_FLAGS) {
      expect((BOT_INVITE_PERMISSIONS & flag) === flag).toBe(true);
    }

    expect((BOT_INVITE_PERMISSIONS & PermissionFlagsBits.Administrator) === 0n).toBe(true);
    expect((BOT_INVITE_PERMISSIONS & PermissionFlagsBits.MentionEveryone) === 0n).toBe(true);
  });

  it('buildBotInviteUrl produces clean URL without permissions=8 and returns null without clientId', () => {
    expect(buildBotInviteUrl({ clientId: '' })).toBeNull();
    const urlStr = buildBotInviteUrl({ clientId: '111111111111111111', guildId: '333333333333333333' });
    const parsed = new URL(urlStr);
    expect(parsed.origin + parsed.pathname).toBe('https://discord.com/oauth2/authorize');
    expect(parsed.searchParams.get('client_id')).toBe('111111111111111111');
    expect(parsed.searchParams.get('guild_id')).toBe('333333333333333333');
    expect(parsed.searchParams.get('permissions')).toBe(BOT_INVITE_PERMISSIONS.toString());
    expect(parsed.searchParams.get('permissions')).not.toBe('8');
    expect(parsed.searchParams.get('scope')).toBe('bot applications.commands');
    expect(parsed.searchParams.get('integration_type')).toBe('0');
  });

  it('GET /api/invite-url and GET /api/guilds never return permissions=8', async () => {
    const configStore = {
      listGuildIds: async () => ['333333333333333333'],
      getGuildConfig: async () => ({ archived: false }),
    };
    const app = createServer({ configStore, stateStore: null, redis: null });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const port = server.address().port;
      const base = `http://127.0.0.1:${port}`;
      const invRes = await fetch(`${base}/api/invite-url?guildId=333333333333333333`);
      expect(invRes.status).toBe(200);
      const invBody = await invRes.json();
      const invUrl = new URL(invBody.url);
      expect(invUrl.searchParams.get('permissions')).toBe(BOT_INVITE_PERMISSIONS.toString());
      expect(invUrl.searchParams.get('permissions')).not.toBe('8');

      const guildsRes = await fetch(`${base}/api/guilds`);
      expect(guildsRes.status).toBe(200);
      const guildsBody = await guildsRes.json();
      expect(guildsBody.guilds).toHaveLength(1);
      const gUrl = new URL(guildsBody.guilds[0].inviteUrl);
      expect(gUrl.searchParams.get('permissions')).toBe(BOT_INVITE_PERMISSIONS.toString());
      expect(gUrl.searchParams.get('permissions')).not.toBe('8');
    } finally {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
    }
  });

  it('dashboard/src/App.jsx contains no hardcoded permissions=8 fallback', () => {
    const appJsx = fs.readFileSync(path.resolve('dashboard/src/App.jsx'), 'utf8');
    expect(appJsx).not.toContain('permissions=8');
  });

  it('checkApplicationInstallConfig flags missing bot scope and zero permissions (snake_case & camelCase)', () => {
    const restBroken = checkApplicationInstallConfig({
      install_params: { scopes: ['applications.commands'], permissions: '0' },
      integration_types_config: {
        0: { oauth2_install_params: { scopes: ['applications.commands'], permissions: '0' } },
        1: { oauth2_install_params: { scopes: ['applications.commands'], permissions: '0' } },
      },
    });
    expect(restBroken.ok).toBe(false);
    expect(restBroken.missingBotScope).toBe(true);
    expect(restBroken.missingCommandsScope).toBe(false);
    expect(restBroken.zeroPermissions).toBe(true);
    expect(restBroken.warnings.length).toBeGreaterThanOrEqual(2);

    const djsBroken = checkApplicationInstallConfig({
      installParams: { scopes: ['bot'], permissions: { bitfield: 0n } },
    });
    expect(djsBroken.ok).toBe(false);
    expect(djsBroken.missingBotScope).toBe(false);
    expect(djsBroken.missingCommandsScope).toBe(true);
    expect(djsBroken.zeroPermissions).toBe(true);

    const healthy = checkApplicationInstallConfig({
      integration_types_config: {
        0: { oauth2_install_params: { scopes: ['applications.commands', 'bot'], permissions: BOT_INVITE_PERMISSIONS.toString() } },
        1: { oauth2_install_params: { scopes: ['applications.commands'], permissions: '0' } },
      },
    });
    expect(healthy.ok).toBe(true);
    expect(healthy.missingBotScope).toBe(false);
    expect(healthy.missingCommandsScope).toBe(false);
    expect(healthy.zeroPermissions).toBe(false);
    expect(healthy.permissions).toBe('1374678281302');
    expect(healthy.warnings).toEqual([]);
  });
});
