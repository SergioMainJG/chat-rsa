import type { PublicUser } from '@chat-rsa/contracts/auth';
import type {
  HistoryPage,
  IdentityKeyView,
  MessageView,
  RoomReceiptView,
  RoomSummary,
  SenderKeyEnvelopeView,
  SendMessageResponse,
  UploadSenderKeysResponse,
} from '@chat-rsa/contracts/messaging';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { OutboxStorage } from '@nestjs/outbox';
import { fromDrizzle, PostgresOutboxStore } from '@nestjs/outbox/postgres';
import { and, asc, desc, eq, gte, inArray, lt, lte, sql } from 'drizzle-orm';

import { OUTBOX_SCHEMA } from '../database/outbox-schema.js';
import {
  messages,
  roomMembers,
  rooms,
  senderKeyEnvelopes,
  userIdentityKeys,
  users,
} from '../database/schema.js';
import {
  MAX_ROOM_MEMBERS,
  MIN_ROOM_MEMBERS,
  type ValidatedEnvelopeInput,
  type ValidatedHistoryQuery,
  type ValidatedPublishIdentity,
  type ValidatedSendMessage,
} from './messaging.schemas.js';

export const MESSAGING_REPOSITORY = Symbol('MESSAGING_REPOSITORY');

const STALE_EPOCH = 'Room key epoch is stale';
const NOT_A_MEMBER = 'You are not a member of this room';

export type MessagingRepository = {
  addMember: (actorId: number, roomId: string, userId: number) => Promise<RoomSummary>;
  createRoom: (
    creatorId: number,
    name: string,
    memberIds: readonly number[],
  ) => Promise<RoomSummary>;
  getRoomForMember: (actorId: number, roomId: string) => Promise<RoomSummary>;
  listIdentityKeys: (actorId: number, roomId: string) => Promise<IdentityKeyView[]>;
  listMembers: (actorId: number, roomId: string) => Promise<PublicUser[]>;
  listMessages: (
    actorId: number,
    roomId: string,
    query: ValidatedHistoryQuery,
  ) => Promise<HistoryPage>;
  listReceipts: (actorId: number, roomId: string) => Promise<RoomReceiptView[]>;
  listRoomsForUser: (userId: number) => Promise<RoomSummary[]>;
  listSenderKeyEnvelopes: (
    actorId: number,
    roomId: string,
    keyEpoch?: number,
  ) => Promise<SenderKeyEnvelopeView[]>;
  /**
   * Stores a new message and calls `enqueue` with the open transaction, so its outbox entry commits
   * or rolls back with it (A1). A resend of a stored message returns it as `duplicate` without
   * calling `enqueue`.
   */
  persistMessage: (
    actorId: number,
    input: ValidatedSendMessage,
    enqueue: EnqueueMessageCreated,
  ) => Promise<PersistMessageResult>;
  recordReceipt: (
    actorId: number,
    roomId: string,
    kind: 'delivered' | 'read',
    messageId: string,
  ) => Promise<RoomReceiptView>;
  removeSelf: (actorId: number, roomId: string) => Promise<RoomSummary>;
  upsertIdentityKey: (userId: number, input: ValidatedPublishIdentity) => Promise<IdentityKeyView>;
  upsertSenderKeyEnvelopes: (
    actorId: number,
    roomId: string,
    keyEpoch: number,
    envelopes: readonly ValidatedEnvelopeInput[],
  ) => Promise<UploadSenderKeysResponse>;
};

/** Writes the outbox entry of a new message through `tx`, the transaction that inserts it. */
export type EnqueueMessageCreated = (tx: unknown, message: MessageView) => Promise<void>;

/** The wire answer of a send (`@chat-rsa/contracts/messaging`). */
export type PersistMessageResult = SendMessageResponse;

/** The wire receipt type (`@chat-rsa/contracts/messaging`), under the name test doubles import. */
export type ReceiptView = RoomReceiptView;

@Injectable()
export class DrizzleMessagingRepository implements MessagingRepository {
  constructor(
    @InjectDrizzle() private readonly db: NodePgDatabase,
    outboxStorage: OutboxStorage,
  ) {
    // The outbox store joins this repository's Drizzle transactions, so it is registered here:
    // a test that replaces the repository gets the in-memory store, whose handles match its own.
    // `migrate: false`: `applyDatabaseSchema` migrates the schema before the app listens, and the
    // store checks its version at its first call (lazily, so the app builds without a database).
    const outboxStore = new PostgresOutboxStore({
      executor: fromDrizzle(db),
      migrate: false,
      schema: OUTBOX_SCHEMA,
    });
    outboxStorage.registerSource({ inbox: outboxStore, messages: outboxStore });
  }

  async addMember(actorId: number, roomId: string, userId: number): Promise<RoomSummary> {
    const room = await this.getRoomForMember(actorId, roomId);
    if (room.memberIds.includes(userId)) {
      throw new ConflictException('User is already a member of this room');
    }
    if (room.memberIds.length >= MAX_ROOM_MEMBERS) {
      throw new ConflictException('A room holds at most 100 members');
    }
    const targetRows = await this.db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!targetRows.at(0)) {
      throw new NotFoundException('User not found');
    }
    await this.db.insert(roomMembers).values({ roomId, userId });
    return this.getRoomForMember(actorId, roomId);
  }

  async createRoom(
    creatorId: number,
    name: string,
    memberIds: readonly number[],
  ): Promise<RoomSummary> {
    const existing = await this.db
      .select({ id: users.id })
      .from(users)
      .where(inArray(users.id, [...memberIds]));
    if (existing.length !== memberIds.length) {
      throw new NotFoundException('User not found');
    }

    return this.db.transaction(async (tx) => {
      const createdRows = await tx
        .insert(rooms)
        .values({ createdBy: creatorId, name })
        .returning({ id: rooms.id, keyEpoch: rooms.keyEpoch, name: rooms.name });
      const created = createdRows.at(0);
      if (!created) {
        throw new Error('Room insert returned no row');
      }
      await tx
        .insert(roomMembers)
        .values(memberIds.map((userId) => ({ roomId: created.id, userId })));

      const updatedRows = await tx
        .select({ id: rooms.id, keyEpoch: rooms.keyEpoch, name: rooms.name })
        .from(rooms)
        .where(eq(rooms.id, created.id))
        .limit(1);
      const updated = updatedRows.at(0) ?? created;
      return {
        id: updated.id,
        keyEpoch: updated.keyEpoch,
        memberIds: [...memberIds].toSorted((a, b) => a - b),
        name: updated.name,
      };
    });
  }

  async getRoomForMember(actorId: number, roomId: string): Promise<RoomSummary> {
    const membership = await this.db
      .select({ userId: roomMembers.userId })
      .from(roomMembers)
      .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, actorId)))
      .limit(1);
    if (!membership.at(0)) {
      throw new ForbiddenException('You are not a member of this room');
    }

    const roomRows = await this.db
      .select({ id: rooms.id, keyEpoch: rooms.keyEpoch, name: rooms.name })
      .from(rooms)
      .where(eq(rooms.id, roomId))
      .limit(1);
    const room = roomRows.at(0);
    if (!room) {
      throw new ForbiddenException('You are not a member of this room');
    }

    const members = await this.db
      .select({ userId: roomMembers.userId })
      .from(roomMembers)
      .where(eq(roomMembers.roomId, roomId))
      .orderBy(asc(roomMembers.userId));

    return {
      id: room.id,
      keyEpoch: room.keyEpoch,
      memberIds: members.map((m) => m.userId),
      name: room.name,
    };
  }

  async listIdentityKeys(actorId: number, roomId: string): Promise<IdentityKeyView[]> {
    const room = await this.getRoomForMember(actorId, roomId);
    const rows = await this.db
      .select()
      .from(userIdentityKeys)
      .where(inArray(userIdentityKeys.userId, [...room.memberIds]))
      .orderBy(asc(userIdentityKeys.userId));
    return rows.map((row) => ({
      publicKey: row.publicKey.toString('base64'),
      signingPublicKey: row.signingPublicKey ? row.signingPublicKey.toString('base64') : null,
      userId: row.userId,
    }));
  }

  async listMembers(actorId: number, roomId: string): Promise<PublicUser[]> {
    const room = await this.getRoomForMember(actorId, roomId);
    const rows = await this.db
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(inArray(users.id, [...room.memberIds]))
      .orderBy(asc(users.id));
    return rows;
  }

  async listMessages(
    actorId: number,
    roomId: string,
    query: ValidatedHistoryQuery,
  ): Promise<HistoryPage> {
    await this.getRoomForMember(actorId, roomId);

    const conditions = [eq(messages.roomId, roomId)];
    if (query.before) {
      conditions.push(lt(messages.id, query.before));
    }
    if (query.since) {
      conditions.push(gte(messages.createdAt, query.since));
    }
    if (query.until) {
      conditions.push(lte(messages.createdAt, query.until));
    }

    const rows = await this.db
      .select()
      .from(messages)
      .where(and(...conditions))
      .orderBy(desc(messages.id))
      .limit(query.limit + 1);

    const hasMore = rows.length > query.limit;
    const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
    const mapped = pageRows.map((row) => toMessageView(row));
    const nextBefore = hasMore ? (mapped.at(-1)?.id ?? null) : null;
    return { messages: mapped, nextBefore };
  }

  async listReceipts(actorId: number, roomId: string): Promise<RoomReceiptView[]> {
    await this.getRoomForMember(actorId, roomId);
    const rows = await this.db
      .select({
        delivered: roomMembers.lastDeliveredMessageId,
        read: roomMembers.lastReadMessageId,
        userId: roomMembers.userId,
      })
      .from(roomMembers)
      .where(eq(roomMembers.roomId, roomId))
      .orderBy(asc(roomMembers.userId));
    return rows;
  }

  async listRoomsForUser(userId: number): Promise<RoomSummary[]> {
    const myMemberships = await this.db
      .select({ roomId: roomMembers.roomId })
      .from(roomMembers)
      .where(eq(roomMembers.userId, userId));
    if (myMemberships.length === 0) {
      return [];
    }
    const roomIds = myMemberships.map((m) => m.roomId);
    const [roomRows, allMembers] = await Promise.all([
      this.db
        .select({ id: rooms.id, keyEpoch: rooms.keyEpoch, name: rooms.name })
        .from(rooms)
        .where(inArray(rooms.id, roomIds))
        .orderBy(asc(rooms.id)),
      this.db
        .select({ roomId: roomMembers.roomId, userId: roomMembers.userId })
        .from(roomMembers)
        .where(inArray(roomMembers.roomId, roomIds))
        .orderBy(asc(roomMembers.userId)),
    ]);

    const byRoom = new Map<string, number[]>();
    for (const m of allMembers) {
      const list = byRoom.get(m.roomId) ?? [];
      list.push(m.userId);
      byRoom.set(m.roomId, list);
    }

    return roomRows.map((r) => ({
      id: r.id,
      keyEpoch: r.keyEpoch,
      memberIds: byRoom.get(r.id) ?? [],
      name: r.name,
    }));
  }

  async listSenderKeyEnvelopes(
    actorId: number,
    roomId: string,
    keyEpoch?: number,
  ): Promise<SenderKeyEnvelopeView[]> {
    const room = await this.getRoomForMember(actorId, roomId);
    const epoch = keyEpoch ?? room.keyEpoch;
    const rows = await this.db
      .select()
      .from(senderKeyEnvelopes)
      .where(
        and(
          eq(senderKeyEnvelopes.roomId, roomId),
          eq(senderKeyEnvelopes.keyEpoch, epoch),
          eq(senderKeyEnvelopes.recipientId, actorId),
        ),
      );

    return rows.map((row) => ({
      authTag: row.authTag.toString('base64'),
      ciphertext: row.ciphertext.toString('base64'),
      ephemeralPublicKey: row.ephemeralPublicKey.toString('base64'),
      iv: row.iv.toString('base64'),
      keyEpoch: row.keyEpoch,
      recipientId: row.recipientId,
      roomId: row.roomId,
      senderId: row.senderId,
      signature: row.signature.toString('base64'),
    }));
  }

  /**
   * Inserts the message and its outbox entry in one transaction. Races resolved by PostgreSQL map
   * like the legacy repository (S9 B7): a concurrent send of the same idempotency key answers the
   * stored original as `duplicate` (the insert skips the conflict and the original is re-read), a
   * reused chain index (`messages_chain_uq`) and an epoch rotated under the insert (the trigger's
   * `messages_current_key_epoch`) are 409s, and a member removed under it is a 403.
   */
  async persistMessage(
    actorId: number,
    input: ValidatedSendMessage,
    enqueue: EnqueueMessageCreated,
  ): Promise<PersistMessageResult> {
    const room = await this.getRoomForMember(actorId, input.roomId);

    let created: null | PersistMessageResult;
    try {
      created = await this.db.transaction(async (tx) => {
        const existing = await this.findByIdempotencyKey(tx, actorId, input.idempotencyKey);
        if (existing) {
          return duplicateOf(existing, input.roomId);
        }

        if (input.keyEpoch !== room.keyEpoch) {
          throw new ConflictException(STALE_EPOCH);
        }

        const insertedRows = await tx
          .insert(messages)
          .values({
            authTag: input.authTag,
            chainIndex: input.chainIndex,
            ciphertext: input.ciphertext,
            idempotencyKey: input.idempotencyKey,
            iv: input.iv,
            keyEpoch: input.keyEpoch,
            roomId: input.roomId,
            senderId: actorId,
            signature: input.signature,
          })
          .onConflictDoNothing({ target: [messages.senderId, messages.idempotencyKey] })
          .returning();

        const inserted = insertedRows.at(0);
        if (!inserted) {
          // A concurrent send of the same key committed first: nothing to enqueue.
          return null;
        }
        const view = toMessageView(inserted);
        await enqueue(tx, view);
        return { duplicate: false, message: view };
      });
    } catch (error: unknown) {
      throw mapInsertError(error);
    }
    if (created) {
      return created;
    }

    const original = await this.findByIdempotencyKey(this.db, actorId, input.idempotencyKey);
    if (!original) {
      throw new Error('Idempotency conflict without a stored message');
    }
    return duplicateOf(original, input.roomId);
  }

  async recordReceipt(
    actorId: number,
    roomId: string,
    kind: 'delivered' | 'read',
    messageId: string,
  ): Promise<RoomReceiptView> {
    await this.getRoomForMember(actorId, roomId);
    const target = await this.db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.id, messageId), eq(messages.roomId, roomId)))
      .limit(1);
    if (!target.at(0)) {
      throw new NotFoundException('Message not found');
    }

    const currentRows = await this.db
      .select({
        delivered: roomMembers.lastDeliveredMessageId,
        read: roomMembers.lastReadMessageId,
      })
      .from(roomMembers)
      .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, actorId)))
      .limit(1);
    const current = currentRows.at(0) ?? { delivered: null, read: null };

    const nextDelivered = maxUuid(current.delivered, messageId);
    const nextRead = kind === 'read' ? maxUuid(current.read, messageId) : current.read;

    await this.db
      .update(roomMembers)
      .set({ lastDeliveredMessageId: nextDelivered, lastReadMessageId: nextRead })
      .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, actorId)));

    return { delivered: nextDelivered, read: nextRead, userId: actorId };
  }

  async removeSelf(actorId: number, roomId: string): Promise<RoomSummary> {
    const room = await this.getRoomForMember(actorId, roomId);
    if (room.memberIds.length <= MIN_ROOM_MEMBERS) {
      throw new ConflictException('A room needs at least 2 members');
    }
    await this.db
      .delete(roomMembers)
      .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, actorId)));

    const remainingMembers = room.memberIds.filter((id) => id !== actorId);
    const roomRows = await this.db
      .select({ id: rooms.id, keyEpoch: rooms.keyEpoch, name: rooms.name })
      .from(rooms)
      .where(eq(rooms.id, roomId))
      .limit(1);
    const updated = roomRows.at(0);
    return {
      id: roomId,
      keyEpoch: updated?.keyEpoch ?? room.keyEpoch + 1,
      memberIds: remainingMembers,
      name: updated?.name ?? room.name,
    };
  }

  async upsertIdentityKey(
    userId: number,
    input: ValidatedPublishIdentity,
  ): Promise<IdentityKeyView> {
    await this.db
      .insert(userIdentityKeys)
      .values({
        publicKey: input.publicKey,
        signingPublicKey: input.signingPublicKey,
        updatedAt: new Date(),
        userId,
      })
      .onConflictDoUpdate({
        set: {
          publicKey: input.publicKey,
          signingPublicKey: input.signingPublicKey,
          updatedAt: sql`now()`,
        },
        target: userIdentityKeys.userId,
      });

    return {
      publicKey: input.publicKey.toString('base64'),
      signingPublicKey: input.signingPublicKey.toString('base64'),
      userId,
    };
  }

  async upsertSenderKeyEnvelopes(
    actorId: number,
    roomId: string,
    keyEpoch: number,
    envelopes: readonly ValidatedEnvelopeInput[],
  ): Promise<UploadSenderKeysResponse> {
    const room = await this.getRoomForMember(actorId, roomId);
    if (keyEpoch !== room.keyEpoch) {
      throw new ConflictException('Room key epoch is stale');
    }
    const memberSet = new Set(room.memberIds);
    for (const env of envelopes) {
      if (!memberSet.has(env.recipientId)) {
        throw new ForbiddenException('Recipient is not a member of this room');
      }
    }

    await Promise.all(
      envelopes.map(async (env) =>
        this.db
          .insert(senderKeyEnvelopes)
          .values({
            authTag: env.authTag,
            ciphertext: env.ciphertext,
            ephemeralPublicKey: env.ephemeralPublicKey,
            iv: env.iv,
            keyEpoch,
            recipientId: env.recipientId,
            roomId,
            senderId: actorId,
            signature: env.signature,
          })
          .onConflictDoUpdate({
            set: {
              authTag: env.authTag,
              ciphertext: env.ciphertext,
              ephemeralPublicKey: env.ephemeralPublicKey,
              iv: env.iv,
              signature: env.signature,
            },
            target: [
              senderKeyEnvelopes.roomId,
              senderKeyEnvelopes.keyEpoch,
              senderKeyEnvelopes.senderId,
              senderKeyEnvelopes.recipientId,
            ],
          }),
      ),
    );

    return { keyEpoch, stored: envelopes.length };
  }

  private async findByIdempotencyKey(
    executor: Pick<NodePgDatabase, 'select'>,
    senderId: number,
    idempotencyKey: string,
  ): Promise<typeof messages.$inferSelect | undefined> {
    const rows = await executor
      .select()
      .from(messages)
      .where(and(eq(messages.senderId, senderId), eq(messages.idempotencyKey, idempotencyKey)))
      .limit(1);
    return rows.at(0);
  }
}

/** A resend of a stored message: the original, unless the key was used in another room. */
type PgErrorFields = { readonly code: string; readonly constraint?: unknown };

function duplicateOf(row: typeof messages.$inferSelect, roomId: string): PersistMessageResult {
  if (row.roomId !== roomId) {
    throw new ConflictException('Idempotency key already used in another room');
  }
  return { duplicate: true, message: toMessageView(row) };
}

/** The `pg` error behind a Drizzle query error (its `cause`), if any. */
function pgErrorOf(error: unknown): null | PgErrorFields {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth += 1) {
    const code: unknown = Reflect.get(current, 'code');
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/u.test(code)) {
      return { code, constraint: Reflect.get(current, 'constraint') };
    }
    current = Reflect.get(current, 'cause');
  }
  return null;
}

/** The answer for an insert PostgreSQL refused (legacy `PostgresMessageRepository.append`). */
function mapInsertError(error: unknown): unknown {
  const pg = pgErrorOf(error);
  if (pg?.code === '42501') {
    // The trigger re-checks membership under a lock on the room.
    return new ForbiddenException(NOT_A_MEMBER);
  }
  if (pg?.code === '23505' && pg.constraint === 'messages_chain_uq') {
    // Two tabs without a shared counter can pick the same index; the client re-encrypts.
    return new ConflictException('chainIndex was already used in this key epoch; encrypt again');
  }
  if (pg?.code === '23514' && pg.constraint === 'messages_current_key_epoch') {
    // The trigger re-checks the epoch under a lock on the room, closing the check-then-insert race.
    return new ConflictException(STALE_EPOCH);
  }
  return error;
}

function maxUuid(current: null | string, candidate: string): string {
  if (!current) {
    return candidate;
  }
  return candidate > current ? candidate : current;
}

function toMessageView(row: typeof messages.$inferSelect): MessageView {
  return {
    authTag: row.authTag.toString('base64'),
    chainIndex: row.chainIndex,
    ciphertext: row.ciphertext.toString('base64'),
    createdAt: (row.createdAt ?? new Date()).toISOString(),
    id: row.id,
    idempotencyKey: row.idempotencyKey,
    iv: row.iv.toString('base64'),
    keyEpoch: row.keyEpoch,
    roomId: row.roomId,
    senderId: row.senderId,
    signature: row.signature.toString('base64'),
  };
}
