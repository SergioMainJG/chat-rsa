import type { PublicUser } from '@chat-rsa/contracts/auth';
import type { App } from 'supertest/types.js';

import { ConflictException, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import type { UserRow } from '../src/database/schema.js';

import { APP_OPTIONS, configureApp } from '../src/app.setup.js';
import { type CreateUserInput, USERS_REPOSITORY, type UsersRepository } from '../src/auth/users.repository.js';
import { isolateThrottler } from './support/isolated-throttler.js';

/** The default `APP_ORIGINS` entry for `PORT` 3000: cookie-authenticated unsafe requests need it (S9 B8). */
const ORIGIN = 'http://localhost:3000';

class InMemoryUsersRepository implements UsersRepository {
  private nextId = 1;
  private readonly rows = new Map<number, UserRow>();

  async create(input: CreateUserInput): Promise<PublicUser> {
    for (const existing of this.rows.values()) {
      if (existing.name === input.name) {
        throw new ConflictException('User already exists');
      }
    }
    const id = this.nextId;
    this.nextId += 1;
    this.rows.set(id, {
      id,
      name: input.name,
      password: input.passwordHash,
      termsAcceptedAt: new Date(),
      termsVersion: input.termsVersion,
    });
    return { id, name: input.name };
  }

  async findById(id: number): Promise<null | UserRow> {
    return this.rows.get(id) ?? null;
  }

  async findByName(name: string): Promise<null | UserRow> {
    for (const row of this.rows.values()) {
      if (row.name === name) {
        return row;
      }
    }
    return null;
  }

  async updatePasswordHash(id: number, passwordHash: string): Promise<void> {
    const row = this.rows.get(id);
    if (row) {
      this.rows.set(id, { ...row, password: passwordHash });
    }
  }
}

const STRONG_PASSWORD = 'C0rrect-H0rse-Battery-Staple!99';

function extractCookieHeader(headers: Record<string, unknown>): string {
  return getSetCookies(headers)
    .map((entry) => entry.split(';')[0])
    .join('; ');
}

function getSetCookies(headers: Record<string, unknown>): string[] {
  const raw = headers['set-cookie'];
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string');
  }
  return typeof raw === 'string' ? [raw] : [];
}

describe('Auth lifecycle (e2e)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.AUTH_PASSWORD_LOG_N = '10';
    const { AppModule } = await import('../src/app.module.js');

    const moduleRef = await isolateThrottler(Test.createTestingModule({ imports: [AppModule] }))
      .overrideProvider(USERS_REPOSITORY)
      .useValue(new InMemoryUsersRepository())
      .compile();

    app = configureApp(moduleRef.createNestApplication<INestApplication<App>>({ ...APP_OPTIONS, logger: false }));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    delete process.env.AUTH_PASSWORD_LOG_N;
  });

  it('rejects weak password and missing terms with structured FieldError[]', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/auth/sign-up')
      .send({ name: 'alice', password: 'password123' })
      .expect(400);

    expect(res.body).toMatchObject({
      message: 'Validation failed',
      statusCode: 400,
    });
    expect(res.body.errors).toEqual(
      expect.arrayContaining([
        { field: 'password', message: 'Password is too weak' },
        { field: 'acceptedTerms', message: 'You must accept the terms and conditions' },
      ]),
    );
    expect(res.headers['x-correlation-id']).toBeTruthy();
  });

  it('signs up, sets HttpOnly session + hint cookies, and blocks duplicate username with 409', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/auth/sign-up')
      .send({ acceptedTerms: true, name: 'alice', password: STRONG_PASSWORD })
      .expect(201);

    expect(res.body).toEqual({ user: { id: 1, name: 'alice' } });
    const cookies = getSetCookies(res.headers);
    expect(cookies.some((c) => c.startsWith('chat_rsa_session=') && c.includes('HttpOnly'))).toBe(true);
    expect(cookies.some((c) => c.startsWith('chat_rsa_session_hint=') && !c.includes('HttpOnly'))).toBe(true);

    await request(app.getHttpServer())
      .post('/api/auth/sign-up')
      .send({ acceptedTerms: true, name: 'alice', password: STRONG_PASSWORD })
      .expect(409);
  });

  it('rejects invalid credentials on sign-in with 401 and succeeds with valid credentials', async () => {
    await request(app.getHttpServer())
      .post('/api/auth/sign-in')
      .send({ name: 'alice', password: 'wrong-password' })
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/auth/sign-in')
      .send({ name: 'nobody', password: STRONG_PASSWORD })
      .expect(401);

    const ok = await request(app.getHttpServer())
      .post('/api/auth/sign-in')
      .send({ name: 'alice', password: STRONG_PASSWORD })
      .expect(200);
    expect(ok.body).toEqual({ user: { id: 1, name: 'alice' } });
  });

  it('protects GET /api/users/:name, refreshes sessions, and revokes on sign-out', async () => {
    await request(app.getHttpServer()).get('/api/users/alice').expect(401);

    const signIn = await request(app.getHttpServer())
      .post('/api/auth/sign-in')
      .send({ name: 'alice', password: STRONG_PASSWORD })
      .expect(200);

    const cookieHeader = extractCookieHeader(signIn.headers);

    const lookup = await request(app.getHttpServer()).get('/api/users/alice').set('Cookie', cookieHeader).expect(200);
    expect(lookup.body).toEqual({ id: 1, name: 'alice' });

    await request(app.getHttpServer()).get('/api/users/unknown').set('Cookie', cookieHeader).expect(404);

    const refreshed = await request(app.getHttpServer())
      .post('/api/auth/refresh')
      .set('Cookie', cookieHeader)
      .set('Origin', ORIGIN)
      .expect(200);
    expect(refreshed.body).toEqual({ user: { id: 1, name: 'alice' } });

    const signedOut = await request(app.getHttpServer())
      .post('/api/auth/sign-out')
      .set('Cookie', cookieHeader)
      .set('Origin', ORIGIN)
      .expect(204);
    const cleared = getSetCookies(signedOut.headers);
    expect(cleared.length).toBeGreaterThanOrEqual(2);
    expect(cleared.every((c) => c.includes('Max-Age=0'))).toBe(true);

    // Revoked session must be rejected immediately.
    await request(app.getHttpServer()).get('/api/users/alice').set('Cookie', cookieHeader).expect(401);
  });

  it('always clears session cookies on sign-out even when the token is missing', async () => {
    const res = await request(app.getHttpServer()).post('/api/auth/sign-out').expect(401);
    const cleared = getSetCookies(res.headers);
    expect(cleared.length).toBeGreaterThanOrEqual(2);
    expect(cleared.every((c) => c.includes('Max-Age=0'))).toBe(true);
  });
});
