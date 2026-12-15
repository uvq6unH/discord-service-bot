import React from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import Workspace, { HeaderZone, StatusZone, KpiTile } from '../../../shared/layouts/Workspace.jsx';
import Panel from '../../../shared/primitives/Panel.jsx';
import DataSlab from '../../../shared/primitives/DataSlab.jsx';
import MasonryGrid from '../../../shared/primitives/MasonryGrid.jsx';
import IMEInput from '../../../shared/primitives/IMEInput.jsx';
import { useSystem } from '../hooks/useSystem.js';
import { useGuild } from '../../../shared/hooks/useGuild.js';
import { useAuth } from '../../../app/providers/AuthProvider.jsx';
import { RefreshCw, ShieldAlert, AlertTriangle, ArrowLeft } from 'lucide-react';
import { useLanguage } from '../../../shared/context/LanguageContext.jsx';
import LiveConsole from '../components/LiveConsole.jsx';
import UpstashMetrics from '../components/UpstashMetrics.jsx';
import UptimeRobotStatus from '../components/UptimeRobotStatus.jsx';
import { systemService } from '../services/system.service.js';

export default function SystemPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const highlight = location.state?.highlight;
  const { config, selectedGuild } = useGuild();
  const { loading: authLoading, isBotAdmin } = useAuth() ?? {};
  const { status, loading, isError, error, errorStatus, refetch } = useSystem(45000, {
    enabled: !authLoading && Boolean(isBotAdmin),
  });
  const { t } = useLanguage();

  const [presenceText, setPresenceText] = React.useState('');
  const [presenceType, setPresenceType] = React.useState('PLAYING');
  const [presenceStreamUrl, setPresenceStreamUrl] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [saveMessage, setSaveMessage] = React.useState({ text: '', isError: false });

  React.useEffect(() => {
    if (status?.presence) {
      setPresenceText(status.presence.text || '');
      setPresenceType(status.presence.type || 'PLAYING');
      setPresenceStreamUrl(status.presence.streamUrl || '');
    }
  }, [status]);

  const handleSavePresence = async (e) => {
    e.preventDefault();
    setSaving(true);
    setSaveMessage({ text: '', isError: false });
    try {
      const res = await systemService.saveBotPresence({
        text: presenceText,
        type: presenceType,
        streamUrl: presenceStreamUrl
      });
      if (res.success) {
        setSaveMessage({ text: t('Presence updated successfully!'), isError: false });
        refetch();
      } else {
        setSaveMessage({ text: res.error || t('Failed to update presence.'), isError: true });
      }
    } catch (err) {
      setSaveMessage({ text: err.message || t('Failed to update presence.'), isError: true });
    } finally {
      setSaving(false);
    }
  };

  const serverName = selectedGuild?.name ? selectedGuild.name.toUpperCase() : '';

  if (authLoading) {
    return (
      <div style={{ padding: 'var(--space-10)', textAlign: 'center', fontFamily: 'var(--font-mono)' }}>
        {t("ESTABLISHING ENGINE CONNECTION TELEMETRY...")}
      </div>
    );
  }

  if (!isBotAdmin || status?.isBotAdmin === false || errorStatus === 403) {
    return (
      <Workspace>
        <HeaderZone
          title={serverName ? `${serverName} // SYSTEM RUNTIME MONITOR` : 'SYSTEM RUNTIME MONITOR'}
          subtitle={t("Real-time process load, microservices heartbeats, socket latencies, and transaction queues.")}
        />
        <Panel title={t("ACCESS_DENIED // BOT ADMIN CLEARANCE REQUIRED")} accent>
          <div style={{
            border: '1px solid var(--red)',
            backgroundColor: 'var(--red-dim)',
            padding: 'var(--space-5)',
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--space-4)',
            fontFamily: 'var(--font-mono)'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)', color: 'var(--red)', fontWeight: 'bold', fontSize: '13px' }}>
              <ShieldAlert size={20} />
              <span>{t("ACCESS_DENIED // BOT ADMIN CLEARANCE REQUIRED")}</span>
            </div>
            <p style={{ margin: 0, fontSize: '12px', color: 'var(--text-1)', lineHeight: 1.6 }}>
              {t("This terminal exposes host process telemetry, Redis cluster credentials, and global bot presence controls reserved for designated bot administrators.")}
            </p>
            <div>
              <button
                className="btn btn--secondary"
                onClick={() => navigate('/overview')}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--space-2)' }}
              >
                <ArrowLeft size={12} /> {t("BACK TO OVERVIEW")}
              </button>
            </div>
          </div>
        </Panel>
      </Workspace>
    );
  }

  if (loading) {
    return (
      <div style={{ padding: 'var(--space-10)', textAlign: 'center', fontFamily: 'var(--font-mono)' }}>
        {t("ESTABLISHING ENGINE CONNECTION TELEMETRY...")}
      </div>
    );
  }

  if (isError || !status) {
    return (
      <Workspace>
        <HeaderZone
          title={serverName ? `${serverName} // SYSTEM RUNTIME MONITOR` : 'SYSTEM RUNTIME MONITOR'}
          subtitle={t("Real-time process load, microservices heartbeats, socket latencies, and transaction queues.")}
          actions={
            <button
              className="btn btn--secondary"
              onClick={() => refetch()}
              style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}
            >
              <RefreshCw size={12} /> {t("SYNC")}
            </button>
          }
        />
        <Panel title={t("SYSTEM TELEMETRY ERROR")} accent>
          <div style={{
            border: '1px solid var(--red)',
            backgroundColor: 'var(--red-dim)',
            padding: 'var(--space-5)',
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--space-4)',
            fontFamily: 'var(--font-mono)'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)', color: 'var(--red)', fontWeight: 'bold', fontSize: '13px' }}>
              <AlertTriangle size={20} />
              <span>{t("SYSTEM TELEMETRY ERROR")}</span>
            </div>
            <p style={{ margin: 0, fontSize: '12px', color: 'var(--text-1)', lineHeight: 1.6 }}>
              {error || t("Failed to load system runtime telemetry.")}
            </p>
            <div>
              <button
                className="btn btn--primary"
                onClick={() => refetch()}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--space-2)' }}
              >
                <RefreshCw size={12} /> {t("RETRY")}
              </button>
            </div>
          </div>
        </Panel>
      </Workspace>
    );
  }

  const bot = status.bot;
  const dash = status.dashboard;
  const stats = status.stats;
  const botOnline = bot?.online ?? status.botReady ?? false;

  const fmtUptime = (ms) => {
    if (!ms) return '—';
    const s = Math.floor(ms / 1000);
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    return `${h}h ${m}m`;
  };

  const getMemString = (usedBytes) => {
    if (!usedBytes) return '—';
    const mb = usedBytes / (1024 * 1024);
    return `${mb.toFixed(1)} MB`;
  };

  return (
    <Workspace>
      {/* 1. Header Zone */}
      <HeaderZone
        title={serverName ? `${serverName} // SYSTEM RUNTIME MONITOR` : 'SYSTEM RUNTIME MONITOR'}
        subtitle={t("Real-time process load, microservices heartbeats, socket latencies, and transaction queues.")}
        actions={
          <button 
            className="btn btn--secondary" 
            onClick={() => refetch()} 
            style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}
          >
            <RefreshCw size={12} /> {t("SYNC")}
          </button>
        }
      />

      {/* 2. Status Zone */}
      <StatusZone>
        <KpiTile 
          label={t("Process Load (CPU)")} 
          value={bot?.cpu != null ? `${bot.cpu.toFixed(1)}%` : '0.0%'} 
          sub="ENGINE_LOAD"
        />
        <KpiTile 
          label={t("Resident Memory")} 
          value={bot?.memory ? getMemString(bot.memory) : '—'} 
          sub="RSS_MEM_USAGE"
        />
        <KpiTile 
          label={t("Gateway latency")} 
          value={bot?.ping ? `${bot.ping}ms` : '—'} 
          sub="SHARD_WS_LATENCY"
        />
        <KpiTile 
          label={t("Redis DB Status")} 
          value={status.redisConnected ? t('CONNECTED') : t('OFFLINE')} 
          sub="CACHE_PERSIST_LINK"
        />
      </StatusZone>

      {/* 3. Top Process Blueprint Masonry Grid */}
      <MasonryGrid cols={2} gap={20}>
        {/* Discord Bot Engine telemetry */}
        <Panel title={t("DISCORD PROCESS BLUEPRINT [BOT_SERVICE]")} accent={botOnline} className={highlight === 'runtime' ? 'flash-target' : ''}>
          <DataSlab 
            label={t("Bot Session Status")} 
            value={botOnline ? t('ACTIVE // RUNNING') : t('OFFLINE // TERMINATED')} 
            sub="STATUS_CODE"
            highlight={botOnline}
          />
          <DataSlab 
            label={t("Process Uptime")} 
            value={bot?.uptime ? fmtUptime(bot.uptime) : '—'} 
            sub="ACTIVE_PROCESS_UPTIME"
          />
          <DataSlab 
            label={t("Command Load (Today)")} 
            value={`${stats?.commandsToday ?? 0} EXEC`} 
            sub="DISPATCHED_SIGNALS"
          />
          <DataSlab 
            label={t("Task Scheduler Queue")} 
            value={`${stats?.slashQueueLength ?? 0} JOBS`} 
            sub="REMAINING_BUFFER_JOBS"
          />
        </Panel>

        {/* Dashboard node server details */}
        <Panel title={t("WEB INTERFACE PROCESS [DASH_SERVICE]")} accent>
          <DataSlab 
            label={t("Node Server Uptime")} 
            value={dash?.uptime ? fmtUptime(dash.uptime) : '—'} 
            sub="SERVER_UPTIME_COUNTER"
            highlight
          />
          <DataSlab 
            label={t("Node Memory (RSS)")} 
            value={dash?.memory ? getMemString(dash.memory) : '—'} 
            sub="MEM_RAM_ALLOCATION"
          />
          <DataSlab 
            label={t("Node CPU load")} 
            value={dash?.cpu != null ? `${dash.cpu.toFixed(1)}%` : '0.0%'} 
            sub="CPU_PROCESS_LOAD"
          />
          <DataSlab 
            label={t("Redis Cache Link")} 
            value={status.redisConnected ? t('NOMINAL') : t('LINK_FAILURE')} 
            sub="REDIS_UPSTASH_STATUS"
          />
        </Panel>
      </MasonryGrid>

      {/* 4. Full Width Telemetry & Config Panels */}
      <div className="grid-12" style={{ marginTop: 'var(--space-6)' }}>
        {/* Upstash Cloud Redis Metrics */}
        <div className={`col-span-12 ${highlight === 'database' ? 'flash-target' : ''}`}>
          <UpstashMetrics upstash={status.upstash} redisConnected={status.redisConnected} commandsToday={status.stats?.commandsToday ?? 0} />
        </div>

        {/* UptimeRobot 24/7 Keep-Alive Monitors */}
        <div className="col-span-12" style={{ marginTop: 'var(--space-6)' }}>
          <UptimeRobotStatus uptimeRobot={status.uptimeRobot} botOnline={status.bot?.online ?? status.botReady} />
        </div>

        {/* External integrations telemetry */}
        <div className="col-span-12" style={{ marginTop: 'var(--space-6)' }}>
          <Panel title={t("INTEGRATIONS & ADAPTERS HEALTH")} accent>
            <div className="grid-12" style={{ gap: 'var(--space-3)' }}>
              <div className="col-span-4" style={{ background: 'var(--surface-0)', border: '1px solid var(--border)', borderRadius: 'var(--r2)', padding: 'var(--space-4)' }}>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-3)' }}>{t("RIOT API CONNECTIVITY")}</span>
                <div style={{ fontSize: '14px', fontWeight: 'bold', marginTop: 'var(--space-2)', color: config?.riotApiKeyConfigured ? 'var(--green)' : 'var(--text-3)' }}>
                  &gt;&gt;&gt; {t(config?.riotApiKeyConfigured ? 'KEY_NOMINAL' : 'NO_KEY_PROVIDED')}
                </div>
              </div>
              <div className="col-span-4" style={{ background: 'var(--surface-0)', border: '1px solid var(--border)', borderRadius: 'var(--r2)', padding: 'var(--space-4)' }}>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-3)' }}>{t("TFT CONFIG STATUS")}</span>
                <div style={{ fontSize: '14px', fontWeight: 'bold', marginTop: 'var(--space-2)', color: config?.tftApiKeyConfigured ? 'var(--green)' : 'var(--text-3)' }}>
                  &gt;&gt;&gt; {t(config?.tftApiKeyConfigured ? 'KEY_NOMINAL' : 'NO_KEY_PROVIDED')}
                </div>
              </div>
              <div className="col-span-4" style={{ background: 'var(--surface-0)', border: '1px solid var(--border)', borderRadius: 'var(--r2)', padding: 'var(--space-4)' }}>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-3)' }}>{t("LAVALINK NODES ONLINE")}</span>
                {(() => {
                  const lava = status?.lavalink;
                  if (!config?.musicEnabled) {
                    return (
                      <div style={{ fontSize: '14px', fontWeight: 'bold', marginTop: 'var(--space-2)', color: 'var(--text-3)' }}>
                        &gt;&gt;&gt; {t('MODULE_DISABLED')}
                      </div>
                    );
                  }
                  if (lava?.initialized) {
                    const isUp = (lava.connectedNodes ?? 0) > 0;
                    return (
                      <div style={{ fontSize: '14px', fontWeight: 'bold', marginTop: 'var(--space-2)', color: isUp ? 'var(--green)' : 'var(--red)' }}>
                        &gt;&gt;&gt; {isUp ? `${t('ONLINE')} (${lava.connectedNodes}/${lava.totalNodes})` : `${t('DISCONNECTED')} (0/${lava.totalNodes})`}
                      </div>
                    );
                  }
                  return (
                    <div style={{ fontSize: '14px', fontWeight: 'bold', marginTop: 'var(--space-2)', color: 'var(--yellow)' }}>
                      &gt;&gt;&gt; {t('MODULE_STANDBY')}
                    </div>
                  );
                })()}
              </div>
            </div>
          </Panel>
        </div>

        {/* Bot Status Configuration */}
        <div className="col-span-12" style={{ marginTop: 'var(--space-6)' }}>
          <Panel title={t("BOT ACTIVITY STATUS CONFIGURATION")} accent>
            <form onSubmit={handleSavePresence} style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
              <div className="grid-12" style={{ gap: 'var(--space-4)' }}>
                <div className="col-span-6">
                  <label style={{ display: 'block', fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--text-3)', fontWeight: 'bold', marginBottom: 'var(--space-2)' }}>
                    {t("STATUS TEXT")}
                  </label>
                  <IMEInput 
                    type="text"
                    value={presenceText}
                    onChange={(e) => setPresenceText(e.target.value)}
                    placeholder="/help | {guilds} servers"
                    required
                    maxLength={100}
                    style={{ width: '100%', padding: 'var(--space-3)', background: 'var(--surface-1)', border: '1px solid var(--border)', color: 'var(--text-1)', outline: 'none', fontFamily: 'var(--font-mono)', borderRadius: 'var(--r2)' }}
                  />
                  <span style={{ fontSize: '11px', color: 'var(--text-3)', display: 'block', marginTop: 'var(--space-2)' }}>
                    {t("Supports dynamic placeholders: {guilds} (servers), {users} (members), {ping} (latency), {uptime} (uptime), {prefix} (prefix).")}
                  </span>
                </div>

                <div className="col-span-3">
                  <label style={{ display: 'block', fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--text-3)', fontWeight: 'bold', marginBottom: 'var(--space-2)' }}>
                    {t("ACTIVITY TYPE")}
                  </label>
                  <select 
                    value={presenceType}
                    onChange={(e) => setPresenceType(e.target.value)}
                    style={{ width: '100%', padding: 'var(--space-3)', background: 'var(--surface-1)', border: '1px solid var(--border)', color: 'var(--text-1)', outline: 'none', fontFamily: 'var(--font-mono)', borderRadius: 'var(--r2)' }}
                  >
                    <option value="PLAYING">{t("PLAYING")}</option>
                    <option value="WATCHING">{t("WATCHING")}</option>
                    <option value="LISTENING">{t("LISTENING")}</option>
                    <option value="STREAMING">{t("STREAMING")}</option>
                    <option value="COMPETING">{t("COMPETING")}</option>
                  </select>
                </div>

                <div className="col-span-3">
                  <label style={{ display: 'block', fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--text-3)', fontWeight: 'bold', marginBottom: 'var(--space-2)' }}>
                    {t("STREAM URL (TWITCH/YT)")}
                  </label>
                  <input 
                    type="text"
                    value={presenceStreamUrl}
                    onChange={(e) => setPresenceStreamUrl(e.target.value)}
                    placeholder="https://www.twitch.tv/discord"
                    disabled={presenceType !== 'STREAMING'}
                    style={{ width: '100%', padding: 'var(--space-3)', background: presenceType === 'STREAMING' ? 'var(--surface-1)' : 'var(--surface-0)', border: '1px solid var(--border)', color: presenceType === 'STREAMING' ? 'var(--text-1)' : 'var(--text-3)', outline: 'none', fontFamily: 'var(--font-mono)', borderRadius: 'var(--r2)', opacity: presenceType === 'STREAMING' ? 1 : 0.6 }}
                  />
                </div>
              </div>

              {saveMessage.text && (
                <div style={{ fontSize: '12px', fontFamily: 'var(--font-mono)', color: saveMessage.isError ? 'var(--red)' : 'var(--green)', padding: 'var(--space-2)', border: '1px solid currentColor', background: 'var(--surface-1)' }}>
                  &gt;&gt;&gt; {saveMessage.text}
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button 
                  type="submit"
                  className="btn btn--primary"
                  disabled={saving}
                  style={{ padding: '8px 24px', fontFamily: 'var(--font-mono)', fontWeight: 'bold', letterSpacing: '0.05em' }}
                >
                  {saving ? t("SAVING...") : t("COMMIT PRESENCE CONFIG")}
                </button>
              </div>
            </form>
          </Panel>
        </div>

        {/* Live Engine Console Terminal */}
        <div className="col-span-12" style={{ marginTop: 'var(--space-6)' }}>
          <LiveConsole />
        </div>
      </div>
    </Workspace>
  );
}
