import type { EncryptedPayloadWire, MessageView } from './messaging.contract.ts';

/**
 * Socket.IO transport contract between the Angular chat client and NestJS `MessagingGateway`.
 *
 * Authentication: browsers connect over Socket.IO carrying the HttpOnly `chat_rsa_session` cookie
 * from an allowed origin. Programmatic clients (tests, k6) may pass `{ auth: { token: jwt } }` or
 * an `Authorization: Bearer <jwt>` handshake header.
 *
 * Session refresh (legacy parity): a successful `POST /api/auth/refresh` pushes `auth.refreshed` to
 * the session's sockets and moves their expiry. A bearer client may instead emit `auth.refresh {
 * token }` with a fresh token of the same session; it is answered with `auth.refreshed`, or with an
 * `error` of code `auth_failed` and a disconnect.
 *
 * Legacy raw `/ws` frame types (`SOCKET_PROTOCOL`, `ClientFrame`, `ServerFrame`, `CloseCode`)
 * remain exported until `src/` is retired at the end of Slice 3.
 */
export const SOCKET_IO_PATH = '/socket.io';

/** `auth.refresh`: a bearer client hands over a fresh token of the same session. */
export type AuthRefreshPayload = {
  readonly token: string;
};

/** `auth.refreshed`: the socket's session now expires at `expiresAt` (ISO 8601). */
export type AuthRefreshedPayload = {
  readonly expiresAt: string;
};

export type MessageAckPayload = {
  /** True when the idempotency key was already stored; `message` is the original. */
  readonly duplicate: boolean;
  readonly idempotencyKey: string;
  readonly message: MessageView;
};

export type MessageNewPayload = {
  readonly message: MessageView;
};

export type MessageSendPayload = EncryptedPayloadWire & {
  readonly chainIndex: number;
  readonly idempotencyKey: string;
  readonly keyEpoch: number;
  readonly roomId: string;
  readonly signature: string;
};

export type PresencePayload = {
  readonly online: boolean;
  readonly roomId: string;
  readonly userId: number;
};

export type PresenceSnapshotPayload = {
  readonly online: readonly number[];
  readonly roomId: string;
};

export type ReadyPayload = {
  readonly expiresAt: string;
  readonly roomIds: readonly string[];
  readonly userId: number;
};

export type ReceiptBroadcastPayload = {
  readonly delivered: null | string;
  readonly read: null | string;
  readonly roomId: string;
  readonly userId: number;
};

export type ReceiptPayload = {
  readonly kind: 'delivered' | 'read';
  readonly messageId: string;
  readonly roomId: string;
};

export type RoomRotatedPayload = {
  readonly keyEpoch: number;
  readonly roomId: string;
};

export type RoomSubscribePayload = {
  readonly roomId: string;
};

export type SenderKeysAvailablePayload = {
  readonly keyEpoch: number;
  readonly roomId: string;
  readonly senderId: number;
};

export type SocketErrorPayload = {
  readonly code: SocketErrorCode;
  readonly message: string;
  /** The idempotency key or room id the error refers to, when there is one. */
  readonly ref: null | string;
};

export type TypingBroadcastPayload = {
  readonly active: boolean;
  readonly roomId: string;
  readonly userId: number;
};

export type TypingPayload = {
  readonly active: boolean;
  readonly roomId: string;
};

/** Socket.IO events emitted by clients to the NestJS gateway. */
export type ClientToServerEvents = {
  'auth.refresh': (payload: AuthRefreshPayload) => void;
  'message.send': (payload: MessageSendPayload) => void;
  receipt: (payload: ReceiptPayload) => void;
  'room.subscribe': (payload: RoomSubscribePayload) => void;
  typing: (payload: TypingPayload) => void;
};

/** Socket.IO events emitted by the NestJS gateway to clients. */
export type ServerToClientEvents = {
  'auth.refreshed': (payload: AuthRefreshedPayload) => void;
  error: (payload: SocketErrorPayload) => void;
  'message.ack': (payload: MessageAckPayload) => void;
  'message.new': (payload: MessageNewPayload) => void;
  presence: (payload: PresencePayload) => void;
  'presence.snapshot': (payload: PresenceSnapshotPayload) => void;
  ready: (payload: ReadyPayload) => void;
  receipt: (payload: ReceiptBroadcastPayload) => void;
  'room.rotated': (payload: RoomRotatedPayload) => void;
  'sender-keys.available': (payload: SenderKeysAvailablePayload) => void;
  typing: (payload: TypingBroadcastPayload) => void;
};

/** Machine-readable error codes carried by `error` events/frames. */
export type SocketErrorCode =
  | 'auth_failed'
  | 'bad_frame'
  | 'conflict'
  | 'forbidden'
  | 'internal'
  | 'not_found'
  | 'rate_limited'
  | 'validation';

// --- Legacy raw WebSocket constants/frames (kept until `src/` retirement) ---

export const SOCKET_PROTOCOL = 'chat-rsa.v1';
export const BEARER_PREFIX = 'bearer.';
export const SOCKET_PATH = '/ws';

export const CloseCode = {
  AuthFailed: 4001,
  GoingAway: 1001,
  HeartbeatTimeout: 4008,
  PolicyViolation: 1008,
} as const;

export type ClientFrame =
  | (MessageSendPayload & { readonly type: 'message.send' })
  | (ReceiptPayload & { readonly type: 'receipt' })
  | (RoomSubscribePayload & { readonly type: 'room.subscribe' })
  | (TypingPayload & { readonly type: 'typing' })
  | { readonly token: string; readonly type: 'auth.refresh' };

export type ServerFrame =
  | (AuthRefreshedPayload & { readonly type: 'auth.refreshed' })
  | (MessageAckPayload & { readonly type: 'message.ack' })
  | (MessageNewPayload & { readonly type: 'message.new' })
  | (PresencePayload & { readonly type: 'presence' })
  | (PresenceSnapshotPayload & { readonly type: 'presence.snapshot' })
  | (ReadyPayload & { readonly type: 'ready' })
  | (ReceiptBroadcastPayload & { readonly type: 'receipt' })
  | (RoomRotatedPayload & { readonly type: 'room.rotated' })
  | (SenderKeysAvailablePayload & { readonly type: 'sender-keys.available' })
  | (SocketErrorPayload & { readonly type: 'error' })
  | (TypingBroadcastPayload & { readonly type: 'typing' });
