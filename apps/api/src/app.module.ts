import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { createObserveModule } from '@nestjs/observe';
import { ServeStaticModule } from '@nestjs/serve-static';
import { fileURLToPath } from 'node:url';

import { API_PREFIX } from './app.setup.js';
import { type Env, validateEnv } from './config/env.config.js';
import { HealthModule } from './health/health.module.js';

export const { ObserveInstrument, ObserveModule } = createObserveModule();

/** `apps/api/public`, from both `src/` (tests) and `dist/` (build). */
const DEFAULT_STATIC_ROOT = fileURLToPath(new URL('../public', import.meta.url));

@Module({
  imports: [
    ConfigModule.forRoot({ cache: true, isGlobal: true, validate: validateEnv }),
    ObserveModule.forRoot({
      appKey: process.env.OBSERVE_APP_KEY ?? 'YOUR_APP_KEY',
      appSecret: process.env.OBSERVE_APP_SECRET ?? 'YOUR_APP_SECRET',
      serviceId: 'api',
    }),
    ServeStaticModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => [
        {
          exclude: [`/${API_PREFIX}/{*path}`],
          rootPath: config.get('STATIC_ROOT', { infer: true }) ?? DEFAULT_STATIC_ROOT,
        },
      ],
    }),
    HealthModule,
  ],
})
export class AppModule {}
