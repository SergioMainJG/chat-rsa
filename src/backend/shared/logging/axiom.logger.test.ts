import { describe, expect, test } from 'bun:test';

import { createAxiomLogger } from './axiom.logger.ts';

function noop(): void {
  // Intentionally empty sink for tests that only assert Axiom delivery.
}

describe('createAxiomLogger', () => {
  test('writes structured JSON for Error and non-Error values without Axiom config', async () => {
    const lines: string[] = [];
    let fetchCalls = 0;
    const logger = createAxiomLogger({
      fetch: async () => {
        fetchCalls += 1;
        return new Response(null, { status: 200 });
      },
      write: (line) => {
        lines.push(line);
      },
    });

    logger.error(new TypeError('bad payload'));
    logger.error('plain failure');
    await logger.flush();

    expect(fetchCalls).toBe(0);
    expect(lines).toHaveLength(2);

    const first = JSON.parse(lines[0] ?? '{}');
    expect(first.level).toBe('error');
    expect(first.service).toBe('chat-rsa');
    expect(first.message).toBe('bad payload');
    expect(first.error.name).toBe('TypeError');
    expect(typeof first['_time']).toBe('string');

    const second = JSON.parse(lines[1] ?? '{}');
    expect(second.message).toBe('plain failure');
    expect(second.error).toBeUndefined();
  });

  test('flushes buffered events to Axiom edge ingest endpoint with Bearer auth', async () => {
    const requests: Array<{ readonly body: string; readonly headers: Headers; readonly url: string }> = [];
    const logger = createAxiomLogger({
      axiom: { dataset: 'chat-rsa-logs', token: 'xaat-test-token' },
      fetch: async (url, init) => {
        requests.push({
          body: typeof init.body === 'string' ? init.body : '',
          headers: new Headers(init.headers),
          url,
        });
        return new Response(null, { status: 200 });
      },
      flushIntervalMs: 60_000,
      write: noop,
    });

    logger.info('Server listening', { port: 3000 });
    logger.warn('guard.rate_limited', { key: 'ip:1.2.3.4' });
    logger.error(new Error('db timeout'), { path: '/api/rooms' });
    await logger.flush();

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('https://us-east-1.aws.edge.axiom.co/v1/ingest/chat-rsa-logs');
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer xaat-test-token');
    expect(requests[0]?.headers.get('content-type')).toBe('application/json');

    const payload = JSON.parse(requests[0]?.body ?? '[]');
    expect(payload).toHaveLength(3);
    expect(payload[0]?.level).toBe('info');
    expect(payload[0]?.context).toEqual({ port: 3000 });
    expect(payload[1]?.level).toBe('warn');
    expect(payload[1]?.message).toBe('guard.rate_limited');
    expect(payload[2]?.level).toBe('error');
    expect(payload[2]?.message).toBe('db timeout');
    expect(payload[2]?.context).toEqual({ path: '/api/rooms' });
  });

  test('supports custom Axiom edge endpoint with trailing slash normalized', async () => {
    const urls: string[] = [];
    const logger = createAxiomLogger({
      axiom: {
        dataset: 'chat-rsa-logs',
        endpoint: 'https://eu-central-1.aws.edge.axiom.co/',
        token: 'xaat-test-token',
      },
      fetch: async (url) => {
        urls.push(url);
        return new Response(null, { status: 200 });
      },
      flushIntervalMs: 60_000,
      write: noop,
    });

    logger.info('ping');
    await logger.flush();

    expect(urls).toEqual(['https://eu-central-1.aws.edge.axiom.co/v1/ingest/chat-rsa-logs']);
  });

  test('swallows network errors on flush so the app never crashes', async () => {
    const logger = createAxiomLogger({
      axiom: { dataset: 'chat-rsa-prod', token: 'xaat-test-token' },
      fetch: async () => {
        throw new Error('network down');
      },
      flushIntervalMs: 60_000,
      write: noop,
    });

    logger.error(new Error('something broke'));
    await logger.flush();
    expect(true).toBe(true);
  });
});
