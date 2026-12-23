import { Logger } from '@nestjs/common';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { PasswordStrengthService } from './password-strength.service.js';

/** Throws an uncaught error on the first check, which the worker reports as an `error` event. */
const CRASHING_WORKER = `
import { parentPort } from 'node:worker_threads';
parentPort.on('message', () => {
  throw new Error('zxcvbn exploded on purpose');
});
`;

describe('PasswordStrengthService worker failure (S9 R15)', () => {
  let scratch = '';
  let crashingUrl: URL;

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'strength-worker-observability-'));
    const file = join(scratch, 'crashing.worker.mjs');
    await writeFile(file, CRASHING_WORKER);
    crashingUrl = pathToFileURL(file);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await rm(scratch, { force: true, recursive: true });
  });

  it('logs the original error and attaches it as the cause of the failed check', async () => {
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(vi.fn());
    const service = new PasswordStrengthService({ workerUrl: crashingUrl });
    try {
      const failure: unknown = await service.isStrongEnough('any-password', 'dave').then(
        () => 'resolved',
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(Error);
      expect(failure).toMatchObject({
        cause: expect.objectContaining({ message: 'zxcvbn exploded on purpose' }),
        message: 'Password strength worker failed',
      });
      expect(errors).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(errors.mock.calls[0])).toContain('zxcvbn exploded on purpose');
      expect(JSON.stringify(errors.mock.calls[0])).not.toContain('any-password');
    } finally {
      service.close();
    }
  });
});
