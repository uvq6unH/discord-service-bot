# FIX-LOG — Sửa 6 lỗi HIGH từ báo cáo Audit Vòng 2 (`audit/REPORT.md`)

- **Nhánh làm việc:** `fix/audit-high` (tạo từ `HEAD 8bd93fd`, không push, không deploy).
- **Backup WIP trước khi discard:** `d:\CODE\Code\discord-bot-wip-backup-20261229.zip` (20 file, 1,141,761 bytes — gồm cả 7 file modified và toàn bộ file untracked: `AGENTS.md`, `assets/fonts/sectra-chrome.zip`, `fix-6-loi-high.md`, `audit/*`).
- **Quy trình:** Với mỗi lỗi: (1) Đọc lại code xác nhận; (2) Viết test FAIL trước; (3) Sửa tối thiểu; (4) Chạy `pnpm check`, `pnpm lint`, `pnpm exec vitest run`; (5) Commit riêng; (6) Ghi log tại đây.

## Bảng tổng hợp trạng thái

| ID | Mô tả | Trạng thái | Commit |
| --- | --- | --- | --- |
| **H-04** | Tiêm mention (`@everyone`, `@here`, `<@&roleId>`) | **ĐÃ SỬA** | `e2ddee7` |
| **H-05** | Discord Snowflake ID bị đọc thành số tiền & trần `10_000_000` | **ĐÃ SỬA** | `7044193` |
| **H-03** | Ảnh reminder làm đầy Redis (trần toàn hệ thống `50 MB`) | **ĐÃ SỬA** | `295d6ed` |
| **H-02** | SSE `/api/system/logs/stream` rò timer & giới hạn stream | **ĐÃ SỬA** | `f19a545` |
| **H-06** | Giới hạn playlist (50) / queue (200) & `redirect: 'manual'` Lavalink | **ĐÃ SỬA** | `cf47da3` |
| **H-01** | Đo & tối ưu quota Upstash Redis (phương án A–F đã duyệt) | **ĐÃ SỬA** | `f7d6319`, `080d0dd` |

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

---

## H-05 — Discord Snowflake ID bị đọc thành số tiền & trần `10_000_000` — **ĐÃ SỬA**

- **Kiểm tra trước khi sửa:**
  - `!ecoadd <userId> 500 silver` / `!pay <userId> 100 silver` lấy token số đầu tiên làm số tiền → nuốt Snowflake ID 17–20 chữ số.
  - Không có trần `10_000_000` ở handler, slash schema (`slash.js`), `StateStore`, hay Lua scripts (`economyLuaScripts.js`).
  - `ecoset` hiện tại cho phép đặt về `0` (`minValue: 0` trong `src/bot/slash.js` và `>= 0` trong `SET_LUA`) để reset số dư → **giữ nguyên `0` cho `ecoset`**, chặn `0` ở `ecoadd`/`ecoremove`/`pay`.
- **Test đã thêm:** `tests/fixH05EconomyAmount.test.js` (4 test cases).
- **Output TRƯỚC khi sửa:** FAIL 4/4:
  - `!ecoadd 333333333333333333 500 silver` gọi `adjustBalance` với `333333333333333300` thay vì `500`.
  - `!ecoadd <@333333333333333333> 0 silver` vẫn gọi `adjustBalance`.
  - `!ecoadd <@333333333333333333> 10000001 silver` vẫn gọi `adjustBalance`.
  - `DEBIT_LUA`/`ADJUST_LUA`/`TRANSFER_LUA`/`SET_LUA` thiếu trần `10000000` và allowlist tiền tệ.
- **Thay đổi tối thiểu:**
  - `src/storage/economyConstants.js`: Export `MAX_ECONOMY_AMOUNT = 10_000_000` và `ALLOWED_CURRENCIES = new Set(['silver', 'gold', 'diamond'])`.
  - `src/bot/commands/handlers/economy.js`: Thêm `extractPrefixAmount(parts, targetUserId)` bỏ qua mention `<@!?\d{17,20}>` và token `targetUserId` trần đầu tiên; giữ import `parseBet` cho `coinflip` (sửa lỗi `no-undef` khi chạy `pnpm lint`); ép phạm vi `1..10_000_000` cho `pay`/`ecoadd`/`ecoremove` và `0..10_000_000` cho `ecoset`.
  - `src/bot/slash.js`: Đặt `minValue: command.type === 'ecoset' ? 0 : 1, maxValue: 10_000_000` cho `ecoadd`/`ecoset`/`ecoremove` và `maxValue: 10_000_000` cho `pay`.
  - `src/storage/economyLuaScripts.js`: Bổ sung trần `10000000` và kiểm tra allowlist `silver`/`gold`/`diamond` trong `DEBIT_LUA`, `ADJUST_LUA`, `TRANSFER_LUA`, `SET_LUA`.
  - `src/stateStore.js`: Kiểm tra `MAX_ECONOMY_AMOUNT` & `ALLOWED_CURRENCIES` trong `adjustBalance`, `tryDebitBalance`, `transferBalance`, `setBalance`.
- **Output SAU khi sửa:**
  - `pnpm check`: PASS (`Syntax check passed for 92 files.`)
  - `pnpm lint`: PASS (0 warnings — sau khi khôi phục import `parseBet` ở dòng 12 `economy.js` cho `coinflip`)
  - `pnpm exec vitest run --reporter=dot`: PASS (`56 passed (56)`, `598 passed (598)`, 5.60s)
- **Rủi ro hồi quy:** Thấp — `ecoset 0` vẫn hoạt động; `coinflip` giữ nguyên `parseBet`. Nếu có admin từng cộng/đặt số dư > `10_000_000` mỗi lệnh, nay sẽ bị từ chối rõ ràng.
- **Cách phát hiện số dư đã bị hỏng trên Redis (CHỈ ĐỌC, KHÔNG tự sửa dữ liệu):**
  - Quét key theo cursor (KHÔNG dùng `KEYS *`): `SCAN <cursor> MATCH {guild:*}:economy:* COUNT 200` (hoặc tương ứng prefix thực tế của Redis).
  - Với mỗi key JSON/hash user balance, kiểm tra từng trường `silver`, `gold`, `diamond`:
    - Giá trị không phải số nguyên an toàn (`!Number.isSafeInteger(v)`), âm (`v < 0`), hoặc bất thường (`v > 10_000_000` hoặc `v > Number.MAX_SAFE_INTEGER` / dạng `1e17` do nuốt Snowflake ID).
  - Ghi log danh sách `(guildId, userId, currency, value)` ra báo cáo kiểm tra để Admin tự quyết định reset bằng `!ecoset <user> <giá_trị> <currency>`.
- **Việc bạn cần thử tay:**
  1. Thử `!ecoadd <userId_trần> 500 silver` → xác nhận cộng đúng `500`, không nuốt ID.
  2. Thử `!ecoadd @user 0 silver` và `!ecoadd @user 10000001 silver` → bị từ chối.
  3. Thử `!ecoset @user 0 silver` → vẫn reset về `0` bình thường.

---

## H-03 — Ảnh reminder làm đầy Redis (trần toàn hệ thống `50 MB`) — **ĐÃ SỬA**

- **Kiểm tra trước khi sửa:**
  - `src/reminderImageStore.js` chỉ giới hạn `MAX_GUILD_REMINDER_IMAGES = 20` và `300 KB`/ảnh mỗi guild, không có trần toàn hệ thống.
  - `src/routes/configRoutes.js` chỉ map `IMAGE_TOO_LARGE` → HTTP `413`, lỗi khác → `400`.
- **Test đã thêm:** `tests/fixH03ImageGlobalQuota.test.js` (5 test cases).
- **Output TRƯỚC khi sửa:** FAIL 5/5:
  - `MAX_GLOBAL_REMINDER_IMAGE_BYTES` và `REMINDER_IMG_GLOBAL_BYTES_KEY` là `undefined`.
  - Upload vượt trần khi có sẵn ảnh nhiều guild vẫn thành công (không bootstrap, không chặn).
  - `probe.storedBytes` là `NaN` (không đo kích thước bản ghi lưu trữ).
  - Xóa ảnh không cập nhật bộ đếm toàn hệ thống.
  - `POST /api/guilds/:guildId/reminder-images` trả HTTP `201` thay vì `507` khi bộ đếm đã chạm `50 MB`.
- **Thay đổi tối thiểu:**
  - `src/reminderImageStore.js`:
    - Export `MAX_GLOBAL_REMINDER_IMAGE_BYTES = 50 * 1024 * 1024`, `REMINDER_IMG_GLOBAL_BYTES_KEY = 'reminder:img:global_bytes'`, `REMINDER_IMG_GLOBAL_LOCK_KEY = 'lock:reminder_img_global_quota'`.
    - Đo và lưu `storedBytes` (`Buffer.byteLength(JSON.stringify(record), 'utf8')`) với fallback `estimateRecordBytes(item)` (bù `4/3` base64 + `256` bytes metadata) cho ảnh cũ.
    - Thứ tự lock cố định để tránh deadlock: global lock (`withRedisLock` hoặc memory promise mutex) → guild lock (`lock:reminder_img_index:${guildId}`).
    - `readOrBootstrapGlobalBytes`: khi counter thiếu hoặc lỗi, quét `reminder:img_index:*` qua `scanKeys` → `scan` → fallback `[reminderImgIndexKey(currentGuildId)]` (KHÔNG dùng `KEYS *`, KHÔNG gắn TTL hay xóa ảnh cũ), ghi counter không TTL.
    - Rollback index & payload nếu cập nhật counter thất bại; hỗ trợ tham số tùy chọn `maxGlobalBytes` trong `saveReminderImage` để unit test nhanh (không mở qua HTTP body).
    - `deleteReminderImage`: chạy trong global lock → guild lock, trừ đúng `removedBytes` (clamp `>= 0`).
  - `src/routes/configRoutes.js`: Map `GLOBAL_IMAGE_QUOTA_EXCEEDED` → HTTP `507` (giữ `IMAGE_TOO_LARGE` → `413`).
- **Output SAU khi sửa:**
  - `pnpm check`: PASS (`Syntax check passed for 92 files.`)
  - `pnpm lint`: PASS (0 warnings)
  - `pnpm exec vitest run --reporter=dot`: PASS (`57 passed (57)`, `603 passed (603)`, 5.61s)
- **Rủi ro hồi quy:** Thấp — không đụng ảnh cũ, không TTL, tương thích mock `makeKvRedis` cũ (chỉ thêm 1 lượt lock + GET/SET counter). Lưu ý: lần upload đầu tiên trên production sau khi deploy sẽ chạy 1 lần bootstrap `SCAN reminder:img_index:*`.
- **Việc bạn cần thử tay:**
  1. Upload 1 ảnh nhắc nhở bình thường → kiểm tra Redis key `reminder:img:global_bytes` được tạo và tăng đúng.
  2. Xóa ảnh đó → kiểm tra `reminder:img:global_bytes` giảm về đúng giá trị cũ.
  3. (Tùy chọn trên staging) Tạm set `reminder:img:global_bytes` = `52428800` → upload qua Dashboard phải nhận lỗi HTTP `507` và ảnh cũ còn nguyên.

---

## H-02 — SSE `/api/system/logs/stream` rò timer & giới hạn stream — **ĐÃ SỬA**

- **Kiểm tra trước khi sửa:**
  - `src/routes/systemRoutes.js`: Handler `/api/system/logs/stream` thêm `res` vào `activeSseResponses`, nhưng chỉ đăng ký `req.on('close', cleanupStream)` **sau** `await import('../bot/logging.js')` và `await getLiveLogs(redis)`. Nếu client ngắt kết nối sớm trong lúc chờ Redis, `cleanupStream` không bao giờ chạy → rò `activeSseResponses`, `subscribeLiveLogs` listener, `sseHeartbeatTimer` và `pollTimer` (`lrange` mỗi `5s`).
  - Không có giới hạn số stream SSE đồng thời theo user hay toàn server.
- **Test đã thêm:** `tests/fixH02SseLeakAndCaps.test.js` (3 test cases).
- **Output TRƯỚC khi sửa:** FAIL 3/3:
  - Client ngắt kết nối khi `redis.lrange` đang treo → sau khi `lrange` resolve, `activeSseResponses.size` vẫn là `1` (thay vì `0`).
  - Mở stream thứ 4 cùng 1 Admin → HTTP `200` (thay vì `429 SSE_USER_LIMIT`).
  - Mở stream thứ 6 toàn server → HTTP `200` (thay vì `429 SSE_SERVER_LIMIT`).
- **Thay đổi tối thiểu:**
  - `src/server.js`: Thêm `activeSseByUser = new Map()`, gắn `app.locals._activeSseByUser`, dọn trong `stopBackgroundTasks()`, truyền vào `registerSystemRoutes`.
  - `src/routes/systemRoutes.js`:
    - Export `MAX_SSE_STREAMS_GLOBAL = 5`, `MAX_SSE_STREAMS_PER_USER = 3`.
    - Kiểm tra giới hạn global (`5`) và per-user (`3`) **trước** `res.setHeader` và **trước** mọi `await` → trả HTTP `429` với code `SSE_SERVER_LIMIT` / `SSE_USER_LIMIT`.
    - Gọi `res.flushHeaders?.()`, đăng ký `req.on('close', cleanupStream)` và `res.on('close', cleanupStream)` **trước** `await import(...)` / `await getLiveLogs(redis)`.
    - Guard idempotent `if (closed) return; closed = true;` trong `cleanupStream`; xóa cả key trong `activeSseByUser` khi set của user rỗng.
    - Kiểm tra `closed || res.writableEnded || res.destroyed` ngay sau mỗi `await`, trong `emitLog`, và trong cả 2 timer (`sseHeartbeatTimer`, `pollTimer`).
- **Output SAU khi sửa:**
  - `pnpm check`: PASS (`Syntax check passed for 92 files.`)
  - `pnpm lint`: PASS (0 warnings)
  - `pnpm exec vitest run --reporter=dot`: PASS (`58 passed (58)`, `606 passed (606)`, 5.83s)
- **Rủi ro hồi quy:** Thấp — mọi client SSE hợp lệ (`<= 3` tab/user, `<= 5` toàn server) hoạt động như cũ; `fullApiExhaustive.test.js` vẫn pass.
- **Việc bạn cần thử tay:**
  1. Mở 3 tab Live Console trên Dashboard cùng 1 tài khoản Bot Admin → cả 3 stream hoạt động; mở tab thứ 4 → nhận lỗi `429 SSE_USER_LIMIT`.
  2. Đóng 1 tab rồi mở lại → kết nối được bình thường.
  3. (Tùy chọn) Mở Live Console rồi đóng tab ngay khi mạng chậm → kiểm tra log không còn poll `/api/system/logs` nền thừa.

---

## H-06 — Giới hạn playlist (50) / queue (200) & `redirect: 'manual'` Lavalink — **ĐÃ SỬA**

- **Kiểm tra trước khi sửa:**
  - `src/bot/commands/handlers/music.js`: Vòng `for (const track of playlistTracks) await player.queue.add(track)` không giới hạn số bài mỗi playlist và không giới hạn kích thước queue; không báo cho người dùng.
  - `src/bot/music/lavalink.js`: Cả 3 lời gọi `fetchImpl` trong `probeLavalinkNode` (`/v4/info`, `ytsearch`, `scsearch`) và lời gọi trong `discoverPublicLavalinkNodes` đều không có `redirect: 'manual'` (mặc định `follow` có thể bỏ qua bước kiểm tra DNS/IP công khai khi gặp `302`).
- **Test đã thêm:** `tests/fixH06LavalinkAndMusic.test.js` (5 test cases).
- **Output TRƯỚC khi sửa:** FAIL 5/5:
  - `MAX_PLAYLIST_TRACKS` và `MAX_QUEUE_TRACKS` là `undefined`.
  - Playlist `80` bài thêm đủ `80` bài (mong đợi `50`).
  - Queue `180` + playlist `40` bài thêm đủ `40` bài (mong đợi `20`).
  - `probeLavalinkNode` truyền `redirect: undefined` (mong đợi `'manual'`).
  - `discoverPublicLavalinkNodes` truyền `redirect: undefined` (mong đợi `'manual'`).
- **Thay đổi tối thiểu:**
  - `src/bot/commands/handlers/music.js`:
    - Export `MAX_PLAYLIST_TRACKS = 50` và `MAX_QUEUE_TRACKS = 200`.
    - Kiểm tra `remainingSlots = Math.max(0, MAX_QUEUE_TRACKS - currentQueueSize)`; khi đầy (`<= 0`) từ chối rõ ràng (`Hàng chờ đã đạt giới hạn tối đa 200 bài.`).
    - Cắt playlist theo `Math.min(totalPlaylistTracks, MAX_PLAYLIST_TRACKS, remainingSlots)`; khi bị cắt, hiển thị rõ tỷ lệ `(added/total)` trên tiêu đề embed và cảnh báo ở footer (ghép cùng cảnh báo fallback SoundCloud nếu có).
  - `src/bot/music/lavalink.js`:
    - `probeLavalinkNode`: Thêm `redirect: 'manual'` trên cả 3 `fetchImpl` và từ chối mọi response `3xx`.
    - Thêm `fetchDirectoryWithSafeRedirects(initialUrl, fetchImpl, dnsLookupImpl, maxHops = 2)` cho `discoverPublicLavalinkNodes`: luôn truyền `redirect: 'manual'`; nếu gặp redirect `3xx` từ URL thư mục node, **chỉ** cho phép tối đa `2` hop `https://` sau khi kiểm tra host bằng `isSafePublicLavalinkHost` và DNS công khai (`resolveAndValidatePublicHost`). Chặn tuyệt đối `http://`, loopback, metadata IP `169.254.169.254`, và vòng lặp redirect; giữ tương thích với mock cũ không có `headers`.
    - Nhận tùy chọn `dnsLookupImpl` trong `discoverPublicLavalinkNodes` và truyền xuống helper + `probeLavalinkNode`.
- **Output SAU khi sửa:**
  - `pnpm check`: PASS (`Syntax check passed for 92 files.`)
  - `pnpm lint`: PASS (0 warnings)
  - `pnpm exec vitest run --reporter=dot`: PASS (`59 passed (59)`, `611 passed (611)`, 6.46s)
- **Rủi ro hồi quy:** Thấp — playlist `<= 50` và queue `< 200` không đổi giao diện/hành vi; URL thư mục node (`ajieblogs`, `pages.dev`) nếu có redirect HTTPS CDN hợp lệ vẫn hoạt động nhờ tối đa 2 hop được kiểm tra DNS.
- **Việc bạn cần thử tay:**
  1. Phát 1 playlist YouTube/SoundCloud > 50 bài → xác nhận bot chỉ thêm `50` bài và có thông báo cắt `(50/N bài)`.
  2. Thử thêm nhạc khi queue đạt `200` bài → bot từ chối với thông báo giới hạn `200` bài.
  3. Kiểm tra bot tự tìm node Lavalink công khai khi khởi động (nếu dùng chế độ auto-discovery).

---

## H-01 — Đo quota Upstash Redis bằng mock & đề xuất giảm — **CHỜ DUYỆT**

- **Chưa sửa code production.** Chỉ thêm bài đo mock `tests/fixH01QuotaMeasurement.test.js` đếm từng lệnh Redis **kể cả từng lệnh con bên trong `pipeline([...])`**.
- **Chu kỳ thực tế xác nhận từ source code:**
  - `eventQueueWorker` idle poll (`src/bot/eventQueueWorker.js:280`): `15s` (`172,800` lần/30 ngày).
  - `reminderWorker` `reminderTick` (`src/bot/reminderWorker.js:1578`): `60s` (`43,200` lần/30 ngày).
  - Bot `heartbeat` (`src/bot.js:978`) & Dashboard `heartbeat` (`src/server.js:780`): `300s` (`8,640` lần/30 ngày).
  - `countersEngine` (`src/bot/services/countersEngine.js:750`) & `writeGuildCache` (`src/bot/guildCache.js:16`): `30m` (`1,440` lần/30 ngày/guild).
  - `gameRecovery` (`src/bot.js:353`): `15m` (`2,880` lần/30 ngày).
  - `economyGC` (`src/bot.js:111`): `60m` (`720` lần/30 ngày).
  - SSE `getLiveLogs` poll (`src/routes/systemRoutes.js`): `5s` (`720` lần/giờ/tab mở).

### Số đo thực tế bằng mock (`tests/fixH01QuotaMeasurement.test.js`)

| Thao tác | Số lệnh đo được | Chi tiết lệnh |
| --- | ---: | --- |
| `eventQueueWorker` idle poll (15s) | **1** | `LPOP`×1 |
| `reminderTick` (0 due, 10 guilds, 60s) | **2** | `GET`×1 (`config:_index`, TTL 5s), `MGET`×1 |
| `reminderTick` (0 due, 100 guilds, 60s) | **2** | `GET`×1 (`config:_index`, TTL 5s), `MGET`×1 |
| Bot `heartbeat` (300s) | **3** | `SET`×2, `MGET`×1 |
| Dashboard `heartbeat` (300s) | **1** | `SET`×1 |
| `countersEngine` (1 counter, unchanged, 30m) | **1** | `GET`×1 (cooldown); thực tế +1 `GET` config (`fresh: true`) = ~2 |
| `gameRecovery` (`purgeStaleGameSessions`, rỗng, 15m) | **3** | `SCAN`×3 |
| `economyGC` (`runEconomyOpsGarbageCollection`, rỗng, 60m) | **1** | `SCAN`×1 |
| `writeGuildCache` (100 members, 30m) | **7** | `SET`×3, `SREM`×1, `GET`×1, `DEL`×1, `INCR`×1 |
| `writeGuildCache` (1,000 members, 2 chunks, 30m) | **8** | `SET`×4, `SREM`×1, `GET`×1, `DEL`×1, `INCR`×1 |
| `recordTelemetryEvent` (gồm `pushLiveLog` async) | **15** | `HINCRBY`×5, `EXPIRE`×6, `INCR`×1, `SADD`×1, `LPUSH`×1, `LTRIM`×1 |
| `pushLiveLog` standalone | **3** | `LPUSH`×1, `LTRIM`×1, `EXPIRE`×1 |
| `adjustBalance` | **5** | `GET`×3, `SADD`×1, `EVAL`×1 |
| `transferBalance` | **7** | `GET`×5, `SADD`×1, `EVAL`×1 |
| `fetchAnalytics` (`7d`) | **29** | `HGETALL`×15, `SCARD`×14 |
| `fetchAnalytics` (`90d`) | **361** | `HGETALL`×181, `SCARD`×180 |
| `getLiveLogs` (SSE poll, 5s) | **1** | `LRANGE`×1 |

### Bảng quota 30 ngày tính từ số đo (so với Upstash Free Tier: **500,000 lệnh/tháng**)

**Giả định Baseline:** `10 guilds`, `<50 users/ngày` (`150` lệnh Discord/ngày = `4,500`/tháng, 30% là economy), `2` lượt xem Dashboard Analytics `7d`/ngày (`60`/tháng), `30 phút`/ngày mở Live Console SSE (`15h`/tháng), `100` members/guild.
**Giả định 10×:** `100 guilds`, `500 users/ngày` (`1,500` lệnh Discord/ngày = `45,000`/tháng, 30% là economy), `250` lượt `7d` + `50` lượt `90d`/tháng, `2 giờ`/ngày SSE (`60h`/tháng), `1,000` members/guild.

| Nguồn | Baseline (lệnh/30 ngày) | 10× (lệnh/30 ngày) |
| --- | ---: | ---: |
| `eventQueueWorker` (idle 15s) | 172,800 | 172,800 |
| `reminderWorker` (`reminderTick`, 60s, 0 due) | 86,400 | 86,400 |
| Bot `heartbeat` (300s) | 25,920 | 25,920 |
| Dashboard `heartbeat` (300s) | 8,640 | 8,640 |
| `countersEngine` (30m, 1 counter/guild; *+1 GET config*) | 14,400 *(~28,800)* | 144,000 *(~288,000)* |
| `gameRecovery` (15m, rỗng) | 8,640 | 8,640 |
| `economyGC` (60m, rỗng) | 720 | 720 |
| `writeGuildCache` (30m) | 100,800 | 1,152,000 |
| `recordTelemetryEvent` (gồm `pushLiveLog`) | 67,500 | 675,000 |
| `adjustBalance` / `transferBalance` (tb 6 lệnh) | 8,100 | 81,000 |
| `fetchAnalytics` | 1,740 | 25,300 |
| `getLiveLogs` (SSE 5s) | 10,800 | 43,200 |
| **TỔNG** | **506,460** *(~520,860)* | **2,423,620** *(~2,567,620)* |

> Lưu ý: Ở cả Baseline, nếu đếm đủ lệnh con trong `pipeline(...)`, hệ thống đã chạm **101%–104%** Free Tier `500,000` lệnh/tháng. `gameRecovery` và `economyGC` được đo khi Redis rỗng — khi có session/key thực tế con số sẽ cao hơn.

### Đề xuất giảm quota (chờ duyệt trước khi sửa code production)

| Phương án | Thay đổi | Ước tính tiết kiệm/tháng (Baseline / 10×) | Đánh đổi |
| --- | --- | --- | --- |
| **A. `eventQueueWorker` backoff** | Khi idle kéo dài, giãn `LPOP` từ `15s` → `60s` (giữ `2s` trong burst `30s`) | **−129,600 / −129,600** | Lệnh từ Dashboard sang Bot khi idle trễ tối đa `60s` (thay vì `15s`) |
| **B. `writeGuildCache` thưa hơn** | Giãn chu kỳ refresh nền từ `30m` → `4h` (vẫn cập nhật khi có nút Refresh/event) | **−88,200 / −1,008,000** | Cache member/channel/role nền có thể cũ tối đa `4h` (thay vì `30m`) |
| **C. Gom `recordTelemetryEvent` & tách `pushLiveLog`** | Bỏ gọi `pushLiveLog` ở mỗi lệnh; gom telemetry in-memory flush mỗi `60s` (và giảm `EXPIRE` lặp lại) | **−~60,000 / −~600,000** | Analytics trễ tối đa `60s`; mất tối đa `60s` số liệu nếu process crash đột ngột; Live Console không hiện mọi lệnh thường |
| **D. Cache `config:_index` của `reminderWorker`** | Tăng TTL cache `config:_index` từ `5s` → `5m` (giữ tick `60s` hoặc giãn `120s` khi không có reminder sắp đến hạn) | **−34,560** (chỉ cache index) / **−64,800** (thêm tick 120s) | Cache index gần như không trễ reminder (bot nhận `invalidate_config`); giãn tick `120s` có thể trễ tối đa `60–120s` nếu tạo reminder sát giờ |
| **E. SSE `getLiveLogs` poll** | Giãn poll `5s` → `15s` (hoặc `30s`) | **−7,200 / −28,800** (`15s`) | Live Console ở split-mode cập nhật log từ Bot chậm hơn (`15–30s`) |
| **F. Cache `fetchAnalytics`** | Bật cache `cacheTtlMs = 300_000` (5 phút) mặc định cho route `/api/analytics` | Giảm mạnh lượt lặp `90d` (361 lệnh/lần) | Số liệu Dashboard Analytics có thể trễ tối đa `5 phút` |

*(Gộp **A + B + C + D (chỉ cache index)** sẽ đưa Baseline từ **506,460** xuống còn **~194,000 lệnh/tháng** ≈ **39%** Free Tier.)*

- **Trạng thái trước khi duyệt:** **`CHỜ DUYỆT`** → Người dùng đã duyệt triển khai **toàn bộ 7 phương án (A, B, C, D1, D2, E, F)**.

### Sau khi triển khai phương án A–F (đã được duyệt) — **ĐÃ SỬA**

- **Test đã thêm:** `tests/fixH01QuotaOptimizations.test.js` (7 test cases).
- **Output TRƯỚC khi sửa:** FAIL 7/7 (chưa export hằng số mới, `GUILD_CACHE_REFRESH_MS` = 30m, `StateStore` chưa gom batch telemetry & còn gọi `pushLiveLog`, `ConfigStore` cache index 5s, `reminderWorker` chạy mỗi 60s cả khi idle, SSE poll 5s, `fetchAnalytics` default 60s/180s).
- **Đồng bộ test cũ:** `tests/gatewayCacheRecovery.test.js:240` trước đó hardcode `2700` → đổi sang import hằng số `GUILD_CACHE_TTL_S` (`18000` = `5h`, giữ nguyên assertion exact-TTL) để khớp với Phương án B đã duyệt (chu kỳ refresh `4h`, TTL `5h`).
- **Thay đổi tối thiểu (9 file source):**
  - `src/bot/eventQueueWorker.js` (**A**): Export & nâng `EVENT_QUEUE_SLOW_POLL_MS = 60_000` (giữ `EVENT_QUEUE_FAST_POLL_MS = 2_000` trong burst 30s); gọi lazy `notifyReminderScheduleChanged()` khi `configStore.invalidate` chạy.
  - `src/bot/guildCache.js` & `src/server.js` (**B**): Nâng `GUILD_CACHE_REFRESH_MS` `30m → 4h`, `GUILD_CACHE_TTL_S` `2700s → 18000s (5h)`; `src/server.js` import trực tiếp `GUILD_CACHE_TTL_S` từ `guildCache.js`.
  - `src/stateStore.js` & `src/bot.js` (**C**): Export `DEFAULT_TELEMETRY_FLUSH_INTERVAL_MS = 60_000`; bỏ gọi `pushLiveLog` khỏi mỗi lệnh `recordTelemetryEvent`; gom bộ đếm trong bộ nhớ và flush 1 `pipeline` mỗi `60s` (`INCRBY`/`HINCRBY`/`SADD`, tự flush khi `>= 200` bucket hoặc khi shutdown qua `stopTelemetryFlusher`); bỏ `EXPIRE` lặp lại cho key đã gắn TTL (bounded `5,000` keys). Trong `NODE_ENV === 'test'`, mặc định flush ngay (`0ms`) nếu không truyền `telemetryFlushIntervalMs` để giữ tương thích test cũ.
  - `src/configStore.js` (**D1**): Export `CONFIG_INDEX_CACHE_TTL_MS = 5 * 60_000` (`5m`), thay ngưỡng `5000` ms trong `listGuildIds`.
  - `src/bot/reminderWorker.js` (**D2**): Export `REMINDER_IDLE_BACKOFF_WINDOW_MS = 10 * 60_000` và `notifyReminderScheduleChanged()`; bỏ qua 1 chu kỳ `60s` xen kẽ (`→ 120s`) khi 0 reminder đến hạn trong `10m` tới (giữ nguyên handle `setInterval(..., 60_000)` đơn nhất và idempotent).
  - `src/routes/systemRoutes.js` (**E**): Export `SSE_LOGS_POLL_INTERVAL_MS = 15_000`, thay `5000` ms trong `pollTimer`.
  - `src/routes/analyticsRoutes.js` (**F**): Export `ANALYTICS_DEFAULT_CACHE_TTL_MS = 300_000` (`5m`), áp dụng làm TTL mặc định khi `NODE_ENV !== 'test'`.

### So sánh quota 30 ngày TRƯỚC vs SAU khi tối ưu

| Nguồn | Baseline (Trước → Sau) | 10× (Trước → Sau) |
| --- | ---: | ---: |
| `eventQueueWorker` (idle 15s → 60s) | 172,800 → **43,200** | 172,800 → **43,200** |
| `reminderWorker` (5m index + 120s idle backoff) | 86,400 → **~30,240** | 86,400 → **~30,240** |
| `writeGuildCache` (30m → 4h) | 100,800 → **12,600** | 1,152,000 → **144,000** |
| `recordTelemetryEvent` (batch 60s, tách `pushLiveLog`, bỏ `EXPIRE` lặp) | 67,500 → **~6,000** | 675,000 → **~50,000** |
| `getLiveLogs` SSE (5s → 15s) | 10,800 → **3,600** | 43,200 → **14,400** |
| `fetchAnalytics` (cache 5m) | 1,740 → **~870** | 25,300 → **~10,000** |
| Các nguồn giữ nguyên (heartbeat, counters, GC, economy) | 66,420 → **66,420** | 268,920 → **268,920** |
| **TỔNG ƯỚC TÍNH / 30 NGÀY** | **506,460 → ~162,930** *(~33% Free Tier 500k, −68%)* | **2,423,620 → ~560,760** *(−77%)* |

- **Output SAU khi sửa:**
  - `pnpm check`: PASS (`Syntax check passed for 92 files.`)
  - `pnpm lint`: PASS (0 warnings)
  - `pnpm exec vitest run --reporter=dot` (chế độ mặc định, sau khi sửa nguyên nhân gốc trong `tests/wave3Scalability.test.js`): PASS (`63 passed (63)`, `628 passed (628)`, `6.34s` & `6.30s` 2 lần liên tiếp)
- **Rủi ro hồi quy:** Thấp–trung bình theo đúng đánh đổi đã duyệt (IPC khi idle trễ tối đa `60s`, cache guild nền cập nhật `4h`, telemetry/analytics trễ `60s`/`5m` và có thể mất tối đa `60s` số liệu nếu process crash đột ngột, Live Console split-mode trễ tối đa `15s`).
- **Việc bạn cần thử tay:**
  1. Đổi cấu hình bất kỳ trên Dashboard (ví dụ prefix hoặc reminder) → kiểm tra bot vẫn nhận cập nhật và tạo reminder sát giờ (`< 5 phút`) vẫn bắn đúng giờ.
  2. Chạy vài lệnh Discord → kiểm tra số liệu Analytics xuất hiện sau `~60s` và `pushLiveLog` không còn ghi spam mỗi lệnh.
  3. Theo dõi biểu đồ Upstash Command Usage trên Upstash Console sau 24h deploy để xác nhận mức giảm thực tế (~68% ở Baseline).

---

## Bổ sung sau review (`fix/audit-high`)

| Commit | Nội dung | Kiểm chứng |
| --- | --- | --- |
| `178c0e6` | Chặn ping role không `mentionable` trong `/remind create` khi thiếu quyền `MentionEveryone`/`Administrator` (fail-closed nếu thiếu trường `mentionable`); `reminderWorker` lọc bỏ `guild.id` khỏi `reminder.roleIds` | `tests/fixH04RemindRoleMentionable.test.js` (FAIL Cases B/C/F trước khi sửa → PASS 6/6) |
| `f3a91c6` | Thêm test cấu hình production thật (`NODE_ENV=production`, không override env/option) cho batch telemetry `60s` (gồm flush shutdown, bỏ `pushLiveLog`, bỏ `EXPIRE` lặp) và cache analytics `5m` (cả `fetchAnalytics` lẫn `GET /api/analytics`) | `tests/fixH01ProductionConfig.test.js` (PASS 3/3) |
| `5b1e052` | Sửa nguyên nhân gốc timeout `5000ms` của `tests/wave3Scalability.test.js:318`: cô lập và khôi phục `UPSTASH_EMAIL`/`UPSTASH_API_KEY`/`UPTIMEROBOT_API_KEY` (Vitest nạp `.env` khiến `GET /api/status` gọi HTTP thật ra ngoài) + `server.closeAllConnections?.()` | Test giảm `5020ms → 38ms`; `pnpm exec vitest run --reporter=dot` mặc định pass 2 lần liên tiếp (`63/63`, `628/628`, `~6.3s`) |
