import { randomBytes } from 'node:crypto';

/** CSP directive values: a list of sources, or `true` for a directive without one. */
export type CspDirectives = Readonly<Record<string, readonly string[] | true>>;

/** Random bytes in a style nonce: 128 bits, the CSP minimum. */
const NONCE_BYTES = 16;

/**
 * The one Content-Security-Policy of the app. Every response gets it through
 * `app.useSecurityHeaders()`; an HTML page gets it again with `styleNonce`, so `style-src` also
 * admits the <style> elements Angular and @angular/cdk inject at runtime with that nonce (S9
 * advisory, owner: "Nonce por request (CSP_NONCE)"). No response allows `'unsafe-inline'`.
 */
export function contentSecurityPolicyDirectives(options: {
  isProduction: boolean;
  styleNonce?: string;
}): CspDirectives {
  return {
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
    'style-src': options.styleNonce ? ["'self'", `'nonce-${options.styleNonce}'`] : ["'self'"],
    ...(options.isProduction ? { 'upgrade-insecure-requests': true as const } : {}),
  };
}

/** Same format as `app.useSecurityHeaders()` (`name sources` joined by `;`). */
export function serializeContentSecurityPolicy(directives: CspDirectives): string {
  return Object.entries(directives)
    .map(([name, sources]) => (sources === true ? name : `${name} ${sources.join(' ')}`))
    .join(';');
}

/** A fresh nonce for one HTML response: CSPRNG bytes in base64, never derived from the request. */
export function createCspNonce(): string {
  return randomBytes(NONCE_BYTES).toString('base64');
}
