import { Logger, ServiceUnavailableException } from '@nestjs/common';

import type { ValkeyClient } from './rate-limiter.js';

import { ValkeyThrottlerStorage } from './throttler-storage.js';

/** A client whose `eval` answers with `reply` (a promise that may never settle). */
function clientAnswering(reply: () => Promise<unknown>): ValkeyClient {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- partial double
  return { eval: reply } as unknown as ValkeyClient;
}

async function failureOf(pending: Promise<unknown>): Promise<unknown> {
  return pending.then(
    () => 'resolved',
    (error: unknown) => error,
  );
}

/** Never settles: a Valkey that accepts the command and never answers. */
function never(): void {
  // Keeps the promise pending.
}

describe('ValkeyThrottlerStorage failures (S9 R14, fail closed)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses with 503 within the command timeout when Valkey does not answer, logging only th:', async () => {
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(vi.fn());
    const storage = new ValkeyThrottlerStorage(
      clientAnswering(async () => new Promise<never>(never)),
      { commandTimeoutMs: 50 },
    );

    const started = Date.now();
    const failure = await failureOf(storage.increment('tracker-203.0.113.9', 60_000, 2, 5000, 'default'));

    expect(Date.now() - started).toBeLessThan(1000);
    expect(failure).toBeInstanceOf(ServiceUnavailableException);
    expect(failure).toMatchObject({ message: 'Service temporarily unavailable' });
    expect(errors).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(errors.mock.calls[0]);
    expect(logged).toContain('th:');
    expect(logged).toContain('timed out');
    expect(logged).not.toContain('203.0.113.9');
  });

  it('refuses with 503 when Valkey answers with an error or an unexpected reply', async () => {
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(vi.fn());
    const failing = new ValkeyThrottlerStorage(
      clientAnswering(async () => {
        throw new Error('LOADING Valkey is loading the dataset in memory');
      }),
    );
    const garbled = new ValkeyThrottlerStorage(clientAnswering(async () => 'OK'));

    expect(await failureOf(failing.increment('k', 60_000, 2, 5000, 'default'))).toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(await failureOf(garbled.increment('k', 60_000, 2, 5000, 'default'))).toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(errors).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(errors.mock.calls[0])).toContain('LOADING');
  });
});
