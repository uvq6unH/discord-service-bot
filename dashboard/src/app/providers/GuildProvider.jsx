import React, { useState, useCallback, useRef, useEffect, useMemo } from 'react';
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
  // Draft and authoritative server snapshot are stored separately from TanStack Query
  // cache so unsaved edits never corrupt cached server snapshots across guild switches,
  // and `dirty` is derived purely without calling setState inside state updaters.
  const [draftConfig, setDraftConfig]       = useState(null);
  const [serverSnapshot, setServerSnapshot] = useState(null);
  const queryClient = useQueryClient();

  const serverSnapshotRef = useRef(null);
  const activeGuildIdRef = useRef(null);
  const dirtyRef = useRef(false);
  const statusTimerRef = useRef(null);

  const selectedGuildId = selectedGuild?.id ?? null;
  const dirty = useMemo(
    () => Boolean(draftConfig && serverSnapshot && !configsEqual(draftConfig, serverSnapshot)),
    [draftConfig, serverSnapshot]
  );

  activeGuildIdRef.current = selectedGuildId;
  serverSnapshotRef.current = serverSnapshot;
  dirtyRef.current = dirty;

  const clearStatusTimer = useCallback(() => {
    if (statusTimerRef.current) {
      clearTimeout(statusTimerRef.current);
      statusTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => clearStatusTimer();
  }, [clearStatusTimer]);

  // Warn before closing/refreshing tab when unsaved config edits exist
  useEffect(() => {
    if (!dirty) return undefined;
    const handleBeforeUnload = (e) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [dirty]);

  const {
    data: serverConfig,
    isLoading: configLoading,
    isError: configIsError,
    error: configError,
    refetch: refetchConfig,
  } = useQuery({
    queryKey: ['config', selectedGuildId],
    queryFn: () => api.config(selectedGuildId),
    enabled: appReady && !!selectedGuildId,
  });

  // Reset draft & snapshot when switching active guild
  useEffect(() => {
    setDraftConfig(null);
    setServerSnapshot(null);
  }, [selectedGuildId]);

  // Sync authoritative server snapshot and draft when fresh server config arrives and form is clean
  useEffect(() => {
    if (serverConfig && !configLoading) {
      if (!serverSnapshotRef.current || !dirtyRef.current) {
        setServerSnapshot(structuredClone(serverConfig));
        setDraftConfig(structuredClone(serverConfig));
      }
    }
  }, [serverConfig, configLoading, selectedGuildId]);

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

  const scheduleStatusReset = useCallback((delayMs) => {
    clearStatusTimer();
    statusTimerRef.current = setTimeout(() => {
      setSaveStatus('idle');
      statusTimerRef.current = null;
    }, delayMs);
  }, [clearStatusTimer]);

  const saveMutation = useMutation({
    mutationFn: async (/** @type {{ guildId: string, currentDraft: any, serverSnapshot: any }} */ vars) => {
      return executeConfigSavePlan({
        guildId: vars.guildId,
        serverSnapshot: vars.serverSnapshot,
        currentDraft: vars.currentDraft,
        api,
      });
    },
    onSuccess: (savedConfig, variables) => {
      // Always write back to the ORIGINAL guildId captured at save time
      if (savedConfig && variables?.guildId) {
        queryClient.setQueryData(['config', variables.guildId], savedConfig);
      }
      if (activeGuildIdRef.current !== variables?.guildId) {
        return;
      }
      if (savedConfig) {
        setServerSnapshot(structuredClone(savedConfig));
        setDraftConfig(structuredClone(savedConfig));
      }
      setSaveError(null);
      setSaveStatus('saved');
      scheduleStatusReset(2000);
    },
    onError: (err, variables) => {
      /** @type {any} */
      const apiErr = err;
      if (apiErr?.syncedSnapshot && variables?.guildId) {
        queryClient.setQueryData(['config', variables.guildId], structuredClone(apiErr.syncedSnapshot));
      }
      if (activeGuildIdRef.current !== variables?.guildId) {
        return;
      }
      if (apiErr?.syncedSnapshot) {
        setServerSnapshot(structuredClone(apiErr.syncedSnapshot));
      }
      if (apiErr?.syncedDraft) {
        setDraftConfig(structuredClone(apiErr.syncedDraft));
      } else if (apiErr?.status === 409 || apiErr?.status === 428) {
        // Refetch fresh server state and reset draft so user is not trapped in a 409/428 loop
        setServerSnapshot(null);
        setDraftConfig(null);
        queryClient.invalidateQueries({ queryKey: ['config', variables.guildId] });
      }
      const completedCount = Array.isArray(apiErr?.completedOps) ? apiErr.completedOps.length : 0;
      const baseMsg = apiErr?.message || t('Error committing config');
      setSaveError(
        completedCount > 0
          ? `${baseMsg} (${t('{count} reminder operations were saved; click Save again to continue the rest.').replace('{count}', String(completedCount))})`
          : baseMsg
      );
      setSaveStatus('error');
      scheduleStatusReset(5000);
    },
  });

  const selectGuild = useCallback((guild) => {
    if (!guild) {
      if (dirtyRef.current && !window.confirm('You have unsaved changes. Discard them and continue?')) {
        return;
      }
      clearStatusTimer();
      setSelectedGuild(null);
      try {
        localStorage.removeItem('selectedGuildId');
      } catch {}
      setDraftConfig(null);
      setServerSnapshot(null);
      setSaveError(null);
      setSaveStatus('idle');
      return;
    }
    if (!guild.botPresent) return;
    if (guild.id !== activeGuildIdRef.current && dirtyRef.current) {
      if (!window.confirm('You have unsaved changes. Discard them and switch server?')) {
        return;
      }
    }
    clearStatusTimer();
    setSelectedGuild(guild);
    try {
      localStorage.setItem('selectedGuildId', guild.id);
    } catch {}
    setDraftConfig(null);
    setServerSnapshot(null);
    setSaveError(null);
    setSaveStatus('idle');
  }, [clearStatusTimer]);

  const syncServerConfig = useCallback((patch) => {
    const guildId = activeGuildIdRef.current;
    if (!guildId || !patch || typeof patch !== 'object') return;
    queryClient.setQueryData(['config', guildId], prev => {
      if (!prev) return prev;
      return Object.assign({}, prev, structuredClone(patch));
    });
    setServerSnapshot(prev => (prev ? { ...prev, ...structuredClone(patch) } : prev));
    setDraftConfig(prev => {
      const base = prev ?? serverSnapshotRef.current;
      if (!base) return prev;
      return Object.assign({}, base, structuredClone(patch));
    });
  }, [queryClient]);

  const updateConfig = useCallback((patch) => {
    setDraftConfig(prev => {
      const base = prev ?? serverConfig;
      if (!base) return prev;
      /** @type {Record<string, any>} */
      const next = Object.assign({}, base);
      for (const [k, v] of Object.entries(patch)) {
        if (v !== null && typeof v === 'object' && !Array.isArray(v) && typeof base[k] === 'object' && base[k] !== null) {
          next[k] = { ...base[k], ...v };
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
      return next;
    });
    if (saveStatus === 'error') {
      clearStatusTimer();
      setSaveStatus('idle');
      setSaveError(null);
    }
  }, [serverConfig, saveStatus, clearStatusTimer]);

  const saveConfig = useCallback(async () => {
    const guildId = activeGuildIdRef.current;
    if (!guildId) return;
    const currentDraft = draftConfig ?? queryClient.getQueryData(['config', guildId]) ?? serverConfig;
    if (!currentDraft) return;
    const snapshotToUse = serverSnapshotRef.current ? structuredClone(serverSnapshotRef.current) : null;
    try {
      await saveMutation.mutateAsync({
        guildId,
        currentDraft: structuredClone(currentDraft),
        serverSnapshot: snapshotToUse,
      });
    } catch {
      // Error surfaced via saveMutation.onError and saveError state
    }
  }, [draftConfig, serverConfig, queryClient, saveMutation]);

  const effectiveSaveStatus = saveMutation.isPending ? 'saving' : saveStatus;
  const config = draftConfig ?? serverConfig;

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
