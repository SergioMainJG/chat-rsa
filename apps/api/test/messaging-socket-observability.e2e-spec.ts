import type { PublicUser } from '@chat-rsa/contracts/auth';
import type { Socket } from 'socket.io-client';
import type { App } from 'supertest/types.js';

import { type INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomInt, randomUUID } from 'node:crypto';

import type { UserRow } from '../src/database/schema.js';

import { APP_OPTIONS, configureApp } from '../src/app.setup.js';
import { SessionTokenService } from '../src/auth/session-token.service.js';
import { USERS_REPOSITORY } from '../src/auth/users.repository.js';
import { InMemoryRateLimiter, RATE_LIMITER } from '../src/common/rate-limit/rate-limiter.js';
import { MESSAGING_REPOSITORY } from '../src/messaging/messaging.repository.js';
import { InMemoryMessagingRepository } from './support/in-memory-messaging.repository.js';
import { InMemoryUsersRepository } from './support/in-memory-users.repository.js';
import { isolateThrottler } from './support/isolated-throttler.js';
import { connectSocket, nextError, nextEvent, sendPayload } from './support/socket-client.js';

/** Throws for keys starting with a `failing` prefix and answers an empty bucket for `denied` keys. */
class ScriptedRateLimiter extends InMemoryRateLimiter {
  readonly denied = new Set<string>();
  readonly failing = new Set<string>();

  override async take(...args: Parameters<InMemoryRateLimiter['take']>): ReturnType<InMemoryRateLimiter['take']> {
    const [key] = args;
    if ([...this.failing].some((prefix) => key.startsWith(prefix))) {
      throw new Error('valkey unavailable');
    }
    if (this.denied.has(key)) {
      return { allowed: false, retryAfterSeconds: 30, state: { tokens: 0, updatedAt: Date.now() } };
    }
    return super.take(...args);
  }
}

/** Marks a user as looked up, so the revocation store can fail only after the socket is registered. */
class LookupTrackingUsersRepository extends InMemoryUsersRepository {
  readonly lookedUp = new Set<number>();

  override async findById(id: number): Promise<null | UserRow> {
    this.lookedUp.add(id);
    return super.findById(id);
  }
}

/** Collects the gateway's `Logger.error` lines (other contexts are ignored). */
function captureGatewayErrors(): () => string[] {
  const lines: string[] = [];
  vi.spyOn(Logger.prototype, 'error').mockImplementation(function (this: Logger, ...args: unknown[]) {
    if (Reflect.get(this, 'context') === 'MessagingGateway') {
      lines.push(args.map(String).join(' '));
    }
  });
  return () => [...lines];
}

/** Whether any captured line leaks one of `secrets`. */
function leaks(lines: readonly string[], secrets: readonly string[]): boolean {
  return lines.some((line) => secrets.some((secret) => line.includes(secret)));
}

describe('Socket.IO observability (e2e, S9 R21)', () => {
  let app: INestApplication<App>;
  let baseUrl: string;
  // Ids no earlier run used: user and frame buckets are keyed by user id.
  const users = new LookupTrackingUsersRepository(randomInt(1_000_000, 1_000_000_000));
  const messaging = new InMemoryMessagingRepository(users);
  const limiter = new ScriptedRateLimiter();
  const open: Socket[] = [];

  async function newUser(): Promise<{ token: string; user: PublicUser }> {
    const user = await users.create({
      name: `obs${randomUUID().replaceAll('-', '').slice(0, 20)}`,
      passwordHash: 'unused',
      termsVersion: 'test',
    });
    const { token } = await app.get(SessionTokenService).issueToken(user);
    return { token, user };
  }

  function connect(token: null | string): Socket {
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
    vi.restoreAllMocks();
    limiter.denied.clear();
    limiter.failing.clear();
    for (const socket of open.splice(0)) {
      socket.disconnect();
    }
  });

  afterAll(async () => {
    await app.close();
  });

  it('logs an ip: limiter failure that refuses the handshake with connect_error internal', async () => {
    const errors = captureGatewayErrors();
    const { token, user } = await newUser();
    limiter.failing.add('ip:');
    const socket = connect(token);

    const refused = await nextEvent<Error & { data?: { code?: string } }>(socket, 'connect_error');

    expect(refused.data?.code).toBe('internal');
    expect(errors()).toEqual(['connection refused: limiter failed: valkey unavailable']);
    expect(leaks(errors(), [token, user.name])).toBe(false);
  });

  it('logs a user: limiter failure that disconnects the handshake with internal', async () => {
    const errors = captureGatewayErrors();
    const { token, user } = await newUser();
    limiter.failing.add(`user:${String(user.id)}`);
    const socket = connect(token);
    const disconnected = nextEvent<string>(socket, 'disconnect');

    expect(await nextError(socket, 'internal')).toEqual({
      code: 'internal',
      message: 'An unexpected error occurred',
      ref: null,
    });
    expect(await disconnected).toBe('io server disconnect');
    expect(errors()).toEqual([`connection refused (user ${String(user.id)}): limiter failed: valkey unavailable`]);
    expect(leaks(errors(), [token, user.name])).toBe(false);
  });

  it('logs a revocation store failure that disconnects the handshake with internal', async () => {
    const errors = captureGatewayErrors();
    const { token, user } = await newUser();
    vi.spyOn(app.get(SessionTokenService), 'isRevoked').mockImplementation(async () => {
      if (users.lookedUp.has(user.id)) {
        throw new Error('store unreachable');
      }
      return false;
    });
    const socket = connect(token);
    const disconnected = nextEvent<string>(socket, 'disconnect');

    expect(await nextError(socket, 'internal')).toMatchObject({ message: 'An unexpected error occurred' });
    expect(await disconnected).toBe('io server disconnect');
    expect(errors()).toEqual([
      `connection refused (user ${String(user.id)}): revocation store failed: store unreachable`,
    ]);
    expect(leaks(errors(), [token, user.name])).toBe(false);
  });

  it('logs a database failure that disconnects the handshake with internal', async () => {
    const errors = captureGatewayErrors();
    const { token, user } = await newUser();
    vi.spyOn(messaging, 'listRoomsForUser').mockRejectedValue(new Error('connection terminated'));
    const socket = connect(token);
    const disconnected = nextEvent<string>(socket, 'disconnect');

    expect(await nextError(socket, 'internal')).toMatchObject({ message: 'An unexpected error occurred' });
    expect(await disconnected).toBe('io server disconnect');
    expect(errors()).toEqual([`connection refused (user ${String(user.id)}): database failed: connection terminated`]);
    expect(leaks(errors(), [token, user.name])).toBe(false);
  });

  it('logs a frame limiter failure answered with an internal error frame', async () => {
    const { token, user } = await newUser();
    const peer = await newUser();
    const room = await messaging.createRoom(user.id, 'limiter', [user.id, peer.user.id]);
    const socket = await connectReady(token);
    const errors = captureGatewayErrors();
    limiter.failing.add('frame:');
    const payload = sendPayload(room.id, randomUUID());

    socket.emit('message.send', payload);

    expect(await nextError(socket, 'internal')).toEqual({
      code: 'internal',
      message: 'An unexpected error occurred',
      ref: payload['idempotencyKey'],
    });
    expect(socket.connected).toBe(true);
    expect(errors()).toEqual([`message.send refused (user ${String(user.id)}): limiter failed: valkey unavailable`]);
    expect(leaks(errors(), [token, user.name, String(payload['ciphertext'])])).toBe(false);
  });

  it('logs a database failure on a frame answered with an internal error frame', async () => {
    const { token, user } = await newUser();
    const peer = await newUser();
    const room = await messaging.createRoom(user.id, 'database', [user.id, peer.user.id]);
    const socket = await connectReady(token);
    const errors = captureGatewayErrors();
    vi.spyOn(messaging, 'persistMessage').mockRejectedValue(new Error('connection terminated'));
    const payload = sendPayload(room.id, randomUUID());

    socket.emit('message.send', payload);

    expect(await nextError(socket, 'internal')).toEqual({
      code: 'internal',
      message: 'An unexpected error occurred',
      ref: payload['idempotencyKey'],
    });
    expect(errors()).toEqual([
      `message.send refused (user ${String(user.id)}): database failed: connection terminated`,
    ]);
    expect(leaks(errors(), [token, user.name, String(payload['ciphertext']), String(payload['signature'])])).toBe(
      false,
    );
  });

  it('does not log policy refusals (auth_failed, forbidden, validation, bad_frame, rate_limited) as errors', async () => {
    const errors = captureGatewayErrors();
    const unauthenticated = connect(null);
    expect(await nextError(unauthenticated, 'auth_failed')).toMatchObject({ message: 'Unauthorized' });

    const { token, user } = await newUser();
    const socket = await connectReady(token);
    const forbidden = nextError(socket, 'forbidden');
    socket.emit('typing', { active: true, roomId: randomUUID() });
    await forbidden;
    const invalid = nextError(socket, 'validation');
    socket.emit('room.subscribe', { roomId: 'not-a-uuid' });
    await invalid;
    const malformed = nextError(socket, 'bad_frame');
    socket.emit('typing', { roomId: 'x' });
    await malformed;
    limiter.denied.add(`frame:${String(user.id)}`);
    const limited = nextError(socket, 'rate_limited');
    socket.emit('typing', { active: true, roomId: randomUUID() });
    await limited;

    expect(errors()).toEqual([]);
  });
});
