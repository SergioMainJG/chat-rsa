import { DEFAULT_LOCALE, LOCALE_COOKIE, LOCALE_QUERY, LOCALES } from '@chat-rsa/contracts/i18n';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import {
  AcceptLanguageLocaleResolver,
  CookieLocaleResolver,
  I18nModule,
  JsonI18nLoader,
  QueryLocaleResolver,
} from '@nestjs/i18n';
import { createObserveModule } from '@nestjs/observe';
import { ServeStaticModule } from '@nestjs/serve-static';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { API_PREFIX } from './app.setup.js';
import { type Env, validateEnv } from './config/env.config.js';
import { HealthModule } from './health/health.module.js';
import { LocaleRedirectModule } from './i18n/locale-redirect.module.js';

export const { ObserveInstrument, ObserveModule } = createObserveModule();

/** `apps/api/public`, from both `src/` (tests) and `dist/` (build). */
const DEFAULT_STATIC_ROOT = fileURLToPath(new URL('../public', import.meta.url));
const I18N_DIR = fileURLToPath(new URL('./i18n', import.meta.url));

@Module({
  imports: [
    ConfigModule.forRoot({ cache: true, isGlobal: true, validate: validateEnv }),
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
    HealthModule,
    LocaleRedirectModule,
  ],
})
export class AppModule {}
