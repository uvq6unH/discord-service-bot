<div align="center">

<img src="./docs/assets/banner.png" alt="Discord Service Bot Banner" width="100%" />

<br />
<br />

# Discord Service Bot & Telemetry Dashboard

**A production-hardened, Split-Mode Discord Operations Bot and Real-Time React Control Plane backed by Upstash Redis Lua, Lavalink v4, and Riot Games APIs.**

[![CI Pipeline](https://github.com/uvq6unH/discord-service-bot/actions/workflows/ci.yml/badge.svg)](https://github.com/uvq6unH/discord-service-bot/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20%20(Docker%2022)-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Discord.js](https://img.shields.io/badge/discord.js-v14-5865F2?logo=discord&logoColor=white)](https://discord.js.org/)
[![React](https://img.shields.io/badge/React-18%20%2B%20Vite-20232A?logo=react&logoColor=61DAFB)](https://react.dev/)
[![Redis](https://img.shields.io/badge/Upstash-Redis%20Lua-00E9A3?logo=redis&logoColor=black)](https://upstash.com/)
[![Tests](https://img.shields.io/badge/Vitest-668%20passing-6E9F18?logo=vitest&logoColor=white)](./tests)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

[Live Dashboard](https://discord-dashboard-g3xb.onrender.com) · [Architecture](#-system-architecture) · [Engineering Highlights](#-engineering-highlights) · [Commands](#-command-reference) · [Quick Start](#-quick-start) · [Security](./SECURITY.md) · [Changelog](./CHANGELOG.md)

</div>

---

## Overview

**Discord Service Bot** separates the Discord Gateway runtime from the web control plane using a **decoupled Split-Mode architecture**. Both processes share a single source of truth over **Upstash Redis REST + Lua scripts**, allowing the Bot (`src/index.bot.js`) and Dashboard (`src/index.server.js`) to deploy, scale, and restart independently without dropping user sessions or corrupting state.

- **Zero shared filesystem dependency**: Designed for ephemeral PaaS environments (Render, Docker, Fly.io) using granular Redis keys and in-memory read-through caches.
- **End-to-end financial & config correctness**: Atomic Redis Lua transfers, idempotent game settlement recovery, lease-fenced workers, and Optimistic Concurrency Control (OCC).
- **Least-privilege invite permissions**: Bot invite URLs request only the 17 required Discord permissions (no `Administrator` / `permissions=8`). Servers that previously invited the bot keep their existing permissions until updated or re-invited manually. Note: `/remind` pinging a **non-mentionable** role requires granting the bot `MentionEveryone` (or making the role mentionable).

---

## System Architecture

```mermaid
flowchart LR
    User["Discord Users & Guilds"] <-->|"WebSocket Gateway & REST"| Bot["Bot Worker (src/index.bot.js)"]
    Admin["Server Admins (Browser / PWA)"] <-->|"HTTPS + OAuth2 + CSRF"| Dash["Dashboard API + React SPA (src/index.server.js)"]

    Bot <-->|"WS / REST Audio"| Lava["Lavalink v4 Pool (Auto-Discovery)"]
    Bot <-->|"LoL & TFT v1 / DDragon"| Riot["Riot Games & CDragon APIs"]

    Bot <-->|"Lua Ledger, Guild Cache, Locks, Heartbeat"| Redis[("Upstash Redis REST")]
    Dash <-->|"Config OCC, Sessions, AES Vault, Event Queue"| Redis
```

| Service | Entrypoint | Core Responsibilities |
| :--- | :--- | :--- |
| **Bot Service** | `src/index.bot.js` | Discord Gateway events, slash & prefix commands, Lavalink v4 audio pipeline, XP/Leveling, AutoMod, Reminder/Esports/Counter workers, `event_queue` consumer |
| **Dashboard API** | `src/index.server.js` | Express v5 REST API, Discord OAuth2 with single-use Lua state binding, CSRF & Redis rate limiting, RBAC, static hosting for built React SPA |
| **Frontend UI** | `dashboard/src/` | React 18 + TanStack Query + React Router v7 SPA with dark Telemetry design system, Smart SaaS routing, `BotAdminGuard`, i18n (`EN`/`VI`), and PWA support |
| **Data Bus** | `src/stateStore.js` & `src/configStore.js` | Hash-tagged Economy v3 Lua scripts, AES-256-GCM encrypted per-guild secret vault, chunked `guild_cache`, distributed locks, and `event_queue` IPC |

---

## Engineering Highlights

| Pillar | Implementation |
| :--- | :--- |
| **Atomic Economy v3** | Per-user hash-tagged keys (`{guild:{id}}:economy:{userId}`) execute single-write Lua balance updates with embedded `_ops` idempotency ledgers, atomic `MSET` peer transfers, durable pre-bet game session recovery, and scheduled ledger GC. |
| **Fenced Reminder Delivery** | Atomic per-reminder mutations (`mutateReminder`), short-lived distributed Redis leases (`ACQUIRE_LEASE_LUA`) with fencing tokens, and a Delivery Oracle that prevents duplicate sends across ambiguous timeouts and worker restarts. |
| **Optimistic Concurrency (OCC)** | `PUT /api/config` and per-reminder `POST`/`PATCH`/`DELETE` enforce version matching (`428 VERSION_REQUIRED` / `409 CONFLICT`) with Dashboard partial-save recovery to eliminate multi-admin lost updates. |
| **Split-Mode Security** | OAuth2 state session binding, session regeneration on login, CSRF verification on all mutating routes (passive session read), pre-auth IP rate limiting, privilege-escalation role/channel guards, per-guild **`v2:` AES-256-GCM + AAD** secret encryption (`CONFIG_ENCRYPTION_KEY`), and `BotAdminGuard` on host telemetry. |
| **Hybrid Lavalink v4 Pool** | Connects exclusively to dedicated `LAVALINK_HOST` nodes by default (`private` mode — no public fallback unless `LAVALINK_PUBLIC_FALLBACK=true`). Current `render.yaml` and `.env.example` set `LAVALINK_PUBLIC_FALLBACK=true` (no private node deployed yet); switch to `false` once you configure a private node. Includes live player migration, 3-error circuit breaker, and Redis-persisted playback queues. |
| **Riot & TFT v1 Pipeline** | Dedicated `/tft/*` v1 and LoL endpoints with per-API-key PUUID cache isolation, exponential 429 backoff, versioned Data Dragon avatars, and CommunityDragon Set 18 localization. |

---

## Core Capabilities

- **Moderation, AutoMod & Tickets**: Purge, warn with configurable auto-ban threshold, kick, ban, timeout, link/word filtering, interactive self-role panels, ticket panels with HTML transcript export, and redacted admin audit logs.
- **Economy & Interactive Games**: Multi-currency system (Silver, Gold, Diamond), daily streaks, `/pay` atomic transfers, role `/shop`, and interactive button games (Blackjack with split/double, Video Poker, Coinflip, Dice, Slots).
- **Leveling & Rank Cards**: Anti-spam cooldown XP tracking, level role rewards, server leaderboards, and custom server-rendered Rank Cards powered by Jimp.
- **Riot Games, TFT & Esports**: Account linking, LoL & TFT profiles, recent match breakdowns, champion/item/rune lookup, daily LoLdle champion quiz with server leaderboards, and automated Esports schedule alerts (LCK, LCP, Worlds, MSI).
- **Music & VoiceMaster**: Lavalink v4 slash & prefix controls, queue pagination embeds, radio autoplay, plus temporary VoiceMaster channels (`/setup`, `/voice`) with owner controls.
- **Reminders, Counters & Language Tools**: One-time and recurring scheduled reminders with Upstash-backed guild image uploads/library, live Discord voice Stat Counters & Goals with empty category cleanup, multi-language translation, and Duolingo-style vocabulary practice.

---

## Command Reference

<details>
<summary><strong>Click to expand all registered Slash & Module Commands</strong></summary>

| Category | Commands |
| :--- | :--- |
| **Core & Utility** | `/ping`, `/help`, `/config`, `/server`, `/user`, `/avatar`, `/say`, `/announce`, `/translate`, `/duolingo`, `/voice`, `/setup`, `/counters`, `/remind` |
| **Moderation & Support** | `/purge`, `/warn`, `/kick`, `/ban`, `/timeout`, `/warnings`, `/clearwarns`, `/ticketpanel`, `/rolepanel` |
| **Levels & Economy** | `/rank`, `/leaderboard`, `/balance`, `/daily`, `/economy-leaderboard`, `/eco-add`, `/eco-set`, `/eco-remove`, `/pay`, `/shop` |
| **Mini-Games** | `/blackjack`, `/poker`, `/coinflip`, `/dice`, `/slots`, `/lolquiz` |
| **Riot Games & Esports** | `/lol`, `/lsd`, `/lolmatch`, `/lolchamp`, `/lolitem`, `/lolrunes`, `/lolpatch`, `/lollink`, `/lolunlink`, `/tft`, `/tftlsd`, `/tftmatch`, `/tftlink`, `/tftunlink`, `/esports` |
| **Music (Slash + Prefix)** | `/play`, `/skip`, `/stop`, `/pause`, `/resume`, `/queue`, `/np`, `/volume` · prefix-only: `loop`, `remove`, `autoplay` |

</details>

---

## Tech Stack

- **Runtime & Backend**: Node.js `>=20` (ESM), Discord.js `^14.28.1`, Express `^5.3.0`, Helmet `^8.2.0`, Express-Session
- **Persistence & Messaging**: Upstash Redis REST API (custom fetch + Lua `EVAL` client), AES-256-GCM crypto
- **Media & Graphics**: Lavalink Client (`lavalink-client`), Jimp `^1.7.0`
- **Frontend**: React `18`, React Router `v7`, TanStack Query `v5`, Vite `v7`, Lucide Icons, TypeScript (`checkJs`)
- **Testing & Tooling**: Vitest (`69` suites / `668` tests + coverage thresholds), ESLint (`0` warnings across `src`, `scripts`, `cloudflare-worker`, `dashboard/src`), GitHub Actions CI (`pnpm audit --prod --audit-level=high`)

---

## Preview Gallery

> Visual showcases are managed in [`docs/assets/`](./docs/assets/README.md). Drop `dashboard-overview.png`, `dashboard-reminders.png`, or `discord-riot-tft.png` into `docs/assets/` and uncomment below to render them on the front page.

<!--
| Telemetry Dashboard | Discord LoL / TFT Embeds |
| :---: | :---: |
| ![Dashboard Overview](./docs/assets/dashboard-overview.png) | ![Discord Riot & TFT](./docs/assets/discord-riot-tft.png) |
-->

---

## Quick Start

### 1. Prerequisites

- **Node.js** `>= 20.0.0` (Docker runtime uses `node:22-alpine`)
- **pnpm** `>= 9.0.0` (`npm install -g pnpm` or `corepack enable`)
- An **Upstash Redis** database (**required** for `ConfigStore`, sessions, and Split-Mode IPC)
- A **Discord Application** (Bot Token, Client ID, Client Secret, and OAuth2 Redirect URI)

### 2. Install & Configure

```bash
git clone https://github.com/uvq6unH/discord-service-bot.git
cd discord-service-bot
pnpm install --frozen-lockfile
cp .env.example .env
```

Edit `.env` with your credentials (`DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `DISCORD_REDIRECT_URI`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `SESSION_SECRET`, and a shared `CONFIG_ENCRYPTION_KEY`).

### 3. Build & Run (Split Mode)

```bash
# Build production UI bundle into public-react/
pnpm build:ui

# Start independent services in separate terminals:
pnpm dev:bot      # Terminal 1 — Discord Gateway & background workers
pnpm dev:server   # Terminal 2 — Express REST API & OAuth2 server
pnpm dev:ui       # Terminal 3 — Vite React dev server (optional HMR)
```

---

## Verification & Quality Gates

All checks enforced by [`.github/workflows/ci.yml`](./.github/workflows/ci.yml):

```bash
pnpm check                  # Syntax & environment guard check across all JS/MJS files
pnpm lint                   # ESLint static analysis (--max-warnings=0)
pnpm -C dashboard typecheck # TypeScript type checking across React SPA
pnpm build:ui               # Vite production build verification
pnpm test                   # Vitest unit & integration suite (69 suites, 668 tests)
pnpm backup:redis           # Non-blocking SCAN Redis snapshot (excludes sess:*/oauth:state:*)
pnpm restore:redis -- --in backups/<snapshot>.json --dry-run
```

---

## Documentation

| Document | Description |
| :--- | :--- |
| [Architecture Guide](./docs/ARCHITECTURE.md) | Split-Mode design, Redis key schemas, module boundaries & data flows |
| [Architecture Decisions (ADR)](./docs/ADR.md) | Technical rationale behind Redis-first storage, Split Mode, IPC & caching |
| [Deployment Runbook](./docs/DEPLOYMENT.md) | Production deployment on Render / Docker, env matrix & checklists |
| [Backup & Recovery](./docs/BACKUP.md) | Upstash snapshot procedures & `pnpm backup:redis` CLI usage |
| [System Debug Guide](./docs/SYSTEM_DEBUG.md) | Health/readiness probes (`/health`, `/ready`), Redis key inspection & incident troubleshooting |
| [Staging Redis Gate](./docs/staging-redis-integration.md) | Fail-closed real Redis integration verification runbook |
| [Security Policy](./SECURITY.md) | Cryptographic controls, auth defenses & responsible disclosure |
| [Contributing](./CONTRIBUTING.md) | Development workflow, quality gates & PR checklist |
| [Changelog](./CHANGELOG.md) | Full version history up to `v3.0.0` |

---

## License

Distributed under the **MIT License**. See [`LICENSE`](./LICENSE) for full terms.
