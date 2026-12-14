# Real Redis / Upstash Staging Integration Runbook

This guide documents how to run **unified real Redis / Upstash staging integration verification** across the full Staging Release Gate:

| Module | What `scripts/staging-redis-integration.mjs` Verifies Against Real Redis |
| --- | --- |
| **AUD-10 Economy** | All 11 Lua scripts (`DEBIT`, `ADJUST`, `SET`, `CLAIM_DAILY`, `GAME_DEBIT_TX`, `ACTIVATE_SESSION`, `IN_GAME_WAGER`, `GAME_REFUND`, `REFUND_TX`, `PRUNE_COMPLETED_ECON_OPS`, `TRANSFER` MSET), balance conservation, Schema v1/v2→v3 migration, reverse rollback, duplicate opId idempotency, ambiguous post-EVAL timeout recovery, WRONGTYPE rejection, secondary index rebuild, GC & latency metrics. |
| **AUD-12 Reminder** | Two **independent OS child processes** racing on the same due reminder (`ACQUIRE_LEASE_LUA` → total sends === 1), stale fencing token rejection (`FENCING_TOKEN_MISMATCH`), Delivery Oracle ambiguous timeout reconciliation (0 duplicate sends), and crash-after-commit restart recovery. |
| **AUD-14 ConfigStore & API** | Real Express `createServer()` backed by staging Redis: `PUT /api/config` required OCC (`428 VERSION_REQUIRED`, `409 CONFIG_VERSION_CONFLICT`, `409 REMINDER_VERSION_CONFLICT`), per-reminder CRUD (`POST` 201, `PATCH` 428/409/200), `DELETE` OCC (`428 VERSION_REQUIRED`, `409 REMINDER_VERSION_CONFLICT`, `200`, `404` retry), and partial-save recovery via `executeConfigSavePlan` (cross-process `409` → retry creates 0 duplicate reminders). |
| **Split Mode (2 Processes)** | Independent OS child processes sharing staging Redis: Economy `DRAINING` fence & outdated writer version rejection, recovery allowed during `DRAINING`, new guild discovery via `config:_index` (`listGuildIds({ fresh: true })`), cross-process `CONFIG_ENCRYPTION_KEY` secret decryption, and immediate fresh reads on Bot reminder advancement. |
| **Authorization & Security** | Unauthenticated rejection (`401`/`403`), missing CSRF rejection (`403`), guild RBAC enforcement (`403` for non-admin), cross-guild isolation (`403`), secret hiding on `GET /api/config`, and real Redis Lua rate limiting (`429` + `Retry-After`). |
| **Audit Logging** | Actor (`userId`, `user`), `guildId`, `action`, `details.fields`, recursive secret redaction, 0 false logs on failed Redis config writes, and explicit **`best-effort`** failure observability (`auditLogMetrics`). |

> **Never point this harness at Production Redis.**
> The harness is strictly **fail-closed** — it NEVER falls back to mocks or `UPSTASH_REDIS_REST_URL`:
> - **Exit code `2`**: Missing `STAGING_UPSTASH_REDIS_REST_URL`, `STAGING_UPSTASH_REDIS_REST_TOKEN`, or `STAGING_INTEGRATION_ALLOW_WRITE=true`.
> - **Exit code `3`**: Safety abort — staging URL matches `UPSTASH_REDIS_REST_URL`, staging token matches `UPSTASH_REDIS_REST_TOKEN`, invalid URL scheme, or `NODE_ENV=production`.
> - **Exit code `1`**: One or more release gate checks failed.
> - **Exit code `0`**: All Staging Release Gate checks passed and disposable test namespace cleaned cleanly.

---

## 1. Required Environment Variables

| Variable | Required | Description |
| --- | --- | --- |
| `STAGING_UPSTASH_REDIS_REST_URL` | **Yes** | Dedicated staging Upstash REST URL (or local SRH proxy URL backed by Redis 7) |
| `STAGING_UPSTASH_REDIS_REST_TOKEN` | **Yes** | Dedicated staging Upstash REST token |
| `STAGING_INTEGRATION_ALLOW_WRITE` | **Yes** | Must be literally `"true"` to explicitly confirm writes to the staging DB |
| `STAGING_CONFIG_ENCRYPTION_KEY` | Optional | Shared secret used in the Split-Mode Bot/Dashboard config encryption test (random staging key generated if omitted) |
| `STAGING_REPORT_PATH` | Optional | Output path for the structured JSON report (e.g. `./staging-report.json`) |

---

## 2. Running Against Upstash Staging

### Windows PowerShell 5.1
```powershell
$env:STAGING_UPSTASH_REDIS_REST_URL = "https://<your-staging-db>.upstash.io"
$env:STAGING_UPSTASH_REDIS_REST_TOKEN = "<your-staging-rest-token>"
$env:STAGING_INTEGRATION_ALLOW_WRITE = "true"
$env:STAGING_REPORT_PATH = "./staging-report.json"

node scripts/staging-redis-integration.mjs
```

### Bash / Linux / macOS
```bash
STAGING_UPSTASH_REDIS_REST_URL="https://<your-staging-db>.upstash.io" \
STAGING_UPSTASH_REDIS_REST_TOKEN="<your-staging-rest-token>" \
STAGING_INTEGRATION_ALLOW_WRITE="true" \
STAGING_REPORT_PATH="./staging-report.json" \
node scripts/staging-redis-integration.mjs
```

---

## 3. Running Locally with Docker Redis + OOM Testing (`maxmemory` / `noeviction`)

Upstash managed databases should **not** be forced into OOM. To test against a real Redis 7 engine locally (including OOM behavior under `maxmemory` / `noeviction`), start a disposable Redis 7 container plus an Upstash-compatible REST proxy (`serverless-redis-http`):

```bash
docker network create redis-stg-net

docker run -d --name redis-stg --network redis-stg-net \
  redis:7-alpine redis-server --maxmemory 32mb --maxmemory-policy noeviction

docker run -d --name srh-stg --network redis-stg-net -p 8079:80 \
  -e SRH_MODE=env \
  -e SRH_TOKEN=local-staging-token \
  -e SRH_CONNECTION_STRING="redis://redis-stg:6379" \
  hiett/serverless-redis-http:latest
```

Then run:
```powershell
$env:STAGING_UPSTASH_REDIS_REST_URL = "http://localhost:8079"
$env:STAGING_UPSTASH_REDIS_REST_TOKEN = "local-staging-token"
$env:STAGING_INTEGRATION_ALLOW_WRITE = "true"
$env:STAGING_REPORT_PATH = "./staging-report.json"
node scripts/staging-redis-integration.mjs
```

---

## 4. Namespace Isolation & Cleanup Guarantees

- Every Economy test guild uses a unique `runId` prefix (`stg_<ts>_<rand>_*`).
- Every Reminder, ConfigStore, API, Auth, and Split-Mode test guild uses synthetic 19-digit Discord snowflakes (`990...`) and synthetic user/session IDs generated per run.
- Cleanup deletes **only** keys matching this run's synthetic guild IDs, reminder IDs, session/auth/rate-limit user IDs, and removes **only** this run's synthetic guild IDs from `config:_index` and `event_queue`.
- Pre-existing keys and pre-existing guild IDs in `config:_index` are verified untouched after cleanup; `economy:schema_state` and `economy:gc_cursor` are restored to their pre-run values.

---

## 5. Known External Boundaries (Explicitly Documented in Report)

1. **Discord Delivery Oracle (`AUD-12`):** Discord REST API does not provide idempotency keys or 2PC with Redis. The Delivery Oracle scans the last 100–200 channel messages for the hidden footprint `\u200B[rid:<id>:<ms>]\u200B`. If >200 new messages arrive in a channel between an ambiguous client timeout and reconciliation, strict exactly-once delivery cannot be guaranteed externally.
2. **Audit Logging (`AUD-14`):** Audit logging operates with explicit **`best-effort` (non-transactional)** semantics. Config mutations succeed independently of Redis `LPUSH` audit log errors, and failures are surfaced via `app.locals.auditLogMetrics` and structured `[audit-log] WRITE_FAILED` logs.

---

## 6. Verifying Reverse Migration Using the Previous Application Binary

To prove that the **actual previous application release** reads rolled-back balances, leaderboard, daily reward timestamps, and transfers correctly:

1. Create a disposable worktree at the pre-migration commit:
   ```bash
   git worktree add ../discord-bot-prev <previous-release-commit>
   ```
2. Run forward migration + live trades on the new codebase, then execute `rollbackEconomyMigrationToLegacy(guildId, { targetSchema: 'both' })` on staging Redis.
3. Point `../discord-bot-prev` at the **same staging Redis** and execute:
   - `stateStore.getBalance(guildId, userId)` for active & inactive users
   - `stateStore.getEconomyLeaderboard(guildId, 'silver', 10)`
   - `stateStore.claimDaily(...)` (confirming `lastDailyDay` / `lastDailyAt` preserved)
   - `stateStore.transferBalance(...)`
4. Verify exact per-user balances and remove the temporary worktree:
   ```bash
   git worktree remove ../discord-bot-prev
   ```

---

## 7. Split-Mode Production Cutover & Closed Beta Release Gate

### Cutover Checklist
Because older Bot/Dashboard binaries do **not** read `economy:schema_state`:
1. **Stop/scale to 0** both legacy `discord-bot` and `discord-dashboard` services; wait for in-flight jobs to drain.
2. **Snapshot** Upstash Redis before cutover.
3. **Deploy new release** `discord-dashboard` and `discord-bot` with matching `CONFIG_ENCRYPTION_KEY`.
4. **Migrate & validate** using `getEconomyStorageMetrics()` (`pendingLegacyBlobs === 0`, `pendingLegacyUsers === 0`, spot-check user balances & `rebuildEconomyMemberIndex`).
5. **Set active schema state** (`{ version: 3, state: 'ACTIVE', minWriterVersion: 3 }`) and resume normal traffic.

### Staging Release Gate Acceptance Criteria (All Required Before Closed Beta)
- [ ] `economyBalancesConservedAndMigrated`: Economy balances conserved across Lua tx, transfer, migration & rollback.
- [ ] `reminderMultiProcessLeaseFencingAndOracle`: Reminder lease across 2 OS processes, stale fencing rejected, Oracle & restart recovery verified.
- [ ] `configOccPerReminderCrudAndPartialSaveRecovery`: `428`/`409` OCC on PUT/PATCH/DELETE and zero-duplicate partial-save recovery.
- [ ] `splitModeTwoIndependentProcesses`: Bot & Dashboard separate processes sync `config:_index`, encrypted secrets, reminders & schema fencing.
- [ ] `authorizationCsrfAndSecretEncryption`: Auth, CSRF, guild RBAC, cross-guild isolation & real Redis `429` rate limit enforced.
- [ ] `auditLogRedactionAndBestEffortMetrics`: Actor/guild/action/redaction verified; 0 false logs on failed write; best-effort failure metric observable.
- [ ] `namespaceIsolatedCleanup`: Cleanup removes only disposable test namespace keys without modifying pre-existing data.
