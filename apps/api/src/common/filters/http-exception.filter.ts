import type { ErrorResponse, FieldError } from '@chat-rsa/contracts/error';
import type { Request, Response } from 'express';

import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import { TooManyRequestsException } from '../http/too-many-requests.exception.js';
import { getRequestId } from '../request-context/request-context.js';

const UNEXPECTED_MESSAGE = 'An unexpected error occurred';

/**
 * Every HTTP error in the API's `ErrorResponse` shape. An unexpected error (anything but an
 * `HttpException`) answers a generic 500 and is logged with its request id and stack (S9 B10).
 */
@Catch()
export class HttpErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpErrorFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const correlationId = getRequestId() ?? randomUUID();
    const isHttp = exception instanceof HttpException;
    const statusCode = isHttp ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;

    const { errorName, fieldErrors, message } = isHttp
      ? describeHttpException(exception, statusCode)
      : { errorName: statusName(statusCode), fieldErrors: undefined, message: UNEXPECTED_MESSAGE };

    if (!isHttp) {
      this.logUnexpected(exception, request, correlationId);
    }

    const payload: ErrorResponse = {
      correlationId,
      error: errorName,
      ...(fieldErrors && fieldErrors.length > 0 ? { errors: fieldErrors } : {}),
      message,
      path: request.originalUrl || request.url,
      statusCode,
      timestamp: new Date().toISOString(),
    };

    response.setHeader('X-Correlation-Id', correlationId);
    if (exception instanceof TooManyRequestsException) {
      response.setHeader('Retry-After', String(exception.retryAfterSeconds));
    }
    response.status(statusCode).json(payload);
  }

  /** Method and path only: the query string may carry values that do not belong in logs. */
  private logUnexpected(exception: unknown, request: Request, correlationId: string): void {
    const path = (request.originalUrl || request.url).split('?')[0] ?? '';
    this.logger.error(
      `Unhandled error on ${request.method} ${path} (request ${correlationId})`,
      exception instanceof Error ? exception.stack : String(exception),
    );
  }
}

/** The message, error name and field errors an `HttpException` carries. */
function describeHttpException(
  exception: HttpException,
  statusCode: number,
): { errorName: string; fieldErrors: readonly FieldError[] | undefined; message: string } {
  let message = UNEXPECTED_MESSAGE;
  let errorName = statusName(statusCode);
  let fieldErrors: readonly FieldError[] | undefined;
  const raw = exception.getResponse();
  if (typeof raw === 'string') {
    message = raw;
  } else if (isRecord(raw)) {
    const rawMessage = raw['message'];
    if (typeof rawMessage === 'string') {
      message = rawMessage;
    } else if (Array.isArray(rawMessage) && typeof rawMessage[0] === 'string') {
      message = rawMessage[0];
    }
    if (typeof raw['error'] === 'string') {
      errorName = raw['error'];
    }
    if (isFieldErrors(raw['errors'])) {
      fieldErrors = raw['errors'];
    }
  }
  return { errorName, fieldErrors, message };
}

function isFieldErrors(value: unknown): value is readonly FieldError[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        isRecord(item) && typeof item['field'] === 'string' && typeof item['message'] === 'string',
    )
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function statusName(statusCode: number): string {
  switch (statusCode) {
    case 400: {
      return 'Bad Request';
    }
    case 401: {
      return 'Unauthorized';
    }
    case 403: {
      return 'Forbidden';
    }
    case 404: {
      return 'Not Found';
    }
    case 409: {
      return 'Conflict';
    }
    case 413: {
      return 'Payload Too Large';
    }
    case 415: {
      return 'Unsupported Media Type';
    }
    case 429: {
      return 'Too Many Requests';
    }
    default: {
      return 'Internal Server Error';
    }
  }
}
