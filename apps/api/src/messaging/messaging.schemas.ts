import type {
  HistoryPage,
  IdentityKeyView,
  MessageView,
  RoomSummary,
  SenderKeyEnvelopeView,
} from '@chat-rsa/contracts/messaging';

import { BadRequestException } from '@nestjs/common';
import { type } from 'arktype';

export const MIN_ROOM_MEMBERS = 2;
export const MAX_ROOM_MEMBERS = 100;
export const MAX_ROOM_NAME_LENGTH = 100;
export const DEFAULT_HISTORY_LIMIT = 50;
export const MAX_HISTORY_LIMIT = 100;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u;

export const PublishIdentitySchema = type({
  publicKey: 'string > 0',
  signingPublicKey: 'string > 0',
}).onUndeclaredKey('reject');

export const CreateRoomSchema = type({
  memberIds: 'number.integer[]',
  name: 'string',
}).onUndeclaredKey('reject');

export const AddMemberSchema = type({
  userId: 'number.integer > 0',
}).onUndeclaredKey('reject');

export const SenderKeyEnvelopeInputSchema = type({
  authTag: 'string > 0',
  ciphertext: 'string > 0',
  ephemeralPublicKey: 'string > 0',
  iv: 'string > 0',
  recipientId: 'number.integer > 0',
  signature: 'string > 0',
}).onUndeclaredKey('reject');

export const UploadSenderKeysSchema = type({
  envelopes: SenderKeyEnvelopeInputSchema.array(),
  keyEpoch: 'number.integer >= 0',
}).onUndeclaredKey('reject');

export const SendMessageSchema = type({
  authTag: 'string > 0',
  chainIndex: 'number.integer >= 0',
  ciphertext: 'string > 0',
  idempotencyKey: 'string > 0',
  iv: 'string > 0',
  keyEpoch: 'number.integer >= 0',
  roomId: 'string > 0',
  signature: 'string > 0',
}).onUndeclaredKey('reject');

export type ValidatedCreateRoom = {
  readonly memberIds: readonly number[];
  readonly name: string;
};

export type ValidatedEnvelopeInput = {
  readonly authTag: Buffer;
  readonly ciphertext: Buffer;
  readonly ephemeralPublicKey: Buffer;
  readonly iv: Buffer;
  readonly recipientId: number;
  readonly signature: Buffer;
};

export type ValidatedHistoryQuery = {
  readonly before?: string;
  readonly limit: number;
  readonly since?: Date;
  readonly until?: Date;
};

export type ValidatedPublishIdentity = {
  readonly publicKey: Buffer;
  readonly signingPublicKey: Buffer;
};

export type ValidatedSendMessage = {
  readonly authTag: Buffer;
  readonly chainIndex: number;
  readonly ciphertext: Buffer;
  readonly idempotencyKey: string;
  readonly iv: Buffer;
  readonly keyEpoch: number;
  readonly roomId: string;
  readonly signature: Buffer;
};

export type ValidatedUploadSenderKeys = {
  readonly envelopes: readonly ValidatedEnvelopeInput[];
  readonly keyEpoch: number;
};

export function assertUuid(value: string, field = 'roomId'): string {
  if (!UUID_PATTERN.test(value)) {
    throw new BadRequestException(`Invalid ${field}`);
  }
  return value.toLowerCase();
}

export function decodeBase64Exact(value: string, exactBytes: number, field: string): Buffer {
  const buf = decodeBase64Range(value, exactBytes, exactBytes, field);
  return buf;
}

export function decodeBase64Range(
  value: string,
  minBytes: number,
  maxBytes: number,
  field: string,
): Buffer {
  if (!BASE64_PATTERN.test(value) || value.length % 4 !== 0) {
    throw new BadRequestException(`Invalid base64 for ${field}`);
  }
  const buf = Buffer.from(value, 'base64');
  if (buf.length < minBytes || buf.length > maxBytes) {
    throw new BadRequestException(`Invalid byte length for ${field}`);
  }
  return buf;
}

export function validateAddMemberBody(raw: unknown): number {
  const parsed = AddMemberSchema(raw);
  if (parsed instanceof type.errors) {
    throw new BadRequestException(parsed.summary);
  }
  return parsed.userId;
}

export function validateCreateRoomBody(raw: unknown, creatorId: number): ValidatedCreateRoom {
  const parsed = CreateRoomSchema(raw);
  if (parsed instanceof type.errors) {
    throw new BadRequestException(parsed.summary);
  }
  const name = parsed.name.trim();
  if (name.length === 0 || name.length > MAX_ROOM_NAME_LENGTH) {
    throw new BadRequestException('Room name must be 1 to 100 characters');
  }
  const unique = new Set<number>([creatorId]);
  for (const id of parsed.memberIds) {
    if (!Number.isInteger(id) || id <= 0) {
      throw new BadRequestException('Invalid member id');
    }
    unique.add(id);
  }
  if (unique.size < MIN_ROOM_MEMBERS || unique.size > MAX_ROOM_MEMBERS) {
    throw new BadRequestException('A room needs 2 to 100 members');
  }
  return { memberIds: [...unique].toSorted((a, b) => a - b), name };
}

export function validateHistoryQuery(query: Record<string, unknown>): ValidatedHistoryQuery {
  const allowed = new Set(['before', 'limit', 'since', 'until']);
  for (const key of Object.keys(query)) {
    if (!allowed.has(key)) {
      throw new BadRequestException('Unknown field');
    }
  }
  const before =
    typeof query['before'] === 'string' && query['before'].length > 0
      ? assertUuid(query['before'], 'before')
      : undefined;

  let limit = DEFAULT_HISTORY_LIMIT;
  if (query['limit'] !== undefined) {
    const rawLimit = Number(query['limit']);
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_HISTORY_LIMIT) {
      throw new BadRequestException('Invalid limit');
    }
    limit = rawLimit;
  }

  const since = parseIsoDate(query['since'], 'since');
  const until = parseIsoDate(query['until'], 'until');
  return { before, limit, since, until };
}

export function validatePublishIdentityBody(raw: unknown): ValidatedPublishIdentity {
  const parsed = PublishIdentitySchema(raw);
  if (parsed instanceof type.errors) {
    throw new BadRequestException(parsed.summary);
  }
  return {
    publicKey: decodeBase64Exact(parsed.publicKey, 32, 'publicKey'),
    signingPublicKey: decodeBase64Exact(parsed.signingPublicKey, 32, 'signingPublicKey'),
  };
}

export function validateSendMessageBody(raw: unknown): ValidatedSendMessage {
  const parsed = SendMessageSchema(raw);
  if (parsed instanceof type.errors) {
    throw new BadRequestException(parsed.summary);
  }
  return {
    authTag: decodeBase64Exact(parsed.authTag, 16, 'authTag'),
    chainIndex: parsed.chainIndex,
    ciphertext: decodeBase64Range(parsed.ciphertext, 1, 65_536, 'ciphertext'),
    idempotencyKey: assertUuid(parsed.idempotencyKey, 'idempotencyKey'),
    iv: decodeBase64Exact(parsed.iv, 12, 'iv'),
    keyEpoch: parsed.keyEpoch,
    roomId: assertUuid(parsed.roomId, 'roomId'),
    signature: decodeBase64Exact(parsed.signature, 64, 'signature'),
  };
}

export function validateUploadSenderKeysBody(raw: unknown): ValidatedUploadSenderKeys {
  const parsed = UploadSenderKeysSchema(raw);
  if (parsed instanceof type.errors) {
    throw new BadRequestException(parsed.summary);
  }
  if (parsed.envelopes.length === 0 || parsed.envelopes.length > MAX_ROOM_MEMBERS) {
    throw new BadRequestException('Envelopes must contain 1 to 100 items');
  }
  const seen = new Set<number>();
  const envelopes: ValidatedEnvelopeInput[] = parsed.envelopes.map((env) => {
    if (seen.has(env.recipientId)) {
      throw new BadRequestException('Duplicate recipientId');
    }
    seen.add(env.recipientId);
    return {
      authTag: decodeBase64Exact(env.authTag, 16, 'authTag'),
      ciphertext: decodeBase64Range(env.ciphertext, 1, 256, 'ciphertext'),
      ephemeralPublicKey: decodeBase64Exact(env.ephemeralPublicKey, 32, 'ephemeralPublicKey'),
      iv: decodeBase64Exact(env.iv, 12, 'iv'),
      recipientId: env.recipientId,
      signature: decodeBase64Exact(env.signature, 64, 'signature'),
    };
  });
  return { envelopes, keyEpoch: parsed.keyEpoch };
}

/** Response serializers to guarantee exact contract output without leaking internal columns. */
export function serializeEnvelopeView(env: SenderKeyEnvelopeView): SenderKeyEnvelopeView {
  return {
    authTag: env.authTag,
    ciphertext: env.ciphertext,
    ephemeralPublicKey: env.ephemeralPublicKey,
    iv: env.iv,
    keyEpoch: env.keyEpoch,
    recipientId: env.recipientId,
    roomId: env.roomId,
    senderId: env.senderId,
    signature: env.signature,
  };
}

export function serializeHistoryPage(page: HistoryPage): HistoryPage {
  return {
    messages: page.messages.map(serializeMessageView),
    nextBefore: page.nextBefore,
  };
}

export function serializeIdentityKey(row: IdentityKeyView): IdentityKeyView {
  return {
    publicKey: row.publicKey,
    signingPublicKey: row.signingPublicKey,
    userId: row.userId,
  };
}

export function serializeMessageView(msg: MessageView): MessageView {
  return {
    authTag: msg.authTag,
    chainIndex: msg.chainIndex,
    ciphertext: msg.ciphertext,
    createdAt: msg.createdAt,
    id: msg.id,
    idempotencyKey: msg.idempotencyKey,
    iv: msg.iv,
    keyEpoch: msg.keyEpoch,
    roomId: msg.roomId,
    senderId: msg.senderId,
    signature: msg.signature,
  };
}

export function serializeRoomSummary(room: RoomSummary): RoomSummary {
  return {
    id: room.id,
    keyEpoch: room.keyEpoch,
    memberIds: [...room.memberIds],
    name: room.name,
  };
}

function parseIsoDate(value: unknown, field: string): Date | undefined {
  if (value === undefined || value === '') {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new BadRequestException(`Invalid ${field}`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new BadRequestException(`Invalid ${field}`);
  }
  return date;
}
