# ARCO account deletion (LFPDPPP Cancellation)

Feature document for Fase 2's account deletion: a 30-day deactivation with undo, then erasure by a scheduled job. Design and rationale: `docs/design/friend-requests-and-account-deletion.md` §2 (binding). Friend requests (§1) and the ARCO data export are separate features that come after this one (Q5).

## Specs

- **S1 — Deletion request.** `POST /api/account/deletion` with `{ "password": "<current password>" }` through the request guard. The password check spends `signin:<name>` and gives the token back on a derivation-limiter 429 (S9 R13). A wrong password answers `401` and changes nothing. Success answers `204` and clears both cookies (design §2.2).
- **S2 — Deactivation.** On success, set `users.deletion_requested_at`, revoke **every** session of the user (user-level revocation `revoked-user:<id>`, or a check that the account is active, on every request and handshake) and disconnect every socket of the user. While deactivated, lookup and friend or invitation requests treat the account as nonexistent. Membership and messages are kept, and the name stays taken (design §2.3).
- **S3 — Undo.** Signing in during the 30 days answers `account_pending_deletion` with `{ deletionScheduledAt }` and no session. Restoring needs the password again (same limits) and clears `deletion_requested_at` (design §2.3 step 5). Owner's answer to Q9: "Bloqueo corto con opción de deshacer", "30 días".
- **S4 — Erasure job.** Hourly. Users deactivated 30+ days ago are erased in one transaction each (design §2.4):
  - delete their messages and their `nest_outbox` entries (outbox, dead letters, inbox);
  - 1:1 rooms get a fresh `deleted_peer_hash` and become read-only (Q1 "Solo 1:1 (recomendado)", Q2 "Solo lectura (recomendado)"); group rooms get no hash;
  - remove the membership (epoch bump), and delete rooms left with 0 members;
  - insert `reserved_names` for 90 days (Q8 "Reservarlo un tiempo", "90 días");
  - delete the user row, with cascades;
  - then delete the user's Valkey keys, emit `room.member_deleted`, and write the per-room tombstones.
- **S5 — Schema.** `sql/index.sql` changes of design §2.1, all idempotent:
  - `rooms.created_by` nullable with `ON DELETE SET NULL`;
  - `rooms.deleted_peer_hash`;
  - a minimum-members exception for marked rooms;
  - read-only enforcement for marked 1:1 rooms;
  - `users.deletion_requested_at` with its index;
  - `reserved_names`;
  - `room_deleted_members`.
- **S6 — Clients.**
  - The requesting device clears auth state and the user-scoped IndexedDB stores, then shows the erasure date and how to undo.
  - Other devices of the user purge their stores on `401 account_deleted` or the socket `auth_failed` reason.
  - Peers hide the deleted user's messages on `room.member_deleted` or the tombstone, and do not delete them (Q6 "Ocultarlos (recomendado)").
  - A marked 1:1 room shows the hash and is read-only.
  - Every new text exists in es and en.
- **S7 — Privacy notice.** The es and en notices (§3 "Conservación", §6 ARCO) state everything in design §2.6:
  - the 30-day period and the undo option;
  - backups and point-in-time restore;
  - logs;
  - Valkey TTLs;
  - copies on other people's devices, which are hidden, not deleted;
  - devices that never come back online;
  - the name reserved for 90 days.
- **S8 — Legal check (owner).** Confirm the LFPDPPP blocking period and the retention duties (design §2.7). It may change the 30 days, not the mechanism.

## Tasks

| ID  | Specs | Route  | Status  | Commit |
| --- | ----- | ------ | ------- | ------ |
| T1  | S5    | inline | pending | —      |
| T2  | S1–S3 | inline | pending | —      |
| T3  | S4    | inline | pending | —      |
| T4  | S6    | inline | pending | —      |
| T5  | S7    | inline | pending | —      |
| T6  | S8    | owner  | pending | —      |

Risk lines: T1 item 1 (schema of stored data), T2 item 2 (sessions, revocation), T3 item 1 (irreversible erasure). Each of these gets its own commit for native review.

## Log

- **L1 (owner's request, verbatim):** "revisa el docs/design/friend-requests-and-account-deletion.md, en el main. es la propuesta para lo que sigue en las leyes arco y legalidad"; then "añade esas especificaciones o modifica las existentes en ese archivo"; "preguntame 1 por 1 para que las pongas"; "a una nueva rama".
- **L2 (owner's answers, verbatim):** Q1 "Solo 1:1 (recomendado)"; Q2 "Solo lectura (recomendado)"; Q3 "Solo baste ser amigo del invitador y aceptar la solicitud del chat si no se es amigo"; Q4 "Sí, ahora"; Q5 "Borrado + exportación primero (recomendado)"; Q6 "Ocultarlos (recomendado)"; Q7 "Por ahora el prod como tal no existe. asi que se implementen como estan" (no backfill); Q8 "Reservarlo un tiempo", "90 días"; Q9 "Bloqueo corto con opción de deshacer", "30 días".
- **L3 (decision):** branch `feat/arco-account-deletion` from `origin/main` `a3a3f80`; design committed as `6236940`.
