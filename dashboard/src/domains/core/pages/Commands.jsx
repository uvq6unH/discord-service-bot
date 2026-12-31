import React from 'react';
import { useLocation } from 'react-router-dom';
import Workspace, { HeaderZone, StatusZone, KpiTile } from '../../../shared/layouts/Workspace.jsx';
import Panel from '../../../shared/primitives/Panel.jsx';
import MasonryGrid from '../../../shared/primitives/MasonryGrid.jsx';
import CommandConfigRow from '../../../shared/components/CommandConfigRow.jsx';
import PermissionGuard from '../components/PermissionGuard.jsx';
import { useCommands } from '../hooks/useCommands.js';
import { DEFAULT_PREFIX, PREFIX_PRESETS } from '../services/command.service.js';
import { useGuild } from '../../../shared/hooks/useGuild.js';
import { useLanguage } from '../../../shared/context/LanguageContext.jsx';

export default function CommandsPage() {
  const location = useLocation();
  const highlight = location.state?.highlight;
  const { config, loading, updateConfig, handlePrefixChange, handlePrefixBlur } = useCommands();
  const { guildData, selectedGuild, userRole, userRoleLoading } = useGuild();
  const { t } = useLanguage();

  if (loading || !config) {
    return (
      <div style={{ padding: 'var(--space-10)', textAlign: 'center', fontFamily: 'var(--font-mono)' }}>
        {t("LOADING COMMANDS INTERFACE...")}
      </div>
    );
  }

  const roles = guildData?.roles ?? [];
  const EXCLUDED_TYPES = ['translate', 'duolingo', 'voice', 'setup'];
  const builtInCommands = (config.core?.commands ?? []).filter(c => c.type !== 'custom' && !EXCLUDED_TYPES.includes(c.type));
  const effectivePrefix = String(config.prefix ?? '').trim() || DEFAULT_PREFIX;

  const serverName = selectedGuild?.name ? selectedGuild.name.toUpperCase() : '';

  return (
    <PermissionGuard role={userRole} loading={userRoleLoading} allowed={['owner', 'admin']}>
      <Workspace>
      {/* 1. Header Zone */}
      <HeaderZone
        title={serverName ? `${serverName} // COMMAND GATEWAY ROUTING` : 'COMMAND GATEWAY ROUTING'}
        subtitle={t("Manage core system console applications and invocation permissions.")}
      />

      {/* 2. Status Zone */}
      <StatusZone>
        <KpiTile 
          label={t("Core System Commands")} 
          value={builtInCommands.length} 
          sub="SYS_CORE_CMDS"
        />
        <KpiTile 
          label={t("Gateway Prefix")} 
          value={`"${effectivePrefix}"`} 
          sub="INVOCATION_PREFIX"
        />
      </StatusZone>

      {/* 3. Workspace Zone */}
      <MasonryGrid cols={1} gap={20}>
        {/* Prefix Configuration Panel */}
        <Panel title={t("COMMAND PREFIX CONFIGURATION")} accent className={highlight === 'prefix' ? 'flash-target' : ''}>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label" htmlFor="bot-command-prefix">{t("Bot Text Command Prefix")}</label>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--space-3)' }}>
              <input
                id="bot-command-prefix"
                type="text"
                className="form-input"
                maxLength={5}
                style={{ width: '140px', fontFamily: 'var(--font-mono)', fontSize: '14px', fontWeight: 700 }}
                value={config.prefix ?? ''}
                placeholder={DEFAULT_PREFIX}
                onChange={e => handlePrefixChange(e.target.value)}
                onBlur={handlePrefixBlur}
              />
              <button
                type="button"
                className="btn btn--secondary"
                disabled={effectivePrefix === DEFAULT_PREFIX}
                onClick={() => handlePrefixChange(DEFAULT_PREFIX)}
                style={{ fontSize: '11px', fontFamily: 'var(--font-mono)' }}
              >
                {t("Reset default")}
              </button>
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  gap: 'var(--space-2)',
                  padding: 'var(--space-1-5) var(--space-3)',
                  backgroundColor: 'var(--surface-1)',
                  border: '1px solid var(--border)',
                  fontFamily: 'var(--font-mono)',
                  fontSize: '11px',
                  color: 'var(--text-3)'
                }}
              >
                <span>{t("Preview")}:</span>
                <code style={{ color: 'var(--text-1)' }}>{`${effectivePrefix}help`}</code>
                <code style={{ color: 'var(--text-1)' }}>{`${effectivePrefix}ping`}</code>
                <code style={{ color: 'var(--text-1)' }}>{`${effectivePrefix}birthday list`}</code>
              </div>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--space-2)', marginTop: 'var(--space-3)' }}>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'var(--text-3)', textTransform: 'uppercase' }}>
                {t("Common Prefixes")}
              </span>
              {PREFIX_PRESETS.map(preset => {
                const active = effectivePrefix === preset;
                return (
                  <button
                    key={preset}
                    type="button"
                    className="btn"
                    onClick={() => handlePrefixChange(preset)}
                    style={{
                      fontFamily: 'var(--font-mono)',
                      fontSize: '12px',
                      fontWeight: 700,
                      minWidth: '34px',
                      padding: 'var(--space-1) var(--space-2)',
                      backgroundColor: active ? 'var(--accent-dim)' : 'var(--surface-2)',
                      borderColor: active ? 'var(--accent)' : 'var(--border)',
                      color: active ? 'var(--text-1)' : 'var(--text-3)'
                    }}
                  >
                    {preset}
                  </button>
                );
              })}
            </div>

            <div style={{ fontSize: '11px', color: 'var(--text-3)', fontFamily: 'var(--font-mono)', marginTop: 'var(--space-3)' }}>
              &gt;&gt;&gt; {t("Up to 5 characters (no spaces). Leave blank to restore default (!). Slash commands (/) and Music prefix are configured separately.")}
            </div>
          </div>
        </Panel>

        {/* Core System Commands Panel */}
        <Panel title={t("CORE OPERATIONS SYSTEM COMMANDS")} accent className={highlight === 'commands' ? 'flash-target' : ''}>
          {/* List core commands */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
            {builtInCommands.map(c => {
              return (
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
              );
            })}
          </div>
        </Panel>
      </MasonryGrid>
    </Workspace>
    </PermissionGuard>
  );
}
