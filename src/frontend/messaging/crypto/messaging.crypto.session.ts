/**
 * This browser's side of the Sender Keys scheme. It only talks to the injected key store and to the
 * plain async functions it is given, so it never fetches anything on its own.
 */
import type {
  EncryptedPayloadWire,
  MessageView,
  SenderKeyEnvelopeView,
} from '../../../shared/contracts/messaging.contract.ts';
import type { KeyStore } from './messaging.crypto.key-store.ts';

import { exportPublicKey, generateIdentityKeyPair } from './messaging.crypto.primitives.ts';
import {
  createChainKey,
  decryptMessage,
  encryptMessage,
  unwrapChainKey,
  wrapChainKey,
} from './messaging.crypto.sender-keys.ts';

/** Reported when a server envelope decrypts a message that the cached chain key rejected. */
export type ChainKeyConflict = {
  readonly keyEpoch: number;
  readonly kind: 'key-conflict';
  readonly roomId: string;
  readonly senderId: number;
};

/** Outcome of `SenderKeySession.decrypt`. */
export type DecryptResult =
  | ChainKeyConflict
  | { readonly kind: 'ok'; readonly text: string }
  | { readonly kind: 'undecryptable' };

/** The encrypted fields of a `message.send` frame. */
export type EncryptedMessageFields = EncryptedPayloadWire & {
  readonly chainIndex: number;
  readonly keyEpoch: number;
};

/** Fetches the envelope that wraps `senderId`'s chain key for this user, or null when there is none. */
export type EnvelopeLoader = (
  roomId: string,
  keyEpoch: number,
  senderId: number,
) => Promise<null | SenderKeyEnvelopeView>;

export type EpochMember = {
  readonly publicKeyBase64: string;
  readonly userId: number;
};

/** Outcome of verifying a room's roster identity keys (S5, F-10). */
export type IdentityKeyCheck = {
  /** Other members (never `selfId`) whose key differs from its TOFU pin. */
  readonly changed: readonly number[];
  /** True when the local identity exists and the roster's `selfId` key differs from it. */
  readonly ownKeyMismatch: boolean;
  /** False when this device has not created/stored its local identity yet. */
  readonly ownKeyReady: boolean;
};

/** An envelope to upload. The server adds `senderId` from the authenticated user. */
export type SenderKeyEnvelopeUpload = Omit<SenderKeyEnvelopeView, 'senderId'>;

export class SenderKeySession {
  /** Serializes chain key creation and chain index reservation within this tab. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly store: KeyStore) {}

  /**
   * Decrypts a stored message. Never throws, never overwrites a cached chain key, never caches an
   * unwrapped key for `selfId`, and only caches another sender's unwrapped key after it
   * authenticates the message. When a cached key fails to authenticate the message but a server
   * envelope does, reports `{ kind: 'key-conflict', ... }` without adopting or replacing the key.
   */
  async decrypt(
    message: MessageView,
    loadEnvelope: EnvelopeLoader,
    selfId: number,
  ): Promise<DecryptResult> {
    try {
      const binding = {
        chainIndex: message.chainIndex,
        idempotencyKey: message.idempotencyKey,
        keyEpoch: message.keyEpoch,
        roomId: message.roomId,
        senderId: message.senderId,
      };
      const id = { keyEpoch: message.keyEpoch, roomId: message.roomId, senderId: message.senderId };
      const cached = await this.store.getChainKey(id);
      if (cached !== null) {
        const fromCache = await decryptMessage(cached, binding, message);
        if (fromCache !== null) {
          return { kind: 'ok', text: fromCache };
        }
        const fresh = await this.unwrapFor(message, loadEnvelope, selfId);
        if (fresh !== null && (await decryptMessage(fresh, binding, message)) !== null) {
          return {
            keyEpoch: message.keyEpoch,
            kind: 'key-conflict',
            roomId: message.roomId,
            senderId: message.senderId,
          };
        }
        return { kind: 'undecryptable' };
      }
      const fresh = await this.unwrapFor(message, loadEnvelope, selfId);
      if (fresh === null) {
        return { kind: 'undecryptable' };
      }
      const plain = await decryptMessage(fresh, binding, message);
      if (plain === null) {
        return { kind: 'undecryptable' };
      }
      if (message.senderId !== selfId) {
        return await this.exclusive(async (): Promise<DecryptResult> => {
          const existing = await this.store.getChainKey(id);
          if (existing === null) {
            await this.store.saveChainKey(id, fresh);
            return { kind: 'ok', text: plain };
          }
          const fromExisting = await decryptMessage(existing, binding, message);
          if (fromExisting !== null) {
            return { kind: 'ok', text: fromExisting };
          }
          return {
            keyEpoch: message.keyEpoch,
            kind: 'key-conflict',
            roomId: message.roomId,
            senderId: message.senderId,
          };
        });
      }
      return { kind: 'ok', text: plain };
    } catch {
      return { kind: 'undecryptable' };
    }
  }

  /** Removes every chain key and chain index stored for `roomId` (F-05). */
  async deleteRoomKeys(roomId: string): Promise<void> {
    await this.exclusive(async () => {
      await this.store.deleteRoomKeys(roomId);
    });
  }

  /**
   * Encrypts one message with this user's chain key for the epoch. The chain index is reserved and
   * persisted atomically before encrypting (F-03), so an index is never used twice across tabs.
   */
  async encrypt({
    idempotencyKey,
    keyEpoch,
    roomId,
    selfId,
    text,
  }: {
    readonly idempotencyKey: string;
    readonly keyEpoch: number;
    readonly roomId: string;
    readonly selfId: number;
    readonly text: string;
  }): Promise<EncryptedMessageFields> {
    const { chainIndex, chainKey } = await this.exclusive(async () => {
      const key = await this.store.getChainKey({ keyEpoch, roomId, senderId: selfId });
      if (key === null) {
        throw new Error(
          `No own chain key for room ${roomId} epoch ${keyEpoch}; call prepareEpoch first`,
        );
      }
      const next = await this.store.reserveNextChainIndex(roomId, keyEpoch);
      return { chainIndex: next, chainKey: key };
    });
    const payload = await encryptMessage(
      chainKey,
      { chainIndex, idempotencyKey, keyEpoch, roomId, senderId: selfId },
      text,
    );
    return { ...payload, chainIndex, keyEpoch };
  }

  /** Creates the identity pair and publishes its public key the first time; later calls do nothing. */
  async ensureIdentity(publish: (publicKeyBase64: string) => Promise<void>): Promise<void> {
    await this.exclusive(async () => {
      if ((await this.store.getIdentity()) !== null) {
        return;
      }
      const identity = await generateIdentityKeyPair();
      const publicKey = await exportPublicKey(identity.publicKey);
      await publish(publicKey.toBase64());
      await this.store.saveIdentity(identity);
    });
  }

  /** Removes chain keys and chain indexes for epochs older than `keepEpoch` in `roomId` (F-05). */
  async pruneEpochKeys(roomId: string, keepEpoch: number): Promise<void> {
    await this.exclusive(async () => {
      await this.store.pruneEpochKeys(roomId, keepEpoch);
    });
  }

  /**
   * Drops a cached chain key for another sender after a user-approved conflict reset (F-01
   * recovery), so the next decrypt can fetch the genuine envelope. Never deletes `selfId`'s own
   * sending chain key.
   */
  async resetSenderChainKey({
    keyEpoch,
    roomId,
    selfId,
    senderId,
  }: {
    readonly keyEpoch: number;
    readonly roomId: string;
    readonly selfId: number;
    readonly senderId: number;
  }): Promise<void> {
    if (senderId === selfId) {
      return;
    }
    await this.exclusive(async () => {
      await this.store.deleteChainKey({ keyEpoch, roomId, senderId });
    });
  }

  /** Re-pins the given identity keys of the other members: the user trusted them (S5). */
  async trustIdentityKeys({
    members,
    selfId,
  }: {
    readonly members: readonly EpochMember[];
    readonly selfId: number;
  }): Promise<void> {
    await Promise.all(
      members
        .filter(({ userId }) => userId !== selfId)
        .map(async ({ publicKeyBase64, userId }) =>
          this.store.savePinnedKey(userId, publicKeyBase64),
        ),
    );
  }

  /**
   * Trust on first use (S5): pins the identity key of every other member seen for the first time
   * and returns the ids of other members whose key differs from its pin (never `selfId`). For
   * `selfId`, compares the roster entry directly against the locally held identity public key on a
   * separate `ownKeyMismatch` channel (F-10); a missing local identity is reported as `ownKeyReady:
   * false`, not a mismatch.
   */
  async verifyIdentityKeys({
    members,
    selfId,
  }: {
    readonly members: readonly EpochMember[];
    readonly selfId: number;
  }): Promise<IdentityKeyCheck> {
    const ownPublicKey = await this.ownPublicKeyBase64();
    const ownKeyReady = ownPublicKey !== null;
    let ownKeyMismatch = false;
    const outcomes = await Promise.all(
      members.map(async ({ publicKeyBase64, userId }) => {
        if (userId === selfId) {
          if (ownKeyReady && publicKeyBase64 !== ownPublicKey) {
            ownKeyMismatch = true;
          }
          return null;
        }
        const pinned = await this.store.getPinnedKey(userId);
        if (pinned === null) {
          await this.store.savePinnedKey(userId, publicKeyBase64);
          return null;
        }
        return pinned === publicKeyBase64 ? null : userId;
      }),
    );
    return {
      changed: outcomes.filter((userId) => userId !== null),
      ownKeyMismatch,
      ownKeyReady,
    };
  }

  /**
   * Creates this user's chain key for the epoch when there is none yet, and returns it wrapped for
   * every member. `members` must include self with a key matching the local identity; otherwise
   * fails closed without wrapping anything. Returns [] when the epoch already has an own chain
   * key.
   */
  async prepareEpoch({
    keyEpoch,
    members,
    roomId,
    selfId,
  }: {
    readonly keyEpoch: number;
    readonly members: readonly EpochMember[];
    readonly roomId: string;
    readonly selfId: number;
  }): Promise<SenderKeyEnvelopeUpload[]> {
    return this.exclusive(async () => {
      const ownPublicKey = await this.ownPublicKeyBase64();
      const selfMembers = members.filter(({ userId }) => userId === selfId);
      if (
        ownPublicKey === null ||
        selfMembers.length === 0 ||
        selfMembers.some(({ publicKeyBase64 }) => publicKeyBase64 !== ownPublicKey)
      ) {
        throw new Error('Own identity key in roster does not match local identity');
      }
      if ((await this.store.getChainKey({ keyEpoch, roomId, senderId: selfId })) !== null) {
        return [];
      }
      const chain = await createChainKey();
      const envelopes = await Promise.all(
        members.map(async ({ publicKeyBase64, userId }): Promise<SenderKeyEnvelopeUpload> => {
          const wrapped = await wrapChainKey(chain.raw, Uint8Array.fromBase64(publicKeyBase64), {
            keyEpoch,
            recipientId: userId,
            roomId,
            senderId: selfId,
          });
          return { ...wrapped, keyEpoch, recipientId: userId, roomId };
        }),
      );
      chain.raw.fill(0);
      await this.store.saveChainKey({ keyEpoch, roomId, senderId: selfId }, chain.key);
      await this.store.saveNextChainIndex(roomId, keyEpoch, 0);
      return envelopes;
    });
  }

  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => null);
    return run;
  }

  private async ownPublicKeyBase64(): Promise<null | string> {
    const identity = await this.store.getIdentity();
    if (identity === null) {
      return null;
    }
    const bytes = await exportPublicKey(identity.publicKey);
    return bytes.toBase64();
  }

  private async unwrapFor(
    message: MessageView,
    loadEnvelope: EnvelopeLoader,
    selfId: number,
  ): Promise<CryptoKey | null> {
    const identity = await this.store.getIdentity();
    if (identity === null) {
      return null;
    }
    const envelope = await loadEnvelope(message.roomId, message.keyEpoch, message.senderId);
    if (envelope === null) {
      return null;
    }
    return unwrapChainKey(envelope, identity, {
      keyEpoch: message.keyEpoch,
      recipientId: selfId,
      roomId: message.roomId,
      senderId: message.senderId,
    });
  }
}
