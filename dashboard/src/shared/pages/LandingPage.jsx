import React from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import { Bot, Shield, Music, Trophy, Coins, ArrowRight, ExternalLink, Activity, Lock, AlertTriangle } from 'lucide-react';
import { useLanguage } from '../context/LanguageContext.jsx';

export default function LandingPage() {
  const { t, language, setLanguage } = useLanguage();
  const [searchParams] = useSearchParams();
  const errorCode = searchParams.get('error');

  const getErrorMessage = (code) => {
    if (!code) return null;
    switch (code) {
      case 'code_expired':
      case 'invalid_grant':
        return language === 'vi'
          ? 'Mã xác thực Discord đã hết hạn hoặc đã được sử dụng. Vui lòng bấm "Thử lại" bên dưới.'
          : 'Discord authorization code expired or was already used. Please click Retry below.';
      case 'rate_limited': {
        const retryAfter = searchParams.get('retry_after');
        const minutes = retryAfter ? Math.ceil(parseInt(retryAfter, 10) / 60) : null;
        const timeText = minutes && minutes > 0 ? ` (còn ~${minutes} phút)` : '';
        const timeTextEn = minutes && minutes > 0 ? ` (~${minutes}m cooldown)` : '';
        return language === 'vi'
          ? `IP datacenter của Render đang bị Discord Cloudflare chặn tạm thời${timeText}. Cách khắc phục ngay: 1) Đổi Region sang Oregon (US) trên Render Dashboard (Settings > Region), hoặc 2) Cấu hình Cloudflare Worker proxy (DISCORD_API_BASE_URL).`
          : `Render's datacenter IP is temporarily blocked by Discord Cloudflare${timeTextEn}. Solutions: 1) Switch Render Region to Oregon (US) in Settings > Region, or 2) Use Cloudflare Worker proxy (DISCORD_API_BASE_URL).`;
      }
      case 'state_mismatch':
        return language === 'vi'
          ? 'Phiên đăng nhập đã hết hạn hoặc không khớp. Vui lòng thử đăng nhập lại.'
          : 'OAuth session expired or mismatched. Please try logging in again.';
      case 'redirect_uri_mismatch':
        return language === 'vi'
          ? 'Cấu hình Redirect URI không khớp với Discord Developer Portal.'
          : 'Redirect URI mismatch with Discord Developer Portal.';
      case 'invalid_client':
        return language === 'vi'
          ? 'DISCORD_CLIENT_ID hoặc DISCORD_CLIENT_SECRET không đúng hoặc đã bị reset trên Discord Developer Portal. Hãy cập nhật lại biến môi trường rồi thử lại.'
          : 'Invalid Discord OAuth client credentials (DISCORD_CLIENT_ID or DISCORD_CLIENT_SECRET). Please check your environment configuration and try again.';
      case 'discord_blocked':
        return language === 'vi'
          ? 'Yêu cầu xác thực bị Discord/Cloudflare hoặc proxy trung gian từ chối (HTTP 403). Kiểm tra lại DISCORD_API_BASE_URL / DISCORD_PROXY_SECRET hoặc đổi Region host.'
          : 'Authentication request was blocked (HTTP 403) by Discord Cloudflare or upstream proxy. Check DISCORD_API_BASE_URL / DISCORD_PROXY_SECRET or host region.';
      case 'discord_timeout':
        return language === 'vi'
          ? 'Kết nối tới Discord OAuth API bị timeout hoặc gián đoạn mạng. Vui lòng thử đăng nhập lại sau vài giây.'
          : 'Connection to Discord OAuth API timed out or was interrupted. Please try again in a few seconds.';
      case 'discord_upstream_error':
        return language === 'vi'
          ? 'Máy chủ Discord đang gặp sự cố tạm thời (HTTP 5xx). Vui lòng thử lại sau ít phút.'
          : 'Discord API returned a temporary server error (HTTP 5xx). Please try again shortly.';
      case 'user_fetch_failed':
        return language === 'vi'
          ? 'Đã đổi token thành công nhưng không thể lấy thông tin tài khoản Discord (/users/@me). Vui lòng thử lại.'
          : 'OAuth token succeeded, but fetching Discord user profile (/users/@me) failed. Please try again.';
      case 'auth_service_unavailable':
        return language === 'vi'
          ? 'Dịch vụ lưu phiên Redis tạm thời không khả dụng. Vui lòng thử lại sau ít phút.'
          : 'Session Redis service is temporarily unavailable. Please try again shortly.';
      case 'state_already_consumed':
        return language === 'vi'
          ? 'Mã xác thực OAuth đã được sử dụng trước đó (do bấm mở lại link callback cũ hoặc tab trùng). Vui lòng bấm Thử lại.'
          : 'OAuth state was already consumed (stale callback link or duplicate tab). Please click Retry below.';
      case 'session_mismatch':
        return language === 'vi'
          ? 'Phiên đăng nhập không khớp với trình duyệt đã khởi tạo yêu cầu. Vui lòng mở lại trang đăng nhập và thử lại.'
          : 'OAuth callback session did not match the initiating browser session. Please retry login.';
      case 'access_denied':
        return language === 'vi'
          ? 'Bạn đã hủy cấp quyền đăng nhập trên Discord.'
          : 'You cancelled Discord authorization.';
      case 'consent_required':
        return language === 'vi'
          ? 'Cần xác nhận lại quyền truy cập ứng dụng trên Discord. Vui lòng bấm Thử lại.'
          : 'Discord requires re-consenting to application permissions. Please click Retry.';
      case 'missing_code':
        return language === 'vi'
          ? 'Không nhận được mã xác thực từ Discord. Vui lòng thử lại.'
          : 'No authorization code received from Discord. Please try again.';
      case 'session_error':
        return language === 'vi'
          ? 'Lỗi lưu phiên làm việc. Vui lòng kiểm tra cookie trình duyệt và thử lại.'
          : 'Session error. Please check browser cookies and try again.';
      default:
        return language === 'vi'
          ? `Đăng nhập không thành công (${code}). Vui lòng thử lại.`
          : `Login failed (${code}). Please try again.`;
    }
  };

  const errorMessage = getErrorMessage(errorCode);

  const handleLogin = () => {
    window.location.href = '/auth/login';
  };

  return (
    <div className="boot-loader-bg" style={{ minHeight: '100vh', width: '100vw', display: 'flex', flexDirection: 'column', color: 'var(--text-1)', fontFamily: 'var(--font-body)' }}>
      <div className="scanline-overlay" />

      {/* Top Ticker Status Bar */}
      <div style={{ backgroundColor: 'var(--surface-1)', borderBottom: '1px solid var(--border)', padding: '6px 24px', fontSize: '10px', fontFamily: 'var(--font-mono)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', color: 'var(--text-3)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <div className="pulse-led" />
          <span style={{ color: 'var(--green)', fontWeight: 'bold' }}>PORTAL: READY</span>
          <span>|</span>
          <span>OAUTH2 DISCORD AUTH</span>
          <span>|</span>
          <span>CONTROL PLANE</span>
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
              MISSION CONTROL PLATFORM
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
        
        {errorMessage && (
          <div style={{
            width: '100%',
            maxWidth: '840px',
            margin: '0 auto',
            padding: '16px 20px',
            backgroundColor: 'rgba(239, 68, 68, 0.12)',
            border: '1px solid var(--red)',
            borderRadius: '4px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '16px',
            fontFamily: 'var(--font-mono)',
            fontSize: '13px'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
              <AlertTriangle size={22} style={{ color: 'var(--red)', flexShrink: 0 }} />
              <div>
                <div style={{ fontWeight: 'bold', color: 'var(--red)', marginBottom: '3px' }}>
                  {language === 'vi' ? 'LỖI ĐĂNG NHẬP OAUTH2' : 'OAUTH2 LOGIN ERROR'}
                </div>
                <div style={{ color: 'var(--text-1)' }}>{errorMessage}</div>
              </div>
            </div>
            <button 
              onClick={handleLogin}
              className="btn btn--primary"
              style={{ padding: '8px 18px', fontSize: '11px', flexShrink: 0, whiteSpace: 'nowrap' }}
            >
              {language === 'vi' ? 'THỬ LẠI' : 'RETRY'}
            </button>
          </div>
        )}

        <section style={{ textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '20px' }}>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '4px 12px', border: '1px solid var(--border-strong)', backgroundColor: 'var(--surface-0)', fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--accent)' }}>
            <Lock size={12} />
            <span>SECURE ENTERPRISE COMMUNITY MANAGEMENT</span>
          </div>

          <h2 style={{ fontFamily: 'var(--font-display)', fontSize: 'clamp(32px, 6vw, 64px)', letterSpacing: '0.05em', lineHeight: 1.1, margin: 0, textTransform: 'uppercase' }}>
            Nền Tảng Quản Lý Discord Server <br />
            <span style={{ color: 'var(--accent)' }}>Chuyên Nghiệp & Toàn Diện</span>
          </h2>

          <p style={{ maxWidth: '680px', fontSize: '15px', color: 'var(--text-2)', lineHeight: 1.6, margin: 0 }}>
            Tích hợp toàn bộ công cụ vận hành Server: Bảo vệ AutoMod tự động, Trình phát nhạc chất lượng cao, Thống kê Esports & Riot Games, Hệ thống XP Kinh tế và Quản lý Ticket Hỗ trợ.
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
              {t("KHÁM PHÁ TÍNH NĂNG")}
            </a>
          </div>
        </section>

        {/* Feature Grid */}
        <section id="features" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '24px' }}>
          
          <div className="panel" style={{ borderTop: '2px solid var(--red)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <Shield size={20} style={{ color: 'var(--red)' }} />
              <h3 style={{ fontFamily: 'var(--font-display)', fontSize: '18px', margin: 0 }}>AUTOMOD PROTOCOL</h3>
            </div>
            <p style={{ fontSize: '13px', color: 'var(--text-2)', lineHeight: 1.5, margin: 0 }}>
              Bảo vệ Server 24/7 với Anti-Spam, Anti-Link, Anti-Raid và bộ lọc từ cấm tùy chỉnh. Tự động xóa tin nhắn vi phạm và phạt thành viên.
            </p>
          </div>

          <div className="panel" style={{ borderTop: '2px solid var(--yellow)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <Music size={20} style={{ color: 'var(--yellow)' }} />
              <h3 style={{ fontFamily: 'var(--font-display)', fontSize: '18px', margin: 0 }}>MUSIC & VOICE ENGINE</h3>
            </div>
            <p style={{ fontSize: '13px', color: 'var(--text-2)', lineHeight: 1.5, margin: 0 }}>
              Phát nhạc độ phân giải cao từ YouTube/Spotify, quản lý hàng chờ thông minh và tự động tạo Kênh Voice Tạm thời (Temp VC) khi có thành viên vào.
            </p>
          </div>

          <div className="panel" style={{ borderTop: '2px solid var(--accent-riot)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <Trophy size={20} style={{ color: 'var(--accent-riot)' }} />
              <h3 style={{ fontFamily: 'var(--font-display)', fontSize: '18px', margin: 0 }}>ESPORTS & RIOT API</h3>
            </div>
            <p style={{ fontSize: '13px', color: 'var(--text-2)', lineHeight: 1.5, margin: 0 }}>
              Tra cứu rank Valorant/LoL trực tiếp qua Riot API, tự động cập nhật lịch thi đấu Esport giải đấu và Bảng xếp hạng thành viên trong Server.
            </p>
          </div>

          <div className="panel" style={{ borderTop: '2px solid var(--accent-reminder)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <Coins size={20} style={{ color: 'var(--accent-reminder)' }} />
              <h3 style={{ fontFamily: 'var(--font-display)', fontSize: '18px', margin: 0 }}>ECONOMY & TICKETS</h3>
            </div>
            <p style={{ fontSize: '13px', color: 'var(--text-2)', lineHeight: 1.5, margin: 0 }}>
              Tăng tương tác với hệ thống XP Leveling, thưởng điểm danh Daily, Bảng chọn Self-Roles tự gán Role và Kênh Ticket Hỗ trợ chuyên nghiệp.
            </p>
          </div>

        </section>

      </main>

      {/* Footer */}
      <footer style={{ padding: '24px 40px', borderTop: '1px solid var(--border)', backgroundColor: 'var(--surface-0)', display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '16px', fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--text-3)' }}>
        <div>
          © 2026 DISCORD SERVICE BOT. ALL RIGHTS RESERVED.
        </div>
        <div style={{ display: 'flex', gap: '24px' }}>
          <Link to="/terms" style={{ color: 'var(--text-2)', textDecoration: 'none' }}>Điều khoản dịch vụ (Terms)</Link>
          <Link to="/privacy" style={{ color: 'var(--text-2)', textDecoration: 'none' }}>Chính sách bảo mật (Privacy)</Link>
        </div>
      </footer>
    </div>
  );
}
