import type { RoomSummary } from '@chat-rsa/contracts/messaging';
import type { ExtendedError, Server, Socket } from 'socket.io';

import {
  type ClientToServerEvents,
  type ServerToClientEvents,
  SOCKET_IO_PATH,
  type SocketErrorCode,
} from '@chat-rsa/contracts/messaging-socket';
import { Public } from '@nestjs/authentication';
import {
  BadRequestException,
  type BeforeApplicationShutdown,
  ConflictException,
  ForbiddenException,
  Inject,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { OnOutboxMessage } from '@nestjs/outbox';
import { SkipThrottle } from '@nestjs/throttler';
import {
  ConnectedSocket,
  MessageBody,
  type OnGatewayConnection,
  type OnGatewayDisconnect,
  type OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';

import type { BucketPolicy } from '../common/rate-limit/token-bucket.js';
import type { UserRow } from '../database/schema.js';

import {
  SessionTokenService,
  TOKEN_LIFETIME_SECONDS,
  type VerifiedSessionToken,
} from '../auth/session-token.service.js';
import { USERS_REPOSITORY, type UsersRepository } from '../auth/users.repository.js';
import { parseTrustedProxies, resolveClientIp } from '../common/http/client-ip.js';
import { RATE_LIMITER, RateLimiter } from '../common/rate-limit/rate-limiter.js';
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

/**
 * Largest frame Socket.IO accepts (legacy `MAX_FRAME_BYTES`): a 64 KiB ciphertext in base64 plus
 * the other fields. Larger ones close the connection.
 */
export const MAX_FRAME_BYTES = 128 * 1024;
const MAX_TIMEOUT_MS = 2_147_483_647;
/** Longest token an `auth.refresh` event may carry; a session JWT is a few hundred characters. */
const MAX_TOKEN_LENGTH = 4096;
/** How long a signed-out session id is remembered: one token lifetime (legacy `closedSessions`). */
const REVOKED_SESSION_MEMORY_MS = (TOKEN_LIFETIME_SECONDS + 60) * 1000;
/** Inbox off: a redelivered `message.new` is harmless, clients dedupe by sender and idempotency key. */
const MESSAGE_NEW_CONSUMER = 'messaging-gateway.message-new';
/**
 * A malformed frame or an unknown event costs this many `frame:<userId>` tokens (legacy
 * `BAD_FRAME_COST`, S9 R12/R28).
 */
const BAD_FRAME_COST = 10;

/** A dependency whose failure refuses a handshake or frame (fail closed) and is logged (S9 R21). */
type Dependency = 'database' | 'limiter' | 'revocation store';

type FieldCheck = (value: unknown) => boolean;
type FrameEvent = keyof ClientToServerEvents;
type FramePayload<E extends FrameEvent> = Parameters<ClientToServerEvents[E]>[0];
/**
 * The frame a refusal is logged under: a client event, or `unknown event` for one the gateway has
 * no handler for (its client-chosen name is never logged).
 */
type FrameLabel = 'unknown event' | FrameEvent;
/** The event a refusal is logged under: the handshake, or the frame. */
type RefusedEvent = 'connection' | FrameLabel;

const isString: FieldCheck = (value) => typeof value === 'string';
const isNumber: FieldCheck = (value) => typeof value === 'number';

/**
 * The shape of each client event (legacy `FRAME_FIELDS`, plus field types): `required` fields must
 * be present with that type, `optional` ones may be, any other field makes the frame malformed.
 * Values (uuids, base64, ranges) are still checked by the service and answer `validation`.
 * `auth.refresh` keeps its token optional: a missing or unusable one is `auth_failed`, and so is an
 * `auth.refresh` with no payload at all (legacy frame without a token; `onAuthRefresh`).
 */
const FRAME_SHAPES: Readonly<
  Record<
    FrameEvent,
    {
      readonly optional?: Readonly<Record<string, FieldCheck>>;
      readonly required: Readonly<Record<string, FieldCheck>>;
    }
  >
> = {
  'auth.refresh': { optional: { token: () => true }, required: {} },
  'message.send': {
    required: {
      authTag: isString,
      chainIndex: isNumber,
      ciphertext: isString,
      idempotencyKey: isString,
      iv: isString,
      keyEpoch: isNumber,
      roomId: isString,
      signature: isString,
    },
  },
  receipt: {
    required: {
      kind: (value) => value === 'delivered' || value === 'read',
      messageId: isString,
      roomId: isString,
    },
  },
  'room.subscribe': { required: { roomId: isString } },
  typing: { required: { active: (value) => typeof value === 'boolean', roomId: isString } },
};

/** The client events the gateway handles; any other is refused as an unknown event (S9 R28). */
const KNOWN_EVENTS: ReadonlySet<string> = new Set(Object.keys(FRAME_SHAPES));

type SocketSession = {
  expiresAt: number;
  readonly sessionId: string;
  timer: null | ReturnType<typeof setTimeout>;
  readonly userId: number;
};

type TypedServer = Server<ClientToServerEvents, ServerToClientEvents>;
type TypedSocket = Socket<ClientToServerEvents, ServerToClientEvents>;

/** A failure of `dependency`; carries the user it was for when the session is not registered yet. */
class DependencyFailureError extends Error {
  constructor(
    readonly dependency: Dependency,
    cause: unknown,
    readonly userId: null | number = null,
  ) {
    super(errorMessage(cause), { cause });
    this.name = 'DependencyFailureError';
  }
}

/**
 * Socket.IO `/socket.io` gateway. Limits (B4, legacy parity): every handshake spends the client
 * IP's bucket `ip:<ip>` before anything else, and once authenticated the user's bucket `user:<id>`;
 * a user holds at most `SOCKET_MAX_PER_USER` sockets (default 5); frames spend the user's bucket
 * `frame:<userId>`, so reconnecting does not refill it; frames over 128 KiB close the connection.
 */
@Public()
@SkipThrottle()
@WebSocketGateway({
  cors: false,
  maxHttpBufferSize: MAX_FRAME_BYTES,
  path: SOCKET_IO_PATH,
})
export class MessagingGateway
  implements BeforeApplicationShutdown, OnGatewayConnection, OnGatewayDisconnect, OnGatewayInit
{
  @WebSocketServer()
  server!: TypedServer;

  private draining = false;
  private readonly framePolicy: BucketPolicy;
  private readonly inFlightFrames = new Set<Promise<unknown>>();
  private readonly ipPolicy: BucketPolicy;
  private readonly logger = new Logger(MessagingGateway.name);
  private readonly maxSocketsPerUser: number;
  /**
   * Signed-out session ids and when they may be forgotten (epoch ms), like the legacy
   * `closedSessions`.
   */
  private readonly revokedSessions = new Map<string, number>();
  private readonly sessionBySocket = new Map<string, SocketSession>();
  /** Tracks active socket IDs per user for room presence broadcasts. */
  private readonly socketsByUser = new Map<number, Set<string>>();
  /**
   * Sockets still in their handshake's room listing, with the rooms `onMembersChanged` removed them
   * from meanwhile (S9 B5): a stale listing must not subscribe them again.
   */
  private readonly trustedOrigins: ReadonlySet<string>;
  private readonly trustedProxies: ReadonlySet<string>;
  private readonly userPolicy: BucketPolicy;
  private readonly welcoming = new Map<string, Set<string>>();

  constructor(
    config: ConfigService<Env, true>,
    private readonly tokens: SessionTokenService,
    @Inject(USERS_REPOSITORY) private readonly users: UsersRepository,
    private readonly messaging: MessagingService,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
  ) {
    this.framePolicy = {
      capacity: config.get('RATE_LIMIT_FRAME_CAPACITY', { infer: true }),
      refillPerSecond: config.get('RATE_LIMIT_FRAME_REFILL', { infer: true }),
    };
    this.ipPolicy = {
      capacity: config.get('RATE_LIMIT_IP_CAPACITY', { infer: true }),
      refillPerSecond: config.get('RATE_LIMIT_IP_REFILL', { infer: true }),
    };
    this.userPolicy = {
      capacity: config.get('RATE_LIMIT_USER_CAPACITY', { infer: true }),
      refillPerSecond: config.get('RATE_LIMIT_USER_REFILL', { infer: true }),
    };
    this.maxSocketsPerUser = config.get('SOCKET_MAX_PER_USER', { infer: true });
    this.trustedOrigins = new Set(parseTrustedOrigins(config.get('APP_ORIGINS', { infer: true })));
    this.trustedProxies = parseTrustedProxies(config.get('TRUSTED_PROXY_IPS', { infer: true }));
  }

  /** Every handshake spends its client IP's bucket before it is authenticated (B4). */
  afterInit(server: TypedServer): void {
    server.use((socket, next) => {
      void this.guardHandshake(socket, next);
    });
  }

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
    this.socketsByUser.clear();
    this.revokedSessions.clear();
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
    // Registered before the handshake awaits anything, so no unknown event slips through; until the
    // session is registered, `authorizeFrame` ignores it like any other frame.
    client.onAny((event: unknown) => {
      if (typeof event !== 'string' || !KNOWN_EVENTS.has(event)) {
        void this.refuseMalformed(client, 'unknown event');
      }
    });
    try {
      await this.welcome(client);
    } catch (error: unknown) {
      // A limiter, revocation store or database failure: never leave the socket connected without a
      // session (it could not send, but would stay open and count against nothing).
      const userId =
        (error instanceof DependencyFailureError ? error.userId : null) ??
        this.sessionBySocket.get(client.id)?.userId ??
        null;
      this.logRefusal('connection', userId, error);
      this.unregister(client.id);
      if (client.connected) {
        refuse(client, 'internal', 'An unexpected error occurred');
      }
    }
  }

  async handleDisconnect(client: TypedSocket): Promise<void> {
    const session = this.unregister(client.id);
    if (!session || this.socketsByUser.has(session.userId)) {
      return;
    }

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
        for (const sock of sockets) {
          this.welcoming.get(sock.id)?.delete(event.room.id);
        }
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
        for (const sock of sockets) {
          this.welcoming.get(sock.id)?.add(event.room.id);
        }
        await Promise.all(sockets.map(async (sock) => sock.leave(channel)));
      }
    }
    this.server.to(channel).emit('room.rotated', {
      keyEpoch: event.room.keyEpoch,
      roomId: event.room.id,
    });
  }

  /** The outbox relay's delivery of a stored message (A1): `message.new` to the room, at least once. */
  @OnOutboxMessage(MESSAGING_EVENTS.MESSAGE_CREATED, {
    consumer: MESSAGE_NEW_CONSUMER,
    inbox: false,
  })
  deliverMessageCreated(event: MessageCreatedEvent): void {
    const room = this.server.to(roomChannel(event.message.roomId));
    const audience = event.excludeSocketId === null ? room : room.except(event.excludeSocketId);
    audience.emit('message.new', { message: event.message });
  }

  @SubscribeMessage('message.send')
  async onMessageSend(
    @ConnectedSocket() client: TypedSocket,
    @MessageBody() payload: unknown,
  ): Promise<void> {
    if (!isWellFormed('message.send', payload)) {
      await this.refuseMalformed(client, 'message.send');
      return;
    }
    const userId = await this.authorizeFrame(client, 'message.send', payload.idempotencyKey);
    if (userId === null) {
      return;
    }
    const work = (async () => {
      try {
        // The room hears of it from the outbox relay (A1), every socket but this one.
        const result = await this.messaging.sendMessage(userId, payload, client.id);
        client.emit('message.ack', {
          duplicate: result.duplicate,
          idempotencyKey: result.message.idempotencyKey,
          message: result.message,
        });
      } catch (error: unknown) {
        this.refuseFrame(client, 'message.send', userId, error, payload.idempotencyKey);
      }
    })();
    this.trackInFlight(work);
    await work;
  }

  @SubscribeMessage('receipt')
  async onReceipt(
    @ConnectedSocket() client: TypedSocket,
    @MessageBody() payload: unknown,
  ): Promise<void> {
    if (!isWellFormed('receipt', payload)) {
      await this.refuseMalformed(client, 'receipt');
      return;
    }
    const userId = await this.authorizeFrame(client, 'receipt', payload.roomId);
    if (userId === null) {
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
      this.refuseFrame(client, 'receipt', userId, error, payload.roomId);
    }
  }

  @SubscribeMessage('room.subscribe')
  async onRoomSubscribe(
    @ConnectedSocket() client: TypedSocket,
    @MessageBody() payload: unknown,
  ): Promise<void> {
    if (!isWellFormed('room.subscribe', payload)) {
      await this.refuseMalformed(client, 'room.subscribe');
      return;
    }
    const userId = await this.authorizeFrame(client, 'room.subscribe', payload.roomId);
    if (userId === null) {
      return;
    }
    try {
      const checked = await this.messaging.getRoomForMember(userId, payload.roomId);
      const channel = roomChannel(checked.id);
      await client.join(channel);
      // Checked again after joining (S9 B5): a leave committed while the first check was in flight
      // found no subscription to remove; a later one is removed by `onMembersChanged`.
      let room: RoomSummary;
      try {
        room = await this.messaging.getRoomForMember(userId, checked.id);
      } catch (error: unknown) {
        await client.leave(channel);
        throw error;
      }
      client.emit('presence.snapshot', {
        online: this.onlineMembers(room.memberIds),
        roomId: room.id,
      });
    } catch (error: unknown) {
      this.refuseFrame(client, 'room.subscribe', userId, error, payload.roomId);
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

  /**
   * A bearer client's own refresh (legacy `auth.refresh` frame): a valid, unrevoked token of this
   * socket's user and session moves its expiry and is answered with `auth.refreshed`; anything
   * else, a missing payload included (legacy), ends the socket with `auth_failed`. A failing token
   * check (revocation store) is logged and ends it with `internal` (S9 R21).
   */
  @SubscribeMessage('auth.refresh')
  async onAuthRefresh(
    @ConnectedSocket() client: TypedSocket,
    @MessageBody() payload: unknown,
  ): Promise<void> {
    if (payload !== undefined && !isWellFormed('auth.refresh', payload)) {
      await this.refuseMalformed(client, 'auth.refresh');
      return;
    }
    const userId = await this.authorizeFrame(client, 'auth.refresh', null);
    if (userId === null) {
      return;
    }
    const token = refreshTokenOf(payload);
    let verified: null | VerifiedSessionToken;
    try {
      verified =
        token === null
          ? null
          : await dependOn('revocation store', async () => this.tokens.verifyToken(token), userId);
    } catch (error: unknown) {
      this.logRefusal('auth.refresh', userId, error);
      if (this.sessionBySocket.has(client.id)) {
        refuse(client, 'internal', 'An unexpected error occurred');
      }
      return;
    }
    const session = this.sessionBySocket.get(client.id);
    if (!session) {
      // Disconnected or signed out while the token was checked.
      return;
    }
    if (
      verified?.userId !== userId ||
      verified.sessionId !== session.sessionId ||
      this.isRevokedLocally(verified.sessionId)
    ) {
      refuse(client, 'auth_failed', 'Token refresh rejected');
      return;
    }
    this.renewSocket(client, verified.expiresAt);
  }

  /**
   * `POST /api/auth/refresh` (legacy `renewSession`): moves the session's sockets' expiry and tells
   * them.
   */
  @OnEvent(AUTH_EVENTS.SESSION_RENEWED)
  onSessionRenewed(event: SessionRenewedEvent): void {
    for (const [socketId, session] of this.sessionBySocket.entries()) {
      if (session.sessionId === event.sessionId) {
        const sock = this.server.sockets.sockets.get(socketId);
        if (sock) {
          this.renewSocket(sock, event.expiresAt);
        }
      }
    }
  }

  @OnEvent(AUTH_EVENTS.SESSION_REVOKED)
  onSessionRevoked(event: SessionRevokedEvent): void {
    this.rememberRevoked(event.sessionId);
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
    @MessageBody() payload: unknown,
  ): Promise<void> {
    if (!isWellFormed('typing', payload)) {
      await this.refuseMalformed(client, 'typing');
      return;
    }
    const userId = await this.authorizeFrame(client, 'typing', payload.roomId);
    if (userId === null) {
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
      this.refuseFrame(client, 'typing', userId, error, payload.roomId);
    }
  }

  /** The IP bucket for a handshake; `null` admits it, an error refuses it (`connect_error`). */
  private async admitHandshake(socket: TypedSocket): Promise<ExtendedError | null> {
    const ip = resolveClientIp(
      socket.handshake.address,
      socket.handshake.headers['cf-connecting-ip'],
      this.trustedProxies,
    );
    const attempt = await dependOn('limiter', async () =>
      this.limiter.take(`ip:${ip}`, this.ipPolicy),
    );
    return attempt.allowed ? null : handshakeError('rate_limited', 'Too many requests');
  }

  /** Verifies the token and spends the user's handshake bucket; refuses the socket on failure. */
  private async authenticate(
    client: TypedSocket,
  ): Promise<null | { readonly user: UserRow; readonly verified: VerifiedSessionToken }> {
    const authToken = extractHandshakeToken(client);
    const verified = authToken
      ? await dependOn('revocation store', async () => this.tokens.verifyToken(authToken))
      : null;
    if (!verified || this.isRevokedLocally(verified.sessionId)) {
      refuse(client, 'auth_failed', 'Unauthorized');
      return null;
    }
    const { userId } = verified;
    const attempt = await dependOn(
      'limiter',
      async () => this.limiter.take(`user:${String(userId)}`, this.userPolicy),
      userId,
    );
    if (!attempt.allowed) {
      refuse(client, 'rate_limited', 'Too many requests');
      return null;
    }
    const user = await dependOn('database', async () => this.users.findById(userId), userId);
    if (!user) {
      refuse(client, 'auth_failed', 'Unauthorized');
      return null;
    }
    return { user, verified };
  }

  /**
   * A frame without its event's shape (S9 R12, legacy `BAD_FRAME_COST`) or of an event the gateway
   * has no handler for (R28, legacy unknown `type`) spends 10 tokens of the frame bucket and is
   * answered with `bad_frame`; a bucket with fewer refuses it like any frame past it (R8).
   */
  private async refuseMalformed(client: TypedSocket, event: FrameLabel): Promise<void> {
    const userId = await this.authorizeFrame(client, event, null, BAD_FRAME_COST);
    if (userId !== null) {
      client.emit('error', {
        code: 'bad_frame',
        message: 'Expected a JSON object with a known type and fields',
        ref: null,
      });
    }
  }

  /**
   * Spends `cost` tokens of the user's frame bucket; the frame's user, or `null` (after telling the
   * client why, when it should know).
   */
  private async authorizeFrame(
    client: TypedSocket,
    event: FrameLabel,
    ref: null | string,
    cost = 1,
  ): Promise<null | number> {
    if (this.draining) {
      client.emit('error', { code: 'internal', message: 'Server shutting down', ref });
      return null;
    }
    const session = this.sessionBySocket.get(client.id);
    if (!session) {
      return null;
    }
    if (this.isRevokedLocally(session.sessionId)) {
      // Its disconnect unregisters it and tells the rooms it went offline.
      refuse(client, 'auth_failed', 'Session revoked');
      return null;
    }
    if (Date.now() >= session.expiresAt * 1000) {
      client.emit('error', { code: 'auth_failed', message: 'Session expired', ref });
      client.disconnect(true);
      return null;
    }
    let attempt;
    try {
      attempt = await this.limiter.take(`frame:${String(session.userId)}`, this.framePolicy, cost);
    } catch (error: unknown) {
      this.logRefusal(event, session.userId, new DependencyFailureError('limiter', error));
      client.emit('error', { code: 'internal', message: 'An unexpected error occurred', ref });
      return null;
    }
    if (!attempt.allowed) {
      // Like the legacy gateway's violation() (1008 `Frame limit exceeded`): a client past its frame
      // bucket is dropped. `rate_limited`, never `auth_failed`, so the web client reconnects with
      // backoff; its bucket stays spent, since it is keyed by user.
      client.emit('error', { code: 'rate_limited', message: 'Too many requests', ref });
      client.disconnect(true);
      return null;
    }
    // Signed out or disconnected while the bucket answered.
    return this.sessionBySocket.has(client.id) ? session.userId : null;
  }

  /**
   * Authenticates and registers the socket, subscribes it to its rooms (`subscribeListedRooms`) and
   * sends `ready`.
   */
  private async welcome(client: TypedSocket): Promise<void> {
    const identity = await this.authenticate(client);
    if (!identity || !client.connected) {
      return;
    }
    const { user, verified } = identity;

    // From the size check to the registration nothing awaits, so concurrent handshakes of one user
    // cannot all pass the cap.
    const existing = this.socketsByUser.get(user.id) ?? new Set<string>();
    if (existing.size >= this.maxSocketsPerUser) {
      refuse(client, 'rate_limited', 'Too many connections');
      return;
    }
    const isFirstSocket = existing.size === 0;
    this.sessionBySocket.set(client.id, {
      expiresAt: verified.expiresAt,
      sessionId: verified.sessionId,
      timer: null,
      userId: user.id,
    });
    existing.add(client.id);
    this.socketsByUser.set(user.id, existing);
    this.scheduleExpiry(client, client.id, verified.expiresAt);
    // Registered: from now on a leave reaches this socket through `onMembersChanged` (S9 B5).
    const departed = new Set<string>();
    this.welcoming.set(client.id, departed);

    let rooms: null | RoomSummary[] = null;
    try {
      if (await this.confirmNotRevoked(client, verified.sessionId)) {
        rooms = await this.subscribeListedRooms(client, user.id, departed);
      }
    } finally {
      this.welcoming.delete(client.id);
    }
    if (rooms === null) {
      return;
    }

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
      roomIds: rooms.map((room) => room.id),
      userId: user.id,
    });
  }

  /**
   * B3: a sign-out while the handshake was being authenticated found no registered socket to close.
   * Registered now, a later sign-out closes it; one that already happened (in this process, or in
   * another through the revocation store) is caught here. `true` while the socket may stay.
   */
  private async confirmNotRevoked(client: TypedSocket, sessionId: string): Promise<boolean> {
    if (
      this.isRevokedLocally(sessionId) ||
      (await dependOn('revocation store', async () => this.tokens.isRevoked(sessionId)))
    ) {
      if (this.unregister(client.id)) {
        refuse(client, 'auth_failed', 'Session revoked');
      }
      return false;
    }
    return this.sessionBySocket.has(client.id);
  }

  /**
   * Joins the user's rooms and returns the ones the socket is in (S9 B5), or `null` once it was
   * unregistered. The rooms are listed twice: a member who left while the first listing was in
   * flight is unsubscribed by the second one. The socket is registered before the first listing, so
   * `onMembersChanged` removes it from a room left at any later point and records it in `departed`;
   * no listing joins a room again that is recorded there or that the socket already left, and only
   * a room the second listing adds is joined by it.
   */
  private async subscribeListedRooms(
    client: TypedSocket,
    userId: number,
    departed: ReadonlySet<string>,
  ): Promise<null | RoomSummary[]> {
    const listed = await dependOn('database', async () => this.messaging.listRoomsForUser(userId));
    if (!this.sessionBySocket.has(client.id)) {
      return null;
    }
    await Promise.all(
      listed
        .filter((room) => !departed.has(room.id))
        .map(async (room) => client.join(roomChannel(room.id))),
    );

    const rooms = await dependOn('database', async () => this.messaging.listRoomsForUser(userId));
    if (!this.sessionBySocket.has(client.id)) {
      return null;
    }
    const before = new Set(listed.map((room) => room.id));
    const current = new Set(rooms.map((room) => room.id));
    await Promise.all([
      ...listed
        .filter((room) => !current.has(room.id))
        .map(async (room) => client.leave(roomChannel(room.id))),
      ...rooms
        .filter((room) => !before.has(room.id) && !departed.has(room.id))
        .map(async (room) => client.join(roomChannel(room.id))),
    ]);
    return rooms.filter((room) => client.rooms.has(roomChannel(room.id)));
  }

  /** Socket.IO middleware: admits the handshake or refuses it with a `connect_error`. */
  private async guardHandshake(
    socket: TypedSocket,
    next: (error?: ExtendedError) => void,
  ): Promise<void> {
    let refusal: ExtendedError | null;
    try {
      refusal = await this.admitHandshake(socket);
    } catch (error: unknown) {
      this.logRefusal('connection', null, error);
      refusal = handshakeError('internal', 'An unexpected error occurred');
    }
    if (refusal) {
      next(refusal);
    } else {
      next();
    }
  }

  private isOriginAllowed(client: TypedSocket): boolean {
    const { origin } = client.handshake.headers;
    if (typeof origin !== 'string' || origin.length === 0) {
      // Non-browser clients (tests, CLI) omit Origin; cookie-less bearer handshakes are allowed.
      return !hasSessionCookie(client.handshake.headers.cookie);
    }
    // Only APP_ORIGINS (legacy upgrade guard); an Origin matching the Host header is not enough.
    return this.trustedOrigins.has(origin);
  }

  private isRevokedLocally(sessionId: string): boolean {
    const forgetAt = this.revokedSessions.get(sessionId);
    if (forgetAt === undefined) {
      return false;
    }
    if (forgetAt <= Date.now()) {
      this.revokedSessions.delete(sessionId);
      return false;
    }
    return true;
  }

  /**
   * Logs a fail-closed refusal (S9 R21): the event, the failing dependency and its error message,
   * with the numeric user id when known; never tokens, cookies, names or message contents.
   */
  private logRefusal(event: RefusedEvent, userId: null | number, error: unknown): void {
    const user = userId === null ? '' : ` (user ${String(userId)})`;
    const cause =
      error instanceof DependencyFailureError
        ? `${error.dependency} failed: ${error.message}`
        : `unexpected error: ${errorMessage(error)}`;
    this.logger.error(`${event} refused${user}: ${cause}`);
  }

  private onlineMembers(memberIds: readonly number[]): number[] {
    return memberIds.filter((id) => (this.socketsByUser.get(id)?.size ?? 0) > 0);
  }

  /**
   * Answers a frame the service refused. Policy refusals (`forbidden`, `validation`, ...) are not
   * logged; `internal` means the database (through the service) failed, and is (S9 R21).
   */
  private refuseFrame(
    client: TypedSocket,
    event: FrameEvent,
    userId: number,
    error: unknown,
    ref: null | string,
  ): void {
    const frame = mapSocketError(error, ref);
    if (frame.code === 'internal') {
      this.logRefusal(event, userId, new DependencyFailureError('database', error));
    }
    client.emit('error', frame);
  }

  private rememberRevoked(sessionId: string): void {
    const now = Date.now();
    for (const [revoked, forgetAt] of this.revokedSessions) {
      if (forgetAt <= now) {
        this.revokedSessions.delete(revoked);
      }
    }
    this.revokedSessions.set(sessionId, now + REVOKED_SESSION_MEMORY_MS);
  }

  /** Moves the socket's expiry to `expiresAt` (epoch seconds) and sends it `auth.refreshed`. */
  private renewSocket(client: TypedSocket, expiresAt: number): void {
    const session = this.sessionBySocket.get(client.id);
    if (!session) {
      return;
    }
    this.sessionBySocket.set(client.id, { ...session, expiresAt });
    this.scheduleExpiry(client, client.id, expiresAt);
    client.emit('auth.refreshed', { expiresAt: new Date(expiresAt * 1000).toISOString() });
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

  /** Forgets a socket's session (timer, per-user set); returns it, or `null` if it had none. */
  private unregister(socketId: string): null | SocketSession {
    const session = this.sessionBySocket.get(socketId);
    if (!session) {
      return null;
    }
    this.sessionBySocket.delete(socketId);
    this.welcoming.delete(socketId);
    if (session.timer !== null) {
      clearTimeout(session.timer);
    }
    const sockets = this.socketsByUser.get(session.userId);
    sockets?.delete(socketId);
    if (sockets?.size === 0) {
      this.socketsByUser.delete(session.userId);
    }
    return session;
  }
}

/** Runs `call`, turning its failure into a `DependencyFailureError` of `dependency`. */
async function dependOn<T>(
  dependency: Dependency,
  call: () => Promise<T>,
  userId: null | number = null,
): Promise<T> {
  try {
    return await call();
  } catch (error: unknown) {
    throw new DependencyFailureError(dependency, error, userId);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

/** The token of an `auth.refresh` event, or `null` when it carries none a JWT could be. */
function refreshTokenOf(payload: unknown): null | string {
  if (typeof payload !== 'object' || payload === null || !('token' in payload)) {
    return null;
  }
  const { token } = payload;
  return typeof token === 'string' && token.length > 0 && token.length <= MAX_TOKEN_LENGTH
    ? token
    : null;
}

/** Whether `payload` is a plain object with `event`'s fields (`FRAME_SHAPES`) and no other. */
function isWellFormed<E extends FrameEvent>(
  event: E,
  payload: unknown,
): payload is FramePayload<E> & Record<string, unknown> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return false;
  }
  const { optional = {}, required } = FRAME_SHAPES[event];
  const fields: Record<string, unknown> = { ...payload };
  for (const [field, check] of Object.entries(required)) {
    if (!Object.hasOwn(fields, field) || !check(fields[field])) {
      return false;
    }
  }
  return Object.entries(fields).every(([field, value]) => {
    if (Object.hasOwn(required, field)) {
      return true;
    }
    return Object.hasOwn(optional, field) && optional[field](value);
  });
}

/** A `connect_error` for a refused handshake; `data` has the shape of an `error` frame. */
function handshakeError(code: SocketErrorCode, message: string): ExtendedError {
  return Object.assign(new Error(message), { data: { code, message, ref: null } });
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

/** Tells the client why, then closes its connection. */
function refuse(client: TypedSocket, code: SocketErrorCode, message: string): void {
  client.emit('error', { code, message, ref: null });
  client.disconnect(true);
}

function roomChannel(roomId: string): string {
  return `room:${roomId}`;
}
