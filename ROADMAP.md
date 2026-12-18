# Roadmap — Komwasai `v1.0`

This roadmap tracks the concrete engineering and cryptographic work required to move Komwasai from prototype to a stable, auditable `v1.0` release. Every security item maps directly to a verified finding in [`SECURITY.md`](./SECURITY.md).

## Release Phases

### Phase 1 — Cryptographic Integrity & Identity Verification (v1.0 Blockers)

Close all high/medium client-side E2EE defects and make TOFU verifiable by humans.

- [ ] **Authenticate sender-key envelopes & messages (`F-01`)**
  - Add an Ed25519 signing identity keypair alongside X25519 (non-extractable in IndexedDB).
  - Sign wrapped `chainKey` envelopes (and/or per-message ciphertexts) with the sender's pinned signing key.
  - Reject envelopes that fail signature verification and remove blind cache-overwrite fallback on decrypt failure.
- [ ] **Out-of-band Safety Numbers / Fingerprints UI (`F-06`)**
  - Compute deterministic human-readable fingerprints from pinned identity public keys.
  - Expose a verification view per member/room so users can verify identities before approving a key change in TOFU.
- [ ] **Atomic cross-tab `chainIndex` allocation (`F-03`)**
  - Combine `getNextChainIndex` + increment into a single `readwrite` IndexedDB transaction (or coordinate via `navigator.locks`) so concurrent tabs cannot collide on `chainIndex`.
- [ ] **Envelope binding & key hygiene (`F-04`, `F-05`)**
  - Pass local `selfId` (never server-supplied `envelope.recipientId`) into `unwrapChainKey` AAD.
  - Add `deleteRoomKeys` / `pruneEpochKeys` to `KeyStore` and invoke them on room leave and epoch rotation.

### Phase 2 — Forward Secrecy & Key Lifecycle

Limit the blast radius of a future device or key compromise.

- [ ] **Per-message symmetric hash ratchet (`F-02`)**
  - Derive `(nextChainKey, messageKey)` via HKDF on each send/receive step and overwrite the prior `chainKey` immediately.
  - Handle bounded out-of-order delivery with a capped skipped-message-key window.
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
