# Legal notices (ROADMAP Phase 0, Fase 1)

Objective: publish the LFPDPPP privacy notices and the terms before scaling real users. Branch: `docs/security-roadmap` (uncommitted; git writes need the user's permission). Test runner: `bun test` (e2e under `test/e2e`).

## Specs

- S1. "Publicar el Aviso de Privacidad Integral (en /es y /en)": pages `privacy.es.html` and `privacy.en.html` under `src/frontend/`, served at `/es/privacy` and `/en/privacy`, with the elements of article 15: "identidad y domicilio del responsable, datos personales tratados (aclarando que los mensajes van cifrados E2EE, pero que almacenas metadatos de cuenta, salas, IDs, recibos de lectura y logs técnicos), finalidades específicas (sin usar frases genéricas de "fines análogos" ...), opciones para limitar el uso/divulgación, mecanismo para ejercer Derechos ARCO y cómo comunicarás cambios al aviso".
- S2. "Referencia explícitamente a la Secretaría Anticorrupción y Buen Gobierno (SABG) y nunca al INAI."
- S3. "Informa las transferencias o encargos de tratamiento a tus proveedores cloud (hosting/base de datos/observabilidad como Render, Neon o Axiom) conforme al artículo 35."
- S4. "En sign-up.es.html y sign-up.en.html, coloca un texto breve con enlace al Aviso Integral que cumpla los requisitos actualizados de la ley: identidad/domicilio, datos que se tratan, finalidades, opciones para limitar uso/divulgación y link al aviso completo."
- S5. "Publicar Términos y Condiciones (terms.es.html / terms.en.html)": "Aclara que el servicio utiliza cifrado del lado del cliente (IndexedDB y llaves locales), por lo que la pérdida de llaves o borrado del navegador impide recuperar el historial cifrado." and "Define reglas de uso aceptable (prohibición de abuso, spam o actividades ilícitas), limitación de responsabilidad por disponibilidad y propiedad intelectual."
- S6. "Confirma que el archivo en tu repositorio incluya la cláusula "AS IS" (sin garantías) y verifica la compatibilidad de licencias de tus dependencias en package.json y bun.lock."
- Data given by the user (L2): responsible "Sergio Elias Arce Roldan"; address "Boleo 50, Felipe Pescador, Cuauhtemoc, CDMX, Mexico"; ARCO email "privacy@komwasai.sergio-arce.me"; domain "komwasai.sergio-arce.me".
- Confirmed (L4): the Valkey provider is Upstash; the service is not limited to adults (minors use it with a parent's or guardian's consent); Mexican law and Mexico City courts govern the terms; vulnerability reports go to the privacy address; ARCO terms of 20 + 15 business days stay.

## Tasks

- T1 (S1-S3) privacy pages + routes + footer links — inline — done
- T2 (S4) simplified notice on sign-up — inline — done
- T3 (S5) terms pages + routes — inline — done
- T4 (S6) license review — inline — done: LICENSE is MIT with "AS IS"; jose, @zxcvbn-ts/core, @zxcvbn-ts/language-common, @upstash/redis MIT; @neon/config, @neon/env Apache-2.0; all compatible with MIT.

## Log

- L1 (2026-12-18, user, verbatim): "Vamos a seguir con la fase 0 del @ROADMAP.md"
- L2 (2026-12-18, user, verbatim): "Sergio Elias Arce Roldan; Boleo 50, Felipe Pescador, Cuauhtemoc, CDMX, Mexico; privacy@komwasai.sergio-arce.me; komwasai.sergio-arce.me"
- L3: `@neon/config`, `@neon/env` and `@upstash/redis` are in package.json dependencies but nothing in `src/` imports them, against the CLAUDE.md runtime-dependency rule. Reported, not changed.
- L4 (2026-12-18, user, verbatim): "Si, en upstash; No es solo para mayores; Si, van a tribunales; los reportes tambien se dirijen ahi; si, dejalo asi. Respecto a los problemas, esta bien que esten esas; commitea los cambios a como creas conveniente" — the 18+ clause was replaced by a parental-consent sentence for minors; the unused dependencies (L3) and the ROADMAP.md formatting stay as they are.
