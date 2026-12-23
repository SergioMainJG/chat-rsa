import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';

import {
  OutboxDeadLetters,
  type OutboxEvent,
  OutboxEvents,
  OutboxRelay,
  type OutboxRetryScheduledEvent,
} from '@nestjs/outbox';
import { Test } from '@nestjs/testing';
import { randomInt, randomUUID } from 'node:crypto';
import request from 'supertest';

import { APP_OPTIONS, configureApp } from '../src/app.setup.js';
import { SessionTokenService } from '../src/auth/session-token.service.js';
import { USERS_REPOSITORY } from '../src/auth/users.repository.js';
import { MESSAGING_EVENTS } from '../src/messaging/messaging.events.js';
import { MessagingGateway } from '../src/messaging/messaging.gateway.js';
import { MESSAGING_REPOSITORY } from '../src/messaging/messaging.repository.js';
import { createGate } from './support/gate.js';
import { InMemoryMessagingRepository } from './support/in-memory-messaging.repository.js';
import { InMemoryUsersRepository } from './support/in-memory-users.repository.js';
import { isolateThrottler } from './support/isolated-throttler.js';
import { sendPayload } from './support/socket-client.js';

/** The default `APP_ORIGINS` entry for `PORT` 3000: cookie-authenticated unsafe requests need it (S9 B8). */
const ORIGIN = 'http://localhost:3000';

/** `retry.attempts` of the app's `OutboxModule` (S9 A1, R11). */
const RELAY_ATTEMPTS = 5;

type Repositories = {
  readonly messaging: InMemoryMessagingRepository;
  readonly users: InMemoryUsersRepository;
};

function newRepositories(): Repositories {
  // Ids no earlier run used: buckets are keyed by user id and may live in Valkey.
  const users = new InMemoryUsersRepository(randomInt(1_000_000, 1_000_000_000));
  return { messaging: new InMemoryMessagingRepository(users), users };
}

/**
 * The app on the in-memory doubles. Replacing the messaging repository leaves the outbox on its in-memory store (only
 * `DrizzleMessagingRepository` registers the PostgreSQL one).
 */
async function buildApp({ messaging, users }: Repositories): Promise<INestApplication<App>> {
  const { AppModule } = await import('../src/app.module.js');
  const moduleRef = await isolateThrottler(Test.createTestingModule({ imports: [AppModule] }))
    .overrideProvider(USERS_REPOSITORY)
    .useValue(users)
    .overrideProvider(MESSAGING_REPOSITORY)
    .useValue(messaging)
    .compile();
  return configureApp(moduleRef.createNestApplication<INestApplication<App>>({ ...APP_OPTIONS, logger: false }));
}

describe('Outbox relay retries and dead-letters a failing message.new handler (e2e, S9 A1, R11)', () => {
  let app: INestApplication<App>;
  const repositories = newRepositories();

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.AUTH_PASSWORD_LOG_N = '10';
    app = await buildApp(repositories);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    delete process.env.AUTH_PASSWORD_LOG_N;
  });

  it('calls the handler 5 times, retrying after each of the first 4 failures, then dead-letters the message', async () => {
    const { messaging, users } = repositories;
    const alice = await users.create({
      name: `rlya${randomUUID().replaceAll('-', '')}`,
      passwordHash: 'unused',
      termsVersion: 'test',
    });
    const bob = await users.create({
      name: `rlyb${randomUUID().replaceAll('-', '')}`,
      passwordHash: 'unused',
      termsVersion: 'test',
    });
    const room = await messaging.createRoom(alice.id, 'relay', [alice.id, bob.id]);
    const { token } = await app.get(SessionTokenService).issueToken(alice);

    const handler = vi.spyOn(app.get(MessagingGateway), 'deliverMessageCreated').mockImplementation(() => {
      throw new Error('message.new delivery down');
    });
    const seen: OutboxEvent[] = [];
    const deadLettered = createGate();
    const subscription = app.get(OutboxEvents).events$.subscribe((event) => {
      if (event.type === 'lease-lost' || event.message.key !== room.id) {
        return;
      }
      seen.push(event);
      if (event.type === 'dead-lettered') {
        deadLettered.release();
      }
    });

    try {
      const { roomId: _room, ...body } = sendPayload(room.id, randomUUID());
      const sent = await request(app.getHttpServer())
        .post(`/api/rooms/${room.id}/messages`)
        .set('Cookie', `chat_rsa_session=${token}`)
        .set('Origin', ORIGIN)
        .send(body);
      // The send itself succeeds: delivery runs later, from the outbox.
      expect(sent.status).toBe(201);
      expect(sent.body).toMatchObject({ duplicate: false });

      await deadLettered.promise;
      const dead = seen.at(-1);
      expect(dead).toMatchObject({ attempt: RELAY_ATTEMPTS, reason: 'exhausted', type: 'dead-lettered' });
      expect(handler).toHaveBeenCalledTimes(RELAY_ATTEMPTS);

      const retries = seen.filter((e): e is OutboxRetryScheduledEvent => e.type === 'retry-scheduled');
      expect(retries.map((e) => e.attempt)).toEqual([1, 2, 3, 4]);
      expect(seen.filter((e) => e.type === 'published')).toEqual([]);

      const letters = await app.get(OutboxDeadLetters).list({ key: room.id });
      expect(letters).toHaveLength(1);
      expect(letters[0]).toMatchObject({
        attempts: RELAY_ATTEMPTS,
        reason: 'exhausted',
        topic: MESSAGING_EVENTS.MESSAGE_CREATED,
      });
      expect(letters[0]?.history.map((h) => h.attempt)).toEqual([1, 2, 3, 4, 5]);
      expect(letters[0]?.lastError).toContain('message.new delivery down');
      expect(letters[0]?.payload).toMatchObject({ message: sent.body.message });

      // Nothing is left to retry: the message only sits in the dead letters.
      const stats = await app.get(OutboxRelay).stats();
      expect(stats.pending).toBe(0);
      expect(stats.deadLetters).toBeGreaterThanOrEqual(1);
    } finally {
      subscription.unsubscribe();
      handler.mockRestore();
    }
  });
});

describe('Production refuses the in-memory outbox store (e2e, S9 A1, R11)', () => {
  let app: INestApplication<App>;

  // Built outside production: the app's own production checks (DATABASE_URL, VALKEY_URL) run when
  // the module is imported, and this test is about the outbox store alone.
  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.AUTH_PASSWORD_LOG_N = '10';
    app = await buildApp(newRepositories());
  });

  afterAll(async () => {
    process.env.NODE_ENV = 'test';
    delete process.env.AUTH_PASSWORD_LOG_N;
    await app.close().catch(() => null);
  });

  it('fails to start with NODE_ENV=production when no outbox store is registered', async () => {
    // `@nestjs/outbox` reads NODE_ENV when OutboxModule initializes (OutboxStorage's guard).
    process.env.NODE_ENV = 'production';
    await expect(app.init()).rejects.toThrow(
      'OutboxStorage: no store is registered for `messages` (OutboxStore), and NODE_ENV is "production"',
    );
  });
});
