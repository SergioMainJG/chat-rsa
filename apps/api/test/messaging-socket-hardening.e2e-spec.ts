import type { PublicUser } from '@chat-rsa/contracts/auth';
import type { MessageView } from '@chat-rsa/contracts/messaging';
import type { INestApplication } from '@nestjs/common';
import type { Socket } from 'socket.io-client';
import type { App } from 'supertest/types.js';

import { OutboxRelay, OutboxStorage } from '@nestjs/outbox';
import { Test } from '@nestjs/testing';
import { randomInt, randomUUID } from 'node:crypto';
import request from 'supertest';

import type { UserRow } from '../src/database/schema.js';

import { APP_OPTIONS, configureApp } from '../src/app.setup.js';
import { SessionTokenService } from '../src/auth/session-token.service.js';
import { USERS_REPOSITORY } from '../src/auth/users.repository.js';
import { MESSAGING_REPOSITORY } from '../src/messaging/messaging.repository.js';
import { createGate, type Gate } from './support/gate.js';
import { InMemoryMessagingRepository } from './support/in-memory-messaging.repository.js';
import { InMemoryUsersRepository } from './support/in-memory-users.repository.js';
import { isolateThrottler } from './support/isolated-throttler.js';
import { connectSocket, countEvents, nextError, nextEvent, quietFor, sendPayload } from './support/socket-client.js';

/** The default `APP_ORIGINS` entry for `PORT` 3000: cookie-authenticated unsafe requests need it (S9 B8). */
const ORIGIN = 'http://localhost:3000';

/** Holds `findById` for one user on a gate, to stop a handshake between its token check and its registration. */
class GatedUsersRepository extends InMemoryUsersRepository {
  private held: null | { readonly entered: Gate; readonly gate: Gate; readonly userId: number } = null;

  override async findById(id: number): Promise<null | UserRow> {
    const { held } = this;
    if (held?.userId === id) {
      held.entered.release();
      await held.gate.promise;
    }
    return super.findById(id);
  }

  hold(userId: number): { readonly entered: Promise<void>; readonly release: () => void } {
    const held = { entered: createGate(), gate: createGate(), userId };
    this.held = held;
    return {
      entered: held.entered.promise,
      release: () => {
        this.held = null;
        held.gate.release();
      },
    };
  }
}

describe('Socket.IO hardening (e2e, S9 A1/B3/B4)', () => {
  let app: INestApplication<App>;
  let baseUrl: string;
  // Ids no earlier run used: frame and handshake buckets are keyed by user id and may live in Valkey.
  const users = new GatedUsersRepository(randomInt(1_000_000, 1_000_000_000));
  const messaging = new InMemoryMessagingRepository(users);
  const open: Socket[] = [];

  async function newUser(): Promise<{ token: string; user: PublicUser }> {
    const user = await users.create({
      name: `hard${randomUUID().replaceAll('-', '')}`,
      passwordHash: 'unused',
      termsVersion: 'test',
    });
    const { token } = await app.get(SessionTokenService).issueToken(user);
    return { token, user };
  }

  function connect(token: string): Socket {
    const socket = connectSocket(baseUrl, token);
    open.push(socket);
    return socket;
  }

  async function connectReady(token: string): Promise<Socket> {
    const socket = connect(token);
    await nextEvent(socket, 'ready');
    return socket;
  }

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.AUTH_PASSWORD_LOG_N = '10';
    // A frame bucket of 10 that practically never refills, so only the bucket's key decides (B4) and a
    // malformed frame (R12, 10 tokens) empties it exactly.
    process.env.RATE_LIMIT_FRAME_CAPACITY = '10';
    process.env.RATE_LIMIT_FRAME_REFILL = '0.001';
    const { AppModule } = await import('../src/app.module.js');

    const moduleRef = await isolateThrottler(Test.createTestingModule({ imports: [AppModule] }))
      .overrideProvider(USERS_REPOSITORY)
      .useValue(users)
      .overrideProvider(MESSAGING_REPOSITORY)
      .useValue(messaging)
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
    delete process.env.RATE_LIMIT_FRAME_CAPACITY;
    delete process.env.RATE_LIMIT_FRAME_REFILL;
  });

  it('B3: a socket whose session is signed out while its handshake looks up the user is disconnected, never ready', async () => {
    const { token, user } = await newUser();
    const hold = users.hold(user.id);
    const socket = connect(token);
    const readyCount = countEvents(socket, 'ready');
    const refused = nextError(socket, 'auth_failed');
    const disconnected = nextEvent<string>(socket, 'disconnect');

    await hold.entered;
    await request(app.getHttpServer())
      .post('/api/auth/sign-out')
      .set('Cookie', `chat_rsa_session=${token}`)
      .set('Origin', ORIGIN)
      .expect(204);
    hold.release();

    expect(await refused).toMatchObject({ code: 'auth_failed' });
    expect(await disconnected).toBe('io server disconnect');
    expect(readyCount()).toBe(0);
  });

  it('B4: a user may hold 5 sockets; the 6th is refused and the first 5 stay connected', async () => {
    const { token } = await newUser();
    const first = await Promise.all(Array.from({ length: 5 }, async () => connectReady(token)));

    const sixth = connect(token);
    const readyCount = countEvents(sixth, 'ready');
    const refused = nextError(sixth, 'rate_limited');
    const disconnected = nextEvent<string>(sixth, 'disconnect');

    expect(await refused).toEqual({ code: 'rate_limited', message: 'Too many connections', ref: null });
    expect(await disconnected).toBe('io server disconnect');
    expect(readyCount()).toBe(0);
    expect(first.every((socket) => socket.connected)).toBe(true);
  });

  it('B4: the frame bucket belongs to the user, so reconnecting does not refill it', async () => {
    const { token, user } = await newUser();
    const peer = await newUser();
    const room = await messaging.createRoom(user.id, 'frames', [user.id, peer.user.id]);

    const first = await connectReady(token);
    const limited = nextError(first, 'rate_limited');
    // More than either bucket holds (the legacy per-socket burst was 30).
    for (let i = 0; i < 31; i += 1) {
      first.emit('typing', { active: true, roomId: room.id });
    }
    await limited;
    first.disconnect();

    const second = await connectReady(token);
    const stillLimited = nextError(second, 'rate_limited');
    second.emit('typing', { active: true, roomId: room.id });
    expect(await stillLimited).toMatchObject({ code: 'rate_limited', ref: room.id });
  });

  it('R8: a socket past its frame bucket gets rate_limited and is disconnected by the server (legacy 1008)', async () => {
    const { token, user } = await newUser();
    const peer = await newUser();
    const room = await messaging.createRoom(user.id, 'flood', [user.id, peer.user.id]);
    const socket = await connectReady(token);
    const limited = nextError(socket, 'rate_limited');
    const disconnected = nextEvent<string>(socket, 'disconnect');

    // The bucket holds 10; the 11th frame finds it empty.
    for (let i = 0; i < 11; i += 1) {
      socket.emit('typing', { active: true, roomId: room.id });
    }

    // Same code and message as before: the web client reconnects after `io server disconnect`, but
    // would stop for good on `auth_failed`.
    expect(await limited).toEqual({ code: 'rate_limited', message: 'Too many requests', ref: room.id });
    expect(await disconnected).toBe('io server disconnect');
  });

  it('R12: a well-formed frame costs one token, so ten pass before the bucket is empty', async () => {
    const { token, user } = await newUser();
    const peer = await newUser();
    const room = await messaging.createRoom(user.id, 'single', [user.id, peer.user.id]);
    const socket = await connectReady(token);
    const errors = countEvents(socket, 'error');
    let snapshots = 0;
    const tenSnapshots = new Promise<void>((resolve) => {
      socket.on('presence.snapshot', () => {
        snapshots += 1;
        if (snapshots === 10) {
          resolve();
        }
      });
    });

    for (let i = 0; i < 10; i += 1) {
      socket.emit('room.subscribe', { roomId: room.id });
    }
    await tenSnapshots;
    expect(errors()).toBe(0);

    const limited = nextError(socket, 'rate_limited');
    socket.emit('room.subscribe', { roomId: room.id });
    expect(await limited).toEqual({ code: 'rate_limited', message: 'Too many requests', ref: room.id });
  });

  it('R12: a well-formed frame with an invalid value still answers validation, not bad_frame', async () => {
    const { token } = await newUser();
    const socket = await connectReady(token);
    const invalid = nextError(socket, 'validation');
    const badFrames = countEvents(socket, 'error');

    socket.emit('room.subscribe', { roomId: 'not-a-uuid' });

    expect(await invalid).toEqual({ code: 'validation', message: 'Invalid roomId', ref: 'not-a-uuid' });
    await quietFor(100);
    expect(badFrames()).toBe(1);
  });

  // Every frame names the test's real room (S9 R29), so "stores nothing" is about a room that could
  // have stored it.
  it.each([
    ['message.send', 'not an object', () => 'not an object'],
    ['message.send', 'without its ciphertext fields', (roomId: string) => ({ idempotencyKey: randomUUID(), roomId })],
    [
      'message.send',
      'with an extra field',
      (roomId: string) => sendPayload(roomId, randomUUID(), { type: 'message.send' }),
    ],
    [
      'message.send',
      'with a string chainIndex',
      (roomId: string) => sendPayload(roomId, randomUUID(), { chainIndex: '0' }),
    ],
    ['typing', 'with a string active', (roomId: string) => ({ active: 'yes', roomId })],
    ['receipt', 'with an unknown kind', (roomId: string) => ({ kind: 'seen', messageId: randomUUID(), roomId })],
    ['room.subscribe', 'as an array', (roomId: string) => [roomId]],
    ['room.subscribe', 'with an extra field', (roomId: string) => ({ extra: true, roomId })],
    ['auth.refresh', 'with an extra field', () => ({ token: 't', type: 'auth.refresh' })],
    ['auth.refresh', 'null', () => null],
  ] as const)(
    'R12: a malformed %s frame (%s) answers bad_frame and stores nothing',
    async (event, _shape, payloadFor) => {
      const { token, user } = await newUser();
      const peer = await newUser();
      const room = await messaging.createRoom(user.id, 'malformed', [user.id, peer.user.id]);
      const socket = await connectReady(token);
      const acks = countEvents(socket, 'message.ack');
      const refreshed = countEvents(socket, 'auth.refreshed');
      const bad = nextError(socket, 'bad_frame');

      socket.emit(event, payloadFor(room.id));

      expect(await bad).toEqual({
        code: 'bad_frame',
        message: 'Expected a JSON object with a known type and fields',
        ref: null,
      });
      await quietFor(100);
      expect(socket.connected).toBe(true);
      expect(acks()).toBe(0);
      expect(refreshed()).toBe(0);
      expect(messaging.messagesOf(room.id)).toEqual([]);
    },
  );

  it('R12: a malformed frame costs 10 tokens, so the next well-formed frame is refused like R8', async () => {
    const { token, user } = await newUser();
    const peer = await newUser();
    const room = await messaging.createRoom(user.id, 'costly', [user.id, peer.user.id]);
    const socket = await connectReady(token);
    const bad = nextError(socket, 'bad_frame');

    // The bucket holds 10: the malformed frame is answered (it costs no more than 10) ...
    socket.emit('typing', { active: 'yes', roomId: room.id });
    expect(await bad).toMatchObject({ code: 'bad_frame' });

    // ... and leaves nothing (it costs no less than 10).
    const limited = nextError(socket, 'rate_limited');
    const disconnected = nextEvent<string>(socket, 'disconnect');
    socket.emit('typing', { active: true, roomId: room.id });
    expect(await limited).toEqual({ code: 'rate_limited', message: 'Too many requests', ref: room.id });
    expect(await disconnected).toBe('io server disconnect');
  });

  it('R12: a malformed frame that finds fewer than 10 tokens is refused like R8', async () => {
    const { token, user } = await newUser();
    const peer = await newUser();
    const room = await messaging.createRoom(user.id, 'short', [user.id, peer.user.id]);
    const socket = await connectReady(token);
    const snapshot = nextEvent(socket, 'presence.snapshot');
    socket.emit('room.subscribe', { roomId: room.id });
    await snapshot;
    const badFrames = countEvents(socket, 'error');
    const limited = nextError(socket, 'rate_limited');
    const disconnected = nextEvent<string>(socket, 'disconnect');

    // 9 tokens left: too few for a malformed frame.
    socket.emit('typing', { active: 'yes', roomId: room.id });

    expect(await limited).toEqual({ code: 'rate_limited', message: 'Too many requests', ref: null });
    expect(await disconnected).toBe('io server disconnect');
    expect(badFrames()).toBe(1);
  });

  it.each([
    ['bogus', [{}]],
    ['bogus', []],
    ['message.new', [{ message: {} }]],
    ['ready', [{ roomIds: [], userId: 1 }]],
  ] as const)('R28: an unknown %s event (%j) answers bad_frame like a malformed frame', async (event, args) => {
    const { token } = await newUser();
    const socket = await connectReady(token);
    const bad = nextError(socket, 'bad_frame');

    socket.emit(event, ...args);

    expect(await bad).toEqual({
      code: 'bad_frame',
      message: 'Expected a JSON object with a known type and fields',
      ref: null,
    });
    await quietFor(100);
    expect(socket.connected).toBe(true);
  });

  it('R28: an unknown event costs 10 tokens, so the next well-formed frame is refused like R8', async () => {
    const { token, user } = await newUser();
    const peer = await newUser();
    const room = await messaging.createRoom(user.id, 'unknown', [user.id, peer.user.id]);
    const socket = await connectReady(token);
    const bad = nextError(socket, 'bad_frame');

    // The bucket holds 10: the unknown event is answered (it costs no more than 10) ...
    socket.emit('bogus', {});
    expect(await bad).toMatchObject({ code: 'bad_frame' });

    // ... and leaves nothing (it costs no less than 10).
    const limited = nextError(socket, 'rate_limited');
    const disconnected = nextEvent<string>(socket, 'disconnect');
    socket.emit('typing', { active: true, roomId: room.id });
    expect(await limited).toEqual({ code: 'rate_limited', message: 'Too many requests', ref: room.id });
    expect(await disconnected).toBe('io server disconnect');
  });

  it('R28: an unknown event that finds fewer than 10 tokens is refused like R8', async () => {
    const { token, user } = await newUser();
    const peer = await newUser();
    const room = await messaging.createRoom(user.id, 'unknown-short', [user.id, peer.user.id]);
    const socket = await connectReady(token);
    const snapshot = nextEvent(socket, 'presence.snapshot');
    socket.emit('room.subscribe', { roomId: room.id });
    await snapshot;
    const errors = countEvents(socket, 'error');
    const limited = nextError(socket, 'rate_limited');
    const disconnected = nextEvent<string>(socket, 'disconnect');

    // 9 tokens left: too few for an unknown event.
    socket.emit('bogus', {});

    expect(await limited).toEqual({ code: 'rate_limited', message: 'Too many requests', ref: null });
    expect(await disconnected).toBe('io server disconnect');
    expect(errors()).toBe(1);
  });

  it('B4: a frame over 128 KiB closes the connection and stores nothing', async () => {
    const { token, user } = await newUser();
    const peer = await newUser();
    const room = await messaging.createRoom(user.id, 'big', [user.id, peer.user.id]);
    const socket = await connectReady(token);
    const disconnected = nextEvent<string>(socket, 'disconnect');
    const acks = countEvents(socket, 'message.ack');

    socket.emit('message.send', sendPayload(room.id, randomUUID(), { ciphertext: 'A'.repeat(200 * 1024) }));

    expect(await disconnected).toBe('transport close');
    expect(acks()).toBe(0);
    expect(messaging.messagesOf(room.id)).toEqual([]);
  });

  it('A1: message.new reaches the other members through the outbox relay, not a direct emit', async () => {
    const alice = await newUser();
    const bob = await newUser();
    const room = await messaging.createRoom(alice.user.id, 'relay', [alice.user.id, bob.user.id]);
    const aliceSocket = await connectReady(alice.token);
    const bobSocket = await connectReady(bob.token);
    const bobMessages = countEvents(bobSocket, 'message.new');
    const aliceMessages = countEvents(aliceSocket, 'message.new');

    // With the relay stopped, the message is stored and acknowledged, but nobody is told yet.
    const relay = app.get(OutboxRelay);
    await relay.stop();
    const idempotencyKey = randomUUID();
    const ack = nextEvent<{ duplicate: boolean; message: MessageView }>(aliceSocket, 'message.ack');
    aliceSocket.emit('message.send', sendPayload(room.id, idempotencyKey));
    const acked = await ack;
    expect(acked.duplicate).toBe(false);
    await quietFor(300);
    expect(bobMessages()).toBe(0);

    const stats = await relay.stats();
    expect(stats.pending).toBe(1);

    // The running relay reads the outbox entry and delivers it.
    const delivered = nextEvent<{ message: MessageView }>(bobSocket, 'message.new');
    relay.start();
    const fanOut = await delivered;
    expect(fanOut.message).toEqual(acked.message);

    // The sender's own socket got the ack, not a second copy.
    await quietFor(200);
    expect(aliceMessages()).toBe(0);
    expect(bobMessages()).toBe(1);

    // A resend returns the stored original and enqueues nothing.
    const adds = vi.spyOn(app.get(OutboxStorage).messages, 'add');
    const dupAck = nextEvent<{ duplicate: boolean; message: MessageView }>(aliceSocket, 'message.ack');
    aliceSocket.emit('message.send', sendPayload(room.id, idempotencyKey));
    expect(await dupAck).toMatchObject({ duplicate: true, message: acked.message });
    expect(adds).not.toHaveBeenCalled();
    adds.mockRestore();
  });
});
