# Migration status: Bun vanilla → NestJS + Angular

Branch: `feat/nestjs-angular-migration`. Guide: [`migration_specification.md`](migration_specification.md). Specs, tasks and decision log: [`odd/tasks/nestjs-angular-migration.md`](odd/tasks/nestjs-angular-migration.md) (read it before resuming).

## Decisions (owner, L3)

- Runtime: Node 26 runs NestJS and the Angular toolchain; Bun is only the package manager (workspaces).
- WebSocket: Socket.IO (`@nestjs/platform-socket.io`) replaces the raw `/ws` + `chat-rsa.v1` contract. Slice 3 rewrites `messaging.socket.contract.ts`, the WS e2e tests and `test/load/messages.load.ts` in its own commit.
- Layout: `apps/api` (NestJS), `apps/web` (Angular), `packages/contracts` (wire contract + locale negotiation). The old `src/` app stays as the functional reference until slice 3 retires it.

## Done

| Task | What                                                                                                                                                                                             | Commit        |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------- |
| docs | Migration guide and roadmap updates committed                                                                                                                                                    | `92cab89`     |
| T2a  | `packages/contracts` workspace; `src/shared/contracts/*` and `src/shared/i18n/i18n.locale.ts` re-export it                                                                                       | `0e665ed`     |
| T2b  | `apps/api`: NestJS 12.7.3, Arktype env validation (fail fast), `/api` prefix, `GET /api/health` (Terminus), `ServeStaticModule` with `exclude: ['/api/{*path}']`, `@nestjs/observe` (not linked) | `94a74a7`     |
| T2c  | `apps/web`: Angular 22.3.4 zoneless, Vitest, Tailwind v4 CSS-first + daisyUI `komwasai` theme from the original tokens, builds into `apps/api/public`                                            | see `git log` |

`bun run verify` runs the old app's checks plus `verify:api` (typecheck, Vitest unit + e2e) and `verify:web` (typecheck, Vitest). The `Containerfile` still ships the old Bun app; it only copies the workspace manifests so `bun install --frozen-lockfile` works.

## Review status (RDD)

- The T2 range (`92cab89..HEAD`) is high risk: item 5, delivery/environment. It changes the CI quality job (Node 26, `verify:api`, `verify:web`) and the `Containerfile` deps stage (workspace manifests).
- Native review was attempted twice and stopped both times in preflight with `lens_context_budget_exceeded`. No review authority was created, so nothing needs to be abandoned or repaired. The second attempt ran after `ea3e261` untracked the committed `apps/web/.angular/` cache and still did not fit.
- Retrying the same candidate cannot succeed. The provider's continuation is to review it as a chain of smaller commits, each under the budget. How to split it (for example contracts, api, web, CI/Containerfile) is the owner's call when publishing.
- Independent `gentle-ai-verify` verdict: S3, S5, S6 and S8 met, no blockers. Item 5: CI met (Node set up before the frozen install, SHA-pinned). The verifier could not run `podman build` offline. The writer's own `podman build` runs after each task (`chat-rsa:t2a`, `t2b`, `t2c`) passed and the image imported the re-exported contracts. The old app was not booted in the image (it needs Postgres and Valkey).
- The verifier's two proposed regressions were added: nested `/api` 404 for any method and SPA fallback outside `/api` (api e2e), and `src/shared/contracts/contracts.reexport.test.ts`.
- Open advisories, left to the slices that need them:
  - `@ark/aot` precompilation is not wired yet.
  - `@angular/build` and `@angular/cli` are at 22.3.2 (the latest published).
  - `OBSERVE_APP_*` is read outside the Arktype schema.
  - The image grew from 126 MB to 190 MB because the workspaces' prod deps are installed.
  - `@types/node` is ^24 while Node 26 is the runtime.
- Defect found while inspecting the review scope: `dbd5a7b` committed the Angular CLI cache. It was fixed in `ea3e261` (`.angular/` is now gitignored).

## Next

1. **T3, slice 1**: security headers/CSP, i18n routing (`/es`, `/en`, unprefixed 302) with Angular i18n + `@nestjs/i18n`, public home and legal pages with `@angular/aria`, Playwright e2e + AXE.
2. **T4, slice 2**: auth with `@nestjs/authentication` / `@nestjs/authorization`, Drizzle (`drizzle-orm@rc`, `pg`), Valkey cache, throttler, Signal Forms + Arktype.
3. **T5, slice 3**: messaging REST + Socket.IO gateway, outbox, idempotency, resilience, Angular chat with TanStack Query/Virtual/Pacer wrapping the existing crypto.
4. Then: Containerfile/render.yaml per NestJS deployment docs, CI on Node, retire `src/`.

## Notes for whoever resumes

- `ServeStaticModule` picks its loader while providers are created, so e2e tests that need static files build the app with `NestFactory.create`, not `Test.createTestingModule`.
- `ConfigModule.forRoot({ validate })` validates when `app.module` is imported: set `process.env` before importing it in tests.
- Bun uses the isolated linker: each workspace has its own `node_modules`; run tools with `bun run --cwd apps/<app> <script>`.
- `@parcel/watcher`'s build-from-source postinstall stays blocked (prebuilt binaries are used).
- `npx @nestjs/observe link` (run by the owner) links telemetry; until then it sends nothing.
