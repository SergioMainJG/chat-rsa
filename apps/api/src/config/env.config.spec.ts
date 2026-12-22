import { parseTrustedOrigins, validateEnv } from './env.config.js';

const SECRET = 'a-very-long-development-jwt-secret-over-32-chars';
const PRODUCTION = {
  DATABASE_URL: 'postgres://app:pw@db.internal:5432/chat',
  JWT_SECRET: 'a-very-long-production-jwt-secret-key-over-32-chars',
  NODE_ENV: 'production',
  VALKEY_URL: 'redis://cache.internal:6379',
};
/** `env` without `key`, as `process.env` has no key for an unset variable. */
function without(env: Record<string, string>, key: string): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => name !== key));
}

const BASE_DEFAULTS = {
  APP_ORIGINS: 'http://localhost:3000,http://127.0.0.1:3000',
  DATABASE_URL: 'postgres://chat:chat@localhost:5433/chat',
  JWT_SECRET: SECRET,
  NODE_ENV: 'development',
  PORT: 3000,
  RATE_LIMIT_FRAME_CAPACITY: 30,
  RATE_LIMIT_FRAME_REFILL: 10,
  RATE_LIMIT_IP_CAPACITY: 120,
  RATE_LIMIT_IP_REFILL: 20,
  RATE_LIMIT_SIGNIN_CAPACITY: 10,
  RATE_LIMIT_SIGNIN_REFILL: 1 / 30,
  RATE_LIMIT_USER_CAPACITY: 60,
  RATE_LIMIT_USER_REFILL: 10,
  SESSION_MAX_AGE_SECONDS: 604_800,
  SOCKET_MAX_PER_USER: 5,
};

describe('validateEnv', () => {
  it('applies the defaults when only JWT_SECRET is set', () => {
    expect(validateEnv({ JWT_SECRET: SECRET })).toEqual(BASE_DEFAULTS);
  });

  it('parses PORT and takes the production URLs as given', () => {
    expect(validateEnv({ ...PRODUCTION, PORT: '8080' })).toEqual({
      ...BASE_DEFAULTS,
      ...PRODUCTION,
      APP_ORIGINS: 'http://localhost:8080,http://127.0.0.1:8080',
      PORT: 8080,
    });
  });

  // S9 advisory: no development fallback; only NODE_ENV=test may run without JWT_SECRET (legacy).
  it.each([{}, { NODE_ENV: 'development' }, without(PRODUCTION, 'JWT_SECRET')])(
    'refuses to start without JWT_SECRET outside tests (%o)',
    (env) => {
      expect(() => validateEnv(env)).toThrow(new TypeError('JWT_SECRET must be set to at least 32 characters'));
    },
  );

  it('refuses a JWT_SECRET shorter than 32 characters, even in tests', () => {
    expect(() => validateEnv({ JWT_SECRET: 'x'.repeat(31), NODE_ENV: 'test' })).toThrow(
      new TypeError('JWT_SECRET must be set to at least 32 characters'),
    );
  });

  it('falls back to a test-only secret under NODE_ENV=test', () => {
    const env = validateEnv({ NODE_ENV: 'test' });
    expect(env.JWT_SECRET.length).toBeGreaterThanOrEqual(32);
    expect(env.NODE_ENV).toBe('test');
  });

  // S9 B11 / advisory: production has no chat:chat database default and needs Valkey.
  it.each([
    ['DATABASE_URL', 'Invalid environment: DATABASE_URL is required in production'],
    ['VALKEY_URL', 'Invalid environment: VALKEY_URL is required in production'],
  ])('refuses to start in production without %s', (key, message) => {
    expect(() => validateEnv(without(PRODUCTION, key))).toThrow(new TypeError(message));
  });

  it('drops variables the schema does not declare', () => {
    expect(validateEnv({ JWT_SECRET: SECRET, PATH: '/usr/bin', PORT: '3001' })).toEqual({
      ...BASE_DEFAULTS,
      APP_ORIGINS: 'http://localhost:3001,http://127.0.0.1:3001',
      PORT: 3001,
    });
  });

  it('keeps STATIC_ROOT, APP_ORIGINS, and VALKEY_URL when set', () => {
    expect(
      validateEnv({
        APP_ORIGINS: 'https://a.example, https://b.example',
        JWT_SECRET: SECRET,
        STATIC_ROOT: '/srv/public',
        VALKEY_URL: 'redis://localhost:6380',
      }),
    ).toEqual({
      ...BASE_DEFAULTS,
      APP_ORIGINS: 'https://a.example, https://b.example',
      STATIC_ROOT: '/srv/public',
      VALKEY_URL: 'redis://localhost:6380',
    });
  });

  it.each([
    [{ PORT: 'abc' }, /PORT/u],
    [{ PORT: '70000' }, /PORT/u],
    [{ NODE_ENV: 'staging' }, /NODE_ENV/u],
    [{ STATIC_ROOT: '' }, /STATIC_ROOT/u],
    [{ APP_ORIGINS: '' }, /APP_ORIGINS/u],
    [{ JWT_SECRET: 'too-short' }, /JWT_SECRET/u],
    // B1: logN 17 would need 128 MiB per derivation, over the legacy 64 MiB budget.
    [{ AUTH_PASSWORD_LOG_N: '17' }, /AUTH_PASSWORD_LOG_N/u],
    [{ AUTH_PASSWORD_LOG_N: '9' }, /AUTH_PASSWORD_LOG_N/u],
    [{ RATE_LIMIT_SIGNIN_CAPACITY: '0' }, /RATE_LIMIT_SIGNIN_CAPACITY/u],
    [{ RATE_LIMIT_SIGNIN_CAPACITY: '2.5' }, /RATE_LIMIT_SIGNIN_CAPACITY/u],
    [{ RATE_LIMIT_SIGNIN_REFILL: '0' }, /RATE_LIMIT_SIGNIN_REFILL/u],
    [{ RATE_LIMIT_SIGNIN_REFILL: 'fast' }, /RATE_LIMIT_SIGNIN_REFILL/u],
    [{ RATE_LIMIT_IP_CAPACITY: '0' }, /RATE_LIMIT_IP_CAPACITY/u],
    [{ RATE_LIMIT_USER_REFILL: '0' }, /RATE_LIMIT_USER_REFILL/u],
    [{ RATE_LIMIT_FRAME_CAPACITY: '1.5' }, /RATE_LIMIT_FRAME_CAPACITY/u],
    [{ SOCKET_MAX_PER_USER: '0' }, /SOCKET_MAX_PER_USER/u],
  ])('fails fast on %o', (env, message) => {
    expect(() => validateEnv({ JWT_SECRET: SECRET, ...env })).toThrow(message);
  });

  it('reads the per-account sign-in bucket and the scrypt cost when set', () => {
    expect(
      validateEnv({
        AUTH_PASSWORD_LOG_N: '16',
        JWT_SECRET: SECRET,
        RATE_LIMIT_SIGNIN_CAPACITY: '3',
        RATE_LIMIT_SIGNIN_REFILL: '0.5',
      }),
    ).toEqual({
      ...BASE_DEFAULTS,
      AUTH_PASSWORD_LOG_N: 16,
      RATE_LIMIT_SIGNIN_CAPACITY: 3,
      RATE_LIMIT_SIGNIN_REFILL: 0.5,
    });
  });

  it('reads the Socket.IO handshake, frame and connection limits when set', () => {
    expect(
      validateEnv({
        JWT_SECRET: SECRET,
        RATE_LIMIT_FRAME_CAPACITY: '3',
        RATE_LIMIT_FRAME_REFILL: '0.001',
        RATE_LIMIT_IP_CAPACITY: '500',
        RATE_LIMIT_IP_REFILL: '50',
        RATE_LIMIT_USER_CAPACITY: '7',
        RATE_LIMIT_USER_REFILL: '2',
        SOCKET_MAX_PER_USER: '2',
      }),
    ).toEqual({
      ...BASE_DEFAULTS,
      RATE_LIMIT_FRAME_CAPACITY: 3,
      RATE_LIMIT_FRAME_REFILL: 0.001,
      RATE_LIMIT_IP_CAPACITY: 500,
      RATE_LIMIT_IP_REFILL: 50,
      RATE_LIMIT_USER_CAPACITY: 7,
      RATE_LIMIT_USER_REFILL: 2,
      SOCKET_MAX_PER_USER: 2,
    });
  });
});

describe('parseTrustedOrigins', () => {
  it('returns an empty list when unset', () => {
    expect(parseTrustedOrigins()).toEqual([]);
  });

  it('splits and trims comma-separated origins', () => {
    expect(parseTrustedOrigins(' https://a.example , , https://b.example ')).toEqual([
      'https://a.example',
      'https://b.example',
    ]);
  });
});
