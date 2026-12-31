import crypto from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import {
  currencyMeta,
  formatCurrency,
  normalizeCurrency,
  isCurrencyToken,
  parseBet,
} from './games.js';
import {
  TAIXIU_DEFAULT_DURATION_S,
  TAIXIU_DOOR_LABELS,
  TAIXIU_HISTORY_LIMIT,
  TAIXIU_MAX_DURATION_S,
  TAIXIU_MAX_SIDES_PER_USER,
  TAIXIU_MIN_DURATION_S,
  TAIXIU_SETTLE_LEASE_MS,
  TAIXIU_TOTAL_MULTIPLIERS,
  computeTaixiuPayouts,
  getTaixiuDoorMultiplierLabel,
  isValidTaixiuBetKey,
  normalizeTaixiuBetKey,
  rollTaixiuDice,
} from './taixiuMath.js';

const DICE_FACE = { 1: '⚀', 2: '⚁', 3: '⚂', 4: '⚃', 5: '⚄', 6: '⚅' };
const CATEGORY_BADGE = {
  tai: '🔴',
  xiu: '🔵',
  bao: '🟡',
};
const CATEGORY_TEXT = {
  tai: '🔴 TÀI',
  xiu: '🔵 XỈU',
  bao: '🟡 BÃO',
};

export const activeTaixiuChannels = new Map(); // channelId -> messageId
export const taixiuTimers = new Map();         // messageId -> Timeout
const _workerId = `tx_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;

export function cleanupTaixiuTimers() {
  for (const timer of taixiuTimers.values()) {
    clearTimeout(timer);
  }
  taixiuTimers.clear();
  activeTaixiuChannels.clear();
}

function clearTableHandle(channelId, messageId) {
  if (messageId) {
    const timer = taixiuTimers.get(messageId);
    if (timer) {
      clearTimeout(timer);
      taixiuTimers.delete(messageId);
    }
  }
  if (channelId && activeTaixiuChannels.get(channelId) === messageId) {
    activeTaixiuChannels.delete(channelId);
  }
}

function formatSoiCau(history = []) {
  if (!Array.isArray(history) || history.length === 0) {
    return '*Chưa có dữ liệu soi cầu.*';
  }
  const ordered = [...history].slice(0, TAIXIU_HISTORY_LIMIT).reverse();
  const beads = ordered.map((h) => CATEGORY_BADGE[h?.category] ?? '⚪').join(' ');
  const taiCount = ordered.filter((h) => h?.category === 'tai').length;
  const xiuCount = ordered.filter((h) => h?.category === 'xiu').length;
  const baoCount = ordered.filter((h) => h?.category === 'bao').length;
  return `${beads}\n\`🔴 ${taiCount} Tài  •  🔵 ${xiuCount} Xỉu  •  🟡 ${baoCount} Bão\``;
}

function summarizeBetsByDoor(betsMap, config, currency) {
  const bets = betsMap && typeof betsMap === 'object' ? betsMap : {};
  const doorTotals = new Map();
  let totalPool = 0;
  let playerCount = 0;

  for (const [, userBets] of Object.entries(bets)) {
    if (!userBets || typeof userBets !== 'object') continue;
    let userSum = 0;
    for (const [betKey, rawAmt] of Object.entries(userBets)) {
      const amt = Math.floor(Number(rawAmt) || 0);
      if (amt <= 0) continue;
      userSum += amt;
      const cur = doorTotals.get(betKey) ?? { amount: 0, count: 0 };
      cur.amount += amt;
      cur.count += 1;
      doorTotals.set(betKey, cur);
    }
    if (userSum > 0) {
      playerCount += 1;
      totalPool += userSum;
    }
  }

  if (playerCount === 0) {
    return { text: '*Chưa có ai xuống tiền. Bấm nút cửa bên dưới để đặt cược!*', totalPool: 0, playerCount: 0 };
  }

  const lines = [];
  for (const [betKey, info] of doorTotals.entries()) {
    const label = TAIXIU_DOOR_LABELS[betKey] ?? betKey;
    const mult = getTaixiuDoorMultiplierLabel(betKey);
    lines.push(`• ${label} (\`${mult}\`): **${formatCurrency(config, currency, info.amount)}** *(${info.count} người)*`);
  }
  return {
    text: lines.join('\n').slice(0, 1000),
    totalPool,
    playerCount,
  };
}

export function buildTaixiuRulesEmbed() {
  return new EmbedBuilder()
    .setTitle('📊 BẢNG TRẢ THƯỞNG TÀI XỈU (SIC BO CHUẨN)')
    .setColor(0xF59E0B)
    .setDescription(
      '> Tổng tiền nhận về = **Tiền cược × Hệ số** *(đã bao gồm tiền vốn)*.\n' +
      '> Tung 3 viên xúc xắc bằng `crypto.randomInt(1, 7)`.'
    )
    .addFields(
      {
        name: '🎲 Cửa chính (Bão → Nhà cái ăn)',
        value: [
          '• **🔥 Tài (11–17):** `2x`',
          '• **❄️ Xỉu (4–10):** `2x`',
          '• **2️⃣ Chẵn / 1️⃣ Lẻ:** `2x`',
          '• **💥 Bão bất kỳ (3 viên giống nhau):** `30x`',
        ].join('\n'),
        inline: false,
      },
      {
        name: '🎯 Tổng cụ thể (Bão vẫn tính thắng nếu đúng tổng)',
        value: [
          '• **4 / 17:** `60x`   • **5 / 16:** `30x`',
          '• **6 / 15:** `18x`   • **7 / 14:** `12x`',
          '• **8 / 13:** `9x`    • **9 / 12:** `7x`',
          '• **10 / 11:** `7x`',
        ].join('\n'),
        inline: false,
      },
      {
        name: '📜 Quy tắc bàn',
        value: `• Tối đa **${TAIXIU_MAX_SIDES_PER_USER} cửa khác nhau** / người / ván.\n• Đặt thêm cùng cửa sẽ **cộng dồn** (≤ Max Bet), **không thể hủy** sau khi xuống tiền.\n• Tự động hoàn tiền 100% nếu bot restart giữa ván.`,
        inline: false,
      }
    );
}

function buildTaixiuComponents(disabled = false) {
  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('tx:bet:tai').setLabel('🔥 Tài (2x)').setStyle(ButtonStyle.Danger).setDisabled(disabled),
    new ButtonBuilder().setCustomId('tx:bet:xiu').setLabel('❄️ Xỉu (2x)').setStyle(ButtonStyle.Primary).setDisabled(disabled),
    new ButtonBuilder().setCustomId('tx:bet:chan').setLabel('2️⃣ Chẵn (2x)').setStyle(ButtonStyle.Secondary).setDisabled(disabled),
    new ButtonBuilder().setCustomId('tx:bet:le').setLabel('1️⃣ Lẻ (2x)').setStyle(ButtonStyle.Secondary).setDisabled(disabled),
    new ButtonBuilder().setCustomId('tx:bet:bao').setLabel('💥 Bão (30x)').setStyle(ButtonStyle.Success).setDisabled(disabled)
  );

  const totalOptions = Object.entries(TAIXIU_TOTAL_MULTIPLIERS).map(([sum, mult]) => ({
    label: `Tổng ${sum} (${mult}x)`,
    description: `Cược tổng 3 xúc xắc bằng ${sum} — ăn ${mult}x (kể cả Bão)`,
    value: `sum_${sum}`,
    emoji: '🎯',
  }));
  const row2 = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId('tx:total')
      .setPlaceholder('🎯 Cược Tổng cụ thể (4–17) — Hệ số 7x đến 60x')
      .setDisabled(disabled)
      .addOptions(totalOptions)
  );

  const row3 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('tx:reveal').setLabel('🎲 Khui bát ngay').setStyle(ButtonStyle.Primary).setDisabled(disabled),
    new ButtonBuilder().setCustomId('tx:rules').setLabel('📊 Bảng thưởng').setStyle(ButtonStyle.Secondary).setDisabled(false)
  );

  return [row1, row2, row3];
}

export function buildTaixiuBetModal(config, session, betKey) {
  const label = (TAIXIU_DOOR_LABELS[betKey] ?? betKey).replace(/^\S+\s+/, '');
  const mult = getTaixiuDoorMultiplierLabel(betKey);
  const meta = currencyMeta(config, session.currency);
  const minBet = session.minBet ?? config.taixiuMinBet ?? 10;
  const maxBet = session.maxBet ?? config.taixiuMaxBet ?? 1000;
  const defaultBet = Math.max(minBet, Math.min(maxBet, Number(session.defaultBet) || minBet));

  const modal = new ModalBuilder()
    .setCustomId(`tx:modal:${session.messageId}:${betKey}`)
    .setTitle(`Đặt cược: ${label} (${mult})`.slice(0, 45));

  const amountInput = new TextInputBuilder()
    .setCustomId('amount')
    .setLabel(`Số ${meta.name} (${minBet.toLocaleString('vi-VN')} – ${maxBet.toLocaleString('vi-VN')})`.slice(0, 45))
    .setStyle(TextInputStyle.Short)
    .setValue(String(defaultBet))
    .setPlaceholder(String(defaultBet))
    .setRequired(true);

  modal.addComponents(new ActionRowBuilder().addComponents(amountInput));
  return modal;
}

export function buildTaixiuTablePayload(config, session, { history = [], phase = 'open', settlement = null } = {}) {
  const currency = session.currency || 'silver';
  const meta = currencyMeta(config, currency);
  const betSummary = summarizeBetsByDoor(session.bets, config, currency);

  if (phase === 'empty') {
    const embed = new EmbedBuilder()
      .setTitle('🎲 TÀI XỈU • BÀN ĐÃ ĐÓNG (KHÔNG CÓ CƯỢC)')
      .setColor(0x64748B)
      .setDescription('> Hết thời gian mở cược nhưng chưa có ai xuống tiền nên bàn tự động đóng.')
      .addFields({ name: '📈 Soi cầu (12 ván gần nhất)', value: formatSoiCau(history), inline: false })
      .setTimestamp();
    return { embeds: [embed], components: [] };
  }

  if (phase === 'shaking') {
    const embed = new EmbedBuilder()
      .setTitle('🥣 TÀI XỈU • ĐANG LẮC BÁT...')
      .setColor(0xF59E0B)
      .setDescription('## 🎲  ┃  🎲  ┃  🎲\n> **Bàn đã khóa cược!** Đang lắc bát chuẩn bị khui...')
      .addFields(
        { name: `💰 Tổng hũ (${betSummary.playerCount} người)`, value: formatCurrency(config, currency, betSummary.totalPool), inline: true },
        { name: '🪙 Tiền cược', value: `${meta.icon} ${meta.name}`.trim(), inline: true },
        { name: '🎯 Cửa đã đặt', value: betSummary.text, inline: false }
      )
      .setTimestamp();
    return { embeds: [embed], components: buildTaixiuComponents(true) };
  }

  if (phase === 'settled' && settlement?.rollEval) {
    const { rollEval, users, totalPool, totalPayout } = settlement;
    const [d1, d2, d3] = rollEval.dice;
    const faces = `${DICE_FACE[d1] ?? d1}  ┃  ${DICE_FACE[d2] ?? d2}  ┃  ${DICE_FACE[d3] ?? d3}`;
    const catText = CATEGORY_TEXT[rollEval.category] ?? rollEval.category;
    const parityText = rollEval.isTriple
      ? 'BÃO — Tài/Xỉu/Chẵn/Lẻ thua'
      : (rollEval.parity === 'chan' ? '2️⃣ CHẴN' : '1️⃣ LẺ');

    const winnerLines = [];
    const loserLines = [];
    for (const u of [...users].sort((a, b) => b.net - a.net)) {
      if (u.totalPayout > 0) {
        winnerLines.push(`🏆 <@${u.userId}>: **+${formatCurrency(config, currency, u.totalPayout)}** *(lãi ${u.net >= 0 ? '+' : ''}${u.net.toLocaleString('vi-VN')})*`);
      } else {
        loserLines.push(`💸 <@${u.userId}>: -${formatCurrency(config, currency, u.totalBet)}`);
      }
    }
    const resultText = [...winnerLines, ...loserLines].slice(0, 15).join('\n') || '*Không có ai đặt cược ván này (chỉ lắc xem cầu).*';
    const color = rollEval.isTriple ? 0xFACC15 : (rollEval.category === 'tai' ? 0xEF4444 : 0x3B82F6);

    const embed = new EmbedBuilder()
      .setTitle(`🎲 TÀI XỈU • KẾT QUẢ: ${catText} (${rollEval.total})`)
      .setColor(color)
      .setDescription(`## ▸ ${faces} ◂  =  **${rollEval.total}**\n> **${catText}**  •  **${parityText}**`)
      .addFields(
        { name: '💰 Tổng cược bàn', value: formatCurrency(config, currency, totalPool), inline: true },
        { name: '🎁 Tổng trả thưởng', value: formatCurrency(config, currency, totalPayout), inline: true },
        { name: '📋 Kết quả người chơi', value: resultText.slice(0, 1020), inline: false },
        { name: '📈 Soi cầu (12 ván gần nhất)', value: formatSoiCau(history), inline: false }
      )
      .setFooter({ text: 'Dùng /taixiu để mở sòng mới • Chuẩn Sic Bo (Bão ăn 30x, Tổng 4/17 ăn 60x)' })
      .setTimestamp();
    return { embeds: [embed], components: [] };
  }

  // Open phase
  const closesUnix = Math.floor((Number(session.closesAt) || Date.now()) / 1000);
  const embed = new EmbedBuilder()
    .setTitle('🎲 TÀI XỈU (SIC BO) • ĐANG MỞ CƯỢC')
    .setColor(0x10B981)
    .setDescription(
      `> 👑 **Chủ bàn:** <@${session.hostId}>\n` +
      `> ⏳ **Khui bát:** <t:${closesUnix}:R> *(đến <t:${closesUnix}:T>)*\n` +
      `> 💡 Chọn cửa bên dưới để mở ô nhập tiền (mặc định **${formatCurrency(config, currency, session.defaultBet)}**, tối đa **${TAIXIU_MAX_SIDES_PER_USER} cửa/người**).`
    )
    .addFields(
      { name: '🪙 Tiền tệ', value: `${meta.icon} ${meta.name}`.trim(), inline: true },
      { name: '🎯 Giới hạn cược', value: `${Number(session.minBet).toLocaleString('vi-VN')} – ${Number(session.maxBet).toLocaleString('vi-VN')}`, inline: true },
      { name: `💰 Tổng hũ (${betSummary.playerCount} người)`, value: formatCurrency(config, currency, betSummary.totalPool), inline: true },
      { name: '📌 Cược hiện tại trên bàn', value: betSummary.text, inline: false },
      { name: '📈 Soi cầu (12 ván gần nhất)', value: formatSoiCau(history), inline: false }
    )
    .setFooter({ text: 'Bão (3 viên giống nhau): Tài/Xỉu/Chẵn/Lẻ thua, Bão 30x, Tổng cụ thể vẫn thắng.' })
    .setTimestamp();

  return { embeds: [embed], components: buildTaixiuComponents(false) };
}

function getTaixiuLimits(config) {
  const minBet = Math.max(1, Number(config.taixiuMinBet ?? config.diceMinBet ?? 10));
  const maxBet = Math.max(minBet, Number(config.taixiuMaxBet ?? config.diceMaxBet ?? 1000));
  return { minBet, maxBet };
}

export async function settleTaixiuTable(client, config, guildId, channelId, messageId, {
  forceEarly = false,
  delayMs = 1200,
  workerId = _workerId,
} = {}) {
  const store = client?.stateStore;
  if (!store) return { settled: false, reason: 'NO_STORE' };

  const roll = rollTaixiuDice();
  const claim = await store.claimTaixiuSettleAtomic({
    guildId,
    messageId,
    mode: 'payout',
    workerId,
    nowMs: Date.now(),
    leaseMs: TAIXIU_SETTLE_LEASE_MS,
    roll,
    forceEarly,
  });

  if (!claim?.claimed) {
    return { settled: false, reason: claim?.reason ?? 'NOT_CLAIMED' };
  }

  clearTableHandle(channelId, messageId);
  const sess = claim.session;
  const currency = sess.currency || 'silver';
  const channel = client.channels?.cache?.get?.(channelId)
    ?? (typeof client.channels?.fetch === 'function' ? await client.channels.fetch(channelId).catch(() => null) : null);
  const msg = channel?.messages?.fetch
    ? await channel.messages.fetch(messageId).catch(() => null)
    : null;

  const betsObj = sess.bets && typeof sess.bets === 'object' ? sess.bets : {};
  const hasAnyBet = Object.values(betsObj).some((ub) =>
    ub && typeof ub === 'object' && Object.values(ub).some((amt) => Number(amt) > 0)
  );

  if (msg?.edit && delayMs > 0) {
    await msg.edit(buildTaixiuTablePayload(config, sess, { phase: 'shaking' })).catch(() => null);
    await new Promise((r) => setTimeout(r, delayMs));
  }

  const finalRoll = Array.isArray(sess.roll) ? sess.roll : roll;
  const settlement = computeTaixiuPayouts(betsObj, finalRoll);
  let hadFailure = false;

  for (const userRes of settlement.users) {
    if (userRes.totalPayout <= 0) continue;
    try {
      await store.applyGameSettlementAtomic(guildId, 'taixiu', messageId, userRes.userId, currency, userRes.totalPayout);
    } catch (err) {
      hadFailure = true;
      console.error(`[taixiu] Payout failed for ${userRes.userId} in ${guildId}:${messageId}:`, err?.message ?? err);
    }
  }

  if (hadFailure) {
    // Leave session in settling/payout so recovery finishes unpaid winners without double-paying paid users
    return { settled: false, partialFailure: true };
  }

  const history = await store.pushTaixiuHistory(guildId, {
    dice: settlement.rollEval.dice,
    total: settlement.rollEval.total,
    category: settlement.rollEval.category,
    at: Date.now(),
  }, TAIXIU_HISTORY_LIMIT).catch(() => []);

  await store.finalizeTaixiuSessionAtomic({ guildId, messageId, workerId, nowMs: Date.now(), ttlSeconds: 86_400 });

  if (msg?.edit) {
    await msg.edit(buildTaixiuTablePayload(config, sess, { history, phase: 'settled', settlement })).catch(() => null);
  }
  return { settled: true, empty: !hasAnyBet, settlement };
}

function scheduleTaixiuAutoSettle(client, config, guildId, channelId, messageId, delayMs) {
  const existing = taixiuTimers.get(messageId);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    settleTaixiuTable(client, config, guildId, channelId, messageId, { forceEarly: false }).catch((err) => {
      console.error(`[taixiu] Auto-settle error for ${guildId}:${messageId}:`, err?.message ?? err);
    });
  }, Math.max(1000, delayMs));
  timer.unref?.();
  taixiuTimers.set(messageId, timer);
}

export async function startTaixiuCommand(ctx) {
  const { client, config, source, args, isInteraction, guild, channel, user, reply } = ctx;
  if (!config.economyEnabled || config.taixiuEnabled === false) {
    await reply(isInteraction ? { content: '❌ Tài Xỉu hiện đang bị tắt trên máy chủ này.', ephemeral: true } : '❌ Tài Xỉu hiện đang bị tắt trên máy chủ này.');
    return true;
  }

  const store = client.stateStore;
  const existingMsgId = activeTaixiuChannels.get(channel.id);
  if (existingMsgId) {
    const existingSess = await store.getGameSession(guild.id, 'taixiu', existingMsgId).catch(() => null);
    if (existingSess && existingSess.state === 'open' && Date.now() < Number(existingSess.closesAt || 0)) {
      await reply(isInteraction
        ? { content: '⚠️ Kênh này đang có 1 bàn Tài Xỉu chưa khui. Chờ ván hiện tại kết thúc nhé!', ephemeral: true }
        : '⚠️ Kênh này đang có 1 bàn Tài Xỉu chưa khui.');
      return true;
    }
    clearTableHandle(channel.id, existingMsgId);
  }

  const { minBet, maxBet } = getTaixiuLimits(config);
  const parts = String(args ?? '').trim().split(/\s+/).filter(Boolean);

  let rawBet = isInteraction ? source.options.getInteger('bet') : parseBet(parts[0]);
  let currency = normalizeCurrency(
    isInteraction ? (source.options.getString('currency') ?? 'silver') : (parts.find(isCurrencyToken) ?? 'silver')
  );
  let durationSec = isInteraction
    ? (source.options.getInteger('duration') ?? TAIXIU_DEFAULT_DURATION_S)
    : TAIXIU_DEFAULT_DURATION_S;
  let initialSideRaw = isInteraction
    ? source.options.getString('side')
    : parts.find((p) => normalizeTaixiuBetKey(p) !== null);

  if (!Number.isInteger(rawBet) || rawBet <= 0) rawBet = minBet;
  if (rawBet < minBet || rawBet > maxBet) {
    const msg = `❌ Mức cược phải từ **${minBet.toLocaleString('vi-VN')}** đến **${maxBet.toLocaleString('vi-VN')}** ${currencyMeta(config, currency).name}.`;
    await reply(isInteraction ? { content: msg, ephemeral: true } : msg);
    return true;
  }
  durationSec = Math.max(TAIXIU_MIN_DURATION_S, Math.min(TAIXIU_MAX_DURATION_S, Math.floor(Number(durationSec) || TAIXIU_DEFAULT_DURATION_S)));

  const nowMs = Date.now();
  const closesAt = nowMs + (durationSec * 1000);
  const initialSide = initialSideRaw ? normalizeTaixiuBetKey(initialSideRaw) : null;

  const session = {
    type: 'taixiu',
    guildId: guild.id,
    channelId: channel.id,
    hostId: user.id,
    currency,
    defaultBet: rawBet,
    minBet,
    maxBet,
    maxSides: TAIXIU_MAX_SIDES_PER_USER,
    bets: {},
    state: 'open',
    status: 'open',
    settleMode: null,
    settleOwner: null,
    settleLeaseUntil: 0,
    roll: null,
    createdAt: nowMs,
    closesAt,
    updatedAt: nowMs,
    expiresAt: closesAt + (2 * 60 * 60_000),
  };

  const history = await store.getTaixiuHistory(guild.id, TAIXIU_HISTORY_LIMIT).catch(() => []);
  const sent = await reply(buildTaixiuTablePayload(config, session, { history, phase: 'open' }));
  const message = isInteraction ? await source.fetchReply().catch(() => null) : sent;
  if (!message?.id) {
    return sent || true;
  }

  session.messageId = message.id;
  await store.setGameSession(guild.id, 'taixiu', message.id, session);
  activeTaixiuChannels.set(channel.id, message.id);
  scheduleTaixiuAutoSettle(client, config, guild.id, channel.id, message.id, closesAt - Date.now());

  if (initialSide && isValidTaixiuBetKey(initialSide)) {
    const betRes = await store.placeTaixiuBetAtomic({
      guildId: guild.id,
      messageId: message.id,
      userId: user.id,
      betKey: initialSide,
      amount: rawBet,
      minBet,
      maxBet,
      maxSides: TAIXIU_MAX_SIDES_PER_USER,
      opId: `txbet:${source?.id ?? crypto.randomUUID()}`,
      nowMs: Date.now(),
    });
    if (betRes.ok && betRes.session) {
      await message.edit?.(buildTaixiuTablePayload(config, betRes.session, { history, phase: 'open' })).catch(() => null);
    } else if (betRes.error === 'INSUFFICIENT_FUNDS' && isInteraction && typeof source.followUp === 'function') {
      await source.followUp({
        content: `⚠️ Bàn đã mở nhưng bạn không đủ **${currencyMeta(config, currency).name}** để đặt cửa đầu tiên.`,
        ephemeral: true,
      }).catch(() => null);
    }
  }

  return message;
}

function formatBetError(error, res, config, currency) {
  const meta = currencyMeta(config, currency);
  switch (error) {
    case 'TABLE_CLOSED':
      return '⏱️ Bàn đã khóa cược hoặc đã khui bát — tiền của bạn KHÔNG bị trừ.';
    case 'INSUFFICIENT_FUNDS':
      return `❌ Bạn không đủ **${meta.name}** để đặt mức cược này.`;
    case 'MAX_SIDES_REACHED':
      return `❌ Mỗi người chỉ được đặt tối đa **${res?.maxSides ?? TAIXIU_MAX_SIDES_PER_USER} cửa khác nhau** mỗi ván.`;
    case 'EXCEEDS_MAX_BET':
      return `❌ Tổng cược của bạn vào cửa này vượt mức tối đa **${Number(res?.maxBet ?? 1000).toLocaleString('vi-VN')} ${meta.name}** (hiện đã đặt ${Number(res?.currentDoorAmount ?? 0).toLocaleString('vi-VN')}).`;
    case 'BELOW_MIN_BET':
      return `❌ Mức cược tối thiểu là **${Number(res?.minBet ?? 10).toLocaleString('vi-VN')} ${meta.name}**.`;
    case 'SESSION_NOT_FOUND':
      return '❌ Không tìm thấy bàn Tài Xỉu này (có thể đã hết hạn).';
    default:
      return `❌ Không thể đặt cược (${error ?? 'UNKNOWN'}).`;
  }
}

export async function handleTaixiuInteraction(interaction, { client, config }) {
  const customId = String(interaction.customId || '');
  const store = client?.stateStore;

  if (customId === 'tx:rules') {
    return interaction.reply({ embeds: [buildTaixiuRulesEmbed()], ephemeral: true });
  }

  if (customId.startsWith('tx:bet:') || customId === 'tx:total') {
    const betKey = customId === 'tx:total'
      ? interaction.values?.[0]
      : customId.slice('tx:bet:'.length);
    if (!isValidTaixiuBetKey(betKey)) {
      return interaction.reply({ content: '❌ Cửa cược không hợp lệ.', ephemeral: true });
    }
    const sess = await store.getGameSession(interaction.guild.id, 'taixiu', interaction.message.id);
    if (!sess || sess.state !== 'open' || Date.now() >= Number(sess.closesAt || 0)) {
      return interaction.reply({ content: '⏱️ Bàn đã khóa cược hoặc đã kết thúc.', ephemeral: true });
    }
    const modal = buildTaixiuBetModal(config, sess, betKey);
    return interaction.showModal(modal);
  }

  if (customId.startsWith('tx:modal:')) {
    let usedDefer = false;
    if (typeof interaction.deferReply === 'function' && !interaction.deferred && !interaction.replied) {
      await interaction.deferReply({ ephemeral: true }).catch(() => null);
      usedDefer = Boolean(interaction.deferred);
    }
    const respondModal = async (payload) => {
      if (usedDefer && typeof interaction.editReply === 'function') {
        const { ephemeral: _ephemeral, ...editable } = typeof payload === 'string' ? { content: payload } : payload;
        return interaction.editReply(editable);
      }
      return interaction.reply(payload);
    };

    try {
      const [, , messageId, betKey] = customId.split(':');
      if (!messageId || !isValidTaixiuBetKey(betKey)) {
        return respondModal({ content: '❌ Dữ liệu cược không hợp lệ.', ephemeral: true });
      }
      const rawVal = interaction.fields.getTextInputValue('amount')?.replace(/[.,\s]/g, '');
      const amount = Number.parseInt(rawVal, 10);
      if (!Number.isSafeInteger(amount) || amount <= 0) {
        return respondModal({ content: '❌ Vui lòng nhập số tiền cược là số nguyên dương.', ephemeral: true });
      }

      const sessBefore = await store.getGameSession(interaction.guild.id, 'taixiu', messageId);
      if (!sessBefore) {
        return respondModal({ content: '❌ Bàn Tài Xỉu không còn tồn tại.', ephemeral: true });
      }
      const { minBet, maxBet } = getTaixiuLimits(config);
      const currency = sessBefore.currency || 'silver';
      const betRes = await store.placeTaixiuBetAtomic({
        guildId: interaction.guild.id,
        messageId,
        userId: interaction.user.id,
        betKey,
        amount,
        minBet: sessBefore.minBet ?? minBet,
        maxBet: sessBefore.maxBet ?? maxBet,
        maxSides: sessBefore.maxSides ?? TAIXIU_MAX_SIDES_PER_USER,
        opId: `txbet:${interaction.id ?? crypto.randomUUID()}`,
        nowMs: Date.now(),
      });

      if (!betRes.ok) {
        return respondModal({
          content: formatBetError(betRes.error, betRes, config, currency),
          ephemeral: true,
        });
      }

      const label = TAIXIU_DOOR_LABELS[betKey] ?? betKey;
      const replyRes = await respondModal({
        content: `✅ Đã đặt **${formatCurrency(config, currency, amount)}** vào ${label} *(tổng cửa này: ${formatCurrency(config, currency, betRes.doorAmount ?? amount)})*.`,
        ephemeral: true,
      });

      const history = await store.getTaixiuHistory(interaction.guild.id, TAIXIU_HISTORY_LIMIT).catch(() => []);
      const targetMsg = interaction.message?.edit
        ? interaction.message
        : await interaction.channel?.messages?.fetch?.(messageId).catch(() => null);
      if (targetMsg?.edit && betRes.session) {
        await targetMsg.edit(buildTaixiuTablePayload(config, betRes.session, { history, phase: 'open' })).catch(() => null);
      }
      return replyRes;
    } catch (err) {
      console.error('[taixiu] Modal submit error:', err?.message ?? err);
      return respondModal({ content: '❌ Đã xảy ra lỗi khi đặt cược, vui lòng thử lại.', ephemeral: true }).catch(() => null);
    }
  }

  if (customId === 'tx:reveal') {
    const sess = await store.getGameSession(interaction.guild.id, 'taixiu', interaction.message.id);
    if (!sess) {
      return interaction.reply({ content: '❌ Bàn Tài Xỉu không còn tồn tại.', ephemeral: true });
    }
    const isAdmin = Boolean(
      interaction.memberPermissions?.has?.(PermissionFlagsBits.Administrator) ||
      interaction.memberPermissions?.has?.(PermissionFlagsBits.ManageGuild) ||
      interaction.member?.permissions?.has?.(PermissionFlagsBits.Administrator) ||
      interaction.member?.permissions?.has?.(PermissionFlagsBits.ManageGuild)
    );
    if (interaction.user.id !== sess.hostId && !isAdmin) {
      return interaction.reply({ content: '❌ Chỉ **chủ bàn** hoặc **Admin/Manage Server** mới được khui bát sớm.', ephemeral: true });
    }
    if (sess.state !== 'open') {
      return interaction.reply({ content: '⏳ Bàn này đang hoặc đã được khui rồi.', ephemeral: true });
    }
    await interaction.deferUpdate?.().catch(() => null);
    await settleTaixiuTable(client, config, interaction.guild.id, interaction.channel.id, interaction.message.id, { forceEarly: true });
    return;
  }

  return interaction.reply({ content: '❌ Thao tác Tài Xỉu không hợp lệ.', ephemeral: true });
}
