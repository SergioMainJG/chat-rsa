import { KeyvValkey } from '@keyv/valkey';
import { randomUUID } from 'node:crypto';

import type { BucketPolicy } from './token-bucket.js';

import { InMemoryRateLimiter, type RateLimiter, ValkeyRateLimiter } from './rate-limiter.js';

/** The verifier's probes of T7j (S9 R13, R16, cost), run on both adapters. */
const POLICY: BucketPolicy = { capacity: 3, refillPerSecond: 1 / 30 };

async function allowed(limiter: RateLimiter, key: string, policy: BucketPolicy, cost?: number): Promise<boolean> {
  const outcome = await limiter.take(key, policy, cost);
  return outcome.allowed;
}

/** Registers the probes in the calling `describe`. */
function probes(limiter: () => RateLimiter, key: (label: string) => string): void {
  it('allows a cost equal to capacity, and refuses one above it without deducting anything', async () => {
    const bucket = key('cost');

    expect(await allowed(limiter(), bucket, POLICY, 4)).toBe(false);
    expect(await allowed(limiter(), bucket, POLICY, 3)).toBe(true);
    expect(await allowed(limiter(), bucket, POLICY)).toBe(false);
  });

  it('never lets concurrent give-backs fill a bucket past capacity', async () => {
    const bucket = key('refund');

    expect(await allowed(limiter(), bucket, POLICY)).toBe(true);
    await Promise.all(Array.from({ length: 5 }, async () => limiter().giveBack(bucket, POLICY)));

    const takes = await Promise.all(Array.from({ length: 4 }, async () => allowed(limiter(), bucket, POLICY)));
    expect(takes.filter(Boolean)).toHaveLength(3);
  });
}

describe('InMemoryRateLimiter LRU (S9 R16)', () => {
  it('keeps the most recently used bucket when the cap drops one', async () => {
    const limiter = new InMemoryRateLimiter(() => 1_000_000, { maxBuckets: 2 });
    const small = { capacity: 2, refillPerSecond: 1 / 30 };

    await limiter.take('ip:a', small);
    await limiter.take('ip:b', small);
    // `a` used again: `b` is now the least recently used.
    await limiter.take('ip:a', small);
    await limiter.take('ip:c', small);

    expect(limiter.size).toBe(2);
    // `a` kept its spent tokens (dropped, it would be full again).
    expect(await allowed(limiter, 'ip:a', small)).toBe(false);
  });
});

describe('InMemoryRateLimiter probes', () => {
  const memory = new InMemoryRateLimiter();
  probes(
    () => memory,
    (label) => `probe:${label}`,
  );
});

// Needs a reachable Valkey (the pod's on 6380, or CI's service); skipped without VALKEY_URL.
describe.skipIf(!process.env['VALKEY_URL'])('ValkeyRateLimiter probes (needs VALKEY_URL)', () => {
  const store = new KeyvValkey(process.env['VALKEY_URL'] ?? '');
  const run = randomUUID();
  const keys: string[] = [];

  afterAll(async () => {
    if (keys.length > 0) {
      await store.client.del(...keys.map((bucket) => `rl:${bucket}`));
    }
    await store.disconnect();
  });

  probes(
    () => new ValkeyRateLimiter(store.client),
    (label) => {
      const bucket = `probe:${label}-${run}`;
      keys.push(bucket);
      return bucket;
    },
  );
});
