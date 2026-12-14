export const SERVER_ONLY_FIELDS = [
  'guildId',
  'riotApiKeyConfigured',
  'tftApiKeyConfigured',
  'slashSync',
  'configVersion',
];

const REMINDER_EDITABLE_FIELDS = [
  'channelId',
  'message',
  'time',
  'repeat',
  'imageUrl',
  'enabled',
  'userIds',
  'roleIds',
];

export function stripServerFields(config) {
  if (!config || typeof config !== 'object') return {};
  const patch = { ...config };
  for (const field of SERVER_ONLY_FIELDS) {
    delete patch[field];
  }
  return patch;
}

function stableJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

export function configsEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return stableJson(stripServerFields(a)) === stableJson(stripServerFields(b));
}

function normalizeReminderForCompare(rem) {
  return {
    channelId: String(rem?.channelId ?? '').trim(),
    message: String(rem?.message ?? '').trim(),
    time: String(rem?.time ?? '').trim(),
    repeat: rem?.repeat ?? 'none',
    imageUrl: String(rem?.imageUrl ?? '').trim(),
    enabled: rem?.enabled !== false,
    userIds: Array.isArray(rem?.userIds) ? rem.userIds.map(String) : [],
    roleIds: Array.isArray(rem?.roleIds) ? rem.roleIds.map(String) : [],
  };
}

/**
 * Diff previous server reminders vs local draft reminders into atomic per-reminder
 * CREATE / PATCH / DELETE operations so concurrent edits on different reminders never
 * overwrite each other across Dashboard tabs.
 */
export function computeReminderDiffOps(prevReminders = [], nextReminders = []) {
  const prevList = Array.isArray(prevReminders) ? prevReminders : [];
  const nextList = Array.isArray(nextReminders) ? nextReminders : [];

  const prevById = new Map(prevList.filter((r) => r?.id).map((r) => [r.id, r]));
  const nextById = new Map(nextList.filter((r) => r?.id).map((r) => [r.id, r]));

  const creates = [];
  const updates = [];
  const deletes = [];

  for (const prev of prevList) {
    if (!prev?.id) continue;
    if (!nextById.has(prev.id)) {
      deletes.push({
        id: prev.id,
        expectedVersion: Number.isInteger(prev.version) && prev.version >= 1 ? prev.version : 1,
      });
    }
  }

  for (const next of nextList) {
    if (!next?.id || !prevById.has(next.id)) {
      creates.push({ ...next });
      continue;
    }
    const prev = prevById.get(next.id);
    const prevNorm = normalizeReminderForCompare(prev);
    const nextNorm = normalizeReminderForCompare(next);
    const patch = {};
    for (const field of REMINDER_EDITABLE_FIELDS) {
      if (stableJson(prevNorm[field]) !== stableJson(nextNorm[field])) {
        patch[field] = next[field];
      }
    }
    if (Object.keys(patch).length > 0) {
      updates.push({
        id: next.id,
        expectedVersion: Number.isInteger(prev.version) && prev.version >= 1 ? prev.version : 1,
        patch,
      });
    }
  }

  return { creates, updates, deletes };
}

/**
 * Compute minimal changed-fields patch + per-reminder atomic ops relative to the
 * last known server snapshot. Prevents stale tabs from sending untouched fields.
 */
export function computeConfigSavePlan(serverSnapshot, currentConfig) {
  const cleanNext = stripServerFields(currentConfig);
  if (!serverSnapshot) {
    return {
      reminderOps: { creates: [], updates: [], deletes: [] },
      configPatch: cleanNext,
      expectedConfigVersion: undefined,
    };
  }

  const cleanPrev = stripServerFields(serverSnapshot);
  const reminderOps = computeReminderDiffOps(cleanPrev.reminders, cleanNext.reminders);
  const configPatch = {};

  for (const [key, value] of Object.entries(cleanNext)) {
    if (key === 'reminders' || key === 'commands') continue;
    if (stableJson(cleanPrev[key]) !== stableJson(value)) {
      configPatch[key] = value;
    }
  }

  return {
    reminderOps,
    configPatch,
    expectedConfigVersion: Number.isInteger(serverSnapshot.configVersion)
      ? serverSnapshot.configVersion
      : undefined,
  };
}

/**
 * Execute a computed save plan with incremental snapshot & draft synchronization
 * after EVERY successful reminder operation.
 *
 * If a later step fails (e.g., final PUT /api/config returns 409 Conflict or 500),
 * the thrown error carries:
 *   - `syncedSnapshot`: authoritative server state including all completed ops
 *   - `syncedDraft`: user draft with completed ops synced and unsaved edits preserved
 *   - `completedOps`: exact list of operations that already succeeded on the server
 *   - `failedStep`: the step that failed ('reminder_delete' | 'reminder_update' | 'reminder_create' | 'config_patch')
 *
 * Retrying with `(err.syncedSnapshot, err.syncedDraft)` will ONLY execute the
 * remaining failed step(s) — zero duplicate creates, zero resurrected deletes, zero self-409s.
 *
 * @param {{ guildId: string, serverSnapshot: any, currentDraft: any, api: any }} params
 */
export async function executeConfigSavePlan({ guildId, serverSnapshot, currentDraft, api }) {
  const plan = computeConfigSavePlan(serverSnapshot, currentDraft);
  const { reminderOps, configPatch } = plan;

  let syncedSnapshot = serverSnapshot ? structuredClone(serverSnapshot) : structuredClone(currentDraft);
  let syncedDraft = structuredClone(currentDraft);
  let latestVersion = plan.expectedConfigVersion;
  /** @type {Array<{ type: string, reminderId?: string, ok: boolean }>} */
  const completedOps = [];

  const syncAfterReminderOp = (opType, reminderId, res, createdInput = null) => {
    if (Number.isInteger(res?.configVersion)) {
      latestVersion = res.configVersion;
      syncedSnapshot.configVersion = res.configVersion;
      syncedDraft.configVersion = res.configVersion;
    }
    if (Array.isArray(res?.reminders)) {
      syncedSnapshot.reminders = structuredClone(res.reminders);
      const draftList = Array.isArray(syncedDraft.reminders) ? [...syncedDraft.reminders] : [];
      if (opType === 'delete') {
        syncedDraft.reminders = draftList.filter((r) => r?.id !== reminderId);
      } else if (opType === 'update' && res?.reminder) {
        syncedDraft.reminders = draftList.map((r) => (r?.id === reminderId ? structuredClone(res.reminder) : r));
      } else if (opType === 'create' && res?.reminder) {
        const targetId = createdInput?.id;
        let replaced = false;
        syncedDraft.reminders = draftList.map((r) => {
          if (!replaced && targetId && r?.id === targetId) {
            replaced = true;
            return structuredClone(res.reminder);
          }
          return r;
        });
        if (!replaced) {
          syncedDraft.reminders.push(structuredClone(res.reminder));
        }
      }
    }
    completedOps.push({
      type: opType,
      reminderId: res?.reminder?.id ?? reminderId,
      ok: true,
    });
  };

  const rethrowWithPartialState = (rawErr, failedStep) => {
    /** @type {any} */
    const err = rawErr instanceof Error ? rawErr : new Error(String(rawErr ?? 'Save failed'));

    if (err?.status === 409 && err?.data?.serverConfig) {
      const remoteCfg = structuredClone(err.data.serverConfig);
      syncedSnapshot = remoteCfg;
      // Reconcile non-conflicting remote fields into syncedDraft while preserving user's unsaved configPatch fields
      const unsavedKeys = new Set(Object.keys(configPatch));
      const mergedDraft = structuredClone(remoteCfg);
      for (const key of unsavedKeys) {
        if (Object.prototype.hasOwnProperty.call(syncedDraft, key)) {
          mergedDraft[key] = structuredClone(syncedDraft[key]);
        }
      }
      if (failedStep !== 'config_patch') {
        // Preserve any remaining unsubmitted reminder edits in draft
        mergedDraft.reminders = syncedDraft.reminders;
      }
      syncedDraft = mergedDraft;
    } else if (err?.status === 409 && Array.isArray(err?.data?.reminders)) {
      syncedSnapshot.reminders = structuredClone(err.data.reminders);
    }

    err.syncedSnapshot = syncedSnapshot;
    err.syncedDraft = syncedDraft;
    err.completedOps = completedOps;
    err.failedStep = failedStep;
    throw err;
  };

  for (const delOp of reminderOps.deletes) {
    try {
      const res = await api.deleteReminder(guildId, delOp.id, delOp.expectedVersion);
      syncAfterReminderOp('delete', delOp.id, res);
    } catch (err) {
      rethrowWithPartialState(err, 'reminder_delete');
    }
  }

  for (const updOp of reminderOps.updates) {
    try {
      const res = await api.updateReminder(guildId, updOp.id, updOp.patch, updOp.expectedVersion);
      syncAfterReminderOp('update', updOp.id, res);
    } catch (err) {
      rethrowWithPartialState(err, 'reminder_update');
    }
  }

  for (const createRem of reminderOps.creates) {
    try {
      const res = await api.createReminder(guildId, createRem);
      syncAfterReminderOp('create', createRem.id, res, createRem);
    } catch (err) {
      rethrowWithPartialState(err, 'reminder_create');
    }
  }

  if (Object.keys(configPatch).length > 0) {
    try {
      return await api.saveConfig(guildId, {
        ...configPatch,
        ...(latestVersion !== undefined ? { expectedConfigVersion: latestVersion } : {}),
      });
    } catch (err) {
      rethrowWithPartialState(err, 'config_patch');
    }
  }

  if (completedOps.length > 0) {
    return typeof api.config === 'function' ? api.config(guildId) : syncedSnapshot;
  }

  return currentDraft;
}
