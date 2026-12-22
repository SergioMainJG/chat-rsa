import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { BucketPolicy } from '../common/rate-limit/token-bucket.js';
import type { Env } from '../config/env.config.js';

import { TooManyRequestsException } from '../common/http/too-many-requests.exception.js';
import { RATE_LIMITER, RateLimiter } from '../common/rate-limit/rate-limiter.js';

/**
 * One token bucket per account name (`signin:<name>`, A2), so guessing one account's password is
 * slow from any IP. Configured by `RATE_LIMIT_SIGNIN_CAPACITY` (default 10) and
 * `RATE_LIMIT_SIGNIN_REFILL` (tokens per second, default 1/30).
 */
@Injectable()
export class SignInThrottle {
  private readonly policy: BucketPolicy;

  constructor(
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
    config: ConfigService<Env, true>,
  ) {
    this.policy = {
      capacity: config.get('RATE_LIMIT_SIGNIN_CAPACITY', { infer: true }),
      refillPerSecond: config.get('RATE_LIMIT_SIGNIN_REFILL', { infer: true }),
    };
  }

  /**
   * Spends one attempt for `name`, known or not, before its password is checked, so the throttle
   * says nothing about which names exist. Someone can slow down sign-in for a known name (accepted,
   * as in the legacy app). An empty bucket is a 429 with `Retry-After`.
   */
  async spend(name: string): Promise<void> {
    const attempt = await this.limiter.take(`signin:${name}`, this.policy);
    if (!attempt.allowed) {
      throw new TooManyRequestsException('Too many sign-in attempts', attempt.retryAfterSeconds);
    }
  }
}
