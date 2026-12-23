export type LogContext = Readonly<Record<string, unknown>>;

/** Port for structured observability events; `main.ts` provides the concrete sink. */
export type Logger = {
  readonly error: (error: unknown, context?: LogContext) => void;
  readonly info?: (message: string, context?: LogContext) => void;
  readonly warn?: (message: string, context?: LogContext) => void;
};
