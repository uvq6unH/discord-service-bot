import React from 'react';
import Workspace, { HeaderZone, StatusZone, KpiTile } from '../../../shared/layouts/Workspace.jsx';
import Panel from '../../../shared/primitives/Panel.jsx';
import DataSlab from '../../../shared/primitives/DataSlab.jsx';
import { useLanguage } from '../../../shared/context/LanguageContext.jsx';
import { useGuild } from '../../../shared/hooks/useGuild.js';

export default function AiServicesPage() {
  const { selectedGuild } = useGuild();
  const { t } = useLanguage();

  const serverName = selectedGuild?.name ? selectedGuild.name.toUpperCase() : '';

  return (
    <Workspace>
      <HeaderZone
        title={serverName ? `${serverName} // NEURAL AI AGENT CONSOLE` : 'NEURAL AI AGENT CONSOLE'}
        subtitle={t("AI module integration status and runtime availability.")}
      />
      <StatusZone>
        <KpiTile label={t("Module Status")} value={t("STANDBY")} sub={t("NOT_CONFIGURED")} />
        <KpiTile label={t("Agent Tokens Used")} value="—" sub={t("NO_ACTIVE_PROVIDER")} />
        <KpiTile label={t("LLM Response Latency")} value="—" sub={t("NO_ACTIVE_PROVIDER")} />
      </StatusZone>
      <div className="grid-12">
        <div className="col-span-12">
          <Panel title={t("AI NEURAL ENGINE STATUS")} accent>
            <DataSlab
              label={t("LLM Provider Integration")}
              value={t("INACTIVE")}
              sub={t("AI chat routing is not active in this deployment; keyword auto-responders are available under Utility Services.")}
            />
          </Panel>
        </div>
      </div>
    </Workspace>
  );
}
