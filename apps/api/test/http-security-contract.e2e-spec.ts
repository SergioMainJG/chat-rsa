import type { PublicUser } from '@chat-rsa/contracts/auth';
import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';

import { Test, type TestingModule } from '@nestjs/testing';
import { randomInt, randomUUID } from 'node:crypto';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import request from 'supertest';

import { APP_OPTIONS, configureApp } from '../src/app.setup.js';
import { SessionTokenService } from '../src/auth/session-token.service.js';
import { SignInThrottle } from '../src/auth/sign-in-throttle.service.js';
import { USERS_REPOSITORY } from '../src/auth/users.repository.js';
import { RateLimitModule } from '../src/common/rate-limit/rate-limit.module.js';
import { RATE_LIMITER, RateLimiter } from '../src/common/rate-limit/rate-limiter.js';
import { MessagingGateway } from '../src/messaging/messaging.gateway.js';
import { MESSAGING_REPOSITORY } from '../src/messaging/messaging.repository.js';
import { InMemoryMessagingRepository } from './support/in-memory-messaging.repository.js';
import { InMemoryUsersRepository } from './support/in-memory-users.repository.js';
import { isolateThrottler } from './support/isolated-throttler.js';

/** The default `APP_ORIGINS` for `PORT` 3000 (legacy `http://localhost:<PORT>,http://127.0.0.1:<PORT>`). */
const ORIGIN = 'http://localhost:3000';
const STRONG_PASSWORD = 'C0rrect-H0rse-Battery-Staple!99';
const MAX_BODY = 64 * 1024;
const LEGACY_CSP = [
  "base-uri 'self'",
  "connect-src 'self'",
  "default-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "img-src 'self' data:",
  "object-src 'none'",
  "script-src 'self'",
  "script-src-attr 'none'",
  "style-src 'self'",
].join(';');

type RawResponse = { readonly body: string; readonly headers: IncomingHttpHeaders; readonly status: number };

/** Body parsers Express or Nest would install; the app must run none of them (`APP_OPTIONS`). */
const BODY_PARSER_LAYERS = new Set(['jsonParser', 'rawParser', 'textParser', 'urlencodedParser']);

/** The names of the layers of an Express 5 app's router (`app.router.stack`), or `null` when it has none. */
function routerLayerNames(express: unknown): null | string[] {
  const router: unknown = typeof express === 'function' ? Reflect.get(express, 'router') : undefined;
  const stack: unknown = typeof router === 'function' ? Reflect.get(router, 'stack') : undefined;
  if (!Array.isArray(stack)) {
    return null;
  }
  return stack.map((layer: unknown) =>
    typeof layer === 'object' && layer !== null ? String(Reflect.get(layer, 'name')) : '',
  );
}

/** A POST sent with `node:http`, so `path` reaches the server byte for byte (no client normalisation). */
async function rawPost(port: number, path: string, contentType: string, body: string): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        headers: { 'content-length': String(Buffer.byteLength(body)), 'content-type': contentType },
        host: '127.0.0.1',
        method: 'POST',
        path,
        port,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ body: Buffer.concat(chunks).toString('utf8'), headers: res.headers, status: res.statusCode ?? 0 });
        });
        res.on('error', reject);
      },
    );
    // The server may answer (413) before it read the whole body and close the socket.
    req.on('error', reject);
    req.end(body);
  });
}

function setCookies(res: request.Response): string[] {
  const raw: unknown = res.headers['set-cookie'];
  return Array.isArray(raw) ? raw.map(String) : [];
}

describe('HTTP security contract (e2e, S9 B8/B11 and advisories)', () => {
  let app: INestApplication<App>;
  let moduleRef: TestingModule;
  let port: number;
  const users = new InMemoryUsersRepository(randomInt(1_000_000, 1_000_000_000));
  const messaging = new InMemoryMessagingRepository(users);

  async function newUser(): Promise<{ token: string; user: PublicUser }> {
    const user = await users.create({
      name: `sec${randomUUID().replaceAll('-', '').slice(0, 20)}`,
      passwordHash: 'unused',
      termsVersion: 'test',
    });
    const { token } = await app.get(SessionTokenService).issueToken(user);
    return { token, user };
  }

  function server(): App {
    return app.getHttpServer();
  }

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.AUTH_PASSWORD_LOG_N = '10';
    process.env.TRUSTED_PROXY_IPS = '127.0.0.1,::1';
    const { AppModule } = await import('../src/app.module.js');
    moduleRef = await isolateThrottler(Test.createTestingModule({ imports: [AppModule] }))
      .overrideProvider(USERS_REPOSITORY)
      .useValue(users)
      .overrideProvider(MESSAGING_REPOSITORY)
      .useValue(messaging)
      .compile();
    app = configureApp(moduleRef.createNestApplication<INestApplication<App>>({ ...APP_OPTIONS, logger: false }));
    await app.listen(0, '127.0.0.1');
    port = Number(new URL(await app.getUrl()).port);
  });

  afterAll(async () => {
    await app.close();
    delete process.env.AUTH_PASSWORD_LOG_N;
    delete process.env.TRUSTED_PROXY_IPS;
  });

  describe('B8: JSON-only bodies', () => {
    it('answers 415 to a body route sent as text/plain, and stores nothing', async () => {
      const { token, user } = await newUser();
      const peer = await newUser();
      const res = await request(server())
        .post('/api/rooms')
        .set('Cookie', `chat_rsa_session=${token}`)
        .set('Origin', ORIGIN)
        .set('Content-Type', 'text/plain')
        .send(JSON.stringify({ memberIds: [peer.user.id], name: 'plain' }))
        .expect(415);

      expect(res.body).toMatchObject({
        error: 'Unsupported Media Type',
        message: 'Content-Type must be application/json',
        path: '/api/rooms',
        statusCode: 415,
      });
      expect(await messaging.listRoomsForUser(user.id)).toEqual([]);
    });

    it('answers 415 to a body route sent with no body and no Content-Type', async () => {
      const { token, user } = await newUser();
      const res = await request(server()).post('/api/rooms').set('Authorization', `Bearer ${token}`).expect(415);

      expect(res.body).toMatchObject({ message: 'Content-Type must be application/json', statusCode: 415 });
      expect(await messaging.listRoomsForUser(user.id)).toEqual([]);
    });

    it('answers 415 to a urlencoded sign-in and sets no cookie', async () => {
      const res = await request(server())
        .post('/api/auth/sign-in')
        .type('form')
        .send({ name: 'alice', password: STRONG_PASSWORD })
        .expect(415);

      expect(res.body).toMatchObject({ message: 'Content-Type must be application/json', statusCode: 415 });
      expect(res.headers['set-cookie']).toBeUndefined();
    });

    it('answers 413 to a body over 64 KiB, and stores nothing', async () => {
      const { token, user } = await newUser();
      const peer = await newUser();
      const prefix = JSON.stringify({ memberIds: [peer.user.id], name: 'big', pad: '' });
      const body = `${prefix.slice(0, -2)}${'a'.repeat(MAX_BODY + 1 - prefix.length)}"}`;
      expect(Buffer.byteLength(body)).toBe(MAX_BODY + 1);

      const res = await request(server())
        .post('/api/rooms')
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/json')
        .send(body)
        .expect(413);

      expect(res.body).toMatchObject({
        error: 'Payload Too Large',
        message: `Request body must be at most ${String(MAX_BODY)} bytes`,
        statusCode: 413,
      });
      expect(await messaging.listRoomsForUser(user.id)).toEqual([]);
    });

    it('reads a body of exactly 64 KiB (and then validates it)', async () => {
      const { token } = await newUser();
      const prefix = JSON.stringify({ name: 'x', pad: '' });
      const body = `${prefix.slice(0, -2)}${'a'.repeat(MAX_BODY - prefix.length)}"}`;
      expect(Buffer.byteLength(body)).toBe(MAX_BODY);

      const res = await request(server())
        .post('/api/rooms')
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/json')
        .send(body);

      expect(res.status).toBe(400);
      expect(res.body.message).not.toMatch(/bytes|JSON/u);
    });

    it.each([
      ['{"name":', 'Request body must be valid JSON'],
      ['[1,2]', 'Request body must be a JSON object'],
      ['"room"', 'Request body must be a JSON object'],
      ['null', 'Request body must be a JSON object'],
    ])('answers 400 to the body %s', async (body, message) => {
      const { token, user } = await newUser();
      const res = await request(server())
        .post('/api/rooms')
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/json; charset=utf-8')
        .send(body)
        .expect(400);

      expect(res.body).toMatchObject({ error: 'Bad Request', message, statusCode: 400 });
      expect(await messaging.listRoomsForUser(user.id)).toEqual([]);
    });

    // Express routes `/API/...`, `/Api/...` and a trailing slash to the `/api` handlers: they get the
    // same body rules, so no body reaches a route through a parser other than the guard's.
    it.each(['/API/auth/sign-in', '/Api/auth/sign-in', '/api/auth/sign-in/', '/API/AUTH/SIGN-IN/'])(
      'answers 413 to a 70 000-character password sent to %s, and sets no cookie',
      async (path) => {
        const body = JSON.stringify({ name: 'alice', password: 'a'.repeat(70_000) });
        const res = await request(server()).post(path).set('Content-Type', 'application/json').send(body).expect(413);

        expect(res.body).toMatchObject({
          error: 'Payload Too Large',
          message: `Request body must be at most ${String(MAX_BODY)} bytes`,
          statusCode: 413,
        });
        expect(res.headers['set-cookie']).toBeUndefined();
      },
    );

    it.each(['/API/auth/sign-in', '/Api/auth/sign-in'])('answers 415 to a text/plain body sent to %s', async (path) => {
      const res = await request(server())
        .post(path)
        .set('Content-Type', 'text/plain')
        .send(JSON.stringify({ name: 'alice', password: STRONG_PASSWORD }))
        .expect(415);

      expect(res.body).toMatchObject({ message: 'Content-Type must be application/json', statusCode: 415 });
      expect(res.headers['set-cookie']).toBeUndefined();
    });

    // Raw paths Express still routes to sign-in (letter case, `;` suffix, `//`, `/./`): the guard reads them as `/api`.
    describe.each(['/aPi/AuTh/sign-in', '/api/auth/sign-in;x', '/api//auth/sign-in', '/api/./auth/sign-in'])(
      'raw path %s',
      (path) => {
        it('answers 415 to a text/plain body and sets no cookie', async () => {
          const res = await rawPost(
            port,
            path,
            'text/plain',
            JSON.stringify({ name: 'alice', password: STRONG_PASSWORD }),
          );

          expect(res.status).toBe(415);
          expect(JSON.parse(res.body)).toMatchObject({
            message: 'Content-Type must be application/json',
            statusCode: 415,
          });
          expect(res.headers['set-cookie']).toBeUndefined();
        });

        it('answers 413 to a 70 000-character JSON body and sets no cookie', async () => {
          const body = JSON.stringify({ name: 'alice', password: 'a'.repeat(70_000) });
          const res = await rawPost(port, path, 'application/json', body);

          expect(res.status).toBe(413);
          expect(JSON.parse(res.body)).toMatchObject({
            message: `Request body must be at most ${String(MAX_BODY)} bytes`,
            statusCode: 413,
          });
          expect(res.headers['set-cookie']).toBeUndefined();
        });
      },
    );

    // Raw paths that reach no route: no handler ever reads their body.
    it.each(['//api/auth/sign-in', '/%61pi/auth/sign-in', '/api;x/auth/sign-in'])(
      'answers 404 to raw path %s (text/plain or oversized JSON), and sets no cookie',
      async (path) => {
        const plain = await rawPost(
          port,
          path,
          'text/plain',
          JSON.stringify({ name: 'alice', password: STRONG_PASSWORD }),
        );
        const big = await rawPost(
          port,
          path,
          'application/json',
          JSON.stringify({ name: 'alice', password: 'a'.repeat(70_000) }),
        );

        expect([plain.status, big.status]).toEqual([404, 404]);
        expect(plain.headers['set-cookie']).toBeUndefined();
        expect(big.headers['set-cookie']).toBeUndefined();
      },
    );

    it('runs no Express or Nest body parser: the router stack has no parser layer', () => {
      const names = routerLayerNames(app.getHttpAdapter().getInstance());

      expect(names?.length).toBeGreaterThan(0);
      expect(names?.filter((name) => BODY_PARSER_LAYERS.has(name))).toEqual([]);
    });

    it('answers 413 to an oversized body sent to /API/rooms, and stores nothing', async () => {
      const { token, user } = await newUser();
      const peer = await newUser();
      const body = JSON.stringify({ memberIds: [peer.user.id], name: 'a'.repeat(80_000) });

      await request(server())
        .post('/API/rooms')
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/json')
        .send(body)
        .expect(413);
      expect(await messaging.listRoomsForUser(user.id)).toEqual([]);
    });

    it('reads a JSON body sent to /API/rooms through the guard (same validation as /api)', async () => {
      const { token, user } = await newUser();
      const peer = await newUser();
      const res = await request(server())
        .post('/API/rooms')
        .set('Authorization', `Bearer ${token}`)
        .send({ memberIds: [peer.user.id], name: 'upper' })
        .expect(201);

      expect(res.body.memberIds).toEqual([user.id, peer.user.id].toSorted((a, b) => a - b));
    });

    it('still accepts bodiless unsafe routes: leave a room (DELETE) and sign out', async () => {
      const { token, user } = await newUser();
      const second = await newUser();
      const third = await newUser();
      const room = await messaging.createRoom(user.id, 'trio', [user.id, second.user.id, third.user.id]);

      const left = await request(server())
        .delete(`/api/rooms/${room.id}/members/me`)
        .set('Cookie', `chat_rsa_session=${token}`)
        .set('Origin', ORIGIN)
        .expect(200);
      expect(left.body.memberIds).toEqual([second.user.id, third.user.id]);

      await request(server())
        .post('/api/auth/sign-out')
        .set('Cookie', `chat_rsa_session=${token}`)
        .set('Origin', ORIGIN)
        .expect(204);
    });
  });

  describe('B8: an empty application/json body is no body (review R3 on 0fc3a9b)', () => {
    it('refreshes with Content-Type application/json and Content-Length 0 like the bodiless request', async () => {
      const first = await newUser();
      const second = await newUser();
      const bare = await request(server())
        .post('/api/auth/refresh')
        .set('Cookie', `chat_rsa_session=${first.token}`)
        .set('Origin', ORIGIN);
      const empty = await request(server())
        .post('/api/auth/refresh')
        .set('Cookie', `chat_rsa_session=${second.token}`)
        .set('Origin', ORIGIN)
        .set('Content-Type', 'application/json')
        .set('Content-Length', '0');

      expect(bare.status).toBe(200);
      expect(empty.status).toBe(bare.status);
      expect(empty.body).toEqual({ user: expect.any(Object) });
      expect(setCookies(empty)).toHaveLength(2);
    });

    it('signs out with Content-Type application/json and Content-Length 0 like the bodiless request', async () => {
      const first = await newUser();
      const second = await newUser();
      const bare = await request(server())
        .post('/api/auth/sign-out')
        .set('Cookie', `chat_rsa_session=${first.token}`)
        .set('Origin', ORIGIN);
      const empty = await request(server())
        .post('/api/auth/sign-out')
        .set('Cookie', `chat_rsa_session=${second.token}`)
        .set('Origin', ORIGIN)
        .set('Content-Type', 'application/json')
        .set('Content-Length', '0');

      expect(bare.status).toBe(204);
      expect(empty.status).toBe(bare.status);
      for (const cookie of setCookies(empty)) {
        expect(cookie).toMatch(/Max-Age=0; SameSite=Strict; Secure$/u);
      }
    });

    it('leaves a room (DELETE) with Content-Type application/json and Content-Length 0', async () => {
      const { token, user } = await newUser();
      const second = await newUser();
      const third = await newUser();
      const room = await messaging.createRoom(user.id, 'empty', [user.id, second.user.id, third.user.id]);

      const left = await request(server())
        .delete(`/api/rooms/${room.id}/members/me`)
        .set('Cookie', `chat_rsa_session=${token}`)
        .set('Origin', ORIGIN)
        .set('Content-Type', 'application/json')
        .set('Content-Length', '0')
        .expect(200);
      expect(left.body.memberIds).toEqual([second.user.id, third.user.id]);
    });

    it('still refuses an empty application/json body on a @Body() route (sign-in) with 400, and sets no cookie', async () => {
      const res = await request(server())
        .post('/api/auth/sign-in')
        .set('Content-Type', 'application/json')
        .set('Content-Length', '0')
        .expect(400);

      expect(res.body).toMatchObject({
        error: 'Bad Request',
        message: 'Request body must be valid JSON',
        path: '/api/auth/sign-in',
        statusCode: 400,
      });
      expect(res.headers['set-cookie']).toBeUndefined();
    });

    it('still refuses an empty application/json body on POST /api/rooms with 400, and stores nothing', async () => {
      const { token, user } = await newUser();
      const res = await request(server())
        .post('/api/rooms')
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/json')
        .set('Content-Length', '0')
        .expect(400);

      expect(res.body).toMatchObject({ message: 'Request body must be valid JSON', statusCode: 400 });
      expect(await messaging.listRoomsForUser(user.id)).toEqual([]);
    });

    it('still answers 400 to a non-empty invalid JSON body on a bodiless route (refresh), and sets no cookie', async () => {
      const { token } = await newUser();
      const res = await request(server())
        .post('/api/auth/refresh')
        .set('Cookie', `chat_rsa_session=${token}`)
        .set('Origin', ORIGIN)
        .set('Content-Type', 'application/json')
        .send('{"a":')
        .expect(400);

      expect(res.body).toMatchObject({
        error: 'Bad Request',
        message: 'Request body must be valid JSON',
        statusCode: 400,
      });
      expect(res.headers['set-cookie']).toBeUndefined();
    });
  });

  describe('B8: CSRF (legacy http.guard.ts checkOrigin)', () => {
    it('refuses a cookie-authenticated unsafe request without Origin with 403, and stores nothing', async () => {
      const { token, user } = await newUser();
      const peer = await newUser();
      const res = await request(server())
        .post('/api/rooms')
        .set('Cookie', `chat_rsa_session=${token}`)
        .send({ memberIds: [peer.user.id], name: 'csrf' })
        .expect(403);

      expect(res.body).toMatchObject({ error: 'Forbidden', message: 'Origin not allowed', statusCode: 403 });
      expect(await messaging.listRoomsForUser(user.id)).toEqual([]);
    });

    it('refuses an Origin outside APP_ORIGINS with 403, bearer or not', async () => {
      const { token, user } = await newUser();
      const peer = await newUser();
      const res = await request(server())
        .post('/api/rooms')
        .set('Authorization', `Bearer ${token}`)
        .set('Origin', 'https://evil.example')
        .send({ memberIds: [peer.user.id], name: 'csrf' })
        .expect(403);

      expect(res.body).toMatchObject({ message: 'Origin not allowed', statusCode: 403 });
      expect(await messaging.listRoomsForUser(user.id)).toEqual([]);
    });

    it('refuses the Origin of the request Host when APP_ORIGINS does not list it', async () => {
      const res = await request(server())
        .post('/api/auth/sign-in')
        .set('Host', 'chat.example')
        .set('Origin', 'http://chat.example')
        .send({ name: 'alice', password: STRONG_PASSWORD })
        .expect(403);

      expect(res.body).toMatchObject({ message: 'Origin not allowed', statusCode: 403 });
    });

    it('refuses a cross-site browser request (Sec-Fetch-Site) without an allowed Origin', async () => {
      const res = await request(server())
        .post('/api/auth/sign-in')
        .set('Sec-Fetch-Site', 'cross-site')
        .send({ name: 'alice', password: STRONG_PASSWORD })
        .expect(403);

      expect(res.body).toMatchObject({ message: 'Origin not allowed', statusCode: 403 });
    });

    it('lets a bearer client without Origin through', async () => {
      const { token, user } = await newUser();
      const peer = await newUser();
      const res = await request(server())
        .post('/api/rooms')
        .set('Authorization', `Bearer ${token}`)
        .send({ memberIds: [peer.user.id], name: 'bearer' })
        .expect(201);

      expect(res.body.memberIds).toEqual([user.id, peer.user.id].toSorted((a, b) => a - b));
    });

    it('lets a cookie client with an allowed Origin through, and safe methods without one', async () => {
      const { token, user } = await newUser();
      const peer = await newUser();
      await request(server())
        .post('/api/rooms')
        .set('Cookie', `chat_rsa_session=${token}`)
        .set('Origin', ORIGIN)
        .send({ memberIds: [peer.user.id], name: 'cookie' })
        .expect(201);

      const listed = await request(server()).get('/api/rooms').set('Cookie', `chat_rsa_session=${token}`).expect(200);
      expect(listed.body.map((room: { name: string }) => room.name)).toEqual(['cookie']);
      expect(await messaging.listRoomsForUser(user.id)).toHaveLength(1);
    });
  });

  describe('B11: security headers', () => {
    it('serves the legacy CSP (no font-src data:), HSTS without includeSubDomains', async () => {
      const res = await request(server()).get('/api/health').expect(200);

      expect(res.headers['content-security-policy']).toBe(LEGACY_CSP);
      expect(res.headers['strict-transport-security']).toBe('max-age=31536000');
    });
  });

  describe('advisories', () => {
    it('sets both session cookies Secure outside production too (legacy)', async () => {
      const res = await request(server())
        .post('/api/auth/sign-up')
        .set('CF-Connecting-IP', '198.51.100.7')
        .send({ acceptedTerms: true, name: `cookie${String(randomInt(1e9))}`, password: STRONG_PASSWORD })
        .expect(201);

      const cookies = setCookies(res);
      expect(cookies).toHaveLength(2);
      for (const cookie of cookies) {
        expect(cookie).toMatch(/; SameSite=Strict; Secure$/u);
      }

      const session = cookies.find((c) => c.startsWith('chat_rsa_session=')) ?? '';
      const out = await request(server())
        .post('/api/auth/sign-out')
        .set('Cookie', session.split(';')[0] ?? '')
        .set('Origin', ORIGIN)
        .expect(204);
      for (const cookie of setCookies(out)) {
        expect(cookie).toMatch(/Max-Age=0; SameSite=Strict; Secure$/u);
      }
    });

    it('AuthModule and MessagingModule share one RateLimitModule limiter', () => {
      const signIn: unknown = Reflect.get(app.get(SignInThrottle), 'limiter');
      const gateway: unknown = Reflect.get(app.get(MessagingGateway), 'limiter');
      expect(signIn).toBeInstanceOf(RateLimiter);
      expect(signIn).toBe(gateway);
      expect(signIn).toBe(moduleRef.select(RateLimitModule).get(RATE_LIMITER));
    });

    // Runs last: it spends the peer's sign-up quota (5 per minute).
    it('ignores X-Forwarded-For and invalid CF-Connecting-IP from a trusted proxy (throttler keys by peer)', async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 6; i += 1) {
        // eslint-disable-next-line no-await-in-loop -- the throttler counts them in order
        const res = await request(server())
          .post('/api/auth/sign-up')
          .set('X-Forwarded-For', `203.0.113.${String(i + 1)}`)
          .send({});
        statuses.push(res.status);
      }
      expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);

      await request(server()).post('/api/auth/sign-up').set('CF-Connecting-IP', 'not-an-ip').send({}).expect(429);
      // A valid one from the trusted proxy is still its own client.
      await request(server()).post('/api/auth/sign-up').set('CF-Connecting-IP', '198.51.100.8').send({}).expect(400);
    });
  });
});
