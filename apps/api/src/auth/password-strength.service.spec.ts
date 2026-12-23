import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { TooManyRequestsException } from '../common/http/too-many-requests.exception.js';
import {
  MAX_PENDING_STRENGTH_CHECKS,
  PasswordStrengthService,
  scoredPrefix,
  STRENGTH_CHECK_TIMEOUT_MS,
} from './password-strength.service.js';

/** Never answers `hang…`; otherwise answers the received lengths as the score (password + first input). */
const FIXTURE_WORKER = `
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (request) => {
  if (request.password.startsWith('hang')) return;
  parentPort.postMessage({ id: request.id, score: request.password.length + (request.userInputs[0] ?? '').length });
});
`;

async function messageOf(pending: Promise<unknown>): Promise<string> {
  return pending.then(
    () => 'resolved',
    (error: unknown) => (error instanceof Error ? error.message : 'not an Error'),
  );
}

describe('PasswordStrengthService', () => {
  const real = new PasswordStrengthService();
  let scratch = '';
  let fixtureUrl: URL;

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'strength-worker-unit-'));
    const file = join(scratch, 'fixture.worker.mjs');
    await writeFile(file, FIXTURE_WORKER);
    fixtureUrl = pathToFileURL(file);
  });

  afterAll(async () => {
    real.close();
    await rm(scratch, { force: true, recursive: true });
  });

  it('scores with zxcvbn on the worker, the name counting as user input', async () => {
    expect(await real.isStrongEnough('password123', 'alice')).toBe(false);
    expect(await real.isStrongEnough('C0rrect-H0rse-Battery-Staple!99', 'alice')).toBe(true);
    expect(await real.isStrongEnough('zephyrQuillLantern42', 'zephyrQuillLantern42')).toBe(false);
  });

  it('defaults to the legacy F-09 limits: 64 waiting checks and a 5 s timeout (R2)', () => {
    expect([MAX_PENDING_STRENGTH_CHECKS, STRENGTH_CHECK_TIMEOUT_MS]).toEqual([64, 5000]);
  });

  it('cuts to 32 code points, never splitting a character', () => {
    expect(scoredPrefix('x'.repeat(40))).toBe('x'.repeat(32));
    expect(scoredPrefix('🔐'.repeat(40))).toBe('🔐'.repeat(32));
  });

  it('refuses with 429 at once while maxPending checks wait', async () => {
    const service = new PasswordStrengthService({ maxPending: 1, workerUrl: fixtureUrl });
    try {
      const waiting = messageOf(service.isStrongEnough('hang-forever', 'bob'));
      const refused = await service.isStrongEnough('answer-me', 'bob').then(
        () => 'resolved',
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(TooManyRequestsException);
      expect(refused).toMatchObject({ message: 'Too many requests', retryAfterSeconds: 1 });
      service.close();
      expect(await waiting).toBe('Password strength meter closed');
    } finally {
      service.close();
    }
  });

  it('fails pending checks on shutdown, then starts a new worker for the next check', async () => {
    const service = new PasswordStrengthService({ workerUrl: fixtureUrl });
    try {
      const waiting = messageOf(service.isStrongEnough('hang-forever', 'bob'));
      service.onApplicationShutdown();
      expect(await waiting).toBe('Password strength meter closed');
      // 'abc' + 'bob' = 6 >= 3
      expect(await service.isStrongEnough('abc', 'bob')).toBe(true);
    } finally {
      service.close();
    }
  });

  it('fails every pending check once one times out', async () => {
    const service = new PasswordStrengthService({ timeoutMs: 100, workerUrl: fixtureUrl });
    try {
      const results = await Promise.all([
        messageOf(service.isStrongEnough('hang-one', 'bob')),
        messageOf(service.isStrongEnough('hang-two', 'bob')),
      ]);
      expect(results).toEqual(['Password strength check timed out', 'Password strength check timed out']);
    } finally {
      service.close();
    }
  });
});
