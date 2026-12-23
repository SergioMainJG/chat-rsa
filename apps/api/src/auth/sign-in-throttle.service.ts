import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { BucketPolicy } from '../common/rate-limit/token-bucket.js';
import type { Env } from '../config/env.config.js';

import { TooManyRequestsException } from '../common/http/too-many-requests.exception.js';
import {
  RATE_LIMITER,
  RateLimiter,
  RateLimiterUnavailableError,
} from '../common/rate-limit/rate-limiter.js';

/**
 * One token bucket per account name (`signin:<name>`, A2), so guessing one account's password is
 * slow from any IP. Configured by `RATE_LIMIT_SIGNIN_CAPACITY` (default 10) and
 * `RATE_LIMIT_SIGNIN_REFILL` (tokens per second, default 1/30).
 */
@Injectable()
export class SignInThrottle {
  private readonly logger = new Logger(SignInThrottle.name);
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
   * Gives back the attempt `spend` took, when the check never ran because hashing was at capacity
   * (R13: an overload never consumes account attempts). Best effort: the request is refused either
   * way, and a limiter that cannot answer has already logged it.
   */
  async giveBack(name: string): Promise<void> {
    try {
      await this.limiter.giveBack(`signin:${name}`, this.policy);
    } catch (error: unknown) {
      if (!(error instanceof RateLimiterUnavailableError)) {
        this.logger.error('Sign-in attempt could not be given back', error);
      }
    }
  }

  /**
   * Spends one attempt for `name`, known or not, before its password is checked, so the throttle
   * says nothing about which names exist. Someone can slow down sign-in for a known name (accepted,
   * as in the legacy app). An empty bucket is a 429 with `Retry-After`.
   *
   * A limiter that does not answer (Valkey down or past its 1 s command timeout, R14) fails closed
   * with 503 `Service temporarily unavailable`: the attempt cannot be counted, so the password is
   * never checked and no session is created. 503 rather than 429, because the account is not the
   * cause and nothing tells when it will work again.
   */
  async spend(name: string): Promise<void> {
    let attempt;
    try {
      attempt = await this.limiter.take(`signin:${name}`, this.policy);
    } catch (error: unknown) {
      if (error instanceof RateLimiterUnavailableError) {
        throw new ServiceUnavailableException('Service temporarily unavailable', { cause: error });
      }
      throw error;
    }
    if (!attempt.allowed) {
      throw new TooManyRequestsException('Too many sign-in attempts', attempt.retryAfterSeconds);
    }
  }
}
