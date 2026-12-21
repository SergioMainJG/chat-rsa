import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const PUBLIC_PAGES = [
  { expectedLang: 'es', expectedTitle: /Komwasai/u, path: '/es' },
  { expectedLang: 'en', expectedTitle: /Komwasai/u, path: '/en' },
  { expectedLang: 'es', expectedTitle: /Aviso de Privacidad/u, path: '/es/privacy' },
  { expectedLang: 'en', expectedTitle: /Privacy Notice/u, path: '/en/privacy' },
  { expectedLang: 'es', expectedTitle: /Términos y Condiciones/u, path: '/es/terms' },
  { expectedLang: 'en', expectedTitle: /Terms and Conditions/u, path: '/en/terms' },
] as const;

test.describe('Slice 1: security headers, i18n routing, public/legal pages & AXE', () => {
  test('unprefixed / redirects 302 to /es by default with security headers', async ({ request }) => {
    const res = await request.get('/', { maxRedirects: 0 });
    expect(res.status()).toBe(302);
    expect(res.headers()['location']).toBe('/es');
    expect(res.headers()['cache-control']).toBe('no-store');
    expect(res.headers()['x-frame-options']).toBe('DENY');
    expect(res.headers()['x-content-type-options']).toBe('nosniff');
    expect(res.headers()['referrer-policy']).toBe('no-referrer');
    expect(res.headers()['permissions-policy']).toContain('camera=()');
    expect(res.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
  });

  test('language switcher navigates between /es and /en and persists lang cookie', async ({ page }) => {
    await page.goto('/es');
    await expect(page.locator('html')).toHaveAttribute('lang', 'es');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Solo tú y tus contactos');

    await page.locator('[data-lang-switch]').click();
    await page.waitForURL(/\/en\/?$/u);
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Only you and your contacts');

    const cookies = await page.context().cookies();
    expect(cookies.find((c) => c.name === 'lang')?.value).toBe('en');
  });

  test('home page @angular/aria accordion opens and closes via keyboard', async ({ page }) => {
    await page.goto('/en');
    const firstTrigger = page.locator('button.faq-trigger').first();
    await expect(firstTrigger).toHaveAttribute('aria-expanded', 'false');

    await firstTrigger.focus();
    await page.keyboard.press('Enter');
    await expect(firstTrigger).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByText(/X25519, HKDF-SHA256 and AES-256-GCM/u).first()).toBeVisible();

    await page.keyboard.press('Space');
    await expect(firstTrigger).toHaveAttribute('aria-expanded', 'false');
  });

  test('legal TOC fragment links stay on the legal page under localized base href', async ({ page }) => {
    await page.goto('/es/privacy');
    await page.getByRole('link', { name: /Derechos ARCO/u }).click();
    await expect(page).toHaveURL(/\/es\/privacy#arco$/u);
  });

  for (const entry of PUBLIC_PAGES) {
    test(`${entry.path} renders cleanly with zero CSP/console errors and passes AXE WCAG AA checks`, async ({
      page,
    }) => {
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          consoleErrors.push(msg.text());
        }
      });
      page.on('pageerror', (err) => {
        pageErrors.push(err.message);
      });

      const response = await page.goto(entry.path);
      expect(response?.status()).toBe(200);
      expect(response?.headers()['x-frame-options']).toBe('DENY');
      expect(response?.headers()['content-security-policy']).toContain("script-src 'self'");
      expect(response?.headers()['content-security-policy']).toContain("base-uri 'self'");

      await expect(page.locator('html')).toHaveAttribute('lang', entry.expectedLang);
      await expect(page).toHaveTitle(entry.expectedTitle);

      // Stylesheets must be active on screen (not stuck at media="print" from CSP-blocked inline scripts).
      const printSheets = await page.locator('link[rel="stylesheet"][media="print"]').count();
      expect(printSheets).toBe(0);

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);

      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze();

      expect(results.violations).toEqual([]);
    });
  }
});
