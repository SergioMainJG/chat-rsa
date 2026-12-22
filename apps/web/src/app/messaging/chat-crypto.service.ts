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
import { MessagingApiService } from './messaging-api.service';

export type StoredPlaintextRecord = {
  readonly createdAt?: string;
  readonly id: string;
  readonly idempotencyKey: string;
  readonly roomId: string;
  readonly senderId?: number;
  readonly text: string;
};

const PLAINTEXT_STORE_NAME = 'plaintexts';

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
  private readonly plaintextById = new Map<string, string>();
  private readonly plaintextByIdempotency = new Map<string, string>();
  private plaintextDb: IDBDatabase | null = null;
  private readonly plaintextRecords = new Map<string, StoredPlaintextRecord>();
  private readonly preparedEpochs = new Set<string>();
  private session: null | SenderKeySession = null;
  private sessionPromise: null | Promise<SenderKeySession> = null;

  /**
   * Decrypts a single MessageView sequentially through the local E2EE SenderKeySession. Verifies
   * TOFU pins (never auto-trusting changed keys), refetches envelopes on cache miss, records
   * key-conflict notices (F-01), and persists plaintexts in user-scoped IndexedDB.
   */
  async decryptMessage(message: MessageView, selfId: number): Promise<null | string> {
    const cachedById = this.plaintextById.get(message.id);
    if (cachedById !== undefined) {
      return cachedById;
    }
    const cachedByKey = this.plaintextByIdempotency.get(message.idempotencyKey);
    if (cachedByKey !== undefined) {
      this.plaintextById.set(message.id, cachedByKey);
      const record: StoredPlaintextRecord = {
        createdAt: message.createdAt,
        id: message.id,
        idempotencyKey: message.idempotencyKey,
        roomId: message.roomId,
        senderId: message.senderId,
        text: cachedByKey,
      };
      this.plaintextRecords.set(message.id, record);
      void this.persistPlaintext(record);
      return cachedByKey;
    }

    return this.enqueueDecrypt(async () => {
      const rechecked =
        this.plaintextById.get(message.id) ??
        this.plaintextByIdempotency.get(message.idempotencyKey);
      if (rechecked !== undefined) {
        this.plaintextById.set(message.id, rechecked);
        return rechecked;
      }

      const session = await this.ensureSession(selfId);
      const members = await this.loadEpochMembers(message.roomId);
      await this.verifyAndRecordIdentityKeys(session, message.roomId, members, selfId);

      const result = await session.decrypt(
        message,
        async (roomId, keyEpoch, senderId) =>
          this.loadEnvelopeForSender(roomId, keyEpoch, senderId),
        selfId,
      );

      if (result.kind === 'ok') {
        this.plaintextById.set(message.id, result.text);
        this.plaintextByIdempotency.set(message.idempotencyKey, result.text);
        const record: StoredPlaintextRecord = {
          createdAt: message.createdAt,
          id: message.id,
          idempotencyKey: message.idempotencyKey,
          roomId: message.roomId,
          senderId: message.senderId,
          text: result.text,
        };
        this.plaintextRecords.set(message.id, record);
        await this.persistPlaintext(record);
        return result.text;
      }
      if (result.kind === 'key-conflict') {
        this.keyConflictsByRoom.update((map) => {
          const current = new Set(map[result.roomId] ?? []);
          current.add(result.senderId);
          return { ...map, [result.roomId]: [...current] };
        });
      }
      return null;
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
    this.plaintextByIdempotency.set(idempotencyKey, text);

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

  /** Synchronous cache lookup so own/already-decrypted messages render with zero flash. */
  getCachedPlaintext(messageId: string, idempotencyKey: string): null | string {
    return (
      this.plaintextById.get(messageId) ?? this.plaintextByIdempotency.get(idempotencyKey) ?? null
    );
  }

  /** Invalidates cached sender-key envelopes for a room epoch (e.g. on `sender-keys.available`). */
  invalidateEnvelopes(roomId: string, keyEpoch: number): void {
    this.envelopesCache.delete(`${roomId}:${keyEpoch}`);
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

    const members = await this.loadEpochMembers(room.id);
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

  /** Drops stale epoch caches and local chain keys below `activeEpoch` after `room.rotated`. */
  async pruneOldEpochs(roomId: string, activeEpoch: number): Promise<void> {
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
    this.plaintextById.clear();
    this.plaintextByIdempotency.clear();
    this.plaintextRecords.clear();
    this.preparedEpochs.clear();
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

  private async enqueueDecrypt<T>(work: () => Promise<T>): Promise<T> {
    const run = this.decryptQueue.then(work, work);
    this.decryptQueue = run.catch(() => null);
    return run;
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

  private async loadEpochMembers(roomId: string): Promise<EpochMember[]> {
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

  private async loadPersistedPlaintexts(userId: number): Promise<void> {
    if (typeof indexedDB === 'undefined') {
      return;
    }
    try {
      const db = await openPlaintextDb(userId);
      this.plaintextDb = db;
      const rows = await readAllPlaintexts(db);
      for (const row of rows) {
        this.plaintextById.set(row.id, row.text);
        this.plaintextRecords.set(row.id, row);
        if (row.idempotencyKey) {
          this.plaintextByIdempotency.set(row.idempotencyKey, row.text);
        }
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
}

export {
  IdentityKeyChangedError,
  OwnIdentityKeyMismatchError,
  RoomKeysNotReadyError,
} from './chat-crypto.errors';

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

function omitKey<T>(
  record: Readonly<Record<string, T>>,
  keyToRemove: string,
): Readonly<Record<string, T>> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => key !== keyToRemove));
}

async function openPlaintextDb(userId: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(`komwasai-plaintexts-${userId}`, 1);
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
