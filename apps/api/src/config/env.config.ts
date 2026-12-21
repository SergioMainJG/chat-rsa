import { type } from 'arktype';

/** Environment the API accepts; undeclared variables are dropped. */
export const EnvSchema = type({
  /** Comma-separated list of trusted origins for CORS and CSRF protection. */
  'APP_ORIGINS?': 'string > 0',
  NODE_ENV: "'development' | 'production' | 'test' = 'development'",
  PORT: type('string.integer.parse').to('1 <= number.integer <= 65535').default('3000'),
  /** Directory with the Angular build; defaults to `apps/api/public`. */
  'STATIC_ROOT?': 'string > 0',
}).onUndeclaredKey('delete');

export type Env = typeof EnvSchema.infer;

/** Parses comma-separated `APP_ORIGINS` into normalized origin strings. */
export function parseTrustedOrigins(raw?: string): string[] {
  if (!raw) {
    return [];
  }
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** `ConfigModule` validator: returns the parsed env or throws, so the app stops at startup. */
export function validateEnv(raw: Record<string, unknown>): Env {
  const env = EnvSchema(raw);
  if (env instanceof type.errors) {
    throw new TypeError(`Invalid environment: ${env.summary}`);
  }
  return env;
}
