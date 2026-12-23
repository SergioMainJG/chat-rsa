import type { PublicUser } from '@chat-rsa/contracts/auth';
import type {
  HistoryPage,
  IdentityKeyView,
  RoomReceiptView,
  RoomSummary,
  SenderKeyEnvelopeView,
  UploadSenderKeysResponse,
} from '@chat-rsa/contracts/messaging';

import { Inject, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Outbox } from '@nestjs/outbox';
import { ResilienceService } from '@nestjs/resilience';

import {
  type MembersChangedEvent,
  type MessageCreatedEvent,
  MESSAGING_EVENTS,
  type SenderKeysAvailableEvent,
} from './messaging.events.js';
import {
  MESSAGING_REPOSITORY,
  type MessagingRepository,
  type PersistMessageResult,
} from './messaging.repository.js';
import {
  assertUuid,
  serializeEnvelopeView,
  serializeHistoryPage,
  serializeIdentityKey,
  serializeMessageView,
  serializeRoomSummary,
  validateAddMemberBody,
  validateCreateRoomBody,
  validateHistoryQuery,
  validatePublishIdentityBody,
  validateSendMessageBody,
  validateUploadSenderKeysBody,
} from './messaging.schemas.js';

@Injectable()
export class MessagingService {
  constructor(
    @Inject(MESSAGING_REPOSITORY) private readonly repo: MessagingRepository,
    private readonly events: EventEmitter2,
    private readonly outbox: Outbox,
    private readonly resilience: ResilienceService,
  ) {}

  async addMember(actorId: number, roomId: string, rawBody: unknown): Promise<RoomSummary> {
    const validRoomId = assertUuid(roomId);
    const userId = validateAddMemberBody(rawBody);
    const room = await this.executeDb(async () =>
      this.repo.addMember(actorId, validRoomId, userId),
    );
    const serialized = serializeRoomSummary(room);
    const payload: MembersChangedEvent = {
      addedUserId: userId,
      removedUserId: null,
      room: serialized,
    };
    this.events.emit(MESSAGING_EVENTS.MEMBERS_CHANGED, payload);
    return serialized;
  }

  async createRoom(creatorId: number, rawBody: unknown): Promise<RoomSummary> {
    const { memberIds, name } = validateCreateRoomBody(rawBody, creatorId);
    const room = await this.executeDb(async () => this.repo.createRoom(creatorId, name, memberIds));
    return serializeRoomSummary(room);
  }

  async getRoomForMember(actorId: number, roomId: string): Promise<RoomSummary> {
    const validRoomId = assertUuid(roomId);
    const room = await this.executeDb(async () => this.repo.getRoomForMember(actorId, validRoomId));
    return serializeRoomSummary(room);
  }

  async listIdentityKeys(actorId: number, roomId: string): Promise<IdentityKeyView[]> {
    const validRoomId = assertUuid(roomId);
    const keys = await this.executeDb(async () => this.repo.listIdentityKeys(actorId, validRoomId));
    return keys.map((k) => serializeIdentityKey(k));
  }

  async listMembers(actorId: number, roomId: string): Promise<PublicUser[]> {
    const validRoomId = assertUuid(roomId);
    return this.executeDb(async () => this.repo.listMembers(actorId, validRoomId));
  }

  async listMessages(
    actorId: number,
    roomId: string,
    rawQuery: Record<string, unknown>,
  ): Promise<HistoryPage> {
    const validRoomId = assertUuid(roomId);
    const query = validateHistoryQuery(rawQuery);
    const page = await this.executeDb(async () =>
      this.repo.listMessages(actorId, validRoomId, query),
    );
    return serializeHistoryPage(page);
  }

  async listReceipts(actorId: number, roomId: string): Promise<RoomReceiptView[]> {
    const validRoomId = assertUuid(roomId);
    return this.executeDb(async () => this.repo.listReceipts(actorId, validRoomId));
  }

  async listRoomsForUser(userId: number): Promise<RoomSummary[]> {
    const rooms = await this.executeDb(async () => this.repo.listRoomsForUser(userId));
    return rooms.map((r) => serializeRoomSummary(r));
  }

  async listSenderKeyEnvelopes(
    actorId: number,
    roomId: string,
    keyEpoch?: number,
  ): Promise<SenderKeyEnvelopeView[]> {
    const validRoomId = assertUuid(roomId);
    const envelopes = await this.executeDb(async () =>
      this.repo.listSenderKeyEnvelopes(actorId, validRoomId, keyEpoch),
    );
    return envelopes.map((e) => serializeEnvelopeView(e));
  }

  async publishIdentityKey(userId: number, rawBody: unknown): Promise<IdentityKeyView> {
    const input = validatePublishIdentityBody(rawBody);
    const key = await this.executeDb(async () => this.repo.upsertIdentityKey(userId, input));
    return serializeIdentityKey(key);
  }

  async recordReceipt(
    actorId: number,
    roomId: string,
    kind: 'delivered' | 'read',
    messageId: string,
  ): Promise<RoomReceiptView> {
    const validRoomId = assertUuid(roomId);
    const validMsgId = assertUuid(messageId, 'messageId');
    return this.executeDb(async () =>
      this.repo.recordReceipt(actorId, validRoomId, kind, validMsgId),
    );
  }

  async removeSelf(actorId: number, roomId: string): Promise<RoomSummary> {
    const validRoomId = assertUuid(roomId);
    const room = await this.executeDb(async () => this.repo.removeSelf(actorId, validRoomId));
    const serialized = serializeRoomSummary(room);
    const payload: MembersChangedEvent = {
      addedUserId: null,
      removedUserId: actorId,
      room: serialized,
    };
    this.events.emit(MESSAGING_EVENTS.MEMBERS_CHANGED, payload);
    return serialized;
  }

  /**
   * Stores the message and its `MESSAGE_CREATED` outbox entry in one transaction (A1); the outbox
   * relay then fans `message.new` out to the room (at least once: clients dedupe by sender and
   * idempotency key). A resend of a stored message returns it as `duplicate` and enqueues nothing.
   * `originSocketId` is the sending socket, left out of the fan-out because it gets the ack.
   */
  async sendMessage(
    actorId: number,
    rawBody: unknown,
    originSocketId: null | string = null,
  ): Promise<PersistMessageResult> {
    const input = validateSendMessageBody(rawBody);
    const result = await this.executeDb(async () =>
      this.repo.persistMessage(actorId, input, async (tx, stored) => {
        const event: MessageCreatedEvent = {
          excludeSocketId: originSocketId,
          message: serializeMessageView(stored),
        };
        await this.outbox.add(tx, {
          key: stored.roomId,
          payload: event,
          topic: MESSAGING_EVENTS.MESSAGE_CREATED,
        });
      }),
    );
    if (!result.duplicate) {
      // Committed: poll now instead of waiting for the relay's next tick.
      this.outbox.notify();
    }
    return { duplicate: result.duplicate, message: serializeMessageView(result.message) };
  }

  async uploadSenderKeyEnvelopes(
    actorId: number,
    roomId: string,
    rawBody: unknown,
  ): Promise<UploadSenderKeysResponse> {
    const validRoomId = assertUuid(roomId);
    const { envelopes, keyEpoch } = validateUploadSenderKeysBody(rawBody);
    const result = await this.executeDb(async () =>
      this.repo.upsertSenderKeyEnvelopes(actorId, validRoomId, keyEpoch, envelopes),
    );
    const payload: SenderKeysAvailableEvent = {
      keyEpoch: result.keyEpoch,
      roomId: validRoomId,
      senderId: actorId,
    };
    this.events.emit(MESSAGING_EVENTS.SENDER_KEYS_AVAILABLE, payload);
    return result;
  }

  private async executeDb<T>(operation: () => Promise<T>): Promise<T> {
    return this.resilience.preset('db').execute(operation);
  }
}
