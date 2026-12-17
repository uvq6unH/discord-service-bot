import React, { useState, useEffect, useRef } from 'react';
import Panel from '../../../shared/primitives/Panel.jsx';
import { apiFetch } from '../../../api.js';
import { Play, Pause, Trash2, Terminal, ShieldAlert, AlertTriangle } from 'lucide-react';
import { useLanguage } from '../../../shared/context/LanguageContext.jsx';
import { useAuth } from '../../../app/providers/AuthProvider.jsx';
import { useNotify } from '../../../shared/context/NotificationContext.jsx';

export default function LiveConsole() {
  const { t, language } = useLanguage();
  const { isBotAdmin } = useAuth() ?? {};
  const notify = useNotify();
  const [logs, setLogs] = useState([]);
  const [paused, setPaused] = useState(false);
  const [filterType, setFilterType] = useState('ALL');
  const [accessDenied, setAccessDenied] = useState(false);
  const [streamError, setStreamError] = useState(null);
  const scrollRef = useRef(null);

  useEffect(() => {
    if (streamError) {
      notify.error(`${t("LOG STREAM ERROR")}: ${streamError}`, { id: 'live-console-error' });
    } else {
      notify.dismiss('live-console-error');
    }
    return () => notify.dismiss('live-console-error');
  }, [streamError, notify, t]);

  useEffect(() => {
    if (paused || !isBotAdmin || accessDenied) return;

    let isMounted = true;
    let denied = false;
    let eventSource = null;
    let pollInterval = null;

    const startPolling = () => {
      const fetchLogs = async () => {
        if (denied || !isMounted) return;
        try {
          const res = await apiFetch('/api/system/logs', {}, { allowNotOk: true });
          if (res.status === 403) {
            denied = true;
            if (isMounted) setAccessDenied(true);
            if (pollInterval) {
              clearInterval(pollInterval);
              pollInterval = null;
            }
            return;
          }
          if (!res.ok) {
            if (isMounted) setStreamError(`HTTP ${res.status}`);
            return;
          }
          const data = await res.json();
          if (isMounted) {
            setStreamError(null);
            if (Array.isArray(data.logs)) {
              setLogs(data.logs);
            }
          }
        } catch (err) {
          if (isMounted) setStreamError(err?.message || 'Log stream unreachable');
        }
      };
      fetchLogs();
      if (!denied) {
        pollInterval = setInterval(fetchLogs, 3000);
      }
    };

    if (typeof EventSource !== 'undefined') {
      try {
        eventSource = new EventSource('/api/system/logs/stream', { withCredentials: true });
        eventSource.onmessage = (event) => {
          if (!isMounted) return;
          try {
            const data = JSON.parse(event.data);
            setStreamError(null);
            if (data.type === 'init' && Array.isArray(data.logs)) {
              setLogs(data.logs);
            } else if (data.type === 'log' && data.log) {
              setLogs((prev) => [data.log, ...prev].slice(0, 100));
            }
          } catch {}
        };
        eventSource.onerror = () => {
          if (eventSource) {
            eventSource.close();
            eventSource = null;
          }
          if (isMounted && !pollInterval && !denied) startPolling();
        };
      } catch {
        startPolling();
      }
    } else {
      startPolling();
    }

    return () => {
      isMounted = false;
      if (eventSource) eventSource.close();
      if (pollInterval) clearInterval(pollInterval);
    };
  }, [paused, isBotAdmin, accessDenied]);

  useEffect(() => {
    if (!paused && scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, [logs, paused]);

  const filteredLogs = filterType === 'ALL'
    ? logs
    : logs.filter(l => (l.type || '').toUpperCase() === filterType);

  const getTypeColor = (type) => {
    switch ((type || '').toUpperCase()) {
      case 'ERROR': return 'var(--accent)';
      case 'WARN': return 'var(--accent-muted)';
      case 'CMD': return 'var(--text-1)';
      case 'INFO': default: return 'var(--text-2)';
    }
  };

  return (
    <Panel
      title={t("LIVE ENGINE CONSOLE LOGS")}
      accent
      actions={
        <div style={{ display: 'flex', gap: 'var(--space-2)', alignItems: 'center' }}>
          <select
            value={filterType}
            onChange={(e) => setFilterType(e.target.value)}
            style={{
              padding: '2px 8px',
              fontSize: '11px',
              fontFamily: 'var(--font-mono)',
              background: 'var(--surface-1)',
              color: 'var(--text-1)',
              border: '1px solid var(--border)',
              borderRadius: 'var(--r2)'
            }}
          >
            <option value="ALL">{t("ALL LOGS")}</option>
            <option value="INFO">INFO</option>
            <option value="CMD">CMD</option>
            <option value="WARN">WARN</option>
            <option value="ERROR">ERROR</option>
          </select>
          <button
            className="btn btn--secondary"
            onClick={() => setPaused(!paused)}
            style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11px', padding: '2px 8px' }}
          >
            {paused ? <Play size={10} /> : <Pause size={10} />}
            {paused ? t('RESUME') : t('PAUSE')}
          </button>
          <button
            className="btn btn--secondary"
            onClick={() => setLogs([])}
            style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11px', padding: '2px 8px' }}
          >
            <Trash2 size={10} /> {t("CLEAR")}
          </button>
        </div>
      }
    >
      <div
        ref={scrollRef}
        style={{
          background: 'var(--surface-0)',
          border: '1px solid var(--border)',
          borderRadius: 'var(--r2)',
          padding: 'var(--space-3)',
          fontFamily: 'var(--font-mono)',
          fontSize: '11px',
          height: '240px',
          overflowY: 'auto',
          display: 'flex',
          flexDirection: 'column',
          gap: '4px'
        }}
      >
        {!isBotAdmin || accessDenied ? (
          <div style={{ color: 'var(--accent)', textAlign: 'center', paddingTop: '72px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '6px' }}>
            <ShieldAlert size={20} />
            <div style={{ fontWeight: 'bold' }}>{t("ACCESS_DENIED // BOT ADMIN CLEARANCE REQUIRED")}</div>
            <div style={{ color: 'var(--text-3)', fontSize: '11px' }}>{t("Live engine logs are restricted to designated bot administrators.")}</div>
          </div>
        ) : streamError && filteredLogs.length === 0 ? (
          <div style={{ color: 'var(--accent)', textAlign: 'center', paddingTop: '72px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '6px' }}>
            <AlertTriangle size={20} />
            <div style={{ fontWeight: 'bold' }}>{t("LOG STREAM ERROR")}</div>
            <div style={{ color: 'var(--text-3)', fontSize: '11px' }}>{streamError}</div>
          </div>
        ) : filteredLogs.length === 0 ? (
          <div style={{ color: 'var(--text-3)', textAlign: 'center', paddingTop: '80px' }}>
            <Terminal size={18} style={{ opacity: 0.5, marginBottom: '6px' }} />
            <div>{t("NO LIVE TELEMETRY LOGS IN BUFFER")}</div>
          </div>
        ) : (
          <>
            {filteredLogs.map((log, idx) => (
              <div key={log.id || idx} style={{ display: 'flex', gap: '8px', lineHeight: '1.4', wordBreak: 'break-all' }}>
                <span style={{ color: 'var(--text-3)', flexShrink: 0 }}>
                  {log.ts ? new Date(log.ts).toLocaleTimeString(language === 'vi' ? 'vi-VN' : 'en-US') : '—'}
                </span>
                <span style={{ color: getTypeColor(log.type), fontWeight: 'bold', flexShrink: 0, width: '48px' }}>
                  [{log.type || 'INFO'}]
                </span>
                <span style={{ color: 'var(--text-1)', flex: 1 }}>
                  {log.message}
                </span>
                {log.metadata && (
                  <span style={{ color: 'var(--text-3)', fontSize: '10px' }}>
                    ({log.metadata})
                  </span>
                )}
              </div>
            ))}
          </>
        )}
      </div>
    </Panel>
  );
}
