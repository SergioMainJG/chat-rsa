import { parseTrustedOrigins, validateEnv } from './env.config.js';

const BASE_DEFAULTS = {
  DATABASE_URL: 'postgres://chat:chat@localhost:5433/chat',
  JWT_SECRET: 'test-only-jwt-secret-at-least-32-characters-long',
  NODE_ENV: 'development',
  PORT: 3000,
  RATE_LIMIT_SIGNIN_CAPACITY: 10,
  RATE_LIMIT_SIGNIN_REFILL: 1 / 30,
  SESSION_MAX_AGE_SECONDS: 604_800,
};

describe('validateEnv', () => {
  it('applies the defaults when nothing is set', () => {
    expect(validateEnv({})).toEqual(BASE_DEFAULTS);
  });

  it('parses PORT and requires JWT_SECRET in production', () => {
    const secret = 'a-very-long-production-jwt-secret-key-over-32-chars';
    expect(validateEnv({ JWT_SECRET: secret, NODE_ENV: 'production', PORT: '8080' })).toEqual({
      ...BASE_DEFAULTS,
      JWT_SECRET: secret,
      NODE_ENV: 'production',
      PORT: 8080,
    });
  });

  it('fails fast in production when JWT_SECRET is missing', () => {
    expect(() => validateEnv({ NODE_ENV: 'production' })).toThrow(/JWT_SECRET/u);
  });

  it('drops variables the schema does not declare', () => {
    expect(validateEnv({ PATH: '/usr/bin', PORT: '3001' })).toEqual({
      ...BASE_DEFAULTS,
      PORT: 3001,
    });
  });

  it('keeps STATIC_ROOT, APP_ORIGINS, and VALKEY_URL when set', () => {
    expect(
      validateEnv({
        APP_ORIGINS: 'https://a.example, https://b.example',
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
  ])('fails fast on %o', (env, message) => {
    expect(() => validateEnv(env)).toThrow(message);
  });

  it('reads the per-account sign-in bucket and the scrypt cost when set', () => {
    expect(
      validateEnv({
        AUTH_PASSWORD_LOG_N: '16',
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
