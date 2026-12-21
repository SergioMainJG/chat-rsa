import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

import { ConfigService } from '@nestjs/config';

import { requestContextMiddleware } from './common/request-context/request-context.js';
import { type Env, parseTrustedOrigins } from './config/env.config.js';
import { UNPREFIXED_PAGE_ROUTES } from './i18n/locale-redirect.controller.js';

/** Every API route lives under this prefix; the static frontend never answers it. */
export const API_PREFIX = 'api';

const PERMISSIONS_POLICY = 'camera=(), geolocation=(), microphone=(), payment=(), usb=()';

function permissionsPolicyMiddleware(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Permissions-Policy', PERMISSIONS_POLICY);
  next();
}

/** Shared by `main.ts` and the e2e tests so both run the same HTTP setup. */
export function configureApp<T extends INestApplication>(app: T): T {
  const config = app.get(ConfigService<Env, true>);
  const isProduction = config.get('NODE_ENV', { infer: true }) === 'production';
  const trustedOrigins = parseTrustedOrigins(config.get('APP_ORIGINS', { infer: true }));

  app.useSecurityHeaders({
    contentSecurityPolicy: {
      directives: {
        'base-uri': ["'none'"],
        'connect-src': ["'self'"],
        'default-src': ["'self'"],
        'font-src': ["'self'", 'data:'],
        'form-action': ["'self'"],
        'frame-ancestors': ["'none'"],
        'img-src': ["'self'", 'data:'],
        'object-src': ["'none'"],
        'script-src': ["'self'"],
        'script-src-attr': ["'none'"],
        'style-src': ["'self'", "'unsafe-inline'"],
        ...(isProduction ? { 'upgrade-insecure-requests': true } : {}),
      },
      useDefaults: false,
    },
    crossOriginOpenerPolicy: { policy: 'same-origin' },
    referrerPolicy: { policy: 'no-referrer' },
    strictTransportSecurity: { includeSubDomains: false, maxAge: 31_536_000 },
    xFrameOptions: { action: 'deny' },
  });

  app.enableCsrfProtection(trustedOrigins.length > 0 ? { trustedOrigins } : undefined);
  app.enableCors({
    credentials: true,
    origin: trustedOrigins.length > 0 ? trustedOrigins : false,
  });

  app.use(permissionsPolicyMiddleware);
  app.use(requestContextMiddleware);

  app.setGlobalPrefix(API_PREFIX, { exclude: UNPREFIXED_PAGE_ROUTES });
  app.enableShutdownHooks();
  return app;
}
