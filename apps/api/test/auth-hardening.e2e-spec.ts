import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';

import { Test } from '@nestjs/testing';
import { randomInt, randomUUID } from 'node:crypto';
import request from 'supertest';

import { APP_OPTIONS, configureApp } from '../src/app.setup.js';
import { USERS_REPOSITORY } from '../src/auth/users.repository.js';
import { createGate } from './support/gate.js';
import { InMemoryUsersRepository } from './support/in-memory-users.repository.js';
import { isolateThrottler } from './support/isolated-throttler.js';

const STRONG_PASSWORD = 'C0rrect-H0rse-Battery-Staple!99';

/** Made by the legacy Bun app: `Bun.password.hash(p, { algorithm: 'argon2id', memoryCost: 65536, timeCost: 2 })`. */
const BUN_ARGON2_PASSWORD = 'Legacy-Pass-2024!';
const BUN_ARGON2_HASH =
  '$argon2id$v=19$m=65536,t=2,p=1$SaBa13CK2YP06mUIy9U0v1KJCOOhbIKXp06i1LAPvko$8Ik5uFi3xNj33IsJN4/QrKcQPP9CVzXaBZU/cKmaqOg';
/** Same shape as the hashes of the `argon2` package the legacy app used before (t=3, p=4). */
const PACKAGE_ARGON2_PASSWORD = 'Old-Package-Pass-7!';
const PACKAGE_ARGON2_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$ro6jqgeKF/nj5NhY3A7Qog$yq+i9FeG/bITHDoqKOEbIPziRloD6/In9ZbW+nHw2uM';

/** Scrypt at N=2^16, r=8, p=1: 128·N·r = 64 MiB per derivation, the legacy argon2id budget. */
const CURRENT_SCHEME = /^\$scrypt\$ln=16,r=8,p=1\$/u;

/**
 * Unique per run (R3): `signin:<name>` and the per-IP throttler may live in Valkey, so a rerun within their refill time
 * must not find this run's buckets already spent.
 */
const RUN = randomUUID().replaceAll('-', '').slice(0, 8);
const IP_PREFIX = `198.51.${String(randomInt(0, 256))}`;

/**
 * The smallest `Retry-After` a bucket emptied by attempts that started at `started` may announce: one token takes 30 s,
 * less the whole seconds that went by since the first attempt (minus one more for rounding).
 */
function earliestRetryAfter(started: number): number {
  return 30 - Math.ceil((Date.now() - started) / 1000) - 1;
}

describe('Auth hardening (e2e)', () => {
  let app: INestApplication<App>;
  const users = new InMemoryUsersRepository();
  let nextIp = 1;

  /** Every request comes from its own client IP, so the per-IP throttler never answers for the rule under test. */
  function post(path: string, body: Record<string, unknown>): request.Test {
    const ip = `${IP_PREFIX}.${String(nextIp)}`;
    nextIp += 1;
    return request(app.getHttpServer()).post(path).set('CF-Connecting-IP', ip).send(body);
  }

  async function storedHash(name: string): Promise<string | undefined> {
    const row = await users.findByName(name);
    return row?.password;
  }

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    // The default scrypt cost is under test here, so no AUTH_PASSWORD_LOG_N override.
    delete process.env.AUTH_PASSWORD_LOG_N;
    process.env.RATE_LIMIT_SIGNIN_CAPACITY = '3';
    process.env.TRUSTED_PROXY_IPS = '127.0.0.1,::1';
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
    delete process.env.RATE_LIMIT_SIGNIN_CAPACITY;
    delete process.env.TRUSTED_PROXY_IPS;
  });

  describe('B1: bounded password hashing', () => {
    it('stores new accounts with scrypt at 64 MiB per derivation (ln=16, r=8, p=1)', async () => {
      const res = await post('/api/auth/sign-up', {
        acceptedTerms: true,
        name: `costly${RUN}`,
        password: STRONG_PASSWORD,
      }).expect(201);

      expect(res.body).toEqual({ user: { id: expect.any(Number), name: `costly${RUN}` } });
      expect(await storedHash(`costly${RUN}`)).toMatch(CURRENT_SCHEME);
    });

    it('answers 429 with Retry-After while every derivation slot and waiting place is taken, and creates nothing', async () => {
      const { MAX_CONCURRENT_DERIVATIONS, MAX_WAITING_DERIVATIONS, PasswordDerivationLimiter } =
        await import('../src/auth/password-hasher.js');
      const limiter = app.get(PasswordDerivationLimiter);
      const gate = createGate();
      const held = Array.from({ length: MAX_CONCURRENT_DERIVATIONS + MAX_WAITING_DERIVATIONS }, async () =>
        limiter.run(async () => gate.promise),
      );

      try {
        const tooMany = { error: 'Too Many Requests', message: 'Too many requests', statusCode: 429 };

        const signIn = await post('/api/auth/sign-in', { name: `costly${RUN}`, password: STRONG_PASSWORD }).expect(429);
        expect(signIn.headers['retry-after']).toBe('1');
        expect(signIn.body).toMatchObject({ ...tooMany, path: '/api/auth/sign-in' });

        // The dummy derivation for an unknown name goes through the same cap.
        const unknown = await post('/api/auth/sign-in', {
          name: `nobodyatall${RUN}`,
          password: STRONG_PASSWORD,
        }).expect(429);
        expect(unknown.headers['retry-after']).toBe('1');
        expect(unknown.body).toMatchObject(tooMany);

        const signUp = await post('/api/auth/sign-up', {
          acceptedTerms: true,
          name: 'blocked',
          password: STRONG_PASSWORD,
        }).expect(429);
        expect(signUp.headers['retry-after']).toBe('1');
        expect(signUp.body).toMatchObject({ ...tooMany, path: '/api/auth/sign-up' });
        expect(await users.findByName('blocked')).toBeNull();
      } finally {
        gate.release();
        await Promise.all(held);
      }
    });

    it('R1: spends signin:<name> before the hash check, so with every slot taken the empty bucket still answers first', async () => {
      const { MAX_CONCURRENT_DERIVATIONS, MAX_WAITING_DERIVATIONS, PasswordDerivationLimiter } =
        await import('../src/auth/password-hasher.js');
      const limiter = app.get(PasswordDerivationLimiter);
      const name = `ordered${RUN}`;

      // Empty the bucket while derivation slots are free: each wrong attempt spends a token (R13 gives
      // a token back only on the capacity 429, so these must not hit it).
      for (let i = 0; i < 3; i += 1) {
        // eslint-disable-next-line no-await-in-loop -- each attempt must spend its token before the next
        await post('/api/auth/sign-in', { name, password: STRONG_PASSWORD }).expect(401);
      }

      const gate = createGate();
      const held = Array.from({ length: MAX_CONCURRENT_DERIVATIONS + MAX_WAITING_DERIVATIONS }, async () =>
        limiter.run(async () => gate.promise),
      );
      try {
        // Every slot is taken. Spent after the hash check, the bucket would not answer first and this
        // attempt would get `Too many requests` from the derivation limiter instead.
        const res = await post('/api/auth/sign-in', { name, password: STRONG_PASSWORD }).expect(429);
        expect(res.body).toMatchObject({ message: 'Too many sign-in attempts', statusCode: 429 });
        expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      } finally {
        gate.release();
        await Promise.all(held);
      }
    });
  });

  describe('B2: legacy argon2id accounts', () => {
    it('refuses a wrong password with 401 and leaves the argon2 hash as it was', async () => {
      await users.create({ name: `legacywrong${RUN}`, passwordHash: BUN_ARGON2_HASH, termsVersion: '2026-01' });

      const res = await post('/api/auth/sign-in', { name: `legacywrong${RUN}`, password: 'not-the-password' }).expect(
        401,
      );

      expect(res.body).toMatchObject({ message: 'Invalid credentials', statusCode: 401 });
      expect(await storedHash(`legacywrong${RUN}`)).toBe(BUN_ARGON2_HASH);
    });

    it.each([
      [`legacybun${RUN}`, BUN_ARGON2_HASH, BUN_ARGON2_PASSWORD],
      [`legacypkg${RUN}`, PACKAGE_ARGON2_HASH, PACKAGE_ARGON2_PASSWORD],
    ])('signs %s in with its argon2 hash, then stores the current scheme instead', async (name, hash, password) => {
      const created = await users.create({ name, passwordHash: hash, termsVersion: '2026-01' });

      const res = await post('/api/auth/sign-in', { name, password }).expect(200);

      expect(res.body).toEqual({ user: { id: created.id, name } });
      const replaced = await storedHash(name);
      expect(replaced).toMatch(CURRENT_SCHEME);

      // The new hash is the one checked from now on, and needs no further rehash.
      await post('/api/auth/sign-in', { name, password }).expect(200);
      expect(await storedHash(name)).toBe(replaced);
    });
  });

  describe('A2: per-account sign-in bucket', () => {
    it('spends signin:<name> before the hash check: 429 with Retry-After once a known name is out of attempts', async () => {
      await post('/api/auth/sign-up', {
        acceptedTerms: true,
        name: `throttled${RUN}`,
        password: STRONG_PASSWORD,
      }).expect(201);
      const before = await storedHash(`throttled${RUN}`);

      const started = Date.now();
      for (let attempt = 0; attempt < 3; attempt += 1) {
        // Sequential on purpose: each attempt spends one token.
        // eslint-disable-next-line no-await-in-loop
        await post('/api/auth/sign-in', { name: `throttled${RUN}`, password: 'wrong-password' }).expect(401);
      }

      // The right password no longer matters: the bucket is checked first.
      const res = await post('/api/auth/sign-in', { name: `throttled${RUN}`, password: STRONG_PASSWORD }).expect(429);

      const retryAfter = Number(res.headers['retry-after']);
      expect(Number.isInteger(retryAfter)).toBe(true);
      // One token refills in 30 s (RATE_LIMIT_SIGNIN_REFILL default 1/30), less what refilled while
      // the attempts ran (each checks a hash, slow when every e2e file runs at once).
      expect(retryAfter).toBeGreaterThanOrEqual(earliestRetryAfter(started));
      expect(retryAfter).toBeLessThanOrEqual(30);
      expect(res.body).toMatchObject({
        error: 'Too Many Requests',
        message: 'Too many sign-in attempts',
        path: '/api/auth/sign-in',
        statusCode: 429,
      });
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(await storedHash(`throttled${RUN}`)).toBe(before);
    }, 30_000);

    it('throttles an unknown name the same way, and keeps other names apart', async () => {
      const started = Date.now();
      for (let attempt = 0; attempt < 3; attempt += 1) {
        // eslint-disable-next-line no-await-in-loop
        await post('/api/auth/sign-in', { name: `ghost${RUN}`, password: STRONG_PASSWORD }).expect(401);
      }

      const res = await post('/api/auth/sign-in', { name: `ghost${RUN}`, password: STRONG_PASSWORD }).expect(429);
      expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(earliestRetryAfter(started));
      expect(res.body).toMatchObject({ message: 'Too many sign-in attempts', statusCode: 429 });

      await post('/api/auth/sign-in', { name: `anotherghost${RUN}`, password: STRONG_PASSWORD }).expect(401);
      expect(await users.findByName(`ghost${RUN}`)).toBeNull();
    }, 30_000);
  });

  describe('existing behaviour', () => {
    it('signs a current-scheme account in with 200 and session cookies, without rewriting its hash', async () => {
      await post('/api/auth/sign-up', { acceptedTerms: true, name: `steady${RUN}`, password: STRONG_PASSWORD }).expect(
        201,
      );
      const before = await storedHash(`steady${RUN}`);

      const res = await post('/api/auth/sign-in', { name: `steady${RUN}`, password: STRONG_PASSWORD }).expect(200);

      expect(res.body).toEqual({ user: { id: expect.any(Number), name: `steady${RUN}` } });
      const raw: unknown = res.headers['set-cookie'];
      const cookies = Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
      expect(cookies.some((c) => c.startsWith('chat_rsa_session=') && c.includes('HttpOnly'))).toBe(true);
      expect(await storedHash(`steady${RUN}`)).toBe(before);
    });
  });
});
