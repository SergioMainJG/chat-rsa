import type {
  MessageView,
  RoomSummary,
  SenderKeyEnvelopeView,
} from '@chat-rsa/contracts/messaging';
import type { MessageSendPayload } from '@chat-rsa/contracts/messaging-socket';

import { inject, Service, signal } from '@angular/core';

import {
  IdentityKeyChangedError,
  OwnIdentityKeyMismatchError,
  RoomKeysNotReadyError,
} from './chat-crypto.errors';
import {
  IndexedDbKeyStore,
  InMemoryKeyStore,
  type KeyStore,
} from './crypto/messaging.crypto.key-store';
import { type EpochMember, SenderKeySession } from './crypto/messaging.crypto.session';
import { injectIndexedDb, requestResult } from './indexed-db';
import { migrateLegacyMessages } from './legacy-stores.migration';
import { MessagingApiService } from './messaging-api.service';
import { injectMessagingLogger } from './messaging-logger';

export type StoredPlaintextRecord = {
  readonly createdAt?: string;
  readonly id: string;
  readonly idempotencyKey: string;
  readonly roomId: string;
  readonly senderId?: number;
  readonly text: string;
};

const PLAINTEXT_STORE_NAME = 'plaintexts';

/**
 * A room epoch's members refetch (S9 R20, R25): in flight (or answered, `null` when it failed), or
 * failed `failures` times in a row, the last one at `since` (epoch ms).
 */
type MemberRefetch =
  | { readonly failures: number; readonly kind: 'failed'; readonly since: number }
  | { readonly kind: 'loading'; members: Promise<null | ReadonlySet<number>> };

/** How long the R20 members refetch may take before the sender counts as a non-member (S9 R25). */
export const MEMBER_REFETCH_TIMEOUT_MS = 3000;
/**
 * After a failed members refetch, one retry is allowed; once that fails too, the room epoch is not
 * fetched again for this long (S9 R25).
 */
export const MEMBER_REFETCH_RETRY_MS = 30_000;

@Service()
export class ChatCryptoService {
  /** Other members (by roomId) whose identity key changed since TOFU pinning (S5). */
  readonly changedMembersByRoom = signal<Readonly<Record<string, readonly number[] | undefined>>>(
    {},
  );
  readonly identityReady = signal(false);
  /** Senders (by roomId) whose server envelope conflicted with a cached chain key (F-01). */
  readonly keyConflictsByRoom = signal<Readonly<Record<string, readonly number[] | undefined>>>({});
  /** Rooms where the server roster's key for selfId differs from this device's identity (F-10). */
  readonly ownKeyMismatchRooms = signal<Readonly<Record<string, true | undefined>>>({});

  private activeUserId: null | number = null;
  private readonly api = inject(MessagingApiService);
  private decryptQueue: Promise<unknown> = Promise.resolve();
  private readonly envelopesCache = new Map<string, SenderKeyEnvelopeView[]>();
  private readonly indexedDb = injectIndexedDb();
  private readonly logger = injectMessagingLogger();
  /**
   * Room members refetched (GET /api/rooms/:id/members) per `roomId:keyEpoch` when a message's
   * sender is not in the caller's `memberIds` (S9 R20): at most one successful fetch per room epoch
   * while it is cached, and at most two failed ones per `MEMBER_REFETCH_RETRY_MS` (S9 R25); dropped
   * with the room's rosters.
   */
  private readonly memberRefetches = new Map<string, MemberRefetch>();
  /**
   * Plaintexts this device encrypted, keyed by `roomId:senderId:idempotencyKey`, so the server's
   * echo of an own message resolves before it has an id (the ratchet index is already consumed).
   */
  private readonly outgoingPlaintexts = new Map<string, string>();
  private readonly pendingEnvelopeUploads = new Map<
    string,
    {
      readonly envelopes: ReadonlyArray<
        Omit<SenderKeyEnvelopeView, 'keyEpoch' | 'roomId' | 'senderId'>
      >;
      readonly keyEpoch: number;
      readonly roomId: string;
    }
  >();
  /** Exact keys that triggered a TOFU change warning, so trustChangedKeys pins only what was shown. */
  private readonly pendingTrustMembers = new Map<string, readonly EpochMember[]>();
  private plaintextDb: IDBDatabase | null = null;
  private readonly plaintextRecords = new Map<string, StoredPlaintextRecord>();
  private readonly preparedEpochs = new Set<string>();
  /**
   * Key roster (GET /api/rooms/:id/keys) per `roomId:keyEpoch` (S9 F4): fetched once per room epoch
   * and dropped on `sender-keys.available` (that epoch) and `room.rotated` (the whole room).
   */
  private readonly rosterCache = new Map<string, Promise<EpochMember[]>>();
  private session: null | SenderKeySession = null;
  private sessionPromise: null | Promise<SenderKeySession> = null;

  /**
   * Decrypts a single MessageView sequentially through the local E2EE SenderKeySession. Cached
   * plaintext is reused only when the stored record matches id, senderId, roomId, createdAt and
   * idempotencyKey (F-22), or for this device's own outbox echo; anything else is decrypted and its
   * signature verified (F-01). Pins only the sender's keys (never auto-trusting changed keys),
   * refetches envelopes on cache miss, records key-conflict notices, and persists plaintexts in
   * user-scoped IndexedDB.
   *
   * `memberIds` are the room's current members (`room.memberIds`). A sender outside them makes the
   * room's members be fetched again, once per room epoch, since the caller's list may predate a
   * join (S9 R20); a fetch that fails or takes `MEMBER_REFETCH_TIMEOUT_MS` counts the sender as a
   * non-member and is retried at most once per `MEMBER_REFETCH_RETRY_MS` (S9 R25). For a member
   * sender the roster's own entry is checked too, and `ownKeyMismatchRooms` is set or cleared as
   * before T7b (F-10, S9 R26). A sender outside both is never pinned from the server roster: an
   * ex-member's history decrypts only with the key this device pinned while they were a member, and
   * otherwise shows as undecryptable (as in the legacy `EpochKeeper`). A successful decrypt
   * replaces a stored record that fails the binding, so the message is not decrypted again (S9
   * R17). A failed decrypt re-reads the local plaintext store once, since another tab may have
   * consumed the ratchet index and stored the text meanwhile (F-23).
   */
  async decryptMessage(
    message: MessageView,
    selfId: number,
    memberIds: readonly number[],
  ): Promise<null | string> {
    const cached = this.cachedPlaintext(message);
    if (cached !== null) {
      return cached;
    }

    return this.enqueueDecrypt(async () => {
      const rechecked = this.cachedPlaintext(message);
      if (rechecked !== null) {
        return rechecked;
      }

      const session = await this.ensureSession(selfId);
      if (await this.isRoomMember(message, memberIds)) {
        const roster = await this.loadEpochMembers(message.roomId, message.keyEpoch);
        const sender = roster.filter((member) => member.userId === message.senderId);
        if (sender.length === 0) {
          // A member missing from the cached roster may have published keys since: refetch next time.
          this.rosterCache.delete(epochKeyOf(message.roomId, message.keyEpoch));
        }
        const own =
          message.senderId === selfId ? [] : roster.filter((member) => member.userId === selfId);
        await this.verifySenderIdentityKeys(session, message.roomId, [...sender, ...own], selfId);
      }

      const result = await session.decrypt(
        message,
        async (roomId, keyEpoch, senderId) =>
          this.loadEnvelopeForSender(roomId, keyEpoch, senderId),
        selfId,
      );

      if (result.kind === 'ok') {
        await this.rememberPlaintext(message, result.text);
        return result.text;
      }
      if (result.kind === 'key-conflict') {
        this.keyConflictsByRoom.update((map) => {
          const current = new Set(map[result.roomId] ?? []);
          current.add(result.senderId);
          return { ...map, [result.roomId]: [...current] };
        });
        return null;
      }
      return this.reloadStoredPlaintext(message);
    });
  }

  /** Removes local ratchet keys for a room after leaving it. */
  async deleteRoomKeys(roomId: string): Promise<void> {
    for (const key of this.envelopesCache.keys()) {
      if (key.startsWith(`${roomId}:`)) {
        this.envelopesCache.delete(key);
      }
    }
    for (const key of this.preparedEpochs) {
      if (key.startsWith(`${roomId}:`)) {
        this.preparedEpochs.delete(key);
      }
    }
    this.invalidateRoster(roomId);
    this.pendingTrustMembers.delete(roomId);
    await this.session?.deleteRoomKeys(roomId);
  }

  /**
   * Encrypts a message for `room` using the per-message HKDF ratchet. Blocks when any member has
   * not published identity keys yet, when a member's pinned key changed (S5), or on own-key
   * mismatch (F-10).
   */
  async encryptForRoom(
    room: RoomSummary,
    selfId: number,
    text: string,
    existingIdempotencyKey?: string,
  ): Promise<MessageSendPayload> {
    const session = await this.ensureSession(selfId);
    await this.prepareRoomEpoch(room, selfId);

    const idempotencyKey = existingIdempotencyKey ?? crypto.randomUUID();
    const encrypted = await session.encrypt({
      idempotencyKey,
      keyEpoch: room.keyEpoch,
      roomId: room.id,
      selfId,
      text,
    });
    this.outgoingPlaintexts.set(outgoingKey(room.id, selfId, idempotencyKey), text);

    return {
      authTag: encrypted.authTag,
      chainIndex: encrypted.chainIndex,
      ciphertext: encrypted.ciphertext,
      idempotencyKey,
      iv: encrypted.iv,
      keyEpoch: encrypted.keyEpoch,
      roomId: room.id,
      signature: encrypted.signature,
    };
  }

  /** Initializes or reuses the user-scoped E2EE SenderKeySession (deduplicated across callers). */
  async ensureSession(userId: number): Promise<SenderKeySession> {
    if (this.session && this.activeUserId === userId) {
      return this.session;
    }
    if (this.sessionPromise && this.activeUserId === userId) {
      return this.sessionPromise;
    }
    this.activeUserId = userId;
    const init = this.initSession(userId);
    this.sessionPromise = init;
    try {
      const session = await init;
      this.session = session;
      return session;
    } catch (error) {
      if (this.sessionPromise === init) {
        this.sessionPromise = null;
      }
      throw error;
    }
  }

  /**
   * Synchronous cache lookup so own/already-decrypted messages render with zero flash. Same binding
   * as `decryptMessage` (F-22): a miss means the message must go through `decryptMessage`.
   */
  getCachedPlaintext(message: MessageView): null | string {
    return this.cachedPlaintext(message);
  }

  /**
   * Invalidates cached sender-key envelopes and the key roster for a room epoch (on
   * `sender-keys.available`).
   */
  invalidateEnvelopes(roomId: string, keyEpoch: number): void {
    this.envelopesCache.delete(epochKeyOf(roomId, keyEpoch));
    this.rosterCache.delete(epochKeyOf(roomId, keyEpoch));
  }

  /**
   * Prepares and uploads this user's sender-key envelopes for `room`'s current epoch once every
   * member has published their identity + signing public keys and passed TOFU verification.
   */
  async prepareRoomEpoch(room: RoomSummary, selfId: number): Promise<void> {
    const session = await this.ensureSession(selfId);
    const epochKey = `${room.id}:${room.keyEpoch}`;

    const pendingBatch = this.pendingEnvelopeUploads.get(epochKey);
    if (pendingBatch) {
      await this.api.uploadSenderKeys(
        pendingBatch.roomId,
        pendingBatch.keyEpoch,
        pendingBatch.envelopes,
      );
      this.pendingEnvelopeUploads.delete(epochKey);
      this.preparedEpochs.add(epochKey);
      return;
    }

    if (this.preparedEpochs.has(epochKey)) {
      return;
    }

    // Only the room's members get a pin or an envelope: the server's key roster may list others (F2).
    const roomMembers = new Set(room.memberIds);
    const roster = await this.loadEpochMembers(room.id, room.keyEpoch);
    const members = roster.filter((member) => roomMembers.has(member.userId));
    const verification = await this.verifyAndRecordIdentityKeys(session, room.id, members, selfId);
    if (verification.ownKeyMismatch) {
      throw new OwnIdentityKeyMismatchError();
    }
    if (verification.changed.length > 0) {
      throw new IdentityKeyChangedError(verification.changed);
    }

    const readyIds = new Set(members.map((m) => m.userId));
    const allReady = room.memberIds.every((id) => readyIds.has(id));
    if (!allReady) {
      // Fetch again on the next attempt: the missing members may publish their keys meanwhile.
      this.rosterCache.delete(epochKey);
      throw new RoomKeysNotReadyError();
    }

    const envelopes = await session.prepareEpoch({
      keyEpoch: room.keyEpoch,
      members,
      roomId: room.id,
      selfId,
    });
    if (envelopes.length > 0) {
      const wireEnvelopes = envelopes.map((env) => ({
        authTag: env.authTag,
        ciphertext: env.ciphertext,
        ephemeralPublicKey: env.ephemeralPublicKey,
        iv: env.iv,
        recipientId: env.recipientId,
        signature: env.signature,
      }));
      this.pendingEnvelopeUploads.set(epochKey, {
        envelopes: wireEnvelopes,
        keyEpoch: room.keyEpoch,
        roomId: room.id,
      });
      await this.api.uploadSenderKeys(room.id, room.keyEpoch, wireEnvelopes);
      this.pendingEnvelopeUploads.delete(epochKey);
    }
    this.preparedEpochs.add(epochKey);
  }

  /**
   * Drops stale epoch caches and local chain keys below `activeEpoch`, and every cached key roster
   * of the room (its membership changed), after `room.rotated`.
   */
  async pruneOldEpochs(roomId: string, activeEpoch: number): Promise<void> {
    this.invalidateRoster(roomId);
    for (const key of this.envelopesCache.keys()) {
      if (key.startsWith(`${roomId}:`) && Number(key.split(':')[1]) < activeEpoch) {
        this.envelopesCache.delete(key);
      }
    }
    for (const key of this.preparedEpochs) {
      if (key.startsWith(`${roomId}:`) && Number(key.split(':')[1]) < activeEpoch) {
        this.preparedEpochs.delete(key);
      }
    }
    await this.session?.pruneEpochKeys(roomId, activeEpoch);
  }

  reset(): void {
    this.session = null;
    this.sessionPromise = null;
    this.activeUserId = null;
    this.envelopesCache.clear();
    this.pendingEnvelopeUploads.clear();
    this.pendingTrustMembers.clear();
    this.memberRefetches.clear();
    this.outgoingPlaintexts.clear();
    this.plaintextRecords.clear();
    this.preparedEpochs.clear();
    this.rosterCache.clear();
    this.plaintextDb?.close();
    this.plaintextDb = null;
    this.changedMembersByRoom.set({});
    this.ownKeyMismatchRooms.set({});
    this.keyConflictsByRoom.set({});
    this.identityReady.set(false);
  }

  /** Searches decrypted messages stored locally across all rooms on this device. */
  searchLocalPlaintexts(term: string): StoredPlaintextRecord[] {
    const needle = term.trim().toLowerCase();
    if (!needle) {
      return [];
    }
    const matches: StoredPlaintextRecord[] = [];
    for (const record of this.plaintextRecords.values()) {
      if (record.text.toLowerCase().includes(needle)) {
        matches.push(record);
      }
    }
    return matches.toSorted((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
  }

  /** Explicitly re-pins the changed member keys that triggered the TOFU warning for `roomId`. */
  async trustChangedKeys(roomId: string, selfId: number): Promise<void> {
    const members = this.pendingTrustMembers.get(roomId);
    if (!members || members.length === 0) {
      return;
    }
    const session = await this.ensureSession(selfId);
    await session.trustIdentityKeys({ members, selfId });
    this.pendingTrustMembers.delete(roomId);
    this.changedMembersByRoom.update((map) => omitKey(map, roomId));
  }

  /**
   * Cached plaintext bound to the whole message (F-22): a stored record must match every field; an
   * own outbox echo must match room, sender and idempotency key and is then stored under its id.
   */
  private cachedPlaintext(message: MessageView): null | string {
    const record = this.plaintextRecords.get(message.id);
    if (record !== undefined) {
      return matchesStoredRecord(record, message) ? record.text : null;
    }
    const outgoing = this.outgoingPlaintexts.get(
      outgoingKey(message.roomId, message.senderId, message.idempotencyKey),
    );
    if (outgoing === undefined) {
      return null;
    }
    // The echo is now stored under its id, so the outbox copy is no longer needed: drop it so the
    // map does not grow and a later frame with another id cannot claim the same text.
    const stored = this.storePlaintext(message, outgoing);
    this.outgoingPlaintexts.delete(
      outgoingKey(message.roomId, message.senderId, message.idempotencyKey),
    );
    if (stored !== null) {
      void this.persistPlaintext(stored);
    }
    return outgoing;
  }

  private async enqueueDecrypt<T>(work: () => Promise<T>): Promise<T> {
    const run = this.decryptQueue.then(work, work);
    this.decryptQueue = run.catch(() => null);
    return run;
  }

  private async fetchEpochMembers(roomId: string): Promise<EpochMember[]> {
    const keys = await this.api.listIdentityKeys(roomId);
    const members: EpochMember[] = [];
    for (const key of keys) {
      if (key.signingPublicKey) {
        members.push({
          publicKeyBase64: key.publicKey,
          signingPublicKeyBase64: key.signingPublicKey,
          userId: key.userId,
        });
      }
    }
    return members;
  }

  private async initSession(userId: number): Promise<SenderKeySession> {
    await this.loadPersistedPlaintexts(userId);
    const store: KeyStore =
      typeof indexedDB === 'undefined' ? new InMemoryKeyStore() : new IndexedDbKeyStore(userId);
    const session = new SenderKeySession(store);
    await session.ensureIdentity(async (keys) => {
      await this.api.publishIdentityKey({
        publicKey: keys.publicKey,
        signingPublicKey: keys.signingPublicKey,
      });
    });
    this.identityReady.set(true);
    return session;
  }

  private invalidateRoster(roomId: string): void {
    for (const key of this.rosterCache.keys()) {
      if (key.startsWith(`${roomId}:`)) {
        this.rosterCache.delete(key);
      }
    }
    for (const key of this.memberRefetches.keys()) {
      if (key.startsWith(`${roomId}:`)) {
        this.memberRefetches.delete(key);
      }
    }
  }

  /**
   * Whether the message's sender is a room member: in `memberIds`, or else in the room's members
   * fetched again once per room epoch (S9 R20). A fetch that fails or does not answer within
   * `MEMBER_REFETCH_TIMEOUT_MS` answers false (never pins, F2) and logs one warning for everyone
   * waiting on it; the next message retries once, and after a second failure in a row the room
   * epoch counts as non-member without fetching until `MEMBER_REFETCH_RETRY_MS` passed (S9 R25).
   */
  private async isRoomMember(message: MessageView, memberIds: readonly number[]): Promise<boolean> {
    if (memberIds.includes(message.senderId)) {
      return true;
    }
    const key = epochKeyOf(message.roomId, message.keyEpoch);
    const known = this.memberRefetches.get(key);
    let loading: Promise<null | ReadonlySet<number>>;
    if (known?.kind === 'loading') {
      loading = known.members;
    } else {
      const recent = known !== undefined && Date.now() - known.since < MEMBER_REFETCH_RETRY_MS;
      const failures = recent ? known.failures : 0;
      if (failures >= 2) {
        return false;
      }
      loading = this.refetchMembers(key, message.roomId, failures);
    }
    const members = await loading;
    return members?.has(message.senderId) ?? false;
  }

  private async loadEnvelopeForSender(
    roomId: string,
    keyEpoch: number,
    senderId: number,
  ): Promise<null | SenderKeyEnvelopeView> {
    const key = `${roomId}:${keyEpoch}`;
    const cached = this.envelopesCache.get(key);
    const hit = cached?.find((env) => env.senderId === senderId);
    if (hit) {
      return hit;
    }
    const fresh = await this.api.listSenderKeys(roomId, keyEpoch);
    if (fresh.length > 0) {
      this.envelopesCache.set(key, fresh);
    } else {
      this.envelopesCache.delete(key);
    }
    return fresh.find((env) => env.senderId === senderId) ?? null;
  }

  /** The room epoch's key roster, fetched at most once while cached (S9 F4). */
  private async loadEpochMembers(roomId: string, keyEpoch: number): Promise<EpochMember[]> {
    const key = epochKeyOf(roomId, keyEpoch);
    const cached = this.rosterCache.get(key);
    if (cached) {
      return cached;
    }
    const loading = this.fetchEpochMembers(roomId);
    this.rosterCache.set(key, loading);
    try {
      return await loading;
    } catch (error) {
      if (this.rosterCache.get(key) === loading) {
        this.rosterCache.delete(key);
      }
      throw error;
    }
  }

  private async loadPersistedPlaintexts(userId: number): Promise<void> {
    const factory = this.indexedDb;
    if (factory === null) {
      return;
    }
    try {
      const db = await openPlaintextDb(factory, userId);
      this.plaintextDb = db;
      await migrateLegacyMessages(factory, userId, db, PLAINTEXT_STORE_NAME, this.logger).catch(
        () => null,
      );
      const rows = await readAllPlaintexts(db);
      for (const row of rows) {
        this.plaintextRecords.set(row.id, row);
      }
    } catch {
      // IndexedDB unavailable or blocked; fall back to in-memory map for this tab.
    }
  }

  private async persistPlaintext(entry: StoredPlaintextRecord): Promise<void> {
    const db = this.plaintextDb;
    if (!db) {
      return;
    }
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(PLAINTEXT_STORE_NAME, 'readwrite');
        tx.objectStore(PLAINTEXT_STORE_NAME).put(entry);
        tx.addEventListener('complete', () => {
          resolve();
        });
        tx.addEventListener('error', () => {
          reject(tx.error ?? new Error('Plaintext write failed'));
        });
      });
    } catch {
      // Non-fatal: plaintext stays in memory for this session.
    }
  }

  /** Starts one bounded members fetch for `key` (see `isRoomMember`); null when it failed. */
  private async refetchMembers(
    key: string,
    roomId: string,
    failures: number,
  ): Promise<null | ReadonlySet<number>> {
    const entry: MemberRefetch = { kind: 'loading', members: Promise.resolve(null) };
    entry.members = withTimeout(this.api.listMembers(roomId), MEMBER_REFETCH_TIMEOUT_MS).then(
      (members) => new Set(members.map((member) => member.id)),
      () => {
        if (this.memberRefetches.get(key) === entry) {
          this.memberRefetches.set(key, {
            failures: failures + 1,
            kind: 'failed',
            since: Date.now(),
          });
        }
        this.logger.warn(`Could not fetch the members of room ${roomId}`);
        return null;
      },
    );
    this.memberRefetches.set(key, entry);
    return entry.members;
  }

  /**
   * F-23: re-reads the message's record from the local plaintext store once, so a text another tab
   * decrypted and stored meanwhile is still shown. The record must match the whole binding (F-22).
   */
  private async reloadStoredPlaintext(message: MessageView): Promise<null | string> {
    const db = this.plaintextDb;
    if (!db) {
      return null;
    }
    try {
      const read = db
        .transaction(PLAINTEXT_STORE_NAME, 'readonly')
        .objectStore(PLAINTEXT_STORE_NAME)
        .get(message.id);
      const stored = await requestResult<unknown>(read);
      if (!isStoredPlaintext(stored) || !matchesStoredRecord(stored, message)) {
        return null;
      }
      const current = this.plaintextRecords.get(stored.id);
      if (current === undefined || !matchesStoredRecord(current, message)) {
        this.plaintextRecords.set(stored.id, stored);
      }
      return stored.text;
    } catch {
      return null;
    }
  }

  /** Stores and persists a decrypted plaintext under its id (see `storePlaintext`). */
  private async rememberPlaintext(message: MessageView, text: string): Promise<void> {
    const record = this.storePlaintext(message, text);
    if (record !== null) {
      await this.persistPlaintext(record);
    }
  }

  /**
   * Stores a plaintext in memory under its id, bound to the whole message. A record already stored
   * there is kept when it matches the message (F-22) and replaced when it does not, since the
   * caller holds the text of a verified decrypt or of this device's own send (S9 R17). Returns the
   * new record, or null when a matching one was already present.
   */
  private storePlaintext(message: MessageView, text: string): null | StoredPlaintextRecord {
    const existing = this.plaintextRecords.get(message.id);
    if (existing !== undefined && matchesStoredRecord(existing, message)) {
      return null;
    }
    const record: StoredPlaintextRecord = {
      createdAt: message.createdAt,
      id: message.id,
      idempotencyKey: message.idempotencyKey,
      roomId: message.roomId,
      senderId: message.senderId,
      text,
    };
    this.plaintextRecords.set(message.id, record);
    return record;
  }

  private async verifyAndRecordIdentityKeys(
    session: SenderKeySession,
    roomId: string,
    members: readonly EpochMember[],
    selfId: number,
  ): Promise<{ readonly changed: readonly number[]; readonly ownKeyMismatch: boolean }> {
    const verification = await session.verifyIdentityKeys({ members, selfId });
    if (verification.ownKeyMismatch) {
      this.ownKeyMismatchRooms.update((map) => ({ ...map, [roomId]: true }));
    } else if (this.ownKeyMismatchRooms()[roomId]) {
      this.ownKeyMismatchRooms.update((map) => omitKey(map, roomId));
    }
    if (verification.changed.length > 0) {
      this.pendingTrustMembers.set(
        roomId,
        members.filter((m) => verification.changed.includes(m.userId)),
      );
      this.changedMembersByRoom.update((map) => ({ ...map, [roomId]: verification.changed }));
    } else if (this.changedMembersByRoom()[roomId]) {
      this.pendingTrustMembers.delete(roomId);
      this.changedMembersByRoom.update((map) => omitKey(map, roomId));
    }
    return verification;
  }

  /**
   * Decrypt path: verifies (and pins on first use) only the message sender's keys, plus the
   * roster's own entry (never pinned). Adds a changed key to the room's warnings but never clears
   * warnings found for other members (S9 R27). The own-key notice is set on a mismatch, as the
   * decrypt path did before T7b (F-10, S9 R26), and cleared only when the roster's own entry, with
   * both keys, was compared with the local identity and matched: a roster without that entry checks
   * nothing, so it never clears a notice another check set.
   */
  private async verifySenderIdentityKeys(
    session: SenderKeySession,
    roomId: string,
    sender: readonly EpochMember[],
    selfId: number,
  ): Promise<void> {
    const verification = await session.verifyIdentityKeys({ members: sender, selfId });
    const ownChecked =
      verification.ownKeyReady &&
      sender.some((member) => member.userId === selfId && member.signingPublicKeyBase64 !== null);
    if (verification.ownKeyMismatch) {
      this.ownKeyMismatchRooms.update((map) => ({ ...map, [roomId]: true }));
    } else if (ownChecked && this.ownKeyMismatchRooms()[roomId]) {
      this.ownKeyMismatchRooms.update((map) => omitKey(map, roomId));
    }
    if (verification.changed.length === 0) {
      return;
    }
    const changed = new Set(verification.changed);
    this.pendingTrustMembers.set(roomId, [
      ...(this.pendingTrustMembers.get(roomId) ?? []).filter((m) => !changed.has(m.userId)),
      ...sender.filter((m) => changed.has(m.userId)),
    ]);
    this.changedMembersByRoom.update((map) => ({
      ...map,
      [roomId]: [...new Set([...(map[roomId] ?? []), ...changed])],
    }));
  }
}

export {
  IdentityKeyChangedError,
  OwnIdentityKeyMismatchError,
  RoomKeysNotReadyError,
} from './chat-crypto.errors';

function epochKeyOf(roomId: string, keyEpoch: number): string {
  return `${roomId}:${keyEpoch}`;
}

function isStoredPlaintext(value: unknown): value is StoredPlaintextRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string' &&
    'idempotencyKey' in value &&
    typeof value.idempotencyKey === 'string' &&
    'roomId' in value &&
    typeof value.roomId === 'string' &&
    'text' in value &&
    typeof value.text === 'string'
  );
}

/** F-22: a stored plaintext belongs to a message only when every binding field matches. */
function matchesStoredRecord(record: StoredPlaintextRecord, message: MessageView): boolean {
  return (
    record.id === message.id &&
    record.senderId === message.senderId &&
    record.roomId === message.roomId &&
    record.createdAt === message.createdAt &&
    record.idempotencyKey === message.idempotencyKey
  );
}

function omitKey<T>(
  record: Readonly<Record<string, T>>,
  keyToRemove: string,
): Readonly<Record<string, T>> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => key !== keyToRemove));
}

async function openPlaintextDb(factory: IDBFactory, userId: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(`komwasai-plaintexts-${userId}`, 1);
    request.addEventListener('upgradeneeded', () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(PLAINTEXT_STORE_NAME)) {
        db.createObjectStore(PLAINTEXT_STORE_NAME, { keyPath: 'id' });
      }
    });
    request.addEventListener('success', () => {
      resolve(request.result);
    });
    request.addEventListener('error', () => {
      reject(request.error ?? new Error('Failed to open plaintext database'));
    });
  });
}

function outgoingKey(roomId: string, senderId: number, idempotencyKey: string): string {
  return `${roomId}:${senderId}:${idempotencyKey}`;
}

async function readAllPlaintexts(db: IDBDatabase): Promise<StoredPlaintextRecord[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PLAINTEXT_STORE_NAME, 'readonly');
    const request = tx.objectStore(PLAINTEXT_STORE_NAME).getAll();
    request.addEventListener('success', () => {
      const raw: unknown = request.result;
      resolve(Array.isArray(raw) ? raw.filter((item) => isStoredPlaintext(item)) : []);
    });
    request.addEventListener('error', () => {
      reject(request.error ?? new Error('Failed to read plaintexts'));
    });
  });
}

/** `work`, or a rejection once `ms` passed without an answer. */
async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`No answer within ${ms} ms`));
    }, ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
