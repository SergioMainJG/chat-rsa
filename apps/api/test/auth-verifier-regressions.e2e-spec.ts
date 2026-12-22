import { PasswordHasher } from '@nestjs/authentication';

import {
  BoundedPasswordHasher,
  MAX_DERIVATION_MEMORY_BYTES,
  PasswordDerivationLimiter,
} from '../src/auth/password-hasher.js';
import { TooManyRequestsException } from '../src/common/http/too-many-requests.exception.js';
import { InMemoryRateLimiter } from '../src/common/rate-limit/rate-limiter.js';
import { type BucketState, takeToken } from '../src/common/rate-limit/token-bucket.js';
import { validateEnv } from '../src/config/env.config.js';
import { createGate } from './support/gate.js';

// The T7a verifier's probes (L13), kept as regression tests for B1, B2 and A2.

/** A fresh `Bun.password.hash` argon2id hash (m=64 MiB, t=2, p=1) of FRESH_PASSWORD. */
const FRESH_BUN_HASH =
  '$argon2id$v=19$m=65536,t=2,p=1$deXgTWvscvChEPxrNwScT73EYAucfxeWkYmxIyHV7M4$YamKiKcYf8KhxJu30ayFA/0vgKecLXhh6dYLZGTxhqY';
const FRESH_PASSWORD = 'Fresh-Bun-Probe-1!';
const HASH_TAIL = FRESH_BUN_HASH.slice(FRESH_BUN_HASH.indexOf('$', 20));

/** Fills a 2-slot, 1-waiting limiter, checks the next run is refused, and returns the peak concurrency. */
async function peakOfFullLimiter(limiter: PasswordDerivationLimiter): Promise<number> {
  const gate = createGate();
  let running = 0;
  let peak = 0;
  const task = async (): Promise<void> => {
    running += 1;
    peak = Math.max(peak, running);
    await gate.promise;
    running -= 1;
  };
  const held = [limiter.run(task), limiter.run(task), limiter.run(task)];
  await expect(limiter.run(task)).rejects.toBeInstanceOf(TooManyRequestsException);
  gate.release();
  await Promise.all(held);
  return peak;
}

describe('T7a verifier regressions (S9 B1, B2, A2)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('B1 limiter: failed or refused derivations leak no slot', async () => {
    const limiter = new PasswordDerivationLimiter(2, 1);
    const failures = await Promise.allSettled(
      [1, 2, 3].map(async () =>
        limiter.run(async () => {
          throw new Error('derivation failed');
        }),
      ),
    );
    expect(failures.every((failure) => failure.status === 'rejected')).toBe(true);

    // Twice: the second round shows the failures and the refusal left every slot free.
    expect(await peakOfFullLimiter(limiter)).toBe(2);
    expect(await peakOfFullLimiter(limiter)).toBe(2);
  });

  it('B1 hasher: logN 17 is refused and no derivation needs more than 64 MiB, even for oversized stored hashes', async () => {
    expect(() => new BoundedPasswordHasher(new PasswordDerivationLimiter(), { logN: 17 })).toThrow(RangeError);
    const seen: Array<{ logN: number; r: number }> = [];
    // `derive` is private: reach it through a structural view of the prototype.
    type Derive = (...args: unknown[]) => unknown;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- private method spy
    const prototype = PasswordHasher.prototype as unknown as { derive: Derive };
    const { derive } = prototype;
    vi.spyOn(prototype, 'derive').mockImplementation(function (this: unknown, ...args: unknown[]) {
      const params = args[3];
      if (typeof params === 'object' && params !== null && 'logN' in params && 'r' in params) {
        seen.push({ logN: Number(params.logN), r: Number(params.r) });
      }
      return derive.apply(this, args);
    });
    const hasher = new BoundedPasswordHasher(new PasswordDerivationLimiter(), { logN: 16 });

    expect(
      await hasher.verify(
        'pw',
        '$scrypt$ln=18,r=8,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      ),
    ).toBe(false);
    expect(
      await hasher.verify(
        'pw',
        '$scrypt$ln=14,r=32,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      ),
    ).toBe(false);
    // An unknown user has no stored hash, so the dummy hash is checked.
    const storedHashes = new Map<string, string>();
    expect(await hasher.verify('pw', storedHashes.get('nobody'))).toBe(false);

    expect(seen.length).toBeGreaterThan(0);
    for (const params of seen) {
      expect(128 * 2 ** params.logN * params.r).toBeLessThanOrEqual(MAX_DERIVATION_MEMORY_BYTES);
    }
  }, 60_000);

  it('B2: a fresh Bun.password argon2id hash verifies; abusive argon2 parameters are refused quickly', async () => {
    const hasher = new BoundedPasswordHasher(new PasswordDerivationLimiter(), { logN: 16 });
    expect(await hasher.verify(FRESH_PASSWORD, FRESH_BUN_HASH)).toBe(true);
    expect(await hasher.verify('wrong', FRESH_BUN_HASH)).toBe(false);

    for (const header of [
      'm=4194304,t=2,p=1',
      'm=65536,t=999,p=1',
      'm=65536,t=2,p=255',
      'm=0,t=2,p=1',
      'm=9999999999,t=2,p=1',
      'm=65537,t=2,p=1',
    ]) {
      const started = Date.now();
      // eslint-disable-next-line no-await-in-loop -- one timing per header
      const verified = await hasher.verify(FRESH_PASSWORD, `$argon2id$v=19$${header}${HASH_TAIL}`);
      expect({ elapsedUnder3s: Date.now() - started < 3000, header, verified }).toEqual({
        elapsedUnder3s: true,
        header,
        verified: false,
      });
    }
    expect(await hasher.verify(FRESH_PASSWORD, FRESH_BUN_HASH.replace('$argon2id$', '$argon2i$'))).toBe(false);
  }, 60_000);

  it.each([
    ['AUTH_PASSWORD_LOG_N', '17'],
    ['AUTH_PASSWORD_LOG_N', '9'],
    ['AUTH_PASSWORD_LOG_N', 'abc'],
    ['AUTH_PASSWORD_LOG_N', '12.5'],
    ['RATE_LIMIT_SIGNIN_CAPACITY', '0'],
    ['RATE_LIMIT_SIGNIN_CAPACITY', '1.5'],
    ['RATE_LIMIT_SIGNIN_REFILL', '0'],
    ['RATE_LIMIT_SIGNIN_REFILL', '-1'],
    ['RATE_LIMIT_SIGNIN_REFILL', 'x'],
    ['RATE_LIMIT_SIGNIN_REFILL', ''],
  ])('the env schema refuses %s=%s', (key, value) => {
    expect(() => validateEnv({ [key]: value, NODE_ENV: 'test' })).toThrow();
  });

  it('the env defaults keep the legacy sign-in bucket and no scrypt override', () => {
    const env = validateEnv({ NODE_ENV: 'test' });
    expect(env.RATE_LIMIT_SIGNIN_CAPACITY).toBe(10);
    expect(env.RATE_LIMIT_SIGNIN_REFILL).toBeCloseTo(1 / 30);
    expect(env.AUTH_PASSWORD_LOG_N).toBeUndefined();
  });

  it('A2: the in-memory limiter answers exactly like takeToken', async () => {
    let now = 1_000_000;
    const limiter = new InMemoryRateLimiter(() => now);
    const policy = { capacity: 3, refillPerSecond: 1 / 30 };
    let state: BucketState | null = null;
    for (const step of [0, 0, 0, 0, 1000, 30_000, 0, 0]) {
      now += step;
      // eslint-disable-next-line no-await-in-loop -- each take depends on the previous one
      const actual = await limiter.take('signin:x', policy);
      const expected = takeToken(state, policy, now);
      ({ state } = expected);
      expect(actual).toEqual(expected);
    }
  });
});
