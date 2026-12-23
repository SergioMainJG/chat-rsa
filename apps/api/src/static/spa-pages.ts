import type { NextFunction, Request, Response } from 'express';

import { DEFAULT_LOCALE, isLocale, type Locale } from '@chat-rsa/contracts/i18n';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';

import {
  contentSecurityPolicyDirectives,
  createCspNonce,
  serializeContentSecurityPolicy,
} from './content-security-policy.js';

/**
 * The `ngCspNonce` value of `apps/web/src/index.html` (`<app-root ngCspNonce="__CSP_NONCE__">`).
 * The Angular build copies it to the nonce of every <script>, stylesheet and modulepreload it adds,
 * and each page response replaces all of them with a fresh nonce, the one in that response's CSP
 * `style-src`. Angular and `@angular/cdk` put that nonce on the <style> elements they inject at
 * runtime. The explanation lives here, not in the HTML, so it is not shipped to every client.
 */
export const CSP_NONCE_PLACEHOLDER = '__CSP_NONCE__';

/** How long a snapshot of a locale's build (or of its absence) is trusted before a cheap stat. */
export const DEFAULT_BUILD_CHECK_INTERVAL_MS = 1000;

const INDEX_FILE = 'index.html';

/**
 * The `renderPath` every `ServeStaticModule` mount registers (`AppModule`). Its render function
 * sends the raw `index.html`, so the root mount's render path must be answered here as a page too.
 */
export const STATIC_RENDER_PATH = '/_static_assets_only_';

export type SpaPagesOptions = {
  /** Defaults to `DEFAULT_BUILD_CHECK_INTERVAL_MS`. */
  readonly buildCheckIntervalMs?: number;
  readonly isProduction: boolean;
  /** Called once per build of a locale whose `index.html` has no placeholder. */
  readonly onMissingPlaceholder: (locale: Locale) => void;
  /** Called once per directory of the build that cannot be listed (its files are then pages). */
  readonly onUnreadableDirectory: (directory: string, error: unknown) => void;
  readonly staticRoot: string;
};

type LocalePage = {
  /** Files of the build (POSIX paths relative to the locale directory), every `index.html` excluded. */
  readonly assets: ReadonlySet<string>;
  /** Every file of the build named `index.html` (any case), at any depth: never sent raw. */
  readonly indexFiles: ReadonlySet<string>;
  /** `index.html` split at the placeholder; joined with the nonce of each response. */
  readonly parts: readonly string[];
};

type PageTarget = {
  /** The path `ServeStaticModule` would resolve, decoded and normalised like `send` does it. */
  readonly file: string;
  readonly locale: Locale;
  /** True for the root mount: only its `index.html` is a page, every other path goes on. */
  readonly root: boolean;
};

type Snapshot = {
  checkedAt: number;
  /** Undefined while the locale is not built: `ServeStaticModule` answers, as without this handler. */
  readonly page: LocalePage | undefined;
  /** What the build looked like when it was read; a different one means it was rebuilt. */
  readonly signature: string | undefined;
};

/**
 * Serves the localized Angular `index.html` for every GET/HEAD page path (`/<locale>/…` that is not
 * a file of the build, and any path the root mount would resolve to `index.html`) with a fresh
 * style nonce in its CSP and in `ngCspNonce`, `Cache-Control: no-store`. Files of the build and
 * `/<locale>` itself (redirected to `/<locale>/`) go on to `ServeStaticModule`. The decision is
 * made on the path as `ServeStaticModule` resolves it (decoded, then normalised), so no spelling of
 * a path to `index.html` (`//index.html`, `/./index.html`, `/%69ndex.html`, …) reaches it raw.
 *
 * Each locale's `index.html` and file list are kept in memory and re-checked with one `stat` at
 * most every `buildCheckIntervalMs`, so a rebuild into the static root is picked up without a
 * restart; a locale that is not built is re-checked at the same pace, except for a path to its
 * `index.html`, which is re-checked at once so the raw file never slips through. Nothing of the
 * request reaches the page: the locale only picks which file to send.
 */
export function createSpaPagesHandler(
  options: SpaPagesOptions,
): (req: Request, res: Response, next: NextFunction) => void {
  const checkInterval = options.buildCheckIntervalMs ?? DEFAULT_BUILD_CHECK_INTERVAL_MS;
  const snapshots = new Map<Locale, Snapshot>();
  const reportedDirectories = new Set<string>();
  const policyFor = (nonce: string): string =>
    serializeContentSecurityPolicy(
      contentSecurityPolicyDirectives({ isProduction: options.isProduction, styleNonce: nonce }),
    );
  const onUnreadable = (directory: string, error: unknown): void => {
    if (!reportedDirectories.has(directory)) {
      reportedDirectories.add(directory);
      options.onUnreadableDirectory(directory, error);
    }
  };

  const load = (locale: Locale, asksForIndex: boolean): LocalePage | undefined => {
    const now = Date.now();
    const cached = snapshots.get(locale);
    const recheck = asksForIndex && cached?.page === undefined;
    if (cached && !recheck && now - cached.checkedAt < checkInterval) {
      return cached.page;
    }
    const dir = join(options.staticRoot, locale);
    const signature = buildSignature(dir);
    if (cached && signature === cached.signature) {
      cached.checkedAt = now;
      return cached.page;
    }
    const page = signature === undefined ? undefined : readLocalePage(dir, onUnreadable);
    if (page?.parts.length === 1) {
      options.onMissingPlaceholder(locale);
    }
    snapshots.set(locale, { checkedAt: now, page, signature });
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
    const rendersIndex =
      target.root && target.file.replace(/\/+$/u, '').toLowerCase() === STATIC_RENDER_PATH.slice(1);
    const asksForIndex = rendersIndex || target.file.toLowerCase() === INDEX_FILE;
    if (target.root && !rendersIndex && !isIndexName(target.file)) {
      next();
      return;
    }
    const page = load(target.locale, asksForIndex);
    const isPage = target.root
      ? asksForIndex || page?.indexFiles.has(target.file) === true
      : page?.assets.has(target.file) === false;
    if (!page || !isPage) {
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
 * The locale and file a path asks for, or undefined when it is `/<locale>` itself
 * (ServeStaticModule redirects it) or undecodable (`send` refuses it). The locale segment is
 * matched case-insensitively, like Express mounts `ServeStaticModule`'s `serveRoot`; any other path
 * belongs to the root mount, which serves the default locale's build. The rest is decoded and
 * normalised the way `send` does it before it looks for a file, so `x/../main.js` is `main.js` and
 * `../package.json` stays outside the build (never an asset).
 */
function pageTarget(path: string): PageTarget | undefined {
  const mount = /^\/(?<segment>[^/]+)(?<rest>\/.*)?$/u.exec(path)?.groups;
  const segment = mount?.['segment']?.toLowerCase();
  const locale = isLocale(segment) ? segment : undefined;
  if (locale !== undefined && mount?.['rest'] === undefined) {
    return undefined;
  }
  const rest = locale === undefined ? path : (mount?.['rest'] ?? '/');
  let decoded: string;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    return undefined;
  }
  return {
    file: posix.normalize(`.${decoded}`),
    locale: locale ?? DEFAULT_LOCALE,
    root: locale === undefined,
  };
}

/** `index.html` size, mtime and inode plus the directory's mtime; undefined when not built. */
function buildSignature(dir: string): string | undefined {
  let index: { ino: number; mtimeMs: number; size: number };
  try {
    index = statSync(join(dir, INDEX_FILE));
  } catch {
    return undefined;
  }
  let dirMtime = -1;
  try {
    dirMtime = statSync(dir).mtimeMs;
  } catch {
    // The index stat answered, so the directory exists: its mtime is only a hint.
  }
  return `${index.ino}:${index.size}:${index.mtimeMs}:${dirMtime}`;
}

function isIndexName(file: string): boolean {
  return posix.basename(file).toLowerCase() === INDEX_FILE;
}

function readLocalePage(
  dir: string,
  onUnreadable: (directory: string, error: unknown) => void,
): LocalePage | undefined {
  let html: string;
  try {
    html = readFileSync(join(dir, INDEX_FILE), 'utf8');
  } catch {
    return undefined;
  }
  const assets = new Set<string>();
  const indexFiles = new Set<string>([INDEX_FILE]);
  listFiles(dir, '', assets, onUnreadable);
  for (const file of assets) {
    if (isIndexName(file)) {
      assets.delete(file);
      indexFiles.add(file);
    }
  }
  return { assets, indexFiles, parts: html.split(CSP_NONCE_PLACEHOLDER) };
}

/**
 * Adds every file under `dir` (POSIX paths relative to the locale directory) to `files`. A
 * directory that cannot be listed is reported and skipped: its files are answered as pages (with
 * the nonce), never with an error on every request.
 */
function listFiles(
  dir: string,
  prefix: string,
  files: Set<string>,
  onUnreadable: (directory: string, error: unknown) => void,
): void {
  const directory = join(dir, prefix);
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    onUnreadable(directory, error);
    return;
  }
  for (const entry of entries) {
    const file = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      listFiles(dir, file, files, onUnreadable);
    } else if (entry.isFile()) {
      files.add(file);
    }
  }
}
