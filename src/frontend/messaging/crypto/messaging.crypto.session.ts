/**
 * This browser's side of the Sender Keys scheme. It only talks to the injected key store and to the
 * plain async functions it is given, so it never fetches anything on its own.
 */
import type {
  EncryptedPayloadWire,
  MessageView,
  SenderKeyEnvelopeView,
} from '../../../shared/contracts/messaging.contract.ts';

import {
  type ChainKeyId,
  type ChainState,
  hasSigningKeys,
  type KeyStore,
  type SigningIdentity,
  type SkippedKeyId,
} from './messaging.crypto.key-store.ts';
import {
  exportPublicKey,
  generateIdentityKeyPair,
  generateSigningKeyPair,
  type IdentityKeyPair,
  importSigningPublicKey,
} from './messaging.crypto.primitives.ts';
import {
  createChainKey,
  decryptWithMessageKey,
  encryptWithMessageKey,
  MAX_RATCHET_ADVANCE,
  MAX_SKIPPED_MESSAGE_KEYS,
  type MessageBinding,
  ratchetStep,
  signMessagePayload,
  unwrapChainKey,
  verifyMessagePayload,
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
  readonly signature: string;
};

/** Fetches the envelope that wraps `senderId`'s chain key for this user, or null when there is none. */
export type EnvelopeLoader = (
  roomId: string,
  keyEpoch: number,
  senderId: number,
) => Promise<null | SenderKeyEnvelopeView>;

export type EpochMember = {
  readonly publicKeyBase64: string;
  /** The member's Ed25519 public key, or null while the member has not published one (F-01). */
  readonly signingPublicKeyBase64: null | string;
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

/** The public halves of this user's identity, as `PUT /api/keys/identity` takes them. */
export type PublishedIdentityKeys = {
  readonly publicKey: string;
  readonly signingPublicKey: string;
};

/** Optional Web Locks adapter (defaults to `navigator.locks` when present; injectable for tests). */
export type CrossTabLocks = {
  readonly request: <T>(
    name: string,
    options: { readonly mode: LockMode },
    callback: () => Promise<T>,
  ) => Promise<T>;
};

type LockMode = 'exclusive' | 'shared';

/**
 * In-process readers/writer state of one room lock: the last writer, the readers since it, and how
 * many holders are queued or running (the entry is dropped when none is left).
 */
type RoomLockState = { holders: number; readers: Set<Promise<unknown>>; writer: Promise<unknown> };

/** Separates the two base64 keys of a pin; base64 never contains it. */
const PIN_SEPARATOR = '.';
/** Serializes send/receive ratchet steps across multiple SenderKeySession instances in one process. */
const CHAIN_LOCKS = new Map<string, Promise<unknown>>();
/**
 * Room-wide readers/writer locks in one process: ratchet steps of a room hold it shared, and
 * deleting or pruning the room's keys holds it exclusive, so no step writes deleted keys back
 * (F-28).
 */
const ROOM_LOCKS = new Map<string, RoomLockState>();

/** The TOFU pin of a member: both identity public keys (S5, F-01). */
function pinOf(publicKeyBase64: string, signingPublicKeyBase64: string): string {
  return `${publicKeyBase64}${PIN_SEPARATOR}${signingPublicKeyBase64}`;
}

/** An envelope to upload. The server adds `senderId` from the authenticated user. */
export type SenderKeyEnvelopeUpload = Omit<SenderKeyEnvelopeView, 'senderId'>;

export class SenderKeySession {
  /** Serializes chain key creation and chain index reservation within this tab. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: KeyStore,
    private readonly locks?: CrossTabLocks,
  ) {}

  /**
   * Decrypts a stored message under the per-message HKDF ratchet (F-02) after verifying the
   * sender's Ed25519 signature (F-01). Never throws, never overwrites a cached chain with a
   * conflicting key, never mutates `selfId`'s own sending chain, and deletes skipped message keys
   * upon use. An already-consumed index or one past `MAX_SKIPPED_MESSAGE_KEYS` is `undecryptable`.
   */
  async decrypt(
    message: MessageView,
    loadEnvelope: EnvelopeLoader,
    selfId: number,
  ): Promise<DecryptResult> {
    try {
      const binding: MessageBinding = {
        chainIndex: message.chainIndex,
        idempotencyKey: message.idempotencyKey,
        keyEpoch: message.keyEpoch,
        roomId: message.roomId,
        senderId: message.senderId,
      };
      const identity = await this.store.getIdentity();
      if (identity === null) {
        return { kind: 'undecryptable' };
      }
      const signingPublicKey = await this.senderSigningPublicKey(
        message.senderId,
        selfId,
        identity,
      );
      if (
        signingPublicKey === null ||
        !(await verifyMessagePayload(binding, message, message.signature, signingPublicKey))
      ) {
        return { kind: 'undecryptable' };
      }
      const id: ChainKeyId = {
        keyEpoch: message.keyEpoch,
        roomId: message.roomId,
        senderId: message.senderId,
      };
      if (message.senderId === selfId) {
        return await this.decryptOwn(message, binding, id, loadEnvelope, selfId);
      }
      return await this.decryptPeer(message, binding, id, loadEnvelope, selfId);
    } catch {
      return { kind: 'undecryptable' };
    }
  }

  /** Removes every chain key, chain index, and skipped message key stored for `roomId` (F-05). */
  async deleteRoomKeys(roomId: string): Promise<void> {
    await this.withRoomLock(roomId, 'exclusive', async () =>
      this.exclusive(async () => {
        await this.store.deleteRoomKeys(roomId);
      }),
    );
  }

  /**
   * Encrypts one message by advancing this user's per-message HKDF ratchet (F-02). Serialized
   * across tabs via Web Locks when available and persisted in a single readwrite transaction
   * (F-03), overwriting the prior chain key immediately.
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
    const ownId: ChainKeyId = { keyEpoch, roomId, senderId: selfId };
    const { chainIndex, messageKey, signingPrivateKey } = await this.withRoomLock(
      roomId,
      'shared',
      async () =>
        this.withChainLock(`chat-rsa.send.${roomId}.${keyEpoch}`, async () =>
          this.exclusive(async () => {
            const identity = await this.store.getIdentity();
            if (identity === null || !hasSigningKeys(identity)) {
              throw new Error('Local signing identity is not ready');
            }
            const state = await this.store.getChainState(ownId);
            if (state === null) {
              throw new Error(
                `No own chain key for room ${roomId} epoch ${keyEpoch}; call prepareEpoch first`,
              );
            }
            const { messageKey: derivedMessageKey, nextChainKey } = await ratchetStep(
              state.chainKey,
              { ...ownId, chainIndex: state.index },
            );
            await this.store.saveSendChainStep(ownId, {
              chainKey: nextChainKey,
              envelopeSignature: state.envelopeSignature,
              index: state.index + 1,
            });
            return {
              chainIndex: state.index,
              messageKey: derivedMessageKey,
              signingPrivateKey: identity.signingPrivateKey,
            };
          }),
        ),
    );
    const binding: MessageBinding = {
      chainIndex,
      idempotencyKey,
      keyEpoch,
      roomId,
      senderId: selfId,
    };
    const payload = await encryptWithMessageKey(messageKey, binding, text);
    const signature = await signMessagePayload(binding, payload, signingPrivateKey);
    return { ...payload, chainIndex, keyEpoch, signature };
  }

  /**
   * Creates the X25519 and Ed25519 pairs and publishes both public keys the first time. An identity
   * from before version 3 keeps its X25519 pair, gets a signing pair and republishes both keys
   * (F-01). Nothing is stored when publishing fails; later calls do nothing.
   */
  async ensureIdentity(publish: (keys: PublishedIdentityKeys) => Promise<void>): Promise<void> {
    await this.exclusive(async () => {
      const existing = await this.store.getIdentity();
      if (existing !== null && hasSigningKeys(existing)) {
        return;
      }
      const identity = existing ?? (await generateIdentityKeyPair());
      const signing = await generateSigningKeyPair();
      const publicKey = await exportPublicKey(identity.publicKey);
      const signingPublicKey = await exportPublicKey(signing.publicKey);
      await publish({
        publicKey: publicKey.toBase64(),
        signingPublicKey: signingPublicKey.toBase64(),
      });
      await this.store.saveIdentity({
        privateKey: identity.privateKey,
        publicKey: identity.publicKey,
        signingPrivateKey: signing.privateKey,
        signingPublicKey: signing.publicKey,
      });
    });
  }

  /** Removes chain keys and chain indexes for epochs older than `keepEpoch` in `roomId` (F-05). */
  async pruneEpochKeys(roomId: string, keepEpoch: number): Promise<void> {
    await this.withRoomLock(roomId, 'exclusive', async () =>
      this.exclusive(async () => {
        await this.store.pruneEpochKeys(roomId, keepEpoch);
      }),
    );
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
    await this.withChainLock(`chat-rsa.recv.${roomId}.${keyEpoch}.${senderId}`, async () => {
      await this.store.deleteChainKey({ keyEpoch, roomId, senderId });
    });
  }

  /** Re-pins both identity keys of the given other members: the user trusted them (S5). */
  async trustIdentityKeys({
    members,
    selfId,
  }: {
    readonly members: readonly EpochMember[];
    readonly selfId: number;
  }): Promise<void> {
    await Promise.all(
      members.map(async ({ publicKeyBase64, signingPublicKeyBase64, userId }) => {
        if (userId !== selfId && signingPublicKeyBase64 !== null) {
          await this.store.savePinnedKey(userId, pinOf(publicKeyBase64, signingPublicKeyBase64));
        }
      }),
    );
  }

  /**
   * Trust on first use (S5): pins both identity keys (X25519 and Ed25519) of every other member
   * seen for the first time and returns the ids of other members whose keys differ from their pin
   * (never `selfId`). A pin from before signing keys holds only the X25519 key: when that key
   * matches, it is upgraded to both keys without a warning. A member listed without a signing key
   * has not published its identity yet: it is neither pinned nor reported. For `selfId`, compares
   * the roster entry directly against the local identity on a separate `ownKeyMismatch` channel
   * (F-10); a missing local identity (or one without its signing pair) is `ownKeyReady: false`, and
   * an own entry without a signing key is not published yet, not a mismatch.
   */
  async verifyIdentityKeys({
    members,
    selfId,
  }: {
    readonly members: readonly EpochMember[];
    readonly selfId: number;
  }): Promise<IdentityKeyCheck> {
    const own = await this.ownPublicKeysBase64();
    const ownKeyReady = own !== null;
    let ownKeyMismatch = false;
    const outcomes = await Promise.all(
      members.map(async ({ publicKeyBase64, signingPublicKeyBase64, userId }) => {
        if (userId === selfId) {
          if (
            own !== null &&
            (publicKeyBase64 !== own.publicKey ||
              (signingPublicKeyBase64 !== null && signingPublicKeyBase64 !== own.signingPublicKey))
          ) {
            ownKeyMismatch = true;
          }
          return null;
        }
        const pinned = await this.store.getPinnedKey(userId);
        if (signingPublicKeyBase64 === null) {
          // A pinned peer downgraded to null signing key or swapped X25519 key must trigger TOFU (F-27).
          if (pinned === null) {
            return null;
          }
          const separator = pinned.indexOf(PIN_SEPARATOR);
          const pinnedX25519 = separator === -1 ? pinned : pinned.slice(0, separator);
          return separator !== -1 || pinnedX25519 !== publicKeyBase64 ? userId : null;
        }
        const pin = pinOf(publicKeyBase64, signingPublicKeyBase64);
        if (pinned === null || (!pinned.includes(PIN_SEPARATOR) && pinned === publicKeyBase64)) {
          await this.store.savePinnedKey(userId, pin);
          return null;
        }
        return pinned === pin ? null : userId;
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
   * every member. `members` must include self with both keys matching the local identity; otherwise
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
    return this.withRoomLock(roomId, 'shared', async () =>
      this.exclusive(async () => {
        const own = await this.ownPublicKeysBase64();
        const selfMembers = members.filter(({ userId }) => userId === selfId);
        if (
          own === null ||
          selfMembers.length === 0 ||
          selfMembers.some(
            ({ publicKeyBase64, signingPublicKeyBase64 }) =>
              publicKeyBase64 !== own.publicKey || signingPublicKeyBase64 !== own.signingPublicKey,
          )
        ) {
          throw new Error('Own identity key in roster does not match local identity');
        }
        if (members.some(({ signingPublicKeyBase64 }) => signingPublicKeyBase64 === null)) {
          throw new Error('Every member in roster must have a signing key');
        }
        const identity = await this.store.getIdentity();
        if (identity === null || !hasSigningKeys(identity)) {
          throw new Error('Local signing identity is not ready');
        }
        if ((await this.store.getChainKey({ keyEpoch, roomId, senderId: selfId })) !== null) {
          return [];
        }
        const chain = await createChainKey();
        const envelopes = await Promise.all(
          members.map(async ({ publicKeyBase64, userId }): Promise<SenderKeyEnvelopeUpload> => {
            const wrapped = await wrapChainKey(
              chain.raw,
              Uint8Array.fromBase64(publicKeyBase64),
              {
                keyEpoch,
                recipientId: userId,
                roomId,
                senderId: selfId,
              },
              identity.signingPrivateKey,
            );
            return { ...wrapped, keyEpoch, recipientId: userId, roomId };
          }),
        );
        chain.raw.fill(0);
        const ownEnvelope = envelopes.find((envelope) => envelope.recipientId === selfId);
        await this.store.saveSendChainStep(
          { keyEpoch, roomId, senderId: selfId },
          { chainKey: chain.key, envelopeSignature: ownEnvelope?.signature ?? null, index: 0 },
        );
        return envelopes;
      }),
    );
  }

  private async decryptOwn(
    message: MessageView,
    binding: MessageBinding,
    id: ChainKeyId,
    loadEnvelope: EnvelopeLoader,
    selfId: number,
  ): Promise<DecryptResult> {
    const ownState = await this.store.getChainState(id);
    if (
      ownState !== null &&
      message.chainIndex >= ownState.index &&
      message.chainIndex - ownState.index <= MAX_RATCHET_ADVANCE
    ) {
      const { messageKey } = await ratchetTo(
        ownState.chainKey,
        ownState.index,
        message.chainIndex,
        id,
      );
      const fromOwn = await decryptWithMessageKey(messageKey, binding, message);
      if (fromOwn !== null) {
        return { kind: 'ok', text: fromOwn };
      }
    }
    if (message.chainIndex > MAX_RATCHET_ADVANCE) {
      return { kind: 'undecryptable' };
    }
    const fresh = await this.unwrapFor(message, loadEnvelope, selfId);
    if (fresh === null) {
      return { kind: 'undecryptable' };
    }
    const { messageKey } = await ratchetTo(fresh.chainKey, 0, message.chainIndex, id);
    const plain = await decryptWithMessageKey(messageKey, binding, message);
    if (plain === null) {
      return { kind: 'undecryptable' };
    }
    if (
      ownState !== null &&
      ownState.envelopeSignature !== null &&
      fresh.signature !== ownState.envelopeSignature
    ) {
      return {
        keyEpoch: message.keyEpoch,
        kind: 'key-conflict',
        roomId: message.roomId,
        senderId: message.senderId,
      };
    }
    return { kind: 'ok', text: plain };
  }

  private async decryptPeer(
    message: MessageView,
    binding: MessageBinding,
    id: ChainKeyId,
    loadEnvelope: EnvelopeLoader,
    selfId: number,
  ): Promise<DecryptResult> {
    return this.withRoomLock(id.roomId, 'shared', async () =>
      this.withChainLock(`chat-rsa.recv.${id.roomId}.${id.keyEpoch}.${id.senderId}`, async () => {
        const skippedId: SkippedKeyId = { ...id, chainIndex: message.chainIndex };
        const fromSkipped = await this.trySkippedKey(skippedId, binding, message);
        if (fromSkipped !== null) {
          return { kind: 'ok', text: fromSkipped };
        }

        const state = await this.store.getChainState(id);
        if (state !== null) {
          const advanced = await this.tryAdvanceState(state, message, binding, id);
          if (advanced !== null) {
            return advanced;
          }
          return this.probeConflict(state, message, binding, id, loadEnvelope, selfId);
        }

        if (message.chainIndex > MAX_RATCHET_ADVANCE) {
          return { kind: 'undecryptable' };
        }
        const fresh = await this.unwrapFor(message, loadEnvelope, selfId);
        if (fresh === null) {
          return { kind: 'undecryptable' };
        }
        const derived = await ratchetTo(fresh.chainKey, 0, message.chainIndex, id);
        const plain = await decryptWithMessageKey(derived.messageKey, binding, message);
        if (plain === null) {
          return { kind: 'undecryptable' };
        }
        await this.store.saveReceiveChainStep(
          id,
          {
            chainKey: derived.nextChainKey,
            envelopeSignature: fresh.signature,
            index: message.chainIndex + 1,
          },
          derived.skipped,
          MAX_SKIPPED_MESSAGE_KEYS,
        );
        return { kind: 'ok', text: plain };
      }),
    );
  }

  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => null);
    return run;
  }

  private async probeConflict(
    state: ChainState,
    message: MessageView,
    binding: MessageBinding,
    id: ChainKeyId,
    loadEnvelope: EnvelopeLoader,
    selfId: number,
  ): Promise<DecryptResult> {
    // Legacy pre-v3 chain records had no stored envelope signature; never raise a false
    // key-conflict on replays of already-consumed indexes (F-24).
    if (state.envelopeSignature === null && message.chainIndex < state.index) {
      return { kind: 'undecryptable' };
    }
    if (message.chainIndex > MAX_RATCHET_ADVANCE) {
      return { kind: 'undecryptable' };
    }
    const fresh = await this.unwrapFor(message, loadEnvelope, selfId);
    if (
      fresh === null ||
      (state.envelopeSignature !== null && fresh.signature === state.envelopeSignature)
    ) {
      return { kind: 'undecryptable' };
    }
    const derived = await ratchetTo(fresh.chainKey, 0, message.chainIndex, id);
    const plain = await decryptWithMessageKey(derived.messageKey, binding, message);
    if (plain !== null) {
      return {
        keyEpoch: message.keyEpoch,
        kind: 'key-conflict',
        roomId: message.roomId,
        senderId: message.senderId,
      };
    }
    return { kind: 'undecryptable' };
  }

  private async tryAdvanceState(
    state: ChainState,
    message: MessageView,
    binding: MessageBinding,
    id: ChainKeyId,
  ): Promise<DecryptResult | null> {
    if (message.chainIndex < state.index) {
      return null;
    }
    if (message.chainIndex - state.index > MAX_RATCHET_ADVANCE) {
      return null;
    }
    const derived = await ratchetTo(state.chainKey, state.index, message.chainIndex, id);
    const plain = await decryptWithMessageKey(derived.messageKey, binding, message);
    if (plain === null) {
      return null;
    }
    await this.store.saveReceiveChainStep(
      id,
      {
        chainKey: derived.nextChainKey,
        envelopeSignature: state.envelopeSignature,
        index: message.chainIndex + 1,
      },
      derived.skipped,
      MAX_SKIPPED_MESSAGE_KEYS,
    );
    return { kind: 'ok', text: plain };
  }

  private async trySkippedKey(
    skippedId: SkippedKeyId,
    binding: MessageBinding,
    message: MessageView,
  ): Promise<null | string> {
    const key = await this.store.getSkippedMessageKey(skippedId);
    if (key === null) {
      return null;
    }
    const plain = await decryptWithMessageKey(key, binding, message);
    if (plain !== null) {
      await this.store.deleteSkippedMessageKey(skippedId);
      return plain;
    }
    return null;
  }

  private async withChainLock<T>(lockName: string, work: () => Promise<T>): Promise<T> {
    const runInProcess = async (): Promise<T> => {
      const previous = CHAIN_LOCKS.get(lockName) ?? Promise.resolve();
      const next = previous.then(work, work);
      const settled = next.catch(() => null);
      CHAIN_LOCKS.set(lockName, settled);
      try {
        return await next;
      } finally {
        if (CHAIN_LOCKS.get(lockName) === settled) {
          CHAIN_LOCKS.delete(lockName);
        }
      }
    };
    const crossTab: CrossTabLocks | null =
      this.locks ??
      (typeof navigator !== 'undefined' && typeof navigator.locks === 'object'
        ? navigator.locks
        : null);
    if (crossTab !== null) {
      return crossTab.request(lockName, { mode: 'exclusive' }, runInProcess);
    }
    return runInProcess();
  }

  /**
   * Runs `work` under the room-wide lock `chat-rsa.room.<roomId>`, across tabs through Web Locks
   * and within this process through `ROOM_LOCKS` (F-28). Shared holders run together; an exclusive
   * holder waits for every earlier holder, and later holders wait for it. Never nest it.
   */
  private async withRoomLock<T>(
    roomId: string,
    mode: LockMode,
    work: () => Promise<T>,
  ): Promise<T> {
    const lockName = `chat-rsa.room.${roomId}`;
    const runInProcess = async (): Promise<T> => {
      const state = ROOM_LOCKS.get(lockName) ?? {
        holders: 0,
        readers: new Set(),
        writer: Promise.resolve(),
      };
      ROOM_LOCKS.set(lockName, state);
      state.holders += 1;
      const waitFor =
        mode === 'shared' ? state.writer : Promise.all([state.writer, ...state.readers]);
      const run = waitFor.then(work, work);
      const settled = run.catch(() => null);
      if (mode === 'shared') {
        state.readers.add(settled);
      } else {
        state.writer = settled;
        state.readers = new Set();
      }
      try {
        return await run;
      } finally {
        state.readers.delete(settled);
        state.holders -= 1;
        if (state.holders === 0 && ROOM_LOCKS.get(lockName) === state) {
          ROOM_LOCKS.delete(lockName);
        }
      }
    };
    const crossTab: CrossTabLocks | null =
      this.locks ??
      (typeof navigator !== 'undefined' && typeof navigator.locks === 'object'
        ? navigator.locks
        : null);
    if (crossTab !== null) {
      return crossTab.request(lockName, { mode }, runInProcess);
    }
    return runInProcess();
  }

  /** Both local identity public keys, or null while the identity or its signing pair is missing. */
  private async ownPublicKeysBase64(): Promise<null | PublishedIdentityKeys> {
    const identity = await this.store.getIdentity();
    if (identity === null || !hasSigningKeys(identity)) {
      return null;
    }
    const [publicKey, signingPublicKey] = await Promise.all([
      exportPublicKey(identity.publicKey),
      exportPublicKey(identity.signingPublicKey),
    ]);
    return { publicKey: publicKey.toBase64(), signingPublicKey: signingPublicKey.toBase64() };
  }

  private async senderSigningPublicKey(
    senderId: number,
    selfId: number,
    identity: IdentityKeyPair | SigningIdentity,
  ): Promise<CryptoKey | null> {
    if (senderId === selfId) {
      return hasSigningKeys(identity) ? identity.signingPublicKey : null;
    }
    const pinned = await this.store.getPinnedKey(senderId);
    if (pinned === null) {
      return null;
    }
    const separator = pinned.indexOf(PIN_SEPARATOR);
    if (separator === -1) {
      return null;
    }
    try {
      const bytes = Uint8Array.fromBase64(pinned.slice(separator + 1), {
        lastChunkHandling: 'strict',
      });
      return await importSigningPublicKey(bytes);
    } catch {
      return null;
    }
  }

  private async unwrapFor(
    message: MessageView,
    loadEnvelope: EnvelopeLoader,
    selfId: number,
  ): Promise<null | { readonly chainKey: CryptoKey; readonly signature: string }> {
    const identity = await this.store.getIdentity();
    if (identity === null) {
      return null;
    }
    const signingPublicKey = await this.senderSigningPublicKey(message.senderId, selfId, identity);
    if (signingPublicKey === null) {
      return null;
    }
    const envelope = await loadEnvelope(message.roomId, message.keyEpoch, message.senderId);
    if (envelope === null) {
      return null;
    }
    const chainKey = await unwrapChainKey(
      envelope,
      identity,
      {
        keyEpoch: message.keyEpoch,
        recipientId: selfId,
        roomId: message.roomId,
        senderId: message.senderId,
      },
      signingPublicKey,
    );
    return chainKey === null ? null : { chainKey, signature: envelope.signature };
  }
}

async function ratchetTo(
  startChainKey: CryptoKey,
  startIndex: number,
  targetIndex: number,
  id: ChainKeyId,
): Promise<{
  readonly messageKey: CryptoKey;
  readonly nextChainKey: CryptoKey;
  readonly skipped: ReadonlyArray<{ readonly id: SkippedKeyId; readonly key: CryptoKey }>;
}> {
  const keepFrom = Math.max(startIndex, targetIndex - MAX_SKIPPED_MESSAGE_KEYS);
  const skipped: Array<{ readonly id: SkippedKeyId; readonly key: CryptoKey }> = [];
  let current = startChainKey;
  for (let index = startIndex; index < targetIndex; index += 1) {
    // Sequential by definition of a hash ratchet: step i + 1 depends on step i.
    // eslint-disable-next-line no-await-in-loop
    const step = await ratchetStep(current, { ...id, chainIndex: index });
    if (index >= keepFrom) {
      skipped.push({ id: { ...id, chainIndex: index }, key: step.messageKey });
    }
    current = step.nextChainKey;
  }
  const finalStep = await ratchetStep(current, { ...id, chainIndex: targetIndex });
  return { messageKey: finalStep.messageKey, nextChainKey: finalStep.nextChainKey, skipped };
}
