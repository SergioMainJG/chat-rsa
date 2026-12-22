import { type ArgumentsHost, BadRequestException, Logger } from '@nestjs/common';

import { requestContextStorage } from '../request-context/request-context.js';
import { HttpErrorFilter } from './http-exception.filter.js';

type Captured = { body?: unknown; headers: Record<string, string>; status?: number };

/** A host whose response records what the filter wrote into `captured`. */
function hostFor(): { readonly captured: Captured; readonly host: ArgumentsHost } {
  const captured: Captured = { headers: {} };
  const response = {
    json(body: unknown) {
      captured.body = body;
      return response;
    },
    setHeader(name: string, value: string) {
      captured.headers[name] = value;
    },
    status(code: number) {
      captured.status = code;
      return response;
    },
  };
  const request = { method: 'POST', originalUrl: '/api/rooms?x=1', url: '/api/rooms?x=1' };
  const http = { getRequest: () => request, getResponse: () => response };
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- minimal host double
  return { captured, host: { switchToHttp: () => http } as unknown as ArgumentsHost };
}

describe('HttpErrorFilter (S9 B10)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs an unexpected error with its request id and answers a generic 500', () => {
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(vi.fn());
    const { captured, host } = hostFor();
    const failure = new Error('connect ECONNREFUSED 10.0.0.5:5432 password=hunter2');

    requestContextStorage.run({ requestId: 'req-123' }, () => {
      new HttpErrorFilter().catch(failure, host);
    });

    expect(captured.status).toBe(500);
    expect(captured.body).toMatchObject({
      correlationId: 'req-123',
      error: 'Internal Server Error',
      message: 'An unexpected error occurred',
      statusCode: 500,
    });
    expect(JSON.stringify(captured.body)).not.toContain('ECONNREFUSED');
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls[0]?.[0]).toBe('Unhandled error on POST /api/rooms (request req-123)');
    expect(errors.mock.calls[0]?.[1]).toBe(failure.stack);
  });

  it('does not log HttpExceptions, which are answers rather than failures', () => {
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(vi.fn());
    const { captured, host } = hostFor();

    requestContextStorage.run({ requestId: 'req-456' }, () => {
      new HttpErrorFilter().catch(new BadRequestException('Unknown field'), host);
    });

    expect(captured.status).toBe(400);
    expect(captured.body).toMatchObject({ message: 'Unknown field', statusCode: 400 });
    expect(errors).not.toHaveBeenCalled();
  });
});
