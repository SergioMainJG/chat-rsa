# NestJS + Angular Migration Decision

Objective: record the architectural and sequencing decisions before starting the migration from vanilla Bun + TypeScript to **NestJS** (backend) and **Angular** (frontend). Baseline: `main` at `2188163` (all pre-migration E2EE security patches `F-01`..`F-05`, `F-09`, `F-10`, `F-15`..`F-27` landed and verified).

## Specs

- **S1 — Backend framework decision (NestJS vs Elysia).**
  - **Chosen:** **NestJS** over Elysia.
  - **Rationale:**
    - NestJS provides first-party, battle-tested primitives for modules, dependency injection, guards, pipes, exception filters, WebSockets, OpenAPI, configuration, and testing (`@nestjs/testing`) that map directly onto Komwasai's existing Screaming + Clean Architecture (`domain` → `application` → `infrastructure` → `presentation`) without coupling domain or application layers to framework internals.
    - Elysia is tightly coupled to Bun-specific routing/plugin conventions and has a smaller ecosystem for enterprise auth/validation/WebSocket patterns.
    - Existing backend `domain/` and `application/` layers remain pure TypeScript and move behind NestJS modules/controllers/gateways via DI tokens instead of being rewritten.
- **S2 — Migration order (both: NestJS backend + Angular frontend).**
  - **Chosen:** **Both** (coordinated backend + frontend migration, sliced by vertical feature rather than freezing one side while rewriting the other).
  - **Sequencing principle:**
    1. Establish the workspace/project structure so both NestJS and Angular compile, lint, and test against the shared contract package (`S3`).
    2. Migrate vertical slices end-to-end while keeping the wire contract unchanged so existing e2e/integration/k6 suites remain valid as regression oracles:
       - Slice 1: Shared infrastructure, health/config/security headers, i18n routing, and public/legal pages.
       - Slice 2: Auth (`sign-up`, `sign-in`, `refresh`, `sign-out`, cookies, session revocation, password-strength worker, rate limits).
       - Slice 3: Messaging REST + WebSocket `/ws` gateway + Angular chat UI wrapping the existing framework-independent client crypto (`src/frontend/messaging/crypto/`, `src/frontend/messaging/connection/`, `src/frontend/messaging/search/`, `src/frontend/messaging/application/`).
    3. Post-migration security enhancements (`F-06` safety numbers, `F-11` room invitations/consent, `F-12` canonical NFKC usernames, `F-08` encrypted local cache, `N-01`..`N-03` deployment leads, and Phase 0 legal pages/ARCO flows) are implemented directly on the NestJS + Angular stack.
- **S3 — Single wire contract (`src/shared/contracts/`).**
  - `src/shared/contracts/` remains the single source of truth for all HTTP and WebSocket payloads shared between NestJS and Angular:
    - `auth.contract.ts`
    - `error.contract.ts`
    - `messaging.contract.ts`
    - `messaging.socket.contract.ts`
  - `src/shared/i18n/i18n.locale.ts` stays shared for locale negotiation and route prefixes (`/es`, `/en`).
  - Neither NestJS DTOs nor Angular services duplicate wire types independently: NestJS validation schemas/DTOs and Angular typed HTTP/WS clients consume and conform to `src/shared/contracts/` (as a shared workspace package or path-mapped shared directory).
  - Any wire-contract change updates `src/shared/contracts/` first and is verified by both backend and frontend typechecks in the same change.
- **S4 — Client crypto portability.**
  - `src/frontend/messaging/crypto/` (Web Crypto X25519 + Ed25519 + HKDF-SHA256 ratchet + AES-256-GCM + IndexedDB v4 `KeyStore`) and `src/frontend/messaging/application/` (`EpochKeeper`, `EnvelopeCache`, `ChatController` core) have zero DOM or HTTP-client framework dependencies and move into Angular services as-is, preserving all existing unit tests.

- **S5 — Implementation guide.** `migration_specification.md` (repository root) is the verbatim, binding guide for versions, packages and rules: "Backend: `NestJS@12.7.3`", "Frontend: `Angular@22.3.4`", "TanStack (Angular): `Query`, `Virtual`, `Pacer`", "Validation / Contracts: `Arktype@3.0` (precompiled with `@ark/aot`, Standard Schema end-to-end)". Workers read it in full together with this document.
- **S6 — Runtime.** Node 26 runs NestJS and the Angular toolchain; Bun stays as the package manager (workspaces). Tests follow the guide: Vitest (unit/integration), `@playwright/test` (e2e), k6 (load).
- **S7 — WebSocket transport.** "`@nestjs/websockets` + `@nestjs/platform-socket.io`" wins over the raw `/ws` + `chat-rsa.v1` contract: `messaging.socket.contract.ts`, the WS e2e tests and `test/load/messages.load.ts` are rewritten for Socket.IO in slice 3 (contract change, high-risk item 3, its own commit).
- **S8 — Layout.** Bun workspaces: `apps/api` (NestJS), `apps/web` (Angular), `packages/contracts` (wire contract + `i18n.locale.ts`). The current `src/` app stays as the functional reference until slice 3 retires it; `src/shared/contracts/*` become re-exports of `packages/contracts` so there is one source.

## Tasks

| ID  | Specs                      | Route  | Status                                                                                                                                                                                             | Commit                                     |
| --- | -------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| T1  | S1–S4                      | inline | done                                                                                                                                                                                               | —                                          |
| T2a | S3, S8                     | inline | done (Bun workspaces + `packages/contracts`, `src/shared` re-exports)                                                                                                                              | —                                          |
| T2b | S5, S6                     | inline | done (`apps/api` NestJS 12.7.3 scaffold: Arktype config, health, serve-static `/api` exclude)                                                                                                      | —                                          |
| T2c | S5, S6                     | inline | done (`apps/web` Angular 22.3.4 zoneless scaffold, Tailwind v4 + daisyUI CSS-first, built into the API's `public`)                                                                                 | —                                          |
| T2d | S5                         | inline | done (docs: `MIGRATION_STATUS.md`, `CLAUDE.md` commands)                                                                                                                                           | —                                          |
| T3  | S2, S3, S5, S6, S8         | inline | done (vertical slice 1: security headers/CSP/CSRF/CORS, AsyncLocalStorage, `@nestjs/i18n`, 302 redirects, `@angular/localize` + `@angular/aria` public/legal pages, Playwright + AXE)              | `f7a6fd1`, `73f23f2`, `a0c1d02`, `cc48630` |
| T4  | S2, S3, S5, S6, S8         | inline | done (vertical slice 2: Drizzle + pg, Valkey cache, Throttler, `@nestjs/authentication` + `@nestjs/authorization`, auth endpoints, Angular Signal Forms + ArkType + guards, Playwright + AXE)      | `50cd604`, `e39213c`, `f308d50`            |
| T5  | S2, S3, S4, S5, S6, S7, S8 | inline | done (vertical slice 3: Socket.IO contract, NestJS Messaging REST + Socket.IO + Outbox/Idempotency/Resilience, ported E2EE crypto + Angular Chat with TanStack Query/Virtual/Pacer + CDK DragDrop) | `85a89f7`, `351951a`, `cf71c18`, `490a677` |
| T6  | S5, S6, S8                 | inline | done (deployment cutover: multi-stage Node 26 `Containerfile`, `render.yaml`, `.containerignore`, `main.ts` production hardening, CI Playwright + AXE, `image-smoke.sh`)                           | see `git log`                              |

## Log

- **L1 (2026-12-20, owner's decision):** Approved recording the migration decision with NestJS (over Elysia), migrating both backend (NestJS) and frontend (Angular), and keeping `src/shared/contracts/` as the single wire contract ("Si, hazlo (ambos)"). Pre-migration breaking point in `ROADMAP.md` is now complete on `main` (`2188163`).
- **L2 (owner's request, verbatim):** "Empieza la migración en una nueva rama, usa como guía especifica. Si te quedas sin tokens, escribe el progreso en un archivo MIGRATION_STATUS.md" (guide: `migration_specification.md`).
- **L3 (owner's decisions):** Runtime "Node 26 para Nest y Angular; Bun solo como package manager"; WebSocket "socket.io, como la guía (cambia el contrato)"; Layout "Workspaces: apps/api, apps/web, packages/contracts"; pending main changes "Commitearlos como primer commit docs de la rama" → `92cab89` on `feat/nestjs-angular-migration` (slice boundary: docs only, 1297 lines of owner-authored docs).
- **L4 (evidence):** T2a–T2c verified with `bun run verify` (old app 874 unit tests, api 8 unit + 3 e2e, web 2), a manual `node dist/main.js` run (`/api/health` 200, `/api/nope` JSON 404, `/` index.html, `PORT=abc` fails fast) and `podman build` of the unchanged Bun image after each step. Slice boundary: one commit per task.
- **L5 (evidence):** independent verify of `92cab89..ea3e261`: S3, S5, S6, S8 met; item 5 CI met, image build verified only by the writer's local `podman build`. Native review stopped three times with `lens_context_budget_exceeded` (no authority created); it needs smaller candidates, which is the owner's call. Advisories are listed in `MIGRATION_STATUS.md`.
- **L6 (evidence):** T3 (Slice 1) verified with `bun fmt --check`, `bun lint --max-warnings 0`, `bun run verify` (old app unit tests, api 14 unit + 10 e2e, web 5 unit), `build:api`, `build:web` (`/es` & `/en`), and `bun run test:playwright` (10/10 Chromium E2E + AXE WCAG AA). Independent verifier (items 2 & 5) caught 3 CSP/fragment blockers on `8ccb7dc..a0c1d02`, all fixed in `cc48630` and confirmed **PASS** on focused recheck.
- **L7 (evidence):** T4 (Slice 2) verified with `bun fmt --check`, `bun lint --max-warnings 0`, `bun run verify` (old app unit tests, api 16 unit + 15 e2e, web 8 unit), `build:api`, `build:web`, and `bun run test:playwright` (16/16 Chromium E2E + AXE WCAG AA). Independent verifier (items 2 & 5) on `91dde98..f308d50` returned **PASS** (0 blockers, 3 advisories recorded in `MIGRATION_STATUS.md`).
- **L8 (evidence):** T5 (Slice 3) verified with `bun fmt --check`, `bun lint --max-warnings 0`, `bun run verify` (old app unit tests, api 16 unit + 17 e2e, web 10 unit including real E2EE `SenderKeySession` round-trip), `build:api`, `build:web`, and `bun run test:playwright` (16/16 Chromium E2E + AXE WCAG AA). Independent verifier (items 2, 3, 4 & 5) caught 2 blockers on `53fdadd..cf71c18` (Socket.IO CSWSH and `ChatPage` encrypt/decrypt wiring), both fixed in `490a677` and confirmed **PASS** on focused recheck.
- **L9 (evidence):** T6 (Deployment cutover) verified with `bun fmt --check`, `bun lint --max-warnings 0`, `bun run verify`, `bun run build`, `bun run test:playwright` (16/16), and a live `NODE_ENV=production node apps/api/dist/main.js` smoke test on Node v26.3.1 (`/api/health` 200, `/api/nope` 404, `/` 302, `/es/` 200, `/en/chat` 200, `/robots.txt` 200, JSON logs, SIGTERM exit 0). Local `podman build` hit a pre-existing `docker.io` 401 auth error; legacy `src/` kept until owner confirms destructive removal.
