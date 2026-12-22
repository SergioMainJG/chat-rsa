import type { App } from 'supertest/types.js';

import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { type INestApplication, Logger } from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import { TerminusModule } from '@nestjs/terminus';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { HealthController } from './health.controller.js';

const DB_FAILURE = 'password authentication failed for user "chat" at 10.0.0.5:5432';
const CACHE_FAILURE = 'connect ECONNREFUSED 10.0.0.6:6379';

describe('GET /health/ready (S9 B9)', () => {
  let app: INestApplication<App>;
  const db = { execute: vi.fn<() => Promise<unknown>>() };
  const cache = { get: vi.fn<() => Promise<unknown>>(), set: vi.fn<() => Promise<unknown>>() };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [HealthController],
      imports: [TerminusModule],
      providers: [
        { provide: getDrizzleToken(), useValue: db },
        { provide: CACHE_MANAGER, useValue: cache },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('answers 503 without the raw PostgreSQL and Valkey errors, and logs them server-side', async () => {
    db.execute.mockRejectedValueOnce(new Error(DB_FAILURE));
    cache.set.mockRejectedValueOnce(new Error(CACHE_FAILURE));
    const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(vi.fn());

    const res = await request(app.getHttpServer()).get('/health/ready').expect(503);

    expect(res.body).toEqual({
      details: {
        cache: { message: 'Cache unavailable', status: 'down' },
        postgres: { message: 'PostgreSQL unavailable', status: 'down' },
      },
      error: {
        cache: { message: 'Cache unavailable', status: 'down' },
        postgres: { message: 'PostgreSQL unavailable', status: 'down' },
      },
      info: {},
      status: 'error',
    });
    const messages = logged.mock.calls.map((call) => String(call[0]));
    expect(messages).toContain(`PostgreSQL readiness check failed: ${DB_FAILURE}`);
    expect(messages).toContain(`Cache readiness check failed: ${CACHE_FAILURE}`);
  });

  it('still answers 200 when both are up', async () => {
    db.execute.mockResolvedValueOnce([]);
    cache.set.mockResolvedValueOnce('OK');
    cache.get.mockResolvedValueOnce('1');

    const res = await request(app.getHttpServer()).get('/health/ready').expect(200);

    expect(res.body).toMatchObject({
      details: { cache: { status: 'up' }, postgres: { status: 'up' } },
      status: 'ok',
    });
  });
});
