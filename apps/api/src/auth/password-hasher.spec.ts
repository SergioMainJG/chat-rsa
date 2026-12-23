import { PasswordHasher } from '@nestjs/authentication';
import { hash as hashArgon2 } from '@node-rs/argon2';

import { TooManyRequestsException } from '../common/http/too-many-requests.exception.js';
import {
  BoundedPasswordHasher,
  MAX_CONCURRENT_DERIVATIONS,
  MAX_WAITING_DERIVATIONS,
  PasswordDerivationLimiter,
} from './password-hasher.js';

const PASSWORD = 'C0rrect-H0rse-Battery-Staple!99';

/** A promise that stays pending until `release` is called. */
function createGate(): { readonly promise: Promise<void>; readonly release: () => void } {
  const resolvers: Array<() => void> = [];
  const promise = new Promise<void>((resolve) => {
    resolvers.push(resolve);
  });
  return {
    promise,
    release: () => {
      for (const resolve of resolvers) {
        resolve();
      }
    },
  };
}

describe('BoundedPasswordHasher', () => {
  it('hashes with scrypt at 64 MiB per derivation by default (ln=16, r=8, p=1)', async () => {
    const hasher = new BoundedPasswordHasher(new PasswordDerivationLimiter());
    const encoded = await hasher.hash(PASSWORD);

    expect(encoded).toMatch(/^\$scrypt\$ln=16,r=8,p=1\$/u);
    expect(await hasher.verify(PASSWORD, encoded)).toBe(true);
    expect(await hasher.verify('wrong', encoded)).toBe(false);
  });

  it('refuses a cost over 64 MiB per derivation', () => {
    expect(() => new BoundedPasswordHasher(new PasswordDerivationLimiter(), { logN: 17 })).toThrow(RangeError);
  });

  it('answers false for a stored scrypt hash that would need more than 64 MiB, even with the right password', async () => {
    // 128·2^14·8 = 16 MiB.
    const affordable = await new PasswordHasher({ logN: 14 }).hash(PASSWORD);
    // What the module's default (ln=17) stores: 128 MiB. It is never derived, so tampering is enough.
    const tooExpensive = affordable.replace('ln=14,', 'ln=17,');
    const hasher = new BoundedPasswordHasher(new PasswordDerivationLimiter(), { logN: 10 });

    expect(await hasher.verify(PASSWORD, affordable)).toBe(true);
    expect(await hasher.verify(PASSWORD, tooExpensive)).toBe(false);
  });

  it('verifies legacy argon2id hashes and refuses ones over 64 MiB or not argon2id', async () => {
    const hasher = new BoundedPasswordHasher(new PasswordDerivationLimiter(), { logN: 10 });
    const legacy = await hashArgon2(PASSWORD, { memoryCost: 65_536, timeCost: 2 });
    const tooMuchMemory = await hashArgon2(PASSWORD, { memoryCost: 131_072, timeCost: 1 });

    expect(hasher.isLegacyArgon2(legacy)).toBe(true);
    expect(await hasher.verify(PASSWORD, legacy)).toBe(true);
    expect(await hasher.verify('wrong', legacy)).toBe(false);
    expect(await hasher.verify(PASSWORD, tooMuchMemory)).toBe(false);
    expect(await hasher.verify(PASSWORD, legacy.replace('$argon2id$', '$argon2i$'))).toBe(false);
    // Two argon2 derivations up to 128 MiB: under a parallel suite they outlast the 5 s default.
  }, 20_000);

  it('answers false for an unknown user', async () => {
    const hasher = new BoundedPasswordHasher(new PasswordDerivationLimiter(), { logN: 10 });
    expect(await hasher.verify(PASSWORD, null)).toBe(false);
  });
});

describe('PasswordDerivationLimiter', () => {
  it('runs at most maxConcurrent tasks, queues maxWaiting, and refuses the next with 429', async () => {
    const limiter = new PasswordDerivationLimiter(2, 1);
    let running = 0;
    let peak = 0;
    const gate = createGate();
    const task = async (): Promise<void> => {
      running += 1;
      peak = Math.max(peak, running);
      await gate.promise;
      running -= 1;
    };

    const accepted = [limiter.run(task), limiter.run(task), limiter.run(task)];
    const refused = await limiter.run(task).then(
      () => 'resolved',
      (error: unknown) => error,
    );

    if (!(refused instanceof TooManyRequestsException)) {
      throw new TypeError('Expected a TooManyRequestsException');
    }
    expect(refused.retryAfterSeconds).toBe(1);
    expect(refused.getStatus()).toBe(429);
    gate.release();
    await Promise.all(accepted);
    expect(peak).toBe(2);
    // Slots are freed again afterwards.
    await expect(limiter.run(async () => 'again')).resolves.toBe('again');
  });

  it('defaults to 4 running and 16 waiting', () => {
    const limiter = new PasswordDerivationLimiter();
    expect([limiter.maxConcurrent, limiter.maxWaiting]).toEqual([4, 16]);
    expect([MAX_CONCURRENT_DERIVATIONS, MAX_WAITING_DERIVATIONS]).toEqual([4, 16]);
  });
});
