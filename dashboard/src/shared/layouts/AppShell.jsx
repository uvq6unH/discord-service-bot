import React, { useState, useEffect } from 'react';
import GuildRail from '../navigation/GuildRail.jsx';
import DomainRail from '../navigation/DomainRail.jsx';
import { useLocation } from 'react-router-dom';
import { NAVIGATION_SCHEMA } from '../navigation/navigation.config.ts';
import { useLanguage } from '../context/LanguageContext.jsx';
import { useNotify } from '../context/NotificationContext.jsx';
import { Menu, X } from 'lucide-react';

export default function AppShell({
  guilds,
  selectedGuild,
  user,
  selectGuild,
  onInviteRequest,
  onRefreshGuilds,
  refreshingGuilds,
  saveConfig,
  saveStatus,
  saveError,
  dirty,
  children
}) {
  const location = useLocation();
  const { language, setLanguage, t } = useLanguage();
  const notify = useNotify();
  const saveBarVisible = Boolean(dirty || saveStatus === 'saved' || saveStatus === 'error');

  useEffect(() => {
    notify.setSaveBarVisible(saveBarVisible);
    return () => notify.setSaveBarVisible(false);
  }, [notify, saveBarVisible]);
  const [theme, setTheme] = useState(
    (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function' ? localStorage.getItem('theme') : null) || 'dark'
  );
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  // Close sidebar drawer automatically when switching pages on mobile
  useEffect(() => {
    setMenuOpen(false);
  }, [location.pathname]);

  const toggleTheme = () => {
    const nextTheme = theme === 'dark' ? 'light' : 'dark';
    setTheme(nextTheme);
    if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
      localStorage.setItem('theme', nextTheme);
    }
  };

  // Find active domain to apply dynamic class styling accent
  const activeDomain = NAVIGATION_SCHEMA.find(domain =>
    domain.items.some(item => location.pathname.startsWith(item.to))
  ) ?? NAVIGATION_SCHEMA[0];

  const domainClass = `domain-${activeDomain.id}`;

  useEffect(() => {
    document.documentElement.setAttribute('data-domain', activeDomain.id);
    return () => {
      document.documentElement.removeAttribute('data-domain');
    };
  }, [activeDomain.id]);

  return (
    <div className={`app-container ${domainClass} ${menuOpen ? 'menu-open' : ''}`}>
      <a href="#main-content" className="skip-link">{t("Skip navigation")}</a>
      
      {/* Backdrop overlay for mobile drawer */}
      {menuOpen && (
        <div
          className="mobile-backdrop"
          onClick={() => setMenuOpen(false)}
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            backgroundColor: 'rgba(0, 0, 0, 0.4)',
            backdropFilter: 'blur(3px)',
            zIndex: 90
          }}
        />
      )}

      {/* 1. Left Guild Rail */}
      <GuildRail
        guilds={guilds}
        selectedGuild={selectedGuild}
        user={user}
        selectGuild={selectGuild}
        onInviteRequest={onInviteRequest}
        onRefreshGuilds={onRefreshGuilds}
        refreshingGuilds={refreshingGuilds}
      />

      {/* 2. Second Domain Rail */}
      <DomainRail selectedGuild={selectedGuild} />

      {/* 3. Right workspace viewport */}
      <div className="workspace-wrapper">
        {/* Header Zone */}
        <header className="main-header" aria-label="System Telemetry">
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-4)' }}>
            <button
              onClick={() => setMenuOpen(!menuOpen)}
              className="mobile-menu-toggle"
              style={{
                display: 'none',
                background: 'none',
                border: '1px solid var(--border)',
                padding: 'var(--space-1) var(--space-2)',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer',
                color: 'var(--text-2)',
                outline: 'none',
              }}
              title={menuOpen ? t("Close Menu") : t("Open Menu")}
            >
              {menuOpen ? <X size={16} /> : <Menu size={16} />}
            </button>
            <span className="header-node-id" style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', border: '1px solid var(--border)', padding: 'var(--space-1) var(--space-2)', color: 'var(--accent)', whiteSpace: 'nowrap', minWidth: '170px', display: 'inline-flex', alignItems: 'center' }}>
              {t("NODE_ID")} // {selectedGuild?.id ? selectedGuild.id.slice(0, 8) : t("DISCONNECTED")}
            </span>
            <span className="header-sys-rev" style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--text-3)' }}>
              SYS_REV_4.0.0
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-4)' }}>
            {/* Theme Toggle */}
            <button 
              onClick={toggleTheme}
              style={{
                background: 'none',
                border: '1px solid var(--border)',
                padding: 'var(--space-1) var(--space-2)',
                minWidth: '82px',
                whiteSpace: 'nowrap',
                cursor: 'pointer',
                fontFamily: 'var(--font-mono)',
                fontSize: '11px',
                color: 'var(--text-2)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 'var(--space-1)',
                outline: 'none'
              }}
              title={t("Toggle Theme")}
            >
              {theme === 'dark' ? `🌙 ${t("DARK")}` : `☀️ ${t("LIGHT")}`}
            </button>

            {/* Language Switcher */}
            <button 
              onClick={() => setLanguage(language === 'en' ? 'vi' : 'en')}
              style={{
                background: 'none',
                border: '1px solid var(--border)',
                padding: 'var(--space-1) var(--space-2)',
                minWidth: '62px',
                whiteSpace: 'nowrap',
                cursor: 'pointer',
                fontFamily: 'var(--font-mono)',
                fontSize: '11px',
                color: 'var(--text-2)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 'var(--space-1)',
                outline: 'none'
              }}
              title={t("Toggle Language")}
            >
              🌐 {language === 'en' ? 'EN' : 'VI'}
            </button>

            <span className="header-user-tag" style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-2)', whiteSpace: 'nowrap' }}>
              {t("USER")} // {user?.username?.toUpperCase()}
            </span>
            <div style={{
              width: '8px',
              height: '8px',
              backgroundColor: 'var(--accent)',
              boxShadow: '0 0 8px var(--accent)'
            }} />
          </div>
        </header>

        {/* Dynamic Page Content */}
        <main className="workspace-content" id="main-content" tabIndex={-1} style={{ outline: 'none' }}>
          {children}
        </main>

        {/* Global Save Telemetry Bar */}
        <div className="save-telemetry-bar" style={{
          transform: saveBarVisible ? 'translateY(0)' : 'translateY(150%)',
          transition: 'transform 0.25s cubic-bezier(0.16, 1, 0.3, 1)',
          borderLeftColor: 'var(--accent)',
        }}>
          <span style={{
            fontFamily: 'var(--font-mono)',
            fontSize: '11px',
            color: saveStatus === 'saved' || saveStatus === 'error'
              ? 'var(--accent)'
              : 'var(--text-2)'
          }}>
            {saveStatus === 'saving' && t('>>> COMMITTING TELEMETRY CHANGES...')}
            {saveStatus === 'saved'  && t('✔ TELEMETRY COMMITTED SUCCESSFULLY.')}
            {saveStatus === 'error'  && (saveError ? `✖ ${saveError}` : t('✖ ERROR COMMITTING CONFIG.'))}
            {saveStatus === 'idle' && dirty && t('>>> UNCOMMITTED TELEMETRY DETECTED.')}
          </span>
          {saveStatus !== 'saved' && (
            <button
              className="btn btn--primary"
              onClick={saveConfig}
              disabled={saveStatus === 'saving'}
              style={{ padding: 'var(--space-1-5) var(--space-3)' }}
            >
              {saveStatus === 'saving' ? t('Committing...') : t('Commit Changes')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
