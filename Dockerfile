# syntax=docker/dockerfile:1
FROM node:20-alpine AS builder

RUN corepack enable && corepack prepare pnpm@9.15.4 --activate

WORKDIR /app

# ── Workspace manifests & lockfile ────────────────────────────────────────────
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY dashboard/package.json ./dashboard/package.json
RUN pnpm install --frozen-lockfile

# ── Dashboard build ───────────────────────────────────────────────────────────
COPY dashboard/ ./dashboard/
RUN pnpm build:ui

# ── Production runtime stage (non-root, no devDependencies / nodemon) ─────────
FROM node:20-alpine AS runtime

RUN corepack enable && corepack prepare pnpm@9.15.4 --activate

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY dashboard/package.json ./dashboard/package.json
RUN pnpm install --prod --frozen-lockfile

COPY --from=builder /app/public-react ./public-react
COPY src/ ./src/
COPY assets/ ./assets/
COPY scripts/ ./scripts/

RUN mkdir -p logs data && chown -R node:node /app

USER node

EXPOSE 10000 10001
