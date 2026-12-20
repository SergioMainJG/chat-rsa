import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TooManyRequestsError } from '../../shared/domain/app.error.ts';
import { MAX_PASSWORD_LENGTH, MAX_SCORED_PASSWORD_LENGTH, Password } from '../domain/user.value-objects.ts';
import { InProcessPasswordStrengthMeter, WorkerPasswordStrengthMeter } from './user.password-strength.ts';

const worker = new WorkerPasswordStrengthMeter();
const inProcess = new InProcessPasswordStrengthMeter();

/**
 * A stand-in worker: it never answers a password that starts with `hang`, exits on one that starts with `exit`, and
 * answers every other with the lengths it received (password + first user input).
 */
const FIXTURE_WORKER = `
self.addEventListener('message', (event) => {
  const request = event.data;
  if (request.password.startsWith('hang')) return;
  if (request.password.startsWith('exit')) process.exit(0);
  self.postMessage({ id: request.id, score: request.password.length + (request.userInputs[0] ?? '').length });
});
`;
let scratch = '';
let fixtureUrl = '';

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'strength-worker-'));
  const file = join(scratch, 'fixture.worker.js');
  await writeFile(file, FIXTURE_WORKER);
  fixtureUrl = Bun.pathToFileURL(file).href;
});

afterAll(async () => {
  worker.close();
  await rm(scratch, { force: true, recursive: true });
});

/** The rejection of `pending`, or a marker when it resolves. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'not an Error';
}

function password(raw: string): Password {
  const result = Password.forVerification(raw);
  if (!result.ok) {
    throw new Error(`Invalid test password: ${raw}`);
  }
  return result.value;
}

async function rejectionOf(pending: Promise<unknown>): Promise<unknown> {
  return pending.then(
    () => 'resolved',
    (error: unknown) => error,
  );
}

/** The slowest inputs measured for zxcvbn: repeated sequences and keyboard runs. */
const SLOW = Array.from({ length: 10 }, (_, index) =>
  password(`abcdefghij1234567890qwertyuiop${String(index)}`.repeat(9).slice(0, MAX_PASSWORD_LENGTH)),
);

/** How late a 10 ms timer fires while `work` runs. */
async function timerDelayDuring(work: () => Promise<unknown>): Promise<number> {
  const started = performance.now();
  const fired = new Promise<number>((resolve) => {
    setTimeout(() => {
      resolve(performance.now() - started - 10);
    }, 10);
  });
  await work();
  return fired;
}

describe('WorkerPasswordStrengthMeter', () => {
  test('scores exactly like the in-process meter, user inputs included', async () => {
    const cases: Array<[string, string[]]> = [
      ['password', []],
      ['correct-Horse-battery-st4ple', []],
      ['zephyrQuill42', ['zephyrQuill42']],
      ['zephyrQuillLanternMarbleOrchid4207', ['zephyrQuillLanternMarbleOrchid4207']],
      [`${'a'.repeat(32)}Xk9#mQ2$vL7@pR4!wZ8&nB5^`, []],
    ];

    for (const [raw, inputs] of cases) {
      // Sequential on purpose: each case is compared on its own.
      // eslint-disable-next-line no-await-in-loop
      expect(await worker.score(password(raw), inputs)).toBe(await inProcess.score(password(raw), inputs));
    }
  });

  // F-09: the check runs off the event loop, so a 10 ms timer is not held back by it.
  test('does not delay a 10 ms timer while it scores the slowest passwords', async () => {
    await worker.score(password('warm-up-the-worker'), []);

    const delay = await timerDelayDuring(async () =>
      Promise.all(SLOW.map(async (slow) => worker.score(slow, ['alice']))),
    );

    expect(delay).toBeLessThan(20);
  });

  test('rejects a check that takes longer than its timeout', async () => {
    const impatient = new WorkerPasswordStrengthMeter({ timeoutMs: 0 });
    try {
      const outcome = await impatient
        .score(password('correct-Horse-battery-st4ple'), [])
        .then(String, (error: unknown) => (error instanceof Error ? error.message : 'not an Error'));
      expect(outcome).toBe('Password strength check timed out');
    } finally {
      impatient.close();
    }
  });

  // F-09 follow-up: a bounded queue, so a burst answers 429 at once instead of piling up past the
  // timeout and failing every queued sign-up together.
  test('refuses a check with 429 at once while the queue is full', async () => {
    const meter = new WorkerPasswordStrengthMeter({ maxPending: 2, workerUrl: fixtureUrl });
    try {
      void rejectionOf(meter.score(password('hang-forever-one'), []));
      void rejectionOf(meter.score(password('hang-forever-two'), []));

      const refused = await rejectionOf(meter.score(password('correct-Horse-battery-st4ple'), []));

      expect(refused).toBeInstanceOf(TooManyRequestsError);
      expect(refused).toMatchObject({ message: 'Too many requests', retryAfterSeconds: 1, statusCode: 429 });
    } finally {
      meter.close();
    }
  });

  test('replaces the worker after a timeout, and the next check succeeds', async () => {
    const meter = new WorkerPasswordStrengthMeter({ timeoutMs: 200, workerUrl: fixtureUrl });
    try {
      expect(messageOf(await rejectionOf(meter.score(password('hang-forever-please'), [])))).toBe(
        'Password strength check timed out',
      );
      expect(await meter.score(password('answer-me-now'), [])).toBe('answer-me-now'.length);
    } finally {
      meter.close();
    }
  });

  test('fails the pending checks as soon as the worker exits, then starts a new one', async () => {
    const meter = new WorkerPasswordStrengthMeter({ workerUrl: fixtureUrl });
    try {
      const started = performance.now();
      expect(messageOf(await rejectionOf(meter.score(password('exit-right-away'), [])))).toBe(
        'Password strength worker exited',
      );
      expect(performance.now() - started).toBeLessThan(2000);
      expect(await meter.score(password('answer-me-now'), [])).toBe('answer-me-now'.length);
    } finally {
      meter.close();
    }
  });

  test('sends the worker only the scored prefix of the password and of each user input', async () => {
    const meter = new WorkerPasswordStrengthMeter({ workerUrl: fixtureUrl });
    try {
      expect(await meter.score(password(`long${'x'.repeat(200)}`), ['y'.repeat(60_000)])).toBe(
        2 * MAX_SCORED_PASSWORD_LENGTH,
      );
    } finally {
      meter.close();
    }
  });
});
