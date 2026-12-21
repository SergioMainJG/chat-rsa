/**
 * Sender Keys: every sender has one random chain key per (room, key epoch). Each message is
 * encrypted once with a key derived from that chain key and its chain index, and the chain key is
 * wrapped once per room member with X25519 + HKDF + AES-GCM. A new epoch (member join or leave)
 * means a new chain key, so removed members cannot read what comes after.
 */
import type { EncryptedPayloadWire } from '../../../shared/contracts/messaging.contract.ts';

import {
  type Bytes,
  concatBytes,
  deriveAesKey,
  deriveHkdfBits,
  deriveSharedSecret,
  exportPublicKey,
  generateIdentityKeyPair,
  type IdentityKeyPair,
  importHkdfKey,
  importPublicKey,
  open,
  randomBytes,
  seal,
  type SealedBox,
  signBytes,
  utf8,
  verifySignature,
} from './messaging.crypto.primitives.ts';

/** What the server must not be able to swap: AES-GCM authenticates all of it. */
export type EnvelopeBinding = {
  readonly keyEpoch: number;
  readonly recipientId: number;
  readonly roomId: string;
  readonly senderId: number;
};

export type MessageBinding = {
  readonly chainIndex: number;
  readonly idempotencyKey: string;
  readonly keyEpoch: number;
  readonly roomId: string;
  readonly senderId: number;
};

/** A freshly created chain key. Keep `raw` only long enough to wrap it for the room members. */
export type NewChainKey = {
  readonly key: CryptoKey;
  readonly raw: Bytes;
};

/** A chain key wrapped for one recipient and signed with Ed25519 (F-01). */
export type WrappedChainKey = EncryptedPayloadWire & {
  readonly ephemeralPublicKey: string;
  readonly signature: string;
};

export const CHAIN_KEY_BYTES = 32;
/** Maximum ratchet steps allowed in a single decrypt jump (CPU DoS bound, F-21). */
export const MAX_RATCHET_ADVANCE = 2048;
/**
 * Maximum skipped message keys retained per (room, epoch, sender) for out-of-order delivery (F-02,
 * F-21).
 */
export const MAX_SKIPPED_MESSAGE_KEYS = 256;

const ENVELOPE_INFO = 'chat-rsa/sender-key/v1';
const ENVELOPE_SIGNATURE_LABEL = 'chat-rsa/sender-key-sig/v1';
const MESSAGE_AD = 'chat-rsa/message-ad/v1';
const MESSAGE_SIGNATURE_LABEL = 'chat-rsa/message-sig/v1';
const NO_SALT = new Uint8Array(0);
const RATCHET_CHAIN_INFO = 'chat-rsa/ratchet-chain/v2';
const RATCHET_MESSAGE_INFO = 'chat-rsa/ratchet-message/v2';

export type RatchetStep = {
  readonly messageKey: CryptoKey;
  readonly nextChainKey: CryptoKey;
};

/** A random chain key, imported as a non-extractable HKDF base key. */
export async function createChainKey(): Promise<NewChainKey> {
  const raw = randomBytes(CHAIN_KEY_BYTES);
  return { key: await importHkdfKey(raw), raw };
}

/** The plaintext, or null when the key, the payload or the binding do not match. */
export async function decryptMessage(
  chainKey: CryptoKey,
  binding: MessageBinding,
  payload: EncryptedPayloadWire,
): Promise<null | string> {
  const { messageKey: key } = await ratchetStep(chainKey, binding);
  return decryptWithMessageKey(key, binding, payload);
}

/** Decrypts a message with a single-use derived AES-256-GCM message key (F-02). */
export async function decryptWithMessageKey(
  key: CryptoKey,
  binding: MessageBinding,
  payload: EncryptedPayloadWire,
): Promise<null | string> {
  const box = boxOf(payload);
  if (box === null) {
    return null;
  }
  const plain = await open(key, box, messageAdditionalData(binding));
  return plain === null ? null : new TextDecoder().decode(plain);
}

export async function encryptMessage(
  chainKey: CryptoKey,
  binding: MessageBinding,
  text: string,
): Promise<EncryptedPayloadWire> {
  const { messageKey: key } = await ratchetStep(chainKey, binding);
  return encryptWithMessageKey(key, binding, text);
}

/** Encrypts a message with a single-use derived AES-256-GCM message key (F-02). */
export async function encryptWithMessageKey(
  key: CryptoKey,
  binding: MessageBinding,
  text: string,
): Promise<EncryptedPayloadWire> {
  const box = await seal(key, utf8(text), messageAdditionalData(binding));
  return wireOf(box);
}

/**
 * One step of the per-message HKDF hash ratchet (F-02): derives a non-extractable AES-256-GCM
 * `messageKey` and a non-extractable HKDF `nextChainKey` under distinct labels, zeroing the
 * intermediate raw bytes immediately after re-import.
 */
export async function ratchetStep(
  chainKey: CryptoKey,
  {
    chainIndex,
    keyEpoch,
    roomId,
    senderId,
  }: {
    readonly chainIndex: number;
    readonly keyEpoch: number;
    readonly roomId: string;
    readonly senderId: number;
  },
): Promise<RatchetStep> {
  const [messageKey, nextRaw] = await Promise.all([
    deriveAesKey(chainKey, {
      info: context(RATCHET_MESSAGE_INFO, roomId, keyEpoch, senderId, chainIndex),
      salt: NO_SALT,
    }),
    deriveHkdfBits(chainKey, {
      info: context(RATCHET_CHAIN_INFO, roomId, keyEpoch, senderId, chainIndex),
      lengthBytes: CHAIN_KEY_BYTES,
      salt: NO_SALT,
    }),
  ]);
  const nextChainKey = await importHkdfKey(nextRaw);
  nextRaw.fill(0);
  return { messageKey, nextChainKey };
}

/** Signs a message's binding and ciphertext fields with the sender's Ed25519 private key (F-01). */
export async function signMessagePayload(
  binding: MessageBinding,
  payload: EncryptedPayloadWire,
  signingPrivateKey: CryptoKey,
): Promise<string> {
  const signature = await signBytes(signingPrivateKey, messageSignatureData(binding, payload));
  return signature.toBase64();
}

/** Verifies a message's Ed25519 signature against the sender's pinned signing key (F-01). */
export async function verifyMessagePayload(
  binding: MessageBinding,
  payload: EncryptedPayloadWire,
  signatureBase64: string,
  senderSigningPublicKey: CryptoKey,
): Promise<boolean> {
  const signature = decodeBase64(signatureBase64);
  if (signature === null) {
    return false;
  }
  return verifySignature(senderSigningPublicKey, signature, messageSignatureData(binding, payload));
}

/**
 * Verifies the sender's Ed25519 signature over the envelope, then unwraps the chain key with this
 * user's identity (F-01). Returns null, never throws, when the signature is missing/invalid, the
 * envelope was made for someone else, under another binding, or was tampered with.
 */
export async function unwrapChainKey(
  wrapped: WrappedChainKey,
  identity: IdentityKeyPair,
  binding: EnvelopeBinding,
  senderSigningPublicKey: CryptoKey,
): Promise<CryptoKey | null> {
  const signature = decodeBase64(wrapped.signature);
  if (
    signature === null ||
    !(await verifySignature(
      senderSigningPublicKey,
      signature,
      envelopeSignatureData(binding, wrapped),
    ))
  ) {
    return null;
  }
  const ephemeralPublic = decodeBase64(wrapped.ephemeralPublicKey);
  const box = boxOf(wrapped);
  if (ephemeralPublic === null || box === null) {
    return null;
  }
  try {
    const shared = await deriveSharedSecret(
      identity.privateKey,
      await importPublicKey(ephemeralPublic),
    );
    const recipientPublic = await exportPublicKey(identity.publicKey);
    const key = await envelopeKey(shared, ephemeralPublic, recipientPublic, binding);
    shared.fill(0);
    const raw = await open(key, box, envelopeInfo(binding));
    if (raw?.length !== CHAIN_KEY_BYTES) {
      raw?.fill(0);
      return null;
    }
    const imported = await importHkdfKey(raw);
    raw.fill(0);
    return imported;
  } catch {
    return null;
  }
}

/**
 * Wraps a chain key for one recipient with an ephemeral X25519 pair and signs it with Ed25519
 * (F-01).
 */
export async function wrapChainKey(
  chainKey: Bytes,
  recipientPublicKey: Bytes,
  binding: EnvelopeBinding,
  signingPrivateKey: CryptoKey,
): Promise<WrappedChainKey> {
  const ephemeral = await generateIdentityKeyPair();
  const ephemeralPublic = await exportPublicKey(ephemeral.publicKey);
  const shared = await deriveSharedSecret(
    ephemeral.privateKey,
    await importPublicKey(recipientPublicKey),
  );
  const key = await envelopeKey(shared, ephemeralPublic, recipientPublicKey, binding);
  const box = await seal(key, chainKey, envelopeInfo(binding));
  const unsigned = { ...wireOf(box), ephemeralPublicKey: ephemeralPublic.toBase64() };
  const signature = await signBytes(signingPrivateKey, envelopeSignatureData(binding, unsigned));
  return { ...unsigned, signature: signature.toBase64() };
}

function boxOf(payload: EncryptedPayloadWire): null | SealedBox {
  const authTag = decodeBase64(payload.authTag);
  const ciphertext = decodeBase64(payload.ciphertext);
  const iv = decodeBase64(payload.iv);
  return authTag === null || ciphertext === null || iv === null
    ? null
    : { authTag, ciphertext, iv };
}

/** Length-delimited (JSON) so no two different field lists encode to the same bytes. */
function context(label: string, ...parts: ReadonlyArray<number | string>): Bytes {
  return utf8(JSON.stringify([label, ...parts]));
}

function decodeBase64(text: string): Bytes | null {
  try {
    return Uint8Array.fromBase64(text, { lastChunkHandling: 'strict' });
  } catch {
    return null;
  }
}

function envelopeInfo({ keyEpoch, recipientId, roomId, senderId }: EnvelopeBinding): Bytes {
  return context(ENVELOPE_INFO, roomId, keyEpoch, senderId, recipientId);
}

async function envelopeKey(
  shared: Bytes,
  ephemeralPublic: Bytes,
  recipientPublic: Bytes,
  binding: EnvelopeBinding,
): Promise<CryptoKey> {
  return deriveAesKey(await importHkdfKey(shared), {
    info: envelopeInfo(binding),
    salt: concatBytes(ephemeralPublic, recipientPublic),
  });
}

function envelopeSignatureData(
  { keyEpoch, recipientId, roomId, senderId }: EnvelopeBinding,
  payload: EncryptedPayloadWire & { readonly ephemeralPublicKey: string },
): Bytes {
  return context(
    ENVELOPE_SIGNATURE_LABEL,
    roomId,
    keyEpoch,
    senderId,
    recipientId,
    payload.ephemeralPublicKey,
    payload.iv,
    payload.ciphertext,
    payload.authTag,
  );
}

function messageAdditionalData({
  chainIndex,
  idempotencyKey,
  keyEpoch,
  roomId,
  senderId,
}: MessageBinding): Bytes {
  return context(MESSAGE_AD, roomId, senderId, keyEpoch, chainIndex, idempotencyKey);
}

function messageSignatureData(
  { chainIndex, idempotencyKey, keyEpoch, roomId, senderId }: MessageBinding,
  payload: EncryptedPayloadWire,
): Bytes {
  return context(
    MESSAGE_SIGNATURE_LABEL,
    roomId,
    senderId,
    keyEpoch,
    chainIndex,
    idempotencyKey,
    payload.iv,
    payload.ciphertext,
    payload.authTag,
  );
}

function wireOf(box: SealedBox): EncryptedPayloadWire {
  return {
    authTag: box.authTag.toBase64(),
    ciphertext: box.ciphertext.toBase64(),
    iv: box.iv.toBase64(),
  };
}
