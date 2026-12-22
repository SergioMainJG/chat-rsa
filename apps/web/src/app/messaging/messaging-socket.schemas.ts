import { type } from 'arktype';

/**
 * Shapes of the Socket.IO frames the gateway sends (S9 F6). The client checks every frame before
 * using it and drops one that does not match, like the legacy `chat.api.guards.ts`: a malformed or
 * hostile frame never reaches the signals, the outbox or the decrypt path. Undeclared keys are
 * dropped from the parsed value. Room and message ids are UUIDs (the server only issues those), so
 * a frame cannot smuggle a key such as `__proto__` into a per-room map.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const Uuid = type('string').narrow((value, ctx) =>
  UUID.test(value) ? true : ctx.mustBe('a UUID'),
);
const NullableUuid = Uuid.or('null');
const UserId = type('number.integer >= 0');
const KeyEpoch = type('number.integer >= 0');

export const MessageViewSchema = type({
  authTag: 'string',
  chainIndex: 'number.integer >= 0',
  ciphertext: 'string',
  createdAt: 'string > 0',
  id: Uuid,
  idempotencyKey: '0 < string <= 128',
  iv: 'string',
  keyEpoch: KeyEpoch,
  roomId: Uuid,
  senderId: UserId,
  signature: 'string',
}).onUndeclaredKey('delete');

export const SocketFrameSchemas = {
  'auth.refreshed': type({ expiresAt: 'string' }).onUndeclaredKey('delete'),
  error: type({
    code: "'auth_failed' | 'bad_frame' | 'conflict' | 'forbidden' | 'internal' | 'not_found' | 'rate_limited' | 'validation'",
    message: 'string <= 1000',
    ref: '(0 < string <= 128) | null',
  }).onUndeclaredKey('delete'),
  'message.ack': type({
    duplicate: 'boolean',
    idempotencyKey: '0 < string <= 128',
    message: MessageViewSchema,
  }).onUndeclaredKey('delete'),
  'message.new': type({ message: MessageViewSchema }).onUndeclaredKey('delete'),
  presence: type({ online: 'boolean', roomId: Uuid, userId: UserId }).onUndeclaredKey('delete'),
  'presence.snapshot': type({ online: UserId.array(), roomId: Uuid }).onUndeclaredKey('delete'),
  ready: type({
    expiresAt: 'string',
    roomIds: Uuid.array(),
    userId: UserId,
  }).onUndeclaredKey('delete'),
  receipt: type({
    delivered: NullableUuid,
    read: NullableUuid,
    roomId: Uuid,
    userId: UserId,
  }).onUndeclaredKey('delete'),
  'room.rotated': type({ keyEpoch: KeyEpoch, roomId: Uuid }).onUndeclaredKey('delete'),
  'sender-keys.available': type({
    keyEpoch: KeyEpoch,
    roomId: Uuid,
    senderId: UserId,
  }).onUndeclaredKey('delete'),
  typing: type({ active: 'boolean', roomId: Uuid, userId: UserId }).onUndeclaredKey('delete'),
} as const;

/** True for a room id the client may use (a UUID): never `__proto__` or another object key. */
export function isRoomId(value: string): boolean {
  return UUID.test(value);
}
