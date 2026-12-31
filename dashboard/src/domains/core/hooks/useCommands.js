import { useGuild } from '../../../shared/hooks/useGuild.js';
import { DEFAULT_PREFIX, commandService } from '../services/command.service.js';

export function useCommands() {
  const { config, updateConfig, configLoading } = useGuild();

  const handleUpdate = (patch) => {
    updateConfig(patch);
  };

  const handleCommandNameChange = (id, val) => {
    const validated = commandService.validateCommandName(val);
    const updated = (config?.commands ?? []).map(c =>
      c.type === 'custom' && c.id === id ? { ...c, name: validated } : c
    );
    updateConfig({ commands: updated });
  };

  const handlePrefixChange = (prefix) => {
    const validated = commandService.validatePrefix(prefix);
    updateConfig({ prefix: validated });
  };

  const handlePrefixBlur = () => {
    if (!String(config?.prefix ?? '').trim()) {
      updateConfig({ prefix: DEFAULT_PREFIX });
    }
  };

  return {
    config: config ?? null,
    loading: configLoading,
    updateConfig: handleUpdate,
    handleCommandNameChange,
    handlePrefixChange,
    handlePrefixBlur,
  };
}
