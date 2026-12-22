import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const AUTH_PAGES = [
  { expectedLang: 'es', expectedTitle: /Entrar/u, path: '/es/sign-in' },
  { expectedLang: 'en', expectedTitle: /Sign in/u, path: '/en/sign-in' },
  { expectedLang: 'es', expectedTitle: /Crear cuenta/u, path: '/es/sign-up' },
  { expectedLang: 'en', expectedTitle: /Create account/u, path: '/en/sign-up' },
] as const;

test.describe('Slice 2: Auth views, Signal Forms validation, guards & AXE', () => {
  test('unauthenticated visitor on /es/chat is redirected to /es/sign-in', async ({ page }) => {
    await page.goto('/es/chat');
    await page.waitForURL(/\/es\/sign-in$/u);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Entrar');
    await expect(page.locator('aside')).toContainText('Solo tú y tus contactos pueden leer tus mensajes.');
  });

  test('sign-up Signal Form validates invalid input and missing terms before calling API', async ({ page }) => {
    await page.goto('/en/sign-up');
    await expect(page.locator('#privacy-notice')).toContainText('ARCO');
    await expect(page.locator('aside')).toContainText('Your keys are made on this device.');
    await page.getByLabel('Name').fill('bad user!');
    await page.getByLabel('Password').fill('');
    await page.getByRole('button', { name: 'Create account' }).click();

    await expect(page.locator('#sign-up-name-error')).toBeVisible();
    await expect(page.locator('#sign-up-password-error')).toBeVisible();
    await expect(page.locator('#sign-up-terms-error')).toBeVisible();
  });

  for (const entry of AUTH_PAGES) {
    test(`${entry.path} renders with zero CSP/console errors and passes AXE WCAG AA`, async ({ page }) => {
      const consoleErrors: string[] = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          consoleErrors.push(msg.text());
        }
      });

      const response = await page.goto(entry.path);
      expect(response?.status()).toBe(200);
      await expect(page.locator('html')).toHaveAttribute('lang', entry.expectedLang);
      await expect(page).toHaveTitle(entry.expectedTitle);
      expect(consoleErrors).toEqual([]);

      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze();

      expect(results.violations).toEqual([]);
    });
  }
});
