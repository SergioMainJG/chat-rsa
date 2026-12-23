import type { NextFunction, Request, Response } from 'express';

import { DEFAULT_LOCALE, isLocale, type Locale } from '@chat-rsa/contracts/i18n';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import {
  contentSecurityPolicyDirectives,
  createCspNonce,
  serializeContentSecurityPolicy,
} from './content-security-policy.js';

/**
 * The `ngCspNonce` value of `apps/web/src/index.html`. The Angular build copies it to the nonce of
 * every <script>, stylesheet and modulepreload it adds; each response replaces all of them.
 */
export const CSP_NONCE_PLACEHOLDER = '__CSP_NONCE__';

const INDEX_FILE = 'index.html';

export type SpaPagesOptions = {
  readonly isProduction: boolean;
  readonly onMissingPlaceholder: (locale: Locale) => void;
  readonly staticRoot: string;
};

type LocalePage = {
  /** Files of the build (POSIX paths relative to the locale directory), `index.html` excluded. */
  readonly assets: ReadonlySet<string>;
  /** `index.html` split at the placeholder; joined with the nonce of each response. */
  readonly parts: readonly string[];
};

/**
 * Serves the localized Angular `index.html` for every GET/HEAD page path (`/<locale>/…` that is not
 * a file of the build, `/index.html`) with a fresh style nonce in its CSP and in `ngCspNonce`,
 * `Cache-Control: no-store`. Files of the build and `/<locale>` itself (redirected to `/<locale>/`)
 * go on to `ServeStaticModule`. Each `index.html` is read once, at its first request, and nothing
 * of the request reaches the page: the locale only picks which file to send.
 */
export function createSpaPagesHandler(
  options: SpaPagesOptions,
): (req: Request, res: Response, next: NextFunction) => void {
  const pages = new Map<Locale, LocalePage>();
  const policyFor = (nonce: string): string =>
    serializeContentSecurityPolicy(
      contentSecurityPolicyDirectives({ isProduction: options.isProduction, styleNonce: nonce }),
    );

  const load = (locale: Locale): LocalePage | undefined => {
    const cached = pages.get(locale);
    if (cached) {
      return cached;
    }
    const page = readLocalePage(join(options.staticRoot, locale));
    if (!page) {
      // Not built (yet): ServeStaticModule answers, as without this handler.
      return undefined;
    }
    if (page.parts.length === 1) {
      options.onMissingPlaceholder(locale);
    }
    pages.set(locale, page);
    return page;
  };

  return (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      next();
      return;
    }
    const target = pageTarget(req.path);
    if (!target) {
      next();
      return;
    }
    const page = load(target.locale);
    if (!page || (target.file !== undefined && page.assets.has(target.file))) {
      next();
      return;
    }

    const nonce = createCspNonce();
    res.setHeader('Content-Security-Policy', policyFor(nonce));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(page.parts.join(nonce));
  };
}

/**
 * The locale and file a path asks for, or undefined when the path is not a page: outside the
 * locales, `/<locale>` itself (ServeStaticModule redirects it) or undecodable. The locale segment
 * is matched case-insensitively, like Express mounts `ServeStaticModule`'s `serveRoot`.
 */
function pageTarget(path: string): undefined | { file?: string; locale: Locale } {
  if (path === `/${INDEX_FILE}`) {
    return { locale: DEFAULT_LOCALE };
  }
  const groups = /^\/(?<segment>[^/]+)\/(?<rest>.*)$/u.exec(path)?.groups;
  const segment = groups?.['segment']?.toLowerCase();
  if (!groups || !isLocale(segment)) {
    return undefined;
  }
  try {
    return { file: decodeURIComponent(groups['rest'] ?? ''), locale: segment };
  } catch {
    return undefined;
  }
}

function readLocalePage(dir: string): LocalePage | undefined {
  let html: string;
  try {
    html = readFileSync(join(dir, INDEX_FILE), 'utf8');
  } catch {
    return undefined;
  }
  const assets = new Set<string>();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const file = relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/');
      if (file !== INDEX_FILE) {
        assets.add(file);
      }
    }
  }
  return { assets, parts: html.split(CSP_NONCE_PLACEHOLDER) };
}
