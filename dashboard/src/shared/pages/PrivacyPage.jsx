import React from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, ShieldCheck } from 'lucide-react';
import { useLanguage } from '../context/LanguageContext.jsx';

export default function PrivacyPage() {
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
        <ShieldCheck size={28} style={{ color: 'var(--accent)' }} />
        <div>
          <h1 style={{
            fontFamily: 'var(--font-display)',
            fontSize: '28px',
            fontWeight: 'bold',
            letterSpacing: '1px',
            color: 'var(--text-1)',
            margin: 0
          }}>
            {t("PRIVACY POLICY")}
          </h1>
          <p style={{
            fontFamily: 'var(--font-mono)',
            fontSize: '11px',
            color: 'var(--text-3)',
            margin: 0,
            marginTop: '2px'
          }}>
            {t("SECURITY AUDIT DEPLOYMENT")} • {t("LAST REVISION")}: 2026-07-23
          </p>
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}>
        <section>
          <h2 style={{ fontFamily: 'var(--font-mono)', fontSize: '13px', color: 'var(--accent)', fontWeight: 'bold', marginBottom: 'var(--space-2)' }}>
            {t("[01] DATA COLLECTED")}
          </h2>
          <p style={{ color: 'var(--text-2)', fontSize: '13px' }}>
            {t("The system only stores and processes the minimum information required to operate Bot features:")}
          </p>
          <ul style={{ color: 'var(--text-2)', fontSize: '13px', marginLeft: 'var(--space-4)', marginTop: 'var(--space-2)' }}>
            <li><strong>{t("Guild Data:")}</strong> {t("Server ID, server name, and channel list used for configuration storage and system log export.")}</li>
            <li><strong>{t("User Telemetry:")}</strong> {t("Discord user ID, experience points (XP/Level), virtual economy balance, and administrator moderation warnings.")}</li>
          </ul>
        </section>

        <section>
          <h2 style={{ fontFamily: 'var(--font-mono)', fontSize: '13px', color: 'var(--accent)', fontWeight: 'bold', marginBottom: 'var(--space-2)' }}>
            {t("[02] DATA UTILITY")}
          </h2>
          <p style={{ color: 'var(--text-2)', fontSize: '13px' }}>
            {t("Collected data is stored securely and privately in Upstash Cloud Redis. We never sell, share, or disclose this information to any third party. Data is used solely for Dashboard rendering and Discord server features.")}
          </p>
        </section>

        <section>
          <h2 style={{ fontFamily: 'var(--font-mono)', fontSize: '13px', color: 'var(--accent)', fontWeight: 'bold', marginBottom: 'var(--space-2)' }}>
            {t("[03] DATA DELETION")}
          </h2>
          <p style={{ color: 'var(--text-2)', fontSize: '13px' }}>
            {t("If you wish to delete all configuration data or activity history for your server from the database, please remove the Bot from your server or contact the system administrator for immediate cleanup.")}
          </p>
        </section>
      </div>
    </div>
    </div>
  );
}
