import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';

import { OutboxStorage } from '@nestjs/outbox';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import request from 'supertest';

import { APP_OPTIONS, configureApp } from '../src/app.setup.js';
import { applyDatabaseSchema } from '../src/database/apply-schema.js';
import { isolateThrottler } from './support/isolated-throttler.js';
import { sendPayload } from './support/socket-client.js';

/** The default `APP_ORIGINS` entry for `PORT` 3000: cookie-authenticated unsafe requests need it (S9 B8). */
const ORIGIN = 'http://localhost:3000';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://chat:chat@localhost:5433/chat';
const STRONG_PASSWORD = 'C0rrect-H0rse-Battery-Staple!99';

async function databaseReachable(): Promise<boolean> {
  const probe = new Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 1000, max: 1 });
  try {
    await probe.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await probe.end();
  }
}

/** Needs the pod's PostgreSQL (`bun run pod:infra`); the in-memory doubles cannot show a rollback. */
const reachable = await databaseReachable();

describe.skipIf(!reachable)('Message + outbox entry in one transaction (e2e, PostgreSQL, S9 A1)', () => {
  let app: INestApplication<App>;
  let db: Pool;
  const userIds: number[] = [];
  let roomId = '';
  let keyEpoch = 0;
  let aliceCookie = '';

  async function signUp(name: string): Promise<{ cookie: string; id: number }> {
    const res = await request(app.getHttpServer())
      .post('/api/auth/sign-up')
      .send({ acceptedTerms: true, name, password: STRONG_PASSWORD })
      .expect(201);
    const id = Number(res.body.user.id);
    userIds.push(id);
    const raw: unknown = res.headers['set-cookie'];
    const cookies = Array.isArray(raw) ? raw.map(String) : [];
    const session = cookies.find((c) => c.startsWith('chat_rsa_session=')) ?? '';
    return { cookie: session.split(';')[0] ?? '', id };
  }

  async function storedCount(idempotencyKey: string): Promise<number> {
    const { rows } = await db.query<{ count: string }>(
      'SELECT count(*) AS count FROM messages WHERE sender_id = $1 AND idempotency_key = $2',
      [userIds[0], idempotencyKey],
    );
    return Number(rows[0]?.count ?? 0);
  }

  async function postMessage(idempotencyKey: string): Promise<request.Response> {
    const { roomId: _room, ...body } = sendPayload(roomId, idempotencyKey, { keyEpoch });
    return request(app.getHttpServer())
      .post(`/api/rooms/${roomId}/messages`)
      .set('Cookie', aliceCookie)
      .set('Origin', ORIGIN)
      .send(body);
  }

  // PostgreSQL setup (schema, app, sign-ups) runs alongside every other e2e file: up to 60 s.
  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.AUTH_PASSWORD_LOG_N = '10';
    process.env.DATABASE_URL = DATABASE_URL;
    await applyDatabaseSchema(DATABASE_URL);
    db = new Pool({ connectionString: DATABASE_URL, max: 2 });
    const { AppModule } = await import('../src/app.module.js');
    const moduleRef = await isolateThrottler(Test.createTestingModule({ imports: [AppModule] })).compile();
    app = configureApp(moduleRef.createNestApplication<INestApplication<App>>({ ...APP_OPTIONS, logger: false }));
    await app.init();

    const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
    const alice = await signUp(`obxa${suffix}`);
    const bob = await signUp(`obxb${suffix}`);
    aliceCookie = alice.cookie;
    const room = await request(app.getHttpServer())
      .post('/api/rooms')
      .set('Cookie', aliceCookie)
      .set('Origin', ORIGIN)
      .send({ memberIds: [bob.id], name: 'outbox' })
      .expect(201);
    roomId = String(room.body.id);
    keyEpoch = Number(room.body.keyEpoch);
  }, 60_000);

  afterAll(async () => {
    await app.close();
    try {
      if (roomId) {
        await db.query('DELETE FROM messages WHERE room_id = $1', [roomId]);
        await db.query('DELETE FROM rooms WHERE id = $1', [roomId]);
        await db.query('DELETE FROM nest_outbox.messages WHERE key = $1', [roomId]).catch(() => null);
        await db.query('DELETE FROM nest_outbox.dead_letters WHERE key = $1', [roomId]).catch(() => null);
      }
      if (userIds.length > 0) {
        await db.query('DELETE FROM users WHERE id = ANY($1::int[])', [userIds]);
      }
    } finally {
      await db.end();
      delete process.env.AUTH_PASSWORD_LOG_N;
    }
  });

  it('stores no message when its outbox entry cannot be written, then both on retry, and a duplicate enqueues nothing', async () => {
    const store = app.get(OutboxStorage).messages;
    const idempotencyKey = randomUUID();

    const failing = vi.spyOn(store, 'add').mockImplementation(() => {
      throw new Error('outbox unavailable');
    });
    try {
      const failed = await postMessage(idempotencyKey);
      expect(failed.status).toBe(500);
    } finally {
      failing.mockRestore();
    }
    expect(await storedCount(idempotencyKey)).toBe(0);

    const adds = vi.spyOn(store, 'add');
    const created = await postMessage(idempotencyKey);
    expect(created.status).toBe(201);
    expect(await storedCount(idempotencyKey)).toBe(1);
    expect(adds).toHaveBeenCalledTimes(1);

    // A resend of the stored message (no Idempotency-Key header, so the repository answers it).
    const resent = await postMessage(idempotencyKey);
    expect(resent.status).toBe(201);
    expect(resent.body).toMatchObject({ duplicate: true });
    expect(await storedCount(idempotencyKey)).toBe(1);
    expect(adds).toHaveBeenCalledTimes(1);
    adds.mockRestore();
  });
});
