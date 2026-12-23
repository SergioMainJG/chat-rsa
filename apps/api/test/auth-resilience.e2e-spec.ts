import type { App } from 'supertest/types.js';

import { KeyvValkey } from '@keyv/valkey';
import { type INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { APP_OPTIONS, configureApp } from '../src/app.setup.js';
import {
  BoundedPasswordHasher,
  MAX_CONCURRENT_DERIVATIONS,
  MAX_WAITING_DERIVATIONS,
  PasswordDerivationLimiter,
} from '../src/auth/password-hasher.js';
import { USERS_REPOSITORY } from '../src/auth/users.repository.js';
import { TooManyRequestsException } from '../src/common/http/too-many-requests.exception.js';
import { RATE_LIMITER, ValkeyRateLimiter } from '../src/common/rate-limit/rate-limiter.js';
import { createGate } from './support/gate.js';
import { type HangingServer, startHangingServer } from './support/hanging-server.js';
import { InMemoryUsersRepository } from './support/in-memory-users.repository.js';
import { isolateThrottler } from './support/isolated-throttler.js';

const PASSWORD = 'C0rrect-H0rse-Battery-Staple!99';
const ENV_KEYS = ['AUTH_PASSWORD_LOG_N', 'RATE_LIMIT_SIGNIN_CAPACITY', 'TRUSTED_PROXY_IPS'] as const;

/** Unique per run: `signin:<name>` may live in Valkey, so a rerun must start with full buckets. */
const RUN = randomUUID().replaceAll('-', '').slice(0, 8);

function clearEnv(): void {
  for (const key of ENV_KEYS) {
    Reflect.deleteProperty(process.env, key);
  }
}

function setEnv(): void {
  process.env.NODE_ENV = 'test';
  process.env.AUTH_PASSWORD_LOG_N = '10';
  process.env.RATE_LIMIT_SIGNIN_CAPACITY = '3';
  process.env.TRUSTED_PROXY_IPS = '127.0.0.1,::1';
}

describe('R13: a derivation overload gives the sign-in token back (e2e, S9)', () => {
  let app: INestApplication<App>;
  const users = new InMemoryUsersRepository();
  let nextIp = 1;

  /** Every request from its own client IP, so the per-IP throttler never answers for the rule under test. */
  function signIn(name: string, password: string): request.Test {
    const ip = `192.0.2.${String(nextIp)}`;
    nextIp += 1;
    return request(app.getHttpServer()).post('/api/auth/sign-in').set('CF-Connecting-IP', ip).send({ name, password });
  }

  beforeAll(async () => {
    setEnv();
    const { AppModule } = await import('../src/app.module.js');
    const moduleRef = await isolateThrottler(Test.createTestingModule({ imports: [AppModule] }))
      .overrideProvider(USERS_REPOSITORY)
      .useValue(users)
      .compile();
    app = configureApp(moduleRef.createNestApplication<INestApplication<App>>({ ...APP_OPTIONS, logger: false }));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    clearEnv();
  });

  it('answers every overloaded attempt with Too many requests and leaves signin:<name> full; wrong passwords still spend it', async () => {
    const name = `refund${RUN}`;
    const limiter = app.get(PasswordDerivationLimiter);
    const gate = createGate();
    const held = Array.from({ length: MAX_CONCURRENT_DERIVATIONS + MAX_WAITING_DERIVATIONS }, async () =>
      limiter.run(async () => gate.promise),
    );

    try {
      // Capacity 3: without the give-back the fourth attempt would find the bucket empty.
      for (let i = 0; i < 5; i += 1) {
        // eslint-disable-next-line no-await-in-loop -- each attempt must settle its token before the next
        const refused = await signIn(name, PASSWORD).expect(429);
        expect(refused.headers['retry-after']).toBe('1');
        expect(refused.body).toMatchObject({ message: 'Too many requests', statusCode: 429 });
      }
    } finally {
      gate.release();
      await Promise.all(held);
    }

    // The whole bucket is still there, and every wrong password spends one token.
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop -- each attempt spends its token before the next
      await signIn(name, 'wrong-password').expect(401);
    }
    const empty = await signIn(name, 'wrong-password').expect(429);
    expect(empty.body).toMatchObject({ message: 'Too many sign-in attempts', statusCode: 429 });
  });
});

describe('R14: sign-in fails closed when Valkey hangs (e2e, S9)', () => {
  let app: INestApplication<App>;
  let hanging: HangingServer;
  let store: KeyvValkey;

  beforeAll(async () => {
    setEnv();
    hanging = await startHangingServer();
    store = new KeyvValkey(hanging.url);

    const { AppModule } = await import('../src/app.module.js');
    const moduleRef = await isolateThrottler(Test.createTestingModule({ imports: [AppModule] }))
      .overrideProvider(USERS_REPOSITORY)
      .useValue(new InMemoryUsersRepository())
      .overrideProvider(RATE_LIMITER)
      .useValue(new ValkeyRateLimiter(store.client))
      .compile();
    app = configureApp(moduleRef.createNestApplication<INestApplication<App>>({ ...APP_OPTIONS, logger: false }));
    await app.init();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
    store.client.disconnect();
    await hanging.close();
    clearEnv();
  });

  it('answers 503 within about two seconds, sets no session cookie and logs the failure', async () => {
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(vi.fn());
    const name = `hang${RUN}`;
    await request(app.getHttpServer())
      .post('/api/auth/sign-up')
      .set('Origin', 'http://localhost:3000')
      .send({ acceptedTerms: true, name, password: PASSWORD })
      .expect(201);

    const started = Date.now();
    const res = await request(app.getHttpServer())
      .post('/api/auth/sign-in')
      .send({ name, password: PASSWORD })
      .timeout(5000);

    expect(Date.now() - started).toBeLessThan(2000);
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ message: 'Service temporarily unavailable', statusCode: 503 });
    expect(res.headers['set-cookie']).toBeUndefined();
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).toContain('signin:');
    expect(logged).not.toContain(name);
  });
});

describe('Deferred rehash (e2e, S9 B2 advisory)', () => {
  /** Made by the legacy Bun app: `Bun.password.hash(p, { algorithm: 'argon2id', memoryCost: 65536, timeCost: 2 })`. */
  const LEGACY_PASSWORD = 'Legacy-Pass-2024!';
  const LEGACY_HASH =
    '$argon2id$v=19$m=65536,t=2,p=1$SaBa13CK2YP06mUIy9U0v1KJCOOhbIKXp06i1LAPvko$8Ik5uFi3xNj33IsJN4/QrKcQPP9CVzXaBZU/cKmaqOg';
  let app: INestApplication<App>;
  const users = new InMemoryUsersRepository();

  beforeAll(async () => {
    setEnv();
    const { AppModule } = await import('../src/app.module.js');
    const moduleRef = await isolateThrottler(Test.createTestingModule({ imports: [AppModule] }))
      .overrideProvider(USERS_REPOSITORY)
      .useValue(users)
      .compile();
    app = configureApp(moduleRef.createNestApplication<INestApplication<App>>({ ...APP_OPTIONS, logger: false }));
    await app.init();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
    clearEnv();
  });

  it('signs a legacy argon2 account in with 200 and keeps its hash when the rehash finds hashing at capacity', async () => {
    const name = `deferred${RUN}`;
    await users.create({ name, passwordHash: LEGACY_HASH, termsVersion: '2026-01' });
    const hasher = app.get(BoundedPasswordHasher);
    const hash = vi.spyOn(hasher, 'hash').mockRejectedValueOnce(new TooManyRequestsException('Too many requests', 1));
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(vi.fn());

    const res = await request(app.getHttpServer())
      .post('/api/auth/sign-in')
      .set('CF-Connecting-IP', '192.0.2.250')
      .send({ name, password: LEGACY_PASSWORD })
      .expect(200);

    expect(res.body).toMatchObject({ user: { name } });
    expect(res.headers['set-cookie']).toEqual(expect.arrayContaining([expect.stringMatching(/^chat_rsa_session=/u)]));
    expect(hash).toHaveBeenCalledTimes(1);
    const row = await users.findByName(name);
    expect(row?.password).toBe(LEGACY_HASH);
  });
});

describe('R14: the whole app on a Valkey that hangs (VALKEY_URL, e2e, S9)', () => {
  let app: INestApplication<App>;
  let hanging: HangingServer;
  const previousValkeyUrl = process.env['VALKEY_URL'];

  beforeAll(async () => {
    setEnv();
    hanging = await startHangingServer();
    // Before AppModule is loaded: the cache, the HTTP throttler and the limiter all use it. The
    // module graph is loaded afresh (last describe in this file), so the environment validated by an
    // earlier import, which may hold another VALKEY_URL, does not win over this one.
    process.env['VALKEY_URL'] = hanging.url;
    vi.resetModules();
    const { AppModule } = await import('../src/app.module.js');
    const fresh = await import('../src/app.setup.js');
    const { USERS_REPOSITORY: FRESH_USERS_REPOSITORY } = await import('../src/auth/users.repository.js');
    const moduleRef = await isolateThrottler(Test.createTestingModule({ imports: [AppModule] }))
      .overrideProvider(FRESH_USERS_REPOSITORY)
      .useValue(new InMemoryUsersRepository())
      .compile();
    app = fresh.configureApp(
      moduleRef.createNestApplication<INestApplication<App>>({ ...fresh.APP_OPTIONS, logger: false }),
    );
    await app.init();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
    await hanging.close();
    if (previousValkeyUrl === undefined) {
      Reflect.deleteProperty(process.env, 'VALKEY_URL');
    } else {
      process.env['VALKEY_URL'] = previousValkeyUrl;
    }
    clearEnv();
  });

  it('answers sign-in with 503 within three seconds and sets no session cookie', async () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(vi.fn());

    const started = Date.now();
    const res = await request(app.getHttpServer())
      .post('/api/auth/sign-in')
      .send({ name: `wholeapp${RUN}`, password: PASSWORD })
      .timeout(8000);

    expect(Date.now() - started).toBeLessThan(3000);
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ message: 'Service temporarily unavailable', statusCode: 503 });
    expect(res.headers['set-cookie']).toBeUndefined();
    // The app did talk to the hanging server, so the answer above is its doing.
    expect(hanging.accepted()).toBeGreaterThan(0);
  });
});
