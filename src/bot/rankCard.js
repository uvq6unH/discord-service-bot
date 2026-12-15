import path from 'node:path';
import { Jimp, loadFont } from 'jimp';

let _fontsPromise = null;

function getRankCardFonts() {
  if (!_fontsPromise) {
    const f32Path = path.resolve(process.cwd(), 'assets/fonts/open-sans-32-white/open-sans-32-white.fnt');
    const f16Path = path.resolve(process.cwd(), 'assets/fonts/open-sans-16-white/open-sans-16-white.fnt');
    _fontsPromise = Promise.all([loadFont(f32Path), loadFont(f16Path)]).catch((err) => {
      _fontsPromise = null;
      throw err;
    });
  }
  return _fontsPromise;
}

function sanitizeCardText(str) {
  return String(str ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^ -~]/g, '')
    .trim();
}

/**
 * Compute level, current-level XP threshold, next-level threshold, and progress ratio.
 */
export function calculateLevelProgress(xp, xpBase = 100, xpExponent = 2.0) {
  const safeXp = Math.max(0, Math.floor(Number(xp) || 0));
  const base = Number(xpBase) > 0 ? Number(xpBase) : 100;
  const exp = Number(xpExponent) > 0 ? Number(xpExponent) : 2.0;

  const level = Math.floor(Math.pow(safeXp / base, 1 / exp));
  const currentLevelXp = level <= 0 ? 0 : Math.floor(base * Math.pow(level, exp));
  const nextLevelXp = Math.max(currentLevelXp + 1, Math.ceil(base * Math.pow(level + 1, exp)));
  const intoLevelXp = Math.max(0, safeXp - currentLevelXp);
  const neededXp = Math.max(1, nextLevelXp - currentLevelXp);
  const percent = Math.max(0, Math.min(1, intoLevelXp / neededXp));

  return {
    level,
    xp: safeXp,
    currentLevelXp,
    nextLevelXp,
    intoLevelXp,
    neededXp,
    percent,
  };
}

/**
 * Render an 800x240 PNG Rank Card buffer using Jimp and local bitmap fonts.
 */
export async function renderRankCardBuffer({
  username = 'Member',
  avatarUrl = null,
  xp = 0,
  rankPosition = null,
  xpBase = 100,
  xpExponent = 2.0,
}) {
  const WIDTH = 800;
  const HEIGHT = 240;

  const card = new Jimp({ width: WIDTH, height: HEIGHT, color: 0x111827ff });

  // Inner dark panel
  const inner = new Jimp({ width: WIDTH - 28, height: HEIGHT - 28, color: 0x1e293bff });
  card.composite(inner, 14, 14);

  // Left accent bar
  const accent = new Jimp({ width: 8, height: HEIGHT - 28, color: 0x5865f2ff });
  card.composite(accent, 14, 14);

  // Avatar frame + optional remote avatar fetch (bounded to 3s, non-fatal)
  const avatarFrame = new Jimp({ width: 136, height: 136, color: 0x5865f2ff });
  card.composite(avatarFrame, 46, 52);

  let avatarImg = null;
  if (avatarUrl && typeof avatarUrl === 'string' && /^https?:\/\//i.test(avatarUrl)) {
    try {
      avatarImg = await Promise.race([
        Jimp.read(avatarUrl),
        new Promise((_, reject) => setTimeout(() => reject(new Error('avatar_timeout')), 3_000)),
      ]);
      if (avatarImg) {
        avatarImg.resize({ w: 128, h: 128 });
        card.composite(avatarImg, 50, 56);
      }
    } catch {
      avatarImg = null;
    }
  }
  if (!avatarImg) {
    const placeholder = new Jimp({ width: 128, height: 128, color: 0x334155ff });
    card.composite(placeholder, 50, 56);
  }

  // XP Progress bar background + filled bar
  const BAR_X = 216;
  const BAR_Y = 158;
  const BAR_W = 532;
  const BAR_H = 26;

  const progress = calculateLevelProgress(xp, xpBase, xpExponent);
  const trackBg = new Jimp({ width: BAR_W, height: BAR_H, color: 0x0f172aff });
  card.composite(trackBg, BAR_X, BAR_Y);

  const filledW = Math.max(progress.percent > 0 ? 10 : 0, Math.round(BAR_W * progress.percent));
  if (filledW > 0) {
    const trackFill = new Jimp({ width: filledW, height: BAR_H, color: 0x3ba55dff });
    card.composite(trackFill, BAR_X, BAR_Y);
  }

  const [font32, font16] = await getRankCardFonts();
  const cleanName = (sanitizeCardText(username) || 'Discord Member').slice(0, 22);
  const rankBadge = Number.isInteger(rankPosition) && rankPosition > 0
    ? `RANK #${rankPosition}  |  LEVEL ${progress.level}`
    : `LEVEL ${progress.level}`;
  const pctInt = Math.round(progress.percent * 100);
  const xpLine = `${progress.intoLevelXp.toLocaleString('en-US')} / ${progress.neededXp.toLocaleString('en-US')} XP (${pctInt}%)  •  Total: ${progress.xp.toLocaleString('en-US')} XP`;

  card.print({ font: font32, x: BAR_X, y: 50, text: cleanName });
  card.print({ font: font16, x: BAR_X, y: 98, text: rankBadge });
  card.print({ font: font16, x: BAR_X, y: 126, text: sanitizeCardText(xpLine) });

  return card.getBuffer('image/png');
}
