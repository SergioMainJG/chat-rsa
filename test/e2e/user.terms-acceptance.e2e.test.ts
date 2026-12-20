import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import type { ErrorResponse } from '../../src/shared/contracts/error.contract.ts';

import { CURRENT_TERMS_VERSION } from '../../src/backend/user/domain/user.terms.ts';
import { applyUserSchema } from '../../src/backend/user/infrastructure/user.schema.ts';
import { type AuthServer, startAuthServer, STRONG_PASSWORD } from '../support/auth-server.test-support.ts';

// Sign-up requires accepting the terms and records which version and when (odd/tasks/terms-acceptance.md).

let app: AuthServer;

beforeAll(async () => {
  app = await startAuthServer();
});

afterAll(async () => {
  await app.close();
});

const TERMS_REQUIRED = { field: 'acceptedTerms', message: 'You must accept the terms and conditions' };

describe('POST /api/auth/sign-up without accepting the terms', () => {
  test.each([
    ['missing', undefined],
    ['false', false],
    ['the string "true"', 'true'],
    ['the number 1', 1],
    ['null', null],
    ['an array', [true]],
    ['the checkbox raw value "on"', 'on'],
    ['an object', {}],
  ])('refuses acceptedTerms %s with 400, no session and no stored user', async (_, acceptedTerms) => {
    const name = app.freshName('terms');
    const body =
      acceptedTerms === undefined
        ? { name, password: STRONG_PASSWORD }
        : { acceptedTerms, name, password: STRONG_PASSWORD };

    const response = await app.post('/api/auth/sign-up', body);
    const payload: ErrorResponse = await response.json();
    const [row] = await app.sql`SELECT count(*)::int AS count FROM users WHERE name = ${name}`;

    expect(response.status).toBe(400);
    expect(payload.errors).toEqual([TERMS_REQUIRED]);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(row).toEqual({ count: 0 });
  });
});

describe('POST /api/auth/sign-up accepting the terms', () => {
  test('stores the current terms version and when it was accepted', async () => {
    const name = app.freshName('terms');

    const response = await app.post('/api/auth/sign-up', { acceptedTerms: true, name, password: STRONG_PASSWORD });
    const [row] = await app.sql`
      SELECT terms_version, terms_accepted_at > now() - interval '1 minute' AS accepted_recently
      FROM users WHERE name = ${name}
    `;

    expect(response.status).toBe(201);
    expect(row).toEqual({ accepted_recently: true, terms_version: CURRENT_TERMS_VERSION });
  });

  test('ignores client-supplied termsVersion and termsAcceptedAt', async () => {
    const name = app.freshName('termsspoof');

    const response = await app.post('/api/auth/sign-up', {
      acceptedTerms: true,
      name,
      password: STRONG_PASSWORD,
      termsAcceptedAt: '1999-01-01T00:00:00.000Z',
      termsVersion: '1999-01-01',
    });
    const [row] = await app.sql`
      SELECT terms_version, terms_accepted_at > now() - interval '1 minute' AS accepted_recently
      FROM users WHERE name = ${name}
    `;

    expect(response.status).toBe(201);
    expect(row).toEqual({ accepted_recently: true, terms_version: CURRENT_TERMS_VERSION });
  });

  test('sign-in still works without the field', async () => {
    const name = app.freshName('terms');
    await app.post('/api/auth/sign-up', { acceptedTerms: true, name, password: STRONG_PASSWORD });

    const response = await app.post('/api/auth/sign-in', { name, password: STRONG_PASSWORD });

    expect(response.status).toBe(200);
  });
});

test('a user created before terms acceptance keeps NULL when the schema is applied again', async () => {
  const name = app.freshName('termslegacy');
  await app.sql`INSERT INTO users (name, password) VALUES (${name}, 'hash')`;

  await applyUserSchema(app.sql);
  const [row] = await app.sql`SELECT terms_version, terms_accepted_at FROM users WHERE name = ${name}`;

  expect(row).toEqual({ terms_accepted_at: null, terms_version: null });
});
