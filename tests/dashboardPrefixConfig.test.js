import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_PREFIX,
  PREFIX_PRESETS,
  commandService,
} from '../dashboard/src/domains/core/services/command.service.js';
import { ConfigStore } from '../src/configStore.js';

function createInMemoryRedis() {
  const store = new Map();
  const hashes = new Map();
  const sets = new Map();
  return {
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async set(key, value) {
      store.set(key, String(value));
      return 'OK';
    },
    async del(key) {
      store.delete(key);
      hashes.delete(key);
      sets.delete(key);
      return 1;
    },
    async mget(...keys) {
      const flat = Array.isArray(keys[0]) ? keys[0] : keys;
      return flat.map((k) => (store.has(k) ? store.get(k) : null));
    },
    async sadd(key, ...members) {
      if (!sets.has(key)) sets.set(key, new Set());
      const s = sets.get(key);
      let added = 0;
      for (const m of members) {
        if (!s.has(String(m))) {
          s.add(String(m));
          added += 1;
        }
      }
      return added;
    },
    async srem(key, ...members) {
      const s = sets.get(key);
      if (!s) return 0;
      let removed = 0;
      for (const m of members) {
        if (s.delete(String(m))) removed += 1;
      }
      return removed;
    },
    async smembers(key) {
      const s = sets.get(key);
      return s ? Array.from(s) : [];
    },
    async hget(key, field) {
      return hashes.get(key)?.get(String(field)) ?? null;
    },
    async hset(key, field, value) {
      if (!hashes.has(key)) hashes.set(key, new Map());
      hashes.get(key).set(String(field), String(value));
      return 1;
    },
    async hgetall(key) {
      const h = hashes.get(key);
      return h ? Object.fromEntries(h.entries()) : {};
    },
    async eval() {
      return 1;
    },
  };
}

describe('Dashboard bot command prefix configuration', () => {
  it('commandService.validatePrefix strips whitespace, caps length at 5, and preserves symbols', () => {
    expect(DEFAULT_PREFIX).toBe('/');
    expect(PREFIX_PRESETS).toEqual(['/', '!', '?', '.', '$', '>']);
    expect(commandService.validatePrefix('  ?  ')).toBe('?');
    expect(commandService.validatePrefix('a b\tc')).toBe('abc');
    expect(commandService.validatePrefix('>>!!??')).toBe('>>!!?');
    expect(commandService.validatePrefix('')).toBe('');
    expect(commandService.validatePrefix(null)).toBe('');
    expect(commandService.validatePrefix('$')).toBe('$');
  });

  it('ConfigStore.updateGuildConfig strips internal/outer whitespace, caps at 5, and falls back to !', async () => {
    const store = new ConfigStore(null, { redis: createInMemoryRedis() });
    await store.ready;

    const spaced = await store.updateGuildConfig('guild_prefix_1', { prefix: '  a b  ' });
    expect(spaced.prefix).toBe('ab');

    const tooLong = await store.updateGuildConfig('guild_prefix_1', { prefix: '!@#$%^&*' });
    expect(tooLong.prefix).toBe('!@#$%');

    const empty = await store.updateGuildConfig('guild_prefix_1', { prefix: '   ' });
    expect(empty.prefix).toBe('/');
  });

  it('Commands.jsx wires the editable prefix input and Overview.jsx links to highlight=prefix', () => {
    const commandsSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'dashboard/src/domains/core/pages/Commands.jsx'),
      'utf8'
    );
    const overviewSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'dashboard/src/domains/core/pages/Overview.jsx'),
      'utf8'
    );

    expect(commandsSrc).toContain('id="bot-command-prefix"');
    expect(commandsSrc).toContain('handlePrefixChange');
    expect(commandsSrc).toContain('handlePrefixBlur');
    expect(commandsSrc).toContain("highlight === 'prefix'");
    expect(overviewSrc).toContain("highlight: 'prefix'");
  });
});
