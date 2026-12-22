# Migration status: Bun vanilla → NestJS + Angular

Branch: `feat/nestjs-angular-migration`. Guide: [`migration_specification.md`](migration_specification.md). Specs, tasks and decision log: [`odd/tasks/nestjs-angular-migration.md`](odd/tasks/nestjs-angular-migration.md) (read it before resuming).

## Decisions (owner, L3)

- Runtime: Node 26 runs NestJS and the Angular toolchain; Bun is only the package manager (workspaces).
- WebSocket: Socket.IO (`@nestjs/platform-socket.io`) replaces the raw `/ws` + `chat-rsa.v1` contract. Slice 3 rewrites `messaging.socket.contract.ts`, the WS e2e tests and `test/load/messages.load.ts` in its own commit.
- Layout: `apps/api` (NestJS), `apps/web` (Angular), `packages/contracts` (wire contract + locale negotiation). The old `src/` app stays as the functional reference until slice 3 retires it.

## Done

| Task | What                                                                                                                                                                                                                                                                                                                                                                                 | Commit                                                |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| docs | Migration guide and roadmap updates committed                                                                                                                                                                                                                                                                                                                                        | `92cab89`                                             |
| T2a  | `packages/contracts` workspace; `src/shared/contracts/*` and `src/shared/i18n/i18n.locale.ts` re-export it                                                                                                                                                                                                                                                                           | `0e665ed`                                             |
| T2b  | `apps/api`: NestJS 12.7.3, Arktype env validation (fail fast), `/api` prefix, `GET /api/health` (Terminus), `ServeStaticModule` with `exclude: ['/api/{*path}']`, `@nestjs/observe` (not linked)                                                                                                                                                                                     | `94a74a7`                                             |
| T2c  | `apps/web`: Angular 22.3.4 zoneless, Vitest, Tailwind v4 CSS-first + daisyUI `komwasai` theme from the original tokens, builds into `apps/api/public`                                                                                                                                                                                                                                | `dbd5a7b`                                             |
| T3a  | `apps/api`: NestJS 12 `useSecurityHeaders` (CSP/HSTS/X-Frame-Options/Referrer-Policy/COOP) + `Permissions-Policy`, `enableCsrfProtection`, fail-closed `enableCors`, `AsyncLocalStorage` `X-Request-Id`, `@nestjs/i18n`, unprefixed 302 locale redirects, localized `/es` & `/en` static serving                                                                                     | `f7a6fd1`                                             |
| T3b  | `apps/web`: `@angular/localize` (`/es/` & `/en/`), public assets, localized Home (`@angular/aria/accordion` FAQ), Privacy (8 sections) and Terms (7 sections, `data-terms-version="2026-12-18"`)                                                                                                                                                                                     | `73f23f2`                                             |
| T3c  | Playwright + `@axe-core/playwright` E2E & WCAG 2.0/2.1/2.2 AA suite against the built NestJS + Angular monolith; CSP `base-uri 'self'`, `inlineCritical: false`, and `routerLink="./"` fragment fixes                                                                                                                                                                                | `a0c1d02`, `cc48630`                                  |
| T4a  | `apps/api`: `@nestjs/drizzle` (`drizzle-orm@rc`, `pg`), `@nestjs/cache-manager` + `@keyv/valkey`, `@nestjs/throttler`, `@nestjs/authentication` + `@nestjs/authorization`, `AuthModule` (`sign-up`, `sign-in`, `refresh`, `sign-out`, `GET /api/users/:name`), `HttpErrorFilter`                                                                                                     | `50cd604`                                             |
| T4b  | `apps/web`: Angular Signal Forms (`@angular/forms/signals`) + ArkType Standard Schema (`() => schema`), `SignInPage`, `SignUpPage`, `ChatPlaceholderPage`, `@Service()` `AuthService`, `guestOnlyGuard` / `authRequiredGuard`                                                                                                                                                        | `e39213c`                                             |
| T4c  | Playwright + AXE WCAG AA auth suite (`test/playwright/slice2-auth.spec.ts`): guard redirect, Signal Forms validation, zero CSP/console errors across `/es` & `/en` sign-in/sign-up                                                                                                                                                                                                   | `f308d50`                                             |
| T5a  | `packages/contracts`: typed Socket.IO events (`SOCKET_IO_PATH`, `ClientToServerEvents`, `ServerToClientEvents`) added while keeping legacy `/ws` re-exports until `src/` retirement                                                                                                                                                                                                  | `85a89f7`                                             |
| T5b  | `apps/api`: Drizzle messaging schema, `MessagingModule` (11 REST endpoints + `POST /rooms/:roomId/messages` with `@Idempotent()`), Socket.IO `MessagingGateway` (origin-validated against CSWSH), `@nestjs/event-emitter`, `@nestjs/outbox`, `@nestjs/resilience`                                                                                                                    | `351951a`, `490a677`                                  |
| T5c  | `apps/web`: ported Web Crypto E2EE (`src/frontend/messaging/crypto/` → `apps/web/src/app/messaging/crypto/`), `ChatCryptoService` (encrypt/decrypt), `ChatPage` with TanStack Query / Virtual / Pacer + `@angular/cdk/drag-drop` + Signal Forms                                                                                                                                      | `cf71c18`, `490a677`                                  |
| T6   | Deployment cutover: multi-stage Node 26 `Containerfile` (non-root `node` UID 1000), `render.yaml` (`/api/health`), `.containerignore`, `apps/api/src/main.ts` (keep-alive timeouts, clean SIGTERM exit 0), `.github/scripts/image-smoke.sh`, CI Playwright+AXE, root `start`/`dev`/`build` scripts                                                                                   | `e40ec4b`, `92fc669`                                  |
| T6b  | Local Podman runner (`scripts/pod.ts`) builds and runs `Containerfile` (`chat-rsa:local`) with Postgres 18 + Valkey 9.2; `PrettyLogger` + TTY detection (`bun start` pretty in TTY, JSON in non-TTY/prod); Privacy Notice updated from Axiom to NestJS Observe                                                                                                                       | `643622a`, `ec71964`, `45420ee`, `378b9d3`            |
| T6c  | Auth & Chat UI parity + E2EE fixes: restored original 2-column Sign-In/Sign-Up + LFPDPPP notice and original Chat Operate layout; fixed two-browser E2EE (strict envelope wire projection, key-readiness guard, sequential ratchet decrypt, IndexedDB plaintext cache, pre-decrypt flash fix, leave-room errors + key cleanup); silenced `pg` SSL and `InMemoryOutboxStore` warnings | `378b9d3`, `83eb947`, `a8c912b`, `4a1fa73`, `a5daa07` |

`bun run verify` runs the legacy app's checks plus `verify:api` (typecheck, Vitest unit + e2e) and `verify:web` (typecheck, Vitest). `Containerfile` builds and runs the Node 26 NestJS + Angular monolith (`apps/api/dist/main.js` serving `apps/api/public/{es,en}`).

## Review status (RDD)

- The T2 range (`92cab89..HEAD`) is high risk: item 5, delivery/environment. It changes the CI quality job (Node 26, `verify:api`, `verify:web`) and the `Containerfile` deps stage (workspace manifests).
- Native review was attempted twice and stopped both times in preflight with `lens_context_budget_exceeded`. No review authority was created, so nothing needs to be abandoned or repaired. The second attempt ran after `ea3e261` untracked the committed `apps/web/.angular/` cache and still did not fit.
- Retrying the same candidate cannot succeed. The provider's continuation is to review it as a chain of smaller commits, each under the budget. How to split it (for example contracts, api, web, CI/Containerfile) is the owner's call when publishing.
- Independent `gentle-ai-verify` verdict: S3, S5, S6 and S8 met, no blockers. Item 5: CI met (Node set up before the frozen install, SHA-pinned). The verifier could not run `podman build` offline. The writer's own `podman build` runs after each task (`chat-rsa:t2a`, `t2b`, `t2c`) passed and the image imported the re-exported contracts. The old app was not booted in the image (it needs Postgres and Valkey).
- The verifier's two proposed regressions were added: nested `/api` 404 for any method and SPA fallback outside `/api` (api e2e), and `src/shared/contracts/contracts.reexport.test.ts`.
- **T3 (`8ccb7dc..cc48630`) independent verification (items 2 & 5):** initial probe caught 3 blockers (`base-uri 'none'` blocking `<base href="/es/">`, Beasties `inlineCritical` inline `<script>` blocked by `script-src 'self'`, and raw `href="#..."` resolving against `<base href>`). All 3 fixed in `cc48630` with Playwright regression assertions (zero console/pageerror, zero `media="print"` stylesheets, `/es/privacy#arco` fragment check). Focused recheck verdict: **PASS** (10/10 Playwright + AXE WCAG AA).
- **T4 (`91dde98..f308d50`) independent verification (items 2 & 5):** verdict **PASS** (0 blockers, 3 advisories). `verify:api` (16 unit + 15 e2e), `verify:web` (8 unit), and `test:playwright` (16/16 Chromium + AXE WCAG AA) all green.
- **T5 (`53fdadd..490a677`) independent verification (items 2, 3, 4 & 5):** initial review caught 2 blockers (Socket.IO `cors: { origin: true }` CSWSH and `ChatPage` encrypt/decrypt wiring). Both fixed in `490a677` with negative Socket.IO e2e tests (cross-origin, unauthenticated, stale epoch, duplicate idempotency, 403 non-member). Focused recheck verdict: **PASS** (0 blockers).
- Open advisories, left to the slices that need them:
  - Outbox & Idempotency currently use in-memory storage (`relay.enabled: false`); wire PostgreSQL/Valkey stores before production cutover.
  - `test/load/messages.load.ts` still targets legacy `/ws` and should be updated for Socket.IO when retiring `src/`.
  - Password strength (`PasswordStrengthService`) currently runs synchronously on the main thread (bounded to 32 code points + throttled `5/60s`); can be offloaded to `worker_threads` if load tests show contention.
  - Real PostgreSQL + Valkey container integration tests for `DrizzleUsersRepository` and `KeyvValkey` should be added alongside Slice 3's messaging integration suite.
  - `clearSessionHint()` can append `; Secure` when `location.protocol === 'https:'` for consistency with prod `Set-Cookie`.
  - `@ark/aot` precompilation is not wired yet.
  - `@angular/build` and `@angular/cli` are at 22.3.2 (the latest published).
  - `OBSERVE_APP_*` is read outside the Arktype schema.
  - The image grew from 126 MB to 190 MB because the workspaces' prod deps are installed.
  - `@types/node` is ^24 while Node 26 is the runtime.
- Defect found while inspecting the review scope: `dbd5a7b` committed the Angular CLI cache. It was fixed in `ea3e261` (`.angular/` is now gitignored).

## Parity Audit: Remaining Gaps (Legacy `src/` vs Migrated `apps/`)

Audited on 2026-12-21 against `src/backend/` and `src/frontend/` (at `a5daa07`). Home, Privacy, Terms, Sign-In, Sign-Up, all REST routes, HTTP session revocation in Valkey, core E2EE primitives/session, `Containerfile`, and CI smoke test are at parity.

### 1. Critical / Functional Gaps

- [ ] **TOFU identity-key verification & key-conflict warnings (S5 / F-10 / F-01):** `ChatCryptoService` (`apps/web/src/app/messaging/chat-crypto.service.ts`) unconditionally calls `trustIdentityKeys()` instead of `verifyIdentityKeys()`, silently auto-trusting changed keys and dropping `key-conflict` decrypt results. `ChatPage` lacks the key-warning banner, explicit "Trust new key" action, and own-key mismatch / security notices.
- [ ] **Offline outbox, retry queue, and `pending` / `failed` message states (S9):** `ChatPage` sends directly over Socket.IO with no IndexedDB outbox, no optimistic `pending` bubble, no `failed` state, and no retry/re-encrypt on disconnect or stale epoch. `MessagingSocketService` ignores socket `error` events.
- [ ] **Delivery & read receipts in frontend (S7):** Backend supports receipts, but `MessagingApiService` lacks `listReceipts`, `MessagingSocketService` does not listen to `'receipt'`, and `ChatPage` neither emits `delivered`/`read` receipts nor renders `sent`/`delivered`/`read` ticks on own messages.
- [ ] **History pagination ("Load older messages"):** `ChatPage` only fetches the latest 50 messages; wire `nextBefore` cursor pagination and the "Load older messages" button while preserving scroll position.
- [ ] **WebSocket session lifecycle & frame rate limiting:** `MessagingGateway` (`apps/api/src/messaging/messaging.gateway.ts`) stores `expiresAt`/`sessionId` but does not enforce mid-connection expiry, kick active sockets on `signOut`, renew expiry on `refresh`, or enforce a per-socket frame rate limit (`@SkipThrottle()`).
- [ ] **REST-sent message broadcast:** `MessagingGateway` has no `@OnEvent(MESSAGING_EVENTS.MESSAGE_CREATED)` handler, so messages sent via `POST /api/rooms/:roomId/messages` are not broadcast as `message.new` to Socket.IO rooms.
- [ ] **Postgres startup migrations & triggers (`sql/index.sql` + `DATABASE_URL_UNPOOLED`):** `apps/api/src/main.ts` does not apply `sql/index.sql` on startup and `env.config.ts` ignores `DATABASE_URL_UNPOOLED` (declared in `render.yaml`). A fresh database will lack `uuidv7()`, `created_at` generated column, and triggers (`room_members_track` for `key_epoch` rotation, `rooms_min_members_*`, `messages_assert_sender_is_member`).
- [ ] **Live epoch rotation (`room.rotated`):** `ChatPage` invalidates room/member queries on `room.rotated` but does not proactively re-prepare/upload sender-key envelopes for the new epoch or prune old epoch keys.

### 2. UX / Polish Gaps

- [ ] **Auto-scroll to bottom:** `ChatPage` does not stick/scroll to the bottom of `#scrollContainer` when opening a room or sending/receiving messages.
- [ ] **Cross-room local search & clickable results:** `ChatPage` search currently filters only the active room's loaded page and renders non-interactive `<li>` items; legacy searched IndexedDB across all rooms (`roomName · sender · time`) and opened the clicked room.
- [ ] **Mobile drawer focus management & `#room=<id>` URL hash:** Persist active room in the URL hash and move focus to `#rooms-title` / room heading when toggling the mobile rooms view.
- [ ] **Accessibility labels for presence & member count:** Add `sr-only` online/offline status text per member and `"{count} members"` label in the room list.
- [ ] **Composer & session polish:** Guard Enter-to-send against IME composition (`event.isComposing`), enforce `maxlength="4000"`, show a "Sign in" link in the header banner on `unauthorized` socket state, and use `replaceUrl: true` on sign-out redirect.

### 3. Operational / Hardening Gaps

- [ ] **Production stores & rate limiting (`apps/api/src/app.module.ts`):** Replace in-memory `IdempotencyModule`, `OutboxModule` (`relay.enabled: false`), and `ThrottlerModule` with Drizzle/Valkey-backed stores; add per-user (`user:<id>`) and per-username sign-in buckets plus `TRUSTED_PROXY_IPS` / `CF-Connecting-IP` extraction.
- [ ] **Health readiness checks (`apps/api/src/health/health.controller.ts`):** Add PostgreSQL and Valkey readiness indicators instead of empty `this.health.check([])`.
- [ ] **Observe credentials & `zxcvbn` worker:** Avoid literal `'YOUR_APP_KEY'`/`'YOUR_APP_SECRET'` fallback in `ObserveModule.forRoot`, and offload `PasswordStrengthService` (`zxcvbn`) to a worker thread if load tests show event-loop contention.
- [ ] **Strict CSP & WebSocket shutdown drain:** Tighten `'style-src'` if Angular build allows dropping `'unsafe-inline'`, and drain in-flight Socket.IO frames explicitly on `SIGTERM` before closing connections.
- [ ] **CI NestJS integration job:** Run `apps/api` e2e tests against real PostgreSQL + Valkey service containers in `.github/workflows/ci.yml`.

## Next

1. **Close Critical / Functional parity gaps** (Section 1 above) before retiring legacy `src/`.
2. **Close UX / Polish & Operational / Hardening gaps** (Sections 2 and 3 above).
3. **Retire legacy `src/`** (destructive deletion, awaiting owner confirmation): remove `src/`, `test/e2e`, `test/integration`, and update `test/load/messages.load.ts` for Socket.IO + `tsconfig.json` / `package.json` legacy scripts.

## Notes for whoever resumes

- `ServeStaticModule` picks its loader while providers are created, so e2e tests that need static files build the app with `NestFactory.create`, not `Test.createTestingModule`.
- `ConfigModule.forRoot({ validate })` validates when `app.module` is imported: set `process.env` before importing it in tests.
- Bun uses the isolated linker: each workspace has its own `node_modules`; run tools with `bun run --cwd apps/<app> <script>`.
- `@parcel/watcher`'s build-from-source postinstall stays blocked (prebuilt binaries are used).
- `npx @nestjs/observe link` (run by the owner) links telemetry; until then it sends nothing.
