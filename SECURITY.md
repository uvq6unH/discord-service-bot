# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| `3.x`   | :white_check_mark: Active support & security fixes |
| `< 3.0` | :x: End of life — upgrade to `3.x` |

---

## Architecture Security Controls

This repository implements defense-in-depth across its Split-Mode runtime (`src/index.bot.js` & `src/index.server.js`):

- **Secret Vault Encryption**: Per-guild secrets (`riotApiKey`, `tftApiKey`) are encrypted at rest with **AES-256-GCM** using `CONFIG_ENCRYPTION_KEY`, and redacted in API responses and default Redis backups.
- **Discord OAuth2 Hardening**: Cryptographic per-session OAuth2 state binding with atomic single-use Redis Lua consumption (`CONSUME_OAUTH_STATE_LUA`), session regeneration on login to prevent fixation, strict `returnTo` allowlist validation, and `POST /auth/logout` CSRF enforcement.
- **CSRF & HTTP Hardening**: Express 5 with `helmet` CSP headers, double-submit / session-bound CSRF token verification on all `/api` write routes, `httpOnly`/`sameSite` cookies, and Redis-backed sliding/atomic rate limiting (`src/rateLimit.js`).
- **Role-Based Access Control (RBAC)**: Per-guild owner/admin permission checks enforced server-side across every write endpoint, Discord role-scoped command allowlists (`commandAccess.js`), `/voice` ownership checks, and `BotAdminGuard` + backend `isBotAdmin` gating for host/system telemetry (`/system`, `/api/status`).
- **Financial & Config Integrity**: Economy v3 per-user Redis aggregates with atomic Lua `MSET` hash-tag transfers and idempotent `_ops` ledgers, plus Optimistic Concurrency Control (`expectedConfigVersion` / `expectedVersion`) across Guild Config and per-reminder CRUD.

---

## Reporting a Vulnerability

**Please do NOT open public GitHub issues for security vulnerabilities.**

If you discover a security flaw, credential leak risk, or privilege escalation vector:

1. Report it privately via **[GitHub Security Advisories](https://github.com/uvq6unH/discord-service-bot/security/advisories/new)**.
2. Include:
   - Affected component (`Bot`, `Dashboard API`, `StateStore`, `ConfigStore`, `Auth`, or `Frontend`)
   - Step-by-step reproduction or proof-of-concept
   - Potential impact and any suggested remediation
3. We aim to acknowledge reports within **48 hours** and coordinate a patched release before any public disclosure.
