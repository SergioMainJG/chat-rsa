import { KeyvValkey } from '@keyv/valkey';
import { randomUUID } from 'node:crypto';

import { InMemoryRateLimiter, type RateLimiter, ValkeyRateLimiter } from './rate-limiter.js';

const POLICY = { capacity: 2, refillPerSecond: 1 / 30 };

async function allowed(limiter: RateLimiter, key: string): Promise<boolean> {
  const outcome = await limiter.take(key, POLICY);
  return outcome.allowed;
}

describe('InMemoryRateLimiter', () => {
  it('refuses the take past capacity with the wait for one token, per key', async () => {
    let now = 1_000_000;
    const limiter = new InMemoryRateLimiter(() => now);

    expect(await allowed(limiter, 'signin:alice')).toBe(true);
    expect(await allowed(limiter, 'signin:alice')).toBe(true);
    expect(await limiter.take('signin:alice', POLICY)).toMatchObject({ allowed: false, retryAfterSeconds: 30 });
    expect(await allowed(limiter, 'signin:bob')).toBe(true);

    now += 30_000;
    expect(await allowed(limiter, 'signin:alice')).toBe(true);
  });
});

// Needs a reachable Valkey (the pod's on 6380, or CI's service); skipped without VALKEY_URL.
describe.skipIf(!process.env['VALKEY_URL'])('ValkeyRateLimiter', () => {
  const store = new KeyvValkey(process.env['VALKEY_URL'] ?? '');
  const key = `signin:spec-${randomUUID()}`;

  afterAll(async () => {
    await store.client.del(`rl:${key}`);
    await store.disconnect();
  });

  it('shares one bucket between instances with the legacy Lua math', async () => {
    const first = new ValkeyRateLimiter(store.client);
    const second = new ValkeyRateLimiter(store.client);

    expect(await allowed(first, key)).toBe(true);
    expect(await allowed(second, key)).toBe(true);
    const refused = await first.take(key, POLICY);

    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterSeconds).toBeGreaterThanOrEqual(29);
    expect(refused.retryAfterSeconds).toBeLessThanOrEqual(30);
    expect(await store.client.pttl(`rl:${key}`)).toBeGreaterThan(60_000);
  });
});
