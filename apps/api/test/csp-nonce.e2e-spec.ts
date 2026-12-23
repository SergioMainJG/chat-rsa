import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';

import { NestFactory } from '@nestjs/core';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';

import { APP_OPTIONS, configureApp } from '../src/app.setup.js';

/**
 * S9 advisory "style-src without 'unsafe-inline'" (owner: "Nonce por request (CSP_NONCE)"): every HTML page gets a
 * fresh style nonce in its CSP and in `ngCspNonce`, which Angular and the CDK put on the <style> elements they inject;
 * nothing else gets a nonce and nothing allows inline styles.
 */

/** The value `apps/web/src/index.html` carries in `ngCspNonce`; the build copies it to nonce=. */
const PLACEHOLDER = '__CSP_NONCE__';
const NONCE = /^[A-Za-z0-9+/]{22}==$/u;

function directives(policy: string | undefined): Map<string, string> {
  expect(policy).toBeTypeOf('string');
  return new Map(
    String(policy)
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const [name = '', ...values] = part.split(/\s+/u);
        return [name, values.join(' ')] as const;
      }),
  );
}

function indexHtml(locale: string): string {
  return [
    `<!doctype html><html lang="${locale}"><head><title>Komwasai ${locale.toUpperCase()}</title>`,
    `<link rel="stylesheet" href="styles-ABC.css" nonce="${PLACEHOLDER}"></head>`,
    `<body><app-root ngCspNonce="${PLACEHOLDER}"></app-root>`,
    `<script src="main-ABC.js" type="module" nonce="${PLACEHOLDER}"></script></body></html>`,
  ].join('');
}

function styleNonce(policy: string | undefined): string {
  const nonce = /'nonce-(?<nonce>[^']+)'/u.exec(directives(policy).get('style-src') ?? '')?.groups?.['nonce'];
  expect(nonce).toBeDefined();
  return nonce ?? '';
}

describe('CSP style nonce per HTML response (e2e)', () => {
  let app: INestApplication<App>;
  let staticRoot: string;
  let jsonPolicy: string;

  beforeAll(async () => {
    staticRoot = await mkdtemp(join(tmpdir(), 'chat-rsa-csp-'));
    await Promise.all(
      ['es', 'en'].map(async (locale) => {
        await mkdir(join(staticRoot, locale, 'assets'), { recursive: true });
        await Promise.all([
          writeFile(join(staticRoot, locale, 'index.html'), indexHtml(locale)),
          writeFile(join(staticRoot, locale, 'main-ABC.js'), `console.log('${locale}');\n`),
          writeFile(join(staticRoot, locale, 'styles-ABC.css'), 'body{margin:0}\n'),
          writeFile(join(staticRoot, locale, 'assets', 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>'),
        ]);
      }),
    );
    await writeFile(join(staticRoot, 'es', 'robots.txt'), 'User-agent: *\nAllow: /\n');
    process.env.STATIC_ROOT = staticRoot;
    const { AppModule } = await import('../src/app.module.js');
    app = configureApp(await NestFactory.create<INestApplication<App>>(AppModule, { ...APP_OPTIONS, logger: false }));
    await app.init();
    const health = await request(app.getHttpServer()).get('/api/health').expect(200);
    jsonPolicy = health.headers['content-security-policy'] ?? '';
  });

  afterAll(async () => {
    await app.close();
    delete process.env.STATIC_ROOT;
    await rm(staticRoot, { force: true, recursive: true });
  });

  it.each([
    { lang: 'es', path: '/es/' },
    { lang: 'en', path: '/en/chat' },
  ])("$path carries style-src 'self' 'nonce-X' and the same X in ngCspNonce", async ({ lang, path }) => {
    const res = await request(app.getHttpServer()).get(path).expect(200);
    const policy = res.headers['content-security-policy'];

    expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(policy).not.toContain('unsafe-inline');
    const nonce = styleNonce(policy);
    expect(nonce).toMatch(NONCE);
    expect(directives(policy).get('style-src')).toBe(`'self' 'nonce-${nonce}'`);

    expect(res.text).toContain(`<html lang="${lang}">`);
    expect(res.text).toContain(`<app-root ngCspNonce="${nonce}"></app-root>`);
    expect(res.text).toContain(`<script src="main-ABC.js" type="module" nonce="${nonce}"></script>`);
    expect(res.text).not.toContain(PLACEHOLDER);
  });

  it('changes only style-src: every other directive equals the policy of a JSON response', async () => {
    const res = await request(app.getHttpServer()).get('/es/sign-in').expect(200);
    const page = directives(res.headers['content-security-policy']);
    const json = directives(jsonPolicy);

    page.delete('style-src');
    json.delete('style-src');
    expect(page).toEqual(json);
    expect(page.get('script-src')).toBe("'self'");
    expect(page.get('script-src-attr')).toBe("'none'");
  });

  it('keeps every other security header on HTML pages', async () => {
    const res = await request(app.getHttpServer()).get('/es/chat').expect(200);
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(res.headers['strict-transport-security']).toBe('max-age=31536000');
    expect(res.headers['permissions-policy']).toContain('camera=()');
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/u);
    expect(res.headers['content-language']).toBe('es');
  });

  it('gives every HTML response a fresh nonce and never lets it be cached', async () => {
    const first = await request(app.getHttpServer()).get('/es/').expect(200);
    const second = await request(app.getHttpServer()).get('/es/').expect(200);
    const a = styleNonce(first.headers['content-security-policy']);
    const b = styleNonce(second.headers['content-security-policy']);

    expect(a).not.toBe(b);
    expect(second.text).toContain(`ngCspNonce="${b}"`);
    expect(second.text).not.toContain(a);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(second.headers['cache-control']).toBe('no-store');
  });

  it.each(['/es/index.html', '/index.html', '/es/missing.js', '/es/assets/', '/ES/chat'])(
    "%s is the nonce'd page too, never the raw index.html",
    async (path) => {
      const res = await request(app.getHttpServer()).get(path).expect(200);
      const nonce = styleNonce(res.headers['content-security-policy']);
      expect(res.text).toContain(`ngCspNonce="${nonce}"`);
      expect(res.text).not.toContain(PLACEHOLDER);
      expect(res.headers['cache-control']).toBe('no-store');
    },
  );

  it('answers HEAD with the nonce header and no body', async () => {
    const res = await request(app.getHttpServer()).head('/en/').expect(200);
    expect(styleNonce(res.headers['content-security-policy'])).toMatch(NONCE);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).toBeFalsy();
  });

  it('never reflects request data into the page or the nonce', async () => {
    const res = await request(app.getHttpServer())
      .get(`/es/chat?${PLACEHOLDER}=%22%3E%3Cstyle%3E&nonce=attacker`)
      .set('Cookie', `lang=en; ${PLACEHOLDER}=attacker`)
      .set('X-Nonce', 'attacker')
      .expect(200);
    const nonce = styleNonce(res.headers['content-security-policy']);
    expect(nonce).toMatch(NONCE);
    expect(res.text).not.toContain('attacker');
    expect(res.text).not.toContain('<style>');
    expect(res.text).toBe(indexHtml('es').replaceAll(PLACEHOLDER, nonce));
  });

  it('a JSON response has no nonce and no unsafe-inline', () => {
    expect(directives(jsonPolicy).get('style-src')).toBe("'self'");
    expect(jsonPolicy).not.toContain('nonce-');
    expect(jsonPolicy).not.toContain('unsafe-inline');
  });

  it.each([
    { body: "console.log('es');\n", cacheControl: 'public, max-age=0', path: '/es/main-ABC.js' },
    { body: 'body{margin:0}\n', cacheControl: 'public, max-age=0', path: '/en/styles-ABC.css' },
    { body: 'User-agent: *\nAllow: /\n', cacheControl: 'public, max-age=86400', path: '/robots.txt' },
  ])(
    '$path is served as a file, with its caching, no nonce and no unsafe-inline',
    async ({ body, cacheControl, path }) => {
      const res = await request(app.getHttpServer()).get(path).expect(200);
      const policy = res.headers['content-security-policy'];
      expect(res.text).toBe(body);
      expect(res.headers['cache-control']).toBe(cacheControl);
      expect(policy).toBe(jsonPolicy);
      expect(policy).not.toContain('nonce-');
    },
  );

  it('a nested asset is served as a file', async () => {
    const res = await request(app.getHttpServer()).get('/es/assets/logo.svg').expect(200);
    expect(res.headers['content-type']).toMatch(/^image\/svg\+xml/u);
    expect(res.headers['content-security-policy']).toBe(jsonPolicy);
  });

  it('still redirects /es to /es/', async () => {
    const res = await request(app.getHttpServer()).get('/es').expect(301);
    expect(res.headers.location).toBe('/es/');
  });

  it('still redirects the unprefixed / with no-store (no page, no nonce)', async () => {
    const res = await request(app.getHttpServer()).get('/').expect(302);
    expect(res.headers.location).toBe('/es');
    expect(res.headers['content-security-policy']).toBe(jsonPolicy);
  });

  it('an unknown /api route stays a JSON 404', async () => {
    const res = await request(app.getHttpServer()).get('/api/es/chat').expect(404);
    expect(res.headers['content-type']).toMatch(/application\/json/u);
    expect(res.headers['content-security-policy']).toBe(jsonPolicy);
  });

  it('a POST to a page path is not answered with the page', async () => {
    const res = await request(app.getHttpServer()).post('/es/chat').expect(404);
    expect(res.text).not.toContain('app-root');
    expect(res.headers['content-security-policy']).not.toContain('nonce-');
  });
});
