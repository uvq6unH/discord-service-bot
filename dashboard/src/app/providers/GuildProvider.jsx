import React, { useState, useCallback, useRef, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../services/api/index.js';
import { GuildContext } from '../../shared/context/GuildContext.js';
import { useLanguage } from '../../shared/context/LanguageContext.jsx';
import { configsEqual, executeConfigSavePlan } from './configDiff.js';

export function GuildProvider({ children }) {
  const { t } = useLanguage();
  const [selectedGuild, setSelectedGuild] = useState(null);
  const [appReady, setAppReady]           = useState(false);
  const [syncing, setSyncing]             = useState(false);
  const [dirty, setDirty]                 = useState(false);
  const queryClient = useQueryClient();

  // Snapshot of the last known server config (set on fetch success and after save)
  const serverSnapshotRef = useRef(null);

  const selectedGuildId = selectedGuild?.id ?? null;

  const {
    data: config,
    isLoading: configLoading,
    isError: configIsError,
    error: configError,
    refetch: refetchConfig,
  } = useQuery({
    queryKey: ['config', selectedGuildId],
    queryFn: () => api.config(selectedGuildId),
    enabled: appReady && !!selectedGuildId,
  });

  // Capture server snapshot whenever fresh config arrives from the server
  useEffect(() => {
    if (config && !configLoading) {
      // Only snapshot if we don't have one yet or after a save reset it
      if (!serverSnapshotRef.current || !dirty) {
        serverSnapshotRef.current = structuredClone(config);
      }
    }
  }, [config, configLoading]);

  const { data: guildData = { channels: [], roles: [] } } = useQuery({
    queryKey: ['guild-data', selectedGuildId],
    queryFn: () => api.guildData(selectedGuildId).catch(() => ({ channels: [], roles: [] })),
    enabled: appReady && !!selectedGuildId,
  });

  const { data: userRole = null, isLoading: userRoleLoading } = useQuery({
    queryKey: ['my-role', selectedGuildId],
    queryFn: () => api.myRole(selectedGuildId).then(r => r.role ?? null),
    enabled: appReady && !!selectedGuildId,
    staleTime: 5 * 60 * 1000,
  });

  const [saveStatus, setSaveStatus] = useState('idle');
  const [saveError, setSaveError] = useState(null);

  const saveMutation = useMutation({
    mutationFn: async (currentDraft) => {
      return executeConfigSavePlan({
        guildId: selectedGuildId,
        serverSnapshot: serverSnapshotRef.current,
        currentDraft,
        api,
      });
    },
    onSuccess: (savedConfig) => {
      if (savedConfig && selectedGuildId) {
        queryClient.setQueryData(['config', selectedGuildId], savedConfig);
        serverSnapshotRef.current = structuredClone(savedConfig);
      }
      queryClient.invalidateQueries({ queryKey: ['config', selectedGuildId] });
      setDirty(false);
      setSaveError(null);
      setSaveStatus('saved');
      setTimeout(() => setSaveStatus('idle'), 2000);
    },
    onError: (err) => {
      /** @type {any} */
      const apiErr = err;
      if (apiErr?.syncedSnapshot && selectedGuildId) {
        serverSnapshotRef.current = structuredClone(apiErr.syncedSnapshot);
      }
      if (apiErr?.syncedDraft && selectedGuildId) {
        queryClient.setQueryData(['config', selectedGuildId], structuredClone(apiErr.syncedDraft));
        setDirty(!configsEqual(apiErr.syncedDraft, serverSnapshotRef.current));
      } else if (apiErr?.status === 409) {
        queryClient.invalidateQueries({ queryKey: ['config', selectedGuildId] });
      }
      const completedCount = Array.isArray(apiErr?.completedOps) ? apiErr.completedOps.length : 0;
      const baseMsg = apiErr?.message || t('Error committing config');
      setSaveError(
        completedCount > 0
          ? `${baseMsg} (${t('{count} reminder operations were saved; click Save again to continue the rest.').replace('{count}', String(completedCount))})`
          : baseMsg
      );
      setSaveStatus('error');
      setTimeout(() => setSaveStatus('idle'), 5000);
    },
  });

  const selectGuild = useCallback((guild) => {
    if (!guild) {
      setSelectedGuild(null);
      try {
        localStorage.removeItem('selectedGuildId');
      } catch {}
      setDirty(false);
      serverSnapshotRef.current = null;
      return;
    }
    if (!guild.botPresent) return;
    setSelectedGuild(guild);
    try {
      localStorage.setItem('selectedGuildId', guild.id);
    } catch {}
    setDirty(false);
    setSaveError(null);
    serverSnapshotRef.current = null;
  }, []);

  const syncServerConfig = useCallback((patch) => {
    if (!selectedGuildId || !patch || typeof patch !== 'object') return;
    queryClient.setQueryData(['config', selectedGuildId], prev => {
      if (!prev) return prev;
      const next = Object.assign({}, prev, patch);
      if (serverSnapshotRef.current) {
        serverSnapshotRef.current = { ...serverSnapshotRef.current, ...structuredClone(patch) };
      }
      setDirty(!configsEqual(next, serverSnapshotRef.current));
      return next;
    });
  }, [queryClient, selectedGuildId]);

  const updateConfig = useCallback((patch) => {
    queryClient.setQueryData(['config', selectedGuildId], prev => {
      if (!prev) return prev;
      /** @type {Record<string, any>} */
      const next = Object.assign({}, prev);
      for (const [k, v] of Object.entries(patch)) {
        if (v !== null && typeof v === 'object' && !Array.isArray(v) && typeof prev[k] === 'object' && prev[k] !== null) {
          next[k] = { ...prev[k], ...v };
        } else {
          next[k] = v;
        }
      }
      // Sync flat next.commands array with sub-module command arrays
      const coreCmds = next.core?.commands ?? [];
      const modCmds = next.moderation?.commands ?? [];
      const levelsCmds = next.levels?.commands ?? [];
      const ecoCmds = next.economy?.commands ?? [];
      const riotCmds = next.riot?.commands ?? [];
      const musicCmds = next.music?.commands ?? [];
      next.commands = [...coreCmds, ...modCmds, ...levelsCmds, ...ecoCmds, ...riotCmds, ...musicCmds];

      // Compare against server snapshot to determine real dirty state
      const isDirty = !configsEqual(next, serverSnapshotRef.current);
      setDirty(isDirty);
      return next;
    });
    if (saveStatus === 'error') {
      setSaveStatus('idle');
      setSaveError(null);
    }
  }, [queryClient, selectedGuildId, saveStatus]);

  const saveConfig = useCallback(async () => {
    if (!selectedGuildId) return;
    const currentConfig = queryClient.getQueryData(['config', selectedGuildId]) || config;
    if (!currentConfig) return;
    try {
      await saveMutation.mutateAsync(currentConfig);
    } catch {
      // Error surfaced via saveMutation.onError and saveError state
    }
  }, [selectedGuildId, config, queryClient, saveMutation]);

  const effectiveSaveStatus = saveMutation.isPending ? 'saving' : saveStatus;

  return (
    <GuildContext.Provider value={{
      selectedGuild,
      config,
      guildData,
      configLoading,
      configIsError,
      configError: configError?.message ?? null,
      refetchConfig,
      dirty,
      saveStatus: effectiveSaveStatus,
      saveError,
      userRole,
      userRoleLoading,
      appReady,
      syncing,
      setAppReady,
      setSyncing,
      selectGuild,
      updateConfig,
      syncServerConfig,
      saveConfig,
    }}>
      {children}
    </GuildContext.Provider>
  );
}

