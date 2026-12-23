import { type APIRequestContext, expect, type Page, request, test } from '@playwright/test';

/**
 * S9 advisory "style-src without 'unsafe-inline'" (owner: "Nonce por request (CSP_NONCE)"): the pages run under a CSP
 * whose style-src is 'self' plus a per-response nonce, and the styles Angular and @angular/cdk inject at runtime
 * (drag-drop's `cdk-resets` on the first drag) carry it.
 */

type CspTracker = {
  /** Console errors that mention a style and the Content Security Policy. */
  readonly consoleErrors: string[];
  /** Every `securitypolicyviolation` of the page, from the first script on. */
  readonly violations: Violation[];
};

type Violation = { blocked: string; directive: string; sample: string };

const PUBLIC_PAGES = ['/es', '/en', '/es/sign-in', '/en/sign-up', '/es/privacy', '/en/terms'] as const;

/**
 * The style violations only: the ArkType validators in the bundle probe `new Function` and fall back when script-src
 * (strict, no 'unsafe-eval') refuses it, which reports a `script-src` violation for `eval` on the pages that validate
 * forms. That is outside this policy change.
 */
function styleViolations(tracker: CspTracker): Violation[] {
  return tracker.violations.filter((violation) => violation.directive.startsWith('style-src'));
}

/** The style nonce of a page response, checking the policy has no 'unsafe-inline'. */
function styleNonce(policy: string | undefined): string {
  expect(policy).toBeDefined();
  expect(policy).not.toContain('unsafe-inline');
  const styleSrc = (policy ?? '').split(';').find((directive) => directive.startsWith('style-src '));
  const nonce = /^style-src 'self' 'nonce-(?<nonce>[A-Za-z0-9+/]{22}==)'$/u.exec(styleSrc ?? '')?.groups?.['nonce'];
  expect(nonce, styleSrc).toBeDefined();
  return nonce ?? '';
}

async function trackCsp(page: Page): Promise<CspTracker> {
  const tracker: CspTracker = { consoleErrors: [], violations: [] };
  await page.exposeFunction('reportCspViolation', (violation: Violation) => {
    tracker.violations.push(violation);
  });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      const report: unknown = Reflect.get(window, 'reportCspViolation');
      if (typeof report === 'function') {
        Reflect.apply(report, window, [
          { blocked: event.blockedURI, directive: event.violatedDirective, sample: event.sample },
        ]);
      }
    });
  });
  page.on('console', (message) => {
    const text = message.text();
    if (message.type() === 'error' && /Content Security Policy/iu.test(text) && /style/iu.test(text)) {
      tracker.consoleErrors.push(text);
    }
  });
  return tracker;
}

function userId(body: unknown): number {
  if (
    typeof body === 'object' &&
    body !== null &&
    'user' in body &&
    typeof body.user === 'object' &&
    body.user !== null &&
    'id' in body.user &&
    typeof body.user.id === 'number'
  ) {
    return body.user.id;
  }
  throw new Error('sign-up answered without a user id');
}

test.describe('CSP style nonce (S9)', () => {
  for (const path of PUBLIC_PAGES) {
    test(`${path} runs under a nonce style-src with zero style CSP violations`, async ({ page }) => {
      const tracker = await trackCsp(page);
      const response = await page.goto(path);
      expect(response?.status()).toBe(200);
      const headers = response?.headers() ?? {};
      const nonce = styleNonce(headers['content-security-policy']);
      expect(headers['cache-control']).toBe('no-store');

      await expect(page.locator('h1')).toBeVisible();
      expect(await page.locator('app-root').getAttribute('ngcspnonce')).toBe(nonce);
      expect(styleViolations(tracker)).toEqual([]);
      expect(tracker.consoleErrors).toEqual([]);
    });
  }

  test('a <style> without the nonce is still refused (the policy is enforced)', async ({ page }) => {
    const tracker = await trackCsp(page);
    await page.goto('/es');
    await expect(page.locator('h1')).toBeVisible();
    const outline = await page.evaluate(() => {
      const style = document.createElement('style');
      style.textContent = 'body { outline: 7px solid rgb(1, 2, 3); }';
      document.head.append(style);
      return getComputedStyle(document.body).outlineWidth;
    });
    expect(outline).not.toBe('7px');
    await expect
      .poll(() => styleViolations(tracker).map((violation) => violation.directive))
      .toContain('style-src-elem');
  });

  test.describe('signed-in chat', () => {
    let other: APIRequestContext | undefined;

    test.afterEach(async () => {
      await other?.dispose();
    });

    test('dragging a room injects the CDK style with the page nonce and no CSP violation', async ({
      baseURL,
      page,
    }) => {
      const base = String(baseURL);
      const { origin } = new URL(base);
      const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
      const password = `Tq9-vLz-28Kpw-${run}-Mx!`;

      other = await request.newContext({ baseURL: base, extraHTTPHeaders: { Origin: origin } });
      const bob = await other.post('/api/auth/sign-up', {
        data: { acceptedTerms: true, name: `cspb${run}`, password },
      });
      expect(bob.status()).toBe(201);
      const bobId = userId(await bob.json());

      // The browser context's request shares its cookies: Alice is signed in in the page.
      const alice = await page.context().request.post('/api/auth/sign-up', {
        data: { acceptedTerms: true, name: `cspa${run}`, password },
        headers: { Origin: origin },
      });
      expect(alice.status()).toBe(201);
      const room = await page.context().request.post('/api/rooms', {
        data: { memberIds: [bobId], name: `CSP ${run}` },
        headers: { Origin: origin },
      });
      expect(room.status()).toBe(201);

      const tracker = await trackCsp(page);
      const response = await page.goto('/es/chat');
      const nonce = styleNonce(response?.headers()['content-security-policy']);

      const item = page.locator('.rooms li', { hasText: `CSP ${run}` });
      await expect(item).toBeVisible();
      const box = await item.boundingBox();
      expect(box).not.toBeNull();
      const x = (box?.x ?? 0) + (box?.width ?? 0) / 2;
      const y = (box?.y ?? 0) + (box?.height ?? 0) / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y + 20, { steps: 5 });
      await page.mouse.move(x, y + 40, { steps: 5 });

      // The CDK adds `@layer cdk-resets` on the first drag (L15); it must carry the page nonce.
      const runtimeStyles = async (): Promise<Array<{ cdk: boolean; nonce: string }>> =>
        page.evaluate(() =>
          [...document.querySelectorAll('style')].map((style) => ({
            cdk: style.textContent.includes('cdk-resets'),
            nonce: style.nonce,
          })),
        );
      await expect
        .poll(async () => {
          const styles = await runtimeStyles();
          return styles.some((style) => style.cdk);
        })
        .toBe(true);
      await page.mouse.up();

      // Every runtime <style>, the CDK one included, carries the nonce, and none is refused.
      const styles = await runtimeStyles();
      expect(styles.map((style) => style.nonce)).toEqual(styles.map(() => nonce));
      expect(styleViolations(tracker)).toEqual([]);
      expect(tracker.consoleErrors).toEqual([]);
    });
  });
});
