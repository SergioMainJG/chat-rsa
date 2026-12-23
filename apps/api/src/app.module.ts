import { DEFAULT_LOCALE, LOCALE_COOKIE, LOCALE_QUERY, LOCALES } from '@chat-rsa/contracts/i18n';
import { KeyvValkey } from '@keyv/valkey';
import { AuthenticationModule } from '@nestjs/authentication';
import { AuthorizationModule } from '@nestjs/authorization';
import { type Cache, CACHE_MANAGER, CacheModule } from '@nestjs/cache-manager';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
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
import { ThrottlerModule } from '@nestjs/throttler';
import { drizzle } from 'drizzle-orm/node-postgres';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { API_PREFIX } from './app.setup.js';
import { AuthModule } from './auth/auth.module.js';
import { DEFAULT_SCRYPT_LOG_N } from './auth/password-hasher.js';
import { HttpErrorFilter } from './common/filters/http-exception.filter.js';
import { isObserveConfigured, ProxyThrottlerGuard } from './common/guards/proxy-throttler.guard.js';
import { JsonBodyInterceptor } from './common/http/json-body.interceptor.js';
import { createThrottlerStorage } from './common/rate-limit/throttler-storage.js';
import { type Env, validateEnv } from './config/env.config.js';
import { normalizePgConnectionUrl } from './database/apply-schema.js';
import { schema } from './database/schema.js';
import { HealthModule } from './health/health.module.js';
import { LocaleRedirectModule } from './i18n/locale-redirect.module.js';
import { MessagingModule } from './messaging/messaging.module.js';
import { STATIC_RENDER_PATH } from './static/spa-pages.js';
import { StaticPagesModule, staticRoot } from './static/static-pages.module.js';

export const { ObserveInstrument, ObserveModule } = createObserveModule();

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
    // @nestjs/idempotency 1.0.0 ships only an in-memory store; a Valkey/PostgreSQL one is T7d. The
    // messages table's UNIQUE (sender_id, idempotency_key) still answers every resend with the
    // stored original, on any instance.
    IdempotencyModule.forRoot({ allowInMemoryStorage: true }),
    // The relay publishes `message.new` from the outbox (A1). Its PostgreSQL store is registered
    // by `DrizzleMessagingRepository`; production refuses to start on the in-memory one.
    OutboxModule.forRoot({
      relay: { enabled: true },
      retry: { attempts: 5, backoff: { delay: '200ms', maxDelay: '5s' } },
    }),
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
    // Counters in Valkey when VALKEY_URL is set, so every instance shares them.
    ThrottlerModule.forRootAsync({
      inject: [CACHE_MANAGER],
      useFactory: (cache: Cache) => ({
        storage: createThrottlerStorage(cache),
        throttlers: [{ limit: 120, name: 'default', ttl: 60_000 }],
      }),
    }),
    // AuthenticationModule MUST be imported before AuthorizationModule so guards run in order.
    AuthenticationModule.forRootAsync({
      inject: [ConfigService],
      // AuthService hashes through BoundedPasswordHasher; this module's own PasswordHasher gets the
      // same 64 MiB ceiling, so no derivation in the app needs more (B1).
      useFactory: (config: ConfigService<Env, true>) => ({
        password: {
          logN: config.get('AUTH_PASSWORD_LOG_N', { infer: true }) ?? DEFAULT_SCRYPT_LOG_N,
        },
      }),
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
    ...(isObserveConfigured()
      ? [
          ObserveModule.forRoot({
            appKey: process.env['OBSERVE_APP_KEY'] ?? '',
            appSecret: process.env['OBSERVE_APP_SECRET'] ?? '',
            serviceId: 'api',
          }),
        ]
      : []),
    // Before ServeStaticModule: its page handler must run first (see StaticPagesModule).
    StaticPagesModule,
    // Files of the build only: StaticPagesModule serves every page (index.html with a CSP nonce).
    ServeStaticModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => {
        const root = staticRoot(config);
        const apiExclude = [`/${API_PREFIX}/{*path}`];
        return [
          ...LOCALES.map((locale) => ({
            exclude: apiExclude,
            renderPath: STATIC_RENDER_PATH,
            rootPath: join(root, locale),
            serveRoot: `/${locale}`,
            serveStaticOptions: { index: false },
          })),
          {
            exclude: apiExclude,
            renderPath: STATIC_RENDER_PATH,
            rootPath: join(root, DEFAULT_LOCALE),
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
    { provide: APP_GUARD, useClass: ProxyThrottlerGuard },
    { provide: APP_INTERCEPTOR, useClass: JsonBodyInterceptor },
  ],
})
export class AppModule {}
