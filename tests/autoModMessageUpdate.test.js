import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  runAutoMod,
  handleAutoModMessageUpdate,
  _resetAntiSpamForTest,
  ANTI_SPAM_MAX_MESSAGES,
} from '../src/bot/autoMod.js';

function makeConfig(overrides = {}) {
  return {
    enabled: true,
    autoModEnabled: true,
    antiLinkEnabled: true,
    deleteBlockedMessages: true,
    badWords: ['badword'],
    blockedMessage: 'Blocked {user}',
    commands: [],
    logChannelId: null,
    moderation: { antiSpam: true },
    ...overrides,
  };
}

function makeMessage(overrides = {}) {
  return {
    id: 'm1',
    partial: false,
    content: 'hello world',
    editedTimestamp: Date.now(),
    guild: { id: '111111111111111101', name: 'Test Guild', channels: { cache: new Map() } },
    channel: { id: '222222222222222201', send: vi.fn(async () => null) },
    author: { id: '333333333333333301', username: 'Alice', tag: 'Alice#0001', bot: false },
    member: { permissions: { has: () => false } },
    delete: vi.fn(async () => null),
    ...overrides,
  };
}

const mockClient = { ws: { ping: 42 } };

describe('AutoMod on MessageUpdate (edited messages)', () => {
  beforeEach(() => {
    _resetAntiSpamForTest();
  });

  it('blocks edited messages containing bad words or links and deletes them', async () => {
    const configStore = { getGuildConfig: vi.fn(async () => makeConfig()) };
    const oldMsg = makeMessage({ content: 'completely clean', editedTimestamp: null });
    const badMsg = makeMessage({ content: 'now contains badword' });

    const blockedBad = await handleAutoModMessageUpdate(oldMsg, badMsg, { configStore, client: mockClient });
    expect(blockedBad).toBe(true);
    expect(badMsg.delete).toHaveBeenCalledTimes(1);
    expect(badMsg.channel.send).toHaveBeenCalledTimes(1);

    const linkMsg = makeMessage({ content: 'check https://evil.example.com/spam' });
    const blockedLink = await handleAutoModMessageUpdate(oldMsg, linkMsg, { configStore, client: mockClient });
    expect(blockedLink).toBe(true);
    expect(linkMsg.delete).toHaveBeenCalledTimes(1);
  });

  it('fetches partial newMessage and blocks if editedTimestamp is set and content violates rules', async () => {
    const configStore = { getGuildConfig: vi.fn(async () => makeConfig()) };
    const fetchedMsg = makeMessage({ content: 'edited badword', editedTimestamp: Date.now() });
    const partialNew = {
      partial: true,
      fetch: vi.fn(async () => fetchedMsg),
    };

    const blocked = await handleAutoModMessageUpdate({ partial: true }, partialNew, { configStore, client: mockClient });
    expect(partialNew.fetch).toHaveBeenCalledTimes(1);
    expect(blocked).toBe(true);
    expect(fetchedMsg.delete).toHaveBeenCalledTimes(1);
  });

  it('skips partial updates without editedTimestamp (embed unfurl / metadata update)', async () => {
    const configStore = { getGuildConfig: vi.fn(async () => makeConfig()) };
    const fetchedMsg = makeMessage({ content: 'badword', editedTimestamp: null });
    const partialNew = {
      partial: true,
      fetch: vi.fn(async () => fetchedMsg),
    };

    const blocked = await handleAutoModMessageUpdate({ partial: true }, partialNew, { configStore, client: mockClient });
    expect(blocked).toBe(false);
    expect(configStore.getGuildConfig).not.toHaveBeenCalled();
    expect(fetchedMsg.delete).not.toHaveBeenCalled();
  });

  it('skips non-partial embed-only updates where content did not change', async () => {
    const configStore = { getGuildConfig: vi.fn(async () => makeConfig()) };
    const oldMsg = makeMessage({ content: 'same text with badword', editedTimestamp: null });
    const newMsg = makeMessage({ content: 'same text with badword', editedTimestamp: Date.now() });

    const blocked = await handleAutoModMessageUpdate(oldMsg, newMsg, { configStore, client: {} });
    expect(blocked).toBe(false);
    expect(configStore.getGuildConfig).not.toHaveBeenCalled();
    expect(newMsg.delete).not.toHaveBeenCalled();
  });

  it('skips bot edits and DM edits', async () => {
    const configStore = { getGuildConfig: vi.fn(async () => makeConfig()) };
    const botMsg = makeMessage({ content: 'badword', author: { id: '999', bot: true } });
    const dmMsg = makeMessage({ content: 'badword', guild: null });

    expect(await handleAutoModMessageUpdate(null, botMsg, { configStore, client: {} })).toBe(false);
    expect(await handleAutoModMessageUpdate(null, dmMsg, { configStore, client: {} })).toBe(false);
    expect(configStore.getGuildConfig).not.toHaveBeenCalled();
  });

  it('does not count message edits toward the anti-spam counter', async () => {
    const config = makeConfig({ badWords: [], antiLinkEnabled: false });
    const configStore = { getGuildConfig: vi.fn(async () => config) };

    for (let i = 0; i < ANTI_SPAM_MAX_MESSAGES * 2; i += 1) {
      const oldMsg = makeMessage({ content: `old ${i}`, editedTimestamp: null });
      const newMsg = makeMessage({ content: `new ${i}`, editedTimestamp: Date.now() });
      const blocked = await handleAutoModMessageUpdate(oldMsg, newMsg, { configStore, client: {} });
      expect(blocked).toBe(false);
    }

    // A single subsequent normal MessageCreate must NOT trigger spam because edits didn't count
    const normalCreate = makeMessage({ content: 'normal first message', editedTimestamp: null });
    expect(await runAutoMod(normalCreate, config, {})).toBe(false);
  });
});
