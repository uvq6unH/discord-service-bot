import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { translations } from '../dashboard/src/shared/i18n/translations.js';

const DASHBOARD_SRC = path.resolve(process.cwd(), 'dashboard/src');
const VI_DIACRITIC_RE = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđĐ]/;
const ALIEN_VAR_RE = /var\(--(?:green|red|yellow|amber|green-dim|red-dim|yellow-dim|accent-cyan)\)/;
const DOMAIN_VAR_RE = /var\(--accent-(?:core|riot|music|reminder)\)/;
const HEX_RE = /#[0-9a-fA-F]{3,8}\b/g;
const RGB_RE = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/g;

function walkFiles(dir, exts) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (exts.some(ext => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results;
}

function isCommentLine(line) {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('{/*');
}

function isGrayHex(hex) {
  const body = hex.slice(1).toLowerCase();
  if (body.length === 3) return body[0] === body[1] && body[1] === body[2];
  if (body.length >= 6) return body.slice(0, 2) === body.slice(2, 4) && body.slice(2, 4) === body.slice(4, 6);
  return false;
}

describe('Dashboard i18n separation & strict domain monochrome theme', () => {
  const sourceFiles = walkFiles(DASHBOARD_SRC, ['.js', '.jsx', '.ts', '.tsx', '.css']);
  const scriptFiles = sourceFiles.filter(f => !f.endsWith('.css'));

  it('maintains exact 1:1 key parity between translations.en and translations.vi', () => {
    const enKeys = Object.keys(translations.en);
    const viKeys = Object.keys(translations.vi);

    const missingInVi = enKeys.filter(k => !(k in translations.vi));
    const missingInEn = viKeys.filter(k => !(k in translations.en));

    expect(missingInVi).toEqual([]);
    expect(missingInEn).toEqual([]);
  });

  it('contains zero Vietnamese characters in translations.en values', () => {
    const leaks = Object.entries(translations.en)
      .filter(([, value]) => VI_DIACRITIC_RE.test(String(value)))
      .map(([key, value]) => ({ key, value }));

    expect(leaks).toEqual([]);
  });

  it('has every t(...) key and dynamic config label defined in both EN and VI dictionaries', () => {
    const usedKeys = new Set([
      // Navigation domain descriptions (navigation.config.ts)
      'Discord Server Administration',
      'Server Utilities & Reminders',
      'League & TFT Trackers',
      'Lavalink Audio & VoiceMaster VC Engine',
      // Reminder presets (reminder.service.js)
      'News / General announcements',
      'Standup / Team discussion',
      'Due date / Progress report',
      'Gaming / Server hangout',
      'Rest / Coffee / Hydration break',
      'Party / Mini game / Giveaway',
      'Lunch / Dinner / Meal break',
      'Server maintenance / System update',
      '📢 Announcement',
      '👥 Meeting',
      '⏰ Deadline',
      '🎮 Gaming',
      '☕ Break',
      '🎉 Event',
      '🍱 Meal',
      '🛡️ Maintenance',
      // Counter types (UtilityServices.jsx)
      '👥 Total Members',
      '👤 Human Users (Excl. Bots)',
      '🤖 Bots / Apps Count',
      '🛡️ Total Roles',
      '💬 Total Channels',
      '📝 Text Channels',
      '🔊 Voice Channels',
      '📁 Category Channels',
      '📢 Announcement Channels',
      '🎙️ Stage Channels',
      '🎖️ Members with Role',
      '⚪ Members without Role',
      '😃 Total Emojis',
      '🚀 Nitro Boosts',
      '⭐ Nitro Boost Tier',
      '🟢 Estimated Online Members',
      '⚪ Estimated Offline Members',
      '📌 Static Text',
    ]);

    const tCallRe = /\bt\(\s*(['"`])((?:\\.|(?!\1).)*)\1\s*(?:,|\))/g;
    for (const file of scriptFiles) {
      const rel = path.relative(DASHBOARD_SRC, file).replace(/\\/g, '/');
      if (rel === 'shared/i18n/translations.js') continue;
      const content = fs.readFileSync(file, 'utf8');
      let match;
      while ((match = tCallRe.exec(content)) !== null) {
        const key = match[2].replace(/\\'/g, "'").replace(/\\"/g, '"');
        if (key && !key.includes('${')) {
          usedKeys.add(key);
        }
      }
    }

    const missingEn = [...usedKeys].filter(k => !(k in translations.en));
    const missingVi = [...usedKeys].filter(k => !(k in translations.vi));

    expect(missingEn).toEqual([]);
    expect(missingVi).toEqual([]);
  });

  it('contains zero hardcoded Vietnamese strings outside shared/i18n/translations.js', () => {
    const violations = [];
    for (const file of sourceFiles) {
      const rel = path.relative(DASHBOARD_SRC, file).replace(/\\/g, '/');
      if (rel === 'shared/i18n/translations.js') continue;
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (isCommentLine(line)) return;
        if (VI_DIACRITIC_RE.test(line)) {
          violations.push(`${rel}:${idx + 1} -> ${line.trim()}`);
        }
      });
    }

    expect(violations).toEqual([]);
  });

  it('enforces strict domain monochrome theme with zero alien color leaks', () => {
    const violations = [];
    const allowedDomainVarFiles = new Set([
      'design/index.css',
      'shared/navigation/navigation.config.ts',
      'shared/navigation/DomainRail.jsx',
    ]);

    for (const file of sourceFiles) {
      const rel = path.relative(DASHBOARD_SRC, file).replace(/\\/g, '/');
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (isCommentLine(line)) return;

        if (rel !== 'design/index.css' && ALIEN_VAR_RE.test(line)) {
          violations.push(`ALIEN_VAR ${rel}:${idx + 1} -> ${line.trim()}`);
        }

        if (!allowedDomainVarFiles.has(rel) && DOMAIN_VAR_RE.test(line)) {
          violations.push(`DOMAIN_VAR ${rel}:${idx + 1} -> ${line.trim()}`);
        }

        // Only index.css token definitions and Moderation.jsx Discord embed color presets allow chromatic literals
        if (rel !== 'design/index.css' && rel !== 'domains/core/pages/Moderation.jsx') {
          const hexes = line.match(HEX_RE) || [];
          const nonGrayHexes = hexes.filter(h => !isGrayHex(h));
          if (nonGrayHexes.length > 0) {
            violations.push(`CHROMATIC_HEX ${rel}:${idx + 1} (${nonGrayHexes.join(',')}) -> ${line.trim()}`);
          }

          RGB_RE.lastIndex = 0;
          let rgbMatch;
          while ((rgbMatch = RGB_RE.exec(line)) !== null) {
            const r = Number(rgbMatch[1]);
            const g = Number(rgbMatch[2]);
            const b = Number(rgbMatch[3]);
            if (!(r === g && g === b)) {
              violations.push(`CHROMATIC_RGB ${rel}:${idx + 1} (${rgbMatch[0]}) -> ${line.trim()}`);
            }
          }
        }
      });
    }

    expect(violations).toEqual([]);
  });

  it('defines html[data-domain] theme mirrors and maps legacy status vars to var(--accent) in index.css', () => {
    const css = fs.readFileSync(path.join(DASHBOARD_SRC, 'design/index.css'), 'utf8');
    for (const domain of ['core', 'riot', 'music', 'reminder', 'utility', 'ai']) {
      expect(css).toContain(`html[data-domain='${domain}']`);
    }
    for (const legacyVar of ['--green', '--yellow', '--red', '--amber']) {
      expect(css).toContain(`${legacyVar}: var(--accent);`);
    }
  });
});
