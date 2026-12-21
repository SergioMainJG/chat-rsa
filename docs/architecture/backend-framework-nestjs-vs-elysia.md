# Backend framework: NestJS vs Elysia

**Status:** decided, NestJS (owner's choice, 2026-12-20). **Scope:** the backend half of the NestJS + Angular migration in [`ROADMAP.md`](../../ROADMAP.md) ("Before migration"). **Basis:** the Archify module diagram (`.archify/architecture-arquitectura-modulos-20261218-014316/candidate.json`, revision `9cf0dd9`) and the open rows of [`SECURITY.md`](../../SECURITY.md).

## Decision

Use **NestJS 12** for the backend. The owner prefers how Nest structures a whole application (modules, dependency injection, guards, interceptors, gateways) and its first-party tooling. Its observability product, NestJS Observe, can replace Axiom: the telemetry vendor becomes the framework's own vendor instead of an unrelated third party.

Elysia stays the documented alternative. It fits Bun better, but leaves more of the application to assemble from separate plugins.

## Facts checked (2026-12-20)

| Fact                                                                                                                                 | Source                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| Latest versions: `@nestjs/core` 12.7.3, `elysia` 1.4.34, `@nestjs/observe` 0.3.31, `@elysiajs/opentelemetry` 1.4.11                  | `npm view`                                                                                     |
| Nest's docs have no Bun chapter; "Platform agnosticism" names Node.js only                                                           | https://docs.nestjs.com/llms.txt, https://docs.nestjs.com/fundamentals/platform-agnosticism.md |
| Nest 12.7.3 runs on Bun 1.5.0 canary: DI by constructor type, an Express route and a `WsAdapter` gateway all answered                | Scratch probe outside the repo (`bun app.ts`)                                                  |
| TypeScript 7.1.0-beta (the repo's `tsc`) emits `design:paramtypes`, which Nest's DI needs                                            | Same probe, `tsc` with `emitDecoratorMetadata`                                                 |
| Nest's WebSocket adapters are socket.io (`IoAdapter`) and `ws` (`WsAdapter`), plus custom adapters; none uses `Bun.serve`            | https://docs.nestjs.com/websockets/adapter.md                                                  |
| First-party Nest packages: `@nestjs/throttler`, `@nestjs/config`, `@nestjs/terminus`, `@nestjs/authentication`, `@nestjs/observe`    | `npm view` (repositories under `github.com/nestjs`)                                            |
| Elysia's rate limiter `elysia-rate-limit` is a community package; `@elysiajs/jwt`, `static`, `html` and `opentelemetry` are official | `npm view` repository URLs                                                                     |
| Elysia's OpenTelemetry plugin exports OTLP spans to any collector, but provides no storage or UI                                     | https://github.com/elysiajs/documentation (`docs/plugins/opentelemetry.md`)                    |

Not verified: NestJS Observe's instrumentation on Bun (it is documented for Node), and a Valkey storage for `@nestjs/throttler`. Prove both before relying on them (see "Before committing to Nest").

## Component by component

The rows follow the Archify components. "Nest" and "Elysia" say what each framework changes in that component.

| Archify component                                                          | Today                                                                                                                                                           | NestJS                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Elysia                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **HTTP & Guards** (`be_http`: `app.server.ts`, `http.guard.ts`, `main.ts`) | `Bun.serve` routes, hand-written guard chain (IP bucket → origin → JWT → user bucket), `SECURITY_HEADERS` spread into every `Response`, zero-trust JSON readers | **Pro:** guards, pipes and interceptors give the chain a fixed place; a global interceptor can add the security headers once instead of in five files. **Con:** runs on Express (or Fastify) over Bun's `node:http` compatibility layer, not `Bun.serve`, so it is slower than today and depends on Bun's compatibility. The 415 JSON-only rule and the 64 KiB cap must be kept explicitly; Nest's body parser accepts other content types by default. | **Pro:** runs on `Bun.serve` directly; handlers still return `Response`, so the guard chain and readers port almost line for line. **Con:** lifecycle hooks are less structured than Nest guards; the chain stays hand-ordered. |
| **User / Auth** (`be_user`)                                                | Use cases behind ports; `Bun.password` argon2id; `jose` HS256; HttpOnly cookie + hint cookie; Valkey revocation; per-account sign-in bucket; zxcvbn worker      | **Pro:** use cases become providers without changing their code; `@nestjs/authentication` (1.0.0) offers a global guard and a timing-safe verify. **Con:** the session design is custom (two cookies, `sid`/`sst`, absolute max age, revocation-aware verifier, sockets closed on sign-out), so most of it stays hand-written; keep the existing ports instead of adopting the package's token format.                                                 | **Pro:** nothing to adapt; `@elysiajs/jwt` is optional. **Con:** no DI: the composition root stays hand-wired, as today.                                                                                                        |
| **Messaging** (`be_messaging`: REST controller + `SocketGateway`)          | Bun native WebSocket: subprotocol `chat-rsa.v1` auth, cookie or bearer, heartbeat close 4008, revocation close 4001, ordered SIGTERM drain                      | **Pro:** `@WebSocketGateway` gives the frames a declarative home. **Con:** the biggest port: `WsAdapter` wraps the `ws` library, so the upgrade auth (subprotocol, origin check, cookie), close codes and drain order need a custom adapter or `handleConnection` logic, and the `takeUntil` revocation pattern for open streams. Re-run `test/e2e/messaging.e2e.test.ts` unchanged as the acceptance test.                                            | **Pro:** `.ws()` sits on Bun's native WebSocket, the same server the gateway uses today, so subprotocol auth and close codes port directly. **Con:** none specific.                                                             |
| **PostgreSQL** (`db_postgres`)                                             | `SQL` from `bun`, raw SQL, `sql/index.sql` applied at startup                                                                                                   | Neutral. Keep Bun `SQL` inside a provider; `@nestjs/drizzle` / `@nestjs/typeorm` are optional and would be a separate decision (an ORM is not needed to migrate).                                                                                                                                                                                                                                                                                      | Neutral. Keep Bun `SQL`.                                                                                                                                                                                                        |
| **Valkey** (`cache_valkey`)                                                | `RedisClient` from `bun`; token buckets in a Lua script clocked by Valkey `TIME` (`F-13`)                                                                       | **Con:** `@nestjs/throttler` counts requests per TTL window, not a token bucket, and its default storage is in memory. Replacing the buckets changes their behaviour and loses the shared Valkey clock from `F-13`. Keep the Lua bucket behind a Nest guard.                                                                                                                                                                                           | **Con:** `elysia-rate-limit` is community-maintained; same advice: keep the Lua bucket.                                                                                                                                         |
| **Axiom Logger** (`obs_axiom`)                                             | Custom `axiom.logger.ts`, optional (`AXIOM_TOKEN`, `AXIOM_DATASET`)                                                                                             | **Pro:** NestJS Observe records requests, errors, traces, logs and releases with no manual spans, and closes `N-03` (the unbounded Axiom flush queue) by deleting `axiom.logger.ts`. **Con:** telemetry still leaves the server, to the Nest team's hosted service, which is pre-1.0 (`0.3.x`); the MCP access is Pro plan and above. Not verified on Bun yet.                                                                                         | **Con:** `@elysiajs/opentelemetry` only exports spans; something still has to store and show them (Axiom accepts OTLP, or a self-hosted Grafana/Jaeger). Axiom, or another vendor, stays.                                       |
| **Shared Contracts & i18n** (`shared_contracts`)                           | Plain TypeScript types shared by frontend and backend                                                                                                           | Neutral: keep `src/shared/contracts/` as the single wire contract; Nest DTOs or schemas validate against it.                                                                                                                                                                                                                                                                                                                                           | **Pro:** Eden can derive a typed client from the routes. With Angular's `HttpClient` the shared types already do the job, so the gain is small.                                                                                 |
| **Frontend** (`fe_*`: auth, chat, crypto, socket/outbox, IndexedDB)        | Bun HTML imports, vanilla TS                                                                                                                                    | Not affected by the backend choice. The pages move to Angular either way, built by the Angular CLI instead of Bun HTML imports. The crypto and connection code is framework-independent and moves as it is.                                                                                                                                                                                                                                            | Same.                                                                                                                                                                                                                           |

## Overall

### NestJS

**Advantages**

- One structure for the whole backend: feature modules match the screaming-architecture folders, and providers replace the hand-wired `app.composition.ts`.
- First-party packages from the same maintainers for configuration, health checks, rate limiting, auth, OpenAPI and observability.
- NestJS Observe replaces Axiom and the custom logger, and removes `N-03` with it.
- Large community and hiring pool; well-known patterns for guards, gateways and testing (`@nestjs/testing`).

**Disadvantages**

- Bun is not a documented runtime: it works today (probe above), but Nest runs through Bun's Node compatibility layer and gives up `Bun.serve` speed.
- The WebSocket gateway, with its custom auth and close codes, is a real rewrite.
- Decorators and DI invite framework code into `domain/` and `application/`. Keep those layers free of `@nestjs/*` imports and wire them in modules only.
- Several defaults conflict with this repo's rules (any content type accepted, `@Post()` answering 201, `@IsOptional()` letting `null` through, `import type` breaking DI). Pin each one with a test.
- Telemetry moves to a pre-1.0 hosted service.

### Elysia

**Advantages**

- Native to Bun: `Bun.serve`, Bun WebSockets, `bun test`, with no compatibility layer.
- The smallest migration: handlers that return `Response` and the current guard chain port almost unchanged.
- No DI container, which keeps the Clean Architecture composition root explicit.

**Disadvantages**

- Fewer official building blocks: rate limiting is community-maintained, and there is no first-party equivalent of Nest's health checks or configuration packages.
- Observability needs OpenTelemetry plus a storage backend, so Axiom, or another vendor, stays.
- Smaller ecosystem and maintainer base than Nest.
- Less structure across a growing codebase: conventions stay this repo's responsibility.

## What the framework covers in `SECURITY.md`

Neither framework closes the open client-side findings. `F-01`..`F-08` and `F-20` live in `src/frontend/messaging/crypto` and `application`, which is why they sit under "Before migration" in the roadmap.

| Finding                                    | NestJS                                                                                    | Elysia                  |
| ------------------------------------------ | ----------------------------------------------------------------------------------------- | ----------------------- |
| `N-03` Axiom flush queue                   | Closed by removing `axiom.logger.ts` in favour of Observe                                 | Stays while Axiom stays |
| `N-02` `/ws` connection caps               | Still custom (gateway `handleConnection`); no first-party cap                             | Still custom            |
| `N-01` `TRUSTED_PROXY_IPS`                 | Still custom: keep ignoring `X-Forwarded-For`; do not turn on Express `trust proxy`       | Still custom            |
| `F-09` sign-up bucket, `F-13` bucket clock | Keep the Valkey Lua bucket behind a guard; `@nestjs/throttler` would change the semantics | Keep the Lua bucket     |
| `F-11`, `F-12` (rooms, names)              | Neutral: domain and SQL changes; only the controllers move                                | Neutral                 |

## Before committing to Nest

These are the checks that would change the decision if they fail. Run them as the first task of the migration feature document:

1. NestJS Observe records a request, an error and a log line from the app running on Bun.
2. A Nest gateway reproduces the socket contract: subprotocol `chat-rsa.v1`, origin check, cookie and bearer auth, close codes 4001 and 4008, SIGTERM drain. Acceptance: `test/e2e/messaging.e2e.test.ts` passes unchanged.
3. The Valkey Lua token bucket runs as a Nest guard, with `test/e2e/user.sign-up-rate-limit.e2e.test.ts` passing unchanged.
4. Telemetry minimisation (ROADMAP Phase 0, "Fase 3"): no passwords, JWTs, `Cookie`/`Authorization` headers, ciphertexts or keys reach Observe. Update the privacy notice and the processors list (Axiom → NestJS Observe).
