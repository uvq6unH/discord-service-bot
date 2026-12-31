import React from 'react';
import Workspace, { HeaderZone, StatusZone, KpiTile } from '../../../shared/layouts/Workspace.jsx';
import Panel from '../../../shared/primitives/Panel.jsx';
import DataSlab from '../../../shared/primitives/DataSlab.jsx';
import CommandConfigRow from '../../../shared/components/CommandConfigRow.jsx';
import PermissionGuard from '../../core/components/PermissionGuard.jsx';
import { useMusic } from '../hooks/useMusic.js';
import { useGuild } from '../../../shared/hooks/useGuild.js';
import { useLanguage } from '../../../shared/context/LanguageContext.jsx';

export default function MusicServicesPage() {
  const { 
    config, 
    loading, 
    updateConfig, 
    handleVolumeChange, 
    handlePrefixChange 
  } = useMusic();
  const { guildData, selectedGuild, userRole, userRoleLoading } = useGuild();
  const { t } = useLanguage();

  if (loading || !config) {
    return (
      <div style={{ padding: 'var(--space-10)', textAlign: 'center', fontFamily: 'var(--font-mono)' }}>
        {t("INITIALIZING AUDIO CORE TELEMETRY...")}
      </div>
    );
  }

  const roles = guildData?.roles ?? [];
  const channels = guildData?.channels ?? [];
  const voiceChannels = channels.filter(c => Number(c.type) === 2 && c.id !== config.tempVcMasterChannelId);
  const isMusicEnabled = config.musicEnabled ?? false;
  const music = config.music ?? {};
  const volume = music.defaultVolume ?? 70;
  const stay247Enabled = Boolean(music.stay247Enabled);
  const stay247ChannelId = String(music.stay247ChannelId ?? '').trim();

  const handleStay247Toggle = (checked) => {
    if (checked && !stay247ChannelId) {
      const firstVoice = voiceChannels[0]?.id ?? '';
      if (!firstVoice) return;
      updateConfig({ music: { ...music, stay247Enabled: true, stay247ChannelId: firstVoice } });
      return;
    }
    updateConfig({ music: { ...music, stay247Enabled: checked } });
  };

  const handleStay247ChannelChange = (channelId) => {
    const trimmed = String(channelId ?? '').trim();
    updateConfig({
      music: {
        ...music,
        stay247ChannelId: trimmed,
        stay247Enabled: trimmed ? stay247Enabled : false,
      },
    });
  };

  const serverName = selectedGuild?.name ? selectedGuild.name.toUpperCase() : '';

  return (
    <PermissionGuard role={userRole} loading={userRoleLoading} allowed={['owner', 'admin']}>
    <Workspace>
      {/* 1. Header Zone */}
      <HeaderZone
        title={serverName ? `${serverName} // LAVALINK AUDIO CONSOLE` : 'LAVALINK AUDIO CONSOLE'}
        subtitle={t("Manage active Lavalink voice connections, player volumes, and song request command routing.")}
      />

      {/* 2. Status Zone */}
      <StatusZone>
        <KpiTile 
          label={t("Audio Core Status")} 
          value={isMusicEnabled ? t('NOMINAL') : t('OFFLINE')} 
          sub="LAVALINK_STREAM_STATE"
        />
        <KpiTile 
          label={t("Default Volume Cap")} 
          value={`${volume}%`} 
          sub="INITIAL_DB_VOLUME"
        />
        <KpiTile 
          label={t("Audio Command Prefix")} 
          value={config.musicPrefix ? `"${config.musicPrefix}"` : '"hb"'} 
          sub="TEXT_INVOCATION_PREFIX"
        />
        <KpiTile 
          label={t("Music Commands")} 
          value={(config.music?.commands ?? []).filter(c => c.enabled !== false).length} 
          sub="ENABLED_COMMANDS"
        />
      </StatusZone>

      {/* 3. Workspace Zone */}
      <div className="grid-12">
        {/* Panel 1: Audio Core Configuration */}
        <div className="col-span-6">
          <Panel title={t("AUDIO ENGINE CONFIG")} accent>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-2)' }}>
                {t("GLOBAL AUDIO STREAM MODULE")}
              </span>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  className="toggle-switch__input"
                  checked={isMusicEnabled}
                  onChange={e => updateConfig({ musicEnabled: e.target.checked })}
                />
                <div className="toggle-switch__track">
                  <div className="toggle-switch__thumb" />
                </div>
              </label>
            </div>

            <div className="form-group" style={{ opacity: isMusicEnabled ? 1 : 0.4, marginTop: 'var(--space-3)' }}>
              <label className="form-label">{t("Audio Invocation Prefix")}</label>
              <input
                className="form-input"
                style={{ width: '120px', fontFamily: 'var(--font-mono)' }}
                disabled={!isMusicEnabled}
                value={config.musicPrefix ?? 'hb'}
                placeholder="hb"
                onChange={e => handlePrefixChange(e.target.value)}
              />
            </div>
          </Panel>

          <Panel title={t("LAVALINK AUDIO ENGINE")} accent style={{ marginTop: 'var(--space-5)' }}>
            <DataSlab 
              label={t("Guild Music Module")} 
              value={isMusicEnabled ? t('ACTIVE') : t('DISABLED')} 
              sub={t("Host Lavalink nodes are configured via bot runtime environment variables.")}
              highlight={isMusicEnabled}
            />
            <span style={{ fontSize: '11px', color: 'var(--text-3)', fontFamily: 'var(--font-mono)' }}>
              &gt;&gt;&gt; {t("Audio nodes are configured inside server environment settings.")}
            </span>
          </Panel>
        </div>

        {/* Panel 2: Stream Defaults */}
        <div className="col-span-6">
          <Panel title={t("PLAYBACK COEFFICIENTS")} accent>
            <div className="form-group" style={{ opacity: isMusicEnabled ? 1 : 0.4 }}>
              <label className="form-label" style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>{t("INITIAL VOLUME THRESHOLD")}</span>
                <span style={{ fontFamily: 'var(--font-mono)' }}>{volume}%</span>
              </label>
              <input
                type="range"
                min={0}
                max={100}
                className="form-input"
                style={{ cursor: 'pointer', padding: 0 }}
                disabled={!isMusicEnabled}
                value={volume}
                onChange={e => handleVolumeChange(e.target.value)}
              />
            </div>
            
            <div style={{ paddingLeft: 'var(--space-4)', borderLeft: '2px solid var(--accent)', marginTop: 'var(--space-2)', opacity: isMusicEnabled ? 1 : 0.4 }}>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'var(--text-3)' }}>{t("SUPPORTED VOICE SCHEMAS:")}</span>
              <div style={{ display: 'flex', gap: 'var(--space-2)', marginTop: 'var(--space-1)' }}>
                {['Youtube', 'Spotify', 'Soundcloud', 'Twitch'].map(provider => (
                  <span key={provider} style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', padding: 'var(--space-half) var(--space-1-5)', backgroundColor: 'var(--surface-1)', border: '1px solid var(--border)' }}>
                    {provider.toUpperCase()}
                  </span>
                ))}
              </div>
            </div>
          </Panel>
        </div>

        {/* 24/7 Voice Presence Panel */}
        <div className="col-span-12" style={{ marginTop: 'var(--space-5)' }}>
          <Panel title={t("24/7 VOICE PRESENCE")} accent>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 'var(--space-3)' }}>
              <div>
                <div style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-1)', fontWeight: 600 }}>
                  {t("KEEP BOT IN VOICE CHANNEL 24/7")}
                </div>
                <div style={{ fontSize: '11px', color: 'var(--text-3)', marginTop: 'var(--space-1)' }}>
                  {t("Uses lightweight Gateway OP 4 when idle and connects Lavalink only during playback. TempVC channels are excluded.")}
                </div>
              </div>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  className="toggle-switch__input"
                  checked={stay247Enabled}
                  disabled={!voiceChannels.length && !stay247Enabled}
                  onChange={e => handleStay247Toggle(e.target.checked)}
                />
                <div className="toggle-switch__track">
                  <div className="toggle-switch__thumb" />
                </div>
              </label>
            </div>

            <div className="form-group" style={{ marginTop: 'var(--space-4)' }}>
              <label className="form-label">{t("Target Voice Channel")}</label>
              <select
                className="form-input"
                style={{ maxWidth: '360px', fontFamily: 'var(--font-mono)' }}
                value={stay247ChannelId}
                onChange={e => handleStay247ChannelChange(e.target.value)}
              >
                <option value="">{t("— Select a Voice Channel —")}</option>
                {voiceChannels.map(ch => (
                  <option key={ch.id} value={ch.id}>
                    🔊 {ch.name}
                  </option>
                ))}
              </select>
            </div>

            <div style={{ fontSize: '11px', color: 'var(--text-3)', fontFamily: 'var(--font-mono)', marginTop: 'var(--space-2)' }}>
              &gt;&gt;&gt; {t("Commands: /247 start [channel], /247 stop, /247 status (Manage Server / Admin / Owner only).")}
            </div>
          </Panel>
        </div>

        {/* Music Commands Panel */}
        <div className="col-span-12" style={{ marginTop: 'var(--space-6)' }}>
          <Panel title={t("AUDIO SYSTEM COMMANDS ROUTING")} accent>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
              {(config.music?.commands ?? []).map(c => {
                const prefix = config.musicPrefix ? `${config.musicPrefix} ` : 'hb ';
                return (
                  <CommandConfigRow
                    key={c.type}
                    cmd={c}
                    roles={roles}
                    displayPrefix={prefix}
                    onUpdate={updatedCmd => {
                      const currentList = config.music?.commands ?? [];
                      const updatedList = currentList.map(x => x.type === c.type ? updatedCmd : x);
                      updateConfig({ music: { ...music, commands: updatedList } });
                    }}
                  />
                );
              })}
            </div>
          </Panel>
        </div>

      </div>
    </Workspace>
    </PermissionGuard>
  );
}
