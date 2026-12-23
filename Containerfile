# Production image of the chat-rsa monolith (NestJS 12 + Angular 22 on Node 26).
#
#   podman build --platform linux/amd64 -t chat-rsa:latest .
#
# Follows https://docs.nestjs.com/deployment: multi-stage build (Bun installs workspaces, Node 26
# compiles Angular into apps/api/public and NestJS into apps/api/dist), slim Node 26 runtime
# running as unprivileged user `node` (UID 1000). Postgres and Valkey are external services.
#
# Base images are pinned by digest (S9 B12): the multi-arch index digest of each tag, so a tag
# that moves upstream cannot change the build. To update, resolve the tag's current index digest
# (`podman manifest inspect` or the registry API `Docker-Content-Digest`) and bump tag and digest
# together; the tag stays in the reference for readability and is ignored when a digest is set.

# --- Bun binary stage --------------------------------------------------------------------------
# oven/bun:1.4.4-alpine
FROM docker.io/oven/bun:1.4.4-alpine@sha256:4cf82f5686b196504fe119db3fcd9185b191f82ece82c40680e597228ec6070a AS bun

# --- Builder: install all workspace deps and build Angular + NestJS ----------------------------
# node:26-alpine
FROM docker.io/library/node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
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
# oven/bun:1.4.4-alpine
FROM docker.io/oven/bun:1.4.4-alpine@sha256:4cf82f5686b196504fe119db3fcd9185b191f82ece82c40680e597228ec6070a AS prod-deps
WORKDIR /app

COPY package.json bun.lock bunfig.toml ./
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
RUN bun install --frozen-lockfile --production --ignore-scripts

# --- Runtime: slim Node 26 image, non-root `node` user (UID 1000) ------------------------------
# node:26-alpine
FROM docker.io/library/node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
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
