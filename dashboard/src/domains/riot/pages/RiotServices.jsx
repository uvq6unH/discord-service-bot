import React, { useState } from 'react';
import Workspace, { HeaderZone, StatusZone, KpiTile } from '../../../shared/layouts/Workspace.jsx';
import Panel from '../../../shared/primitives/Panel.jsx';
import DataSlab from '../../../shared/primitives/DataSlab.jsx';
import { useRiot } from '../hooks/useRiot.js';
import { useGuild } from '../../../shared/hooks/useGuild.js';
import { useLanguage } from '../../../shared/context/LanguageContext.jsx';
import CommandConfigRow from '../../../shared/components/CommandConfigRow.jsx';
import PermissionGuard from '../../core/components/PermissionGuard.jsx';

export default function RiotServicesPage() {
  const { config, loading, updateConfig, handleApiKeyChange } = useRiot();
  const { guildData, selectedGuild, userRole, userRoleLoading } = useGuild();
  const channels = guildData?.channels ?? [];
  const roles = guildData?.roles ?? [];
  const { t } = useLanguage();

  if (loading || !config) {
    return (
      <div style={{ padding: 'var(--space-10)', textAlign: 'center', fontFamily: 'var(--font-mono)' }}>
        {t("LAUNCHING RIOT SERVICES MONITOR...")}
      </div>
    );
  }

  const isRiotConfigured = config.riotApiKeyConfigured ?? false;
  const isTftConfigured = config.tftApiKeyConfigured ?? false;
  const isLolEnabled = config.lolEnabled ?? false;
  const isTftEnabled = config.tftEnabled ?? false;

  const lolCommandTypes = ['lsd', 'lolprofile', 'lolmatch', 'lolchamp', 'lolitem', 'lolrunes', 'lolpatch', 'lollink', 'lolunlink', 'lolquiz'];
  const tftCommandTypes = ['tftlsd', 'tftprofile', 'tftmatch', 'tftlink', 'tftunlink'];

  const lolCommands = (config.riot?.commands ?? []).filter(c => lolCommandTypes.includes(c.type));
  const tftCommands = (config.riot?.commands ?? []).filter(c => tftCommandTypes.includes(c.type));

  const visibleCommands = (config.riot?.commands ?? []).filter(c => {
    if (lolCommandTypes.includes(c.type)) return isLolEnabled;
    if (tftCommandTypes.includes(c.type)) return isTftEnabled;
    return false;
  });

  const serverName = selectedGuild?.name ? selectedGuild.name.toUpperCase() : '';

  return (
    <PermissionGuard role={userRole} loading={userRoleLoading} allowed={['owner', 'admin']}>
    <Workspace>
      {/* 1. Header Zone */}
      <HeaderZone
        title={serverName ? `${serverName} // RIOT GAMES TELEMETRY` : 'RIOT GAMES TELEMETRY'}
        subtitle={t("Manage authentication tokens, API keys, and active game tracking modules for League and TFT.")}
      />

      {/* 2. Status Zone */}
      <StatusZone>
        <KpiTile 
          label={t("Riot API Auth Status")} 
          value={isRiotConfigured ? t('NOMINAL') : t('OFFLINE')} 
          sub="RIOT_KEY_STATE"
        />
        <KpiTile 
          label={t("TFT API Auth Status")} 
          value={isTftConfigured ? t('NOMINAL') : t('OFFLINE')} 
          sub="TFT_KEY_STATE"
        />
        <KpiTile 
          label={t("League Tracking System")} 
          value={isLolEnabled ? t('ACTIVE') : t('INACTIVE')} 
          sub="LOL_TRACKER_STATE"
        />
        <KpiTile 
          label={t("TFT tracking System")} 
          value={isTftEnabled ? t('ACTIVE') : t('INACTIVE')} 
          sub="TFT_TRACKER_STATE"
        />
      </StatusZone>

      {/* 3. Workspace Zone */}
      <div className="grid-12">
        {/* Panel 1: Riot API keys */}
        <div className="col-span-6">
          <Panel title={t("API CREDENTIALS DATABASE")} accent>
            <form onSubmit={e => e.preventDefault()}>
              {/* Hidden field to satisfy browser password manager accessibility guidelines */}
              <input type="text" name="username" autoComplete="username" style={{ display: 'none' }} readOnly />
              <div className="form-group">
                <label className="form-label" style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
                  {t("Riot API Token (LoL)")}
                  {isRiotConfigured && (
                    <span style={{ fontSize: '9px', fontFamily: 'var(--font-mono)', padding: 'var(--space-half) var(--space-1-5)', backgroundColor: 'var(--accent-dim)', color: 'var(--accent)', border: '1px solid var(--accent-border)' }}>
                      {t("CONFIGURED")}
                    </span>
                  )}
                </label>
                <input
                  key={`${selectedGuild?.id || 'none'}-riot`}
                  type="password"
                  className="form-input"
                  style={{ fontFamily: 'var(--font-mono)' }}
                  placeholder={isRiotConfigured ? '•••••••••••••••••••••••••••••••• ' + t('(Leave blank to keep current)') : 'RGAPI-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx'}
                  autoComplete="new-password"
                  onChange={e => handleApiKeyChange('riotApiKey', e.target.value)}
                />
              </div>

              <div className="form-group" style={{ marginBottom: 0 }}>
                <label className="form-label" style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
                  {t("TFT API Token (Optional)")}
                  {isTftConfigured && (
                    <span style={{ fontSize: '9px', fontFamily: 'var(--font-mono)', padding: 'var(--space-half) var(--space-1-5)', backgroundColor: 'var(--accent-dim)', color: 'var(--accent)', border: '1px solid var(--accent-border)' }}>
                      {t("CONFIGURED")}
                    </span>
                  )}
                </label>
                <input
                  key={`${selectedGuild?.id || 'none'}-tft`}
                  type="password"
                  className="form-input"
                  style={{ fontFamily: 'var(--font-mono)' }}
                  placeholder={isTftConfigured ? '•••••••••••••••••••••••••••••••• ' + t('(Leave blank to keep current)') : t('Leave blank to use primary Riot key')}
                  autoComplete="new-password"
                  onChange={e => handleApiKeyChange('tftApiKey', e.target.value)}
                />
              </div>
            </form>
            <div style={{ marginTop: 'var(--space-4)', fontSize: '11px', color: 'var(--text-3)', fontFamily: 'var(--font-mono)' }}>
              &gt;&gt;&gt; {t("Tokens are encrypted in Redis memory. Acquire developmental/production keys from developer.riotgames.com.")}
            </div>
          </Panel>
        </div>

        {/* Panel 2: Telemetry module switches */}
        <div className="col-span-6">
          <Panel title={t("TRACKING & TELEMETRY MODULES")} accent>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
              
              {/* LoL Toggle */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-half)' }}>
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', fontWeight: 'bold', color: 'var(--text-1)' }}>
                    {t("LEAGUE OF LEGENDS TELEMETRY")}
                  </span>
                  <span style={{ fontSize: '11px', color: 'var(--text-3)' }}>
                    {t("Enables active rank tracking, match logs, and stats.")}
                  </span>
                </div>
                <label className="toggle-switch">
                  <input
                    type="checkbox"
                    className="toggle-switch__input"
                    checked={isLolEnabled}
                    onChange={e => updateConfig({ lolEnabled: e.target.checked })}
                  />
                  <div className="toggle-switch__track">
                    <div className="toggle-switch__thumb" />
                  </div>
                </label>
              </div>

              {isLolEnabled && (
                <div style={{ paddingLeft: 'var(--space-4)', display: 'flex', flexDirection: 'column', gap: 'var(--space-1-5)', borderLeft: '2px solid var(--accent)' }}>
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'var(--text-3)' }}>{t("AVAILABLE OPERATOR COMMANDS:")}</span>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-1-5)' }}>
                    {lolCommands.map(cmd => (
                      <code key={cmd.type} style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', padding: 'var(--space-half) var(--space-1-5)', backgroundColor: 'var(--surface-1)', border: '1px solid var(--border)' }}>
                        /{cmd.name}
                      </code>
                    ))}
                  </div>
                </div>
              )}

              <hr style={{ border: 'none', borderTop: '1px solid var(--border)' }} />

              {/* TFT Toggle */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-half)' }}>
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', fontWeight: 'bold', color: 'var(--text-1)' }}>
                    {t("TEAMFIGHT TACTICS TELEMETRY")}
                  </span>
                  <span style={{ fontSize: '11px', color: 'var(--text-3)' }}>
                    {t("Enables TFT rank tracking and composition snapshots.")}
                  </span>
                </div>
                <label className="toggle-switch">
                  <input
                    type="checkbox"
                    className="toggle-switch__input"
                    checked={isTftEnabled}
                    onChange={e => updateConfig({ tftEnabled: e.target.checked })}
                  />
                  <div className="toggle-switch__track">
                    <div className="toggle-switch__thumb" />
                  </div>
                </label>
              </div>

              {isTftEnabled && (
                <div style={{ paddingLeft: 'var(--space-4)', display: 'flex', flexDirection: 'column', gap: 'var(--space-1-5)', borderLeft: '2px solid var(--accent)' }}>
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'var(--text-3)' }}>{t("AVAILABLE OPERATOR COMMANDS:")}</span>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-1-5)' }}>
                    {tftCommands.map(cmd => (
                      <code key={cmd.type} style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', padding: 'var(--space-half) var(--space-1-5)', backgroundColor: 'var(--surface-1)', border: '1px solid var(--border)' }}>
                        /{cmd.name}
                      </code>
                    ))}
                  </div>
                </div>
              )}

            </div>
          </Panel>
        </div>

        {/* Panel 3: LoL Quiz Leaderboard Settings */}
        {isLolEnabled && (
          <div className="col-span-12" style={{ marginTop: 'var(--space-6)' }}>
            <Panel title={t("LOL QUIZ LEADERBOARD SCORING MATRIX")} accent>
              <span style={{ fontSize: '11px', color: 'var(--text-3)', fontFamily: 'var(--font-mono)', display: 'block', marginBottom: 'var(--space-4)' }}>
                &gt;&gt;&gt; {t("Configure point rewards based on the number of guesses taken to solve the Daily Quiz.")}
              </span>
              <div className="quiz-scoring-grid">
                {[1, 2, 3, 4, 5, 6, 7, 8].map(num => (
                  <div key={num}>
                    <div className="form-group" style={{ margin: 0 }}>
                      <label className="form-label" style={{ fontFamily: 'var(--font-mono)', fontSize: '11px' }}>
                        {t("Guess")} {num} {t("Points")}
                      </label>
                      <input
                        type="number"
                        className="form-input"
                        style={{ fontFamily: 'var(--font-mono)' }}
                        min="0"
                        max="10000"
                        value={config.quizScoring?.[`guess${num}`] ?? 0}
                        onChange={e => {
                          const newScoring = { ...config.quizScoring, [`guess${num}`]: parseInt(e.target.value, 10) || 0 };
                          updateConfig({ quizScoring: newScoring });
                        }}
                      />
                    </div>
                  </div>
                ))}
                <div>
                  <div className="form-group" style={{ margin: 0 }}>
                    <label className="form-label" style={{ fontFamily: 'var(--font-mono)', fontSize: '11px' }}>
                      {t("Failure (Give up)")}
                    </label>
                    <input
                      type="number"
                      className="form-input"
                      style={{ fontFamily: 'var(--font-mono)' }}
                      min="0"
                      max="10000"
                      value={config.quizScoring?.fail ?? 0}
                      onChange={e => {
                        const newScoring = { ...config.quizScoring, fail: parseInt(e.target.value, 10) || 0 };
                        updateConfig({ quizScoring: newScoring });
                      }}
                    />
                  </div>
                </div>
              </div>
            </Panel>
          </div>
        )}

        {/* Riot / TFT Commands Panel */}
        {visibleCommands.length > 0 && (
          <div className="col-span-12" style={{ marginTop: 'var(--space-6)' }}>
            <Panel title={t("RIOT TELEMETRY COMMANDS ROUTING")} accent>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
                {visibleCommands.map(c => {
                  return (
                    <CommandConfigRow
                      key={c.type}
                      cmd={c}
                      roles={roles}
                      onUpdate={updatedCmd => {
                        const currentList = config.riot?.commands ?? [];
                        const updatedList = currentList.map(x => x.type === c.type ? updatedCmd : x);
                        updateConfig({ riot: { ...config.riot, commands: updatedList } });
                      }}
                    />
                  );
                })}
              </div>
            </Panel>
          </div>
        )}

      </div>
    </Workspace>
    </PermissionGuard>
  );
}
