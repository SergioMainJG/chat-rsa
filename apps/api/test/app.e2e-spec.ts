import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';

import { NestFactory } from '@nestjs/core';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';

import { configureApp } from '../src/app.setup.js';

describe('API shell (e2e)', () => {
  let app: INestApplication<App>;
  let staticRoot: string;

  beforeAll(async () => {
    staticRoot = await mkdtemp(join(tmpdir(), 'chat-rsa-api-'));
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html><title>chat-rsa</title>');
    // ConfigModule.forRoot validates the env when app.module loads, so set it before importing it.
    process.env.STATIC_ROOT = staticRoot;
    const { AppModule } = await import('../src/app.module.js');
    // NestFactory, not Test.createTestingModule: ServeStaticModule picks its loader from the HTTP
    // adapter while providers are created, and a compiled testing module has no adapter yet.
    app = configureApp(await NestFactory.create<INestApplication<App>>(AppModule, { logger: false }));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    delete process.env.STATIC_ROOT;
    await rm(staticRoot, { force: true, recursive: true });
  });

  it('GET /api/health answers 200 with status ok', async () => {
    const res = await request(app.getHttpServer()).get('/api/health').expect(200);
    expect(res.body).toMatchObject({ status: 'ok' });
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

  it('a client-side route outside /api falls back to index.html', async () => {
    const res = await request(app.getHttpServer()).get('/es/sign-in').expect(200);
    expect(res.text).toContain('<title>chat-rsa</title>');
  });

  it('GET / serves the frontend index.html from the static root', async () => {
    const res = await request(app.getHttpServer()).get('/').expect(200);
    expect(res.headers['content-type']).toMatch(/text\/html/u);
    expect(res.text).toContain('<title>chat-rsa</title>');
  });
});
