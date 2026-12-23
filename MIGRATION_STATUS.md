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

- [x] **TOFU identity-key verification & key-conflict warnings (S5 / F-10 / F-01):** `ChatCryptoService` verifies TOFU pins via `verifyIdentityKeys()` (never auto-trusting changed keys), blocks sending on key changes/own-key mismatch, records `key-conflict` notices, and `ChatPage` renders the key-warning banner with explicit "Trust new key" action and security notices.
- [x] **Offline outbox, retry queue, and `pending` / `failed` message states (S9):** `ChatOutboxService` persists outgoing messages in user-scoped IndexedDB as `pending`, reconciles on `message.ack`, retries on reconnect/stale-epoch conflict, and marks permanent refusals `failed` with a manual Retry action. `MessagingSocketService` handles socket `error` events.
- [x] **Delivery & read receipts in frontend (S7):** Added `listReceipts` in `MessagingApiService`, `socket.on('receipt')` in `MessagingSocketService`, automatic `delivered`/`read` emission in `ChatPage`, and `✓ Sent` / `✓✓ Delivered` / `✓✓ Read` status labels on own bubbles.
- [x] **History pagination ("Load older messages"):** Wired `nextBefore` cursor pagination and the "Load older messages" button in `ChatPage` while preserving scroll position.
- [x] **WebSocket session lifecycle & frame rate limiting (`ff1e474`):** `MessagingGateway` schedules mid-connection token expiry, kicks active sockets on `signOut` (`auth.session-revoked`), renews expiry on `refresh` (`auth.session-renewed`), and enforces a per-socket token-bucket frame rate limit (`30` burst, `10/s` refill).
- [x] **REST-sent message broadcast (`ff1e474`):** `MessagingGateway` handles `@OnEvent(MESSAGING_EVENTS.MESSAGE_CREATED)` for REST-originated messages and broadcasts `message.new` to connected Socket.IO rooms.
- [x] **Postgres startup migrations & triggers (`ff1e474`):** `apps/api/src/database/apply-schema.ts` applies `sql/index.sql` on startup using `DATABASE_URL_UNPOOLED` (falling back to `DATABASE_URL`); `Containerfile` copies `sql/` into the runtime image.
- [x] **Live epoch rotation (`room.rotated`):** `ChatPage` prunes stale epoch keys via `pruneOldEpochs()`, refreshes rooms/members, proactively prepares/uploads sender keys for the new epoch, and flushes pending outbox entries.

### 2. UX / Polish Gaps

- [x] **Auto-scroll to bottom:** `ChatPage` sticks/scrolls `#scrollContainer` to the bottom on room open and when new messages arrive within `80px` of the bottom.
- [x] **Cross-room local search & clickable results:** `ChatCryptoService.searchLocalPlaintexts()` searches decrypted messages across all rooms stored on the device, and `ChatPage` renders clickable `<button>` results (`roomName · sender · time`) that open the target room.
- [x] **Mobile drawer focus management & `#room=<id>` URL hash:** Active room is persisted/restored via `#room=<id>` URL hash, and toggling the mobile rooms view moves focus to `#rooms-title` or `[data-room-name]`.
- [x] **Accessibility labels for presence & member count:** Added `sr-only` `(online)` / `(offline)` status labels per member and `members` count label in the room list.
- [x] **Composer & session polish:** Guarded Enter-to-send against IME composition (`event.isComposing`), enforced `maxLength(4000)` in Signal Forms, added the "Sign in" action link in the header banner on `unauthorized` socket state, added bfcache `pageshow` session check, and used `replaceUrl: true` on sign-out redirect.

### 3. Operational / Hardening Gaps

- [x] **Trusted-proxy & per-user rate limiting (`apps/api/src/common/guards/proxy-throttler.guard.ts`):** Keys authenticated requests by `user:<id>` and only honors `CF-Connecting-IP` / `X-Forwarded-For` when the direct peer IP is in `TRUSTED_PROXY_IPS`. (Note: `IdempotencyModule` and `OutboxModule` remain in-memory for single-instance Render deployments; switch to Drizzle/Valkey stores if scaling horizontally.)
- [x] **Health readiness checks (`apps/api/src/health/health.controller.ts`):** Kept `GET /api/health` as fast liveness and added `GET /api/health/ready` probing PostgreSQL (`SELECT 1`) and cache/Valkey.
- [x] **Observe credentials & `zxcvbn`:** `ObserveModule` and `ObserveInstrument` are now enabled only when `OBSERVE_APP_KEY` and `OBSERVE_APP_SECRET` are configured (no placeholder warning at startup). `PasswordStrengthService` stays bounded to 32 code points + throttled `5/60s`.
- [x] **CSP & WebSocket shutdown drain:** `MessagingGateway` implements `BeforeApplicationShutdown` to reject new handshakes/frames, drain in-flight message persistence (up to 5s), and clear expiry timers on `SIGTERM`. `'style-src': ["'self'", "'unsafe-inline'"]` is kept as required by Angular SPA runtime component styles while `script-src 'self'` remains strict.
- [x] **CI NestJS integration job (`.github/workflows/ci.yml`):** Added Node 26 + `bun run --cwd apps/api test:e2e` to the `integration` job alongside Postgres 18 and Valkey 9.2 service containers.

## Security and style audit at `939cb7e` (supersedes the parity claims above)

The parity audit above overstated the result. An independent audit (L10–L12 and S9/S10 in the feature doc) found:

- **High/Medium, being fixed in T7a–T7c:**
  - B2: legacy argon2id accounts always get 401.
  - B1: the scrypt cost (128 MiB per derivation) allows memory and threadpool exhaustion.
  - F1: the plaintext cache skips signature and sender binding (F-22 regression).
  - F2: the key roster is not filtered to room members.
  - B3: a socket opened during sign-out survives revocation.
  - B4: no handshake throttle and no socket cap; reconnecting refills the frame bucket.
  - A1: the outbox is not transactional.
  - A2: the per-account sign-in bucket is lost.
  - A3: zxcvbn runs on the main thread.
- **Low/Info, T7d:** B5–B12, F3–F6, A4–A6 and the advisories (S9).
- **Style, T8:** the colour tokens match. Layout, type scale, breakpoints (1024 instead of 900), focus ring (1.26:1 contrast), invalid states, motion and the home/legal/chat components drifted. The owner chose to restore the original and keep the new FAQ.

## T7j: resilience follow-ups (S9 R13–R27, L21–L22) — paused

Native `review-resilience` of T7a–T7c approved every commit with non-blocking advisories (`review-433e7779b3630582` `fa23a35`, `review-d5e04d5b47aa834f` `f007bbc`, `review-b2f5b243fd39b2c1` `c8e9f43`, `review-fbd29b9668780315` `8f445f4`). The owner's decisions on them became S9 R13–R27 (feature doc, L21–L22).

| Part    | What                                                                                                                                                                                                                                                                                                                | Commit    | Review                                                                                                                           |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------- |
| R13–R16 | Sign-in gives its `signin:<name>` token back on the hashing 429; every Valkey command (rate limiter and HTTP throttler storage) gives up after 1 s and fails closed with 503; refused hashes and strength-worker errors are logged; in-memory limiter capped at 10,000 buckets (LRU); `take(key, policy, cost = 1)` | `40d9955` | `review-1eb93c4aa7f97975` approved                                                                                               |
| R17–R20 | Verified decrypts replace mismatching plaintext records; legacy migration stores ISO `createdAt` and keeps unmigratable legacy DBs; one members refetch per room epoch (F2 kept)                                                                                                                                    | `9f4c7dc` | `review-9dcd087d729c94d8` approved                                                                                               |
| R21     | Gateway logs refusals caused by a failing limiter, revocation store or database (policy refusals are not logged); `isRevoked` logs store failures                                                                                                                                                                   | `eecb7cc` | not due (verify:api green with and without Valkey)                                                                               |
| R22     | CLAUDE.md: give-back, fail-closed 503, bounded limiter, single API instance until a shared Socket.IO adapter exists                                                                                                                                                                                                 | `7943144` | docs                                                                                                                             |
| R23–R27 | Migrated rows pruned from kept legacy DBs; opens skip pending deletes; members refetch with 3 s timeout and 30 s backoff; own-key mismatch detected on decrypt; TOFU merge tested; verifier probes P1–P4                                                                                                            | `674692f` | reviewers approved (`review-aa58f46cb7514d07`) but not acknowledged: another session committed on top before the acknowledgement |

Paused here, unfinished:

- **Uncommitted, incomplete (rate-limited worker):** `apps/web/src/app/messaging/{chat-crypto.service.ts,chat-crypto.spec.ts,legacy-stores.migration.ts,legacy-stores.migration.spec.ts}` and `apps/web/src/app/testing/fake-indexed-db.ts` hold a partial fix for two findings of `review-aa58f46cb7514d07`: R26 clears the own-key notice without having verified the own key (own message, or roster without the own entry; R3-001/R4-001), and a failing delete of migrated legacy rows aborts session setup without the kept-database warning (R3-002). Not verified: read the diff, finish test-first, run `verify:web`, commit.
- **Open advisories:** `chat-outbox.service.ts:95` swallows a failed legacy-row delete without a log; R14 e2e budgets depend on wall-clock time (`auth-resilience.e2e-spec.ts:146`); no test for a failing sign-in give-back (`sign-in-throttle.service.ts:39-47`); the in-memory LRU lets a 10k-key flood refill a victim's `signin:` bucket (no-Valkey deployments only).
- **Close T7j:** mark the T7j row done in the feature doc with these commits, append the Log entry (next free id), and update the Engram topic `odd/nestjs-angular-migration/t7g-resilience`.
- `apps/api/test/messaging-socket-reliability.e2e-spec.ts` is modified by the T7d session (auth.refresh fixes), not by T7j. Gateway order: T7d auth.refresh, then T7k (S9 R28–R29).

## Next

1. **Finish T7j** (above), then T7k and the T7d auth.refresh fixes (other sessions). Legacy `src/` stays as the reference until they land.
2. **Publishing:** the branch holds about 29,900 authored lines in 73 commits since `origin/main`; split it into chained PRs when publishing (owner's call).
3. **Retire legacy `src/`** (destructive deletion, awaiting owner confirmation): remove `src/`, `test/e2e`, `test/integration`, and update `test/load/messages.load.ts` for Socket.IO + `tsconfig.json` / `package.json` legacy scripts.

## Notes for whoever resumes

- `ServeStaticModule` picks its loader while providers are created, so e2e tests that need static files build the app with `NestFactory.create`, not `Test.createTestingModule`.
- `ConfigModule.forRoot({ validate })` validates when `app.module` is imported: set `process.env` before importing it in tests.
- Bun uses the isolated linker: each workspace has its own `node_modules`; run tools with `bun run --cwd apps/<app> <script>`.
- `@parcel/watcher`'s build-from-source postinstall stays blocked (prebuilt binaries are used).
- `npx @nestjs/observe link` (run by the owner) links telemetry; until then it sends nothing.
