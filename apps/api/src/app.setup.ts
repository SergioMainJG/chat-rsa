import type { INestApplication } from '@nestjs/common';

/** Every API route lives under this prefix; the static frontend never answers it. */
export const API_PREFIX = 'api';

/** Shared by `main.ts` and the e2e tests so both run the same HTTP setup. */
export function configureApp<T extends INestApplication>(app: T): T {
  app.setGlobalPrefix(API_PREFIX);
  app.enableShutdownHooks();
  return app;
}
