import React from 'react';
import { useLocation } from 'react-router-dom';
import Workspace, { HeaderZone, StatusZone, KpiTile } from '../../../shared/layouts/Workspace.jsx';
import Panel from '../../../shared/primitives/Panel.jsx';
import MasonryGrid from '../../../shared/primitives/MasonryGrid.jsx';
import DataSlab from '../../../shared/primitives/DataSlab.jsx';
import CommandConfigRow from '../../../shared/components/CommandConfigRow.jsx';
import PermissionGuard from '../components/PermissionGuard.jsx';
import { useCommands } from '../hooks/useCommands.js';
import { useGuild } from '../../../shared/hooks/useGuild.js';
import { useLanguage } from '../../../shared/context/LanguageContext.jsx';

export default function CommandsPage() {
  const location = useLocation();
  const highlight = location.state?.highlight;
  const { config, loading, updateConfig } = useCommands();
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
          value={config.prefix ? `"${config.prefix}"` : '"!"'} 
          sub="INVOCATION_PREFIX"
        />
      </StatusZone>

      {/* 3. Workspace Zone */}
      <MasonryGrid cols={1} gap={20}>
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
