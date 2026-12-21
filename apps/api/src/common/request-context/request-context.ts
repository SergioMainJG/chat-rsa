import type { NextFunction } from 'express';

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export type RequestContext = {
  readonly requestId: string;
};

type HeaderReader = {
  header: (name: string) => string | undefined;
};

type HeaderWriter = {
  setHeader: (name: string, value: string) => unknown;
};

const REQUEST_ID_HEADER = 'x-request-id';
const VALID_REQUEST_ID = /^[\u0021-\u007E]{1,128}$/u;

export const requestContextStorage = new AsyncLocalStorage<RequestContext>();

/** Returns the active request context, or undefined outside a request. */
export function getRequestContext(): RequestContext | undefined {
  return requestContextStorage.getStore();
}

/** Returns the active request ID, or undefined outside a request. */
export function getRequestId(): string | undefined {
  return requestContextStorage.getStore()?.requestId;
}

/** Propagates a request ID through AsyncLocalStorage and echoes it in X-Request-Id. */
export function requestContextMiddleware(
  req: HeaderReader,
  res: HeaderWriter,
  next: NextFunction,
): void {
  const incoming = req.header(REQUEST_ID_HEADER)?.trim();
  const requestId = incoming && VALID_REQUEST_ID.test(incoming) ? incoming : randomUUID();
  res.setHeader('X-Request-Id', requestId);
  requestContextStorage.run({ requestId }, next);
}
