# syntax=docker/dockerfile:1
FROM node:22-alpine AS builder

RUN corepack enable && corepack prepare pnpm@9.15.4 --activate

WORKDIR /app

# ── Workspace manifests & lockfile ────────────────────────────────────────────
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY dashboard/package.json ./dashboard/package.json
RUN pnpm install --frozen-lockfile

# ── Dashboard build ───────────────────────────────────────────────────────────
COPY dashboard/ ./dashboard/
RUN pnpm build:ui

# ── Production runtime stage (non-root, backend prod deps only) ───────────────
FROM node:22-alpine AS runtime

RUN corepack enable && corepack prepare pnpm@9.15.4 --activate

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY dashboard/package.json ./dashboard/package.json
RUN pnpm install --prod --frozen-lockfile --filter discord-service-bot

COPY --from=builder /app/public-react ./public-react
COPY src/ ./src/
COPY assets/ ./assets/
COPY scripts/ ./scripts/

RUN mkdir -p logs data && chown -R node:node /app

USER node

EXPOSE 10000 10001

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 10001) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/index.server.js"]
