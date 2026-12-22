#!/usr/bin/env bun
// Manages the local Podman pod: Postgres + Valkey from upstream images, and the NestJS + Angular
// monolith built from `Containerfile` (Node 26).
import { $ } from 'bun';

const POD = 'chat-rsa';
const ROOT = new URL('..', import.meta.url).pathname;

const IMAGES = {
  app: `${POD}:local`,
  cache: 'docker.io/valkey/valkey:9.2-alpine',
  database: 'docker.io/library/postgres:18-alpine',
} as const;

// Host-side ports; container ports stay at their upstream defaults inside the pod.
const HOST_PORTS = {
  app: Bun.env.POD_APP_PORT ?? '3001',
  cache: Bun.env.POD_CACHE_PORT ?? '6380',
  database: Bun.env.POD_DB_PORT ?? '5433',
} as const;

// Postgres (static chat:chat credentials) and Valkey (no password) are published on loopback only,
// so no network peer can reach them. The app defaults to loopback too; set POD_APP_BIND=0.0.0.0 to
// open it to the LAN (e.g. to try the chat from a phone).
const LOOPBACK = '127.0.0.1';
const APP_BIND = Bun.env.POD_APP_BIND ?? LOOPBACK;

async function podExists(): Promise<boolean> {
  const { exitCode } = await $`podman pod exists ${POD}`.nothrow().quiet();
  return exitCode === 0;
}

/**
 * The browser reaches the app on the host port, not the container's 3000, so that origin must be
 * allowed (CSRF check). `.env` (loaded by Bun here) can override it, e.g. with a tunnel URL.
 */
const APP_ORIGINS =
  Bun.env.APP_ORIGINS ?? `http://localhost:${HOST_PORTS.app},http://127.0.0.1:${HOST_PORTS.app}`;
const LOCAL_DEV_JWT_SECRET =
  Bun.env.JWT_SECRET ?? 'local-pod-only-jwt-secret-at-least-32-characters-long';

async function startApp(): Promise<void> {
  await $`podman build -t ${IMAGES.app} -f ${ROOT}Containerfile ${ROOT}`;
  await $`podman run -d --replace --pod ${POD} --name ${POD}-app \
    -e PORT=3000 \
    -e LOG_FORMAT=pretty \
    -e DATABASE_URL=postgres://chat:chat@localhost:5432/chat \
    -e VALKEY_URL=redis://localhost:6379 \
    -e JWT_SECRET=${LOCAL_DEV_JWT_SECRET} \
    -e APP_ORIGINS=${APP_ORIGINS} \
    ${IMAGES.app}`;
}

async function startInfra(): Promise<void> {
  if (!(await podExists())) {
    await $`podman pod create --name ${POD} -p ${APP_BIND}:${HOST_PORTS.app}:3000 -p ${LOOPBACK}:${HOST_PORTS.database}:5432 -p ${LOOPBACK}:${HOST_PORTS.cache}:6379`;
  }
  await $`podman run -d --replace --pod ${POD} --name ${POD}-db \
    -e POSTGRES_USER=chat -e POSTGRES_PASSWORD=chat -e POSTGRES_DB=chat \
    -v ${POD}-pgdata:/var/lib/postgresql \
    -v ${ROOT}sql:/docker-entrypoint-initdb.d:ro \
    ${IMAGES.database}`;
  await $`podman run -d --replace --pod ${POD} --name ${POD}-cache \
    -v ${POD}-valkeydata:/data \
    ${IMAGES.cache}`;
}

const commands: Record<string, () => Promise<unknown>> = {
  down: async () => $`podman pod rm -f --ignore ${POD}`,
  infra: startInfra,
  logs: async () => $`podman pod logs -f ${POD}`,
  status: async () => $`podman pod ps --filter name=${POD}`,
  up: async () => {
    await startInfra();
    await startApp();
  },
};

const command = commands[Bun.argv[2] ?? ''];
if (!command) {
  console.error(`Usage: bun scripts/pod.ts <${Object.keys(commands).join('|')}>`);
  process.exit(1);
}
await command();
