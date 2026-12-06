# syntax=docker/dockerfile:1
FROM node:20-alpine

RUN corepack enable && corepack prepare pnpm@9.15.4 --activate \
 && npm install -g nodemon

WORKDIR /app

# ── Workspace manifests & lockfile ────────────────────────────────────────────
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY dashboard/package.json ./dashboard/package.json
RUN pnpm install --frozen-lockfile

# ── Dashboard build ───────────────────────────────────────────────────────────
COPY dashboard/ ./dashboard/
RUN pnpm build:ui

# ── Bot & assets ──────────────────────────────────────────────────────────────
COPY src/ ./src/
COPY assets/ ./assets/
COPY scripts/ ./scripts/

RUN mkdir -p logs data

EXPOSE 10000 10001
