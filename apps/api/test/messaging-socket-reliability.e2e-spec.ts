import type { PublicUser } from '@chat-rsa/contracts/auth';
import type { INestApplication } from '@nestjs/common';
import type { Socket } from 'socket.io-client';
import type { App } from 'supertest/types.js';

import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { randomInt, randomUUID } from 'node:crypto';

import type { UserRow } from '../src/database/schema.js';

import { configureApp } from '../src/app.setup.js';
import { SessionTokenService } from '../src/auth/session-token.service.js';
import { USERS_REPOSITORY } from '../src/auth/users.repository.js';
import { InMemoryRateLimiter, RATE_LIMITER } from '../src/common/rate-limit/rate-limiter.js';
import { MESSAGING_REPOSITORY } from '../src/messaging/messaging.repository.js';
import { InMemoryMessagingRepository } from './support/in-memory-messaging.repository.js';
import { InMemoryUsersRepository } from './support/in-memory-users.repository.js';
import { connectSocket, countEvents, nextEvent, quietFor } from './support/socket-client.js';

type Outcome = 'none' | 'ready' | `connect_error:${string}` | `error:${string}:${string}`;

/** Records every bucket key taken; answers an empty bucket for `denied` keys and throws while `failIp` is on. */
class ScriptedRateLimiter extends InMemoryRateLimiter {
  readonly denied = new Set<string>();
  failIp = false;
  readonly taken: string[] = [];

  override async take(...args: Parameters<InMemoryRateLimiter['take']>): ReturnType<InMemoryRateLimiter['take']> {
    const [key] = args;
    this.taken.push(key);
    if (this.failIp && key.startsWith('ip:')) {
      throw new Error('valkey unavailable');
    }
    if (this.denied.has(key)) {
      return { allowed: false, retryAfterSeconds: 30, state: { tokens: 0, updatedAt: Date.now() } };
    }
    return super.take(...args);
  }
}

/**
 * Marks a user as "looked up" once the handshake reaches `findById`, so the revocation store can change its answer
 * between the token check and the post-registration re-check (another instance signing the session out, or the store
 * failing, while this handshake is in flight).
 */
class LookupTrackingUsersRepository extends InMemoryUsersRepository {
  readonly lookedUp = new Set<number>();

  override async findById(id: number): Promise<null | UserRow> {
    this.lookedUp.add(id);
    return super.findById(id);
  }
}

/** The first of `ready`, an `error` frame or a `connect_error` the socket gets, without leaving timers behind. */
async function outcomeOf(socket: Socket, timeoutMs = 3000): Promise<Outcome> {
  return new Promise((resolve) => {
    let settle: (outcome: Outcome) => void = resolve;
    const onReady = (): void => {
      settle('ready');
    };
    const onError = (payload: { code: string; message: string }): void => {
      settle(`error:${payload.code}:${payload.message}`);
    };
    const onConnectError = (error: Error & { data?: { code?: string } }): void => {
      settle(`connect_error:${error.data?.code ?? error.message}`);
    };
    const timer = setTimeout(() => {
      settle('none');
    }, timeoutMs);
    settle = (outcome: Outcome): void => {
      clearTimeout(timer);
      socket.off('ready', onReady);
      socket.off('error', onError);
      socket.off('connect_error', onConnectError);
      resolve(outcome);
    };
    socket.on('ready', onReady);
    socket.on('error', onError);
    socket.on('connect_error', onConnectError);
  });
}

describe('Socket.IO reliability (e2e, S9 R4–R7, R9)', () => {
  let app: INestApplication<App>;
  let baseUrl: string;
  // Ids no earlier run used: user buckets are keyed by user id.
  const users = new LookupTrackingUsersRepository(randomInt(1_000_000, 1_000_000_000));
  const limiter = new ScriptedRateLimiter();
  const open: Socket[] = [];

  async function newUser(): Promise<{ token: string; user: PublicUser }> {
    const user = await users.create({
      name: `rel${randomUUID().replaceAll('-', '').slice(0, 20)}`,
      passwordHash: 'unused',
      termsVersion: 'test',
    });
    const { token } = await app.get(SessionTokenService).issueToken(user);
    return { token, user };
  }

  function connect(token: null | string, headers: Record<string, string> = {}): Socket {
    const socket = connectSocket(baseUrl, token, headers);
    open.push(socket);
    return socket;
  }

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    // No trusted proxy (the default): CF-Connecting-IP must never pick the bucket (R7).
    delete process.env.TRUSTED_PROXY_IPS;
    const { AppModule } = await import('../src/app.module.js');

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(USERS_REPOSITORY)
      .useValue(users)
      .overrideProvider(MESSAGING_REPOSITORY)
      .useValue(new InMemoryMessagingRepository(users))
      .overrideProvider(RATE_LIMITER)
      .useValue(limiter)
      .compile();

    app = configureApp(moduleRef.createNestApplication<INestApplication<App>>({ logger: false }));
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    limiter.denied.clear();
    limiter.failIp = false;
    for (const socket of open.splice(0)) {
      socket.disconnect();
    }
  });

  afterAll(async () => {
    await app.close();
  });

  it('R4: a handshake whose user:<id> bucket is empty is refused with rate_limited and never ready', async () => {
    const { token, user } = await newUser();
    limiter.denied.add(`user:${String(user.id)}`);
    const socket = connect(token);
    const disconnected = nextEvent<string>(socket, 'disconnect');

    expect(await outcomeOf(socket)).toBe('error:rate_limited:Too many requests');
    expect(await disconnected).toBe('io server disconnect');
  });

  it('R5: concurrent handshakes of one user over the cap give exactly SOCKET_MAX_PER_USER ready', async () => {
    const max = app.get(ConfigService).get<number>('SOCKET_MAX_PER_USER') ?? 5;
    const { token } = await newUser();

    // All started at once, so the cap holds only if nothing awaits between its check and the registration.
    const sockets = Array.from({ length: max + 3 }, () => connect(token));
    const outcomes = await Promise.all(sockets.map(async (socket) => outcomeOf(socket)));

    expect(outcomes.filter((outcome) => outcome === 'ready')).toHaveLength(max);
    expect(outcomes.filter((outcome) => outcome === 'error:rate_limited:Too many connections')).toHaveLength(3);
  });

  it('R6: a session revoked only in the revocation store during the handshake gets auth_failed, never ready', async () => {
    const { token, user } = await newUser();
    const tokens = app.get(SessionTokenService);
    // Not revoked while the token is checked; revoked (by another instance) once the user is looked up.
    vi.spyOn(tokens, 'isRevoked').mockImplementation(async () => users.lookedUp.has(user.id));
    const socket = connect(token);
    const readyCount = countEvents(socket, 'ready');
    const disconnected = nextEvent<string>(socket, 'disconnect');

    expect(await outcomeOf(socket)).toBe('error:auth_failed:Session revoked');
    expect(await disconnected).toBe('io server disconnect');
    await quietFor(100);
    expect(readyCount()).toBe(0);
  });

  it('R7: without a trusted proxy, CF-Connecting-IP never picks the handshake IP bucket', async () => {
    const spoofed = `203.0.${String(randomInt(0, 256))}.${String(randomInt(1, 255))}`;
    const before = limiter.taken.length;
    const socket = connect(null, { 'cf-connecting-ip': spoofed });
    // No token: the handshake is admitted by the IP bucket, then refused as unauthenticated.
    await outcomeOf(socket);

    const ipKeys = limiter.taken.slice(before).filter((key) => key.startsWith('ip:'));
    expect(ipKeys).toHaveLength(1);
    // The peer (loopback) pays, not the address the client claims.
    expect(ipKeys[0]).not.toBe(`ip:${spoofed}`);
    expect(ipKeys[0]).toContain('127.0.0.1');
  });

  it('R9: an ip: limiter failure refuses the handshake with connect_error internal', async () => {
    const { token } = await newUser();
    limiter.failIp = true;
    const socket = connect(token);

    expect(await outcomeOf(socket)).toBe('connect_error:internal');
  });

  it('R9: a revocation store failure after registration disconnects with internal, never ready', async () => {
    const { token, user } = await newUser();
    const tokens = app.get(SessionTokenService);
    vi.spyOn(tokens, 'isRevoked').mockImplementation(async () => {
      if (users.lookedUp.has(user.id)) {
        throw new Error('valkey unavailable');
      }
      return false;
    });
    const socket = connect(token);
    const readyCount = countEvents(socket, 'ready');
    const disconnected = nextEvent<string>(socket, 'disconnect');

    expect(await outcomeOf(socket)).toBe('error:internal:An unexpected error occurred');
    expect(await disconnected).toBe('io server disconnect');
    await quietFor(100);
    expect(readyCount()).toBe(0);
  });
});
