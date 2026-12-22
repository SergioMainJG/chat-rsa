import { DEFAULT_LOCALE, LOCALE_COOKIE, LOCALE_QUERY, LOCALES } from '@chat-rsa/contracts/i18n';
import { KeyvValkey } from '@keyv/valkey';
import { AuthenticationModule } from '@nestjs/authentication';
import { AuthorizationModule } from '@nestjs/authorization';
import { CacheModule } from '@nestjs/cache-manager';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { DrizzleModule } from '@nestjs/drizzle';
import { EventEmitterModule } from '@nestjs/event-emitter';
import {
  AcceptLanguageLocaleResolver,
  CookieLocaleResolver,
  I18nModule,
  JsonI18nLoader,
  QueryLocaleResolver,
} from '@nestjs/i18n';
import { IdempotencyModule } from '@nestjs/idempotency';
import { createObserveModule } from '@nestjs/observe';
import { OutboxModule } from '@nestjs/outbox';
import { ResilienceModule } from '@nestjs/resilience';
import { ServeStaticModule } from '@nestjs/serve-static';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { drizzle } from 'drizzle-orm/node-postgres';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { API_PREFIX } from './app.setup.js';
import { AuthModule } from './auth/auth.module.js';
import { HttpErrorFilter } from './common/filters/http-exception.filter.js';
import { type Env, validateEnv } from './config/env.config.js';
import { schema } from './database/schema.js';
import { HealthModule } from './health/health.module.js';
import { LocaleRedirectModule } from './i18n/locale-redirect.module.js';
import { MessagingModule } from './messaging/messaging.module.js';

export const { ObserveInstrument, ObserveModule } = createObserveModule();

/** `apps/api/public`, from both `src/` (tests) and `dist/` (build). */
const DEFAULT_STATIC_ROOT = fileURLToPath(new URL('../public', import.meta.url));
const I18N_DIR = fileURLToPath(new URL('./i18n', import.meta.url));

@Module({
  imports: [
    ConfigModule.forRoot({ cache: true, isGlobal: true, validate: validateEnv }),
    EventEmitterModule.forRoot(),
    ResilienceModule.forRoot({
      presets: {
        db: { retry: 2, timeout: '5s' },
      },
    }),
    IdempotencyModule.forRoot({ allowInMemoryStorage: true }),
    OutboxModule.forRoot({ allowInMemoryStorage: true, relay: { enabled: false } }),
    DrizzleModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        connection: normalizePgConnectionUrl(config.get('DATABASE_URL', { infer: true })),
        drizzle,
        schema,
      }),
    }),
    CacheModule.registerAsync({
      inject: [ConfigService],
      isGlobal: true,
      useFactory: (config: ConfigService<Env, true>): { stores?: KeyvValkey[] } => {
        const valkeyUrl = config.get('VALKEY_URL', { infer: true });
        return valkeyUrl ? { stores: [new KeyvValkey(valkeyUrl)] } : {};
      },
    }),
    ThrottlerModule.forRoot([{ limit: 120, name: 'default', ttl: 60_000 }]),
    // AuthenticationModule MUST be imported before AuthorizationModule so guards run in order.
    AuthenticationModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => {
        const logN = config.get('AUTH_PASSWORD_LOG_N', { infer: true });
        return logN ? { password: { logN } } : {};
      },
    }),
    AuthorizationModule.forRoot(),
    I18nModule.forRoot({
      defaultLocale: DEFAULT_LOCALE,
      loader: new JsonI18nLoader({ path: I18N_DIR }),
      resolvers: [
        new QueryLocaleResolver(LOCALE_QUERY),
        new CookieLocaleResolver(LOCALE_COOKIE),
        new AcceptLanguageLocaleResolver(),
      ],
      supportedLocales: [...LOCALES],
    }),
    ObserveModule.forRoot({
      appKey: process.env.OBSERVE_APP_KEY ?? 'YOUR_APP_KEY',
      appSecret: process.env.OBSERVE_APP_SECRET ?? 'YOUR_APP_SECRET',
      serviceId: 'api',
    }),
    ServeStaticModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => {
        const staticRoot = config.get('STATIC_ROOT', { infer: true }) ?? DEFAULT_STATIC_ROOT;
        const apiExclude = [`/${API_PREFIX}/{*path}`];
        return [
          ...LOCALES.map((locale) => ({
            exclude: apiExclude,
            rootPath: join(staticRoot, locale),
            serveRoot: `/${locale}`,
          })),
          {
            exclude: apiExclude,
            renderPath: '/_static_assets_only_',
            rootPath: join(staticRoot, DEFAULT_LOCALE),
            serveStaticOptions: { index: false, maxAge: '1d' },
          },
        ];
      },
    }),
    AuthModule,
    HealthModule,
    LocaleRedirectModule,
    MessagingModule,
  ],
  providers: [
    { provide: APP_FILTER, useClass: HttpErrorFilter },
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule {}

/**
 * Upgrades `sslmode=prefer|require|verify-ca` to explicit `verify-full` so pg-connection-string
 * preserves its current TLS verification semantics without emitting the v3 deprecation warning.
 */
function normalizePgConnectionUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const sslMode = parsed.searchParams.get('sslmode');
    if (
      (sslMode === 'prefer' || sslMode === 'require' || sslMode === 'verify-ca') &&
      !parsed.searchParams.has('uselibpqcompat')
    ) {
      parsed.searchParams.set('sslmode', 'verify-full');
      return parsed.toString();
    }
  } catch {
    // Non-URL connection strings pass through unchanged.
  }
  return raw;
}
