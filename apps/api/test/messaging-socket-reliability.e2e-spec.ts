import type { PublicUser } from '@chat-rsa/contracts/auth';
import type { Socket } from 'socket.io-client';
import type { App } from 'supertest/types.js';

import { type INestApplication, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { decodeJwt, SignJWT } from 'jose';
import { randomInt, randomUUID } from 'node:crypto';
import request from 'supertest';

import type { UserRow } from '../src/database/schema.js';

import { APP_OPTIONS, configureApp } from '../src/app.setup.js';
import { SessionTokenService } from '../src/auth/session-token.service.js';
import { USERS_REPOSITORY } from '../src/auth/users.repository.js';
import { InMemoryRateLimiter, RATE_LIMITER } from '../src/common/rate-limit/rate-limiter.js';
import { MESSAGING_REPOSITORY } from '../src/messaging/messaging.repository.js';
import { InMemoryMessagingRepository } from './support/in-memory-messaging.repository.js';
import { InMemoryUsersRepository } from './support/in-memory-users.repository.js';
import { isolateThrottler } from './support/isolated-throttler.js';
import { connectSocket, countEvents, nextError, nextEvent, quietFor } from './support/socket-client.js';

type Outcome = 'none' | 'ready' | `connect_error:${string}` | `error:${string}:${string}`;

/** Lifetime of a short session's first token; the clock is frozen while it is used (`shortSession`). */
const SHORT_SESSION_SECONDS = 2;
/** `MAX_TOKEN_LENGTH` of the gateway: the longest token an `auth.refresh` event may carry. */
const MAX_TOKEN_LENGTH = 4096;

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

/** The `exp` of `token` as `auth.refreshed` and `ready` announce it. */
function expiryOf(token: string): string {
  const { exp } = decodeJwt(token);
  return new Date((exp ?? 0) * 1000).toISOString();
}

/**
 * Moves the frozen clock (`shortSession`) past `token`'s expiry, then waits (real time) until the expiry timer
 * scheduled for it has fired: without a renewal it would find the session expired and end the socket.
 */
async function outliveFirstToken(token: string): Promise<void> {
  vi.setSystemTime(Date.parse(expiryOf(token)) + 500);
  await quietFor(SHORT_SESSION_SECONDS * 1000 + 500);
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

  /** A token of `user`'s session `sessionId` that expires `seconds` from now. */
  async function shortToken(user: PublicUser, sessionId: string, seconds: number): Promise<string> {
    const secret = new TextEncoder().encode(app.get(ConfigService).get<string>('JWT_SECRET') ?? '');
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ name: user.name, sid: sessionId, sst: now })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(String(user.id))
      .setIssuedAt(now)
      .setExpirationTime(now + seconds)
      .sign(secret);
  }

  /**
   * A ready socket of a session whose token expires `SHORT_SESSION_SECONDS` after issue. The clock (`Date` only, timers
   * stay real, shared with the in-process server) is frozen from the issue on, so however long the handshake and the
   * refresh take under load the token is still valid and the expiry timer is due exactly `SHORT_SESSION_SECONDS` after
   * it was scheduled; `outliveFirstToken` then moves the clock past that expiry.
   */
  async function shortSession(): Promise<{ sessionId: string; socket: Socket; token: string; user: PublicUser }> {
    const { user } = await newUser();
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    const sessionId = randomUUID();
    const token = await shortToken(user, sessionId, SHORT_SESSION_SECONDS);
    const socket = connect(token);
    await nextEvent(socket, 'ready');
    return { sessionId, socket, token, user };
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

    const moduleRef = await isolateThrottler(Test.createTestingModule({ imports: [AppModule] }))
      .overrideProvider(USERS_REPOSITORY)
      .useValue(users)
      .overrideProvider(MESSAGING_REPOSITORY)
      .useValue(new InMemoryMessagingRepository(users))
      .overrideProvider(RATE_LIMITER)
      .useValue(limiter)
      .compile();

    app = configureApp(moduleRef.createNestApplication<INestApplication<App>>({ ...APP_OPTIONS, logger: false }));
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  afterEach(() => {
    vi.useRealTimers();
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

  describe('session refresh on sockets (legacy renewSession and auth.refresh, owner decision A)', () => {
    it('an HTTP refresh pushes auth.refreshed with the new expiry, and the socket outlives the old one', async () => {
      const { socket, token } = await shortSession();
      const pushed = nextEvent<{ expiresAt: string }>(socket, 'auth.refreshed');

      const res = await request(app.getHttpServer())
        .post('/api/auth/refresh')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      const cookies: unknown = res.headers['set-cookie'];
      const session = (Array.isArray(cookies) ? cookies.map(String) : []).find((c) =>
        c.startsWith('chat_rsa_session='),
      );
      const renewed = (session ?? '').split(';')[0]?.slice('chat_rsa_session='.length) ?? '';

      expect(await pushed).toEqual({ expiresAt: expiryOf(renewed) });
      const errors = countEvents(socket, 'error');
      // Past the first token's expiry: the old timer would have ended the socket by now.
      await outliveFirstToken(token);
      expect(errors()).toBe(0);
      expect(socket.connected).toBe(true);
    });

    it("an HTTP refresh of one session pushes nothing to the same user's socket on another session", async () => {
      const { token, user } = await newUser();
      const other = await app.get(SessionTokenService).issueToken(user);
      expect(decodeJwt(other.token)['sid']).not.toBe(decodeJwt(token)['sid']);
      const socketA = connect(token);
      const socketB = connect(other.token);
      await Promise.all([nextEvent(socketA, 'ready'), nextEvent(socketB, 'ready')]);
      const pushedA = nextEvent(socketA, 'auth.refreshed');
      const pushedB = countEvents(socketB, 'auth.refreshed');

      await request(app.getHttpServer()).post('/api/auth/refresh').set('Authorization', `Bearer ${token}`).expect(200);

      await pushedA;
      await quietFor(300);
      expect(pushedB()).toBe(0);
      expect(socketB.connected).toBe(true);
    });

    it('an auth.refresh event with a fresh token of the session answers auth.refreshed and moves the expiry', async () => {
      const { sessionId, socket, token, user } = await shortSession();
      const fresh = await app.get(SessionTokenService).issueToken(user, {
        sessionId,
        sessionStartedAt: Math.floor(Date.now() / 1000),
      });
      const answered = nextEvent<{ expiresAt: string }>(socket, 'auth.refreshed');

      socket.emit('auth.refresh', { token: fresh.token });

      expect(await answered).toEqual({ expiresAt: expiryOf(fresh.token) });
      const errors = countEvents(socket, 'error');
      // Past the first token's expiry: the old timer would have ended the socket by now.
      await outliveFirstToken(token);
      expect(errors()).toBe(0);
      expect(socket.connected).toBe(true);
    });

    it.each([
      ['a token of another session', 'other'],
      ['a revoked token of the session', 'revoked'],
      ['a valid token of another user with the same session id', 'foreign-user'],
      ['no token', 'missing'],
      ['an empty token', 'empty'],
      ['a non-string token', 'number'],
      [`a token longer than ${String(MAX_TOKEN_LENGTH)} characters`, 'too-long'],
      ['no payload at all (legacy frame without a token)', 'no-payload'],
    ] as const)('an auth.refresh event with %s gets auth_failed and a disconnect', async (_label, kind) => {
      const { token, user } = await newUser();
      const sessionId = String(decodeJwt(token)['sid']);
      const socket = connect(token);
      await nextEvent(socket, 'ready');
      const tokens = app.get(SessionTokenService);
      const sameSession = { sessionId, sessionStartedAt: Math.floor(Date.now() / 1000) };
      // The event's payload for each case; 'no-payload' emits the event with no argument at all.
      const payloads: Record<typeof kind, () => Promise<Record<string, unknown>>> = {
        empty: async () => ({ token: '' }),
        'foreign-user': async () => {
          const stranger = await newUser();
          const foreign = await tokens.issueToken(stranger.user, sameSession);
          expect(await tokens.verifyToken(foreign.token)).toMatchObject({ sessionId, userId: stranger.user.id });
          return { token: foreign.token };
        },
        missing: async () => ({}),
        'no-payload': async () => ({}),
        number: async () => ({ token: 12_345 }),
        other: async () => {
          const other = await tokens.issueToken(user);
          return { token: other.token };
        },
        revoked: async () => {
          const fresh = await tokens.issueToken(user, sameSession);
          // Revoked in the store only (another instance signed it out): this socket was not told.
          await tokens.revoke(sessionId);
          return { token: fresh.token };
        },
        'too-long': async () => ({ token: 'a'.repeat(MAX_TOKEN_LENGTH + 1) }),
      };
      const payload = await payloads[kind]();
      const refreshed = countEvents(socket, 'auth.refreshed');
      const refused = nextError(socket, 'auth_failed');
      const disconnected = nextEvent<string>(socket, 'disconnect');

      if (kind === 'no-payload') {
        socket.emit('auth.refresh');
      } else {
        socket.emit('auth.refresh', payload);
      }

      expect(await refused).toEqual({ code: 'auth_failed', message: 'Token refresh rejected', ref: null });
      expect(await disconnected).toBe('io server disconnect');
      expect(refreshed()).toBe(0);
    });

    it('an auth.refresh event spends the frame bucket: with frame:<userId> empty it is rate_limited and disconnected', async () => {
      const { token, user } = await newUser();
      const sessionId = String(decodeJwt(token)['sid']);
      const socket = connect(token);
      await nextEvent(socket, 'ready');
      const fresh = await app
        .get(SessionTokenService)
        .issueToken(user, { sessionId, sessionStartedAt: Math.floor(Date.now() / 1000) });
      const frameKey = `frame:${String(user.id)}`;
      limiter.denied.add(frameKey);
      const before = limiter.taken.length;
      const refreshed = countEvents(socket, 'auth.refreshed');
      const refused = nextError(socket, 'rate_limited');
      const disconnected = nextEvent<string>(socket, 'disconnect');

      socket.emit('auth.refresh', { token: fresh.token });

      expect(await refused).toEqual({ code: 'rate_limited', message: 'Too many requests', ref: null });
      expect(await disconnected).toBe('io server disconnect');
      expect(limiter.taken.slice(before)).toEqual([frameKey]);
      expect(refreshed()).toBe(0);
    });

    it('an auth.refresh whose token check fails (revocation store down) gets internal, is logged and disconnected', async () => {
      const { token, user } = await newUser();
      const sessionId = String(decodeJwt(token)['sid']);
      const socket = connect(token);
      await nextEvent(socket, 'ready');
      const tokens = app.get(SessionTokenService);
      const fresh = await tokens.issueToken(user, { sessionId, sessionStartedAt: Math.floor(Date.now() / 1000) });
      vi.spyOn(tokens, 'verifyToken').mockRejectedValue(new Error('store unreachable'));
      const errors = captureGatewayErrors();
      const refreshed = countEvents(socket, 'auth.refreshed');
      const refused = nextError(socket, 'internal');
      const disconnected = nextEvent<string>(socket, 'disconnect');

      socket.emit('auth.refresh', { token: fresh.token });

      expect(await refused).toEqual({ code: 'internal', message: 'An unexpected error occurred', ref: null });
      expect(await disconnected).toBe('io server disconnect');
      expect(refreshed()).toBe(0);
      expect(errors()).toEqual([
        `auth.refresh refused (user ${String(user.id)}): revocation store failed: store unreachable`,
      ]);
      expect(errors().some((line) => line.includes(fresh.token) || line.includes(user.name))).toBe(false);
    });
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
