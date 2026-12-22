import { provideHttpClient, withFetch } from '@angular/common/http';
import { type ApplicationConfig, provideBrowserGlobalErrorListeners } from '@angular/core';
import {
  provideRouter,
  withComponentInputBinding,
  withInMemoryScrolling,
  withViewTransitions,
} from '@angular/router';
import { provideTanStackQuery, QueryClient } from '@tanstack/angular-query';

import { routes } from './app.routes';

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideHttpClient(withFetch()),
    provideTanStackQuery(
      () =>
        new QueryClient({
          defaultOptions: {
            queries: {
              retry: 1,
              staleTime: 10_000,
            },
          },
        }),
    ),
    provideRouter(
      routes,
      withComponentInputBinding(),
      withInMemoryScrolling({ anchorScrolling: 'enabled', scrollPositionRestoration: 'enabled' }),
      // Same-document view transitions: styles.css cross-fades the page (page-out/page-in) and
      // morphs the header brand (view-transition-name: brand); all off for reduced motion.
      withViewTransitions({ skipInitialTransition: true }),
    ),
  ],
};
