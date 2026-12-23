/** Body of `POST /api/rooms/:roomId/members`. */
export type AddMemberRequest = {
  readonly userId: number;
};

/** Body of `POST /api/rooms`: the creator is added to `memberIds` by the server. */
export type CreateRoomRequest = {
  readonly memberIds: readonly number[];
  readonly name: string;
};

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

/** One member's receipt watermarks, from `GET /api/rooms/:roomId/receipts` (null: none yet). */
export type RoomReceiptView = {
  readonly delivered: null | string;
  readonly read: null | string;
  readonly userId: number;
};

export type RoomSummary = {
  readonly id: string;
  readonly keyEpoch: number;
  readonly memberIds: readonly number[];
  readonly name: string;
};

/** Body of `POST /api/rooms/:roomId/messages`; the room comes from the path. */
export type SendMessageRequest = Omit<MessageView, 'createdAt' | 'id' | 'roomId' | 'senderId'>;

/** Answer of `POST /api/rooms/:roomId/messages`. */
export type SendMessageResponse = {
  /** True when the idempotency key was already stored; `message` is the original. */
  readonly duplicate: boolean;
  readonly message: MessageView;
};

/** One envelope of `POST /api/rooms/:roomId/sender-keys`; room, epoch and sender are implied. */
export type SenderKeyEnvelopeInput = Omit<
  SenderKeyEnvelopeView,
  'keyEpoch' | 'roomId' | 'senderId'
>;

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

/** Body of `POST /api/rooms/:roomId/sender-keys`. */
export type UploadSenderKeysRequest = {
  readonly envelopes: readonly SenderKeyEnvelopeInput[];
  readonly keyEpoch: number;
};

/** Answer of `POST /api/rooms/:roomId/sender-keys`. */
export type UploadSenderKeysResponse = {
  readonly keyEpoch: number;
  readonly stored: number;
};
