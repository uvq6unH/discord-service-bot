import { describe, it, expect, vi, afterEach } from 'vitest';
import { defaultConfig } from '../src/configDefaults.js';
import { runBuiltInCommand } from '../src/bot/commands/index.js';
import {
  blackjackSessions,
  pokerSessions,
  expireSession,
  buildBlackjackPayload,
  buildPokerPayload,
  buildCoinflipPayload,
  buildDicePayload,
  buildSlotsPayload,
} from '../src/bot/games.js';

function makeMockInteraction({ id = 'int_1', commandName = 'poker', bet = 10, currency = 'silver', side = 'heads', prediction = 'high' } = {}) {
  const reply = vi.fn(async (payload) => ({ id: `msg_${id}`, ...payload }));
  const followUp = vi.fn(async (payload) => ({ id: `fu_${id}`, ...payload }));
  const editReply = vi.fn(async (payload) => ({ id: `er_${id}`, ...payload }));
  const fetchReply = vi.fn(async () => ({ id: `msg_${id}` }));
  const deferReply = vi.fn(async () => {
    source.deferred = true;
  });
  const source = {
    id,
    commandName,
    isChatInputCommand: () => true,
    deferred: false,
    replied: false,
    guild: { id: 'g_ui', name: 'UI Test Server' },
    channel: { id: 'ch_ui', permissionsFor: () => null },
    user: { id: 'u_ui', username: 'Tester', tag: 'Tester#0001' },
    member: { id: 'u_ui', roles: { cache: new Map() }, permissions: { has: () => true } },
    memberPermissions: { has: () => true },
    options: {
      getInteger: (name) => (name === 'bet' ? bet : null),
      getString: (name) => {
        if (name === 'currency') return currency;
        if (name === 'side') return side;
        if (name === 'prediction') return prediction;
        return null;
      },
      getUser: () => null,
      getSubcommand: () => null,
    },
    deferReply,
    reply: vi.fn(async (payload) => {
      source.replied = true;
      return reply(payload);
    }),
    followUp,
    editReply: vi.fn(async (payload) => {
      source.replied = true;
      return editReply(payload);
    }),
    fetchReply,
  };
  return { source, deferReply, reply, followUp, editReply, fetchReply };
}

function makeMockClient(initialBalance = 500) {
  let bal = { silver: initialBalance, gold: 0, diamond: 0 };
  const stateStore = {
    getBalance: vi.fn(async () => ({ ...bal })),
    tryDebitBalance: vi.fn(async (_g, _u, cur, amt) => {
      if ((bal[cur] ?? 0) < amt) return { ok: false, balance: { ...bal } };
      bal = { ...bal, [cur]: bal[cur] - amt };
      return { ok: true, balance: { ...bal } };
    }),
    adjustBalance: vi.fn(async (_g, _u, cur, amt) => {
      bal = { ...bal, [cur]: (bal[cur] ?? 0) + amt };
      return { ...bal };
    }),
    setGameSession: vi.fn(async () => {}),
    deleteGameSession: vi.fn(async () => {}),
    recordTelemetryEvent: vi.fn(async () => {}),
  };
  return { stateStore, ws: { ping: 42 } };
}

const baseConfig = () => ({
  ...structuredClone(defaultConfig),
  economyEnabled: true,
  blackjackEnabled: true,
  pokerEnabled: true,
  coinflipEnabled: true,
  diceEnabled: true,
  slotsEnabled: true,
  blackjackMinBet: 10,
  blackjackMaxBet: 1000,
  pokerMinBet: 10,
  pokerMaxBet: 1000,
  coinflipMinBet: 10,
  coinflipMaxBet: 1000,
  diceMinBet: 10,
  diceMaxBet: 1000,
  slotsMinBet: 10,
  slotsMaxBet: 1000,
  commands: defaultConfig.economy.commands.map((c) => ({ ...c, enabled: true })),
});

afterEach(() => {
  for (const id of [...blackjackSessions.keys()]) expireSession(blackjackSessions, id);
  for (const id of [...pokerSessions.keys()]) expireSession(pokerSessions, id);
});

describe('Casino game duplicate-reply fix & redesigned Embed UI', () => {
  it.each(['poker', 'blackjack', 'coinflip', 'dice', 'slots'])(
    'sends exactly one reply and zero fallback followUp messages for /%s (valid & invalid bet)',
    async (gameType) => {
      const config = baseConfig();
      const command = { type: gameType, name: gameType, response: gameType === 'poker' ? 'Poker' : gameType };

      // Valid bet path
      const valid = makeMockInteraction({ id: `ok_${gameType}`, commandName: gameType, bet: 10 });
      await runBuiltInCommand({
        client: makeMockClient(500),
        config,
        command,
        source: valid.source,
        args: '',
      });
      expect(valid.reply.mock.calls.length + valid.editReply.mock.calls.length).toBe(1);
      expect(valid.followUp).not.toHaveBeenCalled();

      // Invalid bet path (too low)
      const invalid = makeMockInteraction({ id: `bad_${gameType}`, commandName: gameType, bet: 1 });
      await runBuiltInCommand({
        client: makeMockClient(500),
        config,
        command,
        source: invalid.source,
        args: '',
      });
      expect(invalid.reply.mock.calls.length + invalid.editReply.mock.calls.length).toBe(1);
      expect(invalid.followUp).not.toHaveBeenCalled();
    }
  );

  it('renders redesigned Video Poker embeds and card-labeled buttons without vp:cancel', () => {
    const config = baseConfig();
    const hand = [
      { rank: '10', suit: '♠' },
      { rank: 'J', suit: '♠' },
      { rank: 'Q', suit: '♠' },
      { rank: 'K', suit: '♠' },
      { rank: 'A', suit: '♠' },
    ];

    const active = buildPokerPayload(config, {
      userId: 'u_1',
      currency: 'silver',
      bet: 50,
      hand,
      held: new Set([0, 4]),
      status: 'active',
    });
    const activeEmbed = active.embeds[0].toJSON();
    expect(activeEmbed.title).toBe('🃏 VIDEO POKER • ĐANG CHƠI');
    expect(activeEmbed.color).toBe(0xF59E0B);
    expect(activeEmbed.description).toContain('① ♠️`10`🔒');
    const holdBtns = active.components[0].components.map((b) => b.data);
    expect(holdBtns[0].custom_id).toBe('vp:hold:u_1:0');
    expect(holdBtns[0].label).toBe('🔒 10♠');
    expect(holdBtns[1].label).toBe('2 • J♠');
    const allIds = active.components.flatMap((r) => r.components.map((b) => b.data.custom_id));
    expect(allIds).toContain('vp:draw:u_1');
    expect(allIds.some((id) => id.startsWith('vp:cancel'))).toBe(false);

    const jackpot = buildPokerPayload(config, {
      userId: 'u_1',
      currency: 'silver',
      bet: 50,
      hand,
      held: new Set([0, 1, 2, 3, 4]),
      status: 'settled_win',
      payout: 12500,
      finalBalance: 12950,
    });
    const jpEmbed = jackpot.embeds[0].toJSON();
    expect(jpEmbed.title).toBe('👑 VIDEO POKER • JACKPOT!');
    expect(jpEmbed.color).toBe(0xFACC15);
    expect(jackpot.components).toEqual([]);
  });

  it('renders redesigned Blackjack embeds with hidden/revealed dealer card and Vietnamese buttons', () => {
    const config = baseConfig();
    const baseSession = {
      currency: 'silver',
      bet: 100,
      dealer: [{ rank: 'A', suit: '♠' }, { rank: '9', suit: '♥' }],
      players: [{
        userId: 'u_1',
        balanceAfterReserved: 200,
        activeHandIndex: 0,
        finalBalance: 400,
        hands: [{ cards: [{ rank: '8', suit: '♦' }, { rank: '8', suit: '♣' }], bet: 100, done: false, didDouble: false }],
      }],
      activePlayerIndex: 0,
      status: 'active',
    };

    const active = buildBlackjackPayload(config, baseSession);
    const activeEmbed = active.embeds[0].toJSON();
    expect(activeEmbed.title).toContain('BLACKJACK • BÀN CƯỢC (1/6)');
    expect(activeEmbed.fields[0].value).toContain('🎴`?`');
    const btnMap = Object.fromEntries(active.components.flatMap((r) => r.components.map((b) => [b.data.custom_id, b.data.label])));
    expect(btnMap['bj:join']).toBe('➕ Vào bàn');
    expect(btnMap['bj:hit']).toBe('🃏 Rút bài');
    expect(btnMap['bj:stand']).toBe('✋ Dừng');
    expect(btnMap['bj:double']).toBe('⚡ Gấp đôi (x2)');
    expect(btnMap['bj:split']).toBe('✂️ Tách bài');
    expect(btnMap['bj:surrender']).toBe('🏳️ Đầu hàng (50%)');

    const finished = buildBlackjackPayload(config, {
      ...baseSession,
      status: 'settled_win',
      totalPayout: 200,
      players: [{
        ...baseSession.players[0],
        hands: [{ ...baseSession.players[0].hands[0], outcome: 'win', payout: 200 }],
      }],
    });
    const finEmbed = finished.embeds[0].toJSON();
    expect(finEmbed.title).toBe('♠️ BLACKJACK • KẾT QUẢ VÁN ĐẤU');
    expect(finEmbed.color).toBe(0x22C55E);
    expect(finEmbed.fields[0].value).not.toContain('🎴`?`');
    expect(finEmbed.fields.some((f) => f.name === '💳 Số dư sau ván')).toBe(true);
    expect(finished.components).toEqual([]);
  });

  it('renders redesigned Coinflip, Dice, and Slots embeds with rich emoji visuals and payouts', () => {
    const config = baseConfig();

    const coinWin = buildCoinflipPayload(config, {
      currency: 'silver',
      bet: 25,
      game: { choice: 'tails', result: 'tails', outcome: 'win' },
      balanceAfter: 525,
    }).embeds[0].toJSON();
    expect(coinWin.title).toBe('🪙 TUNG ĐỒNG XU • THẮNG CƯỢC!');
    expect(coinWin.description).toContain('Mặt Ngửa (Tails)');
    expect(coinWin.color).toBe(0x22C55E);

    const diceExact = buildDicePayload(config, {
      currency: 'silver',
      bet: 20,
      game: { target: 'Số 6', roll: 6, outcome: 'win', multiplier: 6 },
      balanceAfter: 600,
    }).embeds[0].toJSON();
    expect(diceExact.title).toBe('👑 XÚC XẮC • TRÚNG ĐÚNG SỐ (6x)!');
    expect(diceExact.description).toContain('⚅');
    expect(diceExact.color).toBe(0xFACC15);

    const slotsJp = buildSlotsPayload(config, {
      currency: 'silver',
      bet: 10,
      game: { reels: ['7', '7', '7'], multiplier: 20, outcome: 'win' },
      balanceAfter: 690,
    }).embeds[0].toJSON();
    expect(slotsJp.title).toBe('👑 SLOTS • JACKPOT 7-7-7 (20x)!!');
    expect(slotsJp.description).toContain('7️⃣  ┃  7️⃣  ┃  7️⃣');
    expect(slotsJp.color).toBe(0xFACC15);
  });
});
