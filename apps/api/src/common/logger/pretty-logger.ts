import { ConsoleLogger, type ConsoleLoggerOptions, type LogLevel } from '@nestjs/common';

const ANSI = {
  bold: '\u001B[1m',
  cyan: '\u001B[36m',
  dim: '\u001B[2m',
  green: '\u001B[32m',
  indigo: '\u001B[38;5;105m',
  magenta: '\u001B[35m',
  red: '\u001B[31m',
  reset: '\u001B[0m',
  yellow: '\u001B[33m',
} as const;

type LevelStyle = {
  readonly color: string;
  readonly icon: string;
  readonly label: string;
};

const LEVEL_STYLES: Readonly<Record<LogLevel, LevelStyle>> = {
  debug: { color: ANSI.magenta, icon: '◆', label: 'DEBUG' },
  error: { color: ANSI.red, icon: '✖', label: 'ERROR' },
  fatal: { color: ANSI.red, icon: '✖', label: 'FATAL' },
  log: { color: ANSI.green, icon: '●', label: 'INFO ' },
  verbose: { color: ANSI.cyan, icon: '·', label: 'VERB ' },
  warn: { color: ANSI.yellow, icon: '▲', label: 'WARN ' },
};

const CONTEXT_WIDTH = 22;

/**
 * Clean, aligned terminal logger for NestJS. Falls back automatically to NestJS structured JSON
 * logging when `json: true` is configured.
 */
export class PrettyLogger extends ConsoleLogger {
  private readonly useColor: boolean;

  constructor(options: ConsoleLoggerOptions = {}) {
    super({
      redact: ['password', 'authorization', 'cookie', 'token', 'secret'],
      ...options,
    });
    const noColor = process.env['NO_COLOR'] !== undefined;
    this.useColor = !noColor && (options.colors ?? !options.json);
  }

  /** Renders one formatted terminal log line (exposed for deterministic unit tests). */
  formatPrettyLine(
    message: unknown,
    context: string,
    logLevel: LogLevel,
    params?: Record<string, unknown>,
    now: Date = new Date(),
  ): string {
    const style = LEVEL_STYLES[logLevel];
    const time = formatTime(now);
    const badge = `${style.icon} ${style.label}`;
    const ctxText =
      context.length > CONTEXT_WIDTH ? `${context.slice(0, CONTEXT_WIDTH - 1)}…` : context;
    const paddedCtx = ctxText.padEnd(CONTEXT_WIDTH, ' ');
    const body = stringifyMessage(message);
    const meta = formatParams(params);

    if (!this.useColor) {
      const ctxPart = context ? `  ${paddedCtx}` : '';
      const metaPart = meta ? `  ${meta}` : '';
      return `${time}  ${badge}${ctxPart}  ${body}${metaPart}`;
    }

    const coloredTime = `${ANSI.dim}${time}${ANSI.reset}`;
    const coloredBadge = `${ANSI.bold}${style.color}${badge}${ANSI.reset}`;
    const coloredCtx = context ? `  ${ANSI.indigo}${paddedCtx}${ANSI.reset}` : '';
    const coloredMeta = meta ? `  ${ANSI.dim}${meta}${ANSI.reset}` : '';
    return `${coloredTime}  ${coloredBadge}${coloredCtx}  ${body}${coloredMeta}`;
  }

  protected override printMessages(
    messages: unknown[],
    context = '',
    logLevel: LogLevel = 'log',
    writeStreamType?: 'stderr' | 'stdout',
    errorStack?: unknown,
    params?: Record<string, unknown>,
  ): void {
    if (this.options.json) {
      super.printMessages(messages, context, logLevel, writeStreamType, errorStack, params);
      return;
    }

    // The same masking ConsoleLogger applies before its own (JSON or plain) output.
    const safeParams = params && this.redactParams(params);
    const stream = writeStreamType === 'stderr' ? process.stderr : process.stdout;
    for (const message of messages) {
      const line = this.formatPrettyLine(
        this.redact(this.resolveMessage(message)),
        context,
        logLevel,
        safeParams,
      );
      stream.write(`${line}\n`);
    }

    if (typeof errorStack === 'string' && errorStack.length > 0) {
      const indented = errorStack
        .split('\n')
        .map((row) => `    ${row}`)
        .join('\n');
      const output = this.useColor ? `${ANSI.dim}${ANSI.red}${indented}${ANSI.reset}` : indented;
      process.stderr.write(`${output}\n`);
    }
  }

  private redactParams(params: Record<string, unknown>): Record<string, unknown> {
    const redacted = this.redact(params);
    return typeof redacted === 'object' && redacted !== null ? { ...redacted } : {};
  }
}

/**
 * Decides whether to emit structured JSON logs vs. human-readable terminal logs. Explicit
 * `LOG_FORMAT` (`json` | `pretty`) always wins. Otherwise, production uses JSON only when stdout is
 * not an interactive TTY (e.g., containers and cloud log drains).
 */
export function shouldUseJsonLogs(options: {
  readonly isProduction: boolean;
  readonly isTty?: boolean;
  readonly logFormat?: string;
}): boolean {
  if (options.logFormat === 'json') {
    return true;
  }
  if (options.logFormat === 'pretty') {
    return false;
  }
  return options.isProduction && options.isTty !== true;
}

/** Builds a compact startup banner for interactive terminal runs. */
export function formatStartupBanner(options: {
  readonly env: string;
  readonly nodeVersion: string;
  readonly port: number;
  readonly useColor?: boolean;
}): string {
  const color = options.useColor ?? process.env['NO_COLOR'] === undefined;
  const url = `http://localhost:${options.port}`;
  const health = `${url}/api/health`;

  if (!color) {
    return [
      '',
      '  Komwasai API (NestJS 12 + Angular 22)',
      `  ├─ Local:   ${url}`,
      `  ├─ Health:  ${health}`,
      `  └─ Runtime: Node ${options.nodeVersion} · ${options.env}`,
      '',
    ].join('\n');
  }

  return [
    '',
    `  ${ANSI.bold}${ANSI.indigo}Komwasai API${ANSI.reset} ${ANSI.dim}(NestJS 12 + Angular 22)${ANSI.reset}`,
    `  ${ANSI.dim}├─${ANSI.reset} Local:   ${ANSI.cyan}${url}${ANSI.reset}`,
    `  ${ANSI.dim}├─${ANSI.reset} Health:  ${ANSI.dim}${health}${ANSI.reset}`,
    `  ${ANSI.dim}└─${ANSI.reset} Runtime: ${ANSI.dim}Node ${options.nodeVersion} · ${options.env}${ANSI.reset}`,
    '',
  ].join('\n');
}

function formatParams(params?: Record<string, unknown>): string {
  if (!params) {
    return '';
  }
  const entries = Object.entries(params);
  if (entries.length === 0) {
    return '';
  }
  return entries.map(([key, value]) => `${key}=${stringifyMessage(value)}`).join(' ');
}

function formatTime(date: Date): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function stringifyMessage(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value instanceof Error) {
    return value.message;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return '[Unserializable]';
  }
}
