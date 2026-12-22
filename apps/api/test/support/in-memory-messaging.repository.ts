/* eslint-disable @typescript-eslint/require-await -- in-memory fake of an async port */
import type { PublicUser } from '@chat-rsa/contracts/auth';
import type {
  HistoryPage,
  IdentityKeyView,
  MessageView,
  RoomSummary,
  SenderKeyEnvelopeView,
} from '@chat-rsa/contracts/messaging';

import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import type { UsersRepository } from '../../src/auth/users.repository.js';
import type { UserRow } from '../../src/database/schema.js';
import type {
  EnqueueMessageCreated,
  MessagingRepository,
  PersistMessageResult,
  ReceiptView,
} from '../../src/messaging/messaging.repository.js';
import type {
  ValidatedEnvelopeInput,
  ValidatedHistoryQuery,
  ValidatedPublishIdentity,
  ValidatedSendMessage,
} from '../../src/messaging/messaging.schemas.js';

/**
 * The handle `persistMessage` passes to `enqueue`: the in-memory outbox store cannot join it and
 * writes the entry at once (it logs that once), so the fake stores the message only after that
 * write.
 */
const FAKE_TRANSACTION = Object.freeze({ fakeTransaction: true });

/**
 * `MessagingRepository` kept in memory. `persistMessage` stores the message only once its outbox
 * entry was enqueued, so a failed enqueue stores nothing, as the database transaction does.
 */
export class InMemoryMessagingRepository implements MessagingRepository {
  private readonly envelopes: SenderKeyEnvelopeView[] = [];
  private readonly identityKeys = new Map<number, IdentityKeyView>();
  private readonly messages: MessageView[] = [];
  private readonly receipts = new Map<string, ReceiptView>();
  private readonly rooms = new Map<
    string,
    { keyEpoch: number; memberIds: number[]; name: string }
  >();

  constructor(private readonly users: Pick<UsersRepository, 'findById'>) {}

  async addMember(actorId: number, roomId: string, userId: number): Promise<RoomSummary> {
    const room = await this.getRoomForMember(actorId, roomId);
    if (room.memberIds.includes(userId)) {
      throw new ConflictException('User is already a member of this room');
    }
    const stored = this.rooms.get(roomId);
    if (!stored) {
      throw new ForbiddenException('You are not a member of this room');
    }
    stored.memberIds = [...stored.memberIds, userId].toSorted((a, b) => a - b);
    stored.keyEpoch += 1;
    return {
      id: roomId,
      keyEpoch: stored.keyEpoch,
      memberIds: [...stored.memberIds],
      name: stored.name,
    };
  }

  async createRoom(
    _creatorId: number,
    name: string,
    memberIds: readonly number[],
  ): Promise<RoomSummary> {
    const id = randomUUID();
    const sorted = [...memberIds].toSorted((a, b) => a - b);
    this.rooms.set(id, { keyEpoch: 1, memberIds: sorted, name });
    return { id, keyEpoch: 1, memberIds: sorted, name };
  }

  async getRoomForMember(actorId: number, roomId: string): Promise<RoomSummary> {
    const room = this.rooms.get(roomId);
    if (!room?.memberIds.includes(actorId)) {
      throw new ForbiddenException('You are not a member of this room');
    }
    return { id: roomId, keyEpoch: room.keyEpoch, memberIds: [...room.memberIds], name: room.name };
  }

  async listIdentityKeys(actorId: number, roomId: string): Promise<IdentityKeyView[]> {
    const room = await this.getRoomForMember(actorId, roomId);
    return room.memberIds
      .map((id) => this.identityKeys.get(id))
      .filter((k): k is IdentityKeyView => k !== undefined);
  }

  async listMembers(actorId: number, roomId: string): Promise<PublicUser[]> {
    const room = await this.getRoomForMember(actorId, roomId);
    const loaded = await Promise.all(room.memberIds.map(async (id) => this.users.findById(id)));
    return loaded.filter((u): u is UserRow => u !== null).map((u) => ({ id: u.id, name: u.name }));
  }

  async listMessages(
    actorId: number,
    roomId: string,
    query: ValidatedHistoryQuery,
  ): Promise<HistoryPage> {
    await this.getRoomForMember(actorId, roomId);
    const matching = this.messages
      .filter((m) => m.roomId === roomId)
      .toReversed()
      .slice(0, query.limit);
    return { messages: matching, nextBefore: null };
  }

  async listReceipts(actorId: number, roomId: string): Promise<ReceiptView[]> {
    const room = await this.getRoomForMember(actorId, roomId);
    return room.memberIds.map(
      (userId) =>
        this.receipts.get(`${roomId}:${userId}`) ?? { delivered: null, read: null, userId },
    );
  }

  async listRoomsForUser(userId: number): Promise<RoomSummary[]> {
    const out: RoomSummary[] = [];
    for (const [id, room] of this.rooms.entries()) {
      if (room.memberIds.includes(userId)) {
        out.push({ id, keyEpoch: room.keyEpoch, memberIds: [...room.memberIds], name: room.name });
      }
    }
    return out;
  }

  async listSenderKeyEnvelopes(
    actorId: number,
    roomId: string,
    keyEpoch?: number,
  ): Promise<SenderKeyEnvelopeView[]> {
    const room = await this.getRoomForMember(actorId, roomId);
    const epoch = keyEpoch ?? room.keyEpoch;
    return this.envelopes.filter(
      (e) => e.roomId === roomId && e.keyEpoch === epoch && e.recipientId === actorId,
    );
  }

  /** Every stored message of a room, oldest first (test inspection). */
  messagesOf(roomId: string): MessageView[] {
    return this.messages.filter((m) => m.roomId === roomId);
  }

  async persistMessage(
    actorId: number,
    input: ValidatedSendMessage,
    enqueue: EnqueueMessageCreated,
  ): Promise<PersistMessageResult> {
    const room = await this.getRoomForMember(actorId, input.roomId);
    const existing = this.messages.find(
      (m) => m.senderId === actorId && m.idempotencyKey === input.idempotencyKey,
    );
    if (existing) {
      if (existing.roomId !== input.roomId) {
        throw new ConflictException('Idempotency key already used in another room');
      }
      return { duplicate: true, message: existing };
    }
    if (input.keyEpoch !== room.keyEpoch) {
      throw new ConflictException('Room key epoch is stale');
    }
    const created: MessageView = {
      authTag: input.authTag.toString('base64'),
      chainIndex: input.chainIndex,
      ciphertext: input.ciphertext.toString('base64'),
      createdAt: new Date().toISOString(),
      id: randomUUID(),
      idempotencyKey: input.idempotencyKey,
      iv: input.iv.toString('base64'),
      keyEpoch: input.keyEpoch,
      roomId: input.roomId,
      senderId: actorId,
      signature: input.signature.toString('base64'),
    };
    await enqueue(FAKE_TRANSACTION, created);
    this.messages.push(created);
    return { duplicate: false, message: created };
  }

  async recordReceipt(
    actorId: number,
    roomId: string,
    kind: 'delivered' | 'read',
    messageId: string,
  ): Promise<ReceiptView> {
    await this.getRoomForMember(actorId, roomId);
    if (!this.messages.some((m) => m.id === messageId && m.roomId === roomId)) {
      throw new NotFoundException('Message not found');
    }
    const key = `${roomId}:${actorId}`;
    const prev = this.receipts.get(key) ?? { delivered: null, read: null, userId: actorId };
    const updated: ReceiptView = {
      delivered: messageId,
      read: kind === 'read' ? messageId : prev.read,
      userId: actorId,
    };
    this.receipts.set(key, updated);
    return updated;
  }

  async removeSelf(actorId: number, roomId: string): Promise<RoomSummary> {
    const room = await this.getRoomForMember(actorId, roomId);
    if (room.memberIds.length <= 2) {
      throw new ConflictException('A room needs at least 2 members');
    }
    const stored = this.rooms.get(roomId);
    if (!stored) {
      throw new ForbiddenException('You are not a member of this room');
    }
    stored.memberIds = stored.memberIds.filter((id) => id !== actorId);
    stored.keyEpoch += 1;
    return {
      id: roomId,
      keyEpoch: stored.keyEpoch,
      memberIds: [...stored.memberIds],
      name: stored.name,
    };
  }

  async upsertIdentityKey(
    userId: number,
    input: ValidatedPublishIdentity,
  ): Promise<IdentityKeyView> {
    const view: IdentityKeyView = {
      publicKey: input.publicKey.toString('base64'),
      signingPublicKey: input.signingPublicKey.toString('base64'),
      userId,
    };
    this.identityKeys.set(userId, view);
    return view;
  }

  async upsertSenderKeyEnvelopes(
    actorId: number,
    roomId: string,
    keyEpoch: number,
    envelopes: readonly ValidatedEnvelopeInput[],
  ): Promise<{ readonly keyEpoch: number; readonly stored: number }> {
    const room = await this.getRoomForMember(actorId, roomId);
    if (keyEpoch !== room.keyEpoch) {
      throw new ConflictException('Room key epoch is stale');
    }
    for (const env of envelopes) {
      this.envelopes.push({
        authTag: env.authTag.toString('base64'),
        ciphertext: env.ciphertext.toString('base64'),
        ephemeralPublicKey: env.ephemeralPublicKey.toString('base64'),
        iv: env.iv.toString('base64'),
        keyEpoch,
        recipientId: env.recipientId,
        roomId,
        senderId: actorId,
        signature: env.signature.toString('base64'),
      });
    }
    return { keyEpoch, stored: envelopes.length };
  }
}
