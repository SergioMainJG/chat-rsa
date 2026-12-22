import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Module } from '@nestjs/common';

import { createRateLimiter, RATE_LIMITER } from './rate-limiter.js';

/**
 * Exports `RATE_LIMITER`: token buckets in Valkey when the cache uses it (`VALKEY_URL`), in process
 * memory otherwise, keyed `rl:<key>`. Every module that spends buckets (auth, messaging) imports
 * this one module, so the process has one limiter.
 */
@Module({
  exports: [RATE_LIMITER],
  providers: [{ inject: [CACHE_MANAGER], provide: RATE_LIMITER, useFactory: createRateLimiter }],
})
export class RateLimitModule {}
