/**
 * api.js — Centralized API client
 *
 * - Tự động attach CSRF token cho mutating requests
 * - Redirect về /login khi 401
 * - Throw Error rõ ràng thay vì silent fail
 */

import { buildLoginRedirectUrl } from '../../router/routeUtils.js';

let csrfToken = null;

async function ensureCsrfToken() {
  if (csrfToken) return csrfToken;
  const res = await fetch('/api/csrf-token');
  if (!res.ok) throw new Error('Failed to load CSRF token');
  const data = await res.json();
  csrfToken = data.csrfToken;
  return csrfToken;
}

export function clearCsrfToken() {
  csrfToken = null;
}

/**
 * apiFetch — wrapper quanh fetch với CSRF + auth handling.
 * Throw Error nếu response không ok (trừ khi caller muốn handle).
 */
export async function apiFetch(url, init = {}, { allowNotOk = false } = {}) {
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers ?? {});

  // Attach CSRF cho write operations
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    try {
      headers.set('X-CSRF-Token', await ensureCsrfToken());
    } catch {
      // CSRF fetch failed — proceed anyway, server sẽ từ chối nếu cần
    }
  }

  // Default content-type cho JSON body
  if (init.body && !(init.body instanceof FormData)) {
    if (typeof init.body === 'object') {
      // Object → stringify
      headers.set('Content-Type', 'application/json');
      init = { ...init, body: JSON.stringify(init.body) };
    } else if (typeof init.body === 'string' && !headers.has('Content-Type')) {
      // String đã stringify → chỉ set header nếu chưa có
      headers.set('Content-Type', 'application/json');
    }
  }

  let res = await fetch(url, { ...init, headers });

  // Retry một lần nếu CSRF expired — phân biệt với 403 do thiếu quyền guild.
  // Server trả { error: 'Invalid CSRF token' } khi CSRF hết hạn; còn lại là
  // permission denied → không retry (sẽ fail lần 2 giống hệt, waste 1 request).
  if (res.status === 403 && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    let iscsrfError = false;
    try {
      const clone = res.clone();
      const body = await clone.json();
      iscsrfError = /csrf/i.test(body?.error ?? '');
    } catch { /* ignore parse error */ }

    if (iscsrfError) {
      csrfToken = null;
      try {
        headers.set('X-CSRF-Token', await ensureCsrfToken());
        res = await fetch(url, { ...init, headers });
      } catch { /* ignore */ }
    }
  }

  // Auth expired
  if (res.status === 401) {
    if (typeof window !== 'undefined' && window.location.pathname !== '/login') {
      window.location.replace(
        buildLoginRedirectUrl(window.location.pathname, window.location.search, window.location.hash)
      );
    }
    const err = new Error('Unauthorized');
    err.status = 401;
    throw err;
  }

  if (!res.ok && !allowNotOk) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    const msg = body?.error ?? body?.message ?? `HTTP ${res.status} ${res.statusText}`;
    console.error('[apiFetch] error', res.status, url, body);
    /** @type {Error & { status?: number, code?: string, data?: any }} */
    const err = new Error(msg);
    err.status = res.status;
    err.code = body?.code;
    err.data = body;
    throw err;
  }

  return res;
}

// ── Typed API helpers ──────────────────────────────────────────────────────────

export const api = {
  /** Lấy thông tin user đang đăng nhập */
  me: async () => {
    const res = await fetch('/auth/me');
    if (res.status === 401) {
      return { loggedIn: false };
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: res.statusText }));
      /** @type {Error & { status?: number, data?: any }} */
      const err = new Error(body?.error ?? body?.message ?? `HTTP ${res.status} ${res.statusText}`);
      err.status = res.status;
      err.data = body;
      throw err;
    }
    return res.json();
  },

  /** Đăng xuất an toàn qua POST + CSRF */
  logout: async () => {
    try {
      await apiFetch('/auth/logout', { method: 'POST' }, { allowNotOk: true });
    } finally {
      clearCsrfToken();
    }
  },

  /** Lấy danh sách guild của user (hỗ trợ refresh=true để xóa cache) */
  guilds: (refresh = false) => apiFetch(refresh ? '/api/guilds?refresh=1' : '/api/guilds').then(r => r.json()),

  /** Lấy config của một guild */
  config: (guildId) =>
    apiFetch(`/api/config?guildId=${encodeURIComponent(guildId)}`).then(r => r.json()),

  /** Lưu config — trả về { config, slashSync } */
  saveConfig: async (guildId, config) => {
    const res = await apiFetch(
      `/api/config?guildId=${encodeURIComponent(guildId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        // Đảm bảo body luôn là string — apiFetch chỉ stringify nếu typeof === 'object'
        // nhưng nếu đã stringify rồi thì sẽ double-encode
        body: typeof config === 'string' ? config : JSON.stringify(config),
      }
    );
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = {}; }
    return data.config ?? data;
  },

  /** Lấy channels + roles của guild (cho dropdown) */
  guildData: (guildId) =>
    apiFetch(`/api/guild-data?guildId=${encodeURIComponent(guildId)}`).then(r => r.json()),

  /** Lấy members page */
  members: (guildId, page = 1, search = '', limit = 20) =>
    apiFetch(`/api/members?guildId=${encodeURIComponent(guildId)}&page=${page}&search=${encodeURIComponent(search)}&limit=${limit}`).then(r => r.json()),

  /** Invite URL */
  inviteUrl: (guildId) =>
    apiFetch(`/api/invite-url?guildId=${encodeURIComponent(guildId)}`).then(r => r.json()),

  /** Lấy role của user hiện tại trong một guild cụ thể */
  myRole: (guildId) =>
    apiFetch(`/api/my-role?guildId=${encodeURIComponent(guildId)}`).then(r => r.json()),

  /** Health check */
  health: () => apiFetch('/health', {}, { allowNotOk: true }).then(r => r.json()),

  /** Bot/system status — heartbeats + stats counters */
  status: () => apiFetch('/api/status').then(r => r.json()),
  updatePresence: (payload) =>
    apiFetch('/api/system/presence', {
      method: 'POST',
      body: payload
    }).then(r => r.json()),
  botProfilePresets: () => apiFetch('/api/system/bot-profile/presets').then(r => r.json()),
  updateBotProfile: (payload) =>
    apiFetch('/api/system/bot-profile', {
      method: 'POST',
      body: payload
    }).then(r => r.json()),
  botProfileJob: (jobId) =>
    apiFetch(`/api/system/bot-profile/jobs/${encodeURIComponent(jobId)}`).then(r => r.json()),
  postSelfRolePanel: (guildId, panelId) =>
    apiFetch(`/api/config/post-selfrole-panel?guildId=${encodeURIComponent(guildId)}`, {
      method: 'POST',
      body: { panelId }
    }).then(r => r.json()),

  /** Atomic per-reminder CRUD (prevents Dashboard-vs-Dashboard Lost Update) */
  createReminder: (guildId, reminder) =>
    apiFetch(`/api/guilds/${encodeURIComponent(guildId)}/reminders`, {
      method: 'POST',
      body: reminder,
    }).then(r => r.json()),

  updateReminder: (guildId, reminderId, patch, expectedVersion) =>
    apiFetch(`/api/guilds/${encodeURIComponent(guildId)}/reminders/${encodeURIComponent(reminderId)}`, {
      method: 'PATCH',
      body: {
        ...patch,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      },
    }).then(r => r.json()),

  deleteReminder: (guildId, reminderId, expectedVersion) => {
    const ver = Number.isInteger(Number(expectedVersion)) && Number(expectedVersion) >= 1 ? Number(expectedVersion) : undefined;
    const qs = ver !== undefined ? `?expectedVersion=${encodeURIComponent(ver)}` : '';
    const headers = ver !== undefined ? { 'If-Match': String(ver) } : {};
    return apiFetch(`/api/guilds/${encodeURIComponent(guildId)}/reminders/${encodeURIComponent(reminderId)}${qs}`, {
      method: 'DELETE',
      headers,
    }).then(r => r.json());
  },

  listReminderImages: (guildId) =>
    apiFetch(`/api/guilds/${encodeURIComponent(guildId)}/reminder-images`).then(r => r.json()),

  uploadReminderImage: (guildId, { name, dataBase64 }) =>
    apiFetch(`/api/guilds/${encodeURIComponent(guildId)}/reminder-images`, {
      method: 'POST',
      body: { name, dataBase64 },
    }).then(r => r.json()),

  deleteReminderImage: (guildId, imgId) =>
    apiFetch(`/api/guilds/${encodeURIComponent(guildId)}/reminder-images/${encodeURIComponent(imgId)}`, {
      method: 'DELETE',
    }).then(r => r.json()),
};