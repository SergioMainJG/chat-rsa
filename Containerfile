# Production image of the chat-rsa monolith (NestJS 12 + Angular 22 on Node 26).
#
#   podman build --platform linux/amd64 -t chat-rsa:latest .
#
# Follows https://docs.nestjs.com/deployment: multi-stage build (Bun installs workspaces, Node 26
# compiles Angular into apps/api/public and NestJS into apps/api/dist), slim Node 26 runtime
# running as unprivileged user `node` (UID 1000). Postgres and Valkey are external services.

ARG NODE_VERSION=26
ARG BUN_VERSION=1.4.4

# --- Bun binary stage --------------------------------------------------------------------------
FROM docker.io/oven/bun:${BUN_VERSION}-alpine AS bun

# --- Builder: install all workspace deps and build Angular + NestJS ----------------------------
FROM docker.io/library/node:${NODE_VERSION}-alpine AS build
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app

COPY package.json bun.lock bunfig.toml ./
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
RUN bun install --frozen-lockfile --ignore-scripts

COPY packages/contracts ./packages/contracts
COPY apps/api ./apps/api
COPY apps/web ./apps/web

RUN bun run --cwd apps/web build && bun run --cwd apps/api build

# --- Production dependencies only --------------------------------------------------------------
FROM docker.io/oven/bun:${BUN_VERSION}-alpine AS prod-deps
WORKDIR /app

COPY package.json bun.lock bunfig.toml ./
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
RUN bun install --frozen-lockfile --production --ignore-scripts

# --- Runtime: slim Node 26 image, non-root `node` user (UID 1000) ------------------------------
FROM docker.io/library/node:${NODE_VERSION}-alpine
WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000

COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=prod-deps --chown=node:node /app/apps/api/node_modules ./apps/api/node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node sql ./sql
COPY --chown=node:node packages/contracts ./packages/contracts
COPY --chown=node:node apps/api/package.json ./apps/api/package.json
COPY --from=build --chown=node:node /app/apps/api/dist ./apps/api/dist
COPY --from=build --chown=node:node /app/apps/api/public ./apps/api/public

USER node

EXPOSE 3000

# Exec form: Node is PID 1 and receives SIGTERM directly for NestJS graceful shutdown hooks.
CMD ["node", "apps/api/dist/main.js"]
