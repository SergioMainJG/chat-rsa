import { HttpException, HttpStatus } from '@nestjs/common';

/** A 429 that carries how long to wait; `HttpErrorFilter` sends it as `Retry-After` (whole seconds). */
export class TooManyRequestsException extends HttpException {
  constructor(
    message: string,
    readonly retryAfterSeconds: number,
  ) {
    super({ error: 'Too Many Requests', message }, HttpStatus.TOO_MANY_REQUESTS);
  }
}
