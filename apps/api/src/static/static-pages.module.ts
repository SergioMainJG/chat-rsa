import { Logger, Module, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpAdapterHost } from '@nestjs/core';
import { fileURLToPath } from 'node:url';

import type { Env } from '../config/env.config.js';

import { createSpaPagesHandler } from './spa-pages.js';

/** `apps/api/public`, from both `src/` (tests) and `dist/` (build). */
export const DEFAULT_STATIC_ROOT = fileURLToPath(new URL('../../public', import.meta.url));

/**
 * Serves the Angular pages with a per-response CSP style nonce (`createSpaPagesHandler`).
 *
 * Its handler is registered in `onModuleInit`, like `ServeStaticModule`'s, so it runs after the
 * app's and the modules' middleware (security headers, request id, i18n) and before the 404
 * handler. `AppModule` imports this module before `ServeStaticModule`: hooks of modules at the same
 * depth run in import order, so the page handler comes first and `ServeStaticModule` never sends a
 * raw `index.html` (`test/csp-nonce.e2e-spec.ts` pins it).
 */
@Module({})
export class StaticPagesModule implements OnModuleInit {
  private readonly logger = new Logger(StaticPagesModule.name);
  /**
   * Decided when the module is created, like ServeStaticModule's loader: an app built from a
   * compiled testing module has no adapter yet, so neither module serves anything there.
   */
  private readonly serving: boolean;

  constructor(
    private readonly adapterHost: HttpAdapterHost,
    private readonly config: ConfigService<Env, true>,
  ) {
    // Typed as always set; not `instanceof`, which would depend on a single @nestjs/core copy.
    const adapter: unknown = adapterHost.httpAdapter;
    this.serving = adapter !== undefined && adapter !== null;
  }

  onModuleInit(): void {
    if (!this.serving) {
      return;
    }
    const adapter = this.adapterHost.httpAdapter;
    if (adapter.getType() !== 'express') {
      throw new Error('StaticPagesModule needs the Express adapter');
    }
    adapter.use(
      createSpaPagesHandler({
        isProduction: this.config.get('NODE_ENV', { infer: true }) === 'production',
        onMissingPlaceholder: (locale) => {
          this.logger.warn(
            `${locale}/index.html has no ngCspNonce placeholder: styles injected at runtime will be refused by the CSP`,
          );
        },
        onUnreadableDirectory: (directory, error) => {
          const code =
            error instanceof Error && 'code' in error ? String(error.code) : 'unknown error';
          this.logger.warn(
            `Cannot list ${directory} (${code}): its files are answered with the page`,
          );
        },
        staticRoot: staticRoot(this.config),
      }),
    );
  }
}

/** The directory with the Angular build: `STATIC_ROOT`, else `apps/api/public`. */
export function staticRoot(config: ConfigService<Env, true>): string {
  // Typed as always set (validated config), but STATIC_ROOT is optional.
  const configured: string | undefined = config.get('STATIC_ROOT', { infer: true });
  return configured ?? DEFAULT_STATIC_ROOT;
}
