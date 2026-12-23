import type { INestApplication, NestApplicationOptions } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

import { ConfigService } from '@nestjs/config';

import { createRequestGuard } from './common/http/request-guard.middleware.js';
import { requestContextMiddleware } from './common/request-context/request-context.js';
import { type Env, parseTrustedOrigins } from './config/env.config.js';
import { UNPREFIXED_PAGE_ROUTES } from './i18n/locale-redirect.controller.js';

/**
 * Options every app is created with (`main.ts` and the e2e tests): no Nest body parsers, so no
 * request body reaches a parser other than `createRequestGuard`'s capped JSON reader (S9 B8).
 */
export const APP_OPTIONS = { bodyParser: false } as const satisfies NestApplicationOptions;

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
        // Legacy was 'none'. The Angular build has `<base href="/es/">` (or `/en/`), and a base
        // element is only honoured when base-uri allows its URL: under 'none' every page logs a CSP
        // violation and relative URLs resolve against the page path instead. 'self' still refuses a
        // foreign base.
        'base-uri': ["'self'"],
        'connect-src': ["'self'"],
        'default-src': ["'self'"],
        // No font-src: the build has no @font-face, so default-src 'self' applies (legacy).
        'form-action': ["'self'"],
        'frame-ancestors': ["'none'"],
        'img-src': ["'self'", 'data:'],
        'object-src': ["'none'"],
        'script-src': ["'self'"],
        'script-src-attr': ["'none'"],
        // 'unsafe-inline' stays until the owner decides (T8: @angular/cdk drag-drop injects a <style>).
        'style-src': ["'self'", "'unsafe-inline'"],
        ...(isProduction ? { 'upgrade-insecure-requests': true } : {}),
      },
      useDefaults: false,
    },
    crossOriginOpenerPolicy: { policy: 'same-origin' },
    referrerPolicy: { policy: 'no-referrer' },
    // Legacy value: no includeSubDomains, so other hosts of the domain are not forced onto HTTPS.
    strictTransportSecurity: { includeSubDomains: false, maxAge: 31_536_000 },
    xFrameOptions: { action: 'deny' },
  });

  app.enableCors({ credentials: true, origin: trustedOrigins });

  app.use(permissionsPolicyMiddleware);
  app.use(requestContextMiddleware);
  // CSRF (legacy origin check) and JSON-only bodies, ahead of the routes; the only body reader, since
  // the app is created with `APP_OPTIONS` (no Nest parsers). It replaces `enableCsrfProtection()`,
  // which also admitted an Origin equal to the Host header.
  app.use(createRequestGuard(trustedOrigins));

  app.setGlobalPrefix(API_PREFIX, { exclude: UNPREFIXED_PAGE_ROUTES });
  app.enableShutdownHooks();
  return app;
}
