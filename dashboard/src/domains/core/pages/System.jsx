import React from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import Workspace, { HeaderZone, StatusZone, KpiTile } from '../../../shared/layouts/Workspace.jsx';
import Panel from '../../../shared/primitives/Panel.jsx';
import DataSlab from '../../../shared/primitives/DataSlab.jsx';
import MasonryGrid from '../../../shared/primitives/MasonryGrid.jsx';
import IMEInput from '../../../shared/primitives/IMEInput.jsx';
import { useSystem } from '../hooks/useSystem.js';
import { useGuild } from '../../../shared/hooks/useGuild.js';
import { useAuth } from '../../../app/providers/AuthProvider.jsx';
import { DEFAULT_APP_ROUTE } from '../../../app/router/routeUtils.js';
import { RefreshCw, AlertTriangle, Sparkles, Upload, RotateCcw, Globe, Server } from 'lucide-react';
import { useLanguage } from '../../../shared/context/LanguageContext.jsx';
import { useNotify } from '../../../shared/context/NotificationContext.jsx';
import LiveConsole from '../components/LiveConsole.jsx';
import UpstashMetrics from '../components/UpstashMetrics.jsx';
import UptimeRobotStatus from '../components/UptimeRobotStatus.jsx';
import { systemService } from '../services/system.service.js';

export default function SystemPage() {
  const location = useLocation();
  const highlight = location.state?.highlight;
  const { config, selectedGuild } = useGuild();
  const { loading: authLoading, isBotAdmin } = useAuth() ?? {};
  const { status, loading, isError, error, errorStatus, refetch } = useSystem(45000, {
    enabled: !authLoading && Boolean(isBotAdmin),
  });
  const { t } = useLanguage();
  const notify = useNotify();

  const [presenceText, setPresenceText] = React.useState('');
  const [presenceType, setPresenceType] = React.useState('PLAYING');
  const [presenceStreamUrl, setPresenceStreamUrl] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const presenceDirtyRef = React.useRef(false);
  const presenceInitializedRef = React.useRef(false);
  const isMountedRef = React.useRef(true);

  React.useEffect(() => {
    isMountedRef.current = true;
    return () => { isMountedRef.current = false; };
  }, []);

  // Bot Profile Studio state
  const [profilePresets, setProfilePresets] = React.useState([]);
  const [profileScope, setProfileScope] = React.useState('global');
  const [selectedPresetId, setSelectedPresetId] = React.useState('cyber-tactical');
  const [usePresetAvatar, setUsePresetAvatar] = React.useState(true);
  const [usePresetBanner, setUsePresetBanner] = React.useState(true);
  const [customAvatarDataUri, setCustomAvatarDataUri] = React.useState('');
  const [customBannerDataUri, setCustomBannerDataUri] = React.useState('');
  const [clearAvatar, setClearAvatar] = React.useState(false);
  const [clearBanner, setClearBanner] = React.useState(false);
  const [profileNick, setProfileNick] = React.useState('');
  const [profileBio, setProfileBio] = React.useState('');
  const [applyingProfile, setApplyingProfile] = React.useState(false);

  React.useEffect(() => {
    if (status?.presence && (!presenceInitializedRef.current || !presenceDirtyRef.current)) {
      setPresenceText(status.presence.text || '');
      setPresenceType(status.presence.type || 'PLAYING');
      setPresenceStreamUrl(status.presence.streamUrl || '');
      presenceInitializedRef.current = true;
    }
  }, [status]);

  React.useEffect(() => {
    if (!isBotAdmin || authLoading) return;
    let cancelled = false;
    systemService.fetchBotProfilePresets()
      .then((presets) => {
        if (cancelled || !presets.length) return;
        setProfilePresets(presets);
        const first = presets[0];
        setSelectedPresetId(first.id);
        setProfileBio((prev) => prev || first.defaultGlobalBio || '');
      })
      .catch(() => null);
    return () => { cancelled = true; };
  }, [authLoading, isBotAdmin]);

  React.useEffect(() => {
    if (profileScope === 'guild' && !selectedGuild?.id) {
      setProfileScope('global');
    }
  }, [profileScope, selectedGuild?.id]);

  const activePreset = profilePresets.find((p) => p.id === selectedPresetId) || profilePresets[0] || null;
  const maxBioLength = profileScope === 'global' ? 400 : 190;

  const handleScopeChange = (nextScope) => {
    if (nextScope === 'guild' && !selectedGuild?.id) return;
    const prevDefault = profileScope === 'global' ? activePreset?.defaultGlobalBio : activePreset?.defaultGuildBio;
    const nextDefault = nextScope === 'global' ? activePreset?.defaultGlobalBio : activePreset?.defaultGuildBio;
    if ((!profileBio || profileBio === prevDefault) && nextDefault) {
      setProfileBio(nextDefault);
    } else if (nextScope === 'guild' && profileBio.length > 190) {
      setProfileBio(profileBio.slice(0, 190));
    }
    setProfileScope(nextScope);
  };

  const handleLoadPreset = (preset) => {
    if (!preset) return;
    setSelectedPresetId(preset.id);
    setUsePresetAvatar(true);
    setUsePresetBanner(true);
    setCustomAvatarDataUri('');
    setCustomBannerDataUri('');
    setClearAvatar(false);
    setClearBanner(false);
    setProfileBio(profileScope === 'guild' ? (preset.defaultGuildBio || '') : (preset.defaultGlobalBio || ''));
    notify.success(t('Loaded Cyber Tribal preset into preview.'), { id: 'bot-profile-preset' });
  };

  const handleProfileImageSelect = (kind, event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
      notify.error(t('Unsupported image format. Please choose PNG, JPG, WebP, or GIF.'), { id: 'bot-profile-img' });
      return;
    }
    if (file.size > 750 * 1024) {
      notify.error(t('Image exceeds 750 KB limit. Please choose a smaller file.'), { id: 'bot-profile-img' });
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      if (!dataUrl) return;
      if (kind === 'avatar') {
        setCustomAvatarDataUri(dataUrl);
        setUsePresetAvatar(false);
        setClearAvatar(false);
      } else {
        setCustomBannerDataUri(dataUrl);
        setUsePresetBanner(false);
        setClearBanner(false);
      }
    };
    reader.readAsDataURL(file);
  };

  const handleApplyBotProfile = async (e) => {
    e.preventDefault();
    setApplyingProfile(true);
    try {
      const payload = {
        scope: profileScope,
        ...(profileScope === 'guild' ? { guildId: selectedGuild?.id } : {}),
        ...(selectedPresetId ? { presetId: selectedPresetId } : {}),
        usePresetAvatar: Boolean(selectedPresetId && usePresetAvatar && !customAvatarDataUri && !clearAvatar),
        usePresetBanner: Boolean(selectedPresetId && usePresetBanner && !customBannerDataUri && !clearBanner),
        clearAvatar,
        clearBanner,
        ...(customAvatarDataUri ? { avatarDataUri: customAvatarDataUri } : {}),
        ...(customBannerDataUri ? { bannerDataUri: customBannerDataUri } : {}),
        bio: profileBio,
        ...(profileScope === 'guild' ? { nick: profileNick } : {}),
      };
      const queuedRes = await systemService.saveBotProfile(payload);
      if (!queuedRes?.success || !queuedRes?.jobId) {
        notify.error(queuedRes?.error || t('Failed to apply bot profile.'), { id: 'bot-profile-apply' });
        return;
      }

      let finalResult = null;
      for (let attempt = 0; attempt < 15; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 800));
        if (!isMountedRef.current) return;
        const jobRes = await systemService.fetchBotProfileJob(queuedRes.jobId).catch(() => null);
        if (!isMountedRef.current) return;
        if (jobRes && jobRes.status && jobRes.status !== 'pending') {
          finalResult = jobRes;
          break;
        }
      }

      if (finalResult?.status === 'ok') {
        notify.success(t('Bot profile applied to Discord successfully!'), { id: 'bot-profile-apply' });
      } else if (finalResult?.status === 'error') {
        notify.error(finalResult.error || t('Failed to apply bot profile.'), { id: 'bot-profile-apply' });
      } else {
        notify.success(t('Bot profile update queued to bot.'), { id: 'bot-profile-apply' });
      }
    } catch (err) {
      notify.error(err.message || t('Failed to apply bot profile.'), { id: 'bot-profile-apply' });
    } finally {
      setApplyingProfile(false);
    }
  };

  const handleSavePresence = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await systemService.saveBotPresence({
        text: presenceText,
        type: presenceType,
        streamUrl: presenceStreamUrl
      });
      if (res.success) {
        presenceDirtyRef.current = false;
        notify.success(t('Presence updated successfully!'), { id: 'system-presence' });
        refetch();
      } else {
        notify.error(res.error || t('Failed to update presence.'), { id: 'system-presence' });
      }
    } catch (err) {
      notify.error(err.message || t('Failed to update presence.'), { id: 'system-presence' });
    } finally {
      setSaving(false);
    }
  };

  const serverName = selectedGuild?.name ? selectedGuild.name.toUpperCase() : '';
  const accessDenied = !authLoading && (!isBotAdmin || status?.isBotAdmin === false || errorStatus === 403);

  React.useEffect(() => {
    if (accessDenied) {
      notify.warning(t('ACCESS_DENIED // BOT ADMIN CLEARANCE REQUIRED'), {
        id: 'system-access-denied',
      });
    }
  }, [accessDenied, notify, t]);

  if (authLoading) {
    return (
      <div style={{ padding: 'var(--space-10)', textAlign: 'center', fontFamily: 'var(--font-mono)' }}>
        {t("ESTABLISHING ENGINE CONNECTION TELEMETRY...")}
      </div>
    );
  }

  if (accessDenied) {
    return <Navigate to={DEFAULT_APP_ROUTE} replace />;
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
            border: '1px solid var(--accent-border)',
            backgroundColor: 'var(--accent-dim)',
            padding: 'var(--space-5)',
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--space-4)',
            fontFamily: 'var(--font-mono)'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)', color: 'var(--accent)', fontWeight: 'bold', fontSize: '13px' }}>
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
              <div className="col-span-4" style={{ background: 'var(--surface-0)', border: '1px solid var(--border)', padding: 'var(--space-4)' }}>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-3)' }}>{t("RIOT API CONNECTIVITY")}</span>
                <div style={{ fontSize: '14px', fontWeight: 'bold', marginTop: 'var(--space-2)', color: config?.riotApiKeyConfigured ? 'var(--accent)' : 'var(--text-3)' }}>
                  &gt;&gt;&gt; {t(config?.riotApiKeyConfigured ? 'KEY_NOMINAL' : 'NO_KEY_PROVIDED')}
                </div>
              </div>
              <div className="col-span-4" style={{ background: 'var(--surface-0)', border: '1px solid var(--border)', padding: 'var(--space-4)' }}>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-3)' }}>{t("TFT CONFIG STATUS")}</span>
                <div style={{ fontSize: '14px', fontWeight: 'bold', marginTop: 'var(--space-2)', color: config?.tftApiKeyConfigured ? 'var(--accent)' : 'var(--text-3)' }}>
                  &gt;&gt;&gt; {t(config?.tftApiKeyConfigured ? 'KEY_NOMINAL' : 'NO_KEY_PROVIDED')}
                </div>
              </div>
              <div className="col-span-4" style={{ background: 'var(--surface-0)', border: '1px solid var(--border)', padding: 'var(--space-4)' }}>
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
                      <div style={{ fontSize: '14px', fontWeight: 'bold', marginTop: 'var(--space-2)', color: isUp ? 'var(--accent)' : 'var(--text-3)' }}>
                        &gt;&gt;&gt; {isUp ? `${t('ONLINE')} (${lava.connectedNodes}/${lava.totalNodes})` : `${t('DISCONNECTED')} (0/${lava.totalNodes})`}
                      </div>
                    );
                  }
                  return (
                    <div style={{ fontSize: '14px', fontWeight: 'bold', marginTop: 'var(--space-2)', color: 'var(--text-2)' }}>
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
                    onChange={(e) => {
                      presenceDirtyRef.current = true;
                      setPresenceText(e.target.value);
                    }}
                    placeholder={presenceType === 'CUSTOM' ? '✨ Drowning in Her Eyes.' : '/help | {guilds} servers'}
                    required
                    maxLength={128}
                    style={{ width: '100%', padding: 'var(--space-3)', background: 'var(--surface-1)', border: '1px solid var(--border)', color: 'var(--text-1)', outline: 'none', fontFamily: 'var(--font-mono)', borderRadius: 'var(--r2)' }}
                  />
                  <span style={{ fontSize: '11px', color: 'var(--text-3)', display: 'block', marginTop: 'var(--space-2)' }}>
                    {t("Supports dynamic placeholders: {guilds} (servers), {users} (members), {ping} (latency), {uptime} (uptime), {prefix} (prefix).")}
                  </span>
                  {presenceType === 'CUSTOM' && (
                    <span style={{ fontSize: '11px', color: 'var(--accent)', fontFamily: 'var(--font-mono)', display: 'block', marginTop: 'var(--space-1)' }}>
                      {t("Custom Status displays text & Unicode emojis directly without a Playing/Watching prefix.")}
                    </span>
                  )}
                </div>

                <div className="col-span-3">
                  <label style={{ display: 'block', fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--text-3)', fontWeight: 'bold', marginBottom: 'var(--space-2)' }}>
                    {t("ACTIVITY TYPE")}
                  </label>
                  <select
                    value={presenceType}
                    onChange={(e) => {
                      presenceDirtyRef.current = true;
                      setPresenceType(e.target.value);
                    }}
                    style={{ width: '100%', padding: 'var(--space-3)', background: 'var(--surface-1)', border: '1px solid var(--border)', color: 'var(--text-1)', outline: 'none', fontFamily: 'var(--font-mono)', borderRadius: 'var(--r2)' }}
                  >
                    <option value="PLAYING">{t("PLAYING")}</option>
                    <option value="WATCHING">{t("WATCHING")}</option>
                    <option value="LISTENING">{t("LISTENING")}</option>
                    <option value="STREAMING">{t("STREAMING")}</option>
                    <option value="COMPETING">{t("COMPETING")}</option>
                    <option value="CUSTOM">{t("CUSTOM")}</option>
                  </select>
                </div>

                <div className="col-span-3">
                  <label style={{ display: 'block', fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--text-3)', fontWeight: 'bold', marginBottom: 'var(--space-2)' }}>
                    {t("STREAM URL (TWITCH/YT)")}
                  </label>
                  <input
                    type="text"
                    value={presenceStreamUrl}
                    onChange={(e) => {
                      presenceDirtyRef.current = true;
                      setPresenceStreamUrl(e.target.value);
                    }}
                    placeholder="https://www.twitch.tv/discord"
                    disabled={presenceType !== 'STREAMING'}
                    style={{ width: '100%', padding: 'var(--space-3)', background: presenceType === 'STREAMING' ? 'var(--surface-1)' : 'var(--surface-0)', border: '1px solid var(--border)', color: presenceType === 'STREAMING' ? 'var(--text-1)' : 'var(--text-3)', outline: 'none', fontFamily: 'var(--font-mono)', borderRadius: 'var(--r2)', opacity: presenceType === 'STREAMING' ? 1 : 0.6 }}
                  />
                </div>
              </div>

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

        {/* Bot Profile Studio (Avatar, Banner, Bio & Per-Server Branding) */}
        <div className="col-span-12" style={{ marginTop: 'var(--space-6)' }}>
          <Panel
            title={t("BOT PROFILE STUDIO (AVATAR • BANNER • BIO)")}
            accent
            actions={
              activePreset ? (
                <button
                  type="button"
                  className="btn btn--secondary"
                  onClick={() => handleLoadPreset(activePreset)}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '6px 12px', fontSize: '11px' }}
                >
                  <Sparkles size={13} />
                  <span>{t("LOAD PRESET")}</span>
                </button>
              ) : null
            }
          >
            <form onSubmit={handleApplyBotProfile} style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
              <div className="grid-12" style={{ gap: 'var(--space-5)' }}>
                {/* Live Discord Profile Card Preview */}
                <div className="col-span-4">
                  <div style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--text-3)', fontWeight: 'bold', marginBottom: 'var(--space-2)' }}>
                    {t("LIVE PROFILE PREVIEW")}
                  </div>
                  <div style={{ border: '1px solid var(--border-strong)', background: 'var(--surface-1)', overflow: 'hidden' }}>
                    {/* 5:2 Banner Preview */}
                    <div style={{ width: '100%', aspectRatio: '5 / 2', background: 'var(--surface-0)', borderBottom: '1px solid var(--border)', position: 'relative', overflow: 'hidden' }}>
                      {!clearBanner && (customBannerDataUri || (usePresetBanner && activePreset?.bannerPreviewUrl)) ? (
                        <img
                          src={customBannerDataUri || activePreset?.bannerPreviewUrl}
                          alt={t("Bot Banner Preview")}
                          style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                        />
                      ) : (
                        <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-3)' }}>
                          {t("NO BANNER SET")}
                        </div>
                      )}
                    </div>

                    <div style={{ padding: '0 16px 16px 16px' }}>
                      {/* Circular Masked Avatar */}
                      <div style={{ width: '76px', height: '76px', marginTop: '-38px', position: 'relative', zIndex: 2, background: 'var(--surface-0)', padding: '3px', clipPath: 'circle(50%)' }}>
                        {!clearAvatar && (customAvatarDataUri || (usePresetAvatar && activePreset?.avatarPreviewUrl)) ? (
                          <img
                            src={customAvatarDataUri || activePreset?.avatarPreviewUrl}
                            alt={t("Bot Avatar Preview")}
                            style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block', clipPath: 'circle(50%)' }}
                          />
                        ) : (
                          <div style={{ width: '100%', height: '100%', background: 'var(--surface-2)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-3)', clipPath: 'circle(50%)' }}>
                            BOT
                          </div>
                        )}
                      </div>

                      <div style={{ marginTop: '10px', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <span style={{ fontWeight: 'bold', fontSize: '16px', color: 'var(--text-1)' }}>
                          {profileScope === 'guild' && profileNick.trim() ? profileNick.trim() : 'uvq6unH'}
                        </span>
                        <span style={{ fontSize: '10px', fontFamily: 'var(--font-mono)', padding: '2px 6px', background: 'var(--accent)', color: 'var(--bg)', fontWeight: 'bold' }}>
                          APP
                        </span>
                      </div>

                      <div style={{ marginTop: '4px', fontSize: '12px', fontFamily: 'var(--font-mono)', color: 'var(--accent)' }}>
                        {presenceType === 'CUSTOM' ? (presenceText || '✨ Drowning in Her Eyes.') : `${presenceType}: ${presenceText || '/help'}`}
                      </div>

                      <div style={{ marginTop: '12px', padding: '10px', border: '1px solid var(--border)', background: 'var(--surface-0)' }}>
                        <div style={{ fontSize: '10px', fontFamily: 'var(--font-mono)', color: 'var(--text-3)', marginBottom: '6px' }}>
                          {profileScope === 'global' ? t("APP DESCRIPTION (GLOBAL)") : t("SERVER BIO (PER-GUILD)")}
                        </div>
                        <div style={{ fontSize: '12px', color: 'var(--text-2)', lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                          {profileBio.trim() || t("No description configured.")}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Controls Column */}
                <div className="col-span-8" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
                  {/* Target Scope */}
                  <div>
                    <label style={{ display: 'block', fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--text-3)', fontWeight: 'bold', marginBottom: 'var(--space-2)' }}>
                      {t("TARGET PROFILE SCOPE")}
                    </label>
                    <div style={{ display: 'flex', gap: 'var(--space-2)', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        onClick={() => handleScopeChange('global')}
                        className={`btn ${profileScope === 'global' ? 'btn--primary' : 'btn--secondary'}`}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '8px 14px', fontSize: '11px' }}
                      >
                        <Globe size={13} />
                        <span>{t("GLOBAL BOT PROFILE")}</span>
                      </button>
                      <button
                        type="button"
                        disabled={!selectedGuild?.id}
                        onClick={() => handleScopeChange('guild')}
                        className={`btn ${profileScope === 'guild' ? 'btn--primary' : 'btn--secondary'}`}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '8px 14px', fontSize: '11px', opacity: selectedGuild?.id ? 1 : 0.5 }}
                      >
                        <Server size={13} />
                        <span>{t("CURRENT SERVER ONLY")}{selectedGuild?.name ? ` (${selectedGuild.name})` : ''}</span>
                      </button>
                    </div>
                    <span style={{ fontSize: '11px', color: 'var(--text-3)', display: 'block', marginTop: 'var(--space-1)' }}>
                      {profileScope === 'global'
                        ? t("Updates the bot's global Avatar, Banner, and Application Description across all servers.")
                        : t("Overrides Avatar, Banner, Nickname, and Bio inside the active server only.")}
                    </span>
                  </div>

                  {/* Avatar & Banner Upload / Preset Controls */}
                  <div className="grid-12" style={{ gap: 'var(--space-3)' }}>
                    <div className="col-span-6" style={{ padding: '12px', border: '1px solid var(--border)', background: 'var(--surface-1)', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      <div style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', fontWeight: 'bold', color: 'var(--text-2)' }}>
                        {t("BOT AVATAR (512×512)")}
                      </div>
                      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                        <label className="btn btn--secondary" style={{ padding: '6px 10px', fontSize: '11px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                          <Upload size={12} />
                          <span>{t("UPLOAD")}</span>
                          <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={(e) => handleProfileImageSelect('avatar', e)} style={{ display: 'none' }} />
                        </label>
                        {activePreset && (
                          <button
                            type="button"
                            className="btn btn--secondary"
                            onClick={() => { setUsePresetAvatar(true); setCustomAvatarDataUri(''); setClearAvatar(false); }}
                            style={{ padding: '6px 10px', fontSize: '11px', display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                          >
                            <RotateCcw size={12} />
                            <span>{t("PRESET")}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn--danger"
                          onClick={() => { setClearAvatar(true); setUsePresetAvatar(false); setCustomAvatarDataUri(''); }}
                          style={{ padding: '6px 10px', fontSize: '11px' }}
                        >
                          {t("CLEAR")}
                        </button>
                      </div>
                    </div>

                    <div className="col-span-6" style={{ padding: '12px', border: '1px solid var(--border)', background: 'var(--surface-1)', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      <div style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', fontWeight: 'bold', color: 'var(--text-2)' }}>
                        {t("BOT BANNER (960×384)")}
                      </div>
                      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                        <label className="btn btn--secondary" style={{ padding: '6px 10px', fontSize: '11px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                          <Upload size={12} />
                          <span>{t("UPLOAD")}</span>
                          <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={(e) => handleProfileImageSelect('banner', e)} style={{ display: 'none' }} />
                        </label>
                        {activePreset && (
                          <button
                            type="button"
                            className="btn btn--secondary"
                            onClick={() => { setUsePresetBanner(true); setCustomBannerDataUri(''); setClearBanner(false); }}
                            style={{ padding: '6px 10px', fontSize: '11px', display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                          >
                            <RotateCcw size={12} />
                            <span>{t("PRESET")}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn--danger"
                          onClick={() => { setClearBanner(true); setUsePresetBanner(false); setCustomBannerDataUri(''); }}
                          style={{ padding: '6px 10px', fontSize: '11px' }}
                        >
                          {t("CLEAR")}
                        </button>
                      </div>
                    </div>
                  </div>
                  <span style={{ fontSize: '11px', color: 'var(--text-3)', fontFamily: 'var(--font-mono)' }}>
                    {t("Supports PNG, JPG, WebP, and animated GIF up to 750 KB.")}
                  </span>

                  {/* Per-Guild Nickname */}
                  {profileScope === 'guild' && (
                    <div>
                      <label style={{ display: 'block', fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--text-3)', fontWeight: 'bold', marginBottom: 'var(--space-2)' }}>
                        {t("SERVER NICKNAME (OPTIONAL)")}
                      </label>
                      <IMEInput
                        type="text"
                        value={profileNick}
                        onChange={(e) => setProfileNick(e.target.value)}
                        placeholder={t("Leave empty to use default bot name")}
                        maxLength={32}
                        style={{ width: '100%', padding: 'var(--space-3)', background: 'var(--surface-1)', border: '1px solid var(--border)', color: 'var(--text-1)', outline: 'none', fontFamily: 'var(--font-mono)' }}
                      />
                    </div>
                  )}

                  {/* Bio / Description */}
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 'var(--space-2)' }}>
                      <label style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--text-3)', fontWeight: 'bold' }}>
                        {profileScope === 'global' ? t("BOT DESCRIPTION / BIO") : t("SERVER BIO")}
                      </label>
                      <span style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--text-3)' }}>
                        {profileBio.length}/{maxBioLength}
                      </span>
                    </div>
                    <IMEInput
                      multiline
                      rows={4}
                      value={profileBio}
                      onChange={(e) => setProfileBio(e.target.value.slice(0, maxBioLength))}
                      maxLength={maxBioLength}
                      placeholder={t("Supports Discord Markdown (`code`, **bold**, emojis, spoilers ||text||) and plain URLs (https://...)...")}
                      style={{ width: '100%', padding: 'var(--space-3)', background: 'var(--surface-1)', border: '1px solid var(--border)', color: 'var(--text-1)', outline: 'none', fontFamily: 'var(--font-mono)', resize: 'vertical' }}
                    />
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                    <button
                      type="submit"
                      className="btn btn--primary"
                      disabled={applyingProfile}
                      style={{ padding: '10px 24px', fontFamily: 'var(--font-mono)', fontWeight: 'bold', letterSpacing: '0.05em' }}
                    >
                      {applyingProfile ? t("APPLYING TO DISCORD...") : t("APPLY PROFILE TO DISCORD")}
                    </button>
                  </div>
                </div>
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
