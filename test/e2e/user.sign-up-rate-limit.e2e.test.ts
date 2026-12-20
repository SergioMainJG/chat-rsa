import { RedisClient } from 'bun';
import { afterAll, beforeAll, expect, test } from 'bun:test';

import { composeApp } from '../../src/backend/app.composition.ts';
import { loadConfig } from '../../src/backend/shared/config/env.config.ts';
import { createPostgresClient } from '../../src/backend/shared/database/postgres.config.ts';
import { createServer } from '../../src/backend/shared/http/app.server.ts';
import { RATE_LIMIT_KEY_PREFIX } from '../../src/backend/shared/rate-limit/rate-limit.valkey.ts';
import { applyUserSchema } from '../../src/backend/user/infrastructure/user.schema.ts';
import { Argon2PasswordHasher } from '../../src/backend/user/infrastructure/user.security.argon2.ts';
import { JoseTokenIssuer } from '../../src/backend/user/infrastructure/user.security.jose.ts';

// F-09 over the real server: POST /api/auth/sign-up spends a per-IP sign-up bucket (default 5, then
// one a minute) on top of the IP bucket, for every attempt, valid or not; sign-in does not spend it.

const PASSWORD = 'correct-Horse-battery-st4ple';
const SECRET = 'e2e-sign-up-rate-limit-secret-32-chars';
const ORIGIN = 'http://localhost:3000';
const config = loadConfig();
const sql = createPostgresClient({ max: 2, url: config.databaseUrl });
const cache = new RedisClient(config.cacheUrl);
const runId = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
/** Every loopback spelling the socket peer may have. */
const SIGNUP_KEYS = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].map(
  (address) => `${RATE_LIMIT_KEY_PREFIX}signup:${address}`,
);
let server: ReturnType<typeof createServer>;

beforeAll(async () => {
  await applyUserSchema(sql);
  await cache.del(...SIGNUP_KEYS);
  const { auth, messaging } = composeApp({
    cache,
    config: { ...config, appOrigins: [ORIGIN], jwtSecret: SECRET },
    hasher: new Argon2PasswordHasher(),
    logger: { error: (error) => console.error(error) },
    sql,
    tokens: new JoseTokenIssuer(SECRET),
  });
  server = createServer({ auth, messaging, port: 0 });
});

afterAll(async () => {
  await server.stop(true);
  await sql`DELETE FROM users WHERE name LIKE ${`srl${runId}%`}`;
  await cache.del(...SIGNUP_KEYS);
  await sql.close();
  cache.close();
});

async function post(path: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(new URL(path, server.url), {
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    method: 'POST',
  });
}

test('the default sign-up bucket refuses the sixth attempt from one IP, valid or not, and sign-in still works', async () => {
  expect(config.rateLimit.signup).toEqual({ capacity: 5, refillPerSecond: 1 / 60 });
  const signUp = async (name: string, password = PASSWORD): Promise<number> => {
    const response = await post('/api/auth/sign-up', { acceptedTerms: true, name, password });
    return response.status;
  };

  // Sequential on purpose: the bucket is spent in order.
  const statuses: number[] = [];
  for (const suffix of ['a', 'b', 'c']) {
    // eslint-disable-next-line no-await-in-loop
    statuses.push(await signUp(`srl${runId}${suffix}`));
  }
  for (const suffix of ['d', 'e']) {
    // eslint-disable-next-line no-await-in-loop
    statuses.push(await signUp(`srl${runId}${suffix}`, 'password'));
  }
  expect(statuses).toEqual([201, 201, 201, 400, 400]);

  const refused = await post('/api/auth/sign-up', {
    acceptedTerms: true,
    name: `srl${runId}f`,
    password: PASSWORD,
  });
  expect(refused.status).toBe(429);
  expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
  const [row] = await sql`SELECT count(*)::int AS count FROM users WHERE name = ${`srl${runId}f`}`;
  expect(row.count).toBe(0);

  const signIn = await post('/api/auth/sign-in', { name: `srl${runId}a`, password: PASSWORD });
  expect(signIn.status).toBe(200);
});
