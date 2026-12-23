# chat-rsa (Komwasai)

End-to-end encrypted messaging web application built with vanilla TypeScript on Bun, PostgreSQL, and Valkey. Messages are encrypted client-side using Web Crypto (X25519, HKDF-SHA256, AES-256-GCM) so the server stores only ciphertext.

## Quick Start

1. Install dependencies:

   ```sh
   bun install
   ```

2. Create a `.env` file with a signing secret of at least 32 characters:

   ```sh
   printf 'JWT_SECRET=%s\n' "$(openssl rand -base64 32)" > .env
   ```

3. Start local PostgreSQL and Valkey via Podman:

   ```sh
   bun run pod:infra
   ```

4. Start the development server:

   ```sh
   bun run dev
   ```

5. Open `http://localhost:3000` in your browser.

## Prerequisites and Dependencies

### System Requirements

| Requirement | Version / Image            | Purpose                                                                   |
| ----------- | -------------------------- | ------------------------------------------------------------------------- |
| Bun         | canary (`bun@1.4.4`+)      | Runtime, bundler, test runner, `bun lint`, and `bun fmt`                  |
| Podman      | latest                     | Local PostgreSQL, Valkey, and k6 load-test containers                     |
| PostgreSQL  | `postgres:18-alpine`       | Primary database (managed by `pod:infra` or external)                     |
| Valkey      | `valkey/valkey:9.2-alpine` | Rate limiting and session revocation (managed by `pod:infra` or external) |

### Project Dependencies

Runtime dependencies are intentionally minimal; HTTP, WebSockets, SQL, Redis/Valkey, password hashing (Argon2id), and frontend bundling use Bun built-ins.

| Package                      | Scope       | Purpose                                        |
| ---------------------------- | ----------- | ---------------------------------------------- |
| `jose`                       | Runtime     | HS256 JWT signing and verification             |
| `@zxcvbn-ts/core`            | Runtime     | Password strength evaluation                   |
| `@zxcvbn-ts/language-common` | Runtime     | Common dictionary for password strength checks |
| `@types/bun`                 | Development | Bun runtime type definitions                   |
| `typescript` (`7.1.0-beta`)  | Development | Static type checking via `tsc --noEmit`        |

## Configuration

Bun automatically loads `.env` from the repository root. Only `JWT_SECRET` is required outside `NODE_ENV=test`.

### Application Environment Variables

| Variable                     | Required | Default                                           | Description                                                                                                         |
| ---------------------------- | -------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `JWT_SECRET`                 | Yes      | None (test fallback only when `NODE_ENV=test`)    | HS256 signing secret, minimum 32 characters                                                                         |
| `PORT`                       | No       | `3000`                                            | HTTP server port                                                                                                    |
| `DATABASE_URL`               | No       | `postgres://chat:chat@localhost:5433/chat`        | PostgreSQL connection string                                                                                        |
| `DATABASE_URL_UNPOOLED`      | No       | Empty                                             | Direct (non-pooled) connection used only to apply `sql/index.sql` at startup; falls back to `DATABASE_URL`          |
| `VALKEY_URL`                 | No       | `redis://localhost:6380`                          | Valkey/Redis connection string                                                                                      |
| `APP_ORIGINS`                | No       | `http://localhost:<PORT>,http://127.0.0.1:<PORT>` | Comma-separated allowed origins for CSRF and `/ws` upgrades; first entry is used as the public origin in production |
| `TRUSTED_PROXY_IPS`          | No       | Empty                                             | Comma-separated proxy peer IPs whose `CF-Connecting-IP` header is trusted (`X-Forwarded-For` is always ignored)     |
| `SESSION_MAX_AGE_SECONDS`    | No       | `604800` (7 days)                                 | Absolute session lifetime; refresh is rejected after this age                                                       |
| `RATE_LIMIT_IP_CAPACITY`     | No       | `120`                                             | Per-IP HTTP token bucket capacity                                                                                   |
| `RATE_LIMIT_IP_REFILL`       | No       | `20`                                              | Per-IP HTTP token bucket refill rate (tokens/second)                                                                |
| `RATE_LIMIT_USER_CAPACITY`   | No       | `60`                                              | Per-user HTTP token bucket capacity                                                                                 |
| `RATE_LIMIT_USER_REFILL`     | No       | `10`                                              | Per-user HTTP token bucket refill rate (tokens/second)                                                              |
| `RATE_LIMIT_SIGNIN_CAPACITY` | No       | `10`                                              | Per-account sign-in throttle capacity                                                                               |
| `RATE_LIMIT_SIGNIN_REFILL`   | No       | `0.0333...` (`1/30`)                              | Per-account sign-in throttle refill rate (tokens/second)                                                            |
| `RATE_LIMIT_SIGNUP_CAPACITY` | No       | `5`                                               | Per-IP sign-up bucket capacity, spent on top of the IP bucket (raise it for k6 runs)                                |
| `RATE_LIMIT_SIGNUP_REFILL`   | No       | `0.0166...` (`1/60`)                              | Per-IP sign-up bucket refill rate (tokens/second)                                                                   |
| `AXIOM_TOKEN`                | No       | Empty                                             | Axiom ingest token; structured logs are sent to Axiom only when this and `AXIOM_DATASET` are both set               |
| `AXIOM_DATASET`              | No       | Empty                                             | Axiom dataset that receives the logs                                                                                |
| `AXIOM_ENDPOINT`             | No       | `https://us-east-1.aws.edge.axiom.co`             | Axiom ingest endpoint                                                                                               |

### Local Pod Environment Variables

`scripts/pod.ts` publishes all ports on `127.0.0.1` by default. Port mappings are fixed when the pod is created; run `bun run pod:down` before changing them.

| Variable         | Default     | Description                                                         |
| ---------------- | ----------- | ------------------------------------------------------------------- |
| `POD_APP_PORT`   | `3001`      | Host port mapped to container port `3000`                           |
| `POD_DB_PORT`    | `5433`      | Host port mapped to PostgreSQL port `5432`                          |
| `POD_CACHE_PORT` | `6380`      | Host port mapped to Valkey port `6379`                              |
| `POD_APP_BIND`   | `127.0.0.1` | Host bind address for the app port (set `0.0.0.0` to expose on LAN) |

Database schema initialization (`sql/index.sql`) runs automatically on startup and is idempotent (`IF NOT EXISTS`).

## Development Workflow

### Local Infrastructure

| Command              | Action                                                                         |
| -------------------- | ------------------------------------------------------------------------------ |
| `bun run pod:infra`  | Start PostgreSQL and Valkey containers only (for host `bun run dev` and tests) |
| `bun run pod:up`     | Start PostgreSQL, Valkey, and the containerized app (`oven/bun:canary`)        |
| `bun run pod:status` | Show pod status                                                                |
| `bun run pod:logs`   | Follow logs for all containers in the pod                                      |
| `bun run pod:down`   | Remove the pod and its containers                                              |

Note: `bun run dev` runs `nest start --watch` for `apps/api`; rebuild the web app (`bun run build:web`) to see Angular changes served by the API.

### Verification and Testing

Run the full quality gate before opening a pull request:

```sh
bun run verify
```

Individual commands:

| Command                     | Scope                                                                    | Requires Pod Infra |
| --------------------------- | ------------------------------------------------------------------------ | ------------------ |
| `bun fmt`                   | Format source files                                                      | No                 |
| `bun fmt --check`           | Check formatting without modifying files                                 | No                 |
| `bun lint --max-warnings 0` | Lint source files (zero warnings allowed)                                | No                 |
| `bun run typecheck`         | Run TypeScript (`tsc --noEmit`)                                          | No                 |
| `bun run verify:api`        | `apps/api`: typecheck, Vitest unit and e2e on Node                       | No                 |
| `bun run verify:web`        | `apps/web`: typecheck, Vitest through `ng test`                          | No                 |
| `bun run test:playwright`   | Browser tests (with AXE) against the built API                           | No                 |
| `bun run test:integration`  | Run integration tests (`test/integration/`)                              | Yes                |
| `bun run test:load`         | Run the k6 suites via Podman against a running server (see Load Testing) | Yes                |
| `bun run test:load:probes`  | Run k6 sabotage probes against fake servers                              | No                 |

Run a single test file or case:

```sh
bun test path/to/file.test.ts -t "test name"
```

`bun test` loads `.env` too. If your `.env` points `DATABASE_URL` or `VALKEY_URL` at remote services, override them so integration tests use the local pod:

```sh
DATABASE_URL=postgres://chat:chat@localhost:5433/chat VALKEY_URL=redis://localhost:6380 \
  DATABASE_URL_UNPOOLED= AXIOM_TOKEN= AXIOM_DATASET= bun run test:integration
```

### Load Testing

```sh
bun run test:load [smoke|load|stress] [auth|messages|all]
```

Runs the k6 scripts in `test/load/` from the pinned `grafana/k6` image against `LOAD_BASE_URL` (default `http://localhost:$PORT`), then deletes the users the run created and refills the rate-limit buckets it spent. Every profile signs up more users from one IP than the default sign-up bucket allows, so start the server with `RATE_LIMIT_SIGNUP_*` raised; `stress` and the `messages` `load` profile also need `RATE_LIMIT_IP_*` (and `stress` `RATE_LIMIT_SIGNIN_*`) raised. k6 exits with code 99 when a threshold fails.

### Production

```sh
bun run build && bun run start
```

`bun run build` builds Angular into `apps/api/public` and NestJS into `apps/api/dist`; `bun run start` runs `node apps/api/dist/main.js` with `NODE_ENV=production`.

Build the container image (Postgres and Valkey are not included):

```sh
podman build --platform linux/amd64 -t chat-rsa .
```

It runs `node apps/api/dist/main.js` as the unprivileged `node` user on `node:26-alpine` with `NODE_ENV=production` and `PORT=3000`. Pass `JWT_SECRET`, `DATABASE_URL`, `VALKEY_URL`, and `APP_ORIGINS` with the public URL first.

### Continuous Integration

`.github/workflows/ci.yml` runs on pushes to `main`, on `v*` tags, and on pull requests:

1. `quality`: formatting check (`bun fmt --check`), linting (`bun lint --max-warnings 0`), type checking (`bun run typecheck`), then `verify:api` and `verify:web`.
2. `integration`: runs after `quality` passes, executing the `apps/api` e2e suite, `test:integration`, the builds and Playwright against PostgreSQL and Valkey service containers.
3. `image` (pull requests only): builds the `Containerfile` and smoke-tests it with `.github/scripts/image-smoke.sh`.
4. `publish` (pushes only, after `integration`): builds the image, pushes it to `ghcr.io/<owner>/<repo>` by digest, smoke-tests that digest, and only then tags it (`main`, `latest`, and `sha-<short>` from `main`; `1.2.3`, `1.2`, and `sha-<short>` from a `v1.2.3` tag).
