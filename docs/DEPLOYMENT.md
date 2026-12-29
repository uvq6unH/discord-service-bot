# Deployment Guide

> **Architecture:** Split mode — 2 process độc lập giao tiếp qua Upstash Redis.  
> Bot crash không kéo dashboard, dashboard restart không ảnh hưởng bot.

---

## Tổng quan

```
┌─────────────────────┐     Upstash Redis     ┌──────────────────────┐
│   discord-bot       │ ◄── shared state ───► │  discord-dashboard   │
│   index.bot.js      │    config, cache,      │  index.server.js     │
│                     │    queue, heartbeat    │                      │
│   PORT: 10000       │                        │   PORT: 10000 (Render)│
│   /health           │                        │                      │
└─────────────────────┘                        └──────────────────────┘
         │                                               │
   Discord Gateway                               React SPA (built)
   Lavalink (audio)                              OAuth2 / Sessions
```

**Không có disk persistent.** Mọi state đều nằm trong Redis. Không set `CONFIG_PATH` hay `STATE_PATH` trên production.

---

## Service 1 — discord-bot

**Entry point:** `node src/index.bot.js`

**Chức năng:**
- Kết nối Discord Gateway (slash commands, messages, interactions)
- Lavalink v4 client (`main` / `local` node từ `LAVALINK_HOST`)
- Ghi `guild_cache` vào Redis
- Tiêu thụ sự kiện liên tiến trình từ `event_queue` trên Redis (`rpush` / `lpop` + `event_queue:signal`)
- Ghi `heartbeat:bot` mỗi `300 s` (TTL `600 s`)

**Environment variables:**

| Biến | Bắt buộc | Ghi chú |
|------|----------|---------|
| `DISCORD_TOKEN` | ✅ | Bot token từ Discord Developer Portal |
| `DISCORD_CLIENT_ID` | ✅ | Application ID (dùng để build slash commands) |
| `UPSTASH_REDIS_REST_URL` | ✅ | Upstash → REST API → Endpoint |
| `UPSTASH_REDIS_REST_TOKEN` | ✅ | Upstash → REST API → Read/Write token |
| `RIOT_API_KEY` | tùy | Cần nếu dùng lệnh `/lol-*` |
| `TFT_API_KEY` | tùy | Cần nếu dùng lệnh `/tft-*` |
| `LAVALINK_HOST` | tùy | Host Lavalink chính (bỏ trống/`auto` = `auto_public`; đặt host riêng = `private`, **không** tự fallback public) |
| `LAVALINK_PORT` | tùy | Port Lavalink (mặc định: `443` nếu secure, `2333` nếu http) |
| `LAVALINK_PASSWORD` | tùy | Mật khẩu kết nối Lavalink |
| `LAVALINK_SECURE` | tùy | `true` / `false` (mặc định `false`; bật `true` nếu dùng WSS/HTTPS 443) |
| `LAVALINK_PUBLIC_FALLBACK` | tùy | Hiện đang đặt `true` trong `render.yaml`/`.env.example` (chưa có node riêng). Khi đã triển khai `LAVALINK_HOST` riêng ổn định, hãy đổi sang `false` |
| `CONFIG_ENCRYPTION_KEY` | ✅ (Split Mode) | Chuỗi bí mật dùng chung giữa Bot và Dashboard để mã hóa/giải mã Riot/TFT key theo guild |
| `NODE_ENV` | ✅ | Luôn `production` |
| `PORT` | ✅ | Port cho HTTP health server (`10000`) |

---

## Service 2 — discord-dashboard

**Entry point:** `node src/index.server.js`

**Chức năng:**
- Phục vụ React SPA Frontend
- REST API Server (`/api/config`, `/api/guilds/:id/audit-logs`, `/api/guilds/:id/command-toggle`, `/api/slash-sync`)
- Discord OAuth2 Login (`/auth/login`, `/auth/callback`)
- Ghi `heartbeat:dashboard` mỗi `300 s` (TTL `600 s`)

**Environment variables:**

| Biến | Bắt buộc | Ghi chú |
|------|----------|---------|
| `DISCORD_CLIENT_ID` | ✅ | Application ID |
| `DISCORD_CLIENT_SECRET` | ✅ | Application Secret |
| `DISCORD_REDIRECT_URI` | ✅ | `https://<dashboard-domain>/auth/callback` |
| `SESSION_SECRET` | ✅ | Chuỗi ngẫu nhiên dài ít nhất 32 ký tự |
| `UPSTASH_REDIS_REST_URL` | ✅ | Giống hệt Bot Service |
| `UPSTASH_REDIS_REST_TOKEN` | ✅ | Giống hệt Bot Service |
| `CONFIG_ENCRYPTION_KEY` | ✅ (Split Mode) | Phải giống hệt giá trị của Bot Service |
| `NODE_ENV` | ✅ | Luôn `production` |
| `PORT` | ✅ | Port Web Server (`10000` trên Render) |

---

## Triển khai Render Split-Account (100% Free Tier)

Để tránh cạn kiệt 750 giờ miễn phí hàng tháng của Render:

1. **Tài khoản Render A (`discord-bot`)**:
   - Web Service Name: `discord-bot`
   - Build Command: `NODE_ENV=development pnpm install --frozen-lockfile`
   - Start Command: `node src/index.bot.js`
   - Bind Port: `10000`

2. **Tài khoản Render B (`discord-dashboard`)**:
   - Web Service Name: `discord-dashboard`
   - Build Command: `NODE_ENV=development pnpm install --frozen-lockfile && pnpm build:ui`
   - Start Command: `node src/index.server.js`
   - Bind Port: `10000`

3. **UptimeRobot Keep-alive**:
   - Thêm Monitor 1 (HTTP 5 min): `https://<bot-service>.onrender.com/health`
   - Thêm Monitor 2 (HTTP 5 min): `https://<dashboard-service>.onrender.com/health` *(không dùng `/api/status` vì endpoint này yêu cầu quyền Bot Admin)*

---

## Lavalink Configuration

Hệ thống hỗ trợ cơ chế **Lavalink v4 Pool** (`src/bot/music/lavalink.js`):
- **Trạng thái cấu hình hiện tại:** `render.yaml` và `.env.example` đang đặt `LAVALINK_PUBLIC_FALLBACK=true` vì chưa có node Lavalink riêng.
- Khi đã cấu hình `LAVALINK_HOST` riêng (khác `localhost`/`auto`), code mặc định chạy ở chế độ **`private`** (chỉ kết nối node riêng `main`, không tự dò hay fallback sang node public) trừ khi `LAVALINK_PUBLIC_FALLBACK=true` (`hybrid` mode).
- Nếu bỏ trống `LAVALINK_HOST` (hoặc đặt `auto`), bot chạy ở chế độ `auto_public` (hoặc `disabled` nếu đặt `LAVALINK_PUBLIC_FALLBACK=false`).
- Nếu đặt `LAVALINK_HOST=localhost`/`127.0.0.1`, bot chạy ở chế độ `local` (chỉ kết nối node cục bộ).
- Thử kết nối lại với `retryAmount: 5`, `retryDelay: 10000ms`.

> **Lưu ý production:** Khi sau này bạn tự host node Lavalink riêng ổn định, hãy đặt `LAVALINK_HOST` và đổi `LAVALINK_PUBLIC_FALLBACK=false` để không gửi voice token tới node công cộng.

---

## Checklist deploy mới

```
□ DISCORD_REDIRECT_URI khớp với OAuth2 redirect trong Developer Portal
□ SESSION_SECRET dài ít nhất 32 ký tự
□ UPSTASH_REDIS_REST_URL và _TOKEN giống nhau trên cả 2 service
□ CONFIG_ENCRYPTION_KEY (và DISCORD_PROXY_SECRET nếu dùng Cloudflare Worker) giống nhau trên cả 2 service
□ Đã chạy kiểm thử Staging Redis Gate theo ./staging-redis-integration.md trước khi mở Closed Beta
□ pnpm build:ui đã chạy trước khi deploy dashboard
□ Không set CONFIG_PATH hay STATE_PATH trên production
□ NODE_ENV=production trên cả 2 service
□ Bot boot log có: "Command sync complete" và "[heartbeat] Bot heartbeat started"
□ Dashboard boot log có: "[server] Dashboard running"
□ UptimeRobot HTTP monitors đã được tạo cho cả 2 services
```