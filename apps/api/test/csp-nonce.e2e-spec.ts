import type { INestApplication, LoggerService } from '@nestjs/common';
import type { App } from 'supertest/types.js';

import { NestFactory } from '@nestjs/core';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest, type IncomingHttpHeaders, Server } from 'node:http';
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

type RawResponse = { readonly body: string; readonly headers: IncomingHttpHeaders; readonly status: number };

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

/**
 * A GET whose path goes on the wire byte for byte: a URL parser (supertest's included) would turn `//`, `/./`, `..` and
 * `%2e%2e` into another path before the server sees it.
 */
type StartedApp = { readonly app: INestApplication<App>; readonly root: string; readonly warnings: string[] };

async function rawGet(app: INestApplication<App>, path: string): Promise<RawResponse> {
  const server: unknown = app.getHttpServer();
  if (!(server instanceof Server)) {
    throw new TypeError('expected a node:http server');
  }
  if (!server.listening) {
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
  }
  const address = server.address();
  if (typeof address !== 'object' || address === null) {
    throw new TypeError('the server has no TCP address');
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', method: 'GET', path, port: address.port }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        resolve({ body: Buffer.concat(chunks).toString('utf8'), headers: res.headers, status: res.statusCode ?? 0 });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * Another app over its own STATIC_ROOT. ConfigModule validates the environment when app.module loads, so the module
 * graph is loaded afresh after setting it. Warnings are kept to count them.
 */
function expectNoncePage(res: { headers: IncomingHttpHeaders; status: number; text: string }): string {
  expect(res.status).toBe(200);
  expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
  expect(res.headers['cache-control']).toBe('no-store');
  const policy = res.headers['content-security-policy'];
  expect(policy).not.toContain('unsafe-inline');
  const nonce = styleNonce(typeof policy === 'string' ? policy : undefined);
  expect(directives(typeof policy === 'string' ? policy : undefined).get('style-src')).toBe(`'self' 'nonce-${nonce}'`);
  expect(res.text).not.toContain(PLACEHOLDER);
  return nonce;
}

async function startApp(build: (root: string) => Promise<void>): Promise<StartedApp> {
  const root = await mkdtemp(join(tmpdir(), 'chat-rsa-csp-'));
  await build(root);
  const warnings: string[] = [];
  const logger: LoggerService = {
    error: ignoreLog,
    log: ignoreLog,
    warn: (message: unknown) => {
      warnings.push(String(message));
    },
  };
  process.env.STATIC_ROOT = root;
  vi.resetModules();
  const { AppModule } = await import('../src/app.module.js');
  const fresh = await import('../src/app.setup.js');
  const app = fresh.configureApp(
    await NestFactory.create<INestApplication<App>>(AppModule, { ...fresh.APP_OPTIONS, logger }),
  );
  await app.init();
  return { app, root, warnings };
}

async function stopApp(started: StartedApp | undefined): Promise<void> {
  await started?.app.close();
  delete process.env.STATIC_ROOT;
  if (started) {
    await rm(started.root, { force: true, recursive: true });
  }
}

function styleNonce(policy: string | undefined): string {
  const nonce = /'nonce-(?<nonce>[^']+)'/u.exec(directives(policy).get('style-src') ?? '')?.groups?.['nonce'];
  expect(nonce).toBeDefined();
  return nonce ?? '';
}

async function writeBuild(dir: string, html: string, files: Readonly<Record<string, string>> = {}): Promise<void> {
  await mkdir(dir, { recursive: true });
  await Promise.all(Object.entries(files).map(async ([name, body]) => writeFile(join(dir, name), body)));
  await writeFile(join(dir, 'index.html'), html);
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

  // The root mount (and each locale mount) decodes and normalises the path before it looks for a file, like `send`.
  it.each([
    '//index.html',
    '/./index.html',
    '/%69ndex.html',
    '/x/../index.html',
    '/INDEX.HTML',
    '/es//index.html',
    '/es/./index.html',
    '/es/%69ndex.html',
    '/en/x/..%2findex.html',
    // ServeStaticModule's render path on the root mount sends the raw index.html (verify of 4c71bb1, B2).
    '/_static_assets_only_',
    '/_static_assets_only_/',
    '/_STATIC_ASSETS_ONLY_',
  ])("%s (sent as is) is the nonce'd page, never the raw index.html", async (path) => {
    const res = await rawGet(app, path);
    const nonce = expectNoncePage({ headers: res.headers, status: res.status, text: res.body });
    expect(res.body).toContain(`ngCspNonce="${nonce}"`);
  });

  it.each(['/es/..%2f..%2fpackage.json', '/es/%2e%2e/%2e%2e/package.json', '/es/chat%00', '/en/../../package.json'])(
    '%s (sent as is) is the page, never a file outside the build',
    async (path) => {
      const res = await rawGet(app, path);
      const nonce = expectNoncePage({ headers: res.headers, status: res.status, text: res.body });
      expect(res.body).toContain(`ngCspNonce="${nonce}"`);
      expect(res.body).not.toContain('"dependencies"');
    },
  );

  it.each([
    { body: "console.log('es');\n", cacheControl: 'public, max-age=0', path: '/es/x/../main-ABC.js' },
    { body: "console.log('es');\n", cacheControl: 'public, max-age=0', path: '/es/./main-ABC.js' },
    { body: "console.log('es');\n", cacheControl: 'public, max-age=0', path: '/es/%6dain-ABC.js' },
    { body: 'body{margin:0}\n', cacheControl: 'public, max-age=0', path: '/en/assets/../styles-ABC.css' },
    { body: 'User-agent: *\nAllow: /\n', cacheControl: 'public, max-age=86400', path: '/./robots.txt' },
  ])('$path (sent as is) is served as the file it names, with its caching', async ({ body, cacheControl, path }) => {
    const res = await rawGet(app, path);
    expect(res.status).toBe(200);
    expect(res.body).toBe(body);
    expect(res.headers['cache-control']).toBe(cacheControl);
    expect(res.headers['content-security-policy']).toBe(jsonPolicy);
  });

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

describe('CSP style nonce: a build without the placeholder (e2e)', () => {
  const html =
    '<!doctype html><html lang="es"><head><title>Old build</title></head><body><app-root></app-root></body></html>';
  let started: StartedApp | undefined;

  beforeAll(async () => {
    started = await startApp(async (root) => {
      await writeBuild(join(root, 'es'), html, { 'main-ABC.js': 'void 0;\n' });
    });
  });

  afterAll(async () => {
    await stopApp(started);
  });

  it("still sends the page with a nonce style-src and no 'unsafe-inline', and warns once", async () => {
    const server = serverOf(started);
    const responses = await Promise.all(
      ['/es/', '/es/chat', '/es/index.html'].map(async (path) => request(server).get(path)),
    );
    for (const res of responses) {
      expectNoncePage(res);
      expect(res.text).toBe(html);
    }
    const missing = started?.warnings.filter((warning) => warning.includes('ngCspNonce placeholder')) ?? [];
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain('es/index.html');
  });
});

describe('CSP style nonce: an unreadable directory in the build (e2e)', () => {
  let started: StartedApp | undefined;
  let locked = '';

  beforeAll(async () => {
    started = await startApp(async (root) => {
      await writeBuild(join(root, 'es'), indexHtml('es'), { 'main-ABC.js': 'void 0;\n' });
      locked = join(root, 'es', 'assets');
      await mkdir(locked);
      await writeFile(join(locked, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
      await chmod(locked, 0o000);
    });
  });

  afterAll(async () => {
    if (locked) {
      await chmod(locked, 0o755);
    }
    await stopApp(started);
  });

  it.skipIf(process.getuid?.() === 0)(
    'keeps serving the nonce page and the readable files, never a 500 or the raw page, and warns once',
    async () => {
      const server = serverOf(started);
      const responses = await Promise.all(
        ['/es/', '/es/chat', '/es/chat', '/es/index.html'].map(async (path) => request(server).get(path)),
      );
      for (const res of responses) {
        const nonce = expectNoncePage(res);
        expect(res.text).toBe(indexHtml('es').replaceAll(PLACEHOLDER, nonce));
      }
      const asset = await request(server).get('/es/main-ABC.js').expect(200);
      expect(asset.text).toBe('void 0;\n');

      const hidden = await request(server).get('/es/assets/logo.svg');
      expect(hidden.status).not.toBe(500);
      expect(hidden.text).not.toContain(PLACEHOLDER);

      const unreadable = started?.warnings.filter((warning) => warning.includes(locked)) ?? [];
      expect(unreadable).toHaveLength(1);
    },
  );
});

describe('CSP style nonce: a rebuild while the server runs (e2e)', () => {
  let started: StartedApp | undefined;
  let root = '';

  beforeAll(async () => {
    started = await startApp(async (dir) => {
      root = dir;
      await writeBuild(join(dir, 'es'), rebuiltPage('main-ABC.js'), { 'main-ABC.js': "console.log('v1');\n" });
    });
  });

  afterAll(async () => {
    await stopApp(started);
  });

  it('serves the new index.html and the new bundles shortly after the build changes', async () => {
    const server = serverOf(started);
    const before = await request(server).get('/es/chat').expect(200);
    expect(before.text).toContain('main-ABC.js');

    await writeBuild(join(root, 'es'), rebuiltPage('main-NEW.js'), { 'main-NEW.js': "console.log('v2');\n" });

    await expect
      .poll(async () => getText(server, '/es/chat'), { interval: 100, timeout: 5000 })
      .toContain('main-NEW.js');
    expectNoncePage(await request(server).get('/es/chat'));
    const bundle = await request(server).get('/es/main-NEW.js').expect(200);
    expect(bundle.text).toBe("console.log('v2');\n");
    expect(bundle.headers['cache-control']).toBe('public, max-age=0');
  });

  it('a locale built after the start: its pages appear and its index.html is never sent raw', async () => {
    const server = serverOf(started);
    await request(server).get('/en/chat').expect(404);

    await writeBuild(join(root, 'en'), indexHtml('en'), { 'main-ABC.js': "console.log('en');\n" });

    if (!started) {
      throw new Error('the app did not start');
    }
    const index = await rawGet(started.app, '/en/index.html');
    expectNoncePage({ headers: index.headers, status: index.status, text: index.body });
    await expect.poll(async () => getStatus(server, '/en/chat'), { interval: 100, timeout: 5000 }).toBe(200);
    expectNoncePage(await request(server).get('/en/chat'));
  });
});

async function getStatus(server: App, path: string): Promise<number> {
  const res = await request(server).get(path);
  return res.status;
}

async function getText(server: App, path: string): Promise<string> {
  const res = await request(server).get(path);
  return res.text;
}

function ignoreLog(): void {
  // Only warnings are counted.
}

function rebuiltPage(bundle: string): string {
  return indexHtml('es').replace('main-ABC.js', bundle).replace('Komwasai ES', `Komwasai ES ${bundle}`);
}

function serverOf(started: StartedApp | undefined): App {
  if (!started) {
    throw new Error('the app did not start');
  }
  return started.app.getHttpServer();
}
