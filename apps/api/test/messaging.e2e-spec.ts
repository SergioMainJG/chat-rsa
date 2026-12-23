import type { PublicUser } from '@chat-rsa/contracts/auth';
import type { MessageView } from '@chat-rsa/contracts/messaging';
import type { App } from 'supertest/types.js';

import {
  type ClientToServerEvents,
  type ReadyPayload,
  type ServerToClientEvents,
  SOCKET_IO_PATH,
} from '@chat-rsa/contracts/messaging-socket';
import { ConflictException, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomBytes, randomUUID } from 'node:crypto';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';

import type { UserRow } from '../src/database/schema.js';

import { APP_OPTIONS, configureApp } from '../src/app.setup.js';
import { type CreateUserInput, USERS_REPOSITORY, type UsersRepository } from '../src/auth/users.repository.js';
import { MESSAGING_REPOSITORY } from '../src/messaging/messaging.repository.js';
import { InMemoryMessagingRepository } from './support/in-memory-messaging.repository.js';
import { isolateThrottler } from './support/isolated-throttler.js';

class InMemoryUsersRepository implements UsersRepository {
  private nextId = 1;
  private readonly rows = new Map<number, UserRow>();

  async create(input: CreateUserInput): Promise<PublicUser> {
    for (const row of this.rows.values()) {
      if (row.name === input.name) {
        throw new ConflictException('User already exists');
      }
    }
    const id = this.nextId;
    this.nextId += 1;
    this.rows.set(id, {
      id,
      name: input.name,
      password: input.passwordHash,
      termsAcceptedAt: new Date(),
      termsVersion: input.termsVersion,
    });
    return { id, name: input.name };
  }

  async findById(id: number): Promise<null | UserRow> {
    return this.rows.get(id) ?? null;
  }

  async findByName(name: string): Promise<null | UserRow> {
    for (const row of this.rows.values()) {
      if (row.name === name) {
        return row;
      }
    }
    return null;
  }

  async updatePasswordHash(id: number, passwordHash: string): Promise<void> {
    const row = this.rows.get(id);
    if (row) {
      this.rows.set(id, { ...row, password: passwordHash });
    }
  }
}

/** The default `APP_ORIGINS` entry for `PORT` 3000: cookie-authenticated unsafe requests need it (S9 B8). */
const ORIGIN = 'http://localhost:3000';
const STRONG_PASSWORD = 'C0rrect-H0rse-Battery-Staple!99';

function b64(bytes: number): string {
  return randomBytes(bytes).toString('base64');
}

function getCookie(headers: Record<string, unknown>, name: string): string {
  const raw = headers['set-cookie'];
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string') {
    list = [raw];
  }
  const match = list.find((entry) => typeof entry === 'string' && entry.startsWith(`${name}=`));
  return typeof match === 'string' ? (match.split(';')[0] ?? '') : '';
}

describe('Messaging REST + Socket.IO Gateway (e2e)', () => {
  let app: INestApplication<App>;
  let baseUrl: string;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.AUTH_PASSWORD_LOG_N = '10';
    const { AppModule } = await import('../src/app.module.js');

    const usersRepo = new InMemoryUsersRepository();
    const messagingRepo = new InMemoryMessagingRepository(usersRepo);

    const moduleRef = await isolateThrottler(Test.createTestingModule({ imports: [AppModule] }))
      .overrideProvider(USERS_REPOSITORY)
      .useValue(usersRepo)
      .overrideProvider(MESSAGING_REPOSITORY)
      .useValue(messagingRepo)
      .compile();

    app = configureApp(moduleRef.createNestApplication<INestApplication<App>>({ ...APP_OPTIONS, logger: false }));
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  afterAll(async () => {
    await app.close();
    delete process.env.AUTH_PASSWORD_LOG_N;
  });

  it('publishes keys, creates rooms, exchanges envelopes, and delivers real-time Socket.IO messages', async () => {
    const aliceSignUp = await request(app.getHttpServer())
      .post('/api/auth/sign-up')
      .send({ acceptedTerms: true, name: 'alice', password: STRONG_PASSWORD })
      .expect(201);
    const bobSignUp = await request(app.getHttpServer())
      .post('/api/auth/sign-up')
      .send({ acceptedTerms: true, name: 'bob', password: STRONG_PASSWORD })
      .expect(201);

    const aliceCookie = getCookie(aliceSignUp.headers, 'chat_rsa_session');
    const bobCookie = getCookie(bobSignUp.headers, 'chat_rsa_session');
    const aliceId: number = aliceSignUp.body.user.id;
    const bobId: number = bobSignUp.body.user.id;

    // Publish identity keys
    await request(app.getHttpServer())
      .put('/api/keys/identity')
      .set('Cookie', aliceCookie)
      .set('Origin', ORIGIN)
      .send({ publicKey: b64(32), signingPublicKey: b64(32) })
      .expect(200);

    // Create room
    const roomRes = await request(app.getHttpServer())
      .post('/api/rooms')
      .set('Cookie', aliceCookie)
      .set('Origin', ORIGIN)
      .send({ memberIds: [bobId], name: 'General' })
      .expect(201);
    const roomId: string = roomRes.body.id;
    expect(roomRes.body.memberIds).toEqual([aliceId, bobId]);

    // Upload & fetch sender-key envelopes
    await request(app.getHttpServer())
      .post(`/api/rooms/${roomId}/sender-keys`)
      .set('Cookie', aliceCookie)
      .set('Origin', ORIGIN)
      .send({
        envelopes: [
          {
            authTag: b64(16),
            ciphertext: b64(48),
            ephemeralPublicKey: b64(32),
            iv: b64(12),
            recipientId: bobId,
            signature: b64(64),
          },
        ],
        keyEpoch: 1,
      })
      .expect(201);

    const bobEnvelopes = await request(app.getHttpServer())
      .get(`/api/rooms/${roomId}/sender-keys`)
      .set('Cookie', bobCookie)
      .expect(200);
    expect(bobEnvelopes.body).toHaveLength(1);

    // Connect both clients over Socket.IO
    const aliceToken = aliceCookie.slice('chat_rsa_session='.length);
    const bobToken = bobCookie.slice('chat_rsa_session='.length);

    const aliceSocket: Socket<ServerToClientEvents, ClientToServerEvents> = io(baseUrl, {
      auth: { token: aliceToken },
      path: SOCKET_IO_PATH,
      transports: ['websocket'],
    });
    const bobSocket: Socket<ServerToClientEvents, ClientToServerEvents> = io(baseUrl, {
      auth: { token: bobToken },
      path: SOCKET_IO_PATH,
      transports: ['websocket'],
    });

    try {
      const [aliceReady, bobReady] = await Promise.all([
        new Promise<ReadyPayload>((resolve, reject) => {
          aliceSocket.once('ready', resolve);
          aliceSocket.once('connect_error', reject);
          aliceSocket.once('error', (err) => reject(new Error(JSON.stringify(err))));
        }),
        new Promise<ReadyPayload>((resolve, reject) => {
          bobSocket.once('ready', resolve);
          bobSocket.once('connect_error', reject);
          bobSocket.once('error', (err) => reject(new Error(JSON.stringify(err))));
        }),
      ]);

      expect(aliceReady.roomIds).toContain(roomId);
      expect(bobReady.roomIds).toContain(roomId);

      // Send message via Socket.IO and assert ack + live fan-out
      const idempotencyKey = randomUUID();
      const ackPromise = new Promise<{ duplicate: boolean; idempotencyKey: string }>((resolve, reject) => {
        aliceSocket.once('message.ack', resolve);
        aliceSocket.once('error', (err) => reject(new Error(JSON.stringify(err))));
      });
      const newMsgPromise = new Promise<{ message: MessageView }>((resolve) => {
        bobSocket.once('message.new', resolve);
      });

      aliceSocket.emit('message.send', {
        authTag: b64(16),
        chainIndex: 0,
        ciphertext: b64(32),
        idempotencyKey,
        iv: b64(12),
        keyEpoch: 1,
        roomId,
        signature: b64(64),
      });

      const [ack, delivered] = await Promise.all([ackPromise, newMsgPromise]);
      expect(ack.duplicate).toBe(false);
      expect(ack.idempotencyKey).toBe(idempotencyKey);
      expect(delivered.message.roomId).toBe(roomId);
      expect(delivered.message.senderId).toBe(aliceId);

      // Duplicate idempotencyKey returns duplicate: true with original message
      const dupAckPromise = new Promise<{ duplicate: boolean; idempotencyKey: string }>((resolve) => {
        aliceSocket.once('message.ack', resolve);
      });
      aliceSocket.emit('message.send', {
        authTag: b64(16),
        chainIndex: 0,
        ciphertext: b64(32),
        idempotencyKey,
        iv: b64(12),
        keyEpoch: 1,
        roomId,
        signature: b64(64),
      });
      const dupAck = await dupAckPromise;
      expect(dupAck.duplicate).toBe(true);

      // Stale keyEpoch returns conflict error
      const staleErrPromise = new Promise<{ code: string }>((resolve) => {
        aliceSocket.once('error', resolve);
      });
      aliceSocket.emit('message.send', {
        authTag: b64(16),
        chainIndex: 1,
        ciphertext: b64(32),
        idempotencyKey: randomUUID(),
        iv: b64(12),
        keyEpoch: 99,
        roomId,
        signature: b64(64),
      });
      const staleErr = await staleErrPromise;
      expect(staleErr.code).toBe('conflict');

      // History REST endpoint returns the persisted message
      const history = await request(app.getHttpServer())
        .get(`/api/rooms/${roomId}/messages`)
        .set('Cookie', bobCookie)
        .expect(200);
      expect(history.body.messages).toHaveLength(1);

      // Non-member or unknown room returns 403
      await request(app.getHttpServer())
        .get(`/api/rooms/${randomUUID()}/messages`)
        .set('Cookie', bobCookie)
        .expect(403);

      // REST POST /api/rooms/:roomId/messages broadcasts message.new to Socket.IO room members
      const restIdempotency = randomUUID();
      const restBroadcastPromise = new Promise<{ message: MessageView }>((resolve) => {
        bobSocket.once('message.new', resolve);
      });
      await request(app.getHttpServer())
        .post(`/api/rooms/${roomId}/messages`)
        .set('Cookie', aliceCookie)
        .set('Origin', ORIGIN)
        .set('Idempotency-Key', restIdempotency)
        .send({
          authTag: b64(16),
          chainIndex: 2,
          ciphertext: b64(32),
          idempotencyKey: restIdempotency,
          iv: b64(12),
          keyEpoch: 1,
          signature: b64(64),
        })
        .expect(201);
      const restDelivered = await restBroadcastPromise;
      expect(restDelivered.message.idempotencyKey).toBe(restIdempotency);

      // Frame rate limit rejects bursts past FRAME_BURST with code 'rate_limited'
      const rateLimitPromise = new Promise<{ code: string }>((resolve) => {
        const handler = (err: { code: string }): void => {
          if (err.code === 'rate_limited') {
            aliceSocket.off('error', handler);
            resolve(err);
          }
        };
        aliceSocket.on('error', handler);
      });
      for (let i = 0; i < 35; i += 1) {
        aliceSocket.emit('typing', { active: true, roomId });
      }
      const rateLimited = await rateLimitPromise;
      expect(rateLimited.code).toBe('rate_limited');

      // Signing out kicks active Socket.IO connections for that session
      const revokedErrPromise = new Promise<{ code: string }>((resolve) => {
        bobSocket.once('error', resolve);
      });
      const bobDisconnectPromise = new Promise<string>((resolve) => {
        bobSocket.once('disconnect', resolve);
      });
      await request(app.getHttpServer())
        .post('/api/auth/sign-out')
        .set('Cookie', bobCookie)
        .set('Origin', ORIGIN)
        .expect(204);
      const [revokedErr, disconnectReason] = await Promise.all([revokedErrPromise, bobDisconnectPromise]);
      expect(revokedErr.code).toBe('auth_failed');
      expect(disconnectReason).toBeTruthy();
    } finally {
      aliceSocket.disconnect();
      bobSocket.disconnect();
    }
  });

  it('rejects untrusted cross-origin and unauthenticated Socket.IO handshakes', async () => {
    const unauthSocket: Socket<ServerToClientEvents, ClientToServerEvents> = io(baseUrl, {
      path: SOCKET_IO_PATH,
      transports: ['websocket'],
    });
    const crossOriginSocket: Socket<ServerToClientEvents, ClientToServerEvents> = io(baseUrl, {
      extraHeaders: { origin: 'https://evil.example' },
      path: SOCKET_IO_PATH,
      transports: ['websocket'],
    });

    try {
      const [unauthErr, crossErr] = await Promise.all([
        new Promise<{ code: string }>((resolve) => {
          unauthSocket.once('error', resolve);
        }),
        new Promise<{ code: string }>((resolve) => {
          crossOriginSocket.once('error', resolve);
        }),
      ]);
      expect(unauthErr.code).toBe('auth_failed');
      expect(crossErr.code).toBe('forbidden');
    } finally {
      unauthSocket.disconnect();
      crossOriginSocket.disconnect();
    }
  });
});
