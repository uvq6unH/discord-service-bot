import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useLanguage } from './LanguageContext.jsx';

const NotificationContext = createContext(null);

const NOOP_NOTIFY = Object.freeze({
  info: () => '',
  success: () => '',
  error: () => '',
  warning: () => '',
  dismiss: () => {},
  setSaveBarVisible: () => {},
});

const VARIANT_META = {
  info: { prefix: '>>> ', color: 'var(--text-2)', className: 'telemetry-notify-bar--info' },
  success: { prefix: '✔ ', color: 'var(--accent)', className: 'telemetry-notify-bar--success' },
  error: { prefix: '✖ ', color: 'var(--accent)', className: 'telemetry-notify-bar--error' },
  warning: { prefix: '⚠ ', color: 'var(--accent)', className: 'telemetry-notify-bar--warning' },
};

export function NotificationProvider({ children }) {
  const { t } = useLanguage();
  const [items, setItems] = useState([]);
  const [saveBarVisible, setSaveBarVisible] = useState(false);
  const timersRef = useRef(new Map());

  const clearTimer = useCallback((id) => {
    const existing = timersRef.current.get(id);
    if (existing) {
      clearTimeout(existing);
      timersRef.current.delete(id);
    }
  }, []);

  const dismiss = useCallback((id) => {
    if (!id) return;
    clearTimer(id);
    setItems((prev) => prev.filter((item) => item.id !== id));
  }, [clearTimer]);

  const push = useCallback((variant, text, options = {}) => {
    const message = String(text ?? '').trim();
    if (!message) return '';
    const id = options.id || `ntf_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const defaultDuration = variant === 'error' || variant === 'warning' ? 6000 : 4000;
    const duration = typeof options.duration === 'number' ? options.duration : defaultDuration;

    clearTimer(id);

    setItems((prev) => {
      const next = prev.filter((item) => item.id !== id);
      next.push({
        id,
        variant,
        text: message,
        action: options.action || null,
        persistent: duration === 0,
      });
      return next.slice(-3);
    });

    if (duration > 0) {
      const timer = setTimeout(() => {
        dismiss(id);
      }, duration);
      timersRef.current.set(id, timer);
    }

    return id;
  }, [clearTimer, dismiss]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const notify = useMemo(() => ({
    info: (text, opts) => push('info', text, opts),
    success: (text, opts) => push('success', text, opts),
    error: (text, opts) => push('error', text, opts),
    warning: (text, opts) => push('warning', text, opts),
    dismiss,
    setSaveBarVisible,
  }), [push, dismiss]);

  return (
    <NotificationContext.Provider value={notify}>
      {children}
      {items.length > 0 && (
        <div
          className={`telemetry-notify-stack${saveBarVisible ? ' telemetry-notify-stack--shifted' : ''}`}
          role="status"
          aria-live="polite"
        >
          {items.map((item) => {
            const meta = VARIANT_META[item.variant] || VARIANT_META.info;
            return (
              <div key={item.id} className={`telemetry-notify-bar ${meta.className}`}>
                <span style={{
                  fontFamily: 'var(--font-mono)',
                  fontSize: '11px',
                  color: meta.color,
                  lineHeight: '1.4',
                  wordBreak: 'break-word',
                }}>
                  {meta.prefix}{item.text}
                </span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)', flexShrink: 0 }}>
                  {item.action?.label && typeof item.action?.onClick === 'function' && (
                    <button
                      type="button"
                      className="btn btn--primary"
                      onClick={item.action.onClick}
                      style={{ padding: 'var(--space-1-5) var(--space-3)' }}
                    >
                      {item.action.label}
                    </button>
                  )}
                  <button
                    type="button"
                    className="telemetry-notify-close"
                    onClick={() => dismiss(item.id)}
                    aria-label={t("Dismiss notification")}
                  >
                    ×
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </NotificationContext.Provider>
  );
}

export function useNotify() {
  return useContext(NotificationContext) ?? NOOP_NOTIFY;
}
