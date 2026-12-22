import type { Cache } from '@nestjs/cache-manager';

import { KeyvValkey } from '@keyv/valkey';
import { type ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';

import type { ValkeyClient } from './rate-limiter.js';

type ThrottlerStorageRecord = Awaited<ReturnType<ThrottlerStorage['increment']>>;

/** Prefix of the `@nestjs/throttler` counters in Valkey (`rl:` holds the token buckets). */
export const THROTTLE_KEY_PREFIX = 'th:';

/**
 * One fixed window per key and throttler, atomic in Valkey: counts the hit, and once past `limit`
 * blocks the key for `blockDuration`. While blocked, hits are not counted. Replies are in ms.
 */
const INCREMENT_SCRIPT = `
local ttl = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local block = tonumber(ARGV[3])
local blocked = redis.call('PTTL', KEYS[2])
if blocked > 0 then
  local hits = tonumber(redis.call('GET', KEYS[1]) or '0')
  return { hits, math.max(redis.call('PTTL', KEYS[1]), 0), 1, blocked }
end
local hits = redis.call('INCR', KEYS[1])
if hits == 1 then
  redis.call('PEXPIRE', KEYS[1], ttl)
end
local remaining = math.max(redis.call('PTTL', KEYS[1]), 0)
if hits > limit then
  redis.call('SET', KEYS[2], '1', 'PX', block)
  return { hits, remaining, 1, block }
end
return { hits, remaining, 0, 0 }
`;

/** `@nestjs/throttler` counters shared by every instance through Valkey. */
export class ValkeyThrottlerStorage implements ThrottlerStorage {
  constructor(private readonly client: ValkeyClient) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    const counter = `${THROTTLE_KEY_PREFIX}${key}:${throttlerName}`;
    const reply: unknown = await this.client.eval(
      INCREMENT_SCRIPT,
      2,
      counter,
      `${counter}:blocked`,
      String(ttl),
      String(limit),
      String(blockDuration),
    );
    if (!Array.isArray(reply) || reply.length !== 4) {
      throw new Error('Unexpected throttler reply from Valkey');
    }
    const values: readonly unknown[] = reply;
    const [hits = 0, remainingMs = 0, blocked = 0, blockedMs = 0] = values.map(Number);
    return {
      isBlocked: blocked === 1,
      timeToBlockExpire: Math.ceil(blockedMs / 1000),
      timeToExpire: Math.ceil(remainingMs / 1000),
      totalHits: hits,
    };
  }
}

/** Valkey counters when the cache uses Valkey (`VALKEY_URL`), so every instance shares them. */
export function createThrottlerStorage(cache: Cache): ThrottlerStorage {
  for (const keyv of cache.stores) {
    const adapter: unknown = keyv.store;
    if (adapter instanceof KeyvValkey) {
      return new ValkeyThrottlerStorage(adapter.client);
    }
  }
  return new ThrottlerStorageService();
}
