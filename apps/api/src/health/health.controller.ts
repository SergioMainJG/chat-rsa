import type { Cache } from 'cache-manager';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { Public } from '@nestjs/authentication';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Controller, Get, Inject, Logger } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import {
  HealthCheck,
  type HealthCheckResult,
  HealthCheckService,
  HealthIndicatorService,
} from '@nestjs/terminus';
import { SkipThrottle } from '@nestjs/throttler';
import { sql } from 'drizzle-orm';

/**
 * Liveness (`/api/health`) and PostgreSQL + Valkey readiness (`/api/health/ready`) probes. A failed
 * check answers a fixed message; the driver's error (hosts, users) is only logged (S9 B9).
 */
@Controller('health')
@Public()
@SkipThrottle()
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(
    private readonly health: HealthCheckService,
    private readonly indicator: HealthIndicatorService,
    @InjectDrizzle() private readonly db: NodePgDatabase,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  @Get()
  @HealthCheck()
  async check(): Promise<HealthCheckResult> {
    return this.health.check([]);
  }

  @Get('ready')
  @HealthCheck()
  async ready(): Promise<HealthCheckResult> {
    return this.health.check([
      async () => {
        const check = this.indicator.check('postgres');
        try {
          await this.db.execute(sql`SELECT 1`);
          return check.up();
        } catch (error: unknown) {
          this.logger.error(`PostgreSQL readiness check failed: ${describe(error)}`);
          return check.down({ message: 'PostgreSQL unavailable' });
        }
      },
      async () => {
        const check = this.indicator.check('cache');
        try {
          await this.cache.set('health:ping', '1', 5000);
          await this.cache.get('health:ping');
          return check.up();
        } catch (error: unknown) {
          this.logger.error(`Cache readiness check failed: ${describe(error)}`);
          return check.down({ message: 'Cache unavailable' });
        }
      },
    ]);
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
