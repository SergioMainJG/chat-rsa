import type { INestApplication } from '@nestjs/common';
import type { Socket } from 'socket.io-client';
import type { App } from 'supertest/types.js';

import { Test } from '@nestjs/testing';
import { randomInt } from 'node:crypto';

import { APP_OPTIONS, configureApp } from '../src/app.setup.js';
import { USERS_REPOSITORY } from '../src/auth/users.repository.js';
import { MESSAGING_REPOSITORY } from '../src/messaging/messaging.repository.js';
import { InMemoryMessagingRepository } from './support/in-memory-messaging.repository.js';
import { InMemoryUsersRepository } from './support/in-memory-users.repository.js';
import { isolateThrottler } from './support/isolated-throttler.js';
import { connectSocket, nextError, nextEvent } from './support/socket-client.js';

type ConnectError = Error & { data?: unknown };

/** A documentation-range address no earlier run used, so its bucket starts full even in Valkey. */
function freshIp(): string {
  return `203.0.${String(randomInt(0, 256))}.${String(randomInt(1, 255))}`;
}

describe('Socket.IO handshake IP bucket (e2e, S9 B4)', () => {
  let app: INestApplication<App>;
  let baseUrl: string;
  const open: Socket[] = [];

  function connectFrom(ip: string): Socket {
    const socket = connectSocket(baseUrl, null, { 'cf-connecting-ip': ip });
    open.push(socket);
    return socket;
  }

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    // Three handshakes per IP that practically never refill; the test client is a trusted proxy,
    // so CF-Connecting-IP names the client.
    process.env.RATE_LIMIT_IP_CAPACITY = '3';
    process.env.RATE_LIMIT_IP_REFILL = '0.001';
    process.env.TRUSTED_PROXY_IPS = '127.0.0.1,::1';
    const { AppModule } = await import('../src/app.module.js');

    const users = new InMemoryUsersRepository();
    const moduleRef = await isolateThrottler(Test.createTestingModule({ imports: [AppModule] }))
      .overrideProvider(USERS_REPOSITORY)
      .useValue(users)
      .overrideProvider(MESSAGING_REPOSITORY)
      .useValue(new InMemoryMessagingRepository(users))
      .compile();

    app = configureApp(moduleRef.createNestApplication<INestApplication<App>>({ ...APP_OPTIONS, logger: false }));
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  afterAll(async () => {
    for (const socket of open) {
      socket.disconnect();
    }
    await app.close();
    delete process.env.RATE_LIMIT_IP_CAPACITY;
    delete process.env.RATE_LIMIT_IP_REFILL;
    delete process.env.TRUSTED_PROXY_IPS;
  });

  it('refuses handshakes from one IP past its bucket, before authentication, and not from other IPs', async () => {
    const flooder = freshIp();

    // Within the bucket: the handshake reaches authentication, which refuses the missing token.
    const admitted = await Promise.all(
      Array.from({ length: 3 }, async () => nextError(connectFrom(flooder), 'auth_failed')),
    );
    expect(admitted.map((error) => error.code)).toEqual(['auth_failed', 'auth_failed', 'auth_failed']);

    const refused = connectFrom(flooder);
    const error = await nextEvent<ConnectError>(refused, 'connect_error');
    expect(error.message).toBe('Too many requests');
    expect(error.data).toEqual({ code: 'rate_limited', message: 'Too many requests', ref: null });
    expect(refused.connected).toBe(false);

    // Another client IP has its own bucket.
    const other = connectFrom(freshIp());
    expect(await nextError(other, 'auth_failed')).toMatchObject({ code: 'auth_failed' });
  });
});
