import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Module } from '@nestjs/common';

import { createRateLimiter, RATE_LIMITER } from './rate-limiter.js';

/**
 * Exports `RATE_LIMITER`: token buckets in Valkey when the cache uses it (`VALKEY_URL`), in process
 * memory otherwise. Every adapter keys its buckets `rl:<key>`, so modules that build their own
 * limiter still share the Valkey buckets.
 */
@Module({
  exports: [RATE_LIMITER],
  providers: [{ inject: [CACHE_MANAGER], provide: RATE_LIMITER, useFactory: createRateLimiter }],
})
export class RateLimitModule {}
