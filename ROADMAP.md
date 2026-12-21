# Roadmap — Komwasai `v1.0`

This roadmap tracks the concrete engineering and cryptographic work required to move Komwasai from prototype to a stable, auditable `v1.0` release. Every security item maps directly to a verified finding in [`SECURITY.md`](./SECURITY.md).

## Release Phases

### Before migration (breaking point)

The NestJS + Angular migration does not start until every item below is checked. These items are either migration prerequisites or framework-independent client crypto (`src/frontend/messaging/crypto` and `application`, no DOM or HTTP) that moves to Angular as it is, so it is cheaper to close and test now than to rewrite during the migration.

- [x] **Land the current security work**
  - Commit the `security/patches` branch (`F-09`, `F-01`/`F-10`, `F-15`..`F-27`, README and SECURITY updates), open its pull request and merge it to `main` (`2188163`, PR #14), so the migration starts from a green, stable baseline.
- [x] **Lift the framework ban**
  - Update the stack constraints in `CLAUDE.md` ("Do not add frameworks or ORMs", Bun natives only) to allow NestJS and Angular.
- [x] **Record the migration decision**
  - Write the migration feature document in `odd/tasks/nestjs-angular-migration.md`: NestJS vs Elysia outcome, migration order (both backend NestJS and frontend Angular in vertical slices), and how `src/shared/contracts/` stays the single wire contract.
- [x] **Authenticate sender-key envelopes & messages (`F-01`)**
  - Add an Ed25519 signing identity keypair alongside X25519 (non-extractable in IndexedDB).
  - Sign wrapped `chainKey` envelopes (and/or per-message ciphertexts) with the sender's pinned signing key.
  - Reject envelopes that fail signature verification and remove blind cache-overwrite fallback on decrypt failure.
- [x] **Atomic cross-tab `chainIndex` allocation (`F-03`)**
  - Combine `getNextChainIndex` + increment into a single `readwrite` IndexedDB transaction (or coordinate via `navigator.locks`) so concurrent tabs cannot collide on `chainIndex`.
- [x] **Envelope binding & key hygiene (`F-04`, `F-05`)**
  - Pass local `selfId` (never server-supplied `envelope.recipientId`) into `unwrapChainKey` AAD.
  - Add `deleteRoomKeys` / `pruneEpochKeys` to `KeyStore` and invoke them on room leave and epoch rotation.
- [x] **Own-key notice when the roster omits `selfId` (`F-20`)**
  - Check the own roster entry before the missing-published-key check in `EpochKeeper.ensureEpoch`, and add a regression test for both roster shapes.
- [x] **Per-message symmetric hash ratchet (`F-02`)** _(optional before the migration: large, but also pure crypto)_
  - Derive `(nextChainKey, messageKey)` via HKDF on each send/receive step and overwrite the prior `chainKey` immediately.
  - Handle bounded out-of-order delivery with a capped skipped-message-key window.

### Phase 0 - Legality

Fase 1: Fundamentos Legales y Documentación Visible (Prioridad Alta)

Objetivo: Cumplir con el principio de información de la nueva LFPDPPP antes de recibir o escalar usuarios reales.

    Publicar el Aviso de Privacidad Integral (en /es y /en):

        Crea páginas estáticas privacy.es.html y privacy.en.html (siguiendo tu estructura actual en src/frontend/).

        Incluye los elementos obligatorios del artículo 15: identidad y domicilio del responsable, datos personales tratados (aclarando que los mensajes van cifrados E2EE, pero que almacenas metadatos de cuenta, salas, IDs, recibos de lectura y logs técnicos), finalidades específicas (sin usar frases genéricas de "fines análogos", ya que la ley de 2025 los eliminó), opciones para limitar el uso/divulgación, mecanismo para ejercer Derechos ARCO y cómo comunicarás cambios al aviso.

        Referencia explícitamente a la Secretaría Anticorrupción y Buen Gobierno (SABG) y nunca al INAI.

        Informa las transferencias o encargos de tratamiento a tus proveedores cloud (hosting/base de datos/observabilidad como Render, Neon o Axiom) conforme al artículo 35.

    Agregar el Aviso de Privacidad Simplificado en el flujo de registro:

        En sign-up.es.html y sign-up.en.html, coloca un texto breve con enlace al Aviso Integral que cumpla los requisitos actualizados de la ley: identidad/domicilio, datos que se tratan, finalidades, opciones para limitar uso/divulgación y link al aviso completo.

    Publicar Términos y Condiciones (terms.es.html / terms.en.html):

        Aclara que el servicio utiliza cifrado del lado del cliente (IndexedDB y llaves locales), por lo que la pérdida de llaves o borrado del navegador impide recuperar el historial cifrado.

        Define reglas de uso aceptable (prohibición de abuso, spam o actividades ilícitas), limitación de responsabilidad por disponibilidad y propiedad intelectual.

    Revisar la licencia de código abierto (LICENSE):

        Confirma que el archivo en tu repositorio incluya la cláusula "AS IS" (sin garantías) y verifica la compatibilidad de licencias de tus dependencias en package.json y bun.lock.

Fase 2: Derechos ARCO y Control del Usuario en la App

Objetivo: Que tu sistema permita ejecutar los derechos legales de forma técnica, gratuita y verificable.

    Designar un canal o responsable de datos personales (Art. 29):

        Configura un correo específico (por ejemplo, privacidad@tu-dominio) visible en el Aviso de Privacidad para recibir solicitudes de Acceso, Rectificación, Cancelación y Oposición.

    Implementar flujo de eliminación de cuenta (Cancelación):

        Agrega un endpoint y botón en la UI para que el usuario pueda eliminar su cuenta y sus datos asociados en PostgreSQL, invalidar sus sesiones en Valkey y limpiar su almacenamiento local en IndexedDB.

    Garantizar limpieza local al cerrar sesión:

        Verifica que sign-out limpie o aísle correctamente las llaves y datos sensibles en IndexedDB (especialmente en equipos compartidos) para complementar tus pruebas actuales en user-scoped-databases.test.ts.

    Implementar exportación básica de datos (Acceso):

        Si escalas a producto público o tienes usuarios en la UE (GDPR), añade una opción para que el usuario descargue sus metadatos de cuenta en JSON.

Fase 3: Hardening Técnico, Minimización de Datos y Logs

Objetivo: Cumplir con el artículo 18 de la LFPDPPP (medidas de seguridad administrativas, técnicas y físicas proporcionales al riesgo) y evitar brechas.

    Auditar axiom.logger.ts (Minimización en logs):

        Asegúrate de que nunca se envíen a Axiom contraseñas, tokens JWT, headers Cookie / Authorization, cuerpos de mensajes cifrados ni llaves criptográficas.

        Evalúa truncar o anonimizar direcciones IP en logs después de aplicar rate-limiting.

    Definir política de retención de datos:

        Establece cuánto tiempo se guardan los logs en Axiom, los mensajes cifrados en PostgreSQL y las revocaciones en Valkey, para no conservar datos indefinidamente sin finalidad.

    Asegurar cookies estrictamente necesarias:

        Mantén únicamente cookies de sesión/autenticación (HttpOnly, Secure, SameSite). Mientras no agregues analítica de terceros o píxeles publicitarios, tu fricción regulatoria bajo GDPR y LFPDPPP es mucho menor.

    Validar controles criptográficos:

        Documenta en un SECURITY.md qué algoritmos, tamaños de llave y esquema de key pinning usa el cliente, además de un correo de contacto para divulgación responsable de vulnerabilidades.

Fase 4: Respuesta a Incidentes y Gobernanza (Operación Continua)

Objetivo: Estar listo para reaccionar ante una brecha de seguridad.

    Plan mínimo de respuesta a vulneraciones:

        Define pasos claros si detectas acceso no autorizado a PostgreSQL, Valkey o Axiom: contención (rotación de secretos JWT/DB), evaluación de impacto y notificación inmediata a los usuarios afectados si se comprometen sus derechos patrimoniales o morales (y notificación a la autoridad cuando aplique).

    Contrato/Términos de Encargados de Tratamiento (DPA):

        Descarga y archiva los Data Processing Agreements (DPA) de tus proveedores de nube (Neon, Render, Axiom, etc.), ya que actúan como personas encargadas por tu cuenta.

    Seguimiento regulatorio:

        Dado que a finales de 2026 el nuevo Reglamento de la LFPDPPP aún seguía pendiente de publicación oficial en el DOF, revisa periódicamente las actualizaciones que emita la SABG para ajustar plazos o formatos si llegaran a cambiar.

### Phase 1 — Cryptographic Integrity & Identity Verification (v1.0 Blockers)

Close all high/medium client-side E2EE defects and make TOFU verifiable by humans.

`F-01`, `F-03`, `F-04` and `F-05` moved to [Before migration](#before-migration-breaking-point).

- [ ] **Out-of-band Safety Numbers / Fingerprints UI (`F-06`)**
  - Compute deterministic human-readable fingerprints from pinned identity public keys.
  - Expose a verification view per member/room so users can verify identities before approving a key change in TOFU.

### Phase 2 — Forward Secrecy & Key Lifecycle

Limit the blast radius of a future device or key compromise.

`F-02` moved to [Before migration](#before-migration-breaking-point).

- [ ] **Automatic periodic epoch rotation**
  - Rotate room epochs on message-count or time thresholds in addition to membership changes (`room.rotated`).

### Phase 3 — Production Operability & v1.0 Polish

Harden observability and release readiness.

- [ ] **Axiom observability hardening**
  - Add optional `AXIOM_ENDPOINT` env support (US/EU regions).
  - Log a structured `stderr` warning when Axiom ingest returns `!res.ok` or times out so delivery failures are never silent.
- [ ] **v1.0 Release verification**
  - Full unit, integration, E2E, and k6 sabotage-probe suite green on CI.
  - Re-audit Phase 1 & Phase 2 changes and update the [`SECURITY.md`](./SECURITY.md) findings ledger.

---

## Post-v1.0 (Deferred / Backlog)

Explicitly out of scope for `v1.0` to keep the initial stable release small and auditable:

- **Encrypted key backup & recovery (`F-07`)**: Opt-in passphrase-encrypted identity backup (Argon2id + AES-256-GCM) for restoring history across devices.
- **Multi-device support (`F-07`)**: Per-device subkeys under a single user identity.
- **At-rest encryption for local search cache (`F-08`)**: Passphrase-derived wrapping for `LocalMessageStore` and optional key wipe on sign-out.
