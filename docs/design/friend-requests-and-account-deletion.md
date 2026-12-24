# Design: Friend Requests & Account Deletion (ARCO Cancellation)

This document defines the design for adding **friend requests** and **account deletion** (Phase 0, Fase 2 — LFPDPPP ARCO Cancellation) to Komwasai (`apps/api`, `apps/web`, `packages/contracts`, and `sql/index.sql`). The open questions are answered (§3); the document is ready to become a feature specification.

**Order (Q5):** account deletion and the ARCO data export (Access) are built first, closing Fase 2. Friend requests come right after. The export gets its own design document.

## Summary of Decisions

| Area                            | Decided Design                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Friend requests**             | Users must have an `accepted` friendship before starting a direct (1:1) chat.                                                                                                                                                                                                                                                                                                    |
| **Group rooms**                 | A friend of the inviter is added directly. Someone who is not the inviter's friend gets a pending **chat invitation** and joins only if they accept it (Q3).                                                                                                                                                                                                                     |
| **Blocking**                    | Ships in the first iteration, in its own `user_blocks` table with one row per direction. The blocked user never finds out (Q4).                                                                                                                                                                                                                                                  |
| **Account deletion trigger**    | Authenticated user confirms with their current password via `POST /api/account/deletion` (see §2.2).                                                                                                                                                                                                                                                                             |
| **Blocking period**             | The account is **deactivated for 30 days** first. During that time the user can undo the deletion by signing in. After 30 days it is erased for good (Q9).                                                                                                                                                                                                                       |
| **Deleted user's own messages** | Hard-deleted from PostgreSQL at erasure (`messages` where `sender_id = userId`), including every copy in the outbox. Other members' clients **hide** them; they are not required to delete their local copies (Q6).                                                                                                                                                              |
| **Deleted user's chats**        | 1:1 chats are marked with a **random, non-reversible CSPRNG hash** (e.g. `deleted-a4f9c2e1b07d`, never derived from `user_id` or `name`), generated per room. They become **read-only** for the remaining member (Q1, Q2). Group rooms keep their name and show "a member deleted their account" (Q1).                                                                           |
| **Account & session erasure**   | `users`, `user_identity_keys`, `room_members`, `sender_key_envelopes`, `friendships`, `user_blocks`, `room_invitations` and the user's outbox entries are deleted. **Every** session of the user is revoked (not only the current one), and every socket of the user disconnects. Every device of the user clears its user-scoped IndexedDB on its next contact with the server. |
| **Username**                    | Stays taken during the 30-day period, then is reserved for **90 days** after erasure (Q8).                                                                                                                                                                                                                                                                                       |
| **Residual data**               | Backups/point-in-time restore, logs and short-lived Valkey keys cannot be erased on request. Their retention is stated in the privacy notice (see §2.6).                                                                                                                                                                                                                         |
| **Existing data**               | No backfill of friendships: there is no production data yet (Q7).                                                                                                                                                                                                                                                                                                                |

---

## 1. Friend Requests

### 1.1 Current gap

Today, any authenticated user can create a room with any existing username (`POST /api/rooms`) or add them to an existing room (`POST /api/rooms/:roomId/members`) without consent (`SECURITY.md` F-11).

### 1.2 Data model (`sql/index.sql` + `apps/api/src/database/schema.ts`)

A single `friendships` table with an ordered pair `(user_low_id, user_high_id)`. Duplicate or crossed pending requests are then impossible at the database level:

```sql
CREATE TABLE IF NOT EXISTS friendships (
  user_low_id  INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  user_high_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  requester_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  status       TEXT    NOT NULL CHECK (status IN ('pending', 'accepted')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_low_id, user_high_id),
  CONSTRAINT friendships_ordered_pair CHECK (user_low_id < user_high_id),
  CONSTRAINT friendships_requester_is_member CHECK (requester_id IN (user_low_id, user_high_id))
);
```

Blocks live in their own table, one row per direction (Q4). With a single row per pair, a second block would overwrite the first, and unblocking would wrongly clear the other user's block:

```sql
CREATE TABLE IF NOT EXISTS user_blocks (
  blocker_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  blocked_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (blocker_id, blocked_id),
  CONSTRAINT user_blocks_not_self CHECK (blocker_id <> blocked_id)
);
```

Chat invitations for group rooms (Q3, §1.5):

```sql
CREATE TABLE IF NOT EXISTS room_invitations (
  room_id    UUID    NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
  invitee_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  inviter_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, invitee_id),
  CONSTRAINT room_invitations_not_self CHECK (invitee_id <> inviter_id)
);
```

There is no backfill of existing data: there is no production data yet (Q7).

### 1.3 State transitions

| Action         | Allowed by                                | Transition                                                                                                                     |
| -------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Send request   | Any user (not already friends or pending) | `none` → `pending`                                                                                                             |
| Accept request | Recipient (`userId != requester_id`)      | `pending` → `accepted`                                                                                                         |
| Reject request | Recipient (`userId != requester_id`)      | `pending` → row deleted (a new request is allowed later)                                                                       |
| Cancel request | Requester (`userId == requester_id`)      | `pending` → row deleted                                                                                                        |
| Unfriend       | Either user                               | `accepted` → row deleted                                                                                                       |
| Block          | Either user                               | inserts `user_blocks (blocker, blocked)`, deletes the pair's `friendships` row and any pending `room_invitations` between them |
| Unblock        | The blocker only                          | deletes its own `user_blocks` row; the other direction is untouched; the friendship is not restored                            |

Rules for blocking. In every case the blocked user sees exactly what they would see if nothing had happened:

- A friend request to a user who blocked the sender answers like a successful request (same status, same body) and is stored nowhere. The sender sees it as `pending` forever.
- A chat invitation from a blocked user to the blocker answers like a successful invitation and is stored nowhere.
- The blocked user is never told about the block: no event and no distinct error.
- Existing shared rooms are not changed by a block. Leaving them is up to each member.

### 1.4 API & Socket.IO contract

- `GET /api/friends` — list accepted friends plus incoming and outgoing pending requests.
- `POST /api/friends/requests` — send a friend request by `username`. Rate-limited per user (bucket `friend-request:<userId>`). An unknown username answers like a known one, so the endpoint does not reveal which names exist. `GET /api/users/:name` already reveals that, so this matters only if that lookup is restricted later.
- `POST /api/friends/requests/:userId/accept` — accept an incoming request.
- `DELETE /api/friends/requests/:userId` — reject (if recipient) or cancel (if requester).
- `DELETE /api/friends/:userId` — remove an accepted friend.
- `GET /api/blocks`, `PUT /api/blocks/:userId`, `DELETE /api/blocks/:userId` — list, block, unblock (the caller's own blocks only).
- `GET /api/invitations` — list the caller's pending chat invitations.
- `POST /api/invitations/:roomId/accept` and `DELETE /api/invitations/:roomId` — accept or decline one.
- **Socket.IO events (server → client):** `friend.requested`, `friend.accepted`, `friend.removed`, `room.invited`, pushed to the affected user's connected sockets. No event is ever sent to a blocked user about the blocker.
- Every payload and event goes in `packages/contracts` (`messaging.socket.contract.ts` for the events). The events above are server → client only. Any event a client may _send_ must also be added to the gateway's `FRAME_SHAPES`; otherwise R28 answers it with `bad_frame`.

### 1.5 Enforcement in messaging

- **1:1 rooms:** `POST /api/rooms` for a 1:1 room verifies that an `accepted` friendship exists between the creator and the other user. Otherwise it answers `403` with the same body as for a missing room, so friendships cannot be probed.
- **Group rooms (Q3):** when a member adds someone to a room (`POST /api/rooms` with 3+ members, or `POST /api/rooms/:roomId/members`):
  - if the added user is an `accepted` friend of the inviter, they become a member directly, as today;
  - otherwise a `room_invitations` row is created and the user gets `room.invited`. They become a member only when they accept. Until then they are not in `room_members`, so they receive no sender key and no messages. Declining deletes the invitation;
  - if either user blocked the other, the request behaves as in §1.3.
- Existing rooms remain accessible if two users later unfriend or block each other.

---

## 2. Account Deletion (ARCO Cancellation)

Deletion has two stages (Q9):

1. **Deactivation (30 days):** the account is blocked. Nobody can sign in with it except to undo the deletion. Its data is kept but not used.
2. **Erasure:** after 30 days, a scheduled job erases it for good (§2.4).

**Legal check still pending (§2.7):** whether the current LFPDPPP requires the blocking period. If it does not, the 30 days remain as the undo window.

### 2.1 Schema adjustments needed in `sql/index.sql`

Today, three constraints block hard-deleting a row in `users`:

1. `rooms.created_by INTEGER NOT NULL REFERENCES users(id)` — no `ON DELETE` action.
2. `messages.sender_id INTEGER NOT NULL REFERENCES users(id)` — no `ON DELETE` action.
3. `rooms_min_members_on_leave` trigger — rejects any room dropping below 2 members.

**Changes** (all idempotent, like the rest of `sql/index.sql`, which `apps/api` applies at every start):

1. Make `rooms.created_by` nullable with `ON DELETE SET NULL`.
2. Add a nullable `deleted_peer_hash TEXT` column on `rooms`. It is set for **1:1 rooms only** (Q1): 12 lowercase hex chars from `crypto.randomBytes(6)`, e.g. `a4f9c2e1b07d`, generated fresh for each room, so chats cannot be correlated across rooms. A 1:1 room with `deleted_peer_hash` set is **read-only** (Q2): `messages_assert_sender_is_member` (or the service) refuses new messages in it. The room is deleted when its remaining member leaves it.
3. Keep `rooms_min_members_on_create` (`>= 2` when creating a room). Allow a `room_members` deletion to leave 1 surviving member when the room has `deleted_peer_hash` set. Delete the room automatically when `member_count` reaches `0`.
4. Add to `users`: `deletion_requested_at TIMESTAMPTZ NULL` (deactivation start) and an index on it for the erasure job.
5. Add `reserved_names (name_hash BYTEA PRIMARY KEY, reserved_until TIMESTAMPTZ NOT NULL)`. `name_hash` is an HMAC-SHA-256 of the normalized name with a server-side key, so the table stores no name in clear.
6. `messages.sender_id` keeps `NOT NULL` without `ON DELETE`. The erasure deletes the user's messages explicitly before deleting the user, so a forgotten step fails the transaction instead of silently orphaning rows.
7. `room_members.last_delivered_message_id` / `last_read_message_id` have no foreign key, so a watermark may point at a deleted message. Watermarks are compared by UUIDv7 order, so they keep working and no change is needed. Pin this with a test.

### 2.2 Deletion request (`POST /api/account/deletion`)

`POST` with a JSON body, not `DELETE /api/auth/me`: some proxies and CDNs drop the body of a `DELETE`, and the password must reach the server.

- Body: `{ "password": "<current password>" }`, through the normal request guard. That means `Origin` in `APP_ORIGINS`, `application/json`, 64 KiB at most, and unknown keys refused.
- The password check spends the per-account bucket `signin:<name>`, like sign-in (429 `Too many sign-in attempts` with `Retry-After`). If `PasswordDerivationLimiter` refuses it (429 `Too many requests`), the token is given back (S9 R13).
- The check goes through `BoundedPasswordHasher`, including stored legacy `$argon2id$` hashes. A wrong password answers `401` and changes nothing: no row, no session and no counter other than the spent bucket token.
- Success answers `204` and clears both session cookies (`Max-Age=0`). A retry answers `401`, because the session is gone.

### 2.3 Deactivation (immediately, on request)

1. **Verify identity** (§2.2).
2. **Database transaction:** lock the user row (`SELECT … FOR UPDATE`) so concurrent requests of the same user wait instead of racing. Then set `users.deletion_requested_at = now()`.
3. **Session & socket teardown (after commit):**
   - Revoke **every** session of the user, not only the current `sid`. Today revocation is per session (`revoked-session:<sid>`), and the user may be signed in on other devices. Add a user-level revocation, `revoked-user:<id>`, kept for one maximum token lifetime, which `RevocationAwareTokenVerifier` checks on every request and socket handshake. Alternatively, verify on each request that the account is not deactivated. Either way, a JWT from another device stops working at once instead of at its expiry.
   - Disconnect every socket of the user, on every session, with `auth_failed`.
4. **While deactivated**, the account is treated as nonexistent by everything other users can reach:
   - user lookup (`GET /api/users/:name`) answers as for an unknown name;
   - friend requests to the user answer as for an unknown name, and no new chat invitation is created for them;
   - its pending friend requests and invitations stay stored but are not shown;
   - in rooms, the user stays a member and their messages stay. Other members see them as inactive, so restoring the account loses nothing;
   - the name stays taken: nobody can sign up with it.
5. **Undo:** the user signs in with the right password during the 30 days. Sign-in answers with a dedicated state (for example `403` code `account_pending_deletion` with `{ deletionScheduledAt }`) and no session. The page offers "Restore my account". Restoring runs another password check (same limits as §2.2) and clears `deletion_requested_at`, and the account works again.
6. **Client cleanup on the requesting device (`apps/web`):** clear the auth state and delete the user-scoped IndexedDB stores (`KeyStore`, `LocalMessageStore`, outbox). Then redirect to `/<locale>/sign-in` with a message that names the erasure date and explains how to undo. Restoring the account later on this device needs the local keys again. Treat it like signing in on a new device: the identity key changes and peers see the key change.

### 2.4 Erasure (after 30 days)

A scheduled job (hourly, like `OutboxRetention`) picks users with `deletion_requested_at <= now() - interval '30 days'` and erases each one in its own transaction, all or nothing:

- Lock the user row again, and skip it if the deletion was undone in the meantime.
- Find all rooms where `userId` is a member.
- Delete all messages authored by `userId`: `DELETE FROM messages WHERE sender_id = $1`.
- Delete the user's entries from the `nest_outbox` schema: pending outbox messages, dead letters (kept 14 days today) and inbox records whose payload holds the user's messages or `senderId`.
- For each affected room:
  - 1:1 room: set a fresh `deleted_peer_hash` (Q1). The room becomes read-only (Q2).
  - Group room: no hash. The UI shows "a member deleted their account" (Q1).
  - Remove `userId` from `room_members`. This cascades `sender_key_envelopes` where the user is sender or recipient, and bumps `key_epoch`, so the remaining members re-key before their next send.
  - If `member_count = 0`, delete the room.
- Insert `reserved_names (hmac(name), now() + interval '90 days')` (Q8). Sign-up refuses a reserved name with the same error as a taken name. The job also deletes expired reservations.
- Delete the user row from `users`. This cascades `user_identity_keys`, `friendships`, `user_blocks` and `room_invitations`, and sets `rooms.created_by = NULL`.

After the commit:

- Remove the user's Valkey keys that hold their id or name: `rl:user:<id>`, `rl:signin:<name>`, `rl:frame:<id>`. A key that cannot be removed still expires by its TTL (§2.6).
- Emit `room.member_deleted { roomId, deletedPeerHash | null, keyEpoch }` (server → client, added to `packages/contracts`) to the surviving members of each affected room. Their UI then:
  - shows the random hash (1:1) or the "a member deleted their account" notice (groups);
  - **hides** the deleted user's messages. Local copies on other members' devices are hidden, not deleted (Q6).
- **Peers that are offline:** an absent message in a history page cannot be told apart from one not loaded yet, so "reconcile on next history sync" is not enough. The server keeps a per-room tombstone, `room_deleted_members (room_id, deleted_peer_hash, key_epoch_at_deletion, deleted_at)`, with no user id or name. The history and room endpoints return it, and a client that has not processed it applies the same rule as for the live event. The client recognizes the deleted user's messages by the sender it already stored with them. Tombstones are deleted with their room.
- **The user's other devices** still hold private keys and decrypted messages. Any request or handshake for a deactivated or erased account answers `401` with a distinct code (`account_deleted`; sockets: `auth_failed` with that reason). A client that receives it deletes that user's IndexedDB stores before showing the sign-in page. A device that never comes back online keeps its local data, and the privacy notice says so.

### 2.5 Why a random hash (and not a hash of `username` or `user_id`)

Using `crypto.randomBytes` per 1:1 room ensures that:

- the label cannot be reversed or rainbow-tabled back to the deleted username or `user_id`;
- two rooms that previously included the same deleted user cannot be linked through the label.

It does **not** anonymize the conversation: the surviving member knows who they were talking to, and the room's timestamps and history remain. The label removes the deleted user's identifier from what the server stores and shows. It does not hide who that person was from the people who talked to them.

### 2.6 Data that the deletion cannot erase on request (privacy notice)

The privacy notice (§3 "Conservación", §6 ARCO) must state these, with their periods:

- **The 30-day deactivation period**, the undo option, and that erasure happens when it ends.
- **Database backups / point-in-time restore** of the hosting provider (for example Neon's history retention window): erased rows stay recoverable until the window passes.
- **Application logs** at the log provider, for its retention period. Logs must never contain message content, passwords or tokens (`PrettyLogger` already masks those). Confirm whether they contain user names.
- **Short-lived Valkey keys** (rate-limit buckets, revocation entries) that could not be removed: they expire within their TTL.
- **Copies on other people's devices:** they are hidden, not deleted (Q6).
- **The user's own devices that never come back online** (§2.4).
- **The reserved name:** an HMAC of the name is kept for 90 days after erasure, only to prevent impersonation (Q8).

### 2.7 Legal points to confirm (LFPDPPP)

- **Blocking period:** the previous law (art. 25) required a _bloqueo_ period before erasure. Confirm whether the current LFPDPPP and its Reglamento keep it, and whether 30 days meets it. The design already has the two stages (§2.3, §2.4); only the period may change.
- **Retention duties:** confirm that no legal obligation requires keeping any record of the account after erasure, such as proof of consent (`users.terms_version`, `terms_accepted_at`).
- **Response time:** requests that arrive by email (the ARCO channel in the privacy notice) keep the 20 business day limit. The in-app flow is immediate.

---

## 3. Answered Questions

- [x] **Q1 — Random hash scope:** **1:1 chats only.** Group rooms keep their name and show "a member deleted their account" without a hash.
- [x] **Q2 — Surviving member in a 1:1 chat:** the chat becomes **read-only**. It is deleted from PostgreSQL when the surviving member leaves it.
- [x] **Q3 — Group rooms & consent:** being the **inviter's friend** is enough to be added directly. Someone who is not the inviter's friend gets a **chat invitation** and joins only if they accept it (§1.5).
- [x] **Q4 — Blocking:** **in the first iteration**, with `user_blocks` (§1.2) and the rules of §1.3.
- [x] **Q5 — Implementation order:** **account deletion + ARCO data export first** (closing Fase 2), friend requests right after.
- [x] **Q6 — Copies on other members' devices:** deleted on the server. The other members' clients **hide** them. The privacy notice says copies on other people's devices are not guaranteed to be deleted.
- [x] **Q7 — Existing contacts:** **no backfill**; there is no production data yet, so the rules apply from the start.
- [x] **Q8 — Username reuse:** the name is **reserved for 90 days** after erasure (`reserved_names`, HMAC of the name).
- [x] **Q9 — Blocking period:** **30 days of deactivation with undo** (sign in and restore), then erasure. The legal check (§2.7) may change the period, not the mechanism.
