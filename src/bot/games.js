import crypto from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder
} from 'discord.js';
import { createMutexPool } from '../asyncMutex.js';

const gameSessionMutex = createMutexPool();

export const CURRENCIES = ['silver', 'gold', 'diamond'];
export const GAME_CURRENCY = 'silver';
export const blackjackSessions = new Map();
export const pokerSessions = new Map();
export const GAME_SESSION_TTL_MS = 2 * 60 * 60 * 1000;

export function normalizeCurrency(value) {
  const input = String(value ?? '').trim().toLowerCase();
  if (['silver', 'bac', 'bạc'].includes(input)) return 'silver';
  if (['gold', 'vang', 'vàng'].includes(input)) return 'gold';
  if (['diamond', 'kimcuong', 'kim-cuong', 'kim cương'].includes(input)) return 'diamond';
  return 'silver';
}

export function isCurrencyToken(value) {
  const input = String(value ?? '').trim().toLowerCase();
  return ['silver', 'bac', 'bạc', 'gold', 'vang', 'vàng', 'diamond', 'kimcuong', 'kim-cuong', 'kim cương'].includes(input);
}

export function currencyMeta(config, currency) {
  const meta = {
    silver: { name: config.currencySilverName, icon: config.currencySilverIcon },
    gold: { name: config.currencyGoldName, icon: config.currencyGoldIcon },
    diamond: { name: config.currencyDiamondName, icon: config.currencyDiamondIcon }
  }[currency] ?? { name: 'Bạc', icon: '🥈' };
  return { name: meta.name || currency, icon: meta.icon || '' };
}

export function formatCurrency(config, currency, amount) {
  const meta = currencyMeta(config, currency);
  return `${meta.icon} ${amount.toLocaleString('vi-VN')} ${meta.name}`.trim();
}

export function parseBet(value) {
  const amount = Number.parseInt(value, 10);
  return Number.isFinite(amount) ? amount : 0;
}

export const MAX_BLACKJACK_PLAYERS = 6;

export function createShoe(decks = 6) {
  const suits = ['♠', '♥', '♦', '♣'];
  const ranks = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  const shoe = [];
  const deckCount = Math.max(1, Math.floor(Number(decks) || 6));
  for (let d = 0; d < deckCount; d++) {
    for (const suit of suits) {
      for (const rank of ranks) shoe.push({ rank, suit });
    }
  }
  for (let i = shoe.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [shoe[i], shoe[j]] = [shoe[j], shoe[i]];
  }
  return shoe;
}

export function drawCard(sessionOrDeck) {
  const deck = Array.isArray(sessionOrDeck) ? sessionOrDeck : sessionOrDeck?.deck;
  if (!Array.isArray(deck)) return createShoe(6).pop();
  if (deck.length === 0) {
    deck.push(...createShoe(6));
  }
  return deck.pop();
}

export function createDeck() {
  return createShoe(1);
}

export function handValue(hand) {
  let total = 0;
  let aces = 0;
  for (const card of hand) {
    if (card.rank === 'A') {
      aces += 1;
      total += 11;
    } else if (['J', 'Q', 'K'].includes(card.rank)) {
      total += 10;
    } else {
      total += Number(card.rank);
    }
  }
  while (total > 21 && aces > 0) {
    total -= 10;
    aces -= 1;
  }
  return total;
}

function formatHand(hand) {
  return hand.map((card) => `${card.rank}${card.suit}`).join(' ');
}

export function playCoinflip(choice) {
  const normalizedChoice = ['tails', 'tail', 't', 'ngua'].includes(String(choice ?? '').toLowerCase()) ? 'tails' : 'heads';
  const result = Math.random() < 0.5 ? 'heads' : 'tails';
  return { choice: normalizedChoice, result, outcome: normalizedChoice === result ? 'win' : 'lose' };
}

export function playDice(target) {
  const roll = Math.floor(Math.random() * 6) + 1;
  const input = String(target ?? '').trim().toLowerCase();
  
  let isWin = false;
  let multiplier = 0;
  let displayChoice = input;

  if (['odd', 'le', 'lẻ'].includes(input)) {
    isWin = roll % 2 !== 0;
    multiplier = 2;
    displayChoice = 'Lẻ';
  } else if (['even', 'chan', 'chẵn'].includes(input)) {
    isWin = roll % 2 === 0;
    multiplier = 2;
    displayChoice = 'Chẵn';
  } else if (['high', 'tai', 'tài'].includes(input)) {
    isWin = roll >= 4;
    multiplier = 2;
    displayChoice = 'Tài';
  } else if (['low', 'xiu', 'xỉu'].includes(input)) {
    isWin = roll <= 3;
    multiplier = 2;
    displayChoice = 'Xỉu';
  } else {
    const num = Number.parseInt(input, 10);
    const validNum = Number.isInteger(num) && num >= 1 && num <= 6 ? num : 1;
    isWin = roll === validNum;
    multiplier = 6;
    displayChoice = `Số ${validNum}`;
  }

  return {
    target: displayChoice,
    roll,
    outcome: isWin ? 'win' : 'lose',
    multiplier
  };
}

export function playSlots() {
  const symbols = ['7', 'BAR', 'Cherry', 'Bell', 'Gem'];
  const reels = Array.from({ length: 3 }, () => symbols[Math.floor(Math.random() * symbols.length)]);
  const unique = new Set(reels);
  let multiplier = 0;
  if (unique.size === 1) {
    multiplier = reels[0] === '7' ? 20 : 8;
  } else if (unique.size === 2) {
    multiplier = 1.5;
  }
  return { reels, multiplier, outcome: multiplier > 0 ? 'win' : 'lose' };
}

function getGameBetLimits(config, game) {
  return {
    min: config[`${game}MinBet`] ?? config.blackjackMinBet,
    max: config[`${game}MaxBet`] ?? config.blackjackMaxBet
  };
}

export function parseBetCommand({ isInteraction, source, args, defaultCurrencyIndex = 1 }) {
  const parts = String(args ?? '').trim().split(/\s+/).filter(Boolean);
  const rawCurrency = isInteraction
    ? source.options?.getString?.('currency')
    : parts[defaultCurrencyIndex];
  const currency = rawCurrency && isCurrencyToken(rawCurrency)
    ? normalizeCurrency(rawCurrency)
    : GAME_CURRENCY;
  return {
    parts,
    bet: isInteraction ? source.options.getInteger('bet') : parseBet(parts[0]),
    currency
  };
}

export async function validateGameBet({ client, guildId, userId, config, currency, bet, game, disabledMessage, reply, isInteraction }) {
  if (!config.economyEnabled || config[`${game}Enabled`] === false) {
    await reply(isInteraction ? { content: disabledMessage, ephemeral: true } : disabledMessage);
    return null;
  }

  const limits = getGameBetLimits(config, game);
  if (!Number.isInteger(bet) || bet < limits.min || bet > limits.max) {
    const message = `Bet must be between ${limits.min} and ${limits.max}.`;
    await reply(isInteraction ? { content: message, ephemeral: true } : message);
    return null;
  }

  const debit = await client.stateStore.tryDebitBalance(guildId, userId, currency, bet);
  if (!debit.ok) {
    const message = `Not enough ${currencyMeta(config, currency).name}.`;
    await reply(isInteraction ? { content: message, ephemeral: true } : message);
    return null;
  }

  return debit.balance;
}

export async function expireSessionWithRefund(client, type, map, id) {
  const session = map.get(id);
  if (!session) return;
  if (session.timeout) clearTimeout(session.timeout);
  map.delete(id);

  if (session.status !== 'active') return;

  try {
    const result = await client.stateStore.refundAndDeleteGameSession(session.guildId, type, id);
    console.log(`[game] Expired ${type} session ${id}${result.refunded ? ' and refunded bet(s)' : ''}`);
  } catch (err) {
    console.error(`[game] Failed to refund expired ${type} session ${id}:`, err.message);
  }
}

export function expireSession(map, id) {
  const session = map.get(id);
  if (session?.timeout) clearTimeout(session.timeout);
  map.delete(id);
}

export async function deletePersistedSession(client, type, session, messageId) {
  if (!session?.guildId) return;
  await client.stateStore.deleteGameSession(session.guildId, type, messageId).catch(() => null);
}

function revivePokerSession(session) {
  if (session && !(session.held instanceof Set)) {
    session.held = new Set(session.held ?? []);
  }
  return session;
}

export function serializeSession(session) {
  const copy = { ...session };
  delete copy.timeout;
  if (copy.held instanceof Set) {
    copy.held = [...copy.held];
  }
  return copy;
}

export async function persistGameSession(client, type, messageId, session) {
  await client.stateStore.setGameSession(session.guildId, type, messageId, serializeSession(session));
}

export function withGameSessionLock(client, gameType, guildId, messageId, fn) {
  if (client?.stateStore?.withGameSessionLock) {
    return client.stateStore.withGameSessionLock(guildId, gameType, messageId, fn);
  }
  return gameSessionMutex(`${gameType}:${guildId}:${messageId}`, fn);
}

export async function getGameSession(client, type, map, guildId, messageId, options = {}) {
  let session = map.get(messageId);
  if (session && session.guildId !== guildId) return null;

  // Verify against durable StateStore whenever available so purged/refunded sessions
  // cannot be replayed from stale in-memory state.
  if (typeof client?.stateStore?.getGameSession === 'function') {
    const persisted = await client.stateStore.getGameSession(guildId, type, messageId);
    if (!persisted || persisted.status !== 'active') {
      if (session?.timeout) clearTimeout(session.timeout);
      map.delete(messageId);
      return null;
    }
    if (remainingSessionTtl(persisted) <= 0) {
      if (session?.timeout) clearTimeout(session.timeout);
      map.delete(messageId);
      if (typeof client.stateStore.refundAndDeleteGameSession === 'function') {
        await client.stateStore.refundAndDeleteGameSession(guildId, type, messageId, {
          lockHeld: Boolean(options.lockHeld)
        }).catch(() => null);
      }
      return null;
    }
    if (!session) {
      session = type === 'poker' ? revivePokerSession(persisted) : persisted;
      session.timeout = scheduleSessionExpiry(client, type, map, messageId, session);
      map.set(messageId, session);
    }
    return session;
  }

  return session ?? null;
}

function remainingSessionTtl(session) {
  const createdAt = Number(session?.createdAt);
  if (!Number.isFinite(createdAt) || createdAt <= 0) return GAME_SESSION_TTL_MS;
  return Math.max(0, createdAt + GAME_SESSION_TTL_MS - Date.now());
}

export function scheduleSessionExpiry(client, type, map, id, session = map.get(id)) {
  return setTimeout(() => expireSessionWithRefund(client, type, map, id), remainingSessionTtl(session));
}

export function refreshSessionExpiry(client, type, map, id) {
  const session = map.get(id);
  if (!session) return;
  if (session.timeout) clearTimeout(session.timeout);
  session.timeout = scheduleSessionExpiry(client, type, map, id, session);
}

export function isPair(hand) {
  return hand.length === 2 && hand[0].rank === hand[1].rank;
}

function isNaturalBlackjack(hand) {
  return hand.length === 2 && handValue(hand) === 21;
}

export function createBlackjackPlayer(user, bet, deck, balanceAfterReserved) {
  return {
    userId: user.id,
    username: user.username,
    hands: [{ cards: [drawCard(deck), drawCard(deck)], bet, done: false, didDouble: false }],
    activeHandIndex: 0,
    balanceAfterReserved
  };
}

function blackjackHands(session) {
  return session.players.flatMap((player) => player.hands.map((handState) => ({ player, handState })));
}

export function activeBlackjackPlayer(session) {
  return session.players[session.activePlayerIndex];
}

export function activeBlackjackHand(session) {
  const player = activeBlackjackPlayer(session);
  return player?.hands[player.activeHandIndex];
}

export function drawToBlackjackHand(session, handState) {
  handState.cards.push(drawCard(session));
  if (handValue(handState.cards) >= 21) {
    handState.done = true;
  }
}

export function advanceBlackjackHand(session) {
  while (session.activePlayerIndex < session.players.length) {
    const player = activeBlackjackPlayer(session);
    while (player.activeHandIndex < player.hands.length && player.hands[player.activeHandIndex].done) {
      player.activeHandIndex += 1;
    }
    if (player.activeHandIndex < player.hands.length) return;
    session.activePlayerIndex += 1;
  }
}

function settleBlackjackSession(client, session) {
  while (shouldDealerHit(session)) {
    session.dealer.push(drawCard(session));
  }

  const dealerValue = handValue(session.dealer);
  let totalPayout = 0;
  const results = [];
  for (const { player, handState } of blackjackHands(session)) {
    if (handState.outcome === 'surrender' || handState.outcome === 'canceled') {
      // Surrender refunds 50% of the original bet (only permitted on initial 2-card hand)
      handState.outcome = 'surrender';
      handState.payout = Math.floor((handState.bet ?? 0) * 0.5);
      totalPayout += handState.payout;
      results.push(`${player.username}: ${formatHand(handState.cards)} - surrendered (50% refunded)`);
      continue;
    }
    const playerValue = handValue(handState.cards);
    let outcome = 'lose';
    let payout = 0;
    if (playerValue > 21) {
      outcome = 'bust';
    } else if (isNaturalBlackjack(handState.cards) && player.hands.length === 1 && !isNaturalBlackjack(session.dealer)) {
      outcome = 'blackjack';
      payout = Math.floor(handState.bet * 2.5);
    } else if (dealerValue > 21 || playerValue > dealerValue) {
      outcome = 'win';
      payout = handState.bet * 2;
    } else if (playerValue === dealerValue) {
      outcome = 'push';
      payout = handState.bet;
    }
    handState.outcome = outcome;
    handState.payout = payout;
    totalPayout += payout;
    results.push(`${player.username}: ${formatHand(handState.cards)} (${playerValue}) - ${outcome}`);
  }

  session.status = 'finished';
  return { totalPayout, results };
}

// Standard casino dealer rules (Stand on all 17s).
function shouldDealerHit(session) {
  const dealerValue = handValue(session.dealer);
  return dealerValue < 17;
}

const SUIT_EMOJI = { '♠': '♠️', '♥': '♥️', '♦': '♦️', '♣': '♣️' };
const SLOT_EMOJI = { '7': '7️⃣', BAR: '🎰', Cherry: '🍒', Bell: '🔔', Gem: '💎' };
const DICE_FACE = { 1: '⚀', 2: '⚁', 3: '⚂', 4: '⚃', 5: '⚄', 6: '⚅' };
const SLOT_NUMBERS = ['①', '②', '③', '④', '⑤'];

const BLACKJACK_OUTCOME_LABELS = {
  blackjack: '🌟 Blackjack (2.5x)',
  win: '✅ Thắng (2x)',
  push: '🤝 Hòa (hoàn cược)',
  bust: '💥 Quắc (>21)',
  lose: '❌ Thua',
  surrender: '🏳️ Đầu hàng (50%)',
  canceled: '🚫 Đã hủy'
};

const POKER_HAND_LABELS = {
  'Royal flush': '👑 Thùng Phá Sảnh Hoàng Gia (Royal Flush)',
  'Straight flush': '💎 Thùng Phá Sảnh (Straight Flush)',
  'Four of a kind': '🔥 Tứ Quý (Four of a Kind)',
  'Full house': '🏠 Cù Lũ (Full House)',
  Flush: '♠️ Thùng (Flush)',
  Straight: '📈 Sảnh (Straight)',
  'Three of a kind': '🎯 Sám Cô (Three of a Kind)',
  'Two pair': '✌️ Hai Đôi (Two Pair)',
  'Jacks or better': '🃏 Đôi J Trở Lên (Jacks+)',
  'No win': '❌ Không trúng bài'
};

const COIN_SIDE_LABELS = {
  heads: '👑 Mặt Sấp (Heads)',
  tails: '🦅 Mặt Ngửa (Tails)'
};

function formatCardBadge(card) {
  return `${SUIT_EMOJI[card.suit] ?? card.suit}\`${card.rank}\``;
}

function formatHandVisual(hand) {
  return hand.map(formatCardBadge).join('  ');
}

function visibleDealerHandVisual(session, reveal = false) {
  return reveal ? formatHandVisual(session.dealer) : `${formatCardBadge(session.dealer[0])}  🎴\`?\``;
}

export function buildBlackjackPayload(config, session) {
  const finished = session.status !== 'active';
  const activePlayer = activeBlackjackPlayer(session);
  const meta = currencyMeta(config, session.currency);

  const playerLines = session.players.flatMap((player, playerIndex) =>
    player.hands.map((handState, handIndex) => {
      const isTurn = !finished && playerIndex === session.activePlayerIndex && handIndex === player.activeHandIndex;
      const marker = isTurn ? '▶️' : '▫️';
      const handLabel = player.hands.length > 1 ? ` • Tay #${handIndex + 1}` : '';
      const outcomeLabel = handState.outcome ? ` — ${BLACKJACK_OUTCOME_LABELS[handState.outcome] ?? handState.outcome}` : '';
      return `${marker} <@${player.userId}>${handLabel}: ${formatHandVisual(handState.cards)}  •  \`${handValue(handState.cards)} điểm\`  •  Cược \`${handState.bet.toLocaleString('vi-VN')}\`${outcomeLabel}`;
    })
  );

  const totalBet = session.players.reduce(
    (sum, p) => sum + p.hands.reduce((hs, h) => hs + (h.bet ?? 0), 0),
    0
  );
  const totalPayout = session.totalPayout ?? 0;
  const color = finished
    ? (totalPayout > totalBet ? 0x22C55E : (totalPayout > 0 ? 0x3B82F6 : 0xEF4444))
    : 0x10B981;

  const active = activeBlackjackHand(session);
  const canAct = !finished && active;
  const canDouble = canAct && active.cards.length === 2 && !active.didDouble && activePlayer.balanceAfterReserved >= active.bet;
  const canSplit = canAct && activePlayer.hands.length < 2 && isPair(active.cards) && activePlayer.balanceAfterReserved >= active.bet;
  const canSurrender = canAct && activePlayer.hands.length === 1 && active.cards.length === 2 && !active.didDouble;
  const tableFull = session.players.length >= MAX_BLACKJACK_PLAYERS;

  const embed = new EmbedBuilder()
    .setTitle(finished ? '♠️ BLACKJACK • KẾT QUẢ VÁN ĐẤU' : `♠️ BLACKJACK • BÀN CƯỢC (${session.players.length}/${MAX_BLACKJACK_PLAYERS})`)
    .setDescription(
      finished
        ? `> 🏁 **Ván đấu kết thúc!** Tổng trả thưởng: **${formatCurrency(config, session.currency, totalPayout)}**`
        : `> 🎯 **Lượt hiện tại:** ${activePlayer ? `<@${activePlayer.userId}>` : 'Nhà cái'}`
    )
    .addFields(
      {
        name: '🎩 Nhà cái (Dealer)',
        value: `${visibleDealerHandVisual(session, finished)}  •  Điểm: **\`${finished ? handValue(session.dealer) : '?'}\`**`,
        inline: false
      },
      {
        name: '👥 Người chơi',
        value: playerLines.join('\n') || 'Chưa có người chơi.',
        inline: false
      },
      {
        name: '💰 Cược bàn',
        value: formatCurrency(config, session.currency, session.bet),
        inline: true
      },
      {
        name: '🪙 Loại tiền',
        value: `${meta.icon} ${meta.name}`.trim(),
        inline: true
      }
    )
    .setColor(color)
    .setFooter({ text: `Tối đa ${MAX_BLACKJACK_PLAYERS} người/bàn • Nhà cái dừng ở 17+ • Đầu hàng (50%) chỉ áp dụng với 2 lá đầu.` })
    .setTimestamp();

  if (finished) {
    embed.addFields({
      name: '💳 Số dư sau ván',
      value: session.players.map((p) => `<@${p.userId}>: **${formatCurrency(config, session.currency, p.finalBalance ?? 0)}**`).join('\n'),
      inline: false
    });
  }

  const components = canAct
    ? [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('bj:join').setLabel('➕ Vào bàn').setStyle(ButtonStyle.Success).setDisabled(tableFull),
        new ButtonBuilder().setCustomId('bj:hit').setLabel('🃏 Rút bài').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId('bj:stand').setLabel('✋ Dừng').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('bj:double').setLabel('⚡ Gấp đôi (x2)').setStyle(ButtonStyle.Success).setDisabled(!canDouble),
        new ButtonBuilder().setCustomId('bj:split').setLabel('✂️ Tách bài').setStyle(ButtonStyle.Success).setDisabled(!canSplit)
      ),
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('bj:surrender').setLabel('🏳️ Đầu hàng (50%)').setStyle(ButtonStyle.Danger).setDisabled(!canSurrender)
      )
    ]
    : [];

  return { embeds: [embed], components };
}

export async function finishBlackjackSession(client, session, config) {
  const result = settleBlackjackSession(client, session);
  session.totalPayout = result.totalPayout;
  const msgId = session.messageId;
  const allCanceled = session.players.every((p) => p.hands.every((h) => h.outcome === 'surrender' || h.outcome === 'canceled'));
  const terminalState = allCanceled ? 'SETTLED_CANCELLED' : (result.totalPayout > 0 ? 'SETTLED_WIN' : 'SETTLED_LOSS');
  const statusMap = {
    SETTLED_WIN: 'settled_win',
    SETTLED_LOSS: 'settled_loss',
    SETTLED_CANCELLED: 'settled_cancelled'
  };
  const outcomes = session.players.map((p) => ({
    userId: p.userId,
    payout: p.hands.reduce((sum, handState) => sum + (handState.payout ?? 0), 0)
  }));

  if (result.totalPayout > 0) {
    if (msgId && typeof client?.stateStore?.markGameSessionSettlement === 'function') {
      await client.stateStore.markGameSessionSettlement(session.guildId, 'blackjack', msgId, 'SETTLEMENT_PENDING', {
        lockHeld: true,
        outcomes,
        totalPayout: result.totalPayout
      });
    }
    for (const player of session.players) {
      const playerPayout = player.hands.reduce((sum, handState) => sum + (handState.payout ?? 0), 0);
      let next;
      if (playerPayout > 0) {
        if (msgId && typeof client?.stateStore?.applyGameSettlementAtomic === 'function') {
          const settled = await client.stateStore.applyGameSettlementAtomic(
            session.guildId,
            'blackjack',
            msgId,
            player.userId,
            session.currency,
            playerPayout
          );
          next = settled?.user ?? await client.stateStore.getBalance(session.guildId, player.userId);
        } else {
          next = await client.stateStore.adjustBalance(session.guildId, player.userId, session.currency, playerPayout);
        }
      } else {
        next = await client.stateStore.getBalance(session.guildId, player.userId);
      }
      player.finalBalance = next[session.currency] ?? 0;
    }
    session.status = statusMap[terminalState];
    session.settlementState = terminalState;
    if (msgId && typeof client?.stateStore?.markGameSessionSettlement === 'function') {
      await client.stateStore.markGameSessionSettlement(session.guildId, 'blackjack', msgId, terminalState, {
        lockHeld: true,
        outcomes,
        totalPayout: result.totalPayout
      });
    }
  } else {
    session.status = 'settled_loss';
    session.settlementState = 'SETTLED_LOSS';
    if (msgId && typeof client?.stateStore?.markGameSessionSettlement === 'function') {
      await client.stateStore.markGameSessionSettlement(session.guildId, 'blackjack', msgId, 'SETTLED_LOSS', {
        lockHeld: true,
        outcomes,
        totalPayout: 0
      });
    }
    for (const player of session.players) {
      const balance = await client.stateStore.getBalance(session.guildId, player.userId);
      player.finalBalance = balance[session.currency] ?? 0;
    }
  }
  return buildBlackjackPayload(config, session);
}

function rankNumber(rank) {
  if (rank === 'A') return 14;
  if (rank === 'K') return 13;
  if (rank === 'Q') return 12;
  if (rank === 'J') return 11;
  return Number(rank);
}

function evaluateVideoPoker(hand) {
  const values = hand.map((card) => rankNumber(card.rank)).sort((a, b) => a - b);
  const suits = new Set(hand.map((card) => card.suit));
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  const groups = [...counts.values()].sort((a, b) => b - a);
  const isFlush = suits.size === 1;
  const wheel = values.join(',') === '2,3,4,5,14';
  const isStraight = wheel || values.every((value, index) => index === 0 || value === values[index - 1] + 1);
  const highPair = [...counts.entries()].some(([value, count]) => count === 2 && value >= 11);

  if (isFlush && values.join(',') === '10,11,12,13,14') return { name: 'Royal flush', multiplier: 250 };
  if (isFlush && isStraight) return { name: 'Straight flush', multiplier: 50 };
  if (groups[0] === 4) return { name: 'Four of a kind', multiplier: 25 };
  if (groups[0] === 3 && groups[1] === 2) return { name: 'Full house', multiplier: 9 };
  if (isFlush) return { name: 'Flush', multiplier: 6 };
  if (isStraight) return { name: 'Straight', multiplier: 4 };
  if (groups[0] === 3) return { name: 'Three of a kind', multiplier: 3 };
  if (groups[0] === 2 && groups[1] === 2) return { name: 'Two pair', multiplier: 2 };
  if (highPair) return { name: 'Jacks or better', multiplier: 1 };
  return { name: 'No win', multiplier: 0 };
}

export function buildPokerPayload(config, session) {
  const finished = session.status !== 'active';
  const heldText = session.held.size
    ? [...session.held].sort((a, b) => a - b).map((index) => `#${index + 1}`).join(', ')
    : 'Chưa giữ lá nào';
  const result = finished ? evaluateVideoPoker(session.hand) : null;
  const payout = finished ? (session.payout ?? (session.bet * result.multiplier)) : 0;
  const isWin = finished && result.multiplier > 0;
  const isJackpot = finished && result.multiplier >= 25;

  const title = !finished
    ? '🃏 VIDEO POKER • ĐANG CHƠI'
    : (isJackpot ? '👑 VIDEO POKER • JACKPOT!' : (isWin ? '🏆 VIDEO POKER • THẮNG CƯỢC!' : '🃏 VIDEO POKER • KẾT THÚC'));
  const color = !finished
    ? 0xF59E0B
    : (isJackpot ? 0xFACC15 : (isWin ? 0x22C55E : 0xEF4444));

  const cardStrip = session.hand
    .map((card, i) => `${SLOT_NUMBERS[i] ?? `#${i + 1}`} ${formatCardBadge(card)}${session.held.has(i) ? '🔒' : ''}`)
    .join('   ');
  const statusLine = finished
    ? `> **${POKER_HAND_LABELS[result.name] ?? result.name}**  •  Hệ số **\`${result.multiplier}x\`**`
    : '> Chọn các lá muốn **Giữ (🔒)** bên dưới rồi bấm **Rút bài (Draw)**.';

  const embed = new EmbedBuilder()
    .setTitle(title)
    .setDescription(`${cardStrip}\n\n${statusLine}`)
    .addFields(
      { name: '💰 Tiền cược', value: formatCurrency(config, session.currency, session.bet), inline: true },
      { name: '🔒 Đã giữ', value: heldText, inline: true }
    )
    .setColor(color)
    .setFooter({ text: 'Bảng thưởng: J+ 1x • 2 Đôi 2x • Sám 3x • Sảnh 4x • Thùng 6x • Cù Lũ 9x • Tứ Quý 25x • TPS 50x • Royal 250x' })
    .setTimestamp();

  if (finished) {
    embed.addFields(
      {
        name: isWin ? '🎁 Tiền thưởng' : '📉 Kết quả',
        value: isWin
          ? `**+${formatCurrency(config, session.currency, payout)}**`
          : `-${formatCurrency(config, session.currency, session.bet)}`,
        inline: true
      },
      {
        name: '💳 Số dư mới',
        value: formatCurrency(config, session.currency, session.finalBalance ?? 0),
        inline: true
      }
    );
  }

  const components = finished
    ? []
    : [
      new ActionRowBuilder().addComponents(
        ...session.hand.map((card, index) =>
          new ButtonBuilder()
            .setCustomId(`vp:hold:${session.userId}:${index}`)
            .setLabel(session.held.has(index) ? `🔒 ${card.rank}${card.suit}` : `${index + 1} • ${card.rank}${card.suit}`)
            .setStyle(session.held.has(index) ? ButtonStyle.Success : ButtonStyle.Secondary)
        )
      ),
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`vp:draw:${session.userId}`).setLabel('🎴 Rút bài (Draw)').setStyle(ButtonStyle.Primary)
      )
    ];

  return { embeds: [embed], components };
}

export function buildCoinflipPayload(config, { currency, bet, game, balanceAfter }) {
  const isWin = game.outcome === 'win';
  const payout = isWin ? bet * 2 : 0;
  const pickLabel = COIN_SIDE_LABELS[game.choice] ?? game.choice;
  const resultLabel = COIN_SIDE_LABELS[game.result] ?? game.result;

  const embed = new EmbedBuilder()
    .setTitle(isWin ? '🪙 TUNG ĐỒNG XU • THẮNG CƯỢC!' : '🪙 TUNG ĐỒNG XU • THUA CƯỢC')
    .setDescription(
      `## ${resultLabel}\n` +
      (isWin
        ? `> 🎉 Bạn đã đoán đúng và nhận **+${formatCurrency(config, currency, payout)}**!`
        : `> 💸 Rất tiếc, bạn đã mất **${formatCurrency(config, currency, bet)}**.`)
    )
    .addFields(
      { name: '🎯 Bạn chọn', value: pickLabel, inline: true },
      { name: '💰 Tiền cược', value: formatCurrency(config, currency, bet), inline: true },
      { name: '💳 Số dư mới', value: formatCurrency(config, currency, balanceAfter), inline: true }
    )
    .setColor(isWin ? 0x22C55E : 0xEF4444)
    .setTimestamp();

  return { embeds: [embed] };
}

export function buildDicePayload(config, { currency, bet, game, balanceAfter }) {
  const isWin = game.outcome === 'win';
  const isExact = isWin && game.multiplier >= 6;
  const payout = isWin ? bet * game.multiplier : 0;
  const face = DICE_FACE[game.roll] ?? '🎲';
  const tags = `${game.roll >= 4 ? 'Tài' : 'Xỉu'} / ${game.roll % 2 === 0 ? 'Chẵn' : 'Lẻ'}`;

  const embed = new EmbedBuilder()
    .setTitle(isExact ? '👑 XÚC XẮC • TRÚNG ĐÚNG SỐ (6x)!' : (isWin ? '🎲 XÚC XẮC • THẮNG CƯỢC!' : '🎲 XÚC XẮC • THUA CƯỢC'))
    .setDescription(
      `## ${face} Ra số **${game.roll}** • ${tags}\n` +
      (isWin
        ? `> 🎉 Chúc mừng! Bạn nhận thưởng **+${formatCurrency(config, currency, payout)}** (\`${game.multiplier}x\`).`
        : `> 💸 Không trúng rồi! Bạn mất **${formatCurrency(config, currency, bet)}**.`)
    )
    .addFields(
      { name: '🎯 Dự đoán', value: String(game.target), inline: true },
      { name: '💰 Tiền cược', value: formatCurrency(config, currency, bet), inline: true },
      { name: '🏆 Hệ số', value: isWin ? `\`${game.multiplier}x\`` : '`0x`', inline: true },
      { name: '💳 Số dư mới', value: formatCurrency(config, currency, balanceAfter), inline: true }
    )
    .setColor(isWin ? (isExact ? 0xFACC15 : 0x22C55E) : 0xEF4444)
    .setFooter({ text: 'Tài/Xỉu/Chẵn/Lẻ: 2x • Đoán đúng số (1–6): 6x' })
    .setTimestamp();

  return { embeds: [embed] };
}

export function buildSlotsPayload(config, { currency, bet, game, balanceAfter }) {
  const [e1, e2, e3] = game.reels.map((sym) => SLOT_EMOJI[sym] ?? sym);
  const isWin = game.multiplier > 0;
  const isJackpot = game.multiplier >= 20;
  const payout = isWin ? Math.floor(bet * game.multiplier) : 0;

  const title = isJackpot
    ? '👑 SLOTS • JACKPOT 7-7-7 (20x)!!'
    : (game.multiplier >= 8
      ? '🏆 SLOTS • NỔ HŨ BA GIỐNG (8x)!'
      : (isWin ? '✨ SLOTS • TRÚNG ĐÔI (1.5x)!' : '🎰 SLOTS • CHƯA TRÚNG THƯỞNG'));

  const embed = new EmbedBuilder()
    .setTitle(title)
    .setDescription(
      `## ▸ ${e1}  ┃  ${e2}  ┃  ${e3} ◂\n` +
      (isWin
        ? `> 🎉 Trúng thưởng **+${formatCurrency(config, currency, payout)}** (\`${game.multiplier}x\`)!`
        : `> 💸 Chúc bạn may mắn lần sau! (-${formatCurrency(config, currency, bet)})`)
    )
    .addFields(
      { name: '💰 Tiền cược', value: formatCurrency(config, currency, bet), inline: true },
      { name: '🏆 Trả thưởng', value: `\`${game.multiplier}x\``, inline: true },
      { name: '💳 Số dư mới', value: formatCurrency(config, currency, balanceAfter), inline: true }
    )
    .setColor(isJackpot ? 0xFACC15 : (isWin ? 0x22C55E : 0xEF4444))
    .setFooter({ text: 'Bảng thưởng: 2 giống 1.5x • 3 giống 8x • 3 số 7️⃣ (Jackpot) 20x' })
    .setTimestamp();

  return { embeds: [embed] };
}

export async function finishPokerSession(client, session, config, canceled = false) {
  let payout = 0;
  if (canceled) {
    // Legacy cancel button treated as forfeit — never refund bet after cards are dealt
    payout = 0;
  } else {
    for (let i = 0; i < session.hand.length; i += 1) {
      if (!session.held.has(i)) {
        session.hand[i] = drawCard(session);
      }
    }
    payout = session.bet * evaluateVideoPoker(session.hand).multiplier;
  }
  session.payout = payout;
  const terminalState = canceled ? 'SETTLED_CANCELLED' : (payout > 0 ? 'SETTLED_WIN' : 'SETTLED_LOSS');
  const statusMap = {
    SETTLED_WIN: 'settled_win',
    SETTLED_LOSS: 'settled_loss',
    SETTLED_CANCELLED: 'settled_cancelled'
  };
  const outcomes = [{ userId: session.userId, payout }];

  if (payout > 0) {
    if (session.messageId && typeof client?.stateStore?.markGameSessionSettlement === 'function') {
      await client.stateStore.markGameSessionSettlement(session.guildId, 'poker', session.messageId, 'SETTLEMENT_PENDING', {
        lockHeld: true,
        outcomes,
        totalPayout: payout
      });
    }
    let next;
    if (session.messageId && typeof client?.stateStore?.applyGameSettlementAtomic === 'function') {
      const settled = await client.stateStore.applyGameSettlementAtomic(
        session.guildId,
        'poker',
        session.messageId,
        session.userId,
        session.currency,
        payout
      );
      next = settled?.user ?? await client.stateStore.getBalance(session.guildId, session.userId);
    } else {
      next = await client.stateStore.adjustBalance(session.guildId, session.userId, session.currency, payout);
    }
    session.status = statusMap[terminalState];
    session.settlementState = terminalState;
    if (session.messageId && typeof client?.stateStore?.markGameSessionSettlement === 'function') {
      await client.stateStore.markGameSessionSettlement(session.guildId, 'poker', session.messageId, terminalState, {
        lockHeld: true,
        outcomes,
        totalPayout: payout
      });
    }
    session.finalBalance = next[session.currency] ?? 0;
  } else {
    session.status = 'settled_loss';
    session.settlementState = 'SETTLED_LOSS';
    if (session.messageId && typeof client?.stateStore?.markGameSessionSettlement === 'function') {
      await client.stateStore.markGameSessionSettlement(session.guildId, 'poker', session.messageId, 'SETTLED_LOSS', {
        lockHeld: true,
        outcomes,
        totalPayout: 0
      });
    }
    const balance = await client.stateStore.getBalance(session.guildId, session.userId);
    session.finalBalance = balance[session.currency] ?? 0;
  }
  return buildPokerPayload(config, session);
}

async function executeDurableInGameWager({
  client,
  interaction,
  session,
  userId,
  amount,
  action,
  disabledMessage,
  insufficientMessage,
  mutateSession
}) {
  const store = client?.stateStore;
  const messageId = interaction.message.id;
  const opId = `bj:${action}:${interaction.id ? String(interaction.id) : crypto.randomUUID()}`;

  if (Array.isArray(session.appliedWagerOps) && session.appliedWagerOps.includes(opId)) {
    return { ok: true, alreadyApplied: true };
  }

  const canDurableCommit =
    typeof store?.commitInGameWagerToSession === 'function' &&
    typeof store?.createPendingGameTransaction === 'function' &&
    typeof store?.debitGameTransactionAtomic === 'function';

  if (!canDurableCommit) {
    // Compatibility fallback for mocked StateStore stubs in unit tests
    if (action === 'join') {
      const balance = await validateGameBet({
        client,
        guildId: session.guildId,
        userId,
        config: disabledMessage.config,
        currency: session.currency,
        bet: amount,
        game: 'blackjack',
        disabledMessage: disabledMessage.text,
        reply: (payload) => interaction.reply(payload),
        isInteraction: true
      });
      if (!balance) return { ok: false, handled: true };
      mutateSession(session, balance);
      return { ok: true, alreadyApplied: false, usedDurable: false };
    }
    const debit = await store.tryDebitBalance(session.guildId, userId, session.currency, amount);
    if (!debit.ok) {
      await interaction.reply({ content: insufficientMessage, ephemeral: true });
      return { ok: false, handled: true };
    }
    mutateSession(session, debit.balance);
    return { ok: true, alreadyApplied: false, usedDurable: false };
  }

  if (action === 'join') {
    const cfg = disabledMessage.config;
    if (!cfg.economyEnabled || cfg.blackjackEnabled === false) {
      await interaction.reply({ content: disabledMessage.text, ephemeral: true });
      return { ok: false, handled: true };
    }
    const limits = getGameBetLimits(cfg, 'blackjack');
    if (!Number.isInteger(amount) || amount < limits.min || amount > limits.max) {
      await interaction.reply({ content: `Bet must be between ${limits.min} and ${limits.max}.`, ephemeral: true });
      return { ok: false, handled: true };
    }
  }

  await store.createPendingGameTransaction({
    guildId: session.guildId,
    opId,
    type: 'blackjack',
    subAction: action,
    messageId,
    userId,
    currency: session.currency,
    amount
  });

  const debit = await store.debitGameTransactionAtomic(session.guildId, opId);
  if (!debit.ok) {
    await store.refundGameTransactionAtomic(session.guildId, opId).catch(() => null);
    const msg = action === 'join'
      ? `Not enough ${currencyMeta(disabledMessage.config, session.currency).name}.`
      : insufficientMessage;
    await interaction.reply({ content: msg, ephemeral: true });
    return { ok: false, handled: true };
  }

  const candidate = serializeSession(structuredClone(serializeSession(session)));
  mutateSession(candidate, debit.user ?? {});

  let committed;
  try {
    committed = await store.commitInGameWagerToSession(
      session.guildId,
      opId,
      'blackjack',
      messageId,
      session.version ?? 0,
      candidate
    );
  } catch (err) {
    // Immediate best-effort compensation on commit failure; crash-recovery worker handles SIGKILL windows
    await store.refundGameTransactionAtomic(session.guildId, opId).catch(() => null);
    throw err;
  }

  if (committed?.session) {
    session.players = committed.session.players;
    session.deck = committed.session.deck;
    session.version = committed.session.version;
    session.appliedWagerOps = committed.session.appliedWagerOps;
  }
  return { ok: true, alreadyApplied: Boolean(committed?.alreadyApplied), usedDurable: true };
}

export async function handleBlackjackButton(interaction, { client, config }) {
  return withGameSessionLock(client, 'blackjack', interaction.guild.id, interaction.message.id, async () => {
    const [, action] = interaction.customId.split(':');
    const session = await getGameSession(client, 'blackjack', blackjackSessions, interaction.guild.id, interaction.message.id, { lockHeld: true });
    if (!session || session.status !== 'active') {
      await interaction.reply({ content: 'Blackjack session expired.', ephemeral: true });
      return;
    }
    refreshSessionExpiry(client, 'blackjack', blackjackSessions, interaction.message.id);

    const replayOpId = interaction.id ? `bj:${action}:${String(interaction.id)}` : null;
    if (replayOpId && ['join', 'double', 'split'].includes(action) && Array.isArray(session.appliedWagerOps) && session.appliedWagerOps.includes(replayOpId)) {
      await interaction.update(buildBlackjackPayload(config, session));
      return;
    }

    if (action === 'join') {
      if (session.players.length >= MAX_BLACKJACK_PLAYERS) {
        await interaction.reply({ content: `Table is full (max ${MAX_BLACKJACK_PLAYERS} players).`, ephemeral: true });
        return;
      }
      if (session.players.some((player) => player.userId === interaction.user.id)) {
        await interaction.reply({ content: 'You are already at this table.', ephemeral: true });
        return;
      }
      const res = await executeDurableInGameWager({
        client,
        interaction,
        session,
        userId: interaction.user.id,
        amount: session.bet,
        action: 'join',
        disabledMessage: { config, text: 'Blackjack is disabled.' },
        insufficientMessage: 'Insufficient balance.',
        mutateSession: (targetSession, balance) => {
          targetSession.players.push(createBlackjackPlayer(interaction.user, targetSession.bet, targetSession.deck, balance[targetSession.currency] ?? 0));
        }
      });
      if (!res.ok) return;
      if (!res.usedDurable) {
        await persistGameSession(client, 'blackjack', interaction.message.id, session);
      }
      await interaction.update(buildBlackjackPayload(config, session));
      return;
    }

    const player = activeBlackjackPlayer(session);
    if (!player || interaction.user.id !== player.userId) {
      await interaction.reply({ content: 'Not your turn yet.', ephemeral: true });
      return;
    }

    const hand = activeBlackjackHand(session);
    if (!hand) {
      const payload = await finishBlackjackSession(client, session, config);
      expireSession(blackjackSessions, interaction.message.id);
      await deletePersistedSession(client, 'blackjack', session, interaction.message.id);
      await interaction.update(payload);
      return;
    }

    if (action === 'hit') {
      drawToBlackjackHand(session, hand);
    } else if (action === 'stand') {
      hand.done = true;
    } else if (action === 'double') {
      if (hand.cards.length !== 2 || hand.didDouble) {
        await interaction.reply({ content: 'Cannot double this hand.', ephemeral: true });
        return;
      }
      const wagerAmount = hand.bet;
      const res = await executeDurableInGameWager({
        client,
        interaction,
        session,
        userId: player.userId,
        amount: wagerAmount,
        action: 'double',
        disabledMessage: { config, text: 'Blackjack is disabled.' },
        insufficientMessage: 'Cannot double this hand: insufficient balance.',
        mutateSession: (targetSession, balance) => {
          const targetPlayer = activeBlackjackPlayer(targetSession);
          const targetHand = activeBlackjackHand(targetSession);
          targetPlayer.balanceAfterReserved = balance[targetSession.currency] ?? Math.max(0, (targetPlayer.balanceAfterReserved ?? 0) - targetHand.bet);
          targetHand.bet *= 2;
          targetHand.didDouble = true;
          targetHand.cards.push(drawCard(targetSession));
          targetHand.done = true;
        }
      });
      if (!res.ok) return;
    } else if (action === 'split') {
      if (player.hands.length >= 2 || !isPair(hand.cards)) {
        await interaction.reply({ content: 'Cannot split this hand.', ephemeral: true });
        return;
      }
      const wagerAmount = hand.bet;
      const res = await executeDurableInGameWager({
        client,
        interaction,
        session,
        userId: player.userId,
        amount: wagerAmount,
        action: 'split',
        disabledMessage: { config, text: 'Blackjack is disabled.' },
        insufficientMessage: 'Cannot split this hand: insufficient balance.',
        mutateSession: (targetSession, balance) => {
          const targetPlayer = activeBlackjackPlayer(targetSession);
          const targetHand = activeBlackjackHand(targetSession);
          targetPlayer.balanceAfterReserved = balance[targetSession.currency] ?? Math.max(0, (targetPlayer.balanceAfterReserved ?? 0) - targetHand.bet);
          const secondCard = targetHand.cards.pop();
          targetHand.cards.push(drawCard(targetSession));
          targetPlayer.hands.splice(targetPlayer.activeHandIndex + 1, 0, {
            cards: [secondCard, drawCard(targetSession)],
            bet: targetHand.bet,
            done: false,
            didDouble: false
          });
        }
      });
      if (!res.ok) return;
    } else if (action === 'surrender' || action === 'cancel') {
      if (player.hands.length > 1 || hand.cards.length !== 2 || hand.didDouble) {
        await interaction.reply({
          content: 'Chỉ có thể đầu hàng (Surrender) ở 2 lá bài đầu tiên trước khi rút, tách hoặc gấp đôi.',
          ephemeral: true,
        });
        return;
      }
      hand.done = true;
      hand.outcome = 'surrender';
      hand.payout = Math.floor((hand.bet ?? 0) * 0.5);
    }

    advanceBlackjackHand(session);
    const payload = session.activePlayerIndex >= session.players.length
      ? await finishBlackjackSession(client, session, config)
      : buildBlackjackPayload(config, session);
    if (session.status !== 'active') {
      expireSession(blackjackSessions, interaction.message.id);
      await deletePersistedSession(client, 'blackjack', session, interaction.message.id);
    } else {
      await persistGameSession(client, 'blackjack', interaction.message.id, session);
    }
    await interaction.update(payload);
  });
}

export async function handlePokerButton(interaction, { client, config }) {
  return withGameSessionLock(client, 'poker', interaction.guild.id, interaction.message.id, async () => {
    const [, action, targetUserId, indexValue] = interaction.customId.split(':');
    const session = await getGameSession(client, 'poker', pokerSessions, interaction.guild.id, interaction.message.id, { lockHeld: true });
    if (!session || session.status !== 'active') {
      await interaction.reply({ content: 'Poker session expired.', ephemeral: true });
      return;
    }
    refreshSessionExpiry(client, 'poker', pokerSessions, interaction.message.id);
    if (interaction.user.id !== targetUserId || interaction.user.id !== session.userId) {
      await interaction.reply({ content: 'This is not your poker hand.', ephemeral: true });
      return;
    }

    if (action === 'hold') {
      const index = Number.parseInt(indexValue, 10);
      if (session.held.has(index)) session.held.delete(index);
      else session.held.add(index);
      await persistGameSession(client, 'poker', interaction.message.id, session);
      await interaction.update(buildPokerPayload(config, session));
      return;
    }

    if (action === 'draw' || action === 'cancel') {
      const payload = await finishPokerSession(client, session, config, action === 'cancel');
      expireSession(pokerSessions, interaction.message.id);
      await deletePersistedSession(client, 'poker', session, interaction.message.id);
      await interaction.update(payload);
    }
  });
}
