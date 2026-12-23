import { RedisClient } from 'bun';
import { afterAll, describe, expect, test } from 'bun:test';

import { loadConfig } from '../load/support/legacy/backend/shared/config/env.config.ts';
import {
  CLOCK_SKEW_TOLERANCE_MS,
  type TakeOutcome,
} from '../load/support/legacy/backend/shared/domain/token-bucket.ts';
import { ValkeyRateLimiter } from '../load/support/legacy/backend/shared/rate-limit/rate-limit.valkey.ts';

const client = new RedisClient(loadConfig().cacheUrl);
const limiter = new ValkeyRateLimiter(client);
const runId = crypto.randomUUID();
const used: string[] = [];

function keyFor(name: string): string {
  const key = `test:${runId}:${name}`;
  used.push(`rl:${key}`);
  return key;
}

afterAll(async () => {
  if (used.length > 0) {
    await client.del(...used);
  }
  client.close();
});

async function allowedOf(pending: Promise<TakeOutcome>): Promise<boolean> {
  const outcome = await pending;
  return outcome.allowed;
}

/** Valkey's clock in milliseconds, the same reading the script takes. */
async function valkeyNowMs(): Promise<number> {
  const reply: unknown = await client.send('TIME', []);
  if (!Array.isArray(reply)) {
    throw new TypeError('Unexpected TIME reply');
  }
  const [seconds, micros] = reply.map(Number);
  if (seconds === undefined || micros === undefined) {
    throw new Error('Unexpected TIME reply');
  }
  return seconds * 1000 + Math.floor(micros / 1000);
}

/** Leaves a bucket as another writer would have, e.g. before Valkey's clock jumped back. */
async function plant(key: string, tokens: number, updatedAt: number): Promise<void> {
  await client.send('HSET', [`rl:${key}`, 'tokens', String(tokens), 'updatedAt', String(updatedAt)]);
}

async function storedUpdatedAt(key: string): Promise<number> {
  const value: unknown = await client.send('HGET', [`rl:${key}`, 'updatedAt']);
  return Number(value);
}

describe('ValkeyRateLimiter', () => {
  test('allows a burst up to capacity, then refuses with Retry-After, then refills', async () => {
    const key = keyFor('burst');
    const slow = { capacity: 3, refillPerSecond: 0.5 };

    const burst = await Promise.all([1, 2, 3].map(async () => limiter.take(key, slow)));
    expect(burst.map((outcome) => outcome.allowed)).toEqual([true, true, true]);
    expect(await limiter.take(key, slow)).toMatchObject({ allowed: false, retryAfterSeconds: 2 });

    const fastKey = keyFor('refill');
    const fast = { capacity: 1, refillPerSecond: 20 };
    expect(await allowedOf(limiter.take(fastKey, fast))).toBe(true);
    expect(await allowedOf(limiter.take(fastKey, fast))).toBe(false);
    await Bun.sleep(80);
    expect(await allowedOf(limiter.take(fastKey, fast))).toBe(true);
  });

  test('stores the key under the rl: prefix with a TTL of the refill time plus the clock skew tolerance', async () => {
    const key = keyFor('ttl');

    await limiter.take(key, { capacity: 10, refillPerSecond: 2 });

    const ttl: unknown = await client.send('PTTL', [`rl:${key}`]);
    expect(typeof ttl).toBe('number');
    expect(ttl).toBeGreaterThan(5000);
    expect(ttl).toBeLessThanOrEqual(5000 + CLOCK_SKEW_TOLERANCE_MS);
  });

  test("stamps the bucket with Valkey's clock, not the app's", async () => {
    const key = keyFor('server-clock');

    const before = await valkeyNowMs();
    const outcome = await limiter.take(key, { capacity: 2, refillPerSecond: 1 });
    const after = await valkeyNowMs();

    expect(outcome.state.updatedAt).toBeGreaterThanOrEqual(before);
    expect(outcome.state.updatedAt).toBeLessThanOrEqual(after);
    expect(await storedUpdatedAt(key)).toBe(outcome.state.updatedAt);
  });

  test('a timestamp ahead of the clock is kept, refills nothing and delays Retry-After until then', async () => {
    const key = keyFor('clock-back');
    const policy = { capacity: 2, refillPerSecond: 1 };
    const ahead = (await valkeyNowMs()) + 3000;
    await plant(key, 0, ahead);

    const outcome = await limiter.take(key, policy);

    expect(outcome.allowed).toBe(false);
    expect(outcome.state).toEqual({ tokens: 0, updatedAt: ahead });
    // One token takes 1 s to refill, and refilling starts only at the planted timestamp, ~3 s away.
    expect(outcome.retryAfterSeconds).toBe(4);
    expect(await storedUpdatedAt(key)).toBe(ahead);
  });

  test('a timestamp far ahead of the clock is pulled back to the tolerance', async () => {
    const key = keyFor('clock-jump');
    await plant(key, 0, (await valkeyNowMs()) + 3_600_000);

    const before = await valkeyNowMs();
    const outcome = await limiter.take(key, { capacity: 2, refillPerSecond: 1 });
    const after = await valkeyNowMs();

    expect(outcome.allowed).toBe(false);
    expect(outcome.state.updatedAt).toBeGreaterThanOrEqual(before + CLOCK_SKEW_TOLERANCE_MS);
    expect(outcome.state.updatedAt).toBeLessThanOrEqual(after + CLOCK_SKEW_TOLERANCE_MS);
    expect(outcome.retryAfterSeconds).toBeLessThanOrEqual(1 + CLOCK_SKEW_TOLERANCE_MS / 1000);
  });

  test('is atomic under concurrent takes on one key', async () => {
    const key = keyFor('race');
    const policy = { capacity: 5, refillPerSecond: 0.001 };

    const outcomes = await Promise.all(Array.from({ length: 20 }, async () => limiter.take(key, policy)));

    expect(outcomes.filter((outcome) => outcome.allowed)).toHaveLength(5);
  });
});
