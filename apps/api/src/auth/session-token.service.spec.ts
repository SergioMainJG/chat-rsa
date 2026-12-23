import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';

import { SessionTokenService } from './session-token.service.js';

const SESSION_ID = '0b4d6a52-7f0e-4c8e-9d7e-3a1f2b6c9e10';

async function serviceWith(get: (key: string) => Promise<string | undefined>): Promise<SessionTokenService> {
  const moduleRef = await Test.createTestingModule({
    providers: [
      SessionTokenService,
      { provide: ConfigService, useValue: { get: () => 'x'.repeat(32) } },
      { provide: CACHE_MANAGER, useValue: { get } },
    ],
  }).compile();
  return moduleRef.get(SessionTokenService);
}

describe('SessionTokenService revocation store failures (S9 R21)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fails closed and logs the store failure without the session id', async () => {
    const warnings = vi.spyOn(Logger.prototype, 'warn').mockImplementation(vi.fn<() => void>());
    const service = await serviceWith(async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:6380');
    });

    expect(await service.isRevoked(SESSION_ID)).toBe(true);
    expect(warnings).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warnings.mock.calls[0]);
    expect(logged).toContain('revocation store failed');
    expect(logged).toContain('ECONNREFUSED');
    expect(logged).not.toContain(SESSION_ID);
  });

  it('logs nothing when the store answers', async () => {
    const warnings = vi.spyOn(Logger.prototype, 'warn').mockImplementation(vi.fn<() => void>());
    const service = await serviceWith(async () => '1');

    expect(await service.isRevoked(SESSION_ID)).toBe(true);
    expect(warnings).not.toHaveBeenCalled();
  });
});
