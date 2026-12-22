import type {
  MessageView,
  RoomSummary,
  SenderKeyEnvelopeView,
} from '@chat-rsa/contracts/messaging';
import type { MessageSendPayload } from '@chat-rsa/contracts/messaging-socket';

import { inject, Service, signal } from '@angular/core';

import { RoomKeysNotReadyError } from './chat-crypto.errors';
import {
  IndexedDbKeyStore,
  InMemoryKeyStore,
  type KeyStore,
} from './crypto/messaging.crypto.key-store';
import { type EpochMember, SenderKeySession } from './crypto/messaging.crypto.session';
import { MessagingApiService } from './messaging-api.service';

type StoredPlaintext = {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly roomId: string;
  readonly text: string;
};

const PLAINTEXT_STORE_NAME = 'plaintexts';

@Service()
export class ChatCryptoService {
  readonly identityReady = signal(false);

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
  private readonly plaintextById = new Map<string, string>();
  private readonly plaintextByIdempotency = new Map<string, string>();
  private plaintextDb: IDBDatabase | null = null;
  private readonly preparedEpochs = new Set<string>();
  private session: null | SenderKeySession = null;
  private sessionPromise: null | Promise<SenderKeySession> = null;

  /**
   * Decrypts a single MessageView sequentially through the local E2EE SenderKeySession. Refetches
   * envelopes whenever the sender's envelope is missing from cache, and persists decrypted
   * plaintexts in user-scoped IndexedDB so history survives page reloads.
   */
  async decryptMessage(message: MessageView, selfId: number): Promise<null | string> {
    const cachedById = this.plaintextById.get(message.id);
    if (cachedById !== undefined) {
      return cachedById;
    }
    const cachedByKey = this.plaintextByIdempotency.get(message.idempotencyKey);
    if (cachedByKey !== undefined) {
      this.plaintextById.set(message.id, cachedByKey);
      void this.persistPlaintext({
        id: message.id,
        idempotencyKey: message.idempotencyKey,
        roomId: message.roomId,
        text: cachedByKey,
      });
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
      await session.trustIdentityKeys({ members, selfId });

      const result = await session.decrypt(
        message,
        async (roomId, keyEpoch, senderId) =>
          this.loadEnvelopeForSender(roomId, keyEpoch, senderId),
        selfId,
      );

      if (result.kind === 'ok') {
        this.plaintextById.set(message.id, result.text);
        this.plaintextByIdempotency.set(message.idempotencyKey, result.text);
        await this.persistPlaintext({
          id: message.id,
          idempotencyKey: message.idempotencyKey,
          roomId: message.roomId,
          text: result.text,
        });
        return result.text;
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
    await this.session?.deleteRoomKeys(roomId);
  }

  /**
   * Encrypts a message for `room` using the per-message HKDF ratchet. Refuses to prepare a new
   * epoch until every member in `room.memberIds` has published both X25519 and Ed25519 public keys,
   * so no member is ever locked out of decrypting the epoch.
   */
  async encryptForRoom(
    room: RoomSummary,
    selfId: number,
    text: string,
  ): Promise<MessageSendPayload> {
    const session = await this.ensureSession(selfId);
    await this.prepareRoomEpoch(room, selfId);

    const idempotencyKey = crypto.randomUUID();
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
   * member has published their identity + signing public keys.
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
    const readyIds = new Set(members.map((m) => m.userId));
    const allReady = room.memberIds.every((id) => readyIds.has(id));
    if (!allReady) {
      throw new RoomKeysNotReadyError();
    }

    await session.trustIdentityKeys({ members, selfId });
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

  reset(): void {
    this.session = null;
    this.sessionPromise = null;
    this.activeUserId = null;
    this.envelopesCache.clear();
    this.pendingEnvelopeUploads.clear();
    this.plaintextById.clear();
    this.plaintextByIdempotency.clear();
    this.preparedEpochs.clear();
    this.plaintextDb?.close();
    this.plaintextDb = null;
    this.identityReady.set(false);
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
    // Always refetch on miss so newly uploaded envelopes are discovered immediately.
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
        if (row.idempotencyKey) {
          this.plaintextByIdempotency.set(row.idempotencyKey, row.text);
        }
      }
    } catch {
      // IndexedDB unavailable or blocked; fall back to in-memory map for this tab.
    }
  }

  private async persistPlaintext(entry: StoredPlaintext): Promise<void> {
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
}

export { RoomKeysNotReadyError } from './chat-crypto.errors';

function isStoredPlaintext(value: unknown): value is StoredPlaintext {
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

async function readAllPlaintexts(db: IDBDatabase): Promise<StoredPlaintext[]> {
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
