import type { PublicUser } from '@chat-rsa/contracts/auth';
import type { RoomSummary } from '@chat-rsa/contracts/messaging';
import type { ReadyPayload } from '@chat-rsa/contracts/messaging-socket';
import type { INestApplication } from '@nestjs/common';
import type { Socket } from 'socket.io-client';
import type { App } from 'supertest/types.js';

import { Test } from '@nestjs/testing';
import { randomInt, randomUUID } from 'node:crypto';
import request from 'supertest';

import type { UserRow } from '../src/database/schema.js';

import { APP_OPTIONS, configureApp } from '../src/app.setup.js';
import { SessionTokenService } from '../src/auth/session-token.service.js';
import { USERS_REPOSITORY } from '../src/auth/users.repository.js';
import { InMemoryRateLimiter, RATE_LIMITER } from '../src/common/rate-limit/rate-limiter.js';
import { MessagingGateway } from '../src/messaging/messaging.gateway.js';
import { MESSAGING_REPOSITORY } from '../src/messaging/messaging.repository.js';
import { createGate, type Gate } from './support/gate.js';
import { InMemoryMessagingRepository } from './support/in-memory-messaging.repository.js';
import { InMemoryUsersRepository } from './support/in-memory-users.repository.js';
import { isolateThrottler } from './support/isolated-throttler.js';
import { connectSocket, countEvents, nextError, nextEvent, quietFor, sendPayload } from './support/socket-client.js';

const ALLOWED_ORIGIN = 'http://allowed.example';

type HeldLookup = {
  entered: Gate;
  gate: Gate;
  method: 'getRoomForMember' | 'listRoomsForUser';
  /** Matching lookups still to let through before the held one. */
  skip: number;
  userId: number;
};

type Hold = { readonly entered: Promise<void>; readonly release: () => void };

/** Holds one lookup of `userId`, after it read the repository, so its result is stale when it resumes. */
class GatedMessagingRepository extends InMemoryMessagingRepository {
  private held: HeldLookup | null = null;

  override async getRoomForMember(actorId: number, roomId: string): Promise<RoomSummary> {
    const room = await super.getRoomForMember(actorId, roomId);
    await this.pause('getRoomForMember', actorId);
    return room;
  }

  /** Holds the `nth` (1-based) matching lookup of `userId`. */
  hold(method: 'getRoomForMember' | 'listRoomsForUser', userId: number, nth = 1): Hold {
    const held = { entered: createGate(), gate: createGate(), method, skip: nth - 1, userId };
    this.held = held;
    return { entered: held.entered.promise, release: () => held.gate.release() };
  }

  override async listRoomsForUser(userId: number): Promise<RoomSummary[]> {
    const rooms = await super.listRoomsForUser(userId);
    await this.pause('listRoomsForUser', userId);
    return rooms;
  }

  private async pause(method: string, userId: number): Promise<void> {
    const { held } = this;
    if (held?.method === method && held.userId === userId) {
      if (held.skip > 0) {
        held.skip -= 1;
        return;
      }
      this.held = null;
      held.entered.release();
      await held.gate.promise;
    }
  }
}

/** Fails the users lookup of chosen ids, as a database outage during a handshake would. */
class FailingUsersRepository extends InMemoryUsersRepository {
  readonly failing = new Set<number>();

  override async findById(id: number): Promise<null | UserRow> {
    if (this.failing.has(id)) {
      throw new Error('database unavailable');
    }
    return super.findById(id);
  }
}

/** The shared limiter, failing the buckets named in `failing`, as a Valkey outage would. */
class FailingRateLimiter extends InMemoryRateLimiter {
  readonly failing = new Set<string>();

  override async take(...args: Parameters<InMemoryRateLimiter['take']>): ReturnType<InMemoryRateLimiter['take']> {
    if (this.failing.has(args[0])) {
      throw new Error('valkey unavailable');
    }
    return super.take(...args);
  }
}

describe('Messaging contract (e2e, S9 B5/B6 and socket advisories)', () => {
  let app: INestApplication<App>;
  let baseUrl: string;
  const users = new FailingUsersRepository(randomInt(1_000_000, 1_000_000_000));
  const messaging = new GatedMessagingRepository(users);
  const limiter = new FailingRateLimiter();
  const open: Socket[] = [];

  async function newUser(): Promise<{ token: string; user: PublicUser }> {
    const user = await users.create({
      name: `msg${randomUUID().replaceAll('-', '').slice(0, 20)}`,
      passwordHash: 'unused',
      termsVersion: 'test',
    });
    const { token } = await app.get(SessionTokenService).issueToken(user);
    return { token, user };
  }

  function connect(token: string, headers: Record<string, string> = {}): Socket {
    const socket = connectSocket(baseUrl, token, headers);
    open.push(socket);
    return socket;
  }

  async function connectReady(token: string): Promise<Socket> {
    const socket = connect(token);
    await nextEvent(socket, 'ready');
    return socket;
  }

  /** Leaves over REST as a bearer client (no Origin needed). */
  async function leave(token: string, roomId: string): Promise<RoomSummary> {
    const res = await request(app.getHttpServer())
      .delete(`/api/rooms/${roomId}/members/me`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const room = await messaging.getRoomForMember(Number(res.body.memberIds[0]), roomId);
    expect(res.body).toEqual(room);
    return room;
  }

  /** `sender` posts to the room; `member` must get it, `former` must not. */
  async function expectOnlyMembersReceive(
    sender: string,
    room: RoomSummary,
    member: Socket,
    former: Socket,
  ): Promise<void> {
    const leaked = countEvents(former, 'message.new');
    const delivered = nextEvent(member, 'message.new');
    const { roomId: _roomId, ...body } = sendPayload(room.id, randomUUID(), { keyEpoch: room.keyEpoch });
    await request(app.getHttpServer())
      .post(`/api/rooms/${room.id}/messages`)
      .set('Authorization', `Bearer ${sender}`)
      .send(body)
      .expect(201);
    await delivered;
    await quietFor(300);
    expect(leaked()).toBe(0);
  }

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.AUTH_PASSWORD_LOG_N = '10';
    process.env.APP_ORIGINS = ALLOWED_ORIGIN;
    const { AppModule } = await import('../src/app.module.js');
    const moduleRef = await isolateThrottler(Test.createTestingModule({ imports: [AppModule] }))
      .overrideProvider(USERS_REPOSITORY)
      .useValue(users)
      .overrideProvider(MESSAGING_REPOSITORY)
      .useValue(messaging)
      .overrideProvider(RATE_LIMITER)
      .useValue(limiter)
      .compile();
    app = configureApp(moduleRef.createNestApplication<INestApplication<App>>({ ...APP_OPTIONS, logger: false }));
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  afterEach(() => {
    for (const socket of open.splice(0)) {
      socket.disconnect();
    }
  });

  afterAll(async () => {
    await app.close();
    delete process.env.AUTH_PASSWORD_LOG_N;
    delete process.env.APP_ORIGINS;
  });

  describe('B5: leaving while a membership lookup is in flight (legacy messaging.socket.membership-race.test.ts)', () => {
    it('connect: a member who left during the room listing is not subscribed to that room', async () => {
      const alice = await newUser();
      const bob = await newUser();
      const carol = await newUser();
      const room = await messaging.createRoom(alice.user.id, 'trio', [alice.user.id, bob.user.id, carol.user.id]);

      const hold = messaging.hold('listRoomsForUser', carol.user.id);
      const carolSocket = connect(carol.token);
      const ready = nextEvent<ReadyPayload>(carolSocket, 'ready');
      await hold.entered;
      const after = await leave(carol.token, room.id);
      hold.release();

      const welcomed = await ready;
      expect(welcomed.roomIds).toEqual([]);
      const serverSocket = app.get(MessagingGateway).server.sockets.sockets.get(carolSocket.id ?? '');
      expect(serverSocket).toBeDefined();
      expect(serverSocket?.rooms.has(`room:${room.id}`)).toBe(false);
      const bobSocket = await connectReady(bob.token);
      await expectOnlyMembersReceive(alice.token, after, bobSocket, carolSocket);
    });

    it('connect: a member who left while the second room listing was in flight is not subscribed again', async () => {
      const alice = await newUser();
      const bob = await newUser();
      const carol = await newUser();
      const room = await messaging.createRoom(alice.user.id, 'trio', [alice.user.id, bob.user.id, carol.user.id]);

      // The second listing reads the room, then waits: the leave commits and `onMembersChanged` removes
      // the (already registered) socket from the room before that stale listing returns.
      const hold = messaging.hold('listRoomsForUser', carol.user.id, 2);
      const carolSocket = connect(carol.token);
      const ready = nextEvent<ReadyPayload>(carolSocket, 'ready');
      await hold.entered;
      const after = await leave(carol.token, room.id);
      hold.release();

      const welcomed = await ready;
      expect(welcomed.roomIds).toEqual([]);
      const serverSocket = app.get(MessagingGateway).server.sockets.sockets.get(carolSocket.id ?? '');
      expect(serverSocket?.rooms.has(`room:${room.id}`)).toBe(false);
      const bobSocket = await connectReady(bob.token);
      await expectOnlyMembersReceive(alice.token, after, bobSocket, carolSocket);
    });

    it('connect: a room both listings return stays subscribed and is reported', async () => {
      const alice = await newUser();
      const carol = await newUser();
      const first = await messaging.createRoom(alice.user.id, 'one', [alice.user.id, carol.user.id]);

      const hold = messaging.hold('listRoomsForUser', carol.user.id, 2);
      const carolSocket = connect(carol.token);
      const ready = nextEvent<ReadyPayload>(carolSocket, 'ready');
      await hold.entered;
      const second = await messaging.createRoom(alice.user.id, 'two', [alice.user.id, carol.user.id]);
      hold.release();

      const welcomed = await ready;
      expect(welcomed.roomIds).toEqual([first.id]);
      const serverSocket = app.get(MessagingGateway).server.sockets.sockets.get(carolSocket.id ?? '');
      expect(serverSocket?.rooms.has(`room:${first.id}`)).toBe(true);
      // Created straight in the repository (no members-changed event): not subscribed until listed.
      expect(serverSocket?.rooms.has(`room:${second.id}`)).toBe(false);
    });

    it('room.subscribe: a member who left during the room lookup is not subscribed again', async () => {
      const alice = await newUser();
      const bob = await newUser();
      const carol = await newUser();
      const room = await messaging.createRoom(alice.user.id, 'trio', [alice.user.id, bob.user.id, carol.user.id]);
      const bobSocket = await connectReady(bob.token);
      const carolSocket = await connectReady(carol.token);

      const hold = messaging.hold('getRoomForMember', carol.user.id);
      const refused = nextError(carolSocket, 'forbidden');
      carolSocket.emit('room.subscribe', { roomId: room.id });
      await hold.entered;
      const after = await leave(carol.token, room.id);
      hold.release();

      expect(await refused).toEqual({ code: 'forbidden', message: 'You are not a member of this room', ref: room.id });
      await expectOnlyMembersReceive(alice.token, after, bobSocket, carolSocket);
    });

    it('room.subscribe still joins a current member (presence snapshot)', async () => {
      const alice = await newUser();
      const bob = await newUser();
      const room = await messaging.createRoom(alice.user.id, 'pair', [alice.user.id, bob.user.id]);
      const aliceSocket = await connectReady(alice.token);

      const snapshot = nextEvent<{ roomId: string }>(aliceSocket, 'presence.snapshot');
      aliceSocket.emit('room.subscribe', { roomId: room.id });
      expect(await snapshot).toMatchObject({ roomId: room.id });
    });
  });

  describe('B6: @Idempotent() is scoped per user', () => {
    it('two users may use the same Idempotency-Key, each gets their own message', async () => {
      const alice = await newUser();
      const bob = await newUser();
      const carol = await newUser();
      const aliceRoom = await messaging.createRoom(alice.user.id, 'a', [alice.user.id, carol.user.id]);
      const bobRoom = await messaging.createRoom(bob.user.id, 'b', [bob.user.id, carol.user.id]);
      const sharedKey = randomUUID();

      async function post(token: string, room: RoomSummary): Promise<request.Response> {
        const { roomId: _roomId, ...body } = sendPayload(room.id, randomUUID(), { keyEpoch: room.keyEpoch });
        return request(app.getHttpServer())
          .post(`/api/rooms/${room.id}/messages`)
          .set('Authorization', `Bearer ${token}`)
          .set('Idempotency-Key', sharedKey)
          .send(body);
      }

      const first = await post(alice.token, aliceRoom);
      const second = await post(bob.token, bobRoom);

      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      expect(second.body).toMatchObject({ duplicate: false, message: { roomId: bobRoom.id, senderId: bob.user.id } });
      expect(messaging.messagesOf(bobRoom.id)).toHaveLength(1);
    });

    it('a retry by the same user with the same key still replays the stored response', async () => {
      const alice = await newUser();
      const bob = await newUser();
      const room = await messaging.createRoom(alice.user.id, 'r', [alice.user.id, bob.user.id]);
      const key = randomUUID();
      const { roomId: _roomId, ...body } = sendPayload(room.id, randomUUID(), { keyEpoch: room.keyEpoch });
      const send = async (): Promise<request.Response> =>
        request(app.getHttpServer())
          .post(`/api/rooms/${room.id}/messages`)
          .set('Authorization', `Bearer ${alice.token}`)
          .set('Idempotency-Key', key)
          .send(body);

      const first = await send();
      const again = await send();
      expect(first.status).toBe(201);
      expect(again.status).toBe(201);
      expect(again.body).toEqual(first.body);
      expect(messaging.messagesOf(room.id)).toHaveLength(1);
    });
  });

  describe('socket advisories', () => {
    it('refuses a handshake whose Origin is only the request Host, not in APP_ORIGINS', async () => {
      const { token } = await newUser();
      const socket = connect(token, { origin: baseUrl });
      const ready = countEvents(socket, 'ready');
      const disconnected = nextEvent<string>(socket, 'disconnect');

      expect(await nextError(socket, 'forbidden')).toEqual({
        code: 'forbidden',
        message: 'Origin not allowed',
        ref: null,
      });
      expect(await disconnected).toBe('io server disconnect');
      expect(ready()).toBe(0);
    });

    it('accepts a handshake from an APP_ORIGINS origin', async () => {
      const { token, user } = await newUser();
      const socket = connect(token, { origin: ALLOWED_ORIGIN });
      expect(await nextEvent<ReadyPayload>(socket, 'ready')).toMatchObject({ userId: user.id });
    });

    it('disconnects a handshake whose user bucket fails (limiter outage), never ready', async () => {
      const { token, user } = await newUser();
      limiter.failing.add(`user:${String(user.id)}`);
      const socket = connect(token);
      const ready = countEvents(socket, 'ready');
      const disconnected = nextEvent<string>(socket, 'disconnect');

      expect(await nextError(socket, 'internal')).toEqual({
        code: 'internal',
        message: 'An unexpected error occurred',
        ref: null,
      });
      expect(await disconnected).toBe('io server disconnect');
      expect(ready()).toBe(0);
    });

    it('disconnects a handshake whose user lookup fails (database outage), never ready', async () => {
      const { token, user } = await newUser();
      users.failing.add(user.id);
      const socket = connect(token);
      const ready = countEvents(socket, 'ready');
      const disconnected = nextEvent<string>(socket, 'disconnect');

      expect(await nextError(socket, 'internal')).toMatchObject({ code: 'internal' });
      expect(await disconnected).toBe('io server disconnect');
      expect(ready()).toBe(0);
    });
  });
});
