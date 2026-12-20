import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { createServer } from '../../src/backend/shared/http/app.server.ts';
import { CURRENT_TERMS_VERSION } from '../../src/backend/user/domain/user.terms.ts';

// The privacy notice (LFPDPPP art. 15), its short form on sign-up, and the terms (odd/tasks/legal-notices.md).

let server: ReturnType<typeof createServer>;

/** Sign-in and sign-up handlers; these tests only load pages. */
async function unused(): Promise<Response> {
  return new Response(null, { status: 204 });
}

beforeAll(() => {
  server = createServer({ auth: { signIn: unused, signUp: unused }, port: 0 });
});

afterAll(async () => {
  await server.stop(true);
});

async function page(path: string): Promise<string> {
  const response = await fetch(new URL(path, server.url), { redirect: 'manual' });
  expect(response.status).toBe(200);
  return response.text();
}

const RESPONSIBLE = 'Sergio Elias Arce Roldan';
const ADDRESS = 'Boleo 50, Felipe Pescador, Cuauhtémoc';
const ARCO_EMAIL = 'privacy@komwasai.sergio-arce.me';

describe('privacy notice', () => {
  test.each(['/es/privacy', '/en/privacy'])(
    '%s names the responsible, the address and the ARCO email',
    async (path) => {
      const html = await page(path);
      expect(html).toContain(RESPONSIBLE);
      expect(html).toContain(ADDRESS);
      expect(html).toContain(`href="mailto:${ARCO_EMAIL}"`);
    },
  );

  test.each(['/es/privacy', '/en/privacy'])('%s names the SABG and never the INAI', async (path) => {
    const html = await page(path);
    expect(html).toContain('Secretaría Anticorrupción y Buen Gobierno');
    expect(html).not.toMatch(/INAI|Instituto Nacional de Transparencia/u);
  });

  test.each(['/es/privacy', '/en/privacy'])('%s names every cloud provider that processes data', async (path) => {
    const html = await page(path);
    for (const provider of ['Render', 'Neon', 'Upstash', 'Axiom']) {
      expect(html).toContain(provider);
    }
  });

  test.each(['/es/privacy', '/en/privacy'])('%s has every article 15 section', async (path) => {
    const html = await page(path);
    for (const id of ['responsible', 'data', 'purposes', 'processors', 'limit', 'arco', 'cookies', 'changes']) {
      expect(html).toContain(`id="${id}"`);
    }
  });

  test('the notice uses no catch-all purpose', async () => {
    expect(await page('/es/privacy')).not.toMatch(/fines análogos|finalidades análogas/u);
  });
});

describe('terms', () => {
  test.each(['/es/terms', '/en/terms'])('%s covers keys, acceptable use, liability and IP', async (path) => {
    const html = await page(path);
    for (const id of ['encryption', 'acceptable-use', 'liability', 'intellectual-property']) {
      expect(html).toContain(`id="${id}"`);
    }
  });

  test.each(['/es/terms', '/en/terms'])('%s carries the version that sign-up records', async (path) => {
    expect(await page(path)).toContain(`data-terms-version="${CURRENT_TERMS_VERSION}"`);
  });

  test('the Spanish terms warn that lost keys lose the history', async () => {
    expect(await page('/es/terms')).toContain('IndexedDB');
  });
});

describe('links to the legal pages', () => {
  test.each([
    ['/es/sign-up', 'es'],
    ['/en/sign-up', 'en'],
  ])('%s shows the short notice with a link to the full one', async (path, locale) => {
    const html = await page(path);
    const notice = /<p class="privacy-notice"[^>]*>[\s\S]*?<\/p>/u.exec(html)?.[0] ?? '';
    expect(notice).toContain(RESPONSIBLE);
    expect(notice).toContain(`href="/${locale}/privacy"`);
  });

  test.each([
    ['/es/sign-up', 'es'],
    ['/en/sign-up', 'en'],
  ])('%s requires accepting the terms with a checkbox that links both documents', async (path, locale) => {
    const html = await page(path);
    const checkbox = /<input[^>]*name="acceptedTerms"[^>]*>/u.exec(html)?.[0] ?? '';
    const label = /<label for="accepted-terms"[^>]*>[\s\S]*?<\/label/u.exec(html)?.[0] ?? '';
    expect(checkbox).toContain('type="checkbox"');
    expect(checkbox).toContain('required');
    expect(label).toContain(`href="/${locale}/terms"`);
    expect(label).toContain(`href="/${locale}/privacy"`);
  });

  test.each([
    ['/es', 'es'],
    ['/en', 'en'],
  ])('the %s footer links to the privacy notice and the terms', async (path, locale) => {
    const html = await page(path);
    expect(html).toContain(`href="/${locale}/privacy"`);
    expect(html).toContain(`href="/${locale}/terms"`);
  });
});
