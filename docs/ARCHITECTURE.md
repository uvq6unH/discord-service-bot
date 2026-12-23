# Discord Service Bot — Architecture

> **Runtime:** Node.js ESM  
> **Deploy:** Render.com or PM2 on VPS  
> **Stack:** Discord.js · Express · Upstash Redis · React + Vite (dashboard)

---

## Table of Contents

1. [System Overview](#1-system-overview)
2. [Architecture Diagram](#2-architecture-diagram)
3. [Deploy Modes](#3-deploy-modes)
4. [Boot Flow](#4-boot-flow)
5. [Backend — src/](#5-backend--src)
6. [Frontend — dashboard/](#6-frontend--dashboard)
7. [Redis Key Scheme](#7-redis-key-scheme)
8. [Deployment](#8-deployment)
9. [Feature Data Flows](#9-feature-data-flows)
10. [Dependency Map](#10-dependency-map)

---

## 1. System Overview

Multi-feature Discord bot running on **Split Mode (2 independent processes)**:

```
src/index.bot.js    → Discord client process
src/index.server.js → Express dashboard process
Communication: Upstash Redis (shared state, config, sessions, event_queue IPC)
```

```
┌──────────────────────┐      Redis (Upstash)        ┌─────────────────────────┐
│   discord-bot        │ ◄───── shared state ──────► │   discord-dashboard     │
│   (index.bot.js)     │       configs               │   (index.server.js)     │
│                      │       sessions              │                         │
│  • Discord Gateway   │       event queues          │  • Express + OAuth2     │
│  • Slash commands    │       heartbeats            │  • REST API             │
│  • Music (Lavalink)  │       stats counters        │  • React SPA (Vite)     │
│  • Economy / Games   │                             │  • Guild config UI      │
│  • Riot / TFT API    │                             │                         │
└──────────────────────┘                             └─────────────────────────┘
```

**Design principles:**

- **Redis-first persistence:** All persistent state lives in Upstash Redis. Local JSON files (`data/configs.json`, `data/state.json`) are local-dev fallbacks only — never used in production.
- **Granular Redis keys:** Each subsystem uses its own namespaced key (e.g. `{guild:{id}}:economy:{userId}` with Redis hash-tag co-location for atomic Lua MSET transfers) to avoid contention on concurrent writes.
- **Distributed locking:** `withRedisLock()` in Redis mode, `asyncMutex` in single-process mode. Safe to scale horizontally.
- **Per-guild isolation:** All config and runtime state is keyed by `guildId`.
- **Decoupled Dashboard server:** `createServer({ configStore, stateStore, redis })` never imports or holds a Discord Client (`botClient`). Guild metadata and members are read from Redis `guild_cache` (returning `503` on cold cache miss), and Discord actions (`sync_commands`, counters, self-role panels, presence, esports test alerts) are dispatched via Redis `event_queue`.

---

## 2. Architecture Diagram

```
Discord API ◄──────────────────────────────────► Lavalink Server
     │ WebSocket (Gateway)        REST/WS         (Java, audio)
     │ REST (API calls)
     ▼
┌─────────────────────────────────────────────────────────────────────┐
│ src/index.bot.js  ← BOT ENTRY (Split Mode)                          │
│  • validateBotEnvironment()                                         │
│  • createUpstashFromEnv() → sharedRedis                             │
│  • new ConfigStore() + new StateStore()                             │
│  • createBot(configStore, stateStore, sharedRedis)                  │
│  • HTTP health server binds BEFORE login (Render port detection)    │
│  • loginWithRetry()                                                 │
└─────────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────────┐
│ src/index.server.js  ← DASHBOARD ENTRY (Split Mode)                 │
│  • validateServerEnvironment()                                      │
│  • createUpstashFromEnv() → sharedRedis                             │
│  • new ConfigStore() + new StateStore()                             │
│  • createServer({ configStore, stateStore, redis })                 │
│    → /api/guild-data, /api/members  read guild_cache from Redis     │
│    → /api/slash-sync, counters, presence push to event_queue        │
│  • app.listen(PORT)                                                 │
└─────────────────────────────────────────────────────────────────────┘
```

---

## 3. Split-Mode Runtime

### Why Split Mode?

- Music/gateway memory spikes or restarts stay isolated from the web dashboard.
- Dashboard deploys or restarts never disconnect the Discord gateway or voice players.
- Both services communicate exclusively through Upstash Redis (`guild_cache`, `heartbeat:*`, `stats:*`, `config:*`, `event_queue`).

### Route Behaviour (Split Mode)

| Route | Split-Mode behaviour |
|-------|----------------------|
| `GET /api/guild-data` | ✅ reads `guild_cache:{guildId}`; **503** only on cold cache miss |
| `GET /api/members` | ✅ reads `guild_cache:{guildId}:members`; **503** only on cold cache miss |
| `POST /api/slash-sync` | ✅ pushes `sync_commands` job to `event_queue` on Redis |
| `GET /api/guilds` | ✅ (OAuth + Redis `guild_cache` + `guild_lifecycle`) |
| `GET /api/config` | ✅ (Redis via ConfigStore) |
| `PUT /api/config` | ✅ (Redis + pushes counter/command jobs to `event_queue`) |
| `GET /api/state` | ✅ (StateStore directly via Redis) |
| `GET /api/status` | ✅ (reads `heartbeat:bot` + `heartbeat:dashboard` + stats counters) |

### Inter-process communication (Mode B)

No direct IPC. Everything flows through Redis:
```
Bot writes  → guild_cache, heartbeat:bot, stats:*
Bot reads   ← event_queue (LPOP every 2 s burst / 10 s idle + event_queue:signal)
Dashboard writes → event_queue, config:guild:*, config:secrets:*
Dashboard reads  ← guild_cache, heartbeat:*, stats:*, config:*
```

---

## 4. Boot Flow

### Bot process (`src/index.bot.js`)

```
1. sodium.ready
2. validateBotEnvironment()
3. createUpstashFromEnv() + ConfigStore + StateStore
4. createBot(configStore, stateStore, sharedRedis)
5. http.createServer().listen(PORT)    ← binds BEFORE login (Render port detection)
   └─ /health responds 200 immediately; bot tag populated after login
6. loginWithRetry()
   └─ up to 10 attempts, exponential backoff 5 s → 30 s, transient errors only

After ClientReady:
  ├─ initLavalink()
  ├─ purgeStaleGameSessions()
  ├─ syncGuildCommands() per guild
  ├─ writeGuildCache() for all guilds → guild_cache:* (Redis)
  ├─ setInterval(writeGuildCache, 10 min)
  ├─ event_queue worker (rpush/lpop + event_queue:signal)
  ├─ setInterval(heartbeatWriter, 300 s) → heartbeat:bot (TTL 600 s)
  └─ setInterval(reminderWorker, 60 s)
```

> **Why HTTP before login?** Render's zero-downtime deploy scans for an open port immediately after process start. Binding after `client.login()` (~4–5 s) causes Render to miss the port, triggering a SIGTERM.

### Dashboard process (`src/index.server.js`)

```
1. validateServerEnvironment()   (OAuth vars, SESSION_SECRET ≥ 32 chars, Upstash Redis)
2. createUpstashFromEnv() + ConfigStore + StateStore
3. createServer({ configStore, stateStore, redis: sharedRedis })
4. app.listen(PORT)              ← default 10000
```

---

## 5. Backend — src/

### 5.1 Entry Points

| File | Purpose | HTTP | Keepalive |
|------|---------|------|-----------|
| `src/index.bot.js` | Bot-only (split mode) | ✅ minimal health server | ✅ (UptimeRobot `/health`) |
| `src/index.server.js` | Dashboard-only (split mode) | ✅ Express | ❌ |

#### `src/env.js` — Environment Validator

| Export | Used by | Validates |
|--------|---------|-----------|
| `validateBotEnvironment()` | `index.bot.js` | `DISCORD_TOKEN`, Upstash Redis |
| `validateServerEnvironment()` | `index.server.js` | OAuth vars, `SESSION_SECRET` ≥ 32 chars, Upstash Redis |

---

### 5.2 HTTP Server & Auth

#### `src/server.js` — Express Application

`createServer({ configStore, stateStore, redis })`

- Pure web/API server without Discord Client dependency.
- State-reading routes use injected `stateStore` via Redis.
- Live guild data is served from Redis `guild_cache`, returning `503` on cold cache miss.

**Middleware stack (in order):**
```
helmet (CSP + security headers)
  ↓ expressSession (cookie "dsession" → Upstash Redis store)
  ↓ express.json (limit: 128 kb)
  ↓ rate limiters (read: 60/min, write: 20/min, keyed by IP + userId)
  ↓ CSRF validation (POST/PUT require X-CSRF-Token header)
  ↓ auth.requireAuth / requireGuildAccess (per route)
```

**Route summary:**

| Method | Path | Bot required? |
|--------|------|---------------|
| GET | `/health` | ❌ |
| GET | `/auth/login`, `/callback`, `/logout`, `/me` | ❌ |
| GET | `/api/csrf-token` | ❌ |
| GET | `/api/status` | ❌ (reads heartbeat + stats counters from Redis) |
| GET | `/api/guilds` | ❌ (OAuth) |
| GET | `/api/config` | ❌ (ConfigStore / Redis) |
| PUT | `/api/config` | ❌ (queues `sync_commands` / counter jobs to Redis) |
| POST | `/api/slash-sync` | ⚡ queued to Redis `event_queue` |
| GET | `/api/state` | ❌ (StateStore / Redis) |
| GET | `/api/guild-data` | ⚡ Redis `guild_cache` fallback; 503 on cold miss only |
| GET | `/api/members` | ⚡ Redis `guild_cache:members` fallback; 503 on cold miss only |
| GET | `/api/analytics` | ❌ (reads real telemetry from Redis `telemetry:guild:*` & guild `audit_logs`) |
| GET | `/api/invite-url` | ❌ |
| GET | `/api/keepalive-status` | ❌ |

---

#### `src/auth.js` — Discord OAuth2

- `requireGuildAccess` verifies OAuth token permissions via `guildService`.
- Bot-admin resolution checks `ADMIN_USER_IDS` and Redis `bot:app_owner_ids` (published by bot heartbeat).

---

#### `src/bot.js` — Discord Client Factory

`createBot(configStore, stateStore, redis?)`

- `redis` is optional; when present it enables guild cache writes and the slash-sync queue worker.
- Logic tách thành sub-modules: `bot/emojiMap.js`, `bot/reminderWorker.js`, `bot/xpHandler.js`, `bot/autoMod.js`.
- On `ClientReady`: writes `guild_cache:{guildId}` (meta) and `guild_cache:{guildId}:members` for every guild; starts 10-min refresh interval.
- On `GuildCreate` / `GuildUpdate`: immediately refreshes both keys.
- Event queue: polls `event_queue` via `lpop` (2 s burst / 10 s idle + `event_queue:signal`, only when `redis` present).
- Heartbeat: writes `heartbeat:bot` every 300 s with `{ ts, uptimeS, ping, guilds, ready, ... }`. TTL = 600 s.
- Stats counters: increments `stats:slash_sync_processed`, `stats:guild_cache_refresh`, `stats:discord_errors` (fire-and-forget, non-fatal).

`startKeepalive(port)` — separate export, called only from `index.js` and `index.bot.js` after HTTP binds.

---

### 5.3 Data Layer

#### `src/stateStore.js` — Runtime State

Granular Redis key-per-entity model. Each subsystem (economy, levels, tickets, games, Riot accounts) has its own key space.

In split mode, the dashboard reads from `stateStore` directly over Redis — no bot process needed.

Key operations exposed: `tryDebitBalance`, `adjustBalance`, `getLeaderboard`, `setGameSession`, `withGameSessionLock`, `addWarning`, `getWarnings`.

#### `src/configStore.js` — Guild Config

Redis-backed (`config:guild:{guildId}` + `config:_index` updated atomically via `REGISTER_CONFIG_INDEX_LUA`). Uses a 60 s in-memory cache (`CONFIG_CACHE_TTL_MS`), chunked `MGET` on startup (`load()` populates `_cacheTimestamps`), single-`MGET` config+secret refresh, and `invalidate_config` IPC jobs over `event_queue`.

Per-guild `riotApiKey` and `tftApiKey` are encrypted at rest in `config:secrets:{guildId}` using **`v2:` AES-256-GCM with `AAD = guildId`** (powered by `CONFIG_ENCRYPTION_KEY`; production boot fails closed if missing). Legacy `v1:` ciphertexts remain readable and auto-upgrade on save.

`configPatch.js` exports `pickBoolean` and `pickFlag` helpers to safely merge partial API patches without clobbering existing values.

#### `src/upstash.js` — Redis Client

Minimal Upstash REST client (no SDK dependency) using `fetch` + `AbortController`. Supports: `get`, `mget`, `set`, `del`, `incr`, `expire`, `ttl`, `pttl`, `type`, `keys`, `scan`, `scanKeys`, `dbsize`, `ping`, `info`, `hget`, `hset`, `hdel`, `hgetall`, `hincrby`, `smembers`, `scard`, `sismember`, `sadd`, `srem`, `zadd`, `zrange`, `zrevrange`, `lpop`, `lpush`, `blpop`, `rpush`, `lrange`, `ltrim`, `llen`, `eval`, and `pipeline`. Each request has an 8 s timeout; **only read-only idempotent commands** auto-retry (up to 2 retries, 200 ms → 400 ms) to prevent duplicate mutations.

#### `src/distributedLock.js` / `src/asyncMutex.js`

`withRedisLock(redis, key, ttlS, fn)` — Redis-based distributed lock using `EVAL` + Lua for atomic acquire/release. Retry uses exponential backoff (50 ms → max 400 ms) to minimise Upstash bandwidth under lock contention.

`asyncMutex` — in-process fallback for local dev when Redis is unavailable.

---

### 5.4 Command System

#### `src/bot/commands/index.js` — Command Router

Chains through an ordered list of domain handlers:

```
handleHelp → handleGeneral → handleModeration → handleLevels
  → handleEconomy → handlePanels → handleRiot → handleEsports
  → handleTranslate → handleDuolingo → handleVoiceControl → handleCountersCommand
```

First handler to return a non-`undefined` value wins. Music commands (`hb play`, etc.) route through `src/bot/commands/handlers/music.js`. Otherwise falls through to the configured `command.response` template.

#### `src/bot/commands/runtime.js` — Command Context

`createCommandContext({ client, config, command, source, args })` normalises slash interactions and legacy prefix messages into a single `ctx` object with `{ guild, channel, user, reply, isInteraction, actorMember, permissions, ... }`.

Permission check (`memberCanUseCommand`) runs before any handler. Auto-defer fires for command types listed in `AUTO_DEFER_COMMAND_TYPES`.

#### Handler files (`src/bot/commands/handlers/`)

| File | Commands handled |
|------|------------------|
| `help.js` | `/help` |
| `general.js` | `/ping`, `/config`, `/server`, `/user`, `/avatar`, `/say`, `/announce` |
| `moderation.js` | `/warn`, `/warnings`, `/clearwarns`, `/kick`, `/ban`, `/timeout`, `/purge` |
| `levels.js` | `/rank`, `/leaderboard` |
| `economy.js` | `/balance`, `/daily`, `/economyleaderboard`, `/blackjack`, `/poker`, `/coinflip`, `/dice`, `/slots`, `/ecoadd`, `/ecoset`, `/ecoremove` |
| `panels.js` | `/ticketpanel`, `/rolepanel` |
| `riot.js` | `/lsd`, `/lol`, `/lolmatch`, `/lolchamp`, `/lolitem`, `/lolrunes`, `/lolpatch`, `/lollink`, `/lolunlink`, `/lolquiz`, `/tftlsd`, `/tft`, `/tftmatch`, `/tftlink`, `/tftunlink` |
| `esports.js` | `/esports` (and league shortcuts) |
| `translate.js` | `/translate` |
| `duolingo.js` | `/duolingo` |
| `tempVcSetup.js` | `/voice`, `/setup` |
| `counters.js` | `/counters` |
| `music.js` | Music prefix commands (`hb play`, `skip`, `stop`, `pause`, `resume`, `loop`, `queue`, `np`, `volume`, `remove`, `musicautoplay`) |

---

### 5.5 Riot / League of Legends Integration

#### `src/lolApi.js` — Riot API + Data Dragon Wrapper

Covers: Account-v1, Summoner-v4, League-v4, Match-v5, Champion-Mastery-v4, Data Dragon (champions, items, runes, patch version).

- All Riot API calls go through a throttled queue (20 req/s, 100 req/2 min — free tier).
- Static DDragon data cached in-memory with 1-hour TTL.
- Profile and match history responses cached 2 minutes.
- All endpoints use puuid-based paths (summoner ID endpoints are deprecated as of 2024).
- Region routing: uses `accountRouting` map for Account-v1 (VN2 → asia), `routing` map for Match-v5 (VN2 → sea).

#### `src/tftApi.js` — TFT API Wrapper

Same structure as `lolApi.js` but for TFT endpoints (TFT-Summoner-v1, TFT-League-v1, TFT-Match-v1, TFT-Champion-Mastery-v1).

#### `src/riot/helpers.js` — Shared Riot Utilities

Format helpers shared by both `lolCommands.js` and `tftCommands.js`.

#### Riot accounts are linked per user per guild. The `puuid` (not the deprecated summoner ID) is the persistent identifier.

#### `src/bot/lolQuiz.js` — League of Legends Quiz Game

Interactive minigame with multiple play modes:
- **Classic**: Attribute comparison guesser (gender, race, position, resource, range, region, release year).
- **Ability**: Guess the champion name based on an ability icon (processed using `jimp` to build composite templates).
- **Emoji**: Guess the champion based on three emojis.
- **Connections**: Group 4 related champions from a grid of 16 (renders custom image grids of champion icons dynamically).
- **Build Guesser**: Guess the champion based on keystone rune, skill max order, and build item names.
- **Daily Challenge**: Guess champion based on hidden-name ability description (rewards points).

Daily limits are reset using the Vietnam offset. Scoring points are saved via `stateStore` in Redis and a server-wide leaderboard can be requested.

---

### 5.6 Music

`src/bot/music/lavalink.js` — Lavalink client wrapper. Manages player lifecycle (join, play, skip, stop, queue). Lavalink server runs as a separate Java process.
- **Dynamic Subcommand Mapping**: The music handler (`handleMusicCommand`) maps subcommand names dynamically based on `config.music.commands` settings, allowing custom triggers for commands like play, skip, stop, pause, resume, loop, queue, np, and volume.
- **Slash Filtering**: Music commands are text-only (using prefix like `hb`) and are filtered out from slash command registrations in `slash.js`.
- **NodeManager Event Listeners**: Hooked directly to `nodeManager.on('connect' | 'disconnect' | 'error' | 'reconnecting' | 'destroy')` to prevent unhandled rejection crashes.

---

### 5.7 Remaining Utilities

| File | Purpose |
|------|---------|
| `src/cooldowns.js` | Per-command cooldown tracking (in-memory Map) |
| `src/commandAccess.js` | `memberCanUseCommand` — role/channel/permission checks |
| `src/bot/interactions.js` | Button/select-menu/modal interaction router (supports `quiz:` interactions) |
| `src/bot/games.js` | Blackjack, coinflip, slots game logic |
| `src/bot/lolQuiz.js` | Core game loops, banner creation, image composite and buttons/selects/modals for LoL Quiz |
| `src/bot/lolQuizData.js` | Static database of 160+ champions, attributes, abilities, emojis, connection categories |
| `src/bot/lolQuizCustomData.js` | Fallback custom questions/challenges for Daily Quiz |
| `src/bot/emojiMap.js` | `EMOJI_MAP` + `resolveEmojiNames()` |
| `src/bot/reminderWorker.js` | `startReminderWorker()` — 60 s polling worker; skips stale reminders older than 2 minutes |
| `src/bot/xpHandler.js` | `handleXp()` — XP grant với in-memory cooldown |
| `src/bot/autoMod.js` | `runAutoMod()` + `runMentionReact()` |
| `src/bot/help.js` | Dynamic help text generation (reads custom music command settings) |
| `src/bot/slash.js` | Slash command registration builder (excludes music commands, configures quiz options) |
| `src/bot/embeds.js` | Shared Discord embed helpers |
| `src/bot/responses.js` | Template renderer (`{ping}`, `{userId}`, etc.); safely returns empty string on empty templates |
| `src/bot/logging.js` | `sendLog()` — sends formatted log to guild log channel |
| `src/bot/constants.js` | `AUTO_DEFER_COMMAND_TYPES` and other constants (added `lolquiz`) |
| `src/safeJson.js` | JSON parse that returns null on error |
| `src/csrf.js` | CSRF token generation and validation |
| `src/rateLimit.js` | Express rate limiter middleware |
| `src/sessionStore.js` | `UpstashSessionStore` for express-session |

---

## 6. Frontend — dashboard/

React SPA (Vite) → built to `public-react/` → served by Express as static files.

```
dashboard/src/
  main.jsx                 ← Entry wrapped in <ErrorBoundary> + guarded vite:preloadError
  app/
    providers/             ← AuthProvider, GuildProvider (isolated draft/server snapshot), configDiff
    router/                ← router.jsx (safeLazy chunk recovery, BotAdminGuard)
    services/              ← apiFetch (CSRF + 401 handling), queryClient
  domains/
    core/                  ← Overview, Members, Commands, Economy, Moderation, Analytics, AuditLogs, System
    riot/                  ← RiotServices, EsportsServices
    music/                 ← MusicServices, VoiceServices
    utility/               ← UtilityServices, ReminderServices
  shared/
    layouts/               ← AppShell
    navigation/            ← GuildGuard, BotAdminGuard, PermissionGuard
    primitives/            ← ErrorBoundary, IMEInput (IME composition-safe), Panel, DataSlab, ...
    context/               ← LanguageContext, NotificationContext
    i18n/translations.js   ← EN/VI dictionaries (1:1 parity, split into i18n chunk)
  design/index.css         ← Monochrome telemetry CSS vars, :focus-visible A11y (no Tailwind v4)
```

Vite `manualChunks` splits `vendor-react`, `vendor-query`, `vendor-icons`, and `i18n`, keeping the entry JS chunk lean (~75 KB). `GuildProvider.saveConfig()` sends `{ guildId, currentDraft, serverSnapshot }` with `expectedConfigVersion` OCC to `PUT /api/config`.

### Theming

CSS tokens live in `src/styles/globals.css`. Dark mode is the default; light mode applies via:

1. **Auto (OS):** `@media (prefers-color-scheme: light)` — khi OS ở light mode và không có class override
2. **Manual:** `html.theme-light` class (set bằng JS toggle) — override `prefers-color-scheme`
3. **Force dark:** `html.theme-dark` class — giữ dark kể cả khi OS là light

Token naming: `--bg`, `--surface-{0-3}`, `--text-{1-3}`, `--border`, `--border-strong`, `--green/yellow/red`, `--accent*`. Không có `--color-*` hay `--radius-*` — những tên đó không tồn tại trong design system.



```bash
# Terminal 1: Express API (no bot)
node src/index.server.js   # :10001

# Terminal 2: Vite dev server
pnpm dev:ui                # :5173 (proxies /api → :10001)
```

---

## 7. Redis Key Scheme

```
# Config
config:_index                            → JSON string[] (all guild IDs with config)
config:guild:{guildId}                   → JSON config object

# Guild cache (bot writes → dashboard reads)
guild_cache:{guildId}                    → JSON { name, iconURL, channels[], roles[], memberCount, ownerId, updatedAt }
                                           TTL: 900 s (15 min). Used by /api/guild-data.
guild_cache:{guildId}:members            → JSON members[] (separate key — avoids Upstash 1 MB limit)
                                           TTL: 900 s (15 min). Used by /api/members.

# Event queue (dashboard writes → bot consumes)
event_queue                              → Redis list of JSON { type, guildId, requestedAt, ... }
                                           Bot polls via lpop (2 s burst / 10 s idle) + event_queue:signal (TTL 15 s).

# Heartbeats (written every 300 s, TTL 600 s; /api/status considers bot fresh when < 420 s)
heartbeat:bot                            → JSON { ts, uptimeS, guilds, ready, ... }
heartbeat:dashboard                      → JSON { ts, uptimeS, ... }

# Stats counters (bot increments, /api/status reads)
stats:slash_sync_processed               → integer
stats:guild_cache_refresh                → integer
stats:discord_errors                     → integer

# Economy (Schema v3 — hash-tagged for single-slot atomic Lua scripts)
{guild:{guildId}}:economy:{userId}       → JSON { silver, gold, diamond, lastDailyAt, lastDailyDay, _ops }
{guild:{guildId}}:economy:_members       → Set<userId>
economy:schema_state                     → JSON { version: 3, state: "ACTIVE"|"DRAINING", minWriterVersion: 3 }

# Levels / XP (ZSET leaderboard with readiness guard preventing partial-ZSET shadowing)
{guild:{guildId}}:levels:{userId}        → JSON { xp, level, lastMessageAt }
{guild:{guildId}}:levels:_members        → Set<userId>
{guild:{guildId}}:levels:_zset           → ZSet<userId, xp>
{guild:{guildId}}:levels:_zset_ready     → '1' (set only after full backfill)

# Moderation & Safety
{guild:{guildId}}:warnings:{userId}      → JSON Warning[]
bot:owned_channels:{guildId}             → Set<channelId> (guards deletion of non-bot channels)
rename_budget:channel:{channelId}        → List/window (proactive 2 renames / 10 min)

# Tickets
{guild:{guildId}}:tickets:nextNumber     → string

# Games
{guild:{guildId}}:game:{type}:{messageId} → JSON session
{guild:{guildId}}:game_tx:{opId}         → JSON transaction state
{guild:{guildId}}:game_refund:{type}:{msgId}:{userId} → claim tombstone

# Riot accounts
{guild:{guildId}}:lolAccount:{userId}    → JSON { riotId, puuid, region, linkedAt }
{guild:{guildId}}:tftAccount:{userId}    → JSON { riotId, puuid, region, linkedAt }

# Reminders & Media
reminder:img:{guildId}:{imageId}         → compressed image payload (header-dimension validated)
reminder:img_index:{guildId}             → Set<imageId>

# Event Queue & DLQ
event_queue                              → List<JSON job> (incl. invalidate_config, sync_commands)
event_queue:dlq                          → Bounded DLQ List (max 100 failed jobs)

# Quiz / Minigame
quiz:daily:{userId}:{mode}:{dayKey}      → 'true' (indicates user completed today's daily, TTL 36h)
quiz:points:{guildId}:{userId}           → integer (Quiz points)
guild:{guildId}:quiz:_members            → Set<userId> (members with quiz score)

# Guild index
guild:index                              → Set<guildId>

# Distributed locks
lock:economy:{guildId}:{userId}          → token (EX 15 s)
lock:warnings:{guildId}:{userId}         → token (EX 15 s)
lock:ticket:{guildId}                    → token (EX 15 s)
lock:game:{type}:{guildId}:{messageId}   → token (EX 30 s)
config:lock:{guildId}                    → token

# Sessions
sess:{sessionId}                         → JSON session data (EX 7 d)

# Rate limiting
rl:read:{ip}:{userId}                    → counter (EX 60 s)
rl:write:{ip}:{userId}                   → counter (EX 60 s)
```

---

## 8. Deployment

### Render.com — Split Mode (Starter plan)

See `render.yaml`. No persistent disk — all state flows through Redis.

```yaml
services:
  - type: web      # Bot (needs port for Render health check)
    startCommand: node src/index.bot.js
    healthCheckPath: /health
  - type: web      # Dashboard
    startCommand: node src/index.server.js
    healthCheckPath: /health
```

> **Important:** Do not set `CONFIG_PATH` or `STATE_PATH` on Render. Both services must point to the same Upstash Redis instance as the single source of truth.

### Docker / Local Split Processes

```bash
pnpm start:bot              # Bot worker
pnpm start:server           # Dashboard server
```

### Environment Variables

| Var | Bot | Dashboard |
|-----|-----|-----------|
| `DISCORD_TOKEN` | ✅ | — |
| `DISCORD_CLIENT_ID` | ✅ | ✅ |
| `DISCORD_CLIENT_SECRET` | — | ✅ |
| `DISCORD_REDIRECT_URI` | — | ✅ |
| `SESSION_SECRET` | — | ✅ (≥ 32 chars in prod) |
| `CONFIG_ENCRYPTION_KEY` | ✅ (prod required) | ✅ (prod required, shared) |
| `ADMIN_USER_IDS` | — | ✅ (Bot Admin routes) |
| `UPSTASH_REDIS_REST_URL` | ✅ | ✅ |
| `UPSTASH_REDIS_REST_TOKEN` | ✅ | ✅ |
| `RIOT_API_KEY` | ✅ | — |
| `TFT_API_KEY` | ✅ | — |
| `LAVALINK_HOST/PORT/PASSWORD/SECURE` | ✅ | — |
| `CONFIG_CACHE_TTL_MS` | optional (60s) | optional (60s) |
| `ANALYTICS_CACHE_TTL_MS` | — | optional (60s/180s) |
| `KEEPALIVE_CHANNEL_ID` | — | ✅ |
| `PORT` | ✅ | ✅ |
| `NODE_ENV` | ✅ | ✅ |

Runtime Docker image uses `node:22-alpine`, backend-only production dependencies (`--filter discord-service-bot`), non-root `USER node`, `HEALTHCHECK` against `/health`, and `/ready` readiness probes verifying Discord/Redis connectivity.

---

## 9. Feature Data Flows

### Economy Transaction (e.g. Blackjack)

```
User: "/blackjack 100"
  → InteractionCreate → runBuiltInCommand()
    → handleEconomy() → parseBetCommand() → { bet: 100, currency: 'silver' }
    → stateStore.tryDebitBalance(guildId, userId, 'silver', 100)
      → withRedisLock('lock:economy:{guildId}:{userId}')
      → SET guild:{guildId}:economy:{userId}
    → reply(blackjackEmbed + Hit/Stand buttons)
    → setGameSession() → SET guild:{guildId}:game:blackjack:{msgId} (TTL 30 s)

User clicks "Hit":
  → InteractionCreate → handleComponentInteraction()
    → withGameSessionLock() → deal card
    → on win:  adjustBalance(+winAmount) → SET guild:{guildId}:economy:{userId}
    → on bust: session ends naturally
    → deleteGameSession() → DEL guild:{guildId}:game:blackjack:{msgId}
```

### Config Save & Event Queue (Split Mode)

```
Admin changes a setting → clicks Save
  → GuildContext.saveConfig()
  → api.saveConfig(guildId, config)            → PUT /api/config
  → configStore.updateGuildConfig(guildId, ...) → SET config:guild:{guildId}
  → pushEventQueue('sync_commands', guildId)   → Redis event_queue
  → res.json({ ...config, slashSync })

Bot Worker:
  → redis.lpop('event_queue')
  → syncGuildCommands(guildId, config) / counter sync / presence / self-role panel
```

### Guild Data Flow (Split Mode)

```
Bot (ClientReady / GuildCreate / every 10 min):
  → guild.channels.cache, guild.roles.cache → meta payload
  → guild.members.fetch() (8 s timeout → falls back to cache)
  → redis.set('guild_cache:{guildId}', metaJSON, 'EX', 900)
  → redis.set('guild_cache:{guildId}:members', membersJSON, 'EX', 900)
  → redis.incr('stats:guild_cache_refresh')

Dashboard GET /api/guild-data:
  → redis.get('guild_cache:{guildId}')  → channels + roles for dropdowns
  → 503 only if null (cache expired + no bot)

Dashboard GET /api/members:
  → redis.get('guild_cache:{guildId}:members')
  → 503 only if null
```

---

## 10. Dependency Map

```
src/index.bot.js
  ├── src/env.js                (validateBotEnvironment)
  ├── src/upstash.js
  ├── src/configStore.js
  ├── src/stateStore.js
  └── src/bot.js                (createBot)

src/index.server.js
  ├── src/env.js                (validateServerEnvironment)
  ├── src/upstash.js
  ├── src/configStore.js
  ├── src/stateStore.js
  └── src/server.js
        ├── src/auth.js
        ├── src/csrf.js
        ├── src/rateLimit.js
        └── src/sessionStore.js

src/bot.js
  ├── src/cooldowns.js
  ├── src/commandAccess.js
  ├── src/bot/slash.js
  ├── src/bot/emojiMap.js           (resolveEmojiNames)
  ├── src/bot/reminderWorker.js     (startReminderWorker)
  ├── src/bot/xpHandler.js          (handleXp)
  ├── src/bot/autoMod.js            (runAutoMod, runMentionReact)
  ├── src/bot/commands/index.js
  │     ├── src/bot/commands/runtime.js
  │     └── handlers/
  │           ├── help.js
  │           ├── general.js
  │           ├── moderation.js
  │           ├── levels.js
  │           ├── economy.js
  │           ├── panels.js
  │           └── riot.js
  │                 ├── src/lolCommands.js → src/lolApi.js
  │                 └── src/tftCommands.js → src/tftApi.js
  │                       └── src/riot/helpers.js (shared)
  ├── src/bot/interactions.js
  │     ├── src/bot/games.js
  │     └── src/bot/help.js
  └── src/bot/music/lavalink.js
```