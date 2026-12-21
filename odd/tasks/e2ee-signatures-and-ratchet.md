# E2EE signatures and per-message ratchet (`F-01`, `F-02`)

Objective: authenticate sender-key envelopes and messages with Ed25519 (`F-01`) and replace the static per-epoch `chainKey` with an HKDF hash ratchet (`F-02`). Branch: `security/patches` (work-unit commits only with the owner's approval per commit). Delivery: `ask-on-risk`. Test runner: `bun test` (`bun run verify`; DB-backed suites against the local pod).

## Specs

- **S1 — Signing identity (`F-01`).** ROADMAP: "Add an Ed25519 signing identity keypair alongside X25519 (non-extractable in IndexedDB)."
  - The private signing key is a non-extractable `CryptoKey` in `chat-rsa.keys.<userId>` (IndexedDB version 3 added signing keys; version 4 added `skippedKeys` for `F-02`). An identity created before version 3 gets a signing pair and republishes it.
  - `PUT /api/keys/identity` accepts and stores the Ed25519 public key (32 bytes); `GET /api/rooms/:roomId/keys` returns it; `src/shared/contracts/messaging.contract.ts` carries it.
  - TOFU pins the signing key with the X25519 key: a changed signing key raises the same key-change notice (`S5` of `messages.md`) and the own roster entry is checked as in `F-10`.
- **S2 — Signed envelopes (`F-01`).** ROADMAP: "Sign wrapped `chainKey` envelopes (and/or per-message ciphertexts) with the sender's pinned signing key." and "Reject envelopes that fail signature verification and remove blind cache-overwrite fallback on decrypt failure."
  - Every envelope carries a 64-byte `signature` over its routing and payload fields (`roomId`, `keyEpoch`, `senderId`, `recipientId`, `ephemeralPublicKey`, `iv`, `ciphertext`, `authTag`), domain-separated by a versioned label.
  - The recipient verifies it with the sender's pinned signing key before unwrapping. A missing or invalid signature is refused: the key is not cached and the message is not shown.
  - The `F-01` properties already in place stay: cached chain keys are never overwritten, nothing unwrapped is cached for `selfId`, and a mismatch reports `key-conflict` without showing the message.
- **S3 — Signed messages (`F-01`).** Assumption, from the `F-01` finding text ("allows server/member impersonation"): envelope signatures alone stop the server, but any member holding a room's `chainKey` could still forge another member's messages. Every message therefore carries a 64-byte Ed25519 `signature` by its sender over (`roomId`, `senderId`, `keyEpoch`, `chainIndex`, `idempotencyKey`, `iv`, `ciphertext`, `authTag`). A message whose signature does not verify against the sender's pinned key is not shown.
- **S4 — Per-message ratchet (`F-02`).** ROADMAP: "Derive `(nextChainKey, messageKey)` via HKDF on each send/receive step and overwrite the prior `chainKey` immediately."
  - The epoch's initial `chainKey` (the one in the envelope) is step 0. Each step derives `messageKey_i` and `chainKey_{i+1}` with HKDF-SHA256 under distinct labels; the stored state is replaced by `chainKey_{i+1}` in the same IndexedDB transaction that consumes step `i`, so no tab can reuse an index (builds on `F-03`'s `reserveNextChainIndex`).
  - Raw key bytes are zeroed after each re-import; stored keys stay non-extractable.
- **S5 — Out-of-order window (`F-02`).** ROADMAP: "Handle bounded out-of-order delivery with a capped skipped-message-key window."
  - Message keys of skipped indexes are kept until used, then deleted. The window is capped (assumption: 256 skipped keys per (room, epoch, sender)); a message past the cap or for an index already consumed is undecryptable.
- **S6 — History from the local cache (`F-02`).** Owner's decision (2026-12-20): "Cache local". History shows already decrypted messages from `chat-rsa.messages.<userId>` (`LocalMessageStore`) and does not re-decrypt server ciphertext for messages the device has stored. Messages the device never decrypted, or whose cache was cleared, show `Unable to decrypt`. `F-08` (encrypting that cache) gains priority; record it in `SECURITY.md`.
- **S7 — Documentation.** Update the `F-01` and `F-02` rows, the threat model and Known Limitations in `SECURITY.md`, and the "Before migration" items in `ROADMAP.md`.

## Tasks

| ID  | Specs  | Route  | Status                                             | Commit    |
| --- | ------ | ------ | -------------------------------------------------- | --------- |
| T1  | S1     | inline | done (`F-25` accepted; `F-27` fixed)               | `bb7fe14` |
| T2  | S2     | inline | done (`F-26`, `F-27` fixed; tests pinned)          | `7cc11d7` |
| T3  | S3     | inline | done (`F-22` fixed; signature tests pinned)        | `7cc11d7` |
| T4  | S4, S5 | inline | done (`F-23`, `F-26` fixed; `F-21`, `F-24` accept) | `7cc11d7` |
| T5  | S6     | inline | done (`F-22`, `F-23` fixed)                        | `7cc11d7` |
| T6  | S7     | inline | done (QA rounds 1–2 closed in `SECURITY.md`)       | `21f43ba` |

Route evidence: one dependent chain on the same files (`messaging.crypto.*`, `chat.controller.ts`, `chat.epochs.ts`), so no parallel writers. Risk: items 1 (IndexedDB v3 and `user_identity_keys` format), 2 (security) and 3 (REST and socket contract fields): each unit gets its own commit and one independent verifier at the feature's end.

## Log

- **L1 (2026-12-20, owner's request):** "Ahora sigue los puntos del RATCHET SIMÉTRICO POR MENSAJE CON HKDF F-02 y la autenticación sobres de sener-key y mensajes F-01, todo eso del ROADMAP"
- **L2 (2026-12-20):** Another session is still editing `messaging.crypto.session.ts`, `messaging.crypto.key-store.ts`, `chat.controller.ts` and their tests for `F-03`..`F-05` (owner: "Aun no termina"). Implementation waits for that work to land; only the exploration and this document are done.
- **L3 (2026-12-20, exploration):** identity record is X25519 only (`key-store.ts` IndexedDB v2, `'self'`); `PUT /api/keys/identity` accepts only `publicKey` (`messaging.controller.ts:148-151`), stored as 32 bytes in `user_identity_keys`; envelopes are unsigned and upserted (`messaging.keys.postgresql.ts:120-123`); `ENVELOPE_KEYS` rejects unknown fields; `messageKey` derives each index directly from the static `chainKey` (`sender-keys.ts:190-199`); history always re-decrypts and uses the local text only on `undecryptable`. Bun 1.5.0 supports non-extractable Ed25519 sign/verify. The uncommitted `F-05` pruning deletes old-epoch chain keys while their envelopes stay on the server, which sends old history back through the unverified-envelope path until S2 lands.
- **L4 (2026-12-20, owner's decision):** history under the ratchet: "Cache local" (S6).
- **L5 (2026-12-20, adversarial QA round 1 of `7b4f63a`..`21f43ba`, three independent reviewers):** verdicts S1 met (silent legacy pin upgrade, `F-25`; key database is v4), S2 met, S3 code met but tests do not prove it and the cache bypasses it (`F-22`), S4 partly (send uses Web Locks plus a separate write, receive is not atomic: `F-23`), S5 cap shuts the chain (`F-21`), S6 met with `F-22`, S7 partly. `test:integration` red (6, missing `signature` in two test builders). Migration of old rows is clean (nullable columns, legacy rows read as `signingPublicKey: null` / `signature: ""`); validation strict; differential check shows only requested changes; `test:load:probes` 169/169. Findings recorded as `F-21`..`F-25` and mission 8 in `SECURITY.md`.
- **L6 (2026-12-20, QA rounds 1–2 fixes `F-21`..`F-27`):** Fixed `F-22` (local cache bound to `senderId`, `createdAt`, `idempotencyKey` + `#remember` test), `F-23` (single-transaction non-rewinding `saveReceiveChainStep`, injectable `CrossTabLocks`, and second-tab `#localTexts` refresh on `undecryptable`), `F-24` (no false `key-conflict` on pre-v3 `envelopeSignature: null` replays), `F-26` (`resetSenderChainKey` aligned to per-chain receive lock + store-level signature/no-rewind guard + `transactionDone` registered before `Promise.all`), and `F-27` (TOFU null-signing-key downgrade detection, `prepareEpoch` unsigned-entry refusal, and `EpochKeeper.ensureEpoch` `memberIds` filtering). Owner accepted `F-21`, `F-24`, and `F-25` as documented tradeoffs under Known Limitations ("Todo aquello que este como limitación o se pueda mostrar como tal, que quedé como tal, ya que las ENH se harán cuando estemos en Nest+Angular"). Fixed integration test fixtures (106/106), added `keys-missing-signing-key` k6 sabotage (170/170), and added `IndexedDbKeyStore`/session/controller/epochs tests (`bun run verify` 870/870, independent `crypto-verifier` PASS).
