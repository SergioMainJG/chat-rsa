import { getRequestId, requestContextMiddleware } from './request-context.js';

type MockReqRes = {
  headers: Map<string, string>;
  req: { header: (name: string) => string | undefined };
  res: { setHeader: (name: string, value: string) => void };
};

function createMockReqRes(incomingId?: string): MockReqRes {
  const headers = new Map<string, string>();
  return {
    headers,
    req: {
      header: (name: string) => (name.toLowerCase() === 'x-request-id' ? incomingId : undefined),
    },
    res: {
      setHeader: (name: string, value: string) => {
        headers.set(name, value);
      },
    },
  };
}

describe('requestContextMiddleware', () => {
  it('generates a UUID when no X-Request-Id header is present', () => {
    const { headers, req, res } = createMockReqRes();
    let observed: string | undefined;

    requestContextMiddleware(req, res, () => {
      observed = getRequestId();
    });

    expect(observed).toMatch(/^[0-9a-f-]{36}$/u);
    expect(headers.get('X-Request-Id')).toBe(observed);
    expect(getRequestId()).toBeUndefined();
  });

  it('reuses a valid incoming X-Request-Id header', () => {
    const { headers, req, res } = createMockReqRes('req-12345');
    let observed: string | undefined;

    requestContextMiddleware(req, res, () => {
      observed = getRequestId();
    });

    expect(observed).toBe('req-12345');
    expect(headers.get('X-Request-Id')).toBe('req-12345');
  });

  it('ignores an invalid incoming X-Request-Id header', () => {
    const { headers, req, res } = createMockReqRes('bad header with spaces');
    let observed: string | undefined;

    requestContextMiddleware(req, res, () => {
      observed = getRequestId();
    });

    expect(observed).not.toBe('bad header with spaces');
    expect(headers.get('X-Request-Id')).toBe(observed);
  });
});
