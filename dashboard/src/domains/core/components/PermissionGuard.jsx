import React from 'react';
import { useLanguage } from '../../../shared/context/LanguageContext.jsx';

export default function PermissionGuard({ role, loading = false, allowed = ['owner', 'admin'], fallback = null, children }) {
  const { t } = useLanguage();

  if (loading) {
    return (
      <div style={{ padding: 'var(--space-10)', textAlign: 'center', fontFamily: 'var(--font-mono)', color: 'var(--text-3)' }}>
        {t(">>> VERIFYING SECURITY CLEARANCE...")}
      </div>
    );
  }

  const isAllowed = Boolean(role && allowed.includes(role));
  if (isAllowed) return children;

  return fallback || (
    <div style={{
      padding: 'var(--space-6)',
      border: '1px solid var(--accent-border)',
      backgroundColor: 'var(--accent-dim)',
      color: 'var(--accent)',
      fontFamily: 'var(--font-mono)',
      fontSize: '12px'
    }}>
      {t("ACCESS_DENIED // SECURITY CLEARANCE INSUFFICIENT")}
    </div>
  );
}
