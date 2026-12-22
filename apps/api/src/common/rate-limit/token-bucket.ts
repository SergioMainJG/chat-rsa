/**
 * Token bucket, ported unchanged from the legacy `src/backend/shared/domain/token-bucket.ts` so
 * both apps spend and refill a bucket the same way (and share `rl:<key>` buckets in Valkey).
 */

/** `capacity` is the burst, `refillPerSecond` the sustained rate. */
export type BucketPolicy = {
  readonly capacity: number;
  readonly refillPerSecond: number;
};

/**
 * How far ahead of the current clock a stored timestamp may stay. Instances whose clocks disagree,
 * or a clock that jumps, can leave a timestamp in the future; it is pulled back to at most this far
 * ahead, so a forward jump locks a bucket out for at most this long and a backward one refills at
 * most this much early.
 */
export const CLOCK_SKEW_TOLERANCE_MS = 5000;

export type BucketState = {
  readonly tokens: number;
  readonly updatedAt: number;
};

export type TakeOutcome = {
  readonly allowed: boolean;
  /** Whole seconds until one token is available; 0 when allowed. */
  readonly retryAfterSeconds: number;
  readonly state: BucketState;
};

/** How long a bucket takes to be full again, after which a missing key means the same thing. */
export function bucketTtlMs(policy: BucketPolicy): number {
  return (
    Math.max(1000, Math.ceil((policy.capacity / policy.refillPerSecond) * 1000)) +
    CLOCK_SKEW_TOLERANCE_MS
  );
}

/**
 * Pure token-bucket step. A missing state is a full bucket; a clock that moves backwards adds
 * nothing and keeps the newest timestamp (at most `CLOCK_SKEW_TOLERANCE_MS` ahead), so moving
 * forward again only refills time not counted yet. `retryAfterSeconds` includes the wait until that
 * timestamp, when refilling starts again.
 */
export function takeToken(
  state: BucketState | null,
  policy: BucketPolicy,
  nowMs: number,
  cost = 1,
): TakeOutcome {
  const previous = state ?? { tokens: policy.capacity, updatedAt: nowMs };
  const elapsedSeconds = Math.max(0, nowMs - previous.updatedAt) / 1000;
  const updatedAt = Math.min(Math.max(previous.updatedAt, nowMs), nowMs + CLOCK_SKEW_TOLERANCE_MS);
  const tokens = Math.min(
    policy.capacity,
    previous.tokens + elapsedSeconds * policy.refillPerSecond,
  );
  if (tokens >= cost) {
    return {
      allowed: true,
      retryAfterSeconds: 0,
      state: { tokens: tokens - cost, updatedAt },
    };
  }
  return {
    allowed: false,
    retryAfterSeconds: Math.max(
      1,
      Math.ceil((cost - tokens) / policy.refillPerSecond + (updatedAt - nowMs) / 1000),
    ),
    state: { tokens, updatedAt },
  };
}
