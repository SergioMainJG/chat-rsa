import { inject, InjectionToken } from '@angular/core';

/** Where the messaging services report what they cannot surface in the UI. Never pass plaintext. */
export type MessagingLogger = {
  readonly warn: (message: string) => void;
};

/** Optional override (tests); without it the browser console is used. */
export const MESSAGING_LOGGER = new InjectionToken<MessagingLogger>('MESSAGING_LOGGER');

const CONSOLE_LOGGER: MessagingLogger = {
  warn: (message) => {
    // eslint-disable-next-line no-console -- the browser console is the web app's only log sink
    console.warn(message);
  },
};

export function injectMessagingLogger(): MessagingLogger {
  return inject(MESSAGING_LOGGER, { optional: true }) ?? CONSOLE_LOGGER;
}
