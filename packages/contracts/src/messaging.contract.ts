/** Base64 parts of an AES-256-GCM output. The server stores them without decrypting. */
export type EncryptedPayloadWire = {
  readonly authTag: string;
  readonly ciphertext: string;
  readonly iv: string;
};

export type HistoryPage = {
  readonly messages: readonly MessageView[];
  /** Pass as `before` to load the next older page; null when there is nothing older. */
  readonly nextBefore: null | string;
};

/** A member's identity public keys, raw 32 bytes each in base64. */
export type IdentityKeyView = {
  /** X25519 key agreement key. */
  readonly publicKey: string;
  /** Ed25519 signing key (F-01); null for an identity published before signing keys existed. */
  readonly signingPublicKey: null | string;
  readonly userId: number;
};

/** Body of `PUT /api/keys/identity`: both identity public keys are required. */
export type MessageStatus = 'delivered' | 'read' | 'sent';

export type PublishIdentityRequest = {
  readonly publicKey: string;
  readonly signingPublicKey: string;
};

/** A stored message as clients receive it, over REST history or a WebSocket frame. */
export type MessageView = EncryptedPayloadWire & {
  readonly chainIndex: number;
  /** Server time (ISO 8601) derived from the UUIDv7 id. */
  readonly createdAt: string;
  readonly id: string;
  readonly idempotencyKey: string;
  readonly keyEpoch: number;
  readonly roomId: string;
  readonly senderId: number;
  /** 64-byte Ed25519 signature in base64 over binding and ciphertext fields (F-01). */
  readonly signature: string;
};

export type RoomSummary = {
  readonly id: string;
  readonly keyEpoch: number;
  readonly memberIds: readonly number[];
  readonly name: string;
};

/** A sender's chain key for one epoch, wrapped for one recipient and signed with Ed25519 (F-01). */
export type SenderKeyEnvelopeView = EncryptedPayloadWire & {
  readonly ephemeralPublicKey: string;
  readonly keyEpoch: number;
  readonly recipientId: number;
  readonly roomId: string;
  readonly senderId: number;
  /** 64-byte Ed25519 signature in base64 over routing and payload fields. */
  readonly signature: string;
};
