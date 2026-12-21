import { parseTrustedOrigins, validateEnv } from './env.config.js';

describe('validateEnv', () => {
  it('applies the defaults when nothing is set', () => {
    expect(validateEnv({})).toEqual({ NODE_ENV: 'development', PORT: 3000 });
  });

  it('parses PORT from its string form and keeps a known NODE_ENV', () => {
    expect(validateEnv({ NODE_ENV: 'production', PORT: '8080' })).toEqual({ NODE_ENV: 'production', PORT: 8080 });
  });

  it('drops variables the schema does not declare', () => {
    expect(validateEnv({ PATH: '/usr/bin', PORT: '3001' })).toEqual({ NODE_ENV: 'development', PORT: 3001 });
  });

  it('keeps STATIC_ROOT and APP_ORIGINS when set', () => {
    expect(validateEnv({ APP_ORIGINS: 'https://a.example, https://b.example', STATIC_ROOT: '/srv/public' })).toEqual({
      APP_ORIGINS: 'https://a.example, https://b.example',
      NODE_ENV: 'development',
      PORT: 3000,
      STATIC_ROOT: '/srv/public',
    });
  });

  it.each([
    [{ PORT: 'abc' }, /PORT/u],
    [{ PORT: '70000' }, /PORT/u],
    [{ NODE_ENV: 'staging' }, /NODE_ENV/u],
    [{ STATIC_ROOT: '' }, /STATIC_ROOT/u],
    [{ APP_ORIGINS: '' }, /APP_ORIGINS/u],
  ])('fails fast on %o', (env, message) => {
    expect(() => validateEnv(env)).toThrow(message);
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
