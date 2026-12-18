import type { Logger } from '../domain/logger.ts';
import type { Result } from '../domain/result.ts';

import { AppError, InternalServerError } from '../domain/app.error.ts';
import { errorResponse } from './http.error-response.ts';
import { SECURITY_HEADERS } from './security-headers.ts';

const CRITICAL_METHODS = new Set(['DELETE', 'POST', 'PUT']);

/**
 * Runs a handler so both failure paths reach the client in the same shape: thrown `AppError`s keep
 * their status, and anything else is logged and hidden behind a 500.
 */
export async function respond(
  request: Request,
  logger: Logger,
  run: () => Promise<Response> | Response,
): Promise<Response> {
  const startedAt = Date.now();
  const path = new URL(request.url).pathname;
  try {
    const response = await run();
    if (CRITICAL_METHODS.has(request.method) && response.status >= 200 && response.status < 300) {
      logger.info?.('http.request', {
        durationMs: Date.now() - startedAt,
        method: request.method,
        path,
        status: response.status,
      });
    }
    return response;
  } catch (error) {
    if (error instanceof AppError) {
      return errorResponse(request, error);
    }
    logger.error(error, { method: request.method, path });
    return errorResponse(request, new InternalServerError());
  }
}

/** The value as JSON with `status`, or the expected failure rendered by `errorResponse`. */
export function resultResponse<T>(
  request: Request,
  result: Result<T, AppError>,
  status = 200,
): Response {
  return result.ok
    ? Response.json(result.value, { headers: SECURITY_HEADERS, status })
    : errorResponse(request, result.error);
}
