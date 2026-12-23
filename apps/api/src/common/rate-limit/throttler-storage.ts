import type { Cache } from '@nestjs/cache-manager';

import { KeyvValkey } from '@keyv/valkey';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { type ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';

import {
  boundedValkeyCommand,
  RateLimiterUnavailableError,
  VALKEY_COMMAND_TIMEOUT_MS,
  type ValkeyClient,
  type ValkeyRateLimiterOptions,
} from './rate-limiter.js';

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

/**
 * `@nestjs/throttler` counters shared by every instance through Valkey. Every command is bounded
 * like the rate limiter's (`VALKEY_COMMAND_TIMEOUT_MS`, R14), and a timeout, an error or an
 * unexpected reply fails closed (owner decision: no in-memory fallback): it is logged with the
 * `th:` prefix only and the request answers 503 `Service temporarily unavailable`, the same answer
 * sign-in gives when its own bucket cannot be read, before any handler runs (so no session).
 */
export class ValkeyThrottlerStorage implements ThrottlerStorage {
  private readonly commandTimeoutMs: number;
  private readonly logger = new Logger(ValkeyThrottlerStorage.name);

  constructor(
    private readonly client: ValkeyClient,
    { commandTimeoutMs = VALKEY_COMMAND_TIMEOUT_MS }: ValkeyRateLimiterOptions = {},
  ) {
    this.commandTimeoutMs = commandTimeoutMs;
  }

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    const counter = `${THROTTLE_KEY_PREFIX}${key}:${throttlerName}`;
    try {
      return await boundedValkeyCommand(
        {
          label: `Throttler increment on ${THROTTLE_KEY_PREFIX}`,
          logger: this.logger,
          timeoutMs: this.commandTimeoutMs,
        },
        async () =>
          recordOf(
            await this.client.eval(
              INCREMENT_SCRIPT,
              2,
              counter,
              `${counter}:blocked`,
              String(ttl),
              String(limit),
              String(blockDuration),
            ),
          ),
      );
    } catch (error: unknown) {
      if (error instanceof RateLimiterUnavailableError) {
        throw new ServiceUnavailableException('Service temporarily unavailable', { cause: error });
      }
      throw error;
    }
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

function recordOf(reply: unknown): ThrottlerStorageRecord {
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
