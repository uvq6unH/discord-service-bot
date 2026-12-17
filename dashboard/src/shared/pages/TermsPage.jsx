import React from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, ShieldAlert } from 'lucide-react';
import { useLanguage } from '../context/LanguageContext.jsx';

export default function TermsPage() {
  const navigate = useNavigate();
  const { t, language, setLanguage } = useLanguage();

  const handleBack = () => {
    if (window.history.state?.idx > 0) {
      navigate(-1);
    } else {
      navigate('/login');
    }
  };

  return (
    <div style={{
      height: '100vh',
      width: '100vw',
      overflowY: 'auto',
      backgroundColor: 'var(--bg)',
      padding: 'var(--space-6)',
      boxSizing: 'border-box',
    }}>
      <div style={{
        maxWidth: '800px',
        margin: '24px auto',
        padding: 'var(--space-6)',
        backgroundColor: 'var(--surface-0)',
        color: 'var(--text-1)',
        fontFamily: 'var(--font-body)',
        lineHeight: '1.7',
        border: '1px solid var(--border-strong)',
        boxShadow: '0 8px 32px rgba(0,0,0,0.12)',
      }}>
        {/* Go Back / Home + Language Switch */}
        <div style={{ marginBottom: 'var(--space-6)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--space-3)' }}>
          <button type="button" onClick={handleBack} style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 'var(--space-2)',
            color: 'var(--text-2)',
            fontFamily: 'var(--font-mono)',
            fontSize: '11px',
            textTransform: 'uppercase',
            letterSpacing: '1px',
            border: '1px solid var(--border)',
            padding: 'var(--space-2) var(--space-4)',
            backgroundColor: 'var(--surface-1)',
            cursor: 'pointer',
            transition: 'all 0.2s',
          }} className="hover-accent">
            <ArrowLeft size={12} />
            <span>&lt;&lt;&lt; {t("BACK")}</span>
          </button>
          <button
            type="button"
            onClick={() => setLanguage(language === 'vi' ? 'en' : 'vi')}
            style={{
              color: 'var(--text-2)',
              fontFamily: 'var(--font-mono)',
              fontSize: '11px',
              border: '1px solid var(--border)',
              padding: 'var(--space-2) var(--space-3)',
              backgroundColor: 'var(--surface-1)',
              cursor: 'pointer',
            }}
            className="hover-accent"
          >
            LANG: [{language.toUpperCase()}]
          </button>
        </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)', borderBottom: '1px solid var(--border-strong)', paddingBottom: 'var(--space-3)', marginBottom: 'var(--space-6)' }}>
        <ShieldAlert size={28} style={{ color: 'var(--accent)' }} />
        <div>
          <h1 style={{
            fontFamily: 'var(--font-display)',
            fontSize: '28px',
            fontWeight: 'bold',
            letterSpacing: '1px',
            color: 'var(--text-1)',
            margin: 0
          }}>
            {t("TERMS OF SERVICE")}
          </h1>
          <p style={{
            fontFamily: 'var(--font-mono)',
            fontSize: '11px',
            color: 'var(--text-3)',
            margin: 0,
            marginTop: '2px'
          }}>
            {t("SYSTEM DEPLOYMENT VERSION")} 2.3.9 • {t("LAST REVISION")}: 2026-07-23
          </p>
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}>
        <section>
          <h2 style={{ fontFamily: 'var(--font-mono)', fontSize: '13px', color: 'var(--accent)', fontWeight: 'bold', marginBottom: 'var(--space-2)' }}>
            {t("[01] ACCEPTANCE OF TERMS")}
          </h2>
          <p style={{ color: 'var(--text-2)', fontSize: '13px' }}>
            {t("By adding the Bot to your Discord server or accessing this management dashboard, you agree to comply with all terms of service and Discord Developer Policies. If you do not agree, please remove the Bot from your server.")}
          </p>
        </section>

        <section>
          <h2 style={{ fontFamily: 'var(--font-mono)', fontSize: '13px', color: 'var(--accent)', fontWeight: 'bold', marginBottom: 'var(--space-2)' }}>
            {t("[02] USE OF SERVICE")}
          </h2>
          <p style={{ color: 'var(--text-2)', fontSize: '13px' }}>
            {t("Command abuse, spamming music or economy commands, exploiting system vulnerabilities, or attacking backend storage servers is strictly prohibited. The system reserves the right to automatically rate-limit or suspend offending users.")}
          </p>
        </section>

        <section>
          <h2 style={{ fontFamily: 'var(--font-mono)', fontSize: '13px', color: 'var(--accent)', fontWeight: 'bold', marginBottom: 'var(--space-2)' }}>
            {t("[03] LIMITATION OF LIABILITY")}
          </h2>
          <p style={{ color: 'var(--text-2)', fontSize: '13px' }}>
            {t("The service is provided on an 'As-Is' basis. Developers are not liable for any connection interruptions, temporary data loss caused by infrastructure incidents, or moderation actions enforced by Discord.")}
          </p>
        </section>

        <section>
          <h2 style={{ fontFamily: 'var(--font-mono)', fontSize: '13px', color: 'var(--accent)', fontWeight: 'bold', marginBottom: 'var(--space-2)' }}>
            {t("[04] MODIFICATIONS")}
          </h2>
          <p style={{ color: 'var(--text-2)', fontSize: '13px' }}>
            {t("These terms may be updated at any time to align with updated Discord Developer Policies. Continued use of the Bot constitutes acceptance of any revised terms.")}
          </p>
        </section>
      </div>
    </div>
    </div>
  );
}
