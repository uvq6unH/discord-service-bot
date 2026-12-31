import crypto from 'node:crypto';

export const TAIXIU_MAX_SIDES_PER_USER = 3;
export const TAIXIU_DEFAULT_DURATION_S = 30;
export const TAIXIU_MIN_DURATION_S = 15;
export const TAIXIU_MAX_DURATION_S = 60;
export const TAIXIU_REFUND_GRACE_MS = 20_000;
export const TAIXIU_SETTLE_LEASE_MS = 30_000;
export const TAIXIU_HISTORY_LIMIT = 12;

export const TAIXIU_TOTAL_MULTIPLIERS = {
  4: 60,
  5: 30,
  6: 18,
  7: 12,
  8: 9,
  9: 7,
  10: 7,
  11: 7,
  12: 7,
  13: 9,
  14: 12,
  15: 18,
  16: 30,
  17: 60,
};

export const TAIXIU_DOOR_LABELS = {
  tai: '🔥 Tài (11–17)',
  xiu: '❄️ Xỉu (4–10)',
  chan: '2️⃣ Chẵn',
  le: '1️⃣ Lẻ',
  bao: '💥 Bão bất kỳ',
  ...Object.fromEntries(
    Object.keys(TAIXIU_TOTAL_MULTIPLIERS).map((n) => [`sum_${n}`, `🎯 Tổng ${n}`])
  ),
};

export function normalizeTaixiuBetKey(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (['tai', 'tài', 'big', 'high'].includes(s)) return 'tai';
  if (['xiu', 'xỉu', 'small', 'low'].includes(s)) return 'xiu';
  if (['chan', 'chẵn', 'even'].includes(s)) return 'chan';
  if (['le', 'lẻ', 'odd'].includes(s)) return 'le';
  if (['bao', 'bão', 'triple', 'anytriple', 'any_triple'].includes(s)) return 'bao';
  const sumMatch = /^(?:sum_)?(\d{1,2})$/.exec(s);
  if (sumMatch) {
    const n = Number(sumMatch[1]);
    if (n >= 4 && n <= 17) return `sum_${n}`;
  }
  return null;
}

export function isValidTaixiuBetKey(key) {
  if (typeof key !== 'string') return false;
  if (['tai', 'xiu', 'chan', 'le', 'bao'].includes(key)) return true;
  const m = /^sum_(\d{1,2})$/.exec(key);
  if (!m) return false;
  const n = Number(m[1]);
  return n >= 4 && n <= 17;
}

export function getTaixiuDoorMultiplierLabel(betKey) {
  if (['tai', 'xiu', 'chan', 'le'].includes(betKey)) return '2x';
  if (betKey === 'bao') return '30x';
  if (betKey?.startsWith('sum_')) {
    const n = Number(betKey.slice(4));
    const mult = TAIXIU_TOTAL_MULTIPLIERS[n];
    return mult ? `${mult}x` : '?';
  }
  return '?';
}

export function rollTaixiuDice() {
  return [
    crypto.randomInt(1, 7),
    crypto.randomInt(1, 7),
    crypto.randomInt(1, 7),
  ];
}

export function evaluateTaixiuRoll(dice) {
  const clean = Array.isArray(dice) && dice.length === 3
    ? dice.map((d) => Math.max(1, Math.min(6, Math.floor(Number(d) || 1))))
    : [1, 1, 1];
  const [d1, d2, d3] = clean;
  const total = d1 + d2 + d3;
  const isTriple = d1 === d2 && d2 === d3;
  const category = isTriple ? 'bao' : (total >= 11 ? 'tai' : 'xiu');
  const parity = total % 2 === 0 ? 'chan' : 'le';
  return { dice: clean, total, isTriple, category, parity };
}

/**
 * Standard Sic Bo payout multiplier (total return including stake):
 * - Triple beats tai/xiu/chan/le (returns 0).
 * - Triple pays 30x on `bao`.
 * - Exact totals (sum_4..sum_17) pay even on triple (e.g. sum_6 wins 18x on 2-2-2).
 */
export function getTaixiuBetMultiplier(betKey, rollEval) {
  if (!rollEval || !isValidTaixiuBetKey(betKey)) return 0;
  if (betKey === 'bao') return rollEval.isTriple ? 30 : 0;
  if (betKey === 'tai') return !rollEval.isTriple && rollEval.total >= 11 && rollEval.total <= 17 ? 2 : 0;
  if (betKey === 'xiu') return !rollEval.isTriple && rollEval.total >= 4 && rollEval.total <= 10 ? 2 : 0;
  if (betKey === 'chan') return !rollEval.isTriple && rollEval.total % 2 === 0 ? 2 : 0;
  if (betKey === 'le') return !rollEval.isTriple && rollEval.total % 2 !== 0 ? 2 : 0;
  if (betKey.startsWith('sum_')) {
    const n = Number(betKey.slice(4));
    return rollEval.total === n ? (TAIXIU_TOTAL_MULTIPLIERS[n] ?? 0) : 0;
  }
  return 0;
}

export function computeTaixiuPayouts(betsMap, roll) {
  const rollEval = evaluateTaixiuRoll(roll);
  const entries = betsMap && typeof betsMap === 'object' ? Object.entries(betsMap) : [];
  const users = [];
  let totalPool = 0;
  let totalPayout = 0;

  for (const [userId, userBets] of entries) {
    if (!userBets || typeof userBets !== 'object') continue;
    let userTotalBet = 0;
    let userTotalPayout = 0;
    const doors = [];
    for (const [betKey, rawAmount] of Object.entries(userBets)) {
      const amount = Math.floor(Number(rawAmount) || 0);
      if (amount <= 0) continue;
      const multiplier = getTaixiuBetMultiplier(betKey, rollEval);
      const payout = multiplier > 0 ? amount * multiplier : 0;
      userTotalBet += amount;
      userTotalPayout += payout;
      doors.push({ betKey, amount, multiplier, payout });
    }
    if (userTotalBet <= 0) continue;
    totalPool += userTotalBet;
    totalPayout += userTotalPayout;
    users.push({
      userId,
      totalBet: userTotalBet,
      totalPayout: userTotalPayout,
      net: userTotalPayout - userTotalBet,
      doors,
    });
  }

  return { rollEval, users, totalPool, totalPayout };
}

export function computeTaixiuTotalStakes(betsMap) {
  const entries = betsMap && typeof betsMap === 'object' ? Object.entries(betsMap) : [];
  const out = [];
  for (const [userId, userBets] of entries) {
    if (!userBets || typeof userBets !== 'object') continue;
    let totalBet = 0;
    for (const rawAmount of Object.values(userBets)) {
      const amount = Math.floor(Number(rawAmount) || 0);
      if (amount > 0) totalBet += amount;
    }
    if (totalBet > 0) out.push({ userId, amount: totalBet });
  }
  return out;
}
