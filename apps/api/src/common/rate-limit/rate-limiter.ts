import type { Cache } from '@nestjs/cache-manager';

import { KeyvValkey } from '@keyv/valkey';
import { Logger } from '@nestjs/common';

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

/**
 * Takes `cost` tokens (default 1) from the bucket named `key`, or none when fewer are left; every
 * adapter applies `takeToken`'s math. `giveBack` returns tokens a refused follow-up step should not
 * have cost (never past capacity).
 */
export abstract class RateLimiter {
  abstract giveBack(key: string, policy: BucketPolicy, amount?: number): Promise<void>;
  abstract take(key: string, policy: BucketPolicy, cost?: number): Promise<TakeOutcome>;
}

/**
 * A limiter that could not answer (Valkey timed out or failed). Callers fail closed: the request is
 * refused, never let through.
 */
export class RateLimiterUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RateLimiterUnavailableError';
  }
}

/** Most buckets the in-memory limiter holds; past it the least recently used one is dropped. */
export const MAX_IN_MEMORY_BUCKETS = 10_000;

/** How often, at most, the in-memory limiter drops the buckets that are full again. */
export const IN_MEMORY_SWEEP_INTERVAL_MS = 60_000;

export type InMemoryRateLimiterOptions = {
  readonly maxBuckets?: number;
  readonly sweepIntervalMs?: number;
};

type StoredBucket = { readonly expiresAt: number; readonly state: BucketState };

/**
 * Process-local buckets, for a single instance without Valkey (development and tests). A bucket is
 * dropped once it would be full again, which never changes an outcome (a missing one is full), by a
 * sweep that runs at most once per `sweepIntervalMs`, so a take does not scan every bucket (R16).
 * At most `maxBuckets` are held: the map keeps them in order of last use, and past the cap the
 * least recently used one is dropped, which refills it (the price of a memory bound under a flood
 * of distinct keys).
 */
export class InMemoryRateLimiter extends RateLimiter {
  private readonly buckets = new Map<string, StoredBucket>();
  private lastSweepAt = Number.NEGATIVE_INFINITY;
  private readonly maxBuckets: number;
  private readonly sweepIntervalMs: number;

  constructor(
    private readonly now: () => number = Date.now,
    {
      maxBuckets = MAX_IN_MEMORY_BUCKETS,
      sweepIntervalMs = IN_MEMORY_SWEEP_INTERVAL_MS,
    }: InMemoryRateLimiterOptions = {},
  ) {
    super();
    this.maxBuckets = maxBuckets;
    this.sweepIntervalMs = sweepIntervalMs;
  }

  /** Buckets held right now. */
  get size(): number {
    return this.buckets.size;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- in-memory adapter of an async port
  override async giveBack(key: string, policy: BucketPolicy, amount = 1): Promise<void> {
    const nowMs = this.now();
    const previous = this.current(key, nowMs);
    if (!previous) {
      // A missing bucket is already full.
      return;
    }
    const refilled = takeToken(previous, policy, nowMs, 0).state;
    this.store(key, nowMs, policy, {
      tokens: Math.min(policy.capacity, refilled.tokens + amount),
      updatedAt: refilled.updatedAt,
    });
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- in-memory adapter of an async port
  override async take(key: string, policy: BucketPolicy, cost = 1): Promise<TakeOutcome> {
    const nowMs = this.now();
    this.sweep(nowMs);
    const outcome = takeToken(this.current(key, nowMs), policy, nowMs, cost);
    this.store(key, nowMs, policy, outcome.state);
    return outcome;
  }

  private current(key: string, nowMs: number): BucketState | null {
    const stored = this.buckets.get(key);
    return stored && stored.expiresAt > nowMs ? stored.state : null;
  }

  private store(key: string, nowMs: number, policy: BucketPolicy, state: BucketState): void {
    // Re-inserted so the map's order stays the order of last use.
    this.buckets.delete(key);
    this.buckets.set(key, { expiresAt: nowMs + bucketTtlMs(policy), state });
    for (const oldest of this.buckets.keys()) {
      if (this.buckets.size <= this.maxBuckets) {
        break;
      }
      this.buckets.delete(oldest);
    }
  }

  private sweep(nowMs: number): void {
    if (nowMs - this.lastSweepAt < this.sweepIntervalMs) {
      return;
    }
    this.lastSweepAt = nowMs;
    for (const [stored, bucket] of this.buckets) {
      if (bucket.expiresAt <= nowMs) {
        this.buckets.delete(stored);
      }
    }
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

/**
 * Gives `amount` tokens back to an existing bucket after refilling it to Valkey's clock, never past
 * capacity, keeping its timestamp rules. A missing key is already full and stays missing.
 */
const GIVE_BACK_SCRIPT = `
local capacity = tonumber(ARGV[1])
local refill = tonumber(ARGV[2])
local amount = tonumber(ARGV[3])
local ttl = tonumber(ARGV[4])
local tolerance = tonumber(ARGV[5])
local stored = redis.call('HMGET', KEYS[1], 'tokens', 'updatedAt')
local tokens = tonumber(stored[1])
local updated = tonumber(stored[2])
if tokens == nil or updated == nil then
  return 0
end
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
tokens = math.min(capacity, tokens + (math.max(0, now - updated) / 1000) * refill + amount)
local stamped = math.min(math.max(updated, now), now + tolerance)
redis.call('HSET', KEYS[1], 'tokens', string.format('%.17g', tokens), 'updatedAt', string.format('%.17g', stamped))
redis.call('PEXPIRE', KEYS[1], ttl)
return 1
`;

/**
 * How long one rate-limiter command may wait for Valkey (R14). Past it the command fails closed
 * with `RateLimiterUnavailableError`, so a request never hangs on a Valkey that does not answer.
 */
export const VALKEY_COMMAND_TIMEOUT_MS = 1000;

export type BoundedValkeyCommandOptions = {
  /** What is logged and thrown: the command and the key prefix kind only, never a full key. */
  readonly label: string;
  readonly logger: Logger;
  readonly timeoutMs: number;
};

export type ValkeyRateLimiterOptions = {
  readonly commandTimeoutMs?: number;
};

/** The iovalkey client behind the cache's `KeyvValkey` store. */
export type ValkeyClient = KeyvValkey['client'];

/**
 * Token buckets shared by every instance through Valkey, keyed `rl:<key>`. Every command is bounded
 * by `commandTimeoutMs`; a timeout, an error or an unexpected reply is logged (with the bucket kind
 * only, e.g. `signin:`, never the rest of the key) and rejects with `RateLimiterUnavailableError`.
 * A timed-out command may still run in Valkey later; it can only spend, never grant, a token.
 */
export class ValkeyRateLimiter extends RateLimiter {
  private readonly commandTimeoutMs: number;
  private readonly logger = new Logger(ValkeyRateLimiter.name);

  constructor(
    private readonly client: ValkeyClient,
    { commandTimeoutMs = VALKEY_COMMAND_TIMEOUT_MS }: ValkeyRateLimiterOptions = {},
  ) {
    super();
    this.commandTimeoutMs = commandTimeoutMs;
  }

  override async giveBack(key: string, policy: BucketPolicy, amount = 1): Promise<void> {
    await this.run('giveBack', key, async () =>
      this.client.eval(
        GIVE_BACK_SCRIPT,
        1,
        `${RATE_LIMIT_KEY_PREFIX}${key}`,
        String(policy.capacity),
        String(policy.refillPerSecond),
        String(amount),
        String(bucketTtlMs(policy)),
        String(CLOCK_SKEW_TOLERANCE_MS),
      ),
    );
  }

  override async take(key: string, policy: BucketPolicy, cost = 1): Promise<TakeOutcome> {
    return this.run('take', key, async () =>
      outcomeOf(
        await this.client.eval(
          TAKE_SCRIPT,
          1,
          `${RATE_LIMIT_KEY_PREFIX}${key}`,
          String(policy.capacity),
          String(policy.refillPerSecond),
          String(cost),
          String(bucketTtlMs(policy)),
          String(CLOCK_SKEW_TOLERANCE_MS),
        ),
      ),
    );
  }

  private async run<T>(command: string, key: string, task: () => Promise<T>): Promise<T> {
    return boundedValkeyCommand(
      {
        label: `Rate limiter ${command} on ${RATE_LIMIT_KEY_PREFIX}${bucketKind(key)}`,
        logger: this.logger,
        timeoutMs: this.commandTimeoutMs,
      },
      task,
    );
  }
}

/**
 * Runs one Valkey command (`task`) for at most `timeoutMs` (R14). A timeout, an error or a reply
 * `task` rejects is logged once and rejects with `RateLimiterUnavailableError` (the original error
 * as `cause`), so every caller fails closed. Shared by the rate limiter and the HTTP throttler.
 */
export async function boundedValkeyCommand<T>(
  { label, logger, timeoutMs }: BoundedValkeyCommandOptions,
  task: () => Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new RateLimiterUnavailableError(`${label} timed out after ${String(timeoutMs)} ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([task(), timeout]);
  } catch (error: unknown) {
    const failure =
      error instanceof RateLimiterUnavailableError
        ? error
        : new RateLimiterUnavailableError(`${label} failed`, { cause: error });
    const reason = error instanceof Error && error !== failure ? `: ${error.message}` : '';
    logger.error(`${failure.message}${reason}; refusing the request`);
    throw failure;
  } finally {
    clearTimeout(timer);
  }
}

/** The bucket kind (`signin:`, `ip:`, `user:`, `frame:`), without the name, id or address after it. */
function bucketKind(key: string): string {
  const colon = key.indexOf(':');
  return colon === -1 ? '' : key.slice(0, colon + 1);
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
