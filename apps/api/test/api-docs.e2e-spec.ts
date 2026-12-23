import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';

import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { APP_OPTIONS, configureApp } from '../src/app.setup.js';
import { API_DOCS_JSON_PATH, API_DOCS_PATH } from '../src/common/docs/api-docs.setup.js';
import { validateEnv } from '../src/config/env.config.js';

async function createMinimalApp(nodeEnv: 'production' | 'test'): Promise<INestApplication<App>> {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevJwtSecret = process.env.JWT_SECRET;
  const prevAppOrigins = process.env.APP_ORIGINS;
  const prevDbUrl = process.env.DATABASE_URL;
  const prevValkeyUrl = process.env.VALKEY_URL;
  process.env.NODE_ENV = nodeEnv;
  if (nodeEnv === 'production') {
    process.env.JWT_SECRET = 'p'.repeat(32);
    process.env.APP_ORIGINS = 'https://chat.example.com';
    process.env.DATABASE_URL = 'postgres://user:pass@localhost:5432/chat_rsa';
    process.env.VALKEY_URL = 'redis://localhost:6379';
  }

  try {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          ignoreEnvFile: true,
          isGlobal: true,
          validate: validateEnv,
        }),
      ],
    }).compile();

    const app = configureApp(moduleRef.createNestApplication<INestApplication<App>>(APP_OPTIONS));
    await app.init();
    return app;
  } finally {
    restoreEnv('NODE_ENV', prevNodeEnv);
    restoreEnv('JWT_SECRET', prevJwtSecret);
    restoreEnv('APP_ORIGINS', prevAppOrigins);
    restoreEnv('DATABASE_URL', prevDbUrl);
    restoreEnv('VALKEY_URL', prevValkeyUrl);
  }
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    Reflect.deleteProperty(process.env, key);
    return;
  }
  process.env[key] = value;
}

describe('Private API docs (Swagger + Scalar) (e2e)', () => {
  it('mounts /api/docs and /api/docs-json outside production', async () => {
    const app = await createMinimalApp('test');
    try {
      const jsonRes = await request(app.getHttpServer()).get(API_DOCS_JSON_PATH).expect(200);
      expect(jsonRes.headers['cache-control']).toBe('no-store');
      expect(jsonRes.body).toMatchObject({
        info: { title: 'Komwasai API', version: '1.0' },
        openapi: expect.stringMatching(/^3\./u),
      });

      const htmlRes = await request(app.getHttpServer()).get(API_DOCS_PATH).expect(200);
      expect(htmlRes.headers['cache-control']).toBe('no-store');
      expect(htmlRes.headers['content-type']).toMatch(/text\/html/u);
      expect(htmlRes.text.toLowerCase()).toContain('scalar');
    } finally {
      await app.close();
    }
  });

  it('does not mount /api/docs or /api/docs-json in production', async () => {
    const app = await createMinimalApp('production');
    try {
      await request(app.getHttpServer()).get(API_DOCS_PATH).expect(404);
      await request(app.getHttpServer()).get(API_DOCS_JSON_PATH).expect(404);
    } finally {
      await app.close();
    }
  });
});
