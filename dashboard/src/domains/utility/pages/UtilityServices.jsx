import React, { useState, useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import Workspace, { HeaderZone, StatusZone, KpiTile } from '../../../shared/layouts/Workspace.jsx';
import Panel from '../../../shared/primitives/Panel.jsx';
import DataSlab from '../../../shared/primitives/DataSlab.jsx';
import MasonryGrid from '../../../shared/primitives/MasonryGrid.jsx';
import CommandConfigRow from '../../../shared/components/CommandConfigRow.jsx';
import { useCommands } from '../../core/hooks/useCommands.js';
import { useGuild } from '../../../shared/hooks/useGuild.js';
import { useLanguage } from '../../../shared/context/LanguageContext.jsx';
import { useNotify } from '../../../shared/context/NotificationContext.jsx';
import { apiFetch } from '../../../api.js';
import { Wrench, Mic, Languages, BellRing, BarChart3, Plus, Trash2, Flame, Check, AlertTriangle, RefreshCw } from 'lucide-react';

const UTILITY_TYPES = ['translate', 'duolingo'];

const DEFAULT_SOCIAL_FIX = {
  enabled: true,
  suppressOriginalEmbed: true,
  platforms: {
    tiktok: true,
    twitter: true,
    instagram: true,
    facebook: true,
    reddit: true,
    threads: true,
  },
  ignoredChannelIds: [],
};

const SOCIAL_PLATFORM_OPTIONS = [
  { key: 'tiktok', label: 'TikTok', hint: 'tiktokez.com' },
  { key: 'twitter', label: 'X / Twitter', hint: 'fixupx.com' },
  { key: 'instagram', label: 'Instagram', hint: 'oginstagram.com' },
  { key: 'facebook', label: 'Facebook', hint: 'facebed.com' },
  { key: 'reddit', label: 'Reddit', hint: 'redditez.com' },
  { key: 'threads', label: 'Threads', hint: 'fzthreads.com' },
];

const BUILTIN_COMMAND_NAMES = new Set([
  'ping', 'help', 'config', 'server', 'user', 'avatar', 'say', 'announce', 'translate', 'duolingo',
  'purge', 'warn', 'kick', 'ban', 'timeout', 'warnings', 'clearwarns', 'ticketpanel', 'rolepanel',
  'rank', 'leaderboard', 'balance', 'daily', 'lsd', 'lolprofile', 'lolmatch', 'lolchamp', 'lolitem',
  'lolrunes', 'lolpatch', 'lollink', 'lolunlink', 'tftlsd', 'tftprofile', 'tftmatch', 'tftlink',
  'tftunlink', 'lolquiz', 'play', 'skip', 'stop', 'pause', 'resume', 'loop', 'queue', 'np', 'volume', 'remove'
]);

function CustomCommandEditor({ commands, onChange }) {
  const customs = commands.filter(c => c.type === 'custom' && !BUILTIN_COMMAND_NAMES.has(c.name));
  const { t } = useLanguage();

  const add = () => onChange([
    ...commands,
    {
      type: 'custom',
      id: `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      name: '',
      description: '',
      response: '',
      enabled: true,
      allowedRoles: [],
    },
  ]);

  const matchesCmd = (c, targetKey) => {
    if (c.type !== 'custom') return false;
    if (targetKey && c.id) return c.id === targetKey;
    if (targetKey && c.name) return c.name === targetKey;
    return false;
  };

  const remove = (targetKey) => onChange(commands.filter(c => !matchesCmd(c, targetKey)));

  const update = (targetKey, field, val) =>
    onChange(commands.map(c =>
      matchesCmd(c, targetKey) ? { ...c, [field]: val } : c
    ));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
      {customs.length === 0 && (
        <p style={{ color: 'var(--text-3)', fontSize: '13px', fontFamily: 'var(--font-mono)' }}>
          {t("[ NO CUSTOM ROUTED COMMANDS ]")}
        </p>
      )}
      {customs.map((c, idx) => {
        const itemKey = c.id || c.name || `custom_${idx}`;
        return (
          <div key={itemKey} style={{
            background: 'var(--surface-1)',
            border: '1px solid var(--border)',
            padding: 'var(--space-4)',
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--space-3)'
          }}>
            <div className="custom-command-header-row">
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', color: 'var(--text-3)' }}>/</span>
              <input
                className="form-input"
                style={{ width: '150px', fontSize: '12px', fontFamily: 'var(--font-mono)' }}
                placeholder={t("command-handle")}
                value={c.name}
                onChange={e => update(itemKey, 'name', e.target.value.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9_-]/g, ''))}
              />
              <input
                className="form-input"
                style={{ flex: 1, fontSize: '12px' }}
                placeholder={t("Description metadata...")}
                value={c.description}
                onChange={e => update(itemKey, 'description', e.target.value)}
              />
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  className="toggle-switch__input"
                  checked={c.enabled ?? true}
                  onChange={e => update(itemKey, 'enabled', e.target.checked)}
                />
                <div className="toggle-switch__track">
                  <div className="toggle-switch__thumb" />
                </div>
              </label>
              <button className="btn btn--danger" onClick={() => remove(itemKey)} style={{ padding: 'var(--space-2) var(--space-3)' }}>
                ×
              </button>
            </div>
            <textarea
              className="form-input"
              rows={2}
              style={{ fontSize: '12px', fontFamily: 'var(--font-mono)' }}
              placeholder={t("Command Response template. Variables: {user} {args} {server} {prefix}")}
              value={c.response}
              onChange={e => update(itemKey, 'response', e.target.value)}
            />
          </div>
        );
      })}
      <button className="btn btn--secondary" style={{ alignSelf: 'flex-start' }} onClick={add}>
        {t("+ ADD CUSTOM COMMAND")}
      </button>
    </div>
  );
}

function AutoReplyEditor({ replies, onChange }) {
  const { t } = useLanguage();
  const add = () => onChange([...replies, { keyword: '', response: '' }]);
  const remove = (idx) => onChange(replies.filter((_, i) => i !== idx));
  const update = (idx, field, val) => {
    const next = [...replies];
    next[idx] = { ...next[idx], [field]: val };
    onChange(next);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
      {replies.length === 0 && (
        <p style={{ color: 'var(--text-3)', fontSize: '13px', fontFamily: 'var(--font-mono)' }}>
          {t("[ NO KEYWORD AUTO-REPLIES CONFIGURED ]")}
        </p>
      )}
      {replies.map((r, i) => (
        <div key={i} style={{
          background: 'var(--surface-1)',
          border: '1px solid var(--border)',
          padding: 'var(--space-4)',
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--space-3)'
        }}>
          <div className="auto-reply-header-row">
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-3)' }}>{t("KEYWORD")}</span>
            <input
              className="form-input"
              style={{ width: '180px', fontSize: '12px', fontFamily: 'var(--font-mono)' }}
              placeholder={t("Query trigger word...")}
              value={r.keyword}
              onChange={e => update(i, 'keyword', e.target.value.toLowerCase())}
            />
            <div style={{ flex: 1 }} />
            <button className="btn btn--danger" onClick={() => remove(i)} style={{ padding: 'var(--space-2) var(--space-3)' }}>
              ×
            </button>
          </div>
          <textarea
            className="form-input"
            rows={2}
            style={{ fontSize: '12px' }}
            placeholder={t("Reply content body payload...")}
            value={r.response}
            onChange={e => update(i, 'response', e.target.value)}
          />
        </div>
      ))}
      <button className="btn btn--secondary" style={{ alignSelf: 'flex-start' }} onClick={add}>
        {t("+ ADD AUTO-REPLY TRIGGER")}
      </button>
    </div>
  );
}

const COUNTER_TYPES = [
  { value: 'members', label: '👥 Total Members' },
  { value: 'users', label: '👤 Human Users (Excl. Bots)' },
  { value: 'bots', label: '🤖 Bots / Apps Count' },
  { value: 'roles', label: '🛡️ Total Roles' },
  { value: 'channels', label: '💬 Total Channels' },
  { value: 'textChannels', label: '📝 Text Channels' },
  { value: 'voiceChannels', label: '🔊 Voice Channels' },
  { value: 'categoryChannels', label: '📁 Category Channels' },
  { value: 'announcementChannels', label: '📢 Announcement Channels' },
  { value: 'stageChannels', label: '🎙️ Stage Channels' },
  { value: 'membersWithRole', label: '🎖️ Members with Role' },
  { value: 'membersWithoutRole', label: '⚪ Members without Role' },
  { value: 'emojis', label: '😃 Total Emojis' },
  { value: 'nitroBoosts', label: '🚀 Nitro Boosts' },
  { value: 'nitroBoostTier', label: '⭐ Nitro Boost Tier' },
  { value: 'onlineMembers', label: '🟢 Estimated Online Members' },
  { value: 'offlineMembers', label: '⚪ Estimated Offline Members' },
  { value: 'static', label: '📌 Static Text' }
];

const TEMPLATE_PRESETS = {
  members: '👥 Members: {count}',
  users: '👤 Users: {count}',
  bots: '🤖 Bots: {count}',
  roles: '🛡️ Roles: {count}',
  channels: '💬 Channels: {count}',
  textChannels: '📝 Text Channels: {count}',
  voiceChannels: '🔊 Voice Channels: {count}',
  categoryChannels: '📁 Categories: {count}',
  announcementChannels: '📢 Announcements: {count}',
  stageChannels: '🎙️ Stages: {count}',
  membersWithRole: '🎖️ Role Members: {count}',
  membersWithoutRole: '⚪ Non-Role Members: {count}',
  emojis: '😃 Emojis: {count}',
  nitroBoosts: '🚀 Boosts: {count}',
  nitroBoostTier: '⭐ Boost Tier: {count}',
  onlineMembers: '🟢 Online: {count}',
  offlineMembers: '⚪ Offline: {count}',
  static: '📌 Stat: {count}'
};

function stripEnrichedCounterFields(list) {
  return (Array.isArray(list) ? list : []).map((c) => {
    const {
      liveCount: _liveCount,
      formattedCount: _formattedCount,
      targetGoal: _targetGoal,
      formattedGoal: _formattedGoal,
      evaluatedName: _evaluatedName,
      channelExists: _channelExists,
      ...persisted
    } = c || {};
    return persisted;
  });
}

function CountersManager({ guildId, roles = [], onSyncConfig }) {
  const { t } = useLanguage();
  const notify = useNotify();
  const [counters, setCounters] = useState([]);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const pollTimerRef = useRef(null);
  const activeGuildIdRef = useRef(guildId);
  activeGuildIdRef.current = guildId;

  // Form state
  const [type, setType] = useState('members');
  const [channelNameTemplate, setChannelNameTemplate] = useState('👥 Members: {count}');
  const [isGoal, setIsGoal] = useState(false);
  const [goalsStr, setGoalsStr] = useState('100, 250, 500, 1000');
  const [roleId, setRoleId] = useState('');

  const stopPolling = () => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  const syncState = (list, configVersion, forGuildId = guildId) => {
    if (activeGuildIdRef.current !== forGuildId) return;
    setCounters(list);
    if (onSyncConfig) {
      onSyncConfig({
        counters: stripEnrichedCounterFields(list),
        ...(Number.isInteger(Number(configVersion)) ? { configVersion: Number(configVersion) } : {}),
      });
    }
  };

  const evaluatePending = (list) =>
    (Array.isArray(list) ? list : []).some((c) => c && c.enabled !== false && !c.channelExists && !c.lastSyncError);

  const startSyncPolling = () => {
    stopPolling();
    if (!guildId) return;
    let attempts = 0;
    const targetGuildId = guildId;
    pollTimerRef.current = setInterval(async () => {
      attempts += 1;
      try {
        const res = await apiFetch(`/api/guilds/${targetGuildId}/counters`);
        const data = await res.json();
        if (activeGuildIdRef.current !== targetGuildId) {
          stopPolling();
          return;
        }
        const list = data.counters || [];
        syncState(list, data.configVersion, targetGuildId);
        const stillPending = evaluatePending(list);
        const errored = list.find((c) => c && c.enabled !== false && !c.channelExists && c.lastSyncError);
        if (!stillPending || attempts >= 6) {
          stopPolling();
          if (errored) {
            notify.error(`${t('Channel creation failed')}: ${errored.lastSyncError}`, { id: 'counters-sync' });
          } else if (!stillPending && list.some((c) => c.enabled !== false && c.channelExists)) {
            notify.success(t('Counter channels synced to Discord!'), { id: 'counters-sync' });
          }
        }
      } catch {
        if (attempts >= 6) stopPolling();
      }
    }, 4000);
  };

  const loadCounters = async ({ allowAutoPoll = false } = {}) => {
    const targetGuildId = guildId;
    if (!targetGuildId) return;
    setLoading(true);
    try {
      const res = await apiFetch(`/api/guilds/${targetGuildId}/counters`);
      const data = await res.json();
      if (activeGuildIdRef.current !== targetGuildId) return;
      const list = data.counters || [];
      syncState(list, data.configVersion, targetGuildId);
      if (allowAutoPoll && evaluatePending(list)) {
        startSyncPolling();
      }
    } catch (err) {
      if (activeGuildIdRef.current !== targetGuildId) return;
      console.error('Failed to load counters:', err);
      notify.error(err?.message || t('Failed to load counter list.'), { id: 'counters-sync' });
    } finally {
      if (activeGuildIdRef.current === targetGuildId) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    stopPolling();
    loadCounters({ allowAutoPoll: true });
    return () => stopPolling();
  }, [guildId]);

  const handleSyncCounters = async () => {
    if (!guildId) return;
    setSyncing(true);
    try {
      const res = await apiFetch(`/api/guilds/${guildId}/counters/sync`, { method: 'POST' });
      const data = await res.json();
      if (data.error) {
        notify.error(data.error, { id: 'counters-sync' });
        return;
      }
      const list = data.counters || [];
      syncState(list, data.configVersion);
      notify.info(data.message || t('Sync command dispatched to bot, checking status...'), { id: 'counters-sync' });
      startSyncPolling();
    } catch (err) {
      notify.error(err?.message || t('Failed to request counter sync.'), { id: 'counters-sync' });
    } finally {
      setSyncing(false);
    }
  };

  const handleCreateCounter = async (e) => {
    e.preventDefault();
    if (!guildId || !type) return;

    const newCounter = {
      id: `counter_${type}_${Date.now()}`,
      type,
      channelNameTemplate: channelNameTemplate.trim() || (isGoal ? '🎯 Goal: {count}/{goal}' : '👥 Count: {count}'),
      isGoal,
      goals: isGoal ? goalsStr.split(',').map(g => parseInt(g.trim(), 10)).filter(n => !isNaN(n)) : [],
      currentGoalIndex: 0,
      roleId: ['membersWithRole', 'membersWithoutRole'].includes(type) ? roleId : '',
      enabled: true
    };

    setLoading(true);
    try {
      const res = await apiFetch(`/api/guilds/${guildId}/counters`, {
        method: 'POST',
        body: { counter: newCounter }
      });
      const data = await res.json();
      if (data.error) {
        notify.error(data.error, { id: 'counters-sync' });
      } else {
        const list = data.counters || [];
        syncState(list, data.configVersion);
        setChannelNameTemplate('👥 Members: {count}');
        setIsGoal(false);
        if (data.queued) {
          notify.info(t('Counter saved & creation queued for bot, waiting for sync...'), { id: 'counters-sync' });
          startSyncPolling();
        } else if (data.warning) {
          notify.error(t('Counter saved, but Redis queue is unavailable to dispatch to bot.'), { id: 'counters-sync' });
        }
      }
    } catch (err) {
      console.error('Error creating counter:', err);
      notify.error(err?.message || t('Failed to create counter.'), { id: 'counters-sync' });
    } finally {
      setLoading(false);
    }
  };

  const handleDeleteCounter = async (counterId) => {
    if (!guildId) return;
    setLoading(true);
    try {
      const res = await apiFetch(`/api/guilds/${guildId}/counters/${counterId}`, {
        method: 'DELETE'
      });
      const data = await res.json();
      if (!data.error) {
        const list = data.counters || [];
        syncState(list, data.configVersion);
        notify.success(t('Counter deleted.'), { id: 'counters-sync' });
      } else {
        notify.error(data.error, { id: 'counters-sync' });
      }
    } catch (err) {
      console.error('Error deleting counter:', err);
      notify.error(err?.message || t('Failed to delete counter.'), { id: 'counters-sync' });
    } finally {
      setLoading(false);
    }
  };

  const handleToggleCounter = async (counter) => {
    const updated = { ...counter, enabled: !counter.enabled };
    try {
      const res = await apiFetch(`/api/guilds/${guildId}/counters`, {
        method: 'POST',
        body: { counter: updated }
      });
      const data = await res.json();
      if (!data.error) {
        syncState(data.counters || [], data.configVersion);
        if (data.queued) startSyncPolling();
      } else {
        notify.error(data.error, { id: 'counters-sync' });
      }
    } catch (err) {
      console.error('Error toggling counter:', err);
      notify.error(err?.message || t('Failed to update counter status.'), { id: 'counters-sync' });
    }
  };

  const insertTag = (tag) => {
    if (!channelNameTemplate.includes(tag)) {
      setChannelNameTemplate(prev => `${prev} ${tag}`.trim());
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
      {/* Top Header & Sync Buttons */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 'var(--space-3)' }}>
        <div>
          <div style={{ fontFamily: 'var(--font-mono)', fontWeight: 'bold', fontSize: '13px', color: 'var(--text-1)', display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
            <BarChart3 size={16} color="var(--accent)" />
            {t("Discord Live Stat Counters & Goal Milestones")}
          </div>
          <div style={{ fontSize: '11px', color: 'var(--text-3)', marginTop: '2px' }}>
            {t("Displays live server stats as locked voice channels updated every 30 minutes (requires Manage Channels permission).")}
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
          <button
            type="button"
            className="btn btn--secondary"
            disabled={loading || syncing || !guildId}
            onClick={() => loadCounters()}
            style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', padding: 'var(--space-1-5) var(--space-3)', display: 'inline-flex', alignItems: 'center', gap: '6px' }}
          >
            <RefreshCw size={12} />
            {t("Refresh")}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={loading || syncing || !guildId}
            onClick={handleSyncCounters}
            style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', padding: 'var(--space-1-5) var(--space-3)', display: 'inline-flex', alignItems: 'center', gap: '6px' }}
          >
            <RefreshCw size={12} />
            {syncing ? t('Syncing...') : t('Sync Now')}
          </button>
        </div>
      </div>

      {/* Add New Counter Form */}
      <form onSubmit={handleCreateCounter} style={{
        padding: 'var(--space-4)',
        background: 'var(--surface-1)',
        border: '1px solid var(--border)',
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--space-4)'
      }}>
        <div style={{ fontFamily: 'var(--font-mono)', fontWeight: 'bold', fontSize: '12px', color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: '6px' }}>
          <Plus size={14} />
          {t("ADD NEW COUNTER / GOAL CHANNEL")}
        </div>

        {/* Grid 2 Column: Counter Type & Channel Name Template */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--space-4)' }}>
          <div className="form-group" style={{ margin: 0, display: 'flex', flexDirection: 'column', gap: 'var(--space-1-5)' }}>
            <label className="form-label" style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--text-2)', margin: 0 }}>
              {t("COUNTER TYPE")}
            </label>
            <select
              className="form-input"
              value={type}
              onChange={e => {
                const newType = e.target.value;
                setType(newType);
                const preset = TEMPLATE_PRESETS[newType] || '👥 Count: {count}';
                if (isGoal) {
                  setChannelNameTemplate(preset.replace('{count}', '{count}/{goal}'));
                } else {
                  setChannelNameTemplate(preset);
                }
              }}
              style={{ fontSize: '12px', height: '38px', padding: '0 12px' }}
            >
              {COUNTER_TYPES.map(ct => (
                <option key={ct.value} value={ct.value}>{t(ct.label)}</option>
              ))}
            </select>
          </div>

          <div className="form-group" style={{ margin: 0, display: 'flex', flexDirection: 'column', gap: 'var(--space-1-5)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', height: '16px' }}>
              <label className="form-label" style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--text-2)', margin: 0 }}>
                {t("CHANNEL NAME TEMPLATE")}
              </label>
              <div style={{ display: 'flex', gap: '4px' }}>
                <span
                  onClick={() => insertTag('{count}')}
                  title={t("Insert {count} token")}
                  style={{ background: 'var(--surface-2)', border: '1px solid var(--border)', color: 'var(--accent)', cursor: 'pointer', fontSize: '10px', padding: '1px 6px', fontFamily: 'var(--font-mono)' }}
                >
                  +{`{count}`}
                </span>
                <span
                  onClick={() => insertTag('{goal}')}
                  title={t("Insert {goal} token")}
                  style={{ background: 'var(--surface-2)', border: '1px solid var(--border)', color: 'var(--accent)', cursor: 'pointer', fontSize: '10px', padding: '1px 6px', fontFamily: 'var(--font-mono)' }}
                >
                  +{`{goal}`}
                </span>
              </div>
            </div>
            <input
              className="form-input"
              value={channelNameTemplate}
              onChange={e => setChannelNameTemplate(e.target.value)}
              placeholder="👥 Members: {count}"
              style={{ fontSize: '12px', fontFamily: 'var(--font-mono)', height: '38px', padding: '0 12px' }}
            />
          </div>
        </div>

        {['membersWithRole', 'membersWithoutRole'].includes(type) && (
          <div className="form-group" style={{ margin: 0, display: 'flex', flexDirection: 'column', gap: 'var(--space-1-5)' }}>
            <label className="form-label" style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--text-2)', margin: 0 }}>{t("TARGET ROLE")}</label>
            <select
              className="form-input"
              value={roleId}
              onChange={e => setRoleId(e.target.value)}
              style={{ fontSize: '12px', height: '38px', padding: '0 12px' }}
            >
              <option value="">{t("-- Select Role --")}</option>
              {roles.map(r => (
                <option key={r.id} value={r.id}>{r.name}</option>
              ))}
            </select>
          </div>
        )}

        {/* Goal Configuration Box */}
        <div style={{
          background: 'var(--surface-0)',
          border: '1px solid var(--border)',
          padding: 'var(--space-3) var(--space-4)',
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--space-3)'
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', cursor: 'pointer', fontFamily: 'var(--font-mono)', color: 'var(--text-1)', fontWeight: 'bold' }}>
              <input
                type="checkbox"
                checked={isGoal}
                onChange={e => {
                  const checked = e.target.checked;
                  setIsGoal(checked);
                  if (checked && !channelNameTemplate.includes('{goal}')) {
                    setChannelNameTemplate(prev => prev.includes('{count}') ? prev.replace('{count}', '{count}/{goal}') : `${prev} {count}/{goal}`);
                  }
                }}
                style={{ width: '15px', height: '15px', accentColor: 'var(--accent)', cursor: 'pointer' }}
              />
              <span>{t("Is Goal Counter? (Track growth milestones)")}</span>
            </label>
            {isGoal && (
              <span style={{ fontSize: '10px', color: 'var(--accent)', fontFamily: 'var(--font-mono)' }}>
                🎯 {t("GOAL TRACKING ACTIVE")}
              </span>
            )}
          </div>

          {isGoal && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-1-5)' }}>
              <label style={{ fontSize: '11px', color: 'var(--text-2)', fontFamily: 'var(--font-mono)' }}>
                {t("Goal Milestones (Comma separated)")}:
              </label>
              <input
                className="form-input"
                value={goalsStr}
                onChange={e => setGoalsStr(e.target.value)}
                placeholder="100, 250, 500, 1000"
                style={{ fontSize: '12px', fontFamily: 'var(--font-mono)', height: '36px', padding: '0 12px' }}
              />
            </div>
          )}
        </div>

        {/* Footer Action Bar */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: 'var(--space-1)' }}>
          <div style={{ fontSize: '11px', color: 'var(--text-3)', fontFamily: 'var(--font-mono)' }}>
            💡 {t("Voice channel will auto-lock and keep live statistics updated on Discord.")}
          </div>

          <button
            type="submit"
            className="btn btn--primary"
            disabled={loading}
            style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', padding: 'var(--space-2) var(--space-4)', display: 'flex', alignItems: 'center', gap: '6px' }}
          >
            <Plus size={14} />
            {t("Add Counter Channel")}
          </button>
        </div>
      </form>

      {/* Active Counters List */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
        <div style={{ fontSize: '11px', color: 'var(--text-3)', fontFamily: 'var(--font-mono)', fontWeight: 'bold' }}>
          {t("ACTIVE COUNTERS")} ({counters.length}):
        </div>

        {counters.length === 0 ? (
          <div style={{ padding: 'var(--space-4)', background: 'var(--surface-1)', border: '1px dashed var(--border)', textAlign: 'center', color: 'var(--text-3)', fontSize: '12px', fontFamily: 'var(--font-mono)' }}>
            {t("No counter channels configured yet. Create one using the form above.")}
          </div>
        ) : (
          counters.map((c, i) => {
            return (
              <div key={c.id || i} style={{
                padding: 'var(--space-3) var(--space-4)',
                background: 'var(--surface-1)',
                border: '1px solid var(--border)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 'var(--space-3)'
              }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', flex: 1 }}>
                  <div style={{ fontFamily: 'var(--font-mono)', fontWeight: 'bold', fontSize: '13px', color: 'var(--text-1)', display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span style={{ color: c.enabled !== false ? 'var(--accent)' : 'var(--text-3)' }}>
                      🔊 {c.evaluatedName || c.channelNameTemplate}
                    </span>
                    {c.isGoal && (
                      <span style={{ background: 'var(--accent-dim)', border: '1px solid var(--accent-border)', color: 'var(--accent)', fontSize: '10px', padding: '1px 6px' }}>
                        {t("GOAL MILESTONE")}
                      </span>
                    )}
                  </div>

                  <div style={{ fontSize: '11px', color: 'var(--text-3)', display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                    <span>{t("Type")}: <code>{c.type}</code></span>
                    <span>{t("Template")}: <code>{c.channelNameTemplate}</code></span>
                    {c.formattedCount !== undefined && (
                      <span style={{ color: 'var(--accent)' }}>
                        {t("Current")}: <strong>{c.formattedCount}</strong>
                      </span>
                    )}
                    {c.isGoal && c.formattedGoal && (
                      <span style={{ color: 'var(--accent)' }}>
                        {t("Target Goal")}: <strong>{c.formattedGoal}</strong>
                      </span>
                    )}
                    <span>
                      {t("Status")}:{' '}
                      {c.enabled === false
                        ? t('Disabled')
                        : c.channelExists
                          ? t('● Connected')
                          : c.lastSyncError
                            ? `${t('✖ Sync Error')}: ${c.lastSyncError}`
                            : t('○ Pending Sync')}
                    </span>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)' }}>
                  <label className="toggle-switch">
                    <input
                      type="checkbox"
                      className="toggle-switch__input"
                      checked={c.enabled !== false}
                      onChange={() => handleToggleCounter(c)}
                    />
                    <div className="toggle-switch__track">
                      <div className="toggle-switch__thumb" />
                    </div>
                  </label>

                  <button
                    type="button"
                    className="btn btn--danger"
                    onClick={() => handleDeleteCounter(c.id)}
                    style={{ padding: 'var(--space-1) var(--space-2)' }}
                    title={t("Delete Counter Channel")}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

import PermissionGuard from '../../core/components/PermissionGuard.jsx';

export default function UtilityServicesPage() {
  const { config, loading, updateConfig } = useCommands();
  const { guildData, selectedGuild, syncServerConfig, userRole, userRoleLoading } = useGuild();
  const location = useLocation();
  const highlight = location.state?.highlight;
  const { t } = useLanguage();

  if (loading || !config) {
    return (
      <div style={{ padding: 'var(--space-10)', textAlign: 'center', fontFamily: 'var(--font-mono)' }}>
        {t("LAUNCHING UTILITY SERVICES CONSOLE...")}
      </div>
    );
  }

  const roles = guildData?.roles ?? [];
  const textChannels = (guildData?.channels ?? []).filter(c => c.type === 0 || c.type === 5);
  const socialFix = {
    ...DEFAULT_SOCIAL_FIX,
    ...(config.socialEmbedFix ?? {}),
    platforms: {
      ...DEFAULT_SOCIAL_FIX.platforms,
      ...(config.socialEmbedFix?.platforms ?? {}),
    },
    ignoredChannelIds: Array.isArray(config.socialEmbedFix?.ignoredChannelIds)
      ? config.socialEmbedFix.ignoredChannelIds
      : [],
  };
  const updateSocialFix = (patch) => updateConfig({
    socialEmbedFix: {
      ...socialFix,
      ...patch,
      platforms: {
        ...socialFix.platforms,
        ...(patch.platforms ?? {}),
      },
    },
  });
  const availableChannelsForIgnore = textChannels.filter(c => !socialFix.ignoredChannelIds.includes(c.id));

  const utilityCmds = (config.core?.commands ?? []).filter(c => UTILITY_TYPES.includes(c.type));
  const translateEnabled = config.enabled !== false && (utilityCmds.find(c => c.type === 'translate')?.enabled !== false);
  const duolingoEnabled = config.enabled !== false && (utilityCmds.find(c => c.type === 'duolingo')?.enabled !== false);
  const customsCount = (config.core?.commands ?? []).filter(c => c.type === 'custom').length;
  const autoRepliesCount = (config.autoReplies ?? []).length;
  const serverName = selectedGuild?.name ? selectedGuild.name.toUpperCase() : '';

  return (
    <PermissionGuard role={userRole} loading={userRoleLoading} allowed={['owner', 'admin']}>
    <Workspace>
      <HeaderZone
        title={serverName ? `${serverName} // UTILITY SERVICES` : 'UTILITY SERVICES'}
        subtitle={t("Manage language translation, Duolingo learning, bot mention reactions, custom responders, and keyword listeners.")}
      />

      <StatusZone>
        <KpiTile
          label={t("Translation Engine")}
          value={translateEnabled ? t("ACTIVE") : t("DISABLED")}
          sub="MULTI_LANG_PARSER"
        />
        <KpiTile
          label={t("Duolingo Module")}
          value={duolingoEnabled ? t("ACTIVE") : t("DISABLED")}
          sub="GAMIFIED_LEARNING"
        />
        <KpiTile
          label={t("Custom Operations")}
          value={customsCount}
          sub="CUSTOM_COMMAND_REGISTRY"
        />
        <KpiTile
          label={t("Keyword Transponders")}
          value={autoRepliesCount}
          sub="AUTO_REPLIES_DB"
        />
      </StatusZone>

      {/* Feature Panels Masonry Grid */}
      <MasonryGrid cols={2} gap={20}>
        {/* Mention React Panel */}
        <Panel title={t("BOT MENTION REACT ENGINE")} accent className={highlight === 'mentionreact' ? 'flash-target' : ''}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <div style={{ fontFamily: 'var(--font-mono)', fontWeight: 'bold', fontSize: '13px', color: 'var(--text-1)' }}>
                  {t("Auto React When Mentioned")}
                </div>
                <div style={{ fontSize: '11px', color: 'var(--text-3)', marginTop: 'var(--space-1)' }}>
                  {t("Automatically react with an emoji when the bot or its role is mentioned in chat")}
                </div>
              </div>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  className="toggle-switch__input"
                  checked={Boolean(config.mentionReactEnabled)}
                  onChange={(e) => updateConfig({ mentionReactEnabled: e.target.checked })}
                />
                <div className="toggle-switch__track">
                  <div className="toggle-switch__thumb" />
                </div>
              </label>
            </div>

            {config.mentionReactEnabled && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
                <label className="form-label" style={{ fontSize: '11px', fontFamily: 'var(--font-mono)' }}>
                  {t("Reaction Emoji")}
                </label>
                <input
                  className="form-input"
                  style={{ fontSize: '14px', width: '120px', fontFamily: 'var(--font-mono)' }}
                  value={config.mentionReactEmoji || '👋'}
                  onChange={(e) => updateConfig({ mentionReactEmoji: e.target.value })}
                  placeholder="👋"
                />
              </div>
            )}
          </div>
        </Panel>

        {/* Auto Reply Panels */}
        <Panel key="autoreplies" id="autoreplies" title={t("KEYWORD AUTO-RESPONDERS")} accent className={highlight === 'autoreplies' ? 'flash-target' : ''}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 'var(--space-4)', paddingBottom: 'var(--space-3)', borderBottom: '1px solid var(--border)' }}>
            <div>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', fontWeight: 'bold', color: 'var(--text-1)' }}>
                {t("ENABLE AUTO-RESPONDERS")}
              </span>
              <div style={{ fontSize: '11px', color: 'var(--text-3)', marginTop: '2px' }}>
                {t("Master switch for keyword triggered auto replies")}
              </div>
            </div>
            <label className="toggle-switch">
              <input
                type="checkbox"
                className="toggle-switch__input"
                checked={config.autoReplyEnabled ?? true}
                onChange={e => updateConfig({ autoReplyEnabled: e.target.checked })}
              />
              <div className="toggle-switch__track">
                <div className="toggle-switch__thumb" />
              </div>
            </label>
          </div>
          <AutoReplyEditor
            replies={config.autoReplies ?? []}
            onChange={v => updateConfig({ autoReplies: v })}
          />
        </Panel>

        {/* Custom Commands Panels */}
        <Panel key="customcmds" id="customcmds" title={t("CUSTOM RESPONSE OPERATORS")} accent className={highlight === 'customcmds' ? 'flash-target' : ''}>
          <CustomCommandEditor
            commands={config.core?.commands ?? []}
            onChange={v => updateConfig({ core: { commands: v } })}
          />
        </Panel>

        {/* Social Link Auto-Fixer Panel */}
        <Panel key="socialfix" id="socialfix" title={t("SOCIAL LINK AUTO-FIXER")} accent className={highlight === 'socialfix' ? 'flash-target' : ''}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <div style={{ fontFamily: 'var(--font-mono)', fontWeight: 'bold', fontSize: '13px', color: 'var(--text-1)' }}>
                  {t("Enable Social Link Auto-Fixer")}
                </div>
                <div style={{ fontSize: '11px', color: 'var(--text-3)', marginTop: 'var(--space-1)' }}>
                  {t("Automatically reply with inline-playable embeds for TikTok, X, Instagram, Facebook, Reddit & Threads")}
                </div>
              </div>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  className="toggle-switch__input"
                  checked={socialFix.enabled !== false}
                  onChange={(e) => updateSocialFix({ enabled: e.target.checked })}
                />
                <div className="toggle-switch__track">
                  <div className="toggle-switch__thumb" />
                </div>
              </label>
            </div>

            {socialFix.enabled !== false && (
              <>
                <div style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  paddingTop: 'var(--space-3)',
                  borderTop: '1px solid var(--border)',
                }}>
                  <div>
                    <div style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', fontWeight: 'bold', color: 'var(--text-1)' }}>
                      {t("Suppress Original Broken Embed")}
                    </div>
                    <div style={{ fontSize: '11px', color: 'var(--text-3)', marginTop: '2px' }}>
                      {t("Hide Discord's broken preview on the user's original message")}
                    </div>
                  </div>
                  <label className="toggle-switch">
                    <input
                      type="checkbox"
                      className="toggle-switch__input"
                      checked={socialFix.suppressOriginalEmbed !== false}
                      onChange={(e) => updateSocialFix({ suppressOriginalEmbed: e.target.checked })}
                    />
                    <div className="toggle-switch__track">
                      <div className="toggle-switch__thumb" />
                    </div>
                  </label>
                </div>

                <div style={{ paddingTop: 'var(--space-3)', borderTop: '1px solid var(--border)' }}>
                  <div className="form-label" style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', marginBottom: 'var(--space-2)' }}>
                    {t("SUPPORTED PLATFORMS")}
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 'var(--space-2)' }}>
                    {SOCIAL_PLATFORM_OPTIONS.map((p) => (
                      <div key={p.key} style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        background: 'var(--surface-1)',
                        border: '1px solid var(--border)',
                        padding: 'var(--space-2) var(--space-3)',
                      }}>
                        <div style={{ display: 'flex', flexDirection: 'column' }}>
                          <span style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', fontWeight: 'bold', color: 'var(--text-1)' }}>
                            {p.label}
                          </span>
                          <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'var(--text-3)' }}>
                            {p.hint}
                          </span>
                        </div>
                        <label className="toggle-switch">
                          <input
                            type="checkbox"
                            className="toggle-switch__input"
                            checked={socialFix.platforms[p.key] !== false}
                            onChange={(e) => updateSocialFix({ platforms: { [p.key]: e.target.checked } })}
                          />
                          <div className="toggle-switch__track">
                            <div className="toggle-switch__thumb" />
                          </div>
                        </label>
                      </div>
                    ))}
                  </div>
                </div>

                <div style={{ paddingTop: 'var(--space-3)', borderTop: '1px solid var(--border)' }}>
                  <label className="form-label" style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', marginBottom: 'var(--space-2)' }}>
                    {t("IGNORED CHANNELS")}
                  </label>
                  <select
                    className="form-input"
                    value=""
                    onChange={(e) => {
                      const chId = e.target.value;
                      if (!chId || socialFix.ignoredChannelIds.includes(chId)) return;
                      updateSocialFix({ ignoredChannelIds: [...socialFix.ignoredChannelIds, chId] });
                    }}
                  >
                    <option value="">{t("+ Select channel to ignore...")}</option>
                    {availableChannelsForIgnore.map((ch) => (
                      <option key={ch.id} value={ch.id}>#{ch.name}</option>
                    ))}
                  </select>

                  {socialFix.ignoredChannelIds.length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-2)', marginTop: 'var(--space-2)' }}>
                      {socialFix.ignoredChannelIds.map((chId) => {
                        const chObj = textChannels.find(c => c.id === chId);
                        return (
                          <button
                            key={chId}
                            type="button"
                            className="btn btn--secondary"
                            style={{ padding: '2px 8px', fontSize: '11px', fontFamily: 'var(--font-mono)' }}
                            onClick={() => updateSocialFix({
                              ignoredChannelIds: socialFix.ignoredChannelIds.filter(id => id !== chId),
                            })}
                            title={t("Remove ignored channel")}
                          >
                            #{chObj?.name ?? chId} ×
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </Panel>
      </MasonryGrid>

      {/* Arcane Counters & Goals Panel (Full Width) */}
      <div className="grid-12" style={{ marginTop: 'var(--space-6)' }}>
        <div className="col-span-12">
          <Panel title={t("SERVER COUNTERS & GOALS (ARCANE STATS ENGINE)")} accent id="counters" className={highlight === 'counters' ? 'flash-target' : ''}>
            <CountersManager guildId={selectedGuild?.id} roles={roles} onSyncConfig={syncServerConfig} />
          </Panel>
        </div>
      </div>

      {/* Utility Commands Routing Panel (Full Width) */}
      <div className="grid-12" style={{ marginTop: 'var(--space-6)' }}>
        <div className="col-span-12">
          <Panel title={t("UTILITY COMMANDS ROUTING")} accent className={highlight === 'utilitycmds' ? 'flash-target' : ''}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
              {utilityCmds.map(c => (
                <CommandConfigRow
                  key={c.type}
                  cmd={c}
                  roles={roles}
                  onUpdate={updatedCmd => {
                    const currentList = config.core?.commands ?? [];
                    const updatedList = currentList.map(x => {
                      const isMatch = (x.type && c.type && x.type === c.type) || (x.name && c.name && x.name === c.name);
                      return isMatch ? updatedCmd : x;
                    });
                    updateConfig({ core: { commands: updatedList } });
                  }}
                />
              ))}
            </div>
          </Panel>
        </div>
      </div>
    </Workspace>
    </PermissionGuard>
  );
}
