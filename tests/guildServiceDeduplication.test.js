import { describe, it, expect, vi } from 'vitest';
import { hasManageGuildPermission, processGuildsList } from '../src/guildService.js';
import { BOT_INVITE_PERMISSIONS } from '../src/utils/inviteUrl.js';
import { GUILD_LIFECYCLE_KEY } from '../src/guildLifecycle.js';

describe('Item 8: Shared hasManageGuildPermission and guildService.processGuildsList', () => {
  it('hasManageGuildPermission evaluates owner, Administrator, ManageGuild, and rejects invalid/lower perms', () => {
    expect(hasManageGuildPermission(null)).toBe(false);
    expect(hasManageGuildPermission(undefined)).toBe(false);
    expect(hasManageGuildPermission({ owner: true, permissions: '0' })).toBe(true);
    expect(hasManageGuildPermission({ owner: false, permissions: String(0x8n) })).toBe(true);
    expect(hasManageGuildPermission({ owner: false, permissions: String(0x20n) })).toBe(true);
    expect(hasManageGuildPermission({ owner: false, permissions: String(0x20n | 0x4n) })).toBe(true);
    expect(hasManageGuildPermission({ owner: false, permissions: String(0x2n | 0x4n | 0x2000n) })).toBe(false);
    expect(hasManageGuildPermission({ owner: false, permissions: 'not-a-number' })).toBe(false);
    expect(hasManageGuildPermission({ owner: false })).toBe(false);
  });

  it('processGuildsList filters manageable guilds, resolves cache/lifecycle, sorts, and builds least-privilege invite URLs', async () => {
    const kv = new Map([
      ['guild_cache:g_present', JSON.stringify({ name: 'Present Guild', iconURL: 'https://cdn.example/icon.png' })],
      [GUILD_LIFECYCLE_KEY('g_kicked'), JSON.stringify({ botPresent: false, reason: 'kicked' })],
      [GUILD_LIFECYCLE_KEY('g_outage'), JSON.stringify({ botPresent: false, reason: 'outage' })],
    ]);
    const redis = {
      mget: vi.fn(async (...keys) => keys.map((k) => kv.get(k) ?? null)),
      get: vi.fn(async (k) => kv.get(k) ?? null),
    };
    const configStore = {
      listGuildIds: vi.fn(async () => ['g_present', 'g_outage']),
      getGuildConfig: vi.fn(async (id) => ({ archived: id === 'g_outage' })),
    };

    const result = await processGuildsList(
      [
        { id: 'g_viewer', name: 'Viewer Only', owner: false, permissions: '0' },
        { id: 'g_kicked', name: 'Kicked Guild', owner: false, permissions: String(0x20n) },
        { id: 'g_outage', name: 'Outage Guild', owner: true, permissions: '0' },
        { id: 'g_present', name: 'OAuth Name', owner: false, permissions: String(0x8n) },
      ],
      false,
      { redis, configStore, clientId: '111111111111111111' }
    );

    expect(result).toHaveLength(3);
    // Present first, then configured (outage), then unconfigured (kicked)
    expect(result.map((g) => g.id)).toEqual(['g_present', 'g_outage', 'g_kicked']);

    expect(result[0]).toMatchObject({ botPresent: true, presence: 'present', name: 'Present Guild', inviteUrl: null });
    expect(result[1]).toMatchObject({ botPresent: false, presence: 'unknown', archived: true });
    expect(result[2]).toMatchObject({ botPresent: false, presence: 'absent', archived: false });

    const inviteUrl = new URL(result[2].inviteUrl);
    expect(inviteUrl.searchParams.get('permissions')).toBe(BOT_INVITE_PERMISSIONS.toString());
    expect(inviteUrl.searchParams.get('permissions')).not.toBe('8');
  });

  it('processGuildsList dev fallback includes configured guilds when OAuth list is empty', async () => {
    const configStore = {
      listGuildIds: vi.fn(async () => ['g_dev_1']),
      getGuildConfig: vi.fn(async () => ({ archived: false })),
    };

    const result = await processGuildsList([], true, {
      redis: null,
      configStore,
      clientId: '111111111111111111',
    });

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('g_dev_1');
    expect(result[0].configured).toBe(true);
    expect(result[0].inviteUrl).toContain(`permissions=${BOT_INVITE_PERMISSIONS.toString()}`);
  });
});
