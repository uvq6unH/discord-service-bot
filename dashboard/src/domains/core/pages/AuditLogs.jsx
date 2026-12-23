import React, { useState, useEffect, useMemo, useRef } from 'react';
import Workspace, { HeaderZone, StatusZone, KpiTile } from '../../../shared/layouts/Workspace.jsx';
import Panel from '../../../shared/primitives/Panel.jsx';
import MasonryGrid from '../../../shared/primitives/MasonryGrid.jsx';
import { useGuild } from '../../../shared/hooks/useGuild.js';
import { useLanguage } from '../../../shared/context/LanguageContext.jsx';
import { useNotify } from '../../../shared/context/NotificationContext.jsx';
import { useLocation } from 'react-router-dom';
import { Search, RefreshCw } from 'lucide-react';
import { apiFetch } from '../../../api.js';
import PermissionGuard from '../components/PermissionGuard.jsx';

function AuditLogRow({ log, t, language }) {
  const { action, user, timestamp, details } = log;

  const getActionBadge = (act) => {
    switch (act) {
      case 'UPDATE_GUILD_CONFIG':
        return { label: 'CONFIG_UPDATE', color: 'var(--accent)', bg: 'var(--accent-dim)', border: 'var(--accent-border)' };
      case 'ENABLE_COMMAND':
        return { label: 'CMD_ENABLED', color: 'var(--text-1)', bg: 'var(--accent-dim)', border: 'var(--accent-border)' };
      case 'DISABLE_COMMAND':
        return { label: 'CMD_DISABLED', color: 'var(--accent)', bg: 'var(--accent-soft)', border: 'var(--accent-border)' };
      default:
        return { label: act || 'AUDIT_LOG', color: 'var(--text-2)', bg: 'var(--surface-2)', border: 'var(--border)' };
    }
  };

  const badge = getActionBadge(action);

  const renderDetails = () => {
    if (!details) return null;

    if (action === 'UPDATE_GUILD_CONFIG' && Array.isArray(details.fields)) {
      const fieldNameMap = {
        enabled: t('Bot System'),
        prefix: t('Prefix'),
        disabledCommands: t('Disabled Commands'),
        commands: t('Command Routing'),
        core: t('Core System'),
        moderationEnabled: t('AutoMod Shield'),
        autoModEnabled: t('AutoMod Protection'),
        deleteBlockedMessages: t('Delete Blocked Messages'),
        antiLinkEnabled: t('Anti-Link Protocol'),
        antiSpamEnabled: t('Anti-Spam Shield'),
        antiRaidEnabled: t('Anti-Raid Protocol'),
        badWords: t('Forbidden Words Dictionary'),
        blockedMessage: t('Blocked Notice'),
        moderation: t('Moderation Settings'),
        rolesEnabled: t('Self-Roles'),
        autoRoleId: t('Auto-Role'),
        selfRolePanelTitle: t('Self-Role Title'),
        selfRolePanelMessage: t('Self-Role Message'),
        ticketsEnabled: t('Ticket System'),
        ticketCategoryId: t('Ticket Category'),
        ticketLogChannelId: t('Ticket Log Channel'),
        economyEnabled: t('Economy & XP'),
        dailyEnabled: t('Daily Rewards'),
        mentionReactEnabled: t('Mention React'),
        socialEmbedFix: t('Social Link Auto-Fixer')
      };

      const items = details.fields.map(f => fieldNameMap[f] || f);
      const displayItems = items.slice(0, 5);
      const remainingCount = items.length - displayItems.length;

      return (
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px', marginTop: '6px' }}>
          <span style={{ fontSize: '11px', color: 'var(--text-3)', fontFamily: 'var(--font-mono)' }}>{t("Changed")}:</span>
          {displayItems.map((item, idx) => (
            <span
              key={idx}
              style={{
                fontFamily: 'var(--font-mono)',
                fontSize: '10px',
                padding: '2px 7px',
                background: 'var(--surface-2)',
                border: '1px solid var(--border-strong)',
                color: 'var(--text-1)'
              }}
            >
              {item}
            </span>
          ))}
          {remainingCount > 0 && (
            <span style={{ fontSize: '10px', color: 'var(--accent)', fontFamily: 'var(--font-mono)', fontWeight: 'bold' }}>
              +{remainingCount} {t("more")}
            </span>
          )}
        </div>
      );
    }

    if (action === 'ENABLE_COMMAND' || action === 'DISABLE_COMMAND') {
      const cmdName = details.commandName || 'Command';
      const isEnable = action === 'ENABLE_COMMAND';
      return (
        <div style={{ fontSize: '12px', fontFamily: 'var(--font-mono)', marginTop: '4px', color: isEnable ? 'var(--text-1)' : 'var(--accent)' }}>
          {isEnable ? t('● Enabled command:') : t('○ Disabled command:')} <strong style={{ color: 'var(--text-1)' }}>/{cmdName}</strong>
        </div>
      );
    }

    if (typeof details === 'object') {
      const entries = Object.entries(details);
      if (entries.length === 0) return null;
      return (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '4px' }}>
          {entries.map(([k, v], idx) => (
            <span key={idx} style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--text-3)' }}>
              <span style={{ color: 'var(--text-2)' }}>{k}:</span> {typeof v === 'object' ? JSON.stringify(v) : String(v)}
            </span>
          ))}
        </div>
      );
    }

    return <div style={{ fontSize: '11px', color: 'var(--text-3)', marginTop: '4px' }}>{String(details)}</div>;
  };

  const formatDateStr = (iso) => {
    if (!iso) return '—';
    try {
      const d = new Date(iso);
      return d.toLocaleString(language === 'vi' ? 'vi-VN' : 'en-US', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      });
    } catch {
      return iso;
    }
  };

  const formatRelative = (iso) => {
    if (!iso) return '';
    try {
      const d = new Date(iso);
      const diffSec = Math.floor((Date.now() - d.getTime()) / 1000);
      const ago = t("ago");
      if (diffSec < 30) return t('just now');
      if (diffSec < 60) return `${diffSec}s ${ago}`;
      const diffMin = Math.floor(diffSec / 60);
      if (diffMin < 60) return `${diffMin}m ${ago}`;
      const diffHour = Math.floor(diffMin / 60);
      if (diffHour < 24) return `${diffHour}h ${ago}`;
      const diffDay = Math.floor(diffHour / 24);
      return `${diffDay}d ${ago}`;
    } catch {
      return '';
    }
  };

  const relativeTime = formatRelative(timestamp);

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: '12px 16px',
        backgroundColor: 'var(--surface-1)',
        border: '1px solid var(--border)',
        borderRadius: 'var(--r2, 4px)',
        gap: '16px',
        minWidth: 0,
        maxWidth: '100%',
        overflow: 'hidden',
        transition: 'border-color var(--motion-fast)'
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <span
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: '10px',
              fontWeight: 'bold',
              letterSpacing: '0.05em',
              padding: '3px 8px',
              borderRadius: '3px',
              color: badge.color,
              backgroundColor: badge.bg,
              border: `1px solid ${badge.border}`
            }}
          >
            {badge.label}
          </span>
          <span style={{ fontWeight: 'bold', fontSize: '13px', color: 'var(--text-1)' }}>
            @{user || 'Admin'}
          </span>
        </div>
        {renderDetails()}
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '2px', flexShrink: 0 }}>
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', color: 'var(--text-1)', fontWeight: 'bold' }}>
          {formatDateStr(timestamp)}
        </span>
        {relativeTime && (
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'var(--text-3)' }}>
            ({relativeTime})
          </span>
        )}
      </div>
    </div>
  );
}

export default function AuditLogsPage() {
  const { config, updateConfig, guildData, selectedGuild, userRole, userRoleLoading } = useGuild();
  const location = useLocation();
  const highlight = location.state?.highlight;
  const { t, language } = useLanguage();
  const notify = useNotify();
  const [logs, setLogs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [logsError, setLogsError] = useState(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [actionFilter, setActionFilter] = useState('ALL');

  const fetchReqIdRef = useRef(0);
  const textChannels = (guildData?.channels || []).filter(c => c.type === 0);
  const serverName = selectedGuild?.name ? selectedGuild.name.toUpperCase() : '';

  const fetchLogs = async () => {
    const reqGuildId = selectedGuild?.id;
    if (!reqGuildId) return;
    const reqId = ++fetchReqIdRef.current;
    setLoading(true);
    setLogsError(null);
    try {
      const res = await apiFetch(`/api/guilds/${reqGuildId}/audit-logs`);
      const data = await res.json();
      if (reqId !== fetchReqIdRef.current) return;
      setLogs(data.logs || []);
    } catch (err) {
      if (reqId !== fetchReqIdRef.current) return;
      console.error('[audit-logs] Failed to fetch:', err);
      const errMsg = err?.message || 'Failed to load audit logs';
      setLogs([]);
      setLogsError(errMsg);
      notify.error(errMsg, { id: 'audit-logs-error' });
    } finally {
      if (reqId === fetchReqIdRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    fetchLogs();
  }, [selectedGuild?.id]);

  const filteredLogs = useMemo(() => {
    return logs.filter(log => {
      if (actionFilter === 'CONFIG' && log.action !== 'UPDATE_GUILD_CONFIG') return false;
      if (actionFilter === 'COMMAND' && !log.action.includes('COMMAND')) return false;

      if (!searchQuery.trim()) return true;
      const q = searchQuery.toLowerCase();
      const userMatch = log.user?.toLowerCase().includes(q);
      const actionMatch = log.action?.toLowerCase().includes(q);
      const detailsMatch = JSON.stringify(log.details || {}).toLowerCase().includes(q);
      return userMatch || actionMatch || detailsMatch;
    });
  }, [logs, searchQuery, actionFilter]);

  return (
    <PermissionGuard role={userRole} loading={userRoleLoading} allowed={['owner', 'admin', 'moderator']}>
      <Workspace>
      {/* 1. Header Zone */}
      <HeaderZone
        title={serverName ? `${serverName} // AUDIT LOGS` : 'AUDIT LOGS'}
        subtitle={t("System Audit Trail & Administrator Configuration Activity History.")}
      />

      {/* 2. Status Zone */}
      <StatusZone>
        <KpiTile 
          label={t("Total Audit Records")} 
          value={logs.length.toString()} 
          sub="REDIS_AUDIT_LOG_BUFFER"
        />
        <KpiTile 
          label={t("Logging Target")} 
          value={config?.logChannelId ? `#${(textChannels.find(c => c.id === config.logChannelId)?.name || config.logChannelId)}` : t("UNSET")} 
          sub="SECURITY_LOG_CHANNEL"
        />
        <KpiTile 
          label={t("Audit Status")} 
          value={loading ? t("LOADING...") : t("ACTIVE")} 
          sub="TELEMETRY_LOG_LINK"
        />
      </StatusZone>

      {/* 3. Workspace Zone */}
      <MasonryGrid cols={1} gap={20}>
        {/* Logging Integration Panel */}
        <Panel title={t("SECURITY LOGGING CHANNEL INTEGRATION")} accent className={highlight === 'logchannel' ? 'flash-target' : ''}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
            <label className="form-label" style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', fontWeight: 'bold' }}>
              {t("Security & Audit Events Logging Target Channel")}
            </label>
            <select
              className="form-select"
              value={config?.logChannelId || ''}
              onChange={(e) => updateConfig && updateConfig({ logChannelId: e.target.value })}
            >
              <option value="">-- {t("Select Log Channel")} --</option>
              {textChannels.map(c => <option key={c.id} value={c.id}>#{c.name}</option>)}
            </select>
            <span style={{ fontSize: '10px', color: 'var(--text-3)', fontFamily: 'var(--font-mono)' }}>
              {t("Automated audit notifications, moderation actions, and guild security logs target channel.")}
            </span>
          </div>
        </Panel>

        {/* Administrative Activity Logs Panel */}
        <Panel title={t("ADMINISTRATIVE ACTIVITY LOGS")} accent className={highlight === 'activity' ? 'flash-target' : ''}>
            {/* Filter & Search Bar */}
            <div style={{ display: 'flex', gap: '12px', alignItems: 'center', marginBottom: 'var(--space-4)', flexWrap: 'wrap' }}>
              <div style={{ position: 'relative', flex: 1, minWidth: '200px' }}>
                <Search size={14} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-3)' }} />
                <input
                  className="form-input"
                  style={{ paddingLeft: '32px', fontSize: '12px', fontFamily: 'var(--font-mono)' }}
                  placeholder={t("Search by admin, action, or details...")}
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                />
              </div>

              <div style={{ display: 'flex', gap: '6px' }}>
                <button
                  className={`btn ${actionFilter === 'ALL' ? 'btn--primary' : 'btn--secondary'}`}
                  style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', padding: '6px 12px' }}
                  onClick={() => setActionFilter('ALL')}
                >
                  {t("ALL")} ({logs.length})
                </button>
                <button
                  className={`btn ${actionFilter === 'CONFIG' ? 'btn--primary' : 'btn--secondary'}`}
                  style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', padding: '6px 12px' }}
                  onClick={() => setActionFilter('CONFIG')}
                >
                  {t("CONFIGURATION")}
                </button>
                <button
                  className={`btn ${actionFilter === 'COMMAND' ? 'btn--primary' : 'btn--secondary'}`}
                  style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', padding: '6px 12px' }}
                  onClick={() => setActionFilter('COMMAND')}
                >
                  {t("COMMAND TOGGLES")}
                </button>
                <button
                  className="btn btn--secondary"
                  style={{ fontSize: '11px', padding: '6px 10px', display: 'flex', alignItems: 'center', gap: '4px' }}
                  onClick={fetchLogs}
                  title={t("Refresh logs")}
                >
                  <RefreshCw size={13} className={loading ? 'spin' : ''} />
                </button>
              </div>
            </div>

            {loading ? (
              <div style={{ padding: 'var(--space-6)', textAlign: 'center', fontFamily: 'var(--font-mono)', color: 'var(--text-3)' }}>
                {t("LOADING AUDIT LOGS BUFFER...")}
              </div>
            ) : logsError ? (
              <div style={{ padding: 'var(--space-6)', textAlign: 'center', fontFamily: 'var(--font-mono)', color: 'var(--red, var(--text-1))' }}>
                {logsError}
              </div>
            ) : filteredLogs.length === 0 ? (
              <div style={{ padding: 'var(--space-6)', textAlign: 'center', fontFamily: 'var(--font-mono)', color: 'var(--text-3)' }}>
                {searchQuery ? t('[ NO SEARCH RESULTS FOUND ]') : t("[ NO AUDIT RECORDS FOUND ]")}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
                {filteredLogs.map((log) => (
                  <AuditLogRow key={log.id || log.timestamp} log={log} t={t} language={language} />
                ))}
              </div>
            )}
          </Panel>
      </MasonryGrid>
    </Workspace>
    </PermissionGuard>
  );
}

