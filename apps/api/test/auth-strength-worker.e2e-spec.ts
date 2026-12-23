import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';

import { Test } from '@nestjs/testing';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import request from 'supertest';

import { APP_OPTIONS, configureApp } from '../src/app.setup.js';
import { PasswordStrengthService } from '../src/auth/password-strength.service.js';
import { USERS_REPOSITORY } from '../src/auth/users.repository.js';
import { InMemoryUsersRepository } from './support/in-memory-users.repository.js';
import { isolateThrottler } from './support/isolated-throttler.js';

const STRONG_PASSWORD = 'C0rrect-H0rse-Battery-Staple!99';
// Long enough for a worker thread to start while every e2e file runs at once (a cold start counts
// against the first check's timeout).
const TIMEOUT_MS = 3000;

/**
 * A stand-in for the zxcvbn worker: it never answers a password that starts with `hang`, exits on `exit`, throws on
 * `throw`, and otherwise answers 4 only when nothing longer than the scored prefix (32 code points) reached it.
 */
const FIXTURE_WORKER = `
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (request) => {
  if (request.password.startsWith('hang')) return;
  if (request.password.startsWith('exit')) process.exit(0);
  if (request.password.startsWith('throw')) throw new Error('boom');
  const bounded = [request.password, ...request.userInputs].every((value) => [...value].length <= 32);
  parentPort.postMessage({ id: request.id, score: bounded ? 4 : 0 });
});
`;

/** The rejection message of `pending`, or a marker when it resolves. */
async function messageOf(pending: Promise<unknown>): Promise<string> {
  return pending.then(
    () => 'resolved',
    (error: unknown) => (error instanceof Error ? error.message : 'not an Error'),
  );
}

describe('Password strength worker (e2e)', () => {
  let app: INestApplication<App>;
  let scratch = '';
  const users = new InMemoryUsersRepository();
  let nextIp = 1;

  function signUp(name: string, password: string): request.Test {
    const ip = `203.0.113.${String(nextIp)}`;
    nextIp += 1;
    return request(app.getHttpServer())
      .post('/api/auth/sign-up')
      .set('CF-Connecting-IP', ip)
      .send({ acceptedTerms: true, name, password });
  }

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.AUTH_PASSWORD_LOG_N = '10';
    process.env.TRUSTED_PROXY_IPS = '127.0.0.1,::1';
    scratch = await mkdtemp(join(tmpdir(), 'strength-worker-e2e-'));
    const workerFile = join(scratch, 'fixture.worker.mjs');
    await writeFile(workerFile, FIXTURE_WORKER);
    const { AppModule } = await import('../src/app.module.js');

    const moduleRef = await isolateThrottler(Test.createTestingModule({ imports: [AppModule] }))
      .overrideProvider(USERS_REPOSITORY)
      .useValue(users)
      .overrideProvider(PasswordStrengthService)
      .useFactory({
        factory: () =>
          new PasswordStrengthService({ maxPending: 2, timeoutMs: TIMEOUT_MS, workerUrl: pathToFileURL(workerFile) }),
      })
      .compile();

    app = configureApp(moduleRef.createNestApplication<INestApplication<App>>({ ...APP_OPTIONS, logger: false }));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    await rm(scratch, { force: true, recursive: true });
    delete process.env.AUTH_PASSWORD_LOG_N;
    delete process.env.TRUSTED_PROXY_IPS;
  });

  it('sends the worker only the scored prefixes of the password and the name', async () => {
    const res = await signUp('a'.repeat(40), `Long-${'x'.repeat(200)}`).expect(201);

    expect(res.body).toEqual({ user: { id: expect.any(Number), name: 'a'.repeat(40) } });
  });

  it('answers 429 with Retry-After at once while the queue is full, and creates nothing', async () => {
    const strength = app.get(PasswordStrengthService);
    const waiting = [
      messageOf(strength.isStrongEnough('hang-one', 'someone')),
      messageOf(strength.isStrongEnough('hang-two', 'someone')),
    ];

    const started = performance.now();
    const res = await signUp('queued', STRONG_PASSWORD).expect(429);

    expect(performance.now() - started).toBeLessThan(TIMEOUT_MS / 2);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.body).toMatchObject({
      error: 'Too Many Requests',
      message: 'Too many requests',
      path: '/api/auth/sign-up',
      statusCode: 429,
    });
    expect(await users.findByName('queued')).toBeNull();
    expect(await Promise.all(waiting)).toEqual([
      'Password strength check timed out',
      'Password strength check timed out',
    ]);
  });

  it.each([
    ['slowpoke', 'hang-until-the-timeout'],
    ['quitter', 'exit-the-worker-now'],
    ['thrower', 'throw-inside-the-worker'],
  ])('fails %s closed with 500 and no user, then a new worker answers the next sign-up', async (name, password) => {
    const res = await signUp(name, password).expect(500);

    expect(res.body).toMatchObject({
      error: 'Internal Server Error',
      message: 'An unexpected error occurred',
      path: '/api/auth/sign-up',
      statusCode: 500,
    });
    expect(await users.findByName(name)).toBeNull();

    await signUp(name, STRONG_PASSWORD).expect(201);
  });
});
