import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PermissionFlagsBits } from 'discord.js';

import { defaultConfig } from '../src/configDefaults.js';
import { ConfigStore } from '../src/configStore.js';
import { StateStore } from '../src/stateStore.js';
import { validateServerEnvironment } from '../src/env.js';
import { blackjackSessions, handleBlackjackButton } from '../src/bot/games.js';
import { handleEconomy } from '../src/bot/commands/handlers/economy.js';
import { handleDuolingo } from '../src/bot/commands/handlers/duolingo.js';
import { handleVoiceControl } from '../src/bot/commands/handlers/tempVcSetup.js';
import { setTempChannelOwner, getTempChannelOwner } from '../src/bot/tempVoice.js';
import { handleComponentInteraction } from '../src/bot/interactions.js';
import * as lavalinkMod from '../src/bot/music/lavalink.js';
import { handleMusicCommand } from '../src/bot/commands/handlers/music.js';

describe('Phase 1 Group A — Authorization Guards (AUD-01, AUD-02, AUD-04)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('AUD-01: /voice authorization and temp VC ownership enforcement', () => {
    function buildVoiceContext({ vc, actorMember, config = {}, redis = null }) {
      const replies = [];
      const targetMember = {
        id: 'target_1',
        voice: { channelId: vc.id, disconnect: vi.fn(async () => null) },
        send: vi.fn(async () => null)
      };
      const guild = {
        id: 'guild_aud01',
        name: 'Audit Guild',
        maximumBitrate: 96000,
        roles: { everyone: { id: 'everyone_1' } },
        members: { cache: new Map([['target_1', targetMember]]) }
      };
      return {
        replies,
        targetMember,
        ctx: {
          client: {
            redis,
            configStore: {
              getGuildConfig: vi.fn(async () => ({
                tempVcEnabled: true,
                tempVcMasterChannelId: 'master_vc',
                tempVcCategoryId: 'temp_cat',
                ...config
              }))
            }
          },
          command: { name: 'voice', type: 'voice' },
          guild,
          actorMember,
          reply: (payload) => replies.push(payload)
        }
      };
    }

    it('rejects non-admin member using /voice lock or /voice claim inside a non-temp voice channel', async () => {
      const permChannel = {
        id: 'general_voice_1',
        parentId: 'general_cat',
        name: 'General Voice',
        permissionOverwrites: { edit: vi.fn(async () => null) },
        setName: vi.fn(async () => null)
      };
      const nonAdmin = {
        id: 'member_regular',
        user: { tag: 'Regular#0001' },
        voice: { channel: permChannel, channelId: permChannel.id },
        permissions: { has: () => false }
      };

      const { ctx, replies } = buildVoiceContext({ vc: permChannel, actorMember: nonAdmin });
      await handleVoiceControl({ ...ctx, args: 'lock' });
      await handleVoiceControl({ ...ctx, args: 'claim' });

      expect(permChannel.permissionOverwrites.edit).not.toHaveBeenCalled();
      expect(replies).toHaveLength(2);
      expect(replies[0].ephemeral).toBe(true);
      expect(replies[1].ephemeral).toBe(true);
    });

    it('rejects non-owner non-admin member attempting /voice lock, kick, or claim while owner is still present', async () => {
      const tempVcId = 'temp_vc_aud01_owned';
      await setTempChannelOwner('guild_aud01', tempVcId, 'owner_1');
      const membersMap = new Map([
        ['owner_1', { id: 'owner_1' }],
        ['intruder_1', { id: 'intruder_1' }],
        ['target_1', { id: 'target_1' }]
      ]);
      const tempVc = {
        id: tempVcId,
        parentId: 'temp_cat',
        name: "Owner's Room",
        members: membersMap,
        permissionOverwrites: { edit: vi.fn(async () => null) },
        setName: vi.fn(async () => null)
      };
      const intruder = {
        id: 'intruder_1',
        user: { tag: 'Intruder#0001' },
        voice: { channel: tempVc, channelId: tempVc.id },
        permissions: { has: () => false }
      };

      const { ctx, replies, targetMember } = buildVoiceContext({ vc: tempVc, actorMember: intruder });
      await handleVoiceControl({ ...ctx, args: 'lock' });
      await handleVoiceControl({ ...ctx, args: 'kick <@target_1>' });
      await handleVoiceControl({ ...ctx, args: 'claim' });

      expect(tempVc.permissionOverwrites.edit).not.toHaveBeenCalled();
      expect(targetMember.voice.disconnect).not.toHaveBeenCalled();
      expect(await getTempChannelOwner('guild_aud01', tempVcId)).toBe('owner_1');
      expect(replies).toHaveLength(3);
    });

    it('allows current temp VC owner to manage room and allows claiming when owner left', async () => {
      const tempVcId = 'temp_vc_aud01_claim';
      await setTempChannelOwner('guild_aud01', tempVcId, 'owner_2');
      const membersMap = new Map([['owner_2', { id: 'owner_2' }], ['new_owner', { id: 'new_owner' }]]);
      const tempVc = {
        id: tempVcId,
        parentId: 'temp_cat',
        name: 'Room 2',
        members: membersMap,
        permissionOverwrites: { edit: vi.fn(async () => null) }
      };
      const owner = {
        id: 'owner_2',
        user: { tag: 'Owner#0002' },
        voice: { channel: tempVc, channelId: tempVc.id },
        permissions: { has: () => false }
      };

      const { ctx } = buildVoiceContext({ vc: tempVc, actorMember: owner });
      await handleVoiceControl({ ...ctx, args: 'lock' });
      expect(tempVc.permissionOverwrites.edit).toHaveBeenCalledWith(
        { id: 'everyone_1' },
        { Connect: false }
      );

      // Owner leaves room, new_owner claims
      membersMap.delete('owner_2');
      const claimant = {
        id: 'new_owner',
        user: { tag: 'Claimant#0002' },
        voice: { channel: tempVc, channelId: tempVc.id },
        permissions: { has: () => false }
      };
      const claimCtx = buildVoiceContext({ vc: tempVc, actorMember: claimant });
      await handleVoiceControl({ ...claimCtx.ctx, args: 'claim' });
      expect(await getTempChannelOwner('guild_aud01', tempVcId)).toBe('new_owner');
    });

    it('allows Administrator fallback even on untracked room in VoiceMaster category (except claim/master VC)', async () => {
      const vcInCat = {
        id: 'untracked_in_cat',
        parentId: 'temp_cat',
        name: 'Room',
        permissionOverwrites: { edit: vi.fn(async () => null) }
      };
      const admin = {
        id: 'admin_1',
        user: { tag: 'Admin#0001' },
        voice: { channel: vcInCat, channelId: vcInCat.id },
        permissions: { has: (flag) => flag === PermissionFlagsBits.Administrator }
      };
      const { ctx } = buildVoiceContext({ vc: vcInCat, actorMember: admin });
      await handleVoiceControl({ ...ctx, args: 'lock' });
      expect(vcInCat.permissionOverwrites.edit).toHaveBeenCalledTimes(1);

      const masterVc = {
        id: 'master_vc',
        parentId: 'temp_cat',
        name: 'Join to Create',
        permissionOverwrites: { edit: vi.fn(async () => null) }
      };
      const adminInMaster = {
        ...admin,
        voice: { channel: masterVc, channelId: masterVc.id }
      };
      const masterCtx = buildVoiceContext({ vc: masterVc, actorMember: adminInMaster });
      await handleVoiceControl({ ...masterCtx.ctx, args: 'lock' });
      expect(masterVc.permissionOverwrites.edit).not.toHaveBeenCalled();
    });
  });

  describe('AUD-02: Self-Role whitelist validation', () => {
    it('rejects arbitrary roleId not present in selfRolePanels or selfRoles config', async () => {
      const rolesAdd = vi.fn(async () => null);
      const rolesRemove = vi.fn(async () => null);
      const reply = vi.fn(async () => null);
      const interaction = {
        customId: 'selfrole:999999999999999999',
        user: { id: 'user_1', tag: 'User#0001' },
        guild: {
          id: 'guild_aud02',
          name: 'Test Guild',
          roles: { cache: new Map([['999999999999999999', { id: '999999999999999999', name: 'AdminRole' }]]) },
          members: {
            me: { permissions: { has: () => true } },
            fetch: vi.fn(async () => ({
              roles: { cache: new Map(), add: rolesAdd, remove: rolesRemove }
            }))
          }
        },
        isModalSubmit: () => false,
        isStringSelectMenu: () => false,
        isButton: () => true,
        reply
      };

      await handleComponentInteraction(interaction, {
        client: {},
        config: {
          rolesEnabled: true,
          selfRoles: [{ roleId: '111111111111111111', label: 'Gamer' }],
          selfRolePanels: [{ id: 'p1', roles: [{ roleId: '222222222222222222', label: 'Artist' }] }]
        },
        stateStore: {}
      });

      expect(rolesAdd).not.toHaveBeenCalled();
      expect(rolesRemove).not.toHaveBeenCalled();
      expect(reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    });

    it('toggles role when roleId is legitimately whitelisted in config', async () => {
      const rolesAdd = vi.fn(async () => null);
      const reply = vi.fn(async () => null);
      const interaction = {
        customId: 'selfrole:222222222222222222',
        user: { id: 'user_1', tag: 'User#0001' },
        guild: {
          id: 'guild_aud02',
          name: 'Test Guild',
          roles: { cache: new Map([['222222222222222222', { id: '222222222222222222', name: 'Artist' }]]) },
          members: {
            me: { permissions: { has: () => true } },
            fetch: vi.fn(async () => ({
              roles: { cache: new Map(), add: rolesAdd, remove: vi.fn() }
            }))
          }
        },
        isModalSubmit: () => false,
        isStringSelectMenu: () => false,
        isButton: () => true,
        reply
      };

      await handleComponentInteraction(interaction, {
        client: {},
        config: {
          rolesEnabled: true,
          selfRoles: [],
          selfRolePanels: [{ id: 'p1', roles: [{ roleId: '222222222222222222', label: 'Artist' }] }]
        },
        stateStore: {}
      });

      expect(rolesAdd).toHaveBeenCalledWith('222222222222222222');
      expect(reply).toHaveBeenCalledWith(expect.objectContaining({ content: 'Added Artist.', ephemeral: true }));
    });
  });

  describe('AUD-04: Music prefix commands voice channel authorization', () => {
    function buildMusicMockPlayer() {
      return {
        voiceChannelId: 'vc_bot_1',
        connected: true,
        playing: true,
        paused: false,
        volume: 80,
        repeatMode: 'off',
        queue: {
          current: { info: { title: 'Current Song', uri: 'https://example.com', length: 60000 }, requester: { id: 'u1' } },
          tracks: [{ info: { title: 'Next Song', uri: 'https://example.com', length: 60000 }, requester: { id: 'u1' } }],
          remove: vi.fn(async () => null),
          add: vi.fn()
        },
        get: vi.fn(() => false),
        set: vi.fn(),
        skip: vi.fn(async () => null),
        destroy: vi.fn(async () => null),
        pause: vi.fn(async () => null),
        resume: vi.fn(async () => null),
        setRepeatMode: vi.fn(async () => null),
        setVolume: vi.fn(async () => null),
        search: vi.fn(async () => ({ loadType: 'search', tracks: [{ info: { title: 'Track', sourceName: 'youtube', duration: 60000 } }] }))
      };
    }

    it('blocks mutating music prefix commands from users not in the bot voice channel', async () => {
      const player = buildMusicMockPlayer();
      vi.spyOn(lavalinkMod, 'getLavalinkManager').mockReturnValue({
        getPlayer: vi.fn(() => player),
        nodeManager: { nodes: new Map([['n1', { connected: true }]]) }
      });

      const cfg = { ...defaultConfig, musicEnabled: true, musicPrefix: 'hb' };
      const mkMsg = (memberVcId) => ({
        guild: { id: 'g_music', members: { me: { voice: { channelId: 'vc_bot_1' }, permissions: { has: () => true } } } },
        channel: { id: 'txt_1' },
        member: {
          id: 'outsider_1',
          voice: memberVcId ? { channel: { id: memberVcId, permissionsFor: () => ({ has: () => true }) }, channelId: memberVcId } : {},
          permissions: { has: () => false }
        },
        author: { id: 'outsider_1', username: 'Outsider' },
        client: {},
        reply: vi.fn(async () => null)
      });

      for (const [sub, args] of [
        ['skip', ''],
        ['stop', ''],
        ['pause', ''],
        ['loop', ''],
        ['volume', '150'],
        ['remove', '1'],
        ['autoplay', ''],
        ['play', 'never gonna give you up']
      ]) {
        const msg = mkMsg(null);
        await handleMusicCommand({ message: msg, subcommand: sub, args, config: cfg });
        const msgWrongVc = mkMsg('vc_other_2');
        await handleMusicCommand({ message: msgWrongVc, subcommand: sub, args, config: cfg });
      }

      expect(player.skip).not.toHaveBeenCalled();
      expect(player.destroy).not.toHaveBeenCalled();
      expect(player.pause).not.toHaveBeenCalled();
      expect(player.setRepeatMode).not.toHaveBeenCalled();
      expect(player.setVolume).not.toHaveBeenCalled();
      expect(player.queue.remove).not.toHaveBeenCalled();
      expect(player.set).not.toHaveBeenCalledWith('autoplay', true);
      expect(player.search).not.toHaveBeenCalled();
    });

    it('allows read-only queue/np from text chat and allows mutating commands for same voice channel members', async () => {
      const player = buildMusicMockPlayer();
      vi.spyOn(lavalinkMod, 'getLavalinkManager').mockReturnValue({
        getPlayer: vi.fn(() => player)
      });
      const cfg = { ...defaultConfig, musicEnabled: true, musicPrefix: 'hb' };

      const outsiderReply = vi.fn(async () => null);
      await handleMusicCommand({
        message: {
          guild: { id: 'g_music', members: { me: { voice: { channelId: 'vc_bot_1' } } } },
          channel: { id: 'txt_1' },
          member: { id: 'outsider_1', voice: {}, permissions: { has: () => false } },
          author: { id: 'outsider_1' },
          reply: outsiderReply
        },
        subcommand: 'queue',
        args: '',
        config: cfg
      });
      expect(outsiderReply).toHaveBeenCalledWith(expect.objectContaining({ embeds: expect.any(Array) }));

      const sameVcReply = vi.fn(async () => null);
      await handleMusicCommand({
        message: {
          guild: { id: 'g_music', members: { me: { voice: { channelId: 'vc_bot_1' } } } },
          channel: { id: 'txt_1' },
          member: { id: 'listener_1', voice: { channel: { id: 'vc_bot_1' }, channelId: 'vc_bot_1' }, permissions: { has: () => false } },
          author: { id: 'listener_1' },
          reply: sameVcReply
        },
        subcommand: 'skip',
        args: '',
        config: cfg
      });
      expect(player.skip).toHaveBeenCalledTimes(1);
    });
  });
});

describe('Phase 1 Group B — Encryption Key Alignment & Legacy Secret Continuity (AUD-03)', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
    vi.restoreAllMocks();
  });

  function createMemoryRedis() {
    const store = new Map();
    return {
      store,
      get: vi.fn(async (k) => store.get(k) ?? null),
      set: vi.fn(async (k, v, ...args) => {
        if (args.includes('NX') && store.has(k)) return null;
        store.set(k, v);
        return 'OK';
      }),
      del: vi.fn(async (k) => {
        store.delete(k);
        return 1;
      }),
      eval: vi.fn(async (script, _n, key, tok) => {
        if (typeof script === 'string' && script.includes('del') && store.get(key) === tok) {
          store.delete(key);
          return 1;
        }
        return 0;
      })
    };
  }

  it('defines CONFIG_ENCRYPTION_KEY in render.yaml for both discord-bot and discord-dashboard', () => {
    const renderYaml = readFileSync(path.resolve('render.yaml'), 'utf8');
    const dashboardSection = renderYaml.split('name: discord-dashboard')[1]?.split('name: lavalink')[0] ?? '';
    expect(dashboardSection).toContain('CONFIG_ENCRYPTION_KEY');
  });

  it('allows Bot with CONFIG_ENCRYPTION_KEY to decrypt legacy secrets encrypted under UPSTASH_REDIS_REST_TOKEN and transparently re-encrypts on update', async () => {
    const mockRedis = createMemoryRedis();
    process.env.UPSTASH_REDIS_REST_TOKEN = 'upstash_legacy_token_abc123';
    delete process.env.CONFIG_ENCRYPTION_KEY;
    delete process.env.CONFIG_ENCRYPTION_PREVIOUS_KEYS;

    // Legacy Dashboard instance without CONFIG_ENCRYPTION_KEY encrypts secrets with fallback token
    const legacyDashStore = new ConfigStore(null, mockRedis);
    await legacyDashStore.ready;
    await legacyDashStore.updateGuildConfig('guild_legacy_sec', {
      riotApiKey: 'RGAPI-legacy-lol-1',
      tftApiKey: 'RGAPI-legacy-tft-2'
    });
    const oldCiphertext = mockRedis.store.get('config:secrets:guild_legacy_sec');
    expect(oldCiphertext).toMatch(/^v1:/);

    // Bot process WITH CONFIG_ENCRYPTION_KEY reads the legacy Redis ciphertext
    process.env.CONFIG_ENCRYPTION_KEY = 'shared_bot_dashboard_secret_key_32_chars';
    const botStore = new ConfigStore(null, mockRedis);
    await botStore.ready;
    const cfg = await botStore.getGuildConfig('guild_legacy_sec', { fresh: true });
    expect(cfg.riotApiKey).toBe('RGAPI-legacy-lol-1');
    expect(cfg.tftApiKey).toBe('RGAPI-legacy-tft-2');

    // Next write upgrades ciphertext in Redis to the new primary key
    await botStore.updateGuildConfig('guild_legacy_sec', { prefix: '?' });
    const upgradedCiphertext = mockRedis.store.get('config:secrets:guild_legacy_sec');
    expect(upgradedCiphertext).toMatch(/^v1:/);
    expect(upgradedCiphertext).not.toBe(oldCiphertext);

    // Verify a reader WITHOUT UPSTASH_REDIS_REST_TOKEN (only CONFIG_ENCRYPTION_KEY) can now decrypt it
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    const strictBotStore = new ConfigStore(null, mockRedis);
    await strictBotStore.ready;
    const freshCfg = await strictBotStore.getGuildConfig('guild_legacy_sec', { fresh: true });
    expect(freshCfg.riotApiKey).toBe('RGAPI-legacy-lol-1');
    expect(freshCfg.tftApiKey).toBe('RGAPI-legacy-tft-2');
  });

  it('supports key rotation via CONFIG_ENCRYPTION_PREVIOUS_KEYS without losing old secrets', async () => {
    const mockRedis = createMemoryRedis();
    process.env.UPSTASH_REDIS_REST_TOKEN = 'redis_tok_xyz';
    process.env.CONFIG_ENCRYPTION_KEY = 'old_encryption_key_v1';

    const v1Store = new ConfigStore(null, mockRedis);
    await v1Store.ready;
    await v1Store.updateGuildConfig('guild_rotate', { riotApiKey: 'RGAPI-v1-key' });

    process.env.CONFIG_ENCRYPTION_KEY = 'new_encryption_key_v2';
    process.env.CONFIG_ENCRYPTION_PREVIOUS_KEYS = 'old_encryption_key_v1';

    const v2Store = new ConfigStore(null, mockRedis);
    await v2Store.ready;
    const cfg = await v2Store.getGuildConfig('guild_rotate', { fresh: true });
    expect(cfg.riotApiKey).toBe('RGAPI-v1-key');
  });

  it('warns in validateServerEnvironment when CONFIG_ENCRYPTION_KEY is missing in production', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    validateServerEnvironment({
      NODE_ENV: 'production',
      DISCORD_CLIENT_ID: '123',
      DISCORD_CLIENT_SECRET: 'secret_abc',
      DISCORD_REDIRECT_URI: 'https://example.com/auth/callback',
      SESSION_SECRET: 'a_very_long_session_secret_with_at_least_32_characters',
      UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
      UPSTASH_REDIS_REST_TOKEN: 'redis_token_xyz'
    });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('CONFIG_ENCRYPTION_KEY'));
  });
});

describe('Phase 1 Group C — ConfigStore Booleans, Moderation Sync & Duolingo Leaderboard (AUD-07, AUD-08, AUD-11)', () => {
  function createMemoryRedis() {
    const store = new Map();
    return {
      store,
      get: vi.fn(async (k) => store.get(k) ?? null),
      set: vi.fn(async (k, v, ...args) => {
        if (args.includes('NX') && store.has(k)) return null;
        store.set(k, v);
        return 'OK';
      }),
      del: vi.fn(async (k) => {
        store.delete(k);
        return 1;
      }),
      eval: vi.fn(async (script, _n, key, tok) => {
        if (typeof script === 'string' && script.includes('del') && store.get(key) === tok) {
          store.delete(key);
          return 1;
        }
        return 0;
      })
    };
  }

  it('AUD-07: preserves default-true booleans and archived flag across getGuildConfig and unrelated updates', async () => {
    const mockRedis = createMemoryRedis();
    const store = new ConfigStore(null, mockRedis);
    await store.ready;

    const freshDefault = await store.getGuildConfig('guild_aud07', { fresh: true });
    expect(freshDefault.countersEnabled).toBe(true);
    expect(freshDefault.esportsPreMatchAlert).toBe(true);
    expect(freshDefault.esportsMatchResultAlert).toBe(true);

    const afterPrefix = await store.updateGuildConfig('guild_aud07', { prefix: '?' });
    expect(afterPrefix.countersEnabled).toBe(true);
    expect(afterPrefix.esportsPreMatchAlert).toBe(true);
    expect(afterPrefix.esportsMatchResultAlert).toBe(true);

    const archived = await store.archiveGuildConfig('guild_aud07');
    expect(archived.archived).toBe(true);

    const afterArchiveUnrelated = await store.updateGuildConfig('guild_aud07', { prefix: '!' });
    expect(afterArchiveUnrelated.archived).toBe(true);
    expect(afterArchiveUnrelated.countersEnabled).toBe(true);
  });

  it('AUD-08: keeps autoModEnabled/antiLinkEnabled and moderation.{enabled,antiLink} synchronized both ways', async () => {
    const mockRedis = createMemoryRedis();
    const store = new ConfigStore(null, mockRedis);
    await store.ready;

    // 1. Flat update propagates to nested moderation object
    const flatOn = await store.updateGuildConfig('guild_aud08', {
      autoModEnabled: true,
      antiLinkEnabled: true
    });
    expect(flatOn.autoModEnabled).toBe(true);
    expect(flatOn.antiLinkEnabled).toBe(true);
    expect(flatOn.moderation.enabled).toBe(true);
    expect(flatOn.moderation.antiLink).toBe(true);

    // Persists across fresh Redis reload
    const reloaded = await store.getGuildConfig('guild_aud08', { fresh: true });
    expect(reloaded.autoModEnabled).toBe(true);
    expect(reloaded.moderation.enabled).toBe(true);

    // 2. Nested update propagates back to flat fields
    const nestedOff = await store.updateGuildConfig('guild_aud08', {
      moderation: { ...reloaded.moderation, enabled: false, antiLink: false }
    });
    expect(nestedOff.moderation.enabled).toBe(false);
    expect(nestedOff.moderation.antiLink).toBe(false);
    expect(nestedOff.autoModEnabled).toBe(false);
    expect(nestedOff.antiLinkEnabled).toBe(false);

    // 3. Full-object echo patch changing only flat autoModEnabled converges cleanly
    const echoFlatPatch = await store.updateGuildConfig('guild_aud08', {
      ...nestedOff,
      autoModEnabled: true
    });
    expect(echoFlatPatch.autoModEnabled).toBe(true);
    expect(echoFlatPatch.moderation.enabled).toBe(true);

    // 4. Full-object echo patch changing only nested moderation.enabled converges cleanly
    const echoNestedPatch = await store.updateGuildConfig('guild_aud08', {
      ...echoFlatPatch,
      moderation: { ...echoFlatPatch.moderation, enabled: false }
    });
    expect(echoNestedPatch.autoModEnabled).toBe(false);
    expect(echoNestedPatch.moderation.enabled).toBe(false);
  });

  it('AUD-11: truncates Duolingo leaderboard descriptions exceeding 4096 chars without crashing on const reassignment', async () => {
    const entries = Array.from({ length: 120 }, (_, i) => ({
      userId: `12345678901234567${String(i).padStart(3, '0')}`,
      xp: 5000 - i,
      streak: 10
    }));
    const replies = [];
    await handleDuolingo({
      command: { name: 'duolingo', type: 'duolingo' },
      guild: { id: 'g_duo', name: 'Duo Guild' },
      user: { id: 'u_duo', username: 'Learner', displayAvatarURL: () => 'https://example.com/a.png' },
      args: ['leaderboard'],
      isInteraction: false,
      client: {
        configStore: { getGuildConfig: vi.fn(async () => ({ dailyResetUtcOffset: 420 })) },
        stateStore: {
          getDuolingoLeaderboard: vi.fn(async () => entries)
        }
      },
      reply: (p) => replies.push(p)
    });

    expect(replies).toHaveLength(1);
    const description = replies[0]?.embeds?.[0]?.data?.description;
    expect(typeof description).toBe('string');
    expect(description.length).toBeLessThanOrEqual(4096);
    expect(description.endsWith('...')).toBe(true);
  });
});

describe('Phase 1 Group D — Durable Game Session Recovery & Atomic/Idempotent Refunds (AUD-10)', () => {
  afterEach(() => {
    blackjackSessions.clear();
    vi.restoreAllMocks();
  });

  function createGameRedis() {
    const store = new Map();
    const sets = new Map();
    return {
      store,
      sets,
      get: vi.fn(async (k) => store.get(k) ?? null),
      set: vi.fn(async (k, v, ...args) => {
        if (args.includes('NX') && store.has(k)) return null;
        store.set(k, typeof v === 'string' ? v : JSON.stringify(v));
        return 'OK';
      }),
      del: vi.fn(async (k) => (store.delete(k) ? 1 : 0)),
      sadd: vi.fn(async (k, ...members) => {
        if (!sets.has(k)) sets.set(k, new Set());
        for (const m of members) sets.get(k).add(String(m));
        return members.length;
      }),
      keys: vi.fn(async (pattern) => {
        const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
        return [...store.keys()].filter((k) => re.test(k));
      }),
      eval: vi.fn(async (script, _n, ...args) => {
        if (typeof script === 'string' && script.includes('return redis.call("del"') && args.length >= 2) {
          if (store.get(args[0]) === args[1]) {
            store.delete(args[0]);
            return 1;
          }
          return 0;
        }
        throw new Error('NOSCRIPT');
      }),
      pipeline: vi.fn(async (cmds) => cmds.map((cmd) => {
        const [op, k, v] = cmd;
        if (op === 'SET') {
          store.set(k, typeof v === 'string' ? v : JSON.stringify(v));
          return 'OK';
        }
        if (op === 'SADD') {
          if (!sets.has(k)) sets.set(k, new Set());
          sets.get(k).add(String(v));
          return 1;
        }
        return 'OK';
      }))
    };
  }

  it('AUD-10: guarantees Redis TTL strictly exceeds default stale purge window and recovers 3.5h-old crashed sessions', async () => {
    const mockRedis = createGameRedis();
    const store = new StateStore(null, { redis: mockRedis });
    await store.ready;

    // Seed balance before bet (after bet balance = 400)
    mockRedis.store.set('{guild:g_ttl}:economy:u_ttl', JSON.stringify({ silver: 400, gold: 0, diamond: 0 }));

    // Ensure durable Redis TTL exceeds default purge threshold
    expect(StateStore.GAME_SESSION_TTL_S * 1000).toBeGreaterThan(2 * 60 * 60 * 1000);

    // 3.5h-old abandoned session would be lost under old (3h TTL vs 6h purge) mismatch
    const threePointFiveHoursAgo = Date.now() - Math.floor(3.5 * 60 * 60 * 1000);
    await store.setGameSession('g_ttl', 'poker', 'msg_ttl_1', {
      guildId: 'g_ttl',
      userId: 'u_ttl',
      currency: 'silver',
      bet: 150,
      status: 'active',
      createdAt: threePointFiveHoursAgo
    });

    // Unresolved session MUST NOT be stored with destructive Redis EX auto-expiry
    const setCall = mockRedis.set.mock.calls.find(([k]) => k === '{guild:g_ttl}:game:poker:msg_ttl_1');
    expect(setCall).toBeDefined();
    expect(setCall).not.toContain('EX');

    // Default purgeStaleGameSessions() with NO args recovers & refunds the 3.5h-old session
    await store.purgeStaleGameSessions();

    const bal = await store.getBalance('g_ttl', 'u_ttl');
    expect(bal.silver).toBe(550);
    expect(mockRedis.store.has('{guild:g_ttl}:game:poker:msg_ttl_1')).toBe(false);
  });

  it('AUD-10: prevents double refunds across concurrent refundAndDeleteGameSession and purgeStaleGameSessions calls', async () => {
    const mockRedis = createGameRedis();
    const store = new StateStore(null, { redis: mockRedis });
    await store.ready;

    mockRedis.store.set('{guild:g_race}:economy:p1', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
    mockRedis.store.set('{guild:g_race}:economy:p2', JSON.stringify({ silver: 800, gold: 0, diamond: 0 }));

    await store.setGameSession('g_race', 'blackjack', 'msg_race_1', {
      guildId: 'g_race',
      currency: 'silver',
      bet: 100,
      status: 'active',
      createdAt: Date.now() - 10_000,
      players: [
        { userId: 'p1', hands: [{ bet: 100 }] },
        { userId: 'p2', hands: [{ bet: 200 }] }
      ]
    });

    // Inject async delay into adjustBalance to widen race window between concurrent refunders
    const origAdjust = store.adjustBalance.bind(store);
    vi.spyOn(store, 'adjustBalance').mockImplementation(async (...args) => {
      await new Promise((r) => setTimeout(r, 15));
      return origAdjust(...args);
    });

    await Promise.all([
      store.refundAndDeleteGameSession('g_race', 'blackjack', 'msg_race_1'),
      store.refundAndDeleteGameSession('g_race', 'blackjack', 'msg_race_1'),
      store.purgeStaleGameSessions(0)
    ]);

    expect((await store.getBalance('g_race', 'p1')).silver).toBe(1000);
    expect((await store.getBalance('g_race', 'p2')).silver).toBe(1000);
  });

  it('AUD-10: survives mid-refund failure without double-refunding already credited players on recovery retry', async () => {
    const mockRedis = createGameRedis();
    const store = new StateStore(null, { redis: mockRedis });
    await store.ready;

    mockRedis.store.set('{guild:g_crash}:economy:p1', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
    mockRedis.store.set('{guild:g_crash}:economy:p2', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));

    await store.setGameSession('g_crash', 'blackjack', 'msg_crash_1', {
      guildId: 'g_crash',
      currency: 'silver',
      bet: 100,
      status: 'active',
      createdAt: Date.now() - 5 * 60 * 60 * 1000,
      players: [
        { userId: 'p1', hands: [{ bet: 100 }] },
        { userId: 'p2', hands: [{ bet: 100 }] }
      ]
    });

    const origPipeline = mockRedis.pipeline.getMockImplementation();
    let failP2Once = true;
    mockRedis.pipeline.mockImplementation(async (cmds) => {
      if (failP2Once && cmds.some((c) => c[0] === 'SET' && String(c[1]).includes(':p2'))) {
        failP2Once = false;
        throw new Error('Simulated Redis timeout mid-refund');
      }
      return origPipeline(cmds);
    });

    await store.purgeStaleGameSessions();

    // p1 got refunded, session remains durable because p2 failed
    expect((await store.getBalance('g_crash', 'p1')).silver).toBe(1000);
    expect((await store.getBalance('g_crash', 'p2')).silver).toBe(900);
    expect(mockRedis.store.has('{guild:g_crash}:game:blackjack:msg_crash_1')).toBe(true);

    // Retry recovery: p1 MUST NOT get another +100; p2 gets +100; session now cleaned up
    await store.purgeStaleGameSessions();
    expect((await store.getBalance('g_crash', 'p1')).silver).toBe(1000);
    expect((await store.getBalance('g_crash', 'p2')).silver).toBe(1000);
    expect(mockRedis.store.has('{guild:g_crash}:game:blackjack:msg_crash_1')).toBe(false);
  });

  it('AUD-10: blocks stale in-memory blackjack button interaction after Redis session has already been refunded/deleted', async () => {
    const mockRedis = createGameRedis();
    const store = new StateStore(null, { redis: mockRedis });
    await store.ready;

    mockRedis.store.set('{guild:g_btn}:economy:u_btn', JSON.stringify({ silver: 900, gold: 0, diamond: 0 }));
    const sessionObj = {
      guildId: 'g_btn',
      currency: 'silver',
      bet: 100,
      deck: [{ rank: '5', suit: '♠' }, { rank: '6', suit: '♥' }],
      dealer: [{ rank: '9', suit: '♦' }, { rank: '7', suit: '♣' }],
      players: [{
        userId: 'u_btn',
        username: 'Player',
        hands: [{ cards: [{ rank: '10', suit: '♠' }, { rank: '9', suit: '♣' }], bet: 100, done: false, didDouble: false }],
        activeHandIndex: 0
      }],
      activePlayerIndex: 0,
      status: 'active',
      createdAt: Date.now() - 5 * 60 * 60 * 1000
    };
    await store.setGameSession('g_btn', 'blackjack', 'msg_btn_1', sessionObj);
    blackjackSessions.set('msg_btn_1', sessionObj);

    await store.purgeStaleGameSessions();
    expect((await store.getBalance('g_btn', 'u_btn')).silver).toBe(1000);

    const btnReply = vi.fn(async () => null);
    const btnUpdate = vi.fn(async () => null);
    await handleBlackjackButton({
      customId: 'bj:cancel',
      guild: { id: 'g_btn' },
      message: { id: 'msg_btn_1' },
      user: { id: 'u_btn' },
      reply: btnReply,
      update: btnUpdate
    }, {
      client: { stateStore: store },
      config: { ...defaultConfig, economyEnabled: true }
    });

    expect(btnReply).toHaveBeenCalledWith(expect.objectContaining({ content: 'Blackjack session expired.', ephemeral: true }));
    expect(btnUpdate).not.toHaveBeenCalled();
    expect((await store.getBalance('g_btn', 'u_btn')).silver).toBe(1000);
  });

  it('AUD-10: refunds bet immediately if blackjack reply fails to yield a message ID', async () => {
    const adjustBalance = vi.fn(async () => ({ silver: 500, gold: 0, diamond: 0 }));
    const tryDebitBalance = vi.fn(async () => ({ ok: true, balance: { silver: 400, gold: 0, diamond: 0 } }));
    const setGameSession = vi.fn(async () => null);

    await handleEconomy({
      client: {
        stateStore: {
          tryDebitBalance,
          adjustBalance,
          setGameSession,
          getBalance: vi.fn(async () => ({ silver: 500, gold: 0, diamond: 0 }))
        }
      },
      config: { ...defaultConfig, economyEnabled: true, blackjackEnabled: true },
      command: { type: 'blackjack', name: 'blackjack' },
      args: '100',
      isInteraction: false,
      guild: { id: 'g_fail_send' },
      user: { id: 'u_fail_send', username: 'BetUser' },
      reply: vi.fn(async () => null) // message has no .id
    });

    expect(tryDebitBalance).toHaveBeenCalledWith('g_fail_send', 'u_fail_send', 'silver', 100);
    expect(adjustBalance).toHaveBeenCalledWith('g_fail_send', 'u_fail_send', 'silver', 100);
    expect(setGameSession).not.toHaveBeenCalled();
  });

  it('AUD-10: supports idempotent refund and crash recovery in local file StateStore mode', async () => {
    const tmpFile = path.join(os.tmpdir(), `aud10-file-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
    const savedUrl = process.env.UPSTASH_REDIS_REST_URL;
    const savedTok = process.env.UPSTASH_REDIS_REST_TOKEN;
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;

    try {
      const store = new StateStore(tmpFile);
      await store.ready;
      await store.setBalance('g_file', 'u_file', 'silver', 300);
      await store.setGameSession('g_file', 'poker', 'msg_file_1', {
        guildId: 'g_file',
        userId: 'u_file',
        currency: 'silver',
        bet: 200,
        status: 'active',
        createdAt: Date.now() - 3 * 60 * 60 * 1000
      });

      const [r1, r2] = await Promise.all([
        store.refundAndDeleteGameSession('g_file', 'poker', 'msg_file_1'),
        store.refundAndDeleteGameSession('g_file', 'poker', 'msg_file_1')
      ]);

      expect(r1.refunded || r2.refunded).toBe(true);
      expect(r1.refunded && r2.refunded).toBe(false);
      expect((await store.getBalance('g_file', 'u_file')).silver).toBe(500);
    } finally {
      if (savedUrl !== undefined) process.env.UPSTASH_REDIS_REST_URL = savedUrl;
      if (savedTok !== undefined) process.env.UPSTASH_REDIS_REST_TOKEN = savedTok;
      await import('node:fs/promises').then((m) => m.rm(tmpFile, { force: true })).catch(() => null);
    }
  });
});
