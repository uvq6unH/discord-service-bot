import React from 'react';

export default function PermissionGuard({ role, loading = false, allowed = ['owner', 'admin'], fallback = null, children }) {
  if (loading) {
    return (
      <div style={{ padding: 'var(--space-10)', textAlign: 'center', fontFamily: 'var(--font-mono)', color: 'var(--text-3)' }}>
        &gt;&gt;&gt; VERIFYING SECURITY CLEARANCE...
      </div>
    );
  }

  const isAllowed = Boolean(role && allowed.includes(role));
  if (isAllowed) return children;

  return fallback || (
    <div style={{
      padding: 'var(--space-6)',
      border: '1px solid var(--red)',
      backgroundColor: 'var(--red-dim)',
      color: 'var(--red)',
      fontFamily: 'var(--font-mono)',
      fontSize: '12px'
    }}>
      ACCESS_DENIED // SECURITY CLEARANCE INSUFFICIENT
    </div>
  );
}
