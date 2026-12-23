import type { NextFunction, Request, Response } from 'express';

import { SESSION_COOKIE } from '@chat-rsa/contracts/auth';
import {
  BadRequestException,
  ForbiddenException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';

/** Largest JSON body the API reads (legacy `MAX_JSON_BODY_BYTES`). */
export const MAX_JSON_BODY_BYTES = 64 * 1024;
export const JSON_CONTENT_TYPE_REQUIRED = 'Content-Type must be application/json';
export const JSON_BODY_INVALID = 'Request body must be valid JSON';

const UNSAFE_METHODS = new Set(['DELETE', 'PATCH', 'POST', 'PUT']);
/** `Sec-Fetch-Site` values a browser sends for requests that did not come from another site. */
const SAME_SITE_FETCH = new Set(['none', 'same-origin']);

/** True for the methods a CSRF attack uses to change state. */
export function isUnsafeMethod(method: string): boolean {
  return UNSAFE_METHODS.has(method.toUpperCase());
}

/** Media type without parameters, lower-cased (`''` when absent). */
export function mediaTypeOf(contentType: string | undefined): string {
  return (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

/**
 * The legacy `http.guard.ts` origin check plus `http.json-body.ts`, for every unsafe request:
 *
 * - CSRF: an `Origin` outside `trustedOrigins` is a 403 `Origin not allowed`, and so is a
 *   cookie-authenticated request without one (a bearer `Authorization` wins over the cookie, as in
 *   `credentialOf`). A cross-site `Sec-Fetch-Site` without an allowed `Origin` is refused too.
 * - Under `/api` (any letter case, as Express routes it): a body must be `application/json` (415), at
 *   most 64 KiB (413) and a JSON object (400). It is read here, before Nest's body parsers, so no
 *   other body type is ever parsed. A request with neither a body nor a `Content-Type` passes, and
 *   so does an `application/json` one whose body is empty (0 bytes, as Nest's JSON parser allowed),
 *   so bodiless routes (refresh, sign-out, leaving a room) accept it; `JsonBodyInterceptor` refuses
 *   both on routes that read a body.
 *
 * Errors go to the exception filter, so they have the API's error shape. Registered by
 * `configureApp` ahead of every route; the app is created without Nest's body parsers
 * (`APP_OPTIONS`), so this is the only code that reads a body.
 */
export function createRequestGuard(
  trustedOrigins: readonly string[],
): (req: Request, res: Response, next: NextFunction) => void {
  const allowed = new Set(trustedOrigins);
  return (req: Request, _res: Response, next: NextFunction): void => {
    void guardRequest(req, allowed, next);
  };
}

async function guardRequest(
  req: Request,
  allowed: ReadonlySet<string>,
  next: NextFunction,
): Promise<void> {
  let failure: unknown = null;
  try {
    if (isUnsafeMethod(req.method)) {
      if (!originAllowed(req, allowed)) {
        throw new ForbiddenException('Origin not allowed');
      }
      if (isApiPath(req.path)) {
        const body = await readJsonBody(req);
        if (body !== undefined) {
          Reflect.set(req, 'body', body);
        }
      }
    }
  } catch (error: unknown) {
    failure = error;
  }
  if (failure === null) {
    next();
  } else {
    next(failure);
  }
}

function originAllowed(req: Request, allowed: ReadonlySet<string>): boolean {
  const { origin } = req.headers;
  if (typeof origin === 'string') {
    return allowed.has(origin);
  }
  const fetchSite = req.headers['sec-fetch-site'];
  if (typeof fetchSite === 'string' && !SAME_SITE_FETCH.has(fetchSite)) {
    return false;
  }
  return !(hasSessionCookie(req.headers.cookie) && !hasBearer(req.headers.authorization));
}

/**
 * The parsed JSON object, or `undefined` for a request with no body and no `Content-Type`, or an
 * `application/json` one with an empty body.
 */
async function readJsonBody(req: Request): Promise<object | undefined> {
  const mediaType = mediaTypeOf(req.headers['content-type']);
  if (mediaType === '' && !hasBody(req)) {
    return undefined;
  }
  if (mediaType !== 'application/json') {
    throw new UnsupportedMediaTypeException(JSON_CONTENT_TYPE_REQUIRED);
  }
  const text = await readCappedText(req, MAX_JSON_BODY_BYTES);
  if (text.length === 0) {
    return undefined;
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new BadRequestException(JSON_BODY_INVALID);
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('Request body must be a JSON object');
  }
  return body;
}

/**
 * The body as UTF-8 text, refusing more than `max` bytes. A declared length is checked first, and
 * the bytes past the cap are discarded as they arrive, so a lying or missing length cannot exhaust
 * memory.
 */
function hasBearer(authorization: string | undefined): boolean {
  return (
    typeof authorization === 'string' &&
    authorization.startsWith('Bearer ') &&
    authorization.slice('Bearer '.length).trim().length > 0
  );
}

function hasBody(req: Request): boolean {
  if (req.headers['transfer-encoding'] !== undefined) {
    return true;
  }
  const length = req.headers['content-length'];
  return length !== undefined && length !== '0';
}

function hasSessionCookie(cookieHeader: string | undefined): boolean {
  if (typeof cookieHeader !== 'string') {
    return false;
  }
  return cookieHeader.split(';').some((part) => {
    const [name = '', ...value] = part.split('=');
    return name.trim() === SESSION_COOKIE && value.join('=').trim().length > 0;
  });
}

/**
 * True for every path Express routes to the `/api` handlers: it matches case-insensitively and with
 * or without a trailing slash, so `/API/auth/sign-in` reaches the same route (S9 B8).
 */
function isApiPath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower === '/api' || lower.startsWith('/api/');
}

async function readCappedText(req: Request, max: number): Promise<string> {
  const tooLarge = (): PayloadTooLargeException =>
    new PayloadTooLargeException(`Request body must be at most ${String(max)} bytes`);
  if (Number(req.headers['content-length'] ?? 0) > max) {
    req.resume();
    throw tooLarge();
  }
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let refused = false;
    req.on('data', (chunk: Buffer) => {
      if (refused) {
        return;
      }
      total += chunk.byteLength;
      if (total > max) {
        refused = true;
        chunks.length = 0;
        reject(tooLarge());
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!refused) {
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    });
    req.on('error', reject);
  });
}
