import type { TestingModuleBuilder } from '@nestjs/testing';

import { type Cache, CACHE_MANAGER } from '@nestjs/cache-manager';
import { getStorageToken, type ThrottlerStorage } from '@nestjs/throttler';
import { randomUUID } from 'node:crypto';

import {
  createThrottlerStorage,
  ValkeyThrottlerStorage,
} from '../../src/common/rate-limit/throttler-storage.js';

/**
 * Gives this test app's HTTP throttler counters a key prefix of their own. With `VALKEY_URL` set
 * the counters live in Valkey (`th:`) keyed by the client IP, which is the loopback peer for every
 * e2e file: files running in parallel, and reruns within the window, would otherwise spend one
 * shared quota (sign-up allows 5 per minute). The app's own storage still counts every hit; only
 * the key changes. Without Valkey the counters are in process memory, already private to the app.
 */
export function isolateThrottler(builder: TestingModuleBuilder): TestingModuleBuilder {
  const prefix = `e2e-${randomUUID()}:`;
  return builder.overrideProvider(getStorageToken()).useFactory({
    factory: (cache: Cache): ThrottlerStorage => {
      const storage = createThrottlerStorage(cache);
      if (!(storage instanceof ValkeyThrottlerStorage)) {
        return storage;
      }
      return {
        increment: async (key, ttl, limit, blockDuration, throttlerName) =>
          storage.increment(`${prefix}${key}`, ttl, limit, blockDuration, throttlerName),
      };
    },
    inject: [CACHE_MANAGER],
  });
}
