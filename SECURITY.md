# Security Model & Architecture — Komwasai (`chat-rsa`)

Komwasai is an end-to-end encrypted (E2EE) web messaging application where message plaintext is encrypted in the browser via the Web Crypto API before transmission. This document defines the threat model, cryptographic design decisions, known limitations, and the live status of security audit findings.

## Threat Model

| Actor / Scenario | Protected Today | Not Protected / Out of Scope |
|---|---|---|
| **Passive server / DB compromise** | Message plaintext, room `chainKey` material (server stores ciphertext and wrapped envelopes only). | Metadata: room membership, `senderId`, `keyEpoch`, `chainIndex`, `idempotencyKey`, timestamps, presence, typing indicators, read receipts. |
| **Active malicious server / MITM** | Post-first-sight identity key swaps trigger TOFU warnings and block sender-key distribution until explicit user approval. | First-join MITM (pure TOFU, no out-of-band safety numbers yet); forged sender-key envelopes/messages (see Finding `F-01`). |
| **Removed room member** | Future epochs: `room.rotated` increments `keyEpoch` and wraps a fresh 32-byte `chainKey` for current members only. | Messages from epochs the member previously held keys for. |
| **Compromised client device / XSS** | Private identity keys and HKDF/AES keys are `extractable: false` in per-user IndexedDB (`chat-rsa.keys.<userId>`). | An active attacker in the same origin can invoke `CryptoKey` handles; static epoch `chainKey` exposes past/future messages in that epoch (see `F-02`); local search cache stores decrypted text on disk. |
| **Network abuse / credential stuffing** | Per-IP and per-user Valkey token buckets, per-account sign-in throttle, Argon2id password hashing, absolute `SESSION_MAX_AGE_SECONDS`, Valkey session revocation, strict `APP_ORIGINS` / trusted-proxy IP allowlist. | Distributed volumetric DDoS (delegated to edge/CDN). |

## Cryptographic Design Decisions

| Component | Choice | Rationale & Source |
|---|---|---|
| **Key Agreement** | X25519 (32-byte keys, Web Crypto) | Fast, constant-time ECDH with zero third-party crypto dependencies (`src/frontend/messaging/crypto/messaging.crypto.primitives.ts`). |
| **Key Derivation** | HKDF-SHA256 | Domain-separated derivation of envelope keys and per-message AES keys (`messaging.crypto.sender-keys.ts`). |
| **Message Encryption** | AES-256-GCM, 12-byte random IV, 16-byte tag | Authenticated encryption with strict IV/tag length validation before decrypt (`messaging.crypto.primitives.ts`). |
| **Associated Data (AAD)** | Length-delimited `JSON.stringify([label, ...parts])` | Binds messages to `(roomId, senderId, keyEpoch, chainIndex, idempotencyKey)` and envelopes to `(roomId, keyEpoch, senderId, recipientId)` (`messaging.crypto.sender-keys.ts`). |
| **Key Storage** | Per-user IndexedDB (`chat-rsa.keys.<userId>`), `extractable: false` | Prevents raw key exfiltration via JS; raw `chainKey` bytes are zeroed (`fill(0)`) immediately after wrapping (`messaging.crypto.key-store.ts`, `messaging.crypto.session.ts`). |
| **Session Auth** | HS256 JWT (`jose`) + Valkey revocation + `HttpOnly` cookies | Minimal runtime surface; server-side revocation and absolute session lifetime bound token replay (`src/backend/user/infrastructure/user.security.jose.ts`). |
| **Password Hashing** | Argon2id (Bun built-in) + `@zxcvbn-ts` strength policy | Memory-hard hashing with zero native addon bloat (`src/backend/user/infrastructure/user.security.argon2.ts`). |

## Security Audit Findings Ledger

Every finding from client/server security reviews is tracked here with an explicit disposition (`fix`, `accept`, or `defer`) rather than silently ignored.

| ID | Severity | Finding | Location | Disposition | Target |
|---|---|---|---|---|---|
| `F-01` | **High** | Sender-key envelopes use ephemeral-static X25519 without sender identity signatures; failed decrypts also overwrite cached `chainKey` from server. Allows server/member impersonation. | `messaging.crypto.sender-keys.ts:101-140`, `messaging.crypto.session.ts:62-72` | `fix` | v1.0 (Phase 1) |
| `F-02` | **Medium-High** | Static `chainKey` per epoch (no per-message symmetric ratchet); no per-message forward secrecy within an epoch. | `messaging.crypto.sender-keys.ts:190-199`, `messaging.crypto.key-store.ts:129-131` | `fix` | v1.0 (Phase 2) |
| `F-03` | **Medium** | Cross-tab `chainIndex` race condition: in-memory promise queue locks one tab only; `getNextChainIndex` and `saveNextChainIndex` use separate IndexedDB transactions. | `messaging.crypto.session.ts:95-105`, `messaging.crypto.key-store.ts:119-163` | `fix` | v1.0 (Phase 1) |
| `F-04` | **Low** | `unwrapFor` binds server-supplied `envelope.recipientId` instead of local `selfId` in envelope AAD. | `messaging.crypto.session.ts:228-233` | `fix` | v1.0 (Phase 1) |
| `F-05` | **Low** | Stale `chainKeys` and `chainIndexes` are not purged from IndexedDB on epoch rotation or room leave. | `chat.controller.ts:549-574`, `messaging.crypto.key-store.ts:14-26` | `fix` | v1.0 (Phase 1) |
| `F-06` | **Medium** | Pure TOFU without out-of-band fingerprint / safety-number verification UI leaves first-join MITM undetectable. | `chat.controller.ts:381-397`, `chat.epochs.ts:179-191` | `fix` | v1.0 (Phase 1) |
| `F-07` | **Low** | Single-device non-exportable keys: switching browsers/devices generates a new identity and cannot decrypt prior epochs. | `messaging.crypto.key-store.ts` | `defer` | Post-v1.0 |
| `F-08` | **Low** | No passphrase wrapping for IndexedDB keys or encrypted-at-rest local search cache (`LocalMessageStore`). | `chat.controller.ts:884-887` | `defer` | Post-v1.0 |

## Known Limitations (Explicit Tradeoffs)

- **Single-device identity**: Private keys are generated per browser and marked `extractable: false`. Logging in on a second device creates a new identity keypair; previous messages display `Unable to decrypt` by design.
- **Metadata visibility**: The server routes encrypted envelopes and therefore sees room membership, sender/recipient IDs, timestamps, and presence/typing/read events.
- **Browser trust boundary**: As a web app, Komwasai relies on TLS, strict CSP/security headers, and an uncompromised server bundle delivery.

## Reporting a Vulnerability

If you discover a security issue, please open a private security advisory on GitHub or contact the maintainer directly before public disclosure. Include reproduction steps, affected files, and expected vs. observed behavior.
