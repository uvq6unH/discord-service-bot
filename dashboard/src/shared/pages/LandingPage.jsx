import React, { useEffect } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import { Bot, Shield, Music, Trophy, Coins, ArrowRight, ExternalLink, Activity, Lock } from 'lucide-react';
import { useLanguage } from '../context/LanguageContext.jsx';
import { useNotify } from '../context/NotificationContext.jsx';
import { resolveSafeReturnTo } from '../../app/router/routeUtils.js';

export default function LandingPage() {
  const { t, language, setLanguage } = useLanguage();
  const notify = useNotify();
  const [searchParams] = useSearchParams();
  const errorCode = searchParams.get('error');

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

  return (
    <div className="boot-loader-bg" style={{ minHeight: '100vh', width: '100vw', display: 'flex', flexDirection: 'column', color: 'var(--text-1)', fontFamily: 'var(--font-body)' }}>
      <div className="scanline-overlay" />

      {/* Top Ticker Status Bar */}
      <div style={{ backgroundColor: 'var(--surface-1)', borderBottom: '1px solid var(--border)', padding: '6px 24px', fontSize: '10px', fontFamily: 'var(--font-mono)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', color: 'var(--text-3)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <div className="pulse-led" />
          <span style={{ color: 'var(--accent)', fontWeight: 'bold' }}>{t("PORTAL: READY")}</span>
          <span>|</span>
          <span>{t("OAUTH2 DISCORD AUTH")}</span>
          <span>|</span>
          <span>{t("CONTROL PLANE")}</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
          <button 
            onClick={() => setLanguage(language === 'vi' ? 'en' : 'vi')}
            style={{ background: 'none', border: 'none', color: 'var(--text-2)', cursor: 'pointer', fontFamily: 'var(--font-mono)', fontSize: '10px' }}
          >
            LANG: [{language.toUpperCase()}]
          </button>
          <span>BUILD v4.0.0</span>
        </div>
      </div>

      {/* Main Header Nav */}
      <header style={{ padding: '20px 40px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid var(--border)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <div style={{ width: '40px', height: '40px', border: '1px solid var(--accent)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--accent)', backgroundColor: 'var(--surface-0)' }}>
            <Bot size={22} />
          </div>
          <div>
            <h1 style={{ fontFamily: 'var(--font-display)', fontSize: '20px', letterSpacing: '0.08em', margin: 0, lineHeight: 1 }}>
              DISCORD SERVICE BOT
            </h1>
            <span style={{ fontSize: '10px', fontFamily: 'var(--font-mono)', color: 'var(--text-3)' }}>
              {t("MISSION CONTROL PLATFORM")}
            </span>
          </div>
        </div>

        <button 
          onClick={handleLogin}
          className="btn btn--primary"
          style={{ padding: '10px 20px', fontFamily: 'var(--font-mono)', fontSize: '12px', display: 'flex', alignItems: 'center', gap: '8px' }}
        >
          <span>{t("AUTHENTICATE SESSION")}</span>
          <ArrowRight size={14} />
        </button>
      </header>

      {/* Hero Section */}
      <main style={{ flex: 1, maxWidth: '1200px', margin: '0 auto', padding: '40px 24px 60px', display: 'flex', flexDirection: 'column', gap: '50px' }}>
        <section style={{ textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '20px' }}>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '4px 12px', border: '1px solid var(--border-strong)', backgroundColor: 'var(--surface-0)', fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--accent)' }}>
            <Lock size={12} />
            <span>{t("SECURE ENTERPRISE COMMUNITY MANAGEMENT")}</span>
          </div>

          <h2 style={{ fontFamily: 'var(--font-display)', fontSize: 'clamp(32px, 6vw, 64px)', letterSpacing: '0.05em', lineHeight: 1.1, margin: 0, textTransform: 'uppercase' }}>
            {t("Discord Server Management Platform")} <br />
            <span style={{ color: 'var(--accent)' }}>{t("Professional & Comprehensive")}</span>
          </h2>

          <p style={{ maxWidth: '680px', fontSize: '15px', color: 'var(--text-2)', lineHeight: 1.6, margin: 0 }}>
            {t("All-in-one server operations toolkit: Automated AutoMod protection, high-fidelity music player, Esports & Riot Games telemetry, XP Economy system, and Support Ticket management.")}
          </p>

          <div style={{ display: 'flex', gap: '16px', marginTop: '12px' }}>
            <button 
              onClick={handleLogin}
              className="btn btn--primary"
              style={{ padding: '14px 32px', fontSize: '14px', fontFamily: 'var(--font-mono)', letterSpacing: '0.05em' }}
            >
              🚀 {t("LOGIN WITH DISCORD")}
            </button>
            <a 
              href="#features"
              className="btn btn--secondary"
              style={{ padding: '14px 28px', fontSize: '14px', fontFamily: 'var(--font-mono)', textDecoration: 'none' }}
            >
              {t("Explore Features")}
            </a>
          </div>
        </section>

        {/* Feature Grid */}
        <section id="features" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '24px' }}>
          
          <div className="panel" style={{ borderTop: '2px solid var(--accent)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <Shield size={20} style={{ color: 'var(--accent)' }} />
              <h3 style={{ fontFamily: 'var(--font-display)', fontSize: '18px', margin: 0 }}>{t("AUTOMOD PROTOCOL")}</h3>
            </div>
            <p style={{ fontSize: '13px', color: 'var(--text-2)', lineHeight: 1.5, margin: 0 }}>
              {t("24/7 server protection with Anti-Spam, Anti-Link, and customizable blocked-word filters. Automatically remove offending messages and warn members.")}
            </p>
          </div>

          <div className="panel" style={{ borderTop: '2px solid var(--accent)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <Music size={20} style={{ color: 'var(--accent)' }} />
              <h3 style={{ fontFamily: 'var(--font-display)', fontSize: '18px', margin: 0 }}>{t("MUSIC & VOICE ENGINE")}</h3>
            </div>
            <p style={{ fontSize: '13px', color: 'var(--text-2)', lineHeight: 1.5, margin: 0 }}>
              {t("Stream high-resolution audio from YouTube/Spotify, manage smart queues, and auto-create Temporary Voice Channels (Temp VC) on member join.")}
            </p>
          </div>

          <div className="panel" style={{ borderTop: '2px solid var(--accent)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <Trophy size={20} style={{ color: 'var(--accent)' }} />
              <h3 style={{ fontFamily: 'var(--font-display)', fontSize: '18px', margin: 0 }}>{t("ESPORTS & RIOT API")}</h3>
            </div>
            <p style={{ fontSize: '13px', color: 'var(--text-2)', lineHeight: 1.5, margin: 0 }}>
              {t("Look up LoL & TFT ranks directly via Riot API, auto-sync Esports schedules, and track server member leaderboards.")}
            </p>
          </div>

          <div className="panel" style={{ borderTop: '2px solid var(--accent)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <Coins size={20} style={{ color: 'var(--accent)' }} />
              <h3 style={{ fontFamily: 'var(--font-display)', fontSize: '18px', margin: 0 }}>{t("ECONOMY & TICKETS")}</h3>
            </div>
            <p style={{ fontSize: '13px', color: 'var(--text-2)', lineHeight: 1.5, margin: 0 }}>
              {t("Boost engagement with XP Leveling, Daily rewards, Self-Role assignment panels, and dedicated Support Ticket channels.")}
            </p>
          </div>

        </section>

      </main>

      {/* Footer */}
      <footer style={{ padding: '24px 40px', borderTop: '1px solid var(--border)', backgroundColor: 'var(--surface-0)', display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '16px', fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--text-3)' }}>
        <div>
          © 2026 DISCORD SERVICE BOT. {t("ALL RIGHTS RESERVED.")}
        </div>
        <div style={{ display: 'flex', gap: '24px' }}>
          <Link to="/terms" style={{ color: 'var(--text-2)', textDecoration: 'none' }}>{t("Terms of Service")}</Link>
          <Link to="/privacy" style={{ color: 'var(--text-2)', textDecoration: 'none' }}>{t("Privacy Policy")}</Link>
        </div>
      </footer>
    </div>
  );
}
