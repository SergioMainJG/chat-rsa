import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';

import { KeyvValkey } from '@keyv/valkey';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { APP_OPTIONS, configureApp } from '../src/app.setup.js';
import { USERS_REPOSITORY } from '../src/auth/users.repository.js';
import { InMemoryUsersRepository } from './support/in-memory-users.repository.js';
import { isolateThrottler } from './support/isolated-throttler.js';

// The T7a verifier's Valkey probe (L13): the per-account bucket lives in Valkey under `rl:`.
// Needs a reachable Valkey (the pod's on 6380, or CI's service); skipped without VALKEY_URL.
const { VALKEY_URL } = process.env;

describe.skipIf(!VALKEY_URL)('A2 sign-in bucket in Valkey (e2e, S9)', () => {
  let app: INestApplication<App>;
  const store = new KeyvValkey(VALKEY_URL ?? '');
  const name = `vrfprobe${String(Date.now())}`;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.AUTH_PASSWORD_LOG_N = '10';
    process.env.RATE_LIMIT_SIGNIN_CAPACITY = '2';
    process.env.RATE_LIMIT_SIGNIN_REFILL = '0.5';
    process.env.TRUSTED_PROXY_IPS = '127.0.0.1,::1';
    const { AppModule } = await import('../src/app.module.js');
    const moduleRef = await isolateThrottler(Test.createTestingModule({ imports: [AppModule] }))
      .overrideProvider(USERS_REPOSITORY)
      .useValue(new InMemoryUsersRepository())
      .compile();
    app = configureApp(moduleRef.createNestApplication<INestApplication<App>>({ ...APP_OPTIONS, logger: false }));
    await app.init();
  });

  afterAll(async () => {
    await store.client.del(`rl:signin:${name}`);
    await app.close();
    await store.disconnect();
    for (const key of [
      'AUTH_PASSWORD_LOG_N',
      'RATE_LIMIT_SIGNIN_CAPACITY',
      'RATE_LIMIT_SIGNIN_REFILL',
      'TRUSTED_PROXY_IPS',
    ]) {
      Reflect.deleteProperty(process.env, key);
    }
  });

  it('stores signin:<name> under rl: in Valkey with the configured capacity and refill', async () => {
    // Each attempt from its own client IP (through the trusted proxy), so only the per-account bucket decides.
    const attempt = async (i: number): Promise<request.Response> =>
      request(app.getHttpServer())
        .post('/api/auth/sign-in')
        .set('CF-Connecting-IP', `203.0.113.${String(i)}`)
        .send({ name, password: 'whatever-pw' });

    const first = await attempt(1);
    const second = await attempt(2);
    const refused = await attempt(3);

    expect(first.status).toBe(401);
    expect(second.status).toBe(401);

    expect(refused.status).toBe(429);
    expect(refused.headers['retry-after']).toBe('2');
    expect(await store.client.exists(`rl:signin:${name}`)).toBe(1);
  });
});
