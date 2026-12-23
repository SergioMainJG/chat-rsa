import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';

import { NestFactory } from '@nestjs/core';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';

import { APP_OPTIONS, configureApp } from '../src/app.setup.js';

describe('API shell, security headers & i18n routing (e2e)', () => {
  let app: INestApplication<App>;
  let staticRoot: string;

  beforeAll(async () => {
    staticRoot = await mkdtemp(join(tmpdir(), 'chat-rsa-api-'));
    await mkdir(join(staticRoot, 'es'), { recursive: true });
    await mkdir(join(staticRoot, 'en'), { recursive: true });
    await writeFile(join(staticRoot, 'es', 'index.html'), '<!doctype html><html lang="es"><title>Komwasai ES</title>');
    await writeFile(join(staticRoot, 'en', 'index.html'), '<!doctype html><html lang="en"><title>Komwasai EN</title>');
    await writeFile(join(staticRoot, 'es', 'robots.txt'), 'User-agent: *\nAllow: /\n');
    // ConfigModule.forRoot validates the env when app.module loads, so set it before importing it.
    process.env.STATIC_ROOT = staticRoot;
    const { AppModule } = await import('../src/app.module.js');
    // NestFactory, not Test.createTestingModule: ServeStaticModule picks its loader from the HTTP
    // adapter while providers are created, and a compiled testing module has no adapter yet.
    app = configureApp(await NestFactory.create<INestApplication<App>>(AppModule, { ...APP_OPTIONS, logger: false }));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    delete process.env.STATIC_ROOT;
    await rm(staticRoot, { force: true, recursive: true });
  });

  it('GET /api/health answers 200 with security headers and X-Request-Id', async () => {
    const res = await request(app.getHttpServer()).get('/api/health').expect(200);
    expect(res.body).toMatchObject({ status: 'ok' });
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(res.headers['permissions-policy']).toContain('camera=()');
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['content-security-policy']).toContain("script-src 'self'");
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/u);
    expect(res.headers['content-language']).toBe('es');
  });

  it('an unknown /api route answers a JSON 404, never index.html', async () => {
    const res = await request(app.getHttpServer()).get('/api/does-not-exist').expect(404);
    expect(res.headers['content-type']).toMatch(/application\/json/u);
    expect(res.body).toMatchObject({ statusCode: 404 });
  });

  it('an unknown nested /api route is a JSON 404 for any method', async () => {
    const res = await request(app.getHttpServer()).post('/api/health/x').expect(404);
    expect(res.headers['content-type']).toMatch(/application\/json/u);
  });

  it('rejects cross-site unsafe requests via CSRF protection', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/health/x')
      .set('Sec-Fetch-Site', 'cross-site')
      .expect(403);
    expect(res.headers['content-type']).toMatch(/application\/json/u);
  });

  it('redirects GET / to /es by default with no-store and Vary', async () => {
    const res = await request(app.getHttpServer()).get('/').expect(302);
    expect(res.headers.location).toBe('/es');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers.vary).toContain('Accept-Language');
    expect(res.headers['x-frame-options']).toBe('DENY');
  });

  it('redirects GET / to /en when Accept-Language prefers English', async () => {
    const res = await request(app.getHttpServer())
      .get('/')
      .set('Accept-Language', 'en-US,en;q=0.9,es;q=0.5')
      .expect(302);
    expect(res.headers.location).toBe('/en');
  });

  it('redirects unprefixed /privacy?lang=en&ref=footer to /en/privacy?ref=footer and sets lang cookie', async () => {
    const res = await request(app.getHttpServer()).get('/privacy?lang=en&ref=footer').expect(302);
    expect(res.headers.location).toBe('/en/privacy?ref=footer');
    expect(res.headers['set-cookie'][0]).toContain('lang=en; Path=/; Max-Age=31536000; SameSite=Lax');
  });

  it('respects the lang cookie over Accept-Language on unprefixed routes', async () => {
    const res = await request(app.getHttpServer())
      .get('/terms')
      .set('Cookie', 'lang=es')
      .set('Accept-Language', 'en-US,en;q=0.9')
      .expect(302);
    expect(res.headers.location).toBe('/es/terms');
  });

  it('serves the Spanish and English localized SPA shells under /es and /en', async () => {
    const es = await request(app.getHttpServer()).get('/es/sign-in').expect(200);
    expect(es.text).toContain('<title>Komwasai ES</title>');

    const en = await request(app.getHttpServer()).get('/en/privacy').expect(200);
    expect(en.text).toContain('<title>Komwasai EN</title>');
  });

  it('serves root static assets such as /robots.txt without shadowing /', async () => {
    const res = await request(app.getHttpServer()).get('/robots.txt').expect(200);
    expect(res.text).toContain('User-agent: *');
  });
});
