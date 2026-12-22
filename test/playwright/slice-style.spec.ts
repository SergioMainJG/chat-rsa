import { expect, type Page, test } from '@playwright/test';

/** S10 (T8): the Angular pages keep the legacy src/frontend look (tokens, focus ring, targets). */

const GREEN = 'rgb(88, 244, 108)';
const ACCENT = 'rgb(71, 61, 198)';

async function computed(page: Page, selector: string, properties: readonly string[]): Promise<Record<string, string>> {
  return page
    .locator(selector)
    .first()
    .evaluate((element, names) => {
      const style = getComputedStyle(element);
      return Object.fromEntries(names.map((name) => [name, style.getPropertyValue(name)]));
    }, properties);
}

test.describe('S10: legacy visual style on Tailwind + daisyUI', () => {
  test('home keeps the legacy header, pill buttons, footer targets and focus ring', async ({ page }) => {
    await page.goto('/es');

    const header = await page.locator('.site-header-inner').boundingBox();
    expect(header?.height).toBe(72);
    expect(await computed(page, '.site-header', ['border-bottom-width', 'backdrop-filter'])).toEqual({
      'backdrop-filter': 'none',
      'border-bottom-width': '0px',
    });
    expect(await computed(page, '.site-header .brand', ['view-transition-name'])).toEqual({
      'view-transition-name': 'brand',
    });
    expect(await computed(page, '.site-header .button-pill', ['background-color', 'color'])).toEqual({
      'background-color': 'rgb(255, 255, 255)',
      color: ACCENT,
    });
    const primary = await page.locator('.hero .button-primary').boundingBox();
    expect(primary?.height).toBe(56);

    for (const box of await page
      .locator('.footer-column a')
      .evaluateAll((links) => links.map((link) => link.getBoundingClientRect().height))) {
      expect(box).toBeGreaterThanOrEqual(44);
    }
    expect(await computed(page, '.footer-column h2', ['text-transform'])).toEqual({ 'text-transform': 'uppercase' });

    await page.locator('.site-header .button-pill').focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    expect(
      await computed(page, '.site-header .button-pill', ['outline-color', 'outline-style', 'outline-width']),
    ).toEqual({ 'outline-color': GREEN, 'outline-style': 'solid', 'outline-width': '3px' });
  });

  for (const path of ['/es', '/es/privacy', '/es/terms', '/es/sign-in', '/es/sign-up']) {
    test(`${path} loads styles only from the external stylesheet (no runtime <style> or style attributes)`, async ({
      page,
    }) => {
      await page.goto(path);
      await expect(page.locator('h1')).toBeVisible();
      expect(await page.locator('style').count()).toBe(0);
      expect(await page.locator('[style]').count()).toBe(0);
    });
  }

  test('sign-in marks refused fields and keeps the accent edge on the focus ring', async ({ page }) => {
    await page.goto('/es/sign-in');
    await page.getByRole('button', { exact: true, name: 'Entrar' }).click();

    const name = page.locator('#sign-in-name');
    await expect(name).toHaveAttribute('aria-invalid', 'true');
    // The border colour transitions for 160 ms (legacy); poll until it settles.
    await expect
      .poll(async () => computed(page, '#sign-in-name', ['border-top-color']))
      .toEqual({ 'border-top-color': 'rgb(180, 35, 24)' });

    await page.locator('.password-toggle').focus();
    await page.keyboard.press('Tab');
    const ring = await computed(page, 'button[type="submit"]', ['box-shadow', 'outline-color', 'outline-width']);
    expect(ring['outline-color']).toBe(GREEN);
    expect(ring['outline-width']).toBe('3px');
    expect(ring['box-shadow']).toContain(ACCENT);
  });

  test('reduced motion turns off the home seal animation', async ({ browser }) => {
    const context = await browser.newContext({ reducedMotion: 'reduce' });
    const page = await context.newPage();
    await page.goto('/es');
    expect(await computed(page, '.cipher-text', ['animation-name'])).toEqual({ 'animation-name': 'none' });
    await context.close();
  });
});
