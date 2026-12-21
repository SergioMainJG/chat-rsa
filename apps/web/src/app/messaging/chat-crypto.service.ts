import type {
  MessageView,
  RoomSummary,
  SenderKeyEnvelopeView,
} from '@chat-rsa/contracts/messaging';
import type { MessageSendPayload } from '@chat-rsa/contracts/messaging-socket';

import { inject, Service, signal } from '@angular/core';

import {
  IndexedDbKeyStore,
  InMemoryKeyStore,
  type KeyStore,
} from './crypto/messaging.crypto.key-store';
import { type EpochMember, SenderKeySession } from './crypto/messaging.crypto.session';
import { MessagingApiService } from './messaging-api.service';

@Service()
export class ChatCryptoService {
  readonly identityReady = signal(false);

  private activeUserId: null | number = null;
  private readonly api = inject(MessagingApiService);
  private readonly envelopesCache = new Map<string, SenderKeyEnvelopeView[]>();
  private readonly plaintextById = new Map<string, string>();
  private readonly plaintextByIdempotency = new Map<string, string>();
  private readonly preparedEpochs = new Set<string>();
  private session: null | SenderKeySession = null;

  /** Decrypts a single MessageView using the local E2EE SenderKeySession and cached envelopes. */
  async decryptMessage(message: MessageView, selfId: number): Promise<null | string> {
    const cached =
      this.plaintextById.get(message.id) ?? this.plaintextByIdempotency.get(message.idempotencyKey);
    if (cached !== undefined) {
      this.plaintextById.set(message.id, cached);
      return cached;
    }
    const session = await this.ensureSession(selfId);
    const members = await this.loadEpochMembers(message.roomId);
    await session.trustIdentityKeys({ members, selfId });

    const result = await session.decrypt(
      message,
      async (roomId, keyEpoch, senderId) => {
        const key = `${roomId}:${keyEpoch}`;
        let list = this.envelopesCache.get(key);
        if (!list) {
          list = await this.api.listSenderKeys(roomId, keyEpoch);
          this.envelopesCache.set(key, list);
        }
        return list.find((env) => env.senderId === senderId) ?? null;
      },
      selfId,
    );

    if (result.kind === 'ok') {
      this.plaintextById.set(message.id, result.text);
      return result.text;
    }
    return null;
  }

  /**
   * Encrypts a message for `room` using the per-message HKDF ratchet and prepares epoch keys if
   * needed.
   */
  async encryptForRoom(
    room: RoomSummary,
    selfId: number,
    text: string,
  ): Promise<MessageSendPayload> {
    const session = await this.ensureSession(selfId);
    const epochKey = `${room.id}:${room.keyEpoch}`;
    if (!this.preparedEpochs.has(epochKey)) {
      const members = await this.loadEpochMembers(room.id);
      const envelopes = await session.prepareEpoch({
        keyEpoch: room.keyEpoch,
        members,
        roomId: room.id,
        selfId,
      });
      if (envelopes.length > 0) {
        await this.api.uploadSenderKeys(room.id, room.keyEpoch, envelopes);
      }
      this.preparedEpochs.add(epochKey);
    }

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

  /** Initializes or reuses the user-scoped E2EE SenderKeySession and publishes public identity keys. */
  async ensureSession(userId: number): Promise<SenderKeySession> {
    if (this.session && this.activeUserId === userId) {
      return this.session;
    }
    const store: KeyStore =
      typeof indexedDB === 'undefined' ? new InMemoryKeyStore() : new IndexedDbKeyStore(userId);
    const session = new SenderKeySession(store);
    await session.ensureIdentity(async (keys) => {
      await this.api.publishIdentityKey({
        publicKey: keys.publicKey,
        signingPublicKey: keys.signingPublicKey,
      });
    });
    this.session = session;
    this.activeUserId = userId;
    this.identityReady.set(true);
    return session;
  }

  reset(): void {
    this.session = null;
    this.activeUserId = null;
    this.envelopesCache.clear();
    this.plaintextById.clear();
    this.plaintextByIdempotency.clear();
    this.preparedEpochs.clear();
    this.identityReady.set(false);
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
}
