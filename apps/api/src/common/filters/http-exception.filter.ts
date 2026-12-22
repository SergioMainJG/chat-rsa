import type { ErrorResponse, FieldError } from '@chat-rsa/contracts/error';
import type { Request, Response } from 'express';

import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import { TooManyRequestsException } from '../http/too-many-requests.exception.js';
import { getRequestId } from '../request-context/request-context.js';

@Catch()
export class HttpErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const correlationId = getRequestId() ?? randomUUID();
    const isHttp = exception instanceof HttpException;
    const statusCode = isHttp ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;

    let message = 'An unexpected error occurred';
    let errorName = statusName(statusCode);
    let fieldErrors: readonly FieldError[] | undefined;

    if (isHttp) {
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
