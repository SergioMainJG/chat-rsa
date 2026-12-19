import type { LogContext, Logger } from '../domain/logger.ts';

export type AxiomConfig = {
  readonly dataset: string;
  readonly endpoint?: string;
  readonly token: string;
};

export type AxiomFetch = (url: string, init: RequestInit) => Promise<Response>;

export type AxiomLoggerOptions = {
  readonly axiom?: AxiomConfig;
  readonly batchSize?: number;
  readonly fetch?: AxiomFetch;
  readonly flushIntervalMs?: number;
  readonly maxBufferSize?: number;
  readonly service?: string;
  readonly timeoutMs?: number;
  readonly write?: (line: string, level: LogLevel) => void;
};

export type FlushableLogger = Required<Logger> & {
  readonly flush: () => Promise<void>;
};

export type LogLevel = 'error' | 'info' | 'warn';

type LogEntry = {
  readonly _time: string;
  readonly context?: LogContext;
  readonly error?: SerializedError;
  readonly level: LogLevel;
  readonly message: string;
  readonly service: string;
};

type SerializedError = {
  readonly message: string;
  readonly name: string;
  readonly stack?: string;
};

const DEFAULT_AXIOM_ENDPOINT = 'https://us-east-1.aws.edge.axiom.co';
const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_FLUSH_INTERVAL_MS = 2000;
const DEFAULT_MAX_BUFFER_SIZE = 100;
const DEFAULT_SERVICE = 'chat-rsa';
const DEFAULT_TIMEOUT_MS = 3000;

function defaultWrite(line: string, level: LogLevel): void {
  const stream = level === 'info' ? process.stdout : process.stderr;
  stream.write(`${line}\n`);
}

function serializeError(error: unknown): {
  readonly error?: SerializedError;
  readonly message: string;
} {
  if (error instanceof Error) {
    return {
      error: {
        message: error.message,
        name: error.name,
        ...(error.stack === undefined ? {} : { stack: error.stack }),
      },
      message: error.message,
    };
  }
  return { message: String(error) };
}

/**
 * Structured JSON logger that always writes to stdout/stderr and optionally ships batches to
 * Axiom's HTTP Ingest API. Delivery failures are swallowed so observability outages never affect
 * the app.
 */
export function createAxiomLogger(options: AxiomLoggerOptions = {}): FlushableLogger {
  const {
    axiom,
    batchSize = DEFAULT_BATCH_SIZE,
    fetch: fetchImpl = async (url, init) => globalThis.fetch(url, init),
    flushIntervalMs = DEFAULT_FLUSH_INTERVAL_MS,
    maxBufferSize = DEFAULT_MAX_BUFFER_SIZE,
    service = DEFAULT_SERVICE,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    write = defaultWrite,
  } = options;

  const buffer: LogEntry[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> = Promise.resolve();

  async function sendBatch(batch: readonly LogEntry[]): Promise<void> {
    if (!axiom || batch.length === 0) {
      return;
    }
    const base = (axiom.endpoint ?? DEFAULT_AXIOM_ENDPOINT).replace(/\/+$/u, '');
    const url = `${base}/v1/ingest/${encodeURIComponent(axiom.dataset)}`;
    try {
      await fetchImpl(url, {
        body: JSON.stringify(batch),
        headers: {
          Authorization: `Bearer ${axiom.token}`,
          'Content-Type': 'application/json',
        },
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      // Never throw from the logger: stdout/stderr already captured the structured event.
    }
  }

  async function flush(): Promise<void> {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    const batch = axiom && buffer.length > 0 ? buffer.splice(0, buffer.length) : [];
    const next = pending.then(async () => sendBatch(batch));
    pending = next;
    await next;
  }

  function scheduleFlush(): void {
    if (!axiom || timer !== undefined) {
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, flushIntervalMs);
    if (typeof timer === 'object' && 'unref' in timer) {
      timer.unref();
    }
  }

  function record(entry: LogEntry): void {
    write(JSON.stringify(entry), entry.level);

    if (!axiom) {
      return;
    }
    if (buffer.length >= maxBufferSize) {
      buffer.shift();
    }
    buffer.push(entry);
    if (buffer.length >= batchSize) {
      void flush();
    } else {
      scheduleFlush();
    }
  }

  return {
    error: (raw, context) => {
      const details = serializeError(raw);
      record({
        _time: new Date().toISOString(),
        ...(context ? { context } : {}),
        ...details,
        level: 'error',
        service,
      });
    },
    flush,
    info: (message, context) => {
      record({
        _time: new Date().toISOString(),
        ...(context ? { context } : {}),
        level: 'info',
        message,
        service,
      });
    },
    warn: (message, context) => {
      record({
        _time: new Date().toISOString(),
        ...(context ? { context } : {}),
        level: 'warn',
        message,
        service,
      });
    },
  };
}
