import { describe, it, expect, vi } from 'vitest';
import { PermissionFlagsBits } from 'discord.js';
import { handleEconomy } from '../src/bot/commands/handlers/economy.js';
import { StateStore } from '../src/stateStore.js';
import { buildSlashCommands } from '../src/bot/slash.js';
import {
  ADJUST_LUA,
  DEBIT_LUA,
  TRANSFER_LUA,
  SET_LUA,
} from '../src/storage/economyLuaScripts.js';

function makeEconomyCtx({ type, args, guildId = '111111111111111111', userId = '222222222222222222', targetId = '333333333333333333', isAdmin = true }) {
  const replies = [];
  const stateStore = {
    transferBalance: vi.fn(async () => ({ ok: true, fromBalance: { silver: 900, gold: 0, diamond: 0 }, toBalance: { silver: 100, gold: 0, diamond: 0 } })),
    adjustBalance: vi.fn(async (_g, _u, currency, amount) => ({ silver: 0, gold: 0, diamond: 0, [currency]: Math.max(0, amount) })),
    setBalance: vi.fn(async (_g, _u, currency, amount) => ({ silver: 0, gold: 0, diamond: 0, [currency]: amount })),
    getBalance: vi.fn(async () => ({ silver: 1000, gold: 0, diamond: 0 })),
  };
  const targetUser = { id: targetId, username: 'Target', bot: false };
  const ctx = {
    client: {
      stateStore,
      users: { fetch: vi.fn(async () => targetUser) },
    },
    config: {
      economyEnabled: true,
      currencySilverName: 'Bạc',
      currencySilverIcon: '🥈',
      currencyGoldName: 'Vàng',
      currencyGoldIcon: '🪙',
      currencyDiamondName: 'Kim cương',
      currencyDiamondIcon: '💎',
      logChannelId: '',
    },
    command: {
      type,
      response: '{target} {amount} {currency}',
    },
    source: {
      id: 'msg_1',
      mentions: { users: new Map() },
      options: {},
    },
    args,
    isInteraction: false,
    guild: {
      id: guildId,
      members: { fetch: vi.fn(async (id) => (id === targetId ? { id: targetId, user: targetUser } : null)) },
      channels: { cache: new Map(), fetch: vi.fn(async () => null) },
    },
    channel: { id: '444444444444444444' },
    user: { id: userId, username: 'Actor' },
    permissions: { has: (flag) => isAdmin && flag === PermissionFlagsBits.ManageGuild },
    reply: async (payload) => replies.push(payload),
  };
  return { ctx, replies, stateStore };
}

describe('H-05: Exclude target snowflake from prefix amount parsing & enforce 10M cap', () => {
  it('parses actual amount instead of raw Discord snowflake ID in !ecoadd and !pay', async () => {
    const eco = makeEconomyCtx({ type: 'ecoadd', args: '333333333333333333 500 silver' });
    await handleEconomy(eco.ctx);
    expect(eco.stateStore.adjustBalance).toHaveBeenCalledWith(
      '111111111111111111',
      '333333333333333333',
      'silver',
      500
    );

    const pay = makeEconomyCtx({ type: 'pay', args: '333333333333333333 100 silver' });
    await handleEconomy(pay.ctx);
    expect(pay.stateStore.transferBalance).toHaveBeenCalledWith(
      '111111111111111111',
      '222222222222222222',
      '333333333333333333',
      'silver',
      100,
      expect.any(Object)
    );
  });

  it('rejects 0 for ecoadd/ecoremove while preserving 0 for ecoset (balance reset)', async () => {
    const addZero = makeEconomyCtx({ type: 'ecoadd', args: '<@333333333333333333> 0 silver' });
    await handleEconomy(addZero.ctx);
    expect(addZero.stateStore.adjustBalance).not.toHaveBeenCalled();

    const remZero = makeEconomyCtx({ type: 'ecoremove', args: '<@333333333333333333> 0 silver' });
    await handleEconomy(remZero.ctx);
    expect(remZero.stateStore.adjustBalance).not.toHaveBeenCalled();

    const setZero = makeEconomyCtx({ type: 'ecoset', args: '<@333333333333333333> 0 silver' });
    await handleEconomy(setZero.ctx);
    expect(setZero.stateStore.setBalance).toHaveBeenCalledWith(
      '111111111111111111',
      '333333333333333333',
      'silver',
      0
    );
  });

  it('rejects amounts above 10_000_000 in prefix handlers and slash schema', async () => {
    const overAdd = makeEconomyCtx({ type: 'ecoadd', args: '<@333333333333333333> 10000001 silver' });
    await handleEconomy(overAdd.ctx);
    expect(overAdd.stateStore.adjustBalance).not.toHaveBeenCalled();

    const overSet = makeEconomyCtx({ type: 'ecoset', args: '<@333333333333333333> 10000001 silver' });
    await handleEconomy(overSet.ctx);
    expect(overSet.stateStore.setBalance).not.toHaveBeenCalled();

    const overPay = makeEconomyCtx({ type: 'pay', args: '<@333333333333333333> 10000001 silver' });
    await handleEconomy(overPay.ctx);
    expect(overPay.stateStore.transferBalance).not.toHaveBeenCalled();

    const built = buildSlashCommands({
      commands: [
        { name: 'eco-add', type: 'ecoadd', enabled: true, description: 'Add' },
        { name: 'eco-set', type: 'ecoset', enabled: true, description: 'Set' },
        { name: 'pay', type: 'pay', enabled: true, description: 'Pay' },
      ],
    });
    const addAmt = built.find((c) => c.name === 'eco-add').options.find((o) => o.name === 'amount');
    const setAmt = built.find((c) => c.name === 'eco-set').options.find((o) => o.name === 'amount');
    const payAmt = built.find((c) => c.name === 'pay').options.find((o) => o.name === 'amount');
    expect(addAmt.minValue).toBe(1);
    expect(addAmt.maxValue).toBe(10_000_000);
    expect(setAmt.minValue).toBe(0);
    expect(setAmt.maxValue).toBe(10_000_000);
    expect(payAmt.maxValue).toBe(10_000_000);
  });

  it('enforces 10_000_000 cap and currency allowlist inside StateStore and Lua scripts', async () => {
    for (const script of [DEBIT_LUA, ADJUST_LUA, TRANSFER_LUA, SET_LUA]) {
      expect(script).toContain('10000000');
      expect(script).toContain('silver');
      expect(script).toContain('gold');
      expect(script).toContain('diamond');
    }

    const mockRedis = {
      get: vi.fn(async () => null),
      set: vi.fn(async () => 'OK'),
      sadd: vi.fn(async () => 1),
      eval: vi.fn(async () => JSON.stringify({ ok: false, error: 'INVALID_AMOUNT' })),
    };
    const store = new StateStore(null, { redis: mockRedis });
    await store.ready;

    await expect(store.adjustBalance('g1', 'u1', 'silver', 10_000_001)).rejects.toThrow(/INVALID_AMOUNT|10_000_000|10,000,000/i);
    await expect(store.setBalance('g1', 'u1', 'silver', 10_000_001)).rejects.toThrow(/INVALID_AMOUNT|10_000_000|10,000,000/i);
    const debOver = await store.tryDebitBalance('g1', 'u1', 'silver', 10_000_001);
    expect(debOver.ok).toBe(false);
    const trOver = await store.transferBalance('g1', 'u1', 'u2', 'silver', 10_000_001);
    expect(trOver.ok).toBe(false);
    expect(trOver.error).toBe('INVALID_AMOUNT');
  });
});
