import type { Server, Socket } from 'socket.io';

import {
  type ClientToServerEvents,
  type MessageSendPayload,
  type ReceiptPayload,
  type RoomSubscribePayload,
  type ServerToClientEvents,
  SOCKET_IO_PATH,
  type SocketErrorCode,
  type TypingPayload,
} from '@chat-rsa/contracts/messaging-socket';
import { Public } from '@nestjs/authentication';
import {
  BadRequestException,
  type BeforeApplicationShutdown,
  ConflictException,
  ForbiddenException,
  Inject,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { SkipThrottle } from '@nestjs/throttler';
import {
  ConnectedSocket,
  MessageBody,
  type OnGatewayConnection,
  type OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';

import { SessionTokenService } from '../auth/session-token.service.js';
import { USERS_REPOSITORY, type UsersRepository } from '../auth/users.repository.js';
import { type Env, parseTrustedOrigins } from '../config/env.config.js';
import {
  AUTH_EVENTS,
  type MembersChangedEvent,
  type MessageCreatedEvent,
  MESSAGING_EVENTS,
  type SenderKeysAvailableEvent,
  type SessionRenewedEvent,
  type SessionRevokedEvent,
} from './messaging.events.js';
import { MessagingService } from './messaging.service.js';

const FRAME_BURST = 30;
const FRAME_REFILL_PER_SECOND = 10;
const MAX_TIMEOUT_MS = 2_147_483_647;

type FrameBucket = {
  lastRefillMs: number;
  tokens: number;
};

type SocketSession = {
  expiresAt: number;
  readonly sessionId: string;
  timer: null | ReturnType<typeof setTimeout>;
  readonly userId: number;
};

type TypedServer = Server<ClientToServerEvents, ServerToClientEvents>;
type TypedSocket = Socket<ClientToServerEvents, ServerToClientEvents>;

@Public()
@SkipThrottle()
@WebSocketGateway({
  cors: false,
  path: SOCKET_IO_PATH,
})
export class MessagingGateway
  implements BeforeApplicationShutdown, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server!: TypedServer;

  private readonly bucketsBySocket = new Map<string, FrameBucket>();
  private draining = false;
  private readonly inFlightFrames = new Set<Promise<unknown>>();
  private readonly sessionBySocket = new Map<string, SocketSession>();
  /** Tracks active socket IDs per user for room presence broadcasts. */
  private readonly socketsByUser = new Map<number, Set<string>>();

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly tokens: SessionTokenService,
    @Inject(USERS_REPOSITORY) private readonly users: UsersRepository,
    private readonly messaging: MessagingService,
  ) {}

  /** Rejects new frames, drains in-flight handlers (up to 5s), and clears timers on SIGTERM. */
  async beforeApplicationShutdown(): Promise<void> {
    this.draining = true;
    if (this.inFlightFrames.size > 0) {
      await Promise.race([
        Promise.allSettled(this.inFlightFrames),
        new Promise<void>((resolve) => {
          setTimeout(resolve, 5000);
        }),
      ]);
    }
    for (const session of this.sessionBySocket.values()) {
      if (session.timer !== null) {
        clearTimeout(session.timer);
      }
    }
    this.sessionBySocket.clear();
    this.bucketsBySocket.clear();
    this.socketsByUser.clear();
  }

  async handleConnection(client: TypedSocket): Promise<void> {
    if (this.draining) {
      client.emit('error', { code: 'internal', message: 'Server shutting down', ref: null });
      client.disconnect(true);
      return;
    }
    if (!this.isOriginAllowed(client)) {
      client.emit('error', { code: 'forbidden', message: 'Origin not allowed', ref: null });
      client.disconnect(true);
      return;
    }

    const authToken = extractHandshakeToken(client);
    const verified = authToken ? await this.tokens.verifyToken(authToken) : null;
    if (!verified) {
      client.emit('error', { code: 'auth_failed', message: 'Unauthorized', ref: null });
      client.disconnect(true);
      return;
    }

    const user = await this.users.findById(verified.userId);
    if (!user) {
      client.emit('error', { code: 'auth_failed', message: 'Unauthorized', ref: null });
      client.disconnect(true);
      return;
    }

    const session: SocketSession = {
      expiresAt: verified.expiresAt,
      sessionId: verified.sessionId,
      timer: null,
      userId: user.id,
    };
    this.sessionBySocket.set(client.id, session);
    this.bucketsBySocket.set(client.id, { lastRefillMs: Date.now(), tokens: FRAME_BURST });
    this.scheduleExpiry(client, client.id, session.expiresAt);

    const existing = this.socketsByUser.get(user.id) ?? new Set<string>();
    const isFirstSocket = existing.size === 0;
    existing.add(client.id);
    this.socketsByUser.set(user.id, existing);

    const rooms = await this.messaging.listRoomsForUser(user.id);
    const roomIds = rooms.map((r) => r.id);

    await Promise.all(rooms.map(async (room) => client.join(roomChannel(room.id))));

    for (const room of rooms) {
      if (isFirstSocket) {
        client.to(roomChannel(room.id)).emit('presence', {
          online: true,
          roomId: room.id,
          userId: user.id,
        });
      }
      client.emit('presence.snapshot', {
        online: this.onlineMembers(room.memberIds),
        roomId: room.id,
      });
    }

    client.emit('ready', {
      expiresAt: new Date(verified.expiresAt * 1000).toISOString(),
      roomIds,
      userId: user.id,
    });
  }

  async handleDisconnect(client: TypedSocket): Promise<void> {
    const session = this.sessionBySocket.get(client.id);
    this.sessionBySocket.delete(client.id);
    this.bucketsBySocket.delete(client.id);
    if (!session) {
      return;
    }
    if (session.timer !== null) {
      clearTimeout(session.timer);
      session.timer = null;
    }
    const sockets = this.socketsByUser.get(session.userId);
    if (!sockets) {
      return;
    }
    sockets.delete(client.id);
    if (sockets.size > 0) {
      return;
    }
    this.socketsByUser.delete(session.userId);

    const rooms = await this.messaging.listRoomsForUser(session.userId).catch(() => []);
    for (const room of rooms) {
      this.server.to(roomChannel(room.id)).emit('presence', {
        online: false,
        roomId: room.id,
        userId: session.userId,
      });
    }
  }

  @OnEvent(MESSAGING_EVENTS.MEMBERS_CHANGED)
  async onMembersChanged(event: MembersChangedEvent): Promise<void> {
    const channel = roomChannel(event.room.id);
    if (event.addedUserId !== null) {
      const socketIds = this.socketsByUser.get(event.addedUserId);
      if (socketIds && socketIds.size > 0) {
        const sockets = [...socketIds]
          .map((id) => this.server.sockets.sockets.get(id))
          .filter((s): s is TypedSocket => s !== undefined);
        await Promise.all(sockets.map(async (sock) => sock.join(channel)));
        for (const sock of sockets) {
          sock.emit('presence.snapshot', {
            online: this.onlineMembers(event.room.memberIds),
            roomId: event.room.id,
          });
        }
        this.server.to(channel).emit('presence', {
          online: true,
          roomId: event.room.id,
          userId: event.addedUserId,
        });
      }
    }
    if (event.removedUserId !== null) {
      const socketIds = this.socketsByUser.get(event.removedUserId);
      if (socketIds) {
        const sockets = [...socketIds]
          .map((id) => this.server.sockets.sockets.get(id))
          .filter((s): s is TypedSocket => s !== undefined);
        await Promise.all(sockets.map(async (sock) => sock.leave(channel)));
      }
    }
    this.server.to(channel).emit('room.rotated', {
      keyEpoch: event.room.keyEpoch,
      roomId: event.room.id,
    });
  }

  @OnEvent(MESSAGING_EVENTS.MESSAGE_CREATED)
  onMessageCreated(event: MessageCreatedEvent): void {
    if (event.duplicate || event.origin !== 'rest') {
      return;
    }
    this.server.to(roomChannel(event.message.roomId)).emit('message.new', {
      message: event.message,
    });
  }

  @SubscribeMessage('message.send')
  async onMessageSend(
    @ConnectedSocket() client: TypedSocket,
    @MessageBody() payload: MessageSendPayload | null | undefined,
  ): Promise<void> {
    const userId = this.authorizeFrame(client, payload?.idempotencyKey ?? null);
    if (userId === null) {
      return;
    }
    const work = (async () => {
      try {
        const result = await this.messaging.sendMessage(userId, payload, 'ws');
        client.emit('message.ack', {
          duplicate: result.duplicate,
          idempotencyKey: result.message.idempotencyKey,
          message: result.message,
        });
        if (!result.duplicate) {
          client.to(roomChannel(result.message.roomId)).emit('message.new', {
            message: result.message,
          });
        }
      } catch (error: unknown) {
        client.emit('error', mapSocketError(error, payload?.idempotencyKey ?? null));
      }
    })();
    this.trackInFlight(work);
    await work;
  }

  @SubscribeMessage('receipt')
  async onReceipt(
    @ConnectedSocket() client: TypedSocket,
    @MessageBody() payload: null | ReceiptPayload | undefined,
  ): Promise<void> {
    const userId = this.authorizeFrame(client, payload?.roomId ?? null);
    if (userId === null || !payload) {
      return;
    }
    try {
      const updated = await this.messaging.recordReceipt(
        userId,
        payload.roomId,
        payload.kind,
        payload.messageId,
      );
      this.server.to(roomChannel(payload.roomId)).emit('receipt', {
        delivered: updated.delivered,
        read: updated.read,
        roomId: payload.roomId,
        userId,
      });
    } catch (error: unknown) {
      client.emit('error', mapSocketError(error, payload.roomId));
    }
  }

  @SubscribeMessage('room.subscribe')
  async onRoomSubscribe(
    @ConnectedSocket() client: TypedSocket,
    @MessageBody() payload: null | RoomSubscribePayload | undefined,
  ): Promise<void> {
    const userId = this.authorizeFrame(client, payload?.roomId ?? null);
    if (userId === null || !payload) {
      return;
    }
    try {
      const room = await this.messaging.getRoomForMember(userId, payload.roomId);
      await client.join(roomChannel(room.id));
      client.emit('presence.snapshot', {
        online: this.onlineMembers(room.memberIds),
        roomId: room.id,
      });
    } catch (error: unknown) {
      client.emit('error', mapSocketError(error, payload.roomId));
    }
  }

  @OnEvent(MESSAGING_EVENTS.SENDER_KEYS_AVAILABLE)
  onSenderKeysAvailable(event: SenderKeysAvailableEvent): void {
    this.server.to(roomChannel(event.roomId)).emit('sender-keys.available', {
      keyEpoch: event.keyEpoch,
      roomId: event.roomId,
      senderId: event.senderId,
    });
  }

  @OnEvent(AUTH_EVENTS.SESSION_RENEWED)
  onSessionRenewed(event: SessionRenewedEvent): void {
    for (const [socketId, session] of this.sessionBySocket.entries()) {
      if (session.sessionId === event.sessionId) {
        const updated: SocketSession = { ...session, expiresAt: event.expiresAt };
        this.sessionBySocket.set(socketId, updated);
        const sock = this.server.sockets.sockets.get(socketId);
        if (sock) {
          this.scheduleExpiry(sock, socketId, updated.expiresAt);
        }
      }
    }
  }

  @OnEvent(AUTH_EVENTS.SESSION_REVOKED)
  onSessionRevoked(event: SessionRevokedEvent): void {
    for (const [socketId, session] of this.sessionBySocket.entries()) {
      if (session.sessionId === event.sessionId) {
        const sock = this.server.sockets.sockets.get(socketId);
        if (sock) {
          sock.emit('error', { code: 'auth_failed', message: 'Session revoked', ref: null });
          sock.disconnect(true);
        }
      }
    }
  }

  @SubscribeMessage('typing')
  async onTyping(
    @ConnectedSocket() client: TypedSocket,
    @MessageBody() payload: null | TypingPayload | undefined,
  ): Promise<void> {
    const userId = this.authorizeFrame(client, payload?.roomId ?? null);
    if (userId === null || typeof payload?.active !== 'boolean') {
      return;
    }
    try {
      const room = await this.messaging.getRoomForMember(userId, payload.roomId);
      client.to(roomChannel(room.id)).emit('typing', {
        active: payload.active,
        roomId: room.id,
        userId,
      });
    } catch (error: unknown) {
      client.emit('error', mapSocketError(error, payload.roomId));
    }
  }

  private authorizeFrame(client: TypedSocket, ref: null | string): null | number {
    if (this.draining) {
      client.emit('error', { code: 'internal', message: 'Server shutting down', ref });
      return null;
    }
    const session = this.sessionBySocket.get(client.id);
    if (!session) {
      return null;
    }
    const nowMs = Date.now();
    if (nowMs >= session.expiresAt * 1000) {
      client.emit('error', { code: 'auth_failed', message: 'Session expired', ref });
      client.disconnect(true);
      return null;
    }
    const bucket = this.bucketsBySocket.get(client.id);
    if (bucket) {
      const elapsedSec = Math.max(0, (nowMs - bucket.lastRefillMs) / 1000);
      bucket.tokens = Math.min(FRAME_BURST, bucket.tokens + elapsedSec * FRAME_REFILL_PER_SECOND);
      bucket.lastRefillMs = nowMs;
      if (bucket.tokens < 1) {
        client.emit('error', { code: 'rate_limited', message: 'Too many requests', ref });
        return null;
      }
      bucket.tokens -= 1;
    }
    return session.userId;
  }

  private isOriginAllowed(client: TypedSocket): boolean {
    const { origin } = client.handshake.headers;
    if (typeof origin !== 'string' || origin.length === 0) {
      // Non-browser clients (tests, CLI) omit Origin; cookie-less bearer handshakes are allowed.
      return !hasSessionCookie(client.handshake.headers.cookie);
    }
    const trusted = parseTrustedOrigins(this.config.get('APP_ORIGINS', { infer: true }));
    if (trusted.includes(origin)) {
      return true;
    }
    const { host } = client.handshake.headers;
    if (typeof host === 'string' && host.length > 0) {
      try {
        return new URL(origin).host === host;
      } catch {
        return false;
      }
    }
    return false;
  }

  private onlineMembers(memberIds: readonly number[]): number[] {
    return memberIds.filter((id) => (this.socketsByUser.get(id)?.size ?? 0) > 0);
  }

  private scheduleExpiry(client: TypedSocket, socketId: string, expiresAt: number): void {
    const current = this.sessionBySocket.get(socketId);
    if (!current) {
      return;
    }
    if (current.timer !== null) {
      clearTimeout(current.timer);
    }
    const remainingMs = expiresAt * 1000 - Date.now();
    if (remainingMs <= 0) {
      this.sessionBySocket.set(socketId, { ...current, timer: null });
      client.emit('error', { code: 'auth_failed', message: 'Session expired', ref: null });
      client.disconnect(true);
      return;
    }
    const delay = Math.min(remainingMs, MAX_TIMEOUT_MS);
    const timer = setTimeout(() => {
      const latest = this.sessionBySocket.get(socketId);
      if (!latest) {
        return;
      }
      if (Date.now() >= latest.expiresAt * 1000) {
        client.emit('error', { code: 'auth_failed', message: 'Session expired', ref: null });
        client.disconnect(true);
      } else {
        this.scheduleExpiry(client, socketId, latest.expiresAt);
      }
    }, delay);
    this.sessionBySocket.set(socketId, { ...current, timer });
  }

  private trackInFlight(work: Promise<unknown>): void {
    this.inFlightFrames.add(work);
    void work.finally(() => {
      this.inFlightFrames.delete(work);
    });
  }
}

function extractHandshakeToken(client: TypedSocket): string | undefined {
  const authRecord: unknown = client.handshake.auth;
  if (
    typeof authRecord === 'object' &&
    authRecord !== null &&
    'token' in authRecord &&
    typeof authRecord.token === 'string' &&
    authRecord.token.length > 0
  ) {
    return authRecord.token;
  }
  const authHeader = client.handshake.headers.authorization;
  const cookieHeader = client.handshake.headers.cookie;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice('Bearer '.length).trim();
  }
  if (typeof cookieHeader === 'string') {
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx !== -1 && part.slice(0, idx).trim() === 'chat_rsa_session') {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return undefined;
}

function hasSessionCookie(cookieHeader: string | undefined): boolean {
  if (typeof cookieHeader !== 'string') {
    return false;
  }
  return cookieHeader.split(';').some((part) => part.trim().startsWith('chat_rsa_session='));
}

function mapSocketError(
  error: unknown,
  ref: null | string,
): { readonly code: SocketErrorCode; readonly message: string; readonly ref: null | string } {
  if (error instanceof ForbiddenException) {
    return { code: 'forbidden', message: error.message, ref };
  }
  if (error instanceof NotFoundException) {
    return { code: 'not_found', message: error.message, ref };
  }
  if (error instanceof ConflictException) {
    return { code: 'conflict', message: error.message, ref };
  }
  if (error instanceof BadRequestException) {
    return { code: 'validation', message: error.message, ref };
  }
  return { code: 'internal', message: 'An unexpected error occurred', ref };
}

function roomChannel(roomId: string): string {
  return `room:${roomId}`;
}
