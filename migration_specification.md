# Migration: Bun Vanilla to NestJS + Angular

You are an expert in TypeScript, NestJS, Angular, and scalable web application development. Write functional, maintainable, performant, and accessible code following NestJS, Angular, and TypeScript best practices.

## Framework & Library Specifications

- **Backend:** `NestJS@12.7.3`
- **Frontend:** `Angular@22.3.4`
- **TanStack (Angular):** `Query`, `Virtual`, `Pacer`
- **Validation / Contracts:** `Arktype@3.0` (precompiled with `@ark/aot`, Standard Schema end-to-end)

## Architecture

### Monolith (Backend + Frontend)

- The NestJS backend is the single entrypoint of the application and serves the compiled Angular frontend from `/public` using `@nestjs/serve-static`.
- Explicitly configure `exclude: ['/api/{*path}']` (or the global API prefix) in `@nestjs/serve-static` so unknown API routes return a JSON `404` instead of `index.html`.
- Angular manages UI state primarily with Signals, delegating specialized concerns to:
  - **TanStack Query:** Declarative room switching, caching, and fewer boilerplate services.
  - **TanStack Virtual:** Rendering long message histories and logs.
  - **TanStack Pacer:** Outgoing queues, throttling, and debouncing.

## Backend Rules

### Configuration, Validation & Serialization

- Load environment variables with `@nestjs/config` and validate them with **Arktype**. Fail fast on startup if the schema is not satisfied.
- Validate all I/O with **Arktype** (do NOT use `class-validator` or `class-transformer`).
- Serialize all outgoing responses with **Arktype** to prevent leaking sensitive fields.
- Propagate request-scoped state using `AsyncLocalStorage`.
- Manage backend internationalization with `@nestjs/i18n`.

### Data, Messaging & Reliability

- **ORM:** `@nestjs/drizzle` (`drizzle-orm@rc`, `pg`).
- **Cache:** `@nestjs/cache-manager` (`cache-manager`) backed by **Valkey**.
- **Internal Events:** `@nestjs/event-emitter` to decouple secondary effects (e.g., HTTP handlers from WebSockets).
- **WebSockets:** `@nestjs/websockets` + `@nestjs/platform-socket.io`. Use `https://docs.nestjs.com/tutorials/realtime-chat` as a conceptual guide, not a strict recipe.
- **Transactional Outbox:** `@nestjs/outbox` to prevent losing messages if a container crashes after DB persistence.
- **Idempotency:** `@nestjs/idempotency` to prevent duplicate operations when clients retry requests.
- **Server Resilience:** `@nestjs/resilience` strictly on the **server side** (PostgreSQL/Valkey transient errors, retries, circuit breaking, timeouts). Client-side offline handling and `pending-sending` state belong to the Angular outbox (IndexedDB + TanStack Pacer), NOT NestJS.
- **Health Checks:** `@nestjs/terminus` for service readiness/liveness probes.

### Security, Auth & Sessions

- **Authentication & Sessions:** Use `@nestjs/authentication` as the single source of truth for session management, password hashing, and rehashing. Do NOT stack a second overlapping session layer with `express-session` unless a specific plugin requires it; if `express-session` is required, wire it directly to a dedicated Valkey `SessionStore` client rather than going through `@nestjs/cache-manager`.
- **Authorization:** `@nestjs/authorization` to control access to chats, rooms, and resources.
- **HTTP Protection:** Enable `securityHeaders`, `enableCors`, `enableCsrfProtection`, and rate limiting with `@nestjs/throttler`.

### Observability, Docs & Deployment

- **Observability:** `@nestjs/observe`.
- **Private API Docs:** `@nestjs/swagger` + `@scalar/nestjs-api-reference` (`https://scalar.com/products/api-references/integrations/nestjs`). Mount ONLY when `NODE_ENV !== 'production'` or protect behind an internal auth guard / private network check so docs are never exposed publicly.
- **Deployment:** Follow `https://docs.nestjs.com/deployment` when updating `/Containerfile`, `/render.yaml`, and `/.containerignore`.

## Frontend Rules

### Reactivity, State & Data

- Prefer **Signals** over RxJS for reactive state.
- Use **TanStack Query** for declarative, race-safe switching between chats/rooms.
- Use **debounced signals** (or TanStack Pacer) for message search, user search (avoiding API overload), typing indicators, IndexedDB draft autosave, and filters.
- Lazy-load services that are not needed immediately on startup.
- Use **Angular Signal Forms** (`@angular/forms/signals`) for all forms, validating with **Arktype** via Standard Schema.

### UI, Styling & Accessibility

- **Tailwind CSS v4 (CSS-first) + daisyUI** (preserving the project's original visual style):
  - Do NOT create `tailwind.config.js` or `tailwind.config.ts`.
  - Do NOT use v3 directives (`@tailwind base;`, `@tailwind components;`, `@tailwind utilities;`).
  - Configure everything in CSS with `@import "tailwindcss";`, `@theme { ... }`, and `@plugin "daisyui";`.
  - Use canonical v4 utility names (e.g., `outline-hidden`, `shadow-xs`, `bg-linear-to-*`, `shrink-*`, `grow-*`).
- Use directives to reduce repetitive style boilerplate.
- Use `@angular/aria` for accessible public pages outside the authenticated app (homepage, legal pages, etc.).
- Use Angular internationalization packages for translation and localization.
- Use Angular CSS `animate.*` utilities for route transitions, chat animations, and toggles.
- Use `@angular/cdk` drag-and-drop to reorder chats in the sidebar column.
- **Accessibility (mandatory):**
  - MUST pass all AXE checks.
  - MUST meet WCAG AA minimums (focus management, color contrast, ARIA attributes).

### Angular Best Practices

#### General

- Always use standalone components over `NgModules`.
- Do NOT set `standalone: true` inside Angular decorators (default in Angular v20+).
- Do NOT set `changeDetection: ChangeDetectionStrategy.OnPush` explicitly (`OnPush` is the default in Angular v22+).
- Implement lazy loading for feature routes.
- Do NOT use `@HostBinding` or `@HostListener`; place bindings inside the `host` object of `@Component` or `@Directive`.
- Use `NgOptimizedImage` for all static images (note: it does not work with inline base64 images).

#### Components

- Keep components small and focused on a single responsibility.
- Use `input()` and `output()` functions instead of decorators.
- Use `model()` for two-way bound properties (`[(prop)]`) instead of pairing `input()` with `output()`.
- Use `computed()` for derived state and `linkedSignal()` for state derived from multiple reactive sources that must stay synchronized.
- Prefer inline templates for small components; when using external templates/styles, use paths relative to the component TS file.
- Do NOT use `ngClass` or `ngStyle`; use `class` and `style` bindings instead.
- Do NOT import `CommonModule`; import only the specific directives and pipes used by the template (e.g., `AsyncPipe`, `DatePipe`).
- When not using Signal Forms, prefer Reactive Forms over Template-Driven Forms.

#### State Management

- Use signals for local component state and `computed()` for derived state.
- Keep state transformations pure and predictable.
- Do NOT use `mutate` on signals; use `update` or `set` instead.

#### Templates

- Keep templates simple and avoid complex logic.
- Use native control flow (`@if`, `@for`, `@switch`) instead of `*ngIf`, `*ngFor`, `*ngSwitch`.
- Use the `async` pipe when consuming observables.
- Do not assume globals (such as `new Date()`) are available in templates.

#### Services

- Design services around a single responsibility.
- Prefer `@Service` over `@Injectable({ providedIn: 'root' })` for new singleton services (Angular v22+).
- Use `inject()` instead of constructor injection.

## Testing

- **Unit Testing (Vitest):** Domain logic, crypto boundaries, pure functions, and frontend units.
- **Integration Testing (Vitest):** NestJS module wiring, DI, Drizzle + PostgreSQL, and Valkey inside real containers (`pods+containers`).
- **E2E (`@playwright/test`):** Happy and sad paths against the running monolith (use Playwright's native runner; keep Vitest for Unit/Integration).
- **Load / K6:** Measure frontend and backend resilience and find breaking points ("we must break the app").
- **TLA-TS (Phase 2 — scoped):** Restricted strictly to the most critical concurrency state machine (e.g., `outbox` / message `epochs`), NOT the whole codebase during initial migration.
- **Adversarial Review:** Claude must review all tests written by Gemini. Gemini must review all tests written by Claude.

## Reference Guides

- **Angular:**
  - `https://angular.dev/style-guide`
  - `https://angular.dev/guide/zoneless`
  - `https://angular.dev/guide/tailwind`
  - `https://angular.dev/best-practices/security`
  - `https://angular.dev/best-practices/a11y`
  - `https://angular.dev/best-practices/error-handling`
  - `https://angular.dev/best-practices/performance`
  - `https://angular.dev/best-practices/performance/lazy-loaded-routes`
  - `https://angular.dev/best-practices/performance/defer`
  - `https://angular.dev/best-practices/performance/lazy-loading-services`
  - `https://angular.dev/best-practices/performance/image-optimization`
  - `https://angular.dev/best-practices/runtime-performance`
  - `https://angular.dev/best-practices/slow-computations`
  - `https://angular.dev/best-practices/skipping-subtrees`
  - `https://angular.dev/best-practices/profiling-with-chrome-devtools`
  - `https://angular.dev/tools/cli/build`
  - `https://angular.dev/tools/cli/aot-compiler`
  - `https://angular.dev/tools/cli/aot-metadata-errors`
