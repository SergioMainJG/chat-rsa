import { PasswordHasher } from '@nestjs/authentication';
import { Logger } from '@nestjs/common';
import { hash as hashArgon2 } from '@node-rs/argon2';

import { BoundedPasswordHasher, PasswordDerivationLimiter } from './password-hasher.js';

const PASSWORD = 'C0rrect-H0rse-Battery-Staple!99';

describe('BoundedPasswordHasher refusals are logged (S9 R15)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('warns with the reason, never the hash or the password, when a stored scrypt hash needs more than 64 MiB', async () => {
    const warnings = vi.spyOn(Logger.prototype, 'warn').mockImplementation(vi.fn());
    const affordable = await new PasswordHasher({ logN: 10 }).hash(PASSWORD);
    const tooExpensive = affordable.replace('ln=10,', 'ln=17,');
    const hasher = new BoundedPasswordHasher(new PasswordDerivationLimiter(), { logN: 10 });

    expect(await hasher.verify(PASSWORD, affordable)).toBe(true);
    expect(warnings).not.toHaveBeenCalled();

    expect(await hasher.verify(PASSWORD, tooExpensive)).toBe(false);
    expect(warnings).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warnings.mock.calls[0]);
    expect(logged).toContain('64 MiB');
    expect(logged).not.toContain(tooExpensive.split('$').at(-1));
    expect(logged).not.toContain(PASSWORD);
  });

  it('warns with the reason when a stored argon2 hash is refused for its parameters', async () => {
    const warnings = vi.spyOn(Logger.prototype, 'warn').mockImplementation(vi.fn());
    const tooMuchMemory = await hashArgon2(PASSWORD, { memoryCost: 131_072, timeCost: 1 });
    const hasher = new BoundedPasswordHasher(new PasswordDerivationLimiter(), { logN: 10 });

    expect(await hasher.verify(PASSWORD, tooMuchMemory)).toBe(false);
    expect(warnings).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warnings.mock.calls[0]);
    expect(logged).toContain('argon2');
    expect(logged).not.toContain(tooMuchMemory.split('$').at(-1));
    expect(logged).not.toContain(PASSWORD);
  });
});
