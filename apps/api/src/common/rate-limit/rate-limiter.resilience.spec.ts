import { KeyvValkey } from '@keyv/valkey';
import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import type { BucketPolicy } from './token-bucket.js';

import {
  InMemoryRateLimiter,
  type RateLimiter,
  RateLimiterUnavailableError,
  type ValkeyClient,
  ValkeyRateLimiter,
} from './rate-limiter.js';

const POLICY = { capacity: 2, refillPerSecond: 1 / 30 };
const LONG_POLICY = { capacity: 3, refillPerSecond: 1 / 30 };

async function allowed(limiter: RateLimiter, key: string, policy: BucketPolicy, cost?: number): Promise<boolean> {
  const outcome = await limiter.take(key, policy, cost);
  return outcome.allowed;
}

/** A client whose `eval` answers with `reply` (a promise that may never settle). */
function clientAnswering(reply: () => Promise<unknown>): ValkeyClient {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- partial double
  return { eval: reply } as unknown as ValkeyClient;
}

/** Never settles: a Valkey that accepts the command and never answers. */
function never(): void {
  // Keeps the promise pending.
}

async function outcomeOf(pending: Promise<unknown>): Promise<unknown> {
  return pending.then(
    () => 'resolved',
    (error: unknown) => error,
  );
}

describe('InMemoryRateLimiter (S9 R13, R16, cost)', () => {
  it('cost: refuses a take of N when fewer than N tokens are left, and deducts N when allowed', async () => {
    let now = 1_000_000;
    const limiter = new InMemoryRateLimiter(() => now);

    expect(await limiter.take('frame:1', LONG_POLICY, 10)).toMatchObject({ allowed: false, retryAfterSeconds: 210 });
    expect(await limiter.take('frame:1', LONG_POLICY, 2)).toMatchObject({ allowed: true, state: { tokens: 1 } });
    expect(await limiter.take('frame:1', LONG_POLICY, 2)).toMatchObject({ allowed: false, retryAfterSeconds: 30 });
    expect(await allowed(limiter, 'frame:1', LONG_POLICY)).toBe(true);
    now += 1;
    expect(await allowed(limiter, 'frame:1', LONG_POLICY)).toBe(false);
  });

  it('R13: giveBack returns a spent token, never past capacity', async () => {
    const limiter = new InMemoryRateLimiter(() => 1_000_000);

    await limiter.take('signin:alice', POLICY);
    await limiter.take('signin:alice', POLICY);
    await limiter.giveBack('signin:alice', POLICY);
    expect(await allowed(limiter, 'signin:alice', POLICY)).toBe(true);
    expect(await allowed(limiter, 'signin:alice', POLICY)).toBe(false);

    // A full (or missing) bucket stays at capacity.
    await limiter.giveBack('signin:bob', POLICY);
    await limiter.giveBack('signin:bob', POLICY);
    expect(await allowed(limiter, 'signin:bob', POLICY)).toBe(true);
    expect(await allowed(limiter, 'signin:bob', POLICY)).toBe(true);
    expect(await allowed(limiter, 'signin:bob', POLICY)).toBe(false);
  });

  it('R16: holds at most maxBuckets buckets, dropping the oldest', async () => {
    const limiter = new InMemoryRateLimiter(() => 1_000_000, { maxBuckets: 3 });

    for (const key of ['a', 'b', 'c', 'd', 'e']) {
      // eslint-disable-next-line no-await-in-loop -- one bucket after the other
      await limiter.take(`ip:${key}`, POLICY);
      expect(limiter.size).toBeLessThanOrEqual(3);
    }
    expect(limiter.size).toBe(3);
    // `e` is kept: its second take spends its second token.
    expect(await allowed(limiter, 'ip:e', POLICY)).toBe(true);
    expect(await allowed(limiter, 'ip:e', POLICY)).toBe(false);
  });

  it('R16: drops expired buckets at most once per sweep interval, not on every take', async () => {
    let now = 1_000_000;
    const short = { capacity: 1, refillPerSecond: 1 };
    const limiter = new InMemoryRateLimiter(() => now, { sweepIntervalMs: 60_000 });

    await limiter.take('ip:a', short);
    await limiter.take('ip:b', short);
    await limiter.take('ip:c', short);
    // Expired (full again) after about 6 s, but the next sweep is not due yet.
    now += 10_000;
    await limiter.take('ip:d', short);
    expect(limiter.size).toBe(4);

    now += 60_000;
    await limiter.take('ip:e', short);
    expect(limiter.size).toBe(1);
  });
});

describe('ValkeyRateLimiter failures (S9 R14)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fails closed within the command timeout when Valkey does not answer, and logs only the bucket prefix', async () => {
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(vi.fn());
    const limiter = new ValkeyRateLimiter(
      clientAnswering(async () => new Promise<never>(never)),
      { commandTimeoutMs: 50 },
    );

    const started = Date.now();
    const failure = await outcomeOf(limiter.take('signin:carol-secret-name', POLICY));

    expect(Date.now() - started).toBeLessThan(1000);
    expect(failure).toBeInstanceOf(RateLimiterUnavailableError);
    expect(errors).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(errors.mock.calls[0]);
    expect(logged).toContain('signin:');
    expect(logged).toContain('timed out');
    expect(logged).not.toContain('carol-secret-name');
  });

  it('fails closed and logs when Valkey answers with an error', async () => {
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(vi.fn());
    const limiter = new ValkeyRateLimiter(
      clientAnswering(async () => {
        throw new Error('READONLY You cannot write against a read only replica');
      }),
    );

    const failure = await outcomeOf(limiter.take('user:42', POLICY));

    expect(failure).toBeInstanceOf(RateLimiterUnavailableError);
    expect(failure).toMatchObject({ cause: expect.any(Error) });
    expect(errors).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(errors.mock.calls[0])).toContain('READONLY');
    expect(JSON.stringify(errors.mock.calls[0])).not.toContain('42');
  });

  it('bounds the default command timeout to about one second', async () => {
    const { VALKEY_COMMAND_TIMEOUT_MS } = await import('./rate-limiter.js');
    expect(VALKEY_COMMAND_TIMEOUT_MS).toBe(1000);
  });
});

// Needs a reachable Valkey (the pod's on 6380, or CI's service); skipped without VALKEY_URL.
describe.skipIf(!process.env['VALKEY_URL'])('ValkeyRateLimiter cost and giveBack (needs VALKEY_URL)', () => {
  const store = new KeyvValkey(process.env['VALKEY_URL'] ?? '');
  const run = randomUUID();
  const costKey = `frame:spec-${run}`;
  const refundKey = `signin:spec-${run}`;

  afterAll(async () => {
    await store.client.del(`rl:${costKey}`, `rl:${refundKey}`);
    await store.disconnect();
  });

  it('cost: refuses a take of N when fewer than N tokens are left, and deducts N when allowed', async () => {
    const limiter = new ValkeyRateLimiter(store.client);

    expect(await allowed(limiter, costKey, LONG_POLICY, 10)).toBe(false);
    const spent = await limiter.take(costKey, LONG_POLICY, 2);
    expect(spent.allowed).toBe(true);
    expect(spent.state.tokens).toBeCloseTo(1, 2);
    expect(await allowed(limiter, costKey, LONG_POLICY, 2)).toBe(false);
    expect(await allowed(limiter, costKey, LONG_POLICY)).toBe(true);
  });

  it('R13: giveBack returns a spent token, never past capacity', async () => {
    const limiter = new ValkeyRateLimiter(store.client);

    await limiter.take(refundKey, POLICY);
    await limiter.take(refundKey, POLICY);
    await limiter.giveBack(refundKey, POLICY);
    await limiter.giveBack(refundKey, POLICY);
    await limiter.giveBack(refundKey, POLICY);
    expect(await allowed(limiter, refundKey, POLICY)).toBe(true);
    expect(await allowed(limiter, refundKey, POLICY)).toBe(true);
    expect(await allowed(limiter, refundKey, POLICY)).toBe(false);
  });
});
