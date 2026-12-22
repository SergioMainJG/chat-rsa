import { type } from 'arktype';

const TEST_FALLBACK_JWT_SECRET = 'test-only-jwt-secret-at-least-32-characters-long';
const JWT_SECRET_MIN_LENGTH = 32;
/** The pod's PostgreSQL (`bun run pod:infra`); outside production only. */
const DEVELOPMENT_DATABASE_URL = 'postgres://chat:chat@localhost:5433/chat';

/** Environment the API accepts; undeclared variables are dropped. */
export const EnvSchema = type({
  /**
   * Comma-separated origins allowed for unsafe API requests, CORS and Socket.IO handshakes; the
   * public URL first. Default `http://localhost:<PORT>,http://127.0.0.1:<PORT>` (legacy).
   */
  'APP_ORIGINS?': 'string > 0',
  /**
   * Optional scrypt logN cost override (10..16; default 16). 16 is the ceiling: with r=8 a
   * derivation then needs 64 MiB, the legacy argon2id budget. Tests use lower values for speed.
   */
  'AUTH_PASSWORD_LOG_N?': type('string.integer.parse').to('10 <= number.integer <= 16'),
  /**
   * Required in production; elsewhere defaults to the pod's
   * `postgres://chat:chat@localhost:5433/chat`.
   */
  'DATABASE_URL?': 'string > 0',
  /** Optional direct/unpooled PostgreSQL URL used to apply `sql/index.sql` on startup. */
  'DATABASE_URL_UNPOOLED?': 'string > 0',
  /** At least 32 characters; only `NODE_ENV=test` may leave it unset (test-only fallback). */
  'JWT_SECRET?': 'string',
  NODE_ENV: "'development' | 'production' | 'test' = 'development'",
  'OBSERVE_APP_KEY?': 'string > 0',
  'OBSERVE_APP_SECRET?': 'string > 0',
  PORT: type('string.integer.parse').to('1 <= number.integer <= 65535').default('3000'),
  /** Per-user Socket.IO frame bucket `frame:<userId>` (B4): burst of frames, legacy 30. */
  RATE_LIMIT_FRAME_CAPACITY: type('string.integer.parse')
    .to('1 <= number.integer <= 1000000')
    .default('30'),
  /** Per-user Socket.IO frame bucket: frames refilled per second, legacy 10. */
  RATE_LIMIT_FRAME_REFILL: type('string.numeric.parse').to('0 < number <= 1000000').default('10'),
  /** Per-IP bucket `ip:<ip>` spent by every Socket.IO handshake (B4): burst, legacy 120. */
  RATE_LIMIT_IP_CAPACITY: type('string.integer.parse')
    .to('1 <= number.integer <= 1000000')
    .default('120'),
  /** Per-IP bucket: tokens refilled per second, legacy 20. */
  RATE_LIMIT_IP_REFILL: type('string.numeric.parse').to('0 < number <= 1000000').default('20'),
  /** Per-account sign-in bucket `signin:<name>`: burst of attempts. */
  RATE_LIMIT_SIGNIN_CAPACITY: type('string.integer.parse')
    .to('1 <= number.integer <= 1000000')
    .default('10'),
  /** Per-account sign-in bucket `signin:<name>`: tokens refilled per second (default one per 30 s). */
  RATE_LIMIT_SIGNIN_REFILL: type('string.numeric.parse')
    .to('0 < number <= 1000000')
    .default(String(1 / 30)),
  /** Per-user bucket `user:<id>` spent by every authenticated Socket.IO handshake (B4), legacy 60. */
  RATE_LIMIT_USER_CAPACITY: type('string.integer.parse')
    .to('1 <= number.integer <= 1000000')
    .default('60'),
  /** Per-user bucket: tokens refilled per second, legacy 10. */
  RATE_LIMIT_USER_REFILL: type('string.numeric.parse').to('0 < number <= 1000000').default('10'),
  SESSION_MAX_AGE_SECONDS: type('string.integer.parse')
    .to('60 <= number.integer <= 2592000')
    .default('604800'),
  /** Open Socket.IO connections one user may hold at once (B4); the next one is refused. */
  SOCKET_MAX_PER_USER: type('string.integer.parse').to('1 <= number.integer <= 1000').default('5'),
  /** Directory with the Angular build; defaults to `apps/api/public`. */
  'STATIC_ROOT?': 'string > 0',
  /**
   * Optional comma-separated proxy IPs whose valid `CF-Connecting-IP` is taken as the client IP.
   * `X-Forwarded-For` is never read.
   */
  'TRUSTED_PROXY_IPS?': 'string > 0',
  /**
   * Valkey/Redis URL for the cache, session revocation and rate limits; required in production.
   * Elsewhere, omitted uses in-process stores.
   */
  'VALKEY_URL?': 'string > 0',
}).onUndeclaredKey('delete');

export type Env = typeof EnvSchema.infer & {
  APP_ORIGINS: string;
  DATABASE_URL: string;
  JWT_SECRET: string;
};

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

/**
 * `ConfigModule` validator: returns the parsed env or throws, so the app stops at startup. Like the
 * legacy `loadConfig`: `JWT_SECRET` has no fallback outside `NODE_ENV=test`; production also needs
 * `DATABASE_URL` and `VALKEY_URL` (no local defaults there).
 */
export function validateEnv(raw: Record<string, unknown>): Env {
  const env = EnvSchema(raw);
  if (env instanceof type.errors) {
    throw new TypeError(`Invalid environment: ${env.summary}`);
  }
  const secret = env.JWT_SECRET ?? (env.NODE_ENV === 'test' ? TEST_FALLBACK_JWT_SECRET : '');
  if (secret.length < JWT_SECRET_MIN_LENGTH) {
    throw new TypeError(
      `JWT_SECRET must be set to at least ${String(JWT_SECRET_MIN_LENGTH)} characters`,
    );
  }
  if (env.NODE_ENV === 'production') {
    for (const key of ['DATABASE_URL', 'VALKEY_URL'] as const) {
      if (env[key] === undefined) {
        throw new TypeError(`Invalid environment: ${key} is required in production`);
      }
    }
  }
  return {
    ...env,
    APP_ORIGINS:
      env.APP_ORIGINS ??
      `http://localhost:${String(env.PORT)},http://127.0.0.1:${String(env.PORT)}`,
    DATABASE_URL: env.DATABASE_URL ?? DEVELOPMENT_DATABASE_URL,
    JWT_SECRET: secret,
  };
}
