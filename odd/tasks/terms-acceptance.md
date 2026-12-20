# Terms acceptance at sign-up

Objective: sign-up requires accepting the terms and conditions, and the server enforces and records it (version and time) as proof of consent. Branch: `docs/security-roadmap` (git writes need the user's permission). Test runner: `bun test`.

## Specs

- S1. "Ahora empieza a añadir feature de aceptacion de terminos y condiciones una vez se empiecen a registrar en la pagina": the sign-up form has a required checkbox to accept the terms and conditions (and acknowledge the privacy notice), linking both pages, in both locales.
- S2. Option 1 chosen (L2): "La API rechaza el registro si no llega `acceptedTerms: true` y guarda en `users` cuándo aceptó y qué versión de los términos (`terms_accepted_at`, `terms_version`)". Anything but the JSON boolean `true` is a 400 validation error on field `acceptedTerms`, reported together with the other field errors, and nothing is stored.
- S3. "Cambia el contrato de `POST /api/auth/sign-up`, así que hay que actualizar todos los que se registran por API: los scripts k6, los fakes de las sabotage probes y los tests e2e e integración."
- S4. "Agrega dos columnas a `users` con `ALTER TABLE … IF NOT EXISTS`. No toca datos existentes; los usuarios actuales quedan en `NULL`."
- Assumptions: the terms version is the terms page's last-updated date (`2026-12-18`), owned by the server (the client never sends it); the server error message is "You must accept the terms and conditions", translated to Spanish on the page.

## Tasks

- T1 (S2, S4) domain + use case + datasource + schema — inline — done (unit + integration green)
- T2 (S1) sign-up checkbox, form payload, Spanish error — inline — done (unit + e2e green)
- T3 (S3) every programmatic sign-up caller — inline — done (e2e, integration, k6 probes green; the fake auth server refuses sign-ups without acceptedTerms)

## Log

- L1 (2026-12-18, user, verbatim): "Ahora empieza a añadir feature de aceptacion de terminos y condiciones una vez se empiecen a registrar en la pagina"
- L2 (2026-12-18, user, verbatim): "Opcion 1"
- L3: `.env` points `DATABASE_URL` at Neon and `VALKEY_URL` at Upstash, and `bun test` loads `.env`, so the first integration/e2e run (and a baseline run of HEAD) hit those services: `applyUserSchema` added the two nullable columns there, and the tests created and deleted random users and temporary schemas. Later runs pass `DATABASE_URL=postgres://chat:chat@localhost:5433/chat VALKEY_URL=redis://localhost:6380 DATABASE_URL_UNPOOLED=` explicitly (process env wins over `.env`).
- L4: Against the local pod: integration 101/101; e2e 255/256 (`user.sign-in-timing` fails only under full-suite load, passes alone here and at the base); probes 168/169 (the IP-bucket probe likewise passes alone here and at the base).
- L5: Independent verifier: S1–S4 met, no blockers. Its probes are committed as `test/e2e/user.terms-acceptance.e2e.test.ts` (9 pass against the local pod). Two of its advisories were already covered (`user.datasource.integration.test.ts:40`, `legal.pages.e2e.test.ts:78`).
- L6 (2026-12-18, user, verbatim): "No importa, usa la BD de produccion, la limpiare" then "Si, pod local" — tests keep running against the local pod.
