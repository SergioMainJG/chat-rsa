import type { Cache } from '@nestjs/cache-manager';

import { KeyvValkey } from '@keyv/valkey';

import {
  type BucketPolicy,
  type BucketState,
  bucketTtlMs,
  CLOCK_SKEW_TOLERANCE_MS,
  type TakeOutcome,
  takeToken,
} from './token-bucket.js';

/** Same prefix as the legacy app, so its tooling (the k6 runner's refills) finds the buckets. */
export const RATE_LIMIT_KEY_PREFIX = 'rl:';

/** Injection token for the shared `RateLimiter`. */
export const RATE_LIMITER = Symbol('RATE_LIMITER');

/** Takes one token from the bucket named `key`; every adapter applies `takeToken`'s math. */
export abstract class RateLimiter {
  abstract take(key: string, policy: BucketPolicy): Promise<TakeOutcome>;
}

/** Past this many buckets, the in-memory limiter drops the ones that would be full again. */
const IN_MEMORY_SWEEP_THRESHOLD = 10_000;

type StoredBucket = { readonly expiresAt: number; readonly state: BucketState };

/**
 * Process-local buckets, for a single instance without Valkey (development and tests). A bucket is
 * dropped once it would be full again, which never changes an outcome (a missing one is full).
 */
export class InMemoryRateLimiter extends RateLimiter {
  private readonly buckets = new Map<string, StoredBucket>();

  constructor(private readonly now: () => number = Date.now) {
    super();
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- in-memory adapter of an async port
  override async take(key: string, policy: BucketPolicy): Promise<TakeOutcome> {
    const nowMs = this.now();
    if (this.buckets.size >= IN_MEMORY_SWEEP_THRESHOLD) {
      for (const [stored, bucket] of this.buckets) {
        if (bucket.expiresAt <= nowMs) {
          this.buckets.delete(stored);
        }
      }
    }
    const current = this.buckets.get(key);
    const previous = current && current.expiresAt > nowMs ? current.state : null;
    const outcome = takeToken(previous, policy, nowMs);
    this.buckets.set(key, { expiresAt: nowMs + bucketTtlMs(policy), state: outcome.state });
    return outcome;
  }
}

/**
 * `takeToken` in Lua (the legacy `ValkeyRateLimiter` script, unchanged), so the
 * read-refill-take-write step is atomic per key. A missing key is a full bucket. The clock is
 * Valkey's own `TIME` (milliseconds), so every app instance shares one clock. Numbers travel as
 * `%.17g` strings because Valkey truncates Lua numbers to integers.
 */
const TAKE_SCRIPT = `
local capacity = tonumber(ARGV[1])
local refill = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local ttl = tonumber(ARGV[4])
local tolerance = tonumber(ARGV[5])
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local stored = redis.call('HMGET', KEYS[1], 'tokens', 'updatedAt')
local tokens = tonumber(stored[1])
local updated = tonumber(stored[2])
if tokens == nil or updated == nil then
  tokens = capacity
  updated = now
end
tokens = math.min(capacity, tokens + (math.max(0, now - updated) / 1000) * refill)
local stamped = math.min(math.max(updated, now), now + tolerance)
local stamp = string.format('%.17g', stamped)
local allowed = 0
local retry = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
else
  retry = math.max(1, math.ceil((cost - tokens) / refill + (stamped - now) / 1000))
end
local text = string.format('%.17g', tokens)
redis.call('HSET', KEYS[1], 'tokens', text, 'updatedAt', stamp)
redis.call('PEXPIRE', KEYS[1], ttl)
return { allowed, retry, text, stamp }
`;

/** The iovalkey client behind the cache's `KeyvValkey` store. */
export type ValkeyClient = KeyvValkey['client'];

/** Token buckets shared by every instance through Valkey, keyed `rl:<key>`. */
export class ValkeyRateLimiter extends RateLimiter {
  constructor(private readonly client: ValkeyClient) {
    super();
  }

  override async take(key: string, policy: BucketPolicy): Promise<TakeOutcome> {
    const reply: unknown = await this.client.eval(
      TAKE_SCRIPT,
      1,
      `${RATE_LIMIT_KEY_PREFIX}${key}`,
      String(policy.capacity),
      String(policy.refillPerSecond),
      '1',
      String(bucketTtlMs(policy)),
      String(CLOCK_SKEW_TOLERANCE_MS),
    );
    return outcomeOf(reply);
  }
}

/**
 * Buckets in Valkey when the cache is backed by it (`VALKEY_URL`), so every instance shares them;
 * otherwise process-local ones.
 */
export function createRateLimiter(cache: Cache): RateLimiter {
  for (const keyv of cache.stores) {
    const adapter: unknown = keyv.store;
    if (adapter instanceof KeyvValkey) {
      return new ValkeyRateLimiter(adapter.client);
    }
  }
  return new InMemoryRateLimiter();
}

function outcomeOf(reply: unknown): TakeOutcome {
  if (!Array.isArray(reply) || reply.length !== 4) {
    throw new Error('Unexpected rate limiter reply from Valkey');
  }
  const items: readonly unknown[] = reply;
  const [allowed, retryAfterSeconds, tokens, updatedAt] = items;
  if (
    typeof allowed !== 'number' ||
    typeof retryAfterSeconds !== 'number' ||
    typeof tokens !== 'string' ||
    typeof updatedAt !== 'string'
  ) {
    throw new TypeError('Unexpected rate limiter reply from Valkey');
  }
  return {
    allowed: allowed === 1,
    retryAfterSeconds,
    state: { tokens: Number(tokens), updatedAt: Number(updatedAt) },
  };
}
