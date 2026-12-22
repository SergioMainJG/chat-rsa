import type { Cache } from '@nestjs/cache-manager';

import { KeyvValkey } from '@keyv/valkey';
import { ThrottlerStorageService } from '@nestjs/throttler';
import { randomUUID } from 'node:crypto';

import { createThrottlerStorage, THROTTLE_KEY_PREFIX, ValkeyThrottlerStorage } from './throttler-storage.js';

const { VALKEY_URL } = process.env;

/** The part of the cache `createThrottlerStorage` reads: its Keyv stores' adapters. */
function cacheWith(stores: ReadonlyArray<{ store: unknown }>): Cache {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- partial double
  return { stores } as unknown as Cache;
}

describe('createThrottlerStorage (S9 advisory: throttler storage in Valkey)', () => {
  it('keeps the in-process storage when the cache has no Valkey store', () => {
    expect(createThrottlerStorage(cacheWith([{ store: new Map() }]))).toBeInstanceOf(ThrottlerStorageService);
  });
});

describe.skipIf(!VALKEY_URL)('ValkeyThrottlerStorage (needs VALKEY_URL)', () => {
  const store = new KeyvValkey(VALKEY_URL ?? '');
  const key = `spec-${randomUUID()}`;

  afterAll(async () => {
    await store.client.del(`${THROTTLE_KEY_PREFIX}${key}:default`, `${THROTTLE_KEY_PREFIX}${key}:default:blocked`);
    await store.disconnect();
  });

  it('is picked when the cache uses Valkey', () => {
    expect(createThrottlerStorage(cacheWith([{ store }]))).toBeInstanceOf(ValkeyThrottlerStorage);
  });

  it('counts hits in Valkey, then blocks for blockDuration once past the limit', async () => {
    const storage = new ValkeyThrottlerStorage(store.client);

    const first = await storage.increment(key, 60_000, 2, 5000, 'default');
    const second = await storage.increment(key, 60_000, 2, 5000, 'default');
    const third = await storage.increment(key, 60_000, 2, 5000, 'default');
    const fourth = await storage.increment(key, 60_000, 2, 5000, 'default');

    expect(first).toEqual({ isBlocked: false, timeToBlockExpire: 0, timeToExpire: 60, totalHits: 1 });
    expect(second).toEqual({ isBlocked: false, timeToBlockExpire: 0, timeToExpire: 60, totalHits: 2 });
    expect(third).toEqual({ isBlocked: true, timeToBlockExpire: 5, timeToExpire: 60, totalHits: 3 });
    expect(fourth).toMatchObject({ isBlocked: true, timeToBlockExpire: 5, totalHits: 3 });
    expect(await store.client.get(`${THROTTLE_KEY_PREFIX}${key}:default`)).toBe('3');
  });
});
