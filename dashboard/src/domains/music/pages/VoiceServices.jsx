import React, { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import Workspace, { HeaderZone, StatusZone, KpiTile } from '../../../shared/layouts/Workspace.jsx';
import Panel from '../../../shared/primitives/Panel.jsx';
import DataSlab from '../../../shared/primitives/DataSlab.jsx';
import CommandConfigRow from '../../../shared/components/CommandConfigRow.jsx';
import { useMusic } from '../hooks/useMusic.js';
import { useGuild } from '../../../shared/hooks/useGuild.js';
import { useLanguage } from '../../../shared/context/LanguageContext.jsx';
import { Mic, Radio, Volume2, ShieldCheck, Wand2 } from 'lucide-react';
import { apiFetch } from '../../../api.js';

const VOICE_TYPES = ['voice', 'setup'];

export default function VoiceServicesPage() {
  const { config, loading, updateConfig } = useMusic();
  const queryClient = useQueryClient();
  const { guildData, selectedGuild, syncServerConfig } = useGuild();
  const { t } = useLanguage();
  const [settingUp, setSettingUp] = useState(false);
  const [setupFeedback, setSetupFeedback] = useState(null);

  if (loading || !config) {
    return (
      <div style={{ padding: 'var(--space-10)', textAlign: 'center', fontFamily: 'var(--font-mono)' }}>
        {t("LAUNCHING VOICEMASTER VC CONSOLE...")}
      </div>
    );
  }

  const roles = guildData?.roles ?? [];
  const channels = guildData?.channels ?? [];
  const categories = (channels || []).filter(c => c.type === 4);

  const voiceCmds = (config.core?.commands ?? []).filter(c => VOICE_TYPES.includes(c.type));
  const isTempVcActive = Boolean(config.tempVcEnabled);
  const masterChannel = channels.find(c => c.id === config.tempVcMasterChannelId);
  const parentCategory = categories.find(c => c.id === config.tempVcCategoryId);

  const handleRunAutoSetup = async () => {
    const guildId = selectedGuild?.id;
    if (!guildId) return;
    setSettingUp(true);
    setSetupFeedback(null);
    try {
      const res = await apiFetch(`/api/guilds/${guildId}/temp-vc-setup`, {
        method: 'POST'
      });
      const data = await res.json();
      if (data.error) {
        setSetupFeedback({ type: 'error', text: data.error });
        return;
      }
      if (syncServerConfig) {
        syncServerConfig({
          tempVcEnabled: true,
          ...(data.categoryId ? { tempVcCategoryId: data.categoryId } : {}),
          ...(data.masterChannelId ? { tempVcMasterChannelId: data.masterChannelId } : {}),
          ...(data.controlChannelId ? { tempVcControlChannelId: data.controlChannelId } : {}),
        });
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['config', guildId] }),
        queryClient.invalidateQueries({ queryKey: ['guild-data', guildId] }),
      ]);
      setSetupFeedback({
        type: 'success',
        text: data.message || (data.queued ? t('VoiceMaster setup queued to bot.') : t('VoiceMaster setup completed.'))
      });
    } catch (err) {
      console.error('Error in temp-vc-setup:', err);
      setSetupFeedback({ type: 'error', text: err?.message || t('Failed to run VoiceMaster setup.') });
    } finally {
      setSettingUp(false);
    }
  };

  const handleResetSetup = async () => {
    const guildId = selectedGuild?.id;
    if (!guildId) return;
    setSettingUp(true);
    setSetupFeedback(null);
    try {
      const res = await apiFetch(`/api/guilds/${guildId}/temp-vc-reset`, {
        method: 'POST'
      });
      const data = await res.json();
      if (data.error) {
        setSetupFeedback({ type: 'error', text: data.error });
        return;
      }
      if (syncServerConfig) {
        syncServerConfig({
          tempVcEnabled: false,
          tempVcMasterChannelId: '',
          tempVcCategoryId: '',
          tempVcControlChannelId: ''
        });
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['config', guildId] }),
        queryClient.invalidateQueries({ queryKey: ['guild-data', guildId] }),
      ]);
      setSetupFeedback({
        type: 'success',
        text: data.message || t('VoiceMaster configuration reset.')
      });
    } catch (err) {
      console.error('Error in temp-vc-reset:', err);
      setSetupFeedback({ type: 'error', text: err?.message || t('Failed to reset VoiceMaster setup.') });
    } finally {
      setSettingUp(false);
    }
  };

  const serverName = selectedGuild?.name ? selectedGuild.name.toUpperCase() : '';

  return (
    <Workspace>
      <HeaderZone
        title={serverName ? `${serverName} // VOICEMASTER VC ENGINE` : 'VOICEMASTER VC ENGINE'}
        subtitle={t("Automated Join-to-Create Temporary Voice Channels, Interactive Control Panels & Voice Moderation")}
      />

      <StatusZone>
        <KpiTile
          label={t("Voice Engine Status")}
          value={isTempVcActive ? t("ACTIVE") : t("DISABLED")}
          sub="VOICEMASTER_NODE"
        />
        <KpiTile
          label={t("Master Join Channel")}
          value={masterChannel ? `#${masterChannel.name}` : t("NOT_SET")}
          sub="JOIN_TO_CREATE"
        />
        <KpiTile
          label={t("Temp VC Category")}
          value={parentCategory ? parentCategory.name : t("DEFAULT_CATEGORY")}
          sub="CATEGORY_CONTAINER"
        />
      </StatusZone>

      <div className="grid-12">
        {/* Master Voice Engine Config Panel */}
        <div className="col-span-12">
          <Panel title={t("AUTOMATED JOIN-TO-CREATE CONFIGURATION (VOICEMASTER)")} accent>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
              
              {/* Discord Command Instructions Box */}
              <div style={{
                padding: 'var(--space-4)',
                background: 'rgba(0, 255, 136, 0.05)',
                border: '1px solid var(--accent)',
                borderRadius: '4px'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)', fontFamily: 'var(--font-mono)', fontWeight: 'bold', fontSize: '13px', color: 'var(--accent)' }}>
                  <Wand2 size={18} />
                  {t("Discord Command Automated Setup")}
                </div>
                <div style={{ fontSize: '12px', color: 'var(--text-1)', marginTop: 'var(--space-2)', lineHeight: '1.5' }}>
                  Gõ lệnh <code style={{ background: 'var(--surface-2)', padding: '2px 6px', color: 'var(--accent)', fontFamily: 'var(--font-mono)', fontWeight: 'bold' }}>hb setup</code> hoặc <code style={{ background: 'var(--surface-2)', padding: '2px 6px', color: 'var(--accent)', fontFamily: 'var(--font-mono)', fontWeight: 'bold' }}>/setup</code> trực tiếp trong Discord Server để Bot **tự động tạo toàn bộ hệ thống VoiceMaster** (Category, Kênh ➕ Join to Create & Control Panel 🎛️ voice-interface)!
                </div>
              </div>

              {/* Status and Direct Web Setup Trigger */}
              <div style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: 'var(--space-4)',
                background: 'var(--surface-1)',
                border: '1px solid var(--border)'
              }}>
                <div>
                  <div style={{ fontFamily: 'var(--font-mono)', fontWeight: 'bold', fontSize: '13px', color: 'var(--text-1)', display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
                    <Mic size={16} color="var(--accent)" />
                    Trạng thái hệ thống: {isTempVcActive ? '🟢 ĐÃ BẬT (ACTIVE)' : '⚪ CHƯA TẠO (STANDBY)'}
                  </div>
                  <div style={{ fontSize: '11px', color: 'var(--text-3)', marginTop: 'var(--space-1)' }}>
                    • Category: {parentCategory ? parentCategory.name : (config.tempVcCategoryId ? config.tempVcCategoryId : 'Chưa khởi tạo')}<br />
                    • Master Channel: {masterChannel ? `🔊 ${masterChannel.name}` : (config.tempVcMasterChannelId ? config.tempVcMasterChannelId : 'Chưa khởi tạo')}
                  </div>
                </div>

                <div style={{ display: 'flex', gap: 'var(--space-2)' }}>
                  <button
                    type="button"
                    className="btn btn--primary"
                    disabled={settingUp}
                    onClick={handleRunAutoSetup}
                    style={{ fontSize: '12px', fontFamily: 'var(--font-mono)', padding: 'var(--space-2) var(--space-4)' }}
                  >
                    {settingUp ? '⏳ Creating...' : '⚡ Auto-Setup Now (Web)'}
                  </button>

                  {isTempVcActive && (
                    <button
                      type="button"
                      className="btn btn--outline"
                      disabled={settingUp}
                      onClick={handleResetSetup}
                      style={{ fontSize: '12px', fontFamily: 'var(--font-mono)', padding: 'var(--space-2) var(--space-4)', color: 'var(--red)' }}
                    >
                      🗑️ Reset
                    </button>
                  )}
                </div>
              </div>
              {setupFeedback && (
                <div style={{
                  fontFamily: 'var(--font-mono)',
                  fontSize: '11px',
                  color: setupFeedback.type === 'error' ? 'var(--red)' : 'var(--green)'
                }}>
                  {setupFeedback.type === 'error' ? '✖ ' : '✔ '}{setupFeedback.text}
                </div>
              )}

            </div>
          </Panel>
        </div>

        {/* Voice Control Commands Panel */}
        <div className="col-span-12" style={{ marginTop: 'var(--space-6)' }}>
          <Panel title={t("VOICE CONTROL COMMAND ROUTING")} accent>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
              {voiceCmds.map(c => (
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

        {/* VoiceMaster Features Showcase */}
        <div className="col-span-12" style={{ marginTop: 'var(--space-6)' }}>
          <Panel title={t("VOICEMASTER CONTROL SUITE ACTIONS")} accent>
            <DataSlab
              label={t("Channel Security Controls")}
              value="/voice lock • /voice unlock • /voice permit • /voice reject"
              sub={t("Manage member permissions, lock channels & kick unwanted users")}
              highlight
            />
            <DataSlab
              label={t("Channel Management & Customization")}
              value="/voice name • /voice limit • /voice bitrate • /voice invite"
              sub={t("Change room name, set user limit (1-99), adjust audio bitrate & send invites")}
            />
            <DataSlab
              label={t("Ownership Management")}
              value="/voice claim • /voice transfer"
              sub={t("Claim room ownership when host leaves or transfer ownership to friends")}
            />
          </Panel>
        </div>
      </div>
    </Workspace>
  );
}
