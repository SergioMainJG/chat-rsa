import type { Request } from 'express';
import type { Observable } from 'rxjs';

import {
  BadRequestException,
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/internal';

import {
  isUnsafeMethod,
  JSON_BODY_INVALID,
  JSON_CONTENT_TYPE_REQUIRED,
  mediaTypeOf,
} from './request-guard.middleware.js';

/**
 * A handler that reads `@Body()` only takes `application/json`, even with no body at all (legacy
 * `readJsonObject`: 415). `createRequestGuard` already refused any other body type; this covers a
 * request with neither a body nor a `Content-Type`, and answers 400 `Request body must be valid
 * JSON` to an `application/json` one whose body was empty (the guard leaves `req.body` unset).
 * Bodiless routes (sign-out, refresh, leaving a room) take none. Runs after the guards, so an
 * anonymous caller still gets the 401 first.
 */
@Injectable()
export class JsonBodyInterceptor implements NestInterceptor {
  private readonly readsBody = new WeakMap<object, boolean>();

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() === 'http') {
      const req = context.switchToHttp().getRequest<Request>();
      if (isUnsafeMethod(req.method) && this.handlerReadsBody(context)) {
        if (mediaTypeOf(req.headers['content-type']) !== 'application/json') {
          throw new UnsupportedMediaTypeException(JSON_CONTENT_TYPE_REQUIRED);
        }
        const body: unknown = Reflect.get(req, 'body');
        if (body === undefined) {
          throw new BadRequestException(JSON_BODY_INVALID);
        }
      }
    }
    return next.handle();
  }

  private handlerReadsBody(context: ExecutionContext): boolean {
    const handler = context.getHandler();
    const known = this.readsBody.get(handler);
    if (known !== undefined) {
      return known;
    }
    const args: unknown = Reflect.getMetadata(
      ROUTE_ARGS_METADATA,
      context.getClass(),
      handler.name,
    );
    const reads =
      typeof args === 'object' &&
      args !== null &&
      Object.keys(args).some((key) => key.split(':')[0] === String(RouteParamtypes.BODY));
    this.readsBody.set(handler, reads);
    return reads;
  }
}
