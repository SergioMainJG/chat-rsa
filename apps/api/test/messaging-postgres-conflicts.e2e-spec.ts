import type { INestApplication } from '@nestjs/common';
import type { Socket } from 'socket.io-client';
import type { App } from 'supertest/types.js';

import { OutboxStorage } from '@nestjs/outbox';
import { Test } from '@nestjs/testing';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import request from 'supertest';

import { APP_OPTIONS, configureApp } from '../src/app.setup.js';
import { applyDatabaseSchema } from '../src/database/apply-schema.js';
import { isolateThrottler } from './support/isolated-throttler.js';
import { connectSocket, nextError, nextEvent, sendPayload } from './support/socket-client.js';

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

/** Needs the pod's PostgreSQL (`bun run pod:infra`): the conflicts come from its constraints and trigger. */
const reachable = await databaseReachable();

describe.skipIf(!reachable)('Message insert conflicts (e2e, PostgreSQL, S9 B7)', () => {
  let app: INestApplication<App>;
  let baseUrl: string;
  let db: Pool;
  const userIds: number[] = [];
  let roomId = '';
  let aliceId = 0;
  let aliceToken = '';
  const sockets: Socket[] = [];

  async function signUp(name: string): Promise<{ id: number; token: string }> {
    const res = await request(app.getHttpServer())
      .post('/api/auth/sign-up')
      .send({ acceptedTerms: true, name, password: STRONG_PASSWORD })
      .expect(201);
    const id = Number(res.body.user.id);
    userIds.push(id);
    const raw: unknown = res.headers['set-cookie'];
    const cookies = Array.isArray(raw) ? raw.map(String) : [];
    const session = cookies.find((c) => c.startsWith('chat_rsa_session=')) ?? '';
    return { id, token: (session.split(';')[0] ?? '').slice('chat_rsa_session='.length) };
  }

  async function currentEpoch(): Promise<number> {
    const { rows } = await db.query<{ key_epoch: number }>('SELECT key_epoch FROM rooms WHERE id = $1', [roomId]);
    const epoch = rows.at(0)?.key_epoch;
    if (epoch === undefined) {
      throw new Error('room not found');
    }
    return epoch;
  }

  async function stored(idempotencyKey: string): Promise<Array<{ chain_index: number; id: string }>> {
    const { rows } = await db.query<{ chain_index: number; id: string }>(
      'SELECT id, chain_index FROM messages WHERE sender_id = $1 AND idempotency_key = $2',
      [aliceId, idempotencyKey],
    );
    return rows;
  }

  async function post(idempotencyKey: string, overrides: Record<string, unknown>): Promise<request.Response> {
    const { roomId: _room, ...body } = sendPayload(roomId, idempotencyKey, overrides);
    return request(app.getHttpServer())
      .post(`/api/rooms/${roomId}/messages`)
      .set('Authorization', `Bearer ${aliceToken}`)
      .send(body);
  }

  /** Resolves once a `INSERT INTO messages` of the app waits on a lock another transaction holds. */
  async function insertIsWaiting(): Promise<void> {
    for (let attempt = 0; attempt < 250; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- polling until the insert blocks
      const { rows } = await db.query<{ waiting: string }>(
        `SELECT count(*) AS waiting FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query ILIKE 'insert into "messages"%'`,
      );
      if (Number(rows[0]?.waiting) > 0) {
        return;
      }
      // eslint-disable-next-line no-await-in-loop -- polling interval
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
    }
    throw new Error('the message insert never waited on the lock');
  }

  /** Runs `hold` in an open transaction on its own connection; `finish` commits it. */
  async function inTransaction(
    hold: (client: PoolClient) => Promise<void>,
  ): Promise<{ readonly client: PoolClient; readonly finish: () => Promise<void> }> {
    const client = await db.connect();
    await client.query('BEGIN');
    await hold(client);
    return {
      client,
      finish: async () => {
        try {
          await client.query('COMMIT');
        } finally {
          client.release();
        }
      },
    };
  }

  // PostgreSQL setup (schema, app, sign-ups) runs alongside every other e2e file: up to 60 s.
  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.AUTH_PASSWORD_LOG_N = '10';
    process.env.DATABASE_URL = DATABASE_URL;
    await applyDatabaseSchema(DATABASE_URL);
    db = new Pool({ connectionString: DATABASE_URL, max: 3 });
    const { AppModule } = await import('../src/app.module.js');
    const moduleRef = await isolateThrottler(Test.createTestingModule({ imports: [AppModule] })).compile();
    app = configureApp(moduleRef.createNestApplication<INestApplication<App>>({ ...APP_OPTIONS, logger: false }));
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();

    const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
    const alice = await signUp(`b7a${suffix}`);
    const bob = await signUp(`b7b${suffix}`);
    aliceId = alice.id;
    aliceToken = alice.token;
    const room = await request(app.getHttpServer())
      .post('/api/rooms')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ memberIds: [bob.id], name: 'conflicts' })
      .expect(201);
    roomId = String(room.body.id);
  }, 60_000);

  afterAll(async () => {
    for (const socket of sockets) {
      socket.disconnect();
    }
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

  it('a reused chainIndex (messages_chain_uq) is a 409 over REST and a `conflict` over the socket, storing nothing', async () => {
    const keyEpoch = await currentEpoch();
    const chainIndex = 100;
    const first = await post(randomUUID(), { chainIndex, keyEpoch });
    expect(first.status).toBe(201);

    const reusedKey = randomUUID();
    const res = await post(reusedKey, { chainIndex, keyEpoch });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      error: 'Conflict',
      message: 'chainIndex was already used in this key epoch; encrypt again',
      statusCode: 409,
    });
    expect(await stored(reusedKey)).toEqual([]);

    const socket = connectSocket(baseUrl, aliceToken);
    sockets.push(socket);
    await nextEvent(socket, 'ready');
    const socketKey = randomUUID();
    const refused = nextError(socket, 'conflict');
    socket.emit('message.send', sendPayload(roomId, socketKey, { chainIndex, keyEpoch }));
    expect(await refused).toEqual({
      code: 'conflict',
      message: 'chainIndex was already used in this key epoch; encrypt again',
      ref: socketKey,
    });
    expect(await stored(socketKey)).toEqual([]);
  });

  it('a resend racing the first insert (23505 on the idempotency key) answers the stored original as duplicate, enqueuing nothing', async () => {
    const keyEpoch = await currentEpoch();
    const idempotencyKey = randomUUID();
    const adds = vi.spyOn(app.get(OutboxStorage).messages, 'add');
    try {
      // Another request's transaction inserted the message and has not committed yet.
      let originalId = '';
      const first = await inTransaction(async (client) => {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO messages (room_id, sender_id, idempotency_key, key_epoch, chain_index, ciphertext, iv, auth_tag, signature)
           VALUES ($1, $2, $3, $4, 200, $5, $6, $7, $8) RETURNING id`,
          [
            roomId,
            aliceId,
            idempotencyKey,
            keyEpoch,
            randomBytes(32),
            randomBytes(12),
            randomBytes(16),
            randomBytes(64),
          ],
        );
        originalId = rows[0]?.id ?? '';
      });
      const resend = post(idempotencyKey, { chainIndex: 201, keyEpoch });
      await insertIsWaiting();
      await first.finish();

      const res = await resend;
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ duplicate: true, message: { chainIndex: 200, id: originalId, idempotencyKey } });
      expect(await stored(idempotencyKey)).toEqual([{ chain_index: 200, id: originalId }]);
      expect(adds).not.toHaveBeenCalled();
    } finally {
      adds.mockRestore();
    }
  });

  it('an epoch rotated between the check and the insert (23514 from the trigger) is a 409, storing nothing', async () => {
    const keyEpoch = await currentEpoch();
    const idempotencyKey = randomUUID();
    // A join or leave holds the room row while it rotates the epoch.
    const rotation = await inTransaction(async (client) => {
      await client.query('SELECT key_epoch FROM rooms WHERE id = $1 FOR UPDATE', [roomId]);
    });
    const send = post(idempotencyKey, { chainIndex: 300, keyEpoch });
    await insertIsWaiting();
    await rotation.client.query('UPDATE rooms SET key_epoch = key_epoch + 1 WHERE id = $1', [roomId]);
    await rotation.finish();

    const res = await send;
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'Conflict', message: 'Room key epoch is stale', statusCode: 409 });
    expect(await stored(idempotencyKey)).toEqual([]);
    expect(await currentEpoch()).toBe(keyEpoch + 1);
  });
});
