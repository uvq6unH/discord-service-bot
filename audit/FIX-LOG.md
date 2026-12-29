# FIX-LOG — Sửa 6 lỗi HIGH từ báo cáo Audit Vòng 2 (`audit/REPORT.md`)

- **Nhánh làm việc:** `fix/audit-high` (tạo từ `HEAD 8bd93fd`, không push, không deploy).
- **Backup WIP trước khi discard:** `d:\CODE\Code\discord-bot-wip-backup-20261229.zip` (20 file, 1,141,761 bytes — gồm cả 7 file modified và toàn bộ file untracked: `AGENTS.md`, `assets/fonts/sectra-chrome.zip`, `fix-6-loi-high.md`, `audit/*`).
- **Quy trình:** Với mỗi lỗi: (1) Đọc lại code xác nhận; (2) Viết test FAIL trước; (3) Sửa tối thiểu; (4) Chạy `pnpm check`, `pnpm lint`, `pnpm exec vitest run`; (5) Commit riêng; (6) Ghi log tại đây.

## Bảng tổng hợp trạng thái

| ID | Mô tả | Trạng thái | Commit |
| --- | --- | --- | --- |
| **H-04** | Tiêm mention (`@everyone`, `@here`, `<@&roleId>`) | **ĐÃ SỬA** | (commit H-04) |
| **H-05** | Discord Snowflake ID bị đọc thành số tiền & trần `10_000_000` | ĐANG LÀM | — |
| **H-03** | Ảnh reminder làm đầy Redis (trần toàn hệ thống `50 MB`) | CHỜ | — |
| **H-02** | SSE `/api/system/logs/stream` rò timer & giới hạn stream | CHỜ | — |
| **H-06** | Giới hạn playlist (50) / queue (200) & `redirect: 'manual'` Lavalink | CHỜ | — |
| **H-01** | Đo quota Upstash Redis bằng mock & đề xuất giảm (dừng chờ duyệt) | CHỜ | — |

---

## H-04 — Tiêm mention (`@everyone`, `@here`, `<@&roleId>`) — **ĐÃ SỬA**

- **Kiểm tra trước khi sửa:**
  - `src/bot.js` khởi tạo `new Client({ ... })` KHÔNG có `allowedMentions`.
  - Quét toàn bộ `src/`: không có đường gửi tin nhắn qua Webhook, `rest.post`, hay HTTP trực tiếp (chỉ có `botProfile.js` gọi `client.rest.patch` cho profile). Các chỗ ghi đè `allowedMentions` sẵn có: `src/bot.js:867`, `src/bot/socialEmbedFix.js:744,753,834` (đều `{ parse: [] }`).
- **Test đã thêm:** `tests/fixH04Mentions.test.js` (5 test cases).
- **Output TRƯỚC khi sửa:** FAIL 5/5:
  - `client.options.allowedMentions` là `undefined` (mong đợi `{ parse: [] }`).
  - Reminder chứa `@everyone @here <@&999999999999999999>` gửi nguyên văn không sanitize và không có `allowedMentions`.
  - Reminder hợp lệ có `userIds`/`roleIds` gửi string thuần không có `allowedMentions` (khi bật mặc định `{ parse: [] }` trên Client sẽ bị tắt ping!).
  - Custom command / `announce` không sanitize `<@&roleId>`.
  - `lavalink.js` `trackError`/`queueEnd` gửi string thuần không có `allowedMentions`.
- **Thay đổi tối thiểu:**
  - `src/bot.js`: Thêm `allowedMentions: { parse: [] }` vào `new Client({ ... })`.
  - `src/commandAccess.js`: Thêm `sanitizeAllMentions(text)` (neutralize `@everyone`, `@here`, và `<@&(\d+)>` → `<@&\u200b$1>`), giữ nguyên `sanitizeAnnouncementText`.
  - `src/bot/reminderWorker.js`: Sanitize `resolvedMsg` bằng `sanitizeAllMentions`; khi có `userIds`/`roleIds` hợp lệ, gửi `{ content: finalText, allowedMentions: { parse: [], users, roles } }` cả ở nhánh text, embed/image và fallback lỗi embed. Khi không có mention/embed, giữ plain string để tương thích test cũ (`tests/reminderImages.test.js:578`, `tests/reminderDeliveryReliability.test.js:2781`).
  - `src/bot/commands/handlers/general.js`: `custom`/`ping` trả `sanitizeAllMentions(rendered)` (giữ plain string tương thích `tests/commandRuntimeAndHandlers.test.js:133`); `say` dùng `allowedMentions: { parse: [] }`; `announce` chỉ cho phép role ID trong `config.announcementMention` (loại `guild.id`).
  - `src/bot/music/lavalink.js`: Thêm `allowedMentions: { parse: [] }` cho `trackError` & `queueEnd`, đồng thời kiểm tra `^https?:\/\/` cho `nextTrack.info.uri`.
- **Output SAU khi sửa:**
  - `pnpm check`: PASS (`Syntax check passed for 92 files.`)
  - `pnpm lint`: PASS (0 warnings)
  - `pnpm exec vitest run --reporter=dot`: PASS (`55 passed (55)`, `594 passed (594)`, 5.68s)
- **Rủi ro hồi quy:** Thấp — reminder hợp lệ vẫn khai báo đúng `users`/`roles`, `ping` giữ kiểu string. Lưu ý: nếu `config.announcementMention` chứa `@everyone`/`@here` thì nay sẽ bị `sanitizeAnnouncementText` + Client default chặn (đúng yêu cầu an toàn).
- **Việc bạn cần thử tay:**
  1. Tạo reminder bằng tài khoản thường chứa `@everyone <@&roleId>` → xác nhận bot gửi ra không ping ai.
  2. Tạo reminder bằng Admin có chọn `@role` hợp lệ → xác nhận vẫn ping đúng role đó (kể cả có ảnh đính kèm).
  3. Gọi custom command có `{args}` với `@everyone` → xác nhận không ping.
