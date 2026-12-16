# Contributing to Discord Service Bot

Thank you for considering contributing to **Discord Service Bot & Community Operations Platform**!

---

## Prerequisites

- **Node.js** `>= 20.0.0` (ESM)
- **pnpm** `>= 9.0.0` (`corepack enable` or `npm i -g pnpm`)
- An **Upstash Redis** instance (or local JSON fallback for single-process unit tests)
- A **Discord Application** (Bot token + OAuth2 Client ID & Secret) for end-to-end testing

---

## Local Development Workflow (Split Mode)

1. **Install dependencies** (strict lockfile):
   ```bash
   pnpm install --frozen-lockfile
   ```

2. **Configure environment**:
   ```bash
   cp .env.example .env
   ```
   Fill in your Discord, Upstash Redis, `SESSION_SECRET` (>= 32 chars), and `CONFIG_ENCRYPTION_KEY`. Never commit `.env`.

3. **Run services in separate terminals**:
   ```bash
   pnpm dev:bot      # Terminal 1: Discord Gateway, commands & workers
   pnpm dev:server   # Terminal 2: Express REST API & OAuth2 server
   pnpm dev:ui       # Terminal 3: Vite React HMR dev server
   ```

---

## Quality Gates (Required Before Opening a PR)

Every pull request must pass the exact checks enforced by [`.github/workflows/ci.yml`](.github/workflows/ci.yml):

```bash
pnpm check                 # Syntax & environment guard verification across all JS/MJS modules
pnpm lint                  # ESLint static analysis (0 warnings allowed)
pnpm -C dashboard typecheck # TypeScript / checkJs verification for React Dashboard
pnpm build:ui              # Vite production bundle check
pnpm test                  # Full Vitest unit & integration test suite
```

---

## Coding & Architecture Guidelines

- **Preserve Split-Mode decoupling**: `src/server.js` must **never** import or hold a Discord `Client` instance. Cross-process Discord actions go through Redis (`event_queue`) and read-only guild metadata uses `guild_cache`.
- **Keep financial & config writes atomic**: Use `StateStore` Lua scripts for Economy mutations and `ConfigStore` OCC versions for configuration writes.
- **No silent errors or secret leaks**: Never log tokens, Riot/TFT keys, `CONFIG_ENCRYPTION_KEY`, or `UPSTASH_REDIS_REST_TOKEN`.
- **Tests required**: Add targeted Vitest regression tests under `tests/` for any bug fix or new feature.
- **Commit messages**: Follow [Conventional Commits](https://www.conventionalcommits.org/) (e.g., `feat(reminders): ...`, `fix(riot): ...`, `docs(readme): ...`).
