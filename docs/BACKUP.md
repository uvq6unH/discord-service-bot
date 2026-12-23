# Backup & Recovery

> Redis là single source of truth. Mất Redis = mất toàn bộ config và state.  
> Tài liệu này ghi rõ những gì có thể mất, cách backup, và cách phục hồi.

---

## Dữ liệu nào quan trọng

| Dữ liệu | Redis key pattern | Mất thì sao |
|---------|------------------|-------------|
| Guild config | `config:guild:{id}`, `config:secrets:{id}` | Bot dùng default config — prefix, commands, welcome, per-guild encrypted Riot/TFT keys reset |
| Economy | `{guild:{id}}:economy:{userId}` | Mất số dư silver/gold/diamond và idempotency ledger `_ops` của người dùng |
| Game Tx / Sessions | `{guild:{id}}:game_tx:*`, `{guild:{id}}:game:*` | Mất trạng thái ván chơi & transaction đang treo khi chưa settled |
| Levels / XP | `{guild:{id}}:levels:{userId}`, `{guild:{id}}:levels:_members`, `{guild:{id}}:levels:_zset`, `{guild:{id}}:levels:_zset_ready` | Mất level, XP tích lũy và index leaderboard |
| Warnings | `{guild:{id}}:warnings:{userId}` | Mất lịch sử cảnh cáo |
| Tickets | `{guild:{id}}:tickets:nextNumber` | Bộ đếm số ticket reset |
| Riot / TFT accounts | `{guild:{id}}:lolAccount:{userId}`, `{guild:{id}}:tftAccount:{userId}` | Người dùng phải link lại |
| Bot-owned channels | `bot:owned_channels:{guildId}` | Mất danh sách kênh do Bot sở hữu (chống xóa nhầm) |
| Reminders images | `reminder:img:*`, `reminder:img_index:*` | Mất thư viện ảnh nhắc nhở |
| Quiz & Duolingo | `quiz:points:*`, `duolingo:*` | Mất điểm quiz và tiến độ học từ vựng |
| Audit logs | `guild:{id}:audit_logs` | Mất nhật ký quản trị gần đây |
| Sessions | `sess:{id}` | Người dùng bị logout — luôn loại trừ khỏi backup |
| Guild cache | `guild_cache:{id}` | Dashboard 503 tạm thời — bot tự rebuild khi restart |
| Stats counters | `stats:*` | Mất counters — không ảnh hưởng chức năng |
| Event queue | `event_queue`, `event_queue:dlq` | Mất jobs đang chờ (`sync_commands`, `invalidate_config`, counters, VoiceMaster) — cần trigger lại từ dashboard |

**Quan trọng nhất:** `config:guild:*`, `config:secrets:*`, `{guild:{id}}:economy:*`, `{guild:{id}}:levels:*`, `bot:owned_channels:*`, `reminder:img*`

---

## Upstash built-in protection

Upstash tự động có:
- **Replication:** Data được replicate trong cùng region
- **Daily backup** (Upstash Pro): snapshot tự động, giữ 7 ngày
- **Point-in-time restore** (Upstash Pro): khôi phục về bất kỳ thời điểm nào trong 7 ngày

Kiểm tra plan hiện tại tại [console.upstash.com](https://console.upstash.com) → Database → Settings.

> **Nếu đang dùng Upstash Free:** không có auto-backup. Phụ thuộc vào export thủ công bên dưới.

---

## Export thủ công (config per guild)

Dashboard đã cung cấp sẵn endpoint đọc cấu hình guild (để lưu snapshot JSON trước khi thay đổi):

```
GET /api/config?guildId={id}
→ trả về JSON config object hiện tại của guild (đã redact secret keys)
→ lưu thành file backup JSON
```

Cách thực hiện đơn giản nhất (trong browser hoặc DevTools):
1. Mở dashboard → chọn guild
2. Mở tab Network hoặc gọi `GET /api/config?guildId={id}` trong cùng phiên đăng nhập
3. Copy JSON phản hồi → lưu file backup (lưu ý thêm `"guildId": "{id}"` hoặc điền lại thủ công các secret bị redact nếu cần restore toàn phần)

Tần suất khuyến nghị: backup config trước mỗi lần thay đổi lớn.

---

## Export toàn bộ Redis (thủ công)

Khi cần snapshot toàn bộ database:

**Từ Upstash console:**
1. [console.upstash.com](https://console.upstash.com) → chọn database
2. Tab **Backup** (nếu có) → Export → Download `.rdb` hoặc JSON

**Bằng CLI Backup / Restore Scripts của repo (khuyến nghị):**
```bash
# Dry-run kiểm tra số key & dung lượng (dùng non-blocking SCAN, bảo toàn TYPE + TTL)
node scripts/backup-redis.mjs --dry-run

# Xuất snapshot JSON v2 vào backups/ (đã gitignore)
# Luôn loại trừ sess:*, oauth:state:*, auth:guilds:*, lock:*, rename_budget:* kể cả khi --all
pnpm backup:redis

# Tuỳ chọn giữ ciphertext của config:secrets:* (vẫn ở dạng v2 AES-256-GCM + AAD)
node scripts/backup-redis.mjs --out backups/pre-release.json --include-encrypted-secrets

# Khôi phục (dry-run trước, sau đó chạy thật)
pnpm restore:redis -- --in backups/pre-release.json --dry-run
pnpm restore:redis -- --in backups/pre-release.json --include-secrets
```

**Bằng script thủ công (REST / redis-cli):**
```bash
# List tất cả keys (cẩn thận với database lớn)
curl https://<UPSTASH_URL>/keys/* \
  -H "Authorization: Bearer <TOKEN>"

# Hoặc dùng redis-cli nếu có Upstash Redis Compatibility endpoint
redis-cli -u rediss://<user>:<password>@<host>:<port> --scan --pattern 'config:guild:*'
```

---

## Phục hồi khi mất dữ liệu

### Mất config guild

**Từ file backup JSON:**
```bash
curl -X PUT https://<dashboard-url>/api/config \
  -H "Content-Type: application/json" \
  -H "X-CSRF-Token: <token>" \
  -b "dsession=<session>" \
  -d '{ "guildId": "...", ...config... }'
```

Hoặc paste JSON vào dashboard config UI (nếu có import endpoint).

**Không có backup:** Bot sẽ dùng `defaultConfig` từ `src/configDefaults.js`. Admin phải cấu hình lại từ đầu qua dashboard.

### Mất economy / levels / warnings

Không có cách phục hồi tự động nếu không có backup — dữ liệu này chỉ tồn tại trong Redis.

Nếu đang dùng Upstash Pro với Point-in-Time Restore:
1. Console → Database → Backups → chọn snapshot trước thời điểm mất dữ liệu → Restore

### Mất toàn bộ Redis database

1. Tạo Upstash database mới (hoặc restore từ snapshot nếu có)
2. Cập nhật `UPSTASH_REDIS_REST_URL` và `UPSTASH_REDIS_REST_TOKEN` trên cả hai service
3. Restart cả hai service
4. Bot sẽ tự populate lại `guild_cache` khi `ClientReady`
5. Config và state phải restore từ backup file nếu có

---

## Phòng ngừa

| Hành động | Khi nào |
|-----------|---------|
| Nâng lên Upstash Pro | Khi bot có > 5 guild hoặc economy đang được dùng thực tế |
| Export config JSON | Trước mỗi lần thay đổi lớn (sửa command list, thay đổi cấu hình) |
| Test restore | Ít nhất một lần sau khi setup để biết quy trình hoạt động |
| Monitor Redis usage | Upstash console → Database → Metrics — đảm bảo không vượt quota |

---

## Những thứ KHÔNG cần backup

- `guild_cache:*` — bot tự rebuild khi restart
- `heartbeat:*` — ephemeral, ghi mỗi 300 s, TTL 600 s
- `stats:*` — counters, mất không ảnh hưởng chức năng
- `sess:*`, `oauth:state:*`, `auth:guilds:*` — tokens/sessions, người dùng tự login lại (bắt buộc loại trừ khỏi backup)
- `event_queue`, `event_queue:signal`, `event_queue:dlq` — jobs tạm thời
- `lock:*`, `{guild:*}:lock:*`, `reminder:claim:*`, `rename_budget:*` — distributed locks/leases & rate budgets, TTL ngắn, tự expire
