import React, { useEffect, useState } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import { Bot, Shield, Music, Trophy, Bell, ArrowRight, Lock, Sun, Moon, Terminal, Layers } from 'lucide-react';
import { useLanguage } from '../context/LanguageContext.jsx';
import { useNotify } from '../context/NotificationContext.jsx';
import { resolveSafeReturnTo } from '../../app/router/routeUtils.js';

function DiscordMark({ size = 16 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994.021-.041.001-.09-.041-.106a13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.061 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03ZM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418Zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418Z" />
    </svg>
  );
}

const DOMAIN_PREVIEWS = [
  {
    id: 'core',
    code: '01',
    tabLabel: 'CORE',
    title: 'AUTOMOD & ECONOMY',
    tagline: 'Server safety, role shops, XP leveling, and atomic virtual currency.',
    cardDesc: '24/7 server protection with Anti-Spam, Anti-Link, and customizable blocked-word filters. Automatically remove offending messages and warn members.',
    Icon: Shield,
    rows: [
      { key: 'AutoMod Protocol', val: 'Anti-Link • Word Filter • Tickets' },
      { key: 'Economy Engine', val: 'Atomic Lua • Daily • Role Shop' },
      { key: 'Access Control', val: 'Guild Admin + Audit Logs' },
    ],
    commands: ['/automod', '/economy', '/daily', '/ticket'],
  },
  {
    id: 'riot',
    code: '02',
    tabLabel: 'RIOT',
    title: 'ESPORTS & RIOT API',
    tagline: 'Real-time LoL & TFT profiles, Esports alerts, and Daily Quiz.',
    cardDesc: 'Look up LoL & TFT ranks directly via Riot API, auto-sync Esports schedules, and track server member leaderboards.',
    Icon: Trophy,
    rows: [
      { key: 'Riot Telemetry', val: 'LoL Rank • TFT Profile • Match History' },
      { key: 'Esports Broadcaster', val: 'Daily Schedule • 15m Pre-Match Alert' },
      { key: 'Community Quiz', val: 'Daily Champion Quiz + Leaderboard' },
    ],
    commands: ['/lol', '/tft', '/lsd', '/esports'],
  },
  {
    id: 'music',
    code: '03',
    tabLabel: 'MUSIC',
    title: 'MUSIC & VOICE ENGINE',
    tagline: 'Hybrid Lavalink v4 audio nodes and dynamic Join-to-Create Temp VC.',
    cardDesc: 'Stream high-resolution audio from YouTube/Spotify, manage smart queues, and auto-create Temporary Voice Channels (Temp VC) on member join.',
    Icon: Music,
    rows: [
      { key: 'Audio Streaming', val: 'Lavalink v4 Auto-Discovery Pool' },
      { key: 'VoiceMaster VC', val: 'Auto Join-to-Create + Owner Controls' },
      { key: 'Room Controls', val: 'Lock • Rename • Limit • Transfer' },
    ],
    commands: ['/play', '/queue', '/voice', '/voicemaster'],
  },
  {
    id: 'utility',
    code: '04',
    tabLabel: 'UTILITY',
    title: 'UTILITIES & REMINDERS',
    tagline: 'Fenced reminder scheduler, live stat counters, and social auto-fixer.',
    cardDesc: 'Schedule fenced reminders with banners, sync live Discord stat counter channels, auto-fix social video embeds, and translate messages.',
    Icon: Bell,
    rows: [
      { key: 'Reminder Worker', val: 'Lease + Fencing • Image Banners' },
      { key: 'Server Counters', val: 'Locked Voice Stats + Goal Milestones' },
      { key: 'Social & Language', val: 'TikTok/X/IG Embed Fix • Translate' },
    ],
    commands: ['/remind', '/counter', '/translate', '/duolingo'],
  },
];

export default function LandingPage() {
  const { t, language, setLanguage } = useLanguage();
  const notify = useNotify();
  const [searchParams] = useSearchParams();
  const errorCode = searchParams.get('error');

  const [activePreview, setActivePreview] = useState('core');
  const [theme, setTheme] = useState(
    (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function' ? localStorage.getItem('theme') : null) || 'dark'
  );

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    document.documentElement.setAttribute('data-domain', activePreview);
    return () => {
      document.documentElement.setAttribute('data-domain', 'core');
    };
  }, [activePreview]);

  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
      localStorage.setItem('theme', next);
    }
  };

  const getErrorMessage = (code) => {
    if (!code) return null;
    switch (code) {
      case 'code_expired':
      case 'invalid_grant':
        return t('Discord authorization code expired or was already used. Please click Retry below.');
      case 'rate_limited': {
        const retryAfter = searchParams.get('retry_after');
        const minutes = retryAfter ? Math.ceil(parseInt(retryAfter, 10) / 60) : null;
        const timeText = minutes && minutes > 0
          ? t(' (~{minutes}m cooldown)').replace('{minutes}', String(minutes))
          : '';
        return t("Render's datacenter IP is temporarily blocked by Discord Cloudflare{timeText}. Solutions: 1) Switch Render Region to Oregon (US) in Settings > Region, or 2) Use Cloudflare Worker proxy (DISCORD_API_BASE_URL).")
          .replace('{timeText}', timeText);
      }
      case 'state_mismatch':
        return t('OAuth session expired or mismatched. Please try logging in again.');
      case 'redirect_uri_mismatch':
        return t('Redirect URI mismatch with Discord Developer Portal.');
      case 'invalid_client':
        return t('Invalid Discord OAuth client credentials (DISCORD_CLIENT_ID or DISCORD_CLIENT_SECRET). Please check your environment configuration and try again.');
      case 'discord_blocked':
        return t('Authentication request was blocked (HTTP 403) by Discord Cloudflare or upstream proxy. Check DISCORD_API_BASE_URL / DISCORD_PROXY_SECRET or host region.');
      case 'discord_timeout':
        return t('Connection to Discord OAuth API timed out or was interrupted. Please try again in a few seconds.');
      case 'discord_upstream_error':
        return t('Discord API returned a temporary server error (HTTP 5xx). Please try again shortly.');
      case 'user_fetch_failed':
        return t('OAuth token succeeded, but fetching Discord user profile (/users/@me) failed. Please try again.');
      case 'auth_service_unavailable':
        return t('Session Redis service is temporarily unavailable. Please try again shortly.');
      case 'state_already_consumed':
        return t('OAuth state was already consumed (stale callback link or duplicate tab). Please click Retry below.');
      case 'session_mismatch':
        return t('OAuth callback session did not match the initiating browser session. Please retry login.');
      case 'access_denied':
        return t('You cancelled Discord authorization.');
      case 'consent_required':
        return t('Discord requires re-consenting to application permissions. Please click Retry.');
      case 'missing_code':
        return t('No authorization code received from Discord. Please try again.');
      case 'session_error':
        return t('Session error. Please check browser cookies and try again.');
      default:
        return t('Login failed ({code}). Please try again.').replace('{code}', code);
    }
  };

  const errorMessage = getErrorMessage(errorCode);

  const handleLogin = () => {
    const safeReturnTo = resolveSafeReturnTo(searchParams.get('returnTo'));
    window.location.href = safeReturnTo
      ? `/auth/login?returnTo=${encodeURIComponent(safeReturnTo)}`
      : '/auth/login';
  };

  useEffect(() => {
    if (!errorMessage) {
      notify.dismiss('oauth-login-error');
      return;
    }
    notify.error(`${t('OAUTH2 LOGIN ERROR')} — ${errorMessage}`, {
      id: 'oauth-login-error',
      duration: 0,
      action: {
        label: t('RETRY'),
        onClick: handleLogin,
      },
    });
    return () => notify.dismiss('oauth-login-error');
  }, [errorMessage, language, notify]);

  const currentPreview = DOMAIN_PREVIEWS.find(d => d.id === activePreview) || DOMAIN_PREVIEWS[0];
  const PreviewIcon = currentPreview.Icon;

  return (
    <div className="landing-root">
      {/* Unified Sticky Navigation Bar */}
      <header className="landing-nav">
        <div className="landing-nav__inner">
          <div className="landing-brand">
            <div className="landing-brand__mark">
              <Bot size={20} />
            </div>
            <div>
              <h1 className="landing-brand__title">DISCORD SERVICE BOT</h1>
              <span className="landing-brand__sub">{t("MISSION CONTROL PLATFORM")}</span>
            </div>
          </div>

          <div className="landing-nav__status">
            <span className="pulse-led" />
            <span>{t("PORTAL: READY")}</span>
            <span>/</span>
            <span>BUILD v4.0.0</span>
          </div>

          <div className="landing-nav__controls">
            <button
              type="button"
              onClick={toggleTheme}
              className="landing-icon-btn landing-icon-btn--theme"
              title={t("Toggle Theme")}
              aria-label={t("Toggle Theme")}
            >
              {theme === 'dark' ? <Sun size={13} /> : <Moon size={13} />}
              <span>{theme === 'dark' ? t("LIGHT") : t("DARK")}</span>
            </button>
            <button
              type="button"
              onClick={() => setLanguage(language === 'vi' ? 'en' : 'vi')}
              className="landing-icon-btn landing-icon-btn--lang"
              title={t("Toggle Language")}
              aria-label={t("Toggle Language")}
            >
              <span>{language.toUpperCase()}</span>
            </button>
            <button
              type="button"
              onClick={handleLogin}
              className="btn btn--primary landing-nav__cta"
              style={{ height: '34px', padding: '0 14px', fontSize: '11px', gap: '8px' }}
            >
              <DiscordMark size={14} />
              <span>{t("AUTHENTICATE SESSION")}</span>
            </button>
          </div>
        </div>
      </header>

      <main className="landing-main">
        {/* Asymmetric Split Hero */}
        <section className="landing-hero">
          <div className="landing-hero__copy">
            <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
              <div className="landing-eyebrow">
                <Lock size={12} />
                <span>{t("OAUTH2 DISCORD AUTH")}</span>
                <span>•</span>
                <span>{t("CONTROL PLANE")}</span>
              </div>

              <h2 className="landing-headline">
                {t("Discord Server Management Platform")}
                <span className="landing-headline__accent">
                  {t("Professional & Comprehensive")}
                </span>
              </h2>

              <p className="landing-lead">
                {t("All-in-one server operations toolkit: Automated AutoMod protection, high-fidelity music player, Esports & Riot Games telemetry, XP Economy system, and Support Ticket management.")}
              </p>

              <div className="landing-cta-row">
                <button
                  type="button"
                  onClick={handleLogin}
                  className="btn btn--primary landing-cta-primary"
                >
                  <DiscordMark size={17} />
                  <span>{t("LOGIN WITH DISCORD")}</span>
                  <ArrowRight size={15} />
                </button>
                <a
                  href="#capabilities"
                  className="btn btn--secondary landing-cta-secondary"
                  style={{ textDecoration: 'none' }}
                >
                  <Layers size={14} />
                  <span>{t("Explore Features")}</span>
                </a>
              </div>
            </div>

            {/* Architectural Telemetry Strip */}
            <div className="landing-metrics">
              <div className="landing-metric">
                <span className="landing-metric__label">{t("ARCHITECTURE")}</span>
                <span className="landing-metric__value">{t("SPLIT-MODE // 2 PROCESSES")}</span>
              </div>
              <div className="landing-metric">
                <span className="landing-metric__label">{t("STATE ENGINE")}</span>
                <span className="landing-metric__value">{t("UPSTASH REDIS // ATOMIC LUA")}</span>
              </div>
              <div className="landing-metric">
                <span className="landing-metric__label">{t("SECURITY")}</span>
                <span className="landing-metric__value">{t("OAUTH2 + CSRF + TLS 1.3")}</span>
              </div>
            </div>
          </div>

          {/* Interactive Subsystem Preview Console */}
          <aside className="landing-console" aria-label={t("Subsystem Console Preview")}>
            <div className="landing-corner landing-corner--tl" />
            <div className="landing-corner landing-corner--tr" />
            <div className="landing-corner landing-corner--bl" />
            <div className="landing-corner landing-corner--br" />

            <div>
              <div className="landing-console__bar">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                  <Terminal size={13} style={{ color: 'var(--accent)' }} />
                  <span>{t("SYS://CONTROL_PLANE")}</span>
                </span>
                <span style={{ color: 'var(--text-3)' }}>{t("THEME PREVIEW")}: {t(currentPreview.tabLabel)}</span>
              </div>

              <div className="landing-tabs" role="tablist" aria-label={t("Module Preview Tabs")}>
                {DOMAIN_PREVIEWS.map(domain => {
                  const isActive = domain.id === activePreview;
                  return (
                    <button
                      key={domain.id}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      onClick={() => setActivePreview(domain.id)}
                      className={`landing-tab ${isActive ? 'landing-tab--active' : ''}`}
                    >
                      <span className="landing-tab__code">{domain.code}</span>
                      <span>{t(domain.tabLabel)}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="landing-console__body">
              <div className="landing-console__head">
                <div>
                  <div style={{ fontFamily: 'var(--font-display)', fontSize: '24px', letterSpacing: '0.04em', lineHeight: 1.15, fontWeight: 700 }}>
                    {t(currentPreview.title)}
                  </div>
                  <p style={{ fontSize: '12px', color: 'var(--text-2)', marginTop: '6px', lineHeight: 1.5 }}>
                    {t(currentPreview.tagline)}
                  </p>
                </div>
                <span className="landing-console__badge">
                  <PreviewIcon size={12} />
                  <span>{t("ONLINE")}</span>
                </span>
              </div>

              <div className="landing-readout">
                {currentPreview.rows.map(row => (
                  <div key={row.key} className="landing-readout__row">
                    <span className="landing-readout__key">{t(row.key)}</span>
                    <span className="landing-readout__val">{t(row.val)}</span>
                  </div>
                ))}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10px', color: 'var(--text-3)', letterSpacing: '0.08em' }}>
                  {t("COMMAND ENDPOINTS")}
                </span>
                <div className="landing-cmd-row">
                  {currentPreview.commands.map(cmd => (
                    <code key={cmd} className="landing-cmd-chip">{cmd}</code>
                  ))}
                </div>
              </div>
            </div>

            <div className="landing-console__auth">
              <div className="landing-scope-row">
                <span>{t("Zero password stored — official Discord OAuth2")}</span>
                <span className="landing-scope-pills">
                  <span className="landing-scope-pill">identify</span>
                  <span className="landing-scope-pill">guilds</span>
                </span>
              </div>
              <button
                type="button"
                onClick={handleLogin}
                className="btn btn--primary"
                style={{ width: '100%', padding: '12px 18px', gap: '10px' }}
              >
                <DiscordMark size={16} />
                <span>{t("AUTHENTICATE SESSION")}</span>
                <ArrowRight size={14} />
              </button>
            </div>
          </aside>
        </section>

        {/* Hairline Architectural Capability Matrix */}
        <section id="capabilities">
          <div className="landing-section-head">
            <span style={{ fontFamily: 'var(--font-display)', fontSize: '22px', letterSpacing: '0.06em', color: 'var(--text-1)' }}>
              {t("SYSTEM CAPABILITIES")}
            </span>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-3)' }}>
              {t("Click any module to preview its live accent theme")}
            </span>
          </div>

          <div className="landing-matrix">
            {DOMAIN_PREVIEWS.map(item => {
              const Icon = item.Icon;
              const isSelected = item.id === activePreview;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActivePreview(item.id)}
                  className={`landing-cell ${isSelected ? 'landing-cell--active' : ''}`}
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                    <div className="landing-cell__top">
                      <Icon size={18} />
                      <span className="landing-cell__index">{item.code} // {t(item.tabLabel)}</span>
                    </div>
                    <h3 className="landing-cell__title">{t(item.title)}</h3>
                    <p className="landing-cell__desc">{t(item.cardDesc)}</p>
                  </div>

                  <div className="landing-cmd-row">
                    {item.commands.slice(0, 3).map(cmd => (
                      <code key={cmd} className="landing-cmd-chip">{cmd}</code>
                    ))}
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      </main>

      {/* Footer */}
      <footer className="landing-footer">
        <div className="landing-footer__inner">
          <div>
            © 2026 DISCORD SERVICE BOT. {t("ALL RIGHTS RESERVED.")}
          </div>
          <div style={{ display: 'flex', gap: '24px' }}>
            <Link to="/terms" className="hover-accent" style={{ color: 'var(--text-2)', textDecoration: 'none' }}>
              {t("Terms of Service")}
            </Link>
            <Link to="/privacy" className="hover-accent" style={{ color: 'var(--text-2)', textDecoration: 'none' }}>
              {t("Privacy Policy")}
            </Link>
          </div>
        </div>
      </footer>
    </div>
  );
}
