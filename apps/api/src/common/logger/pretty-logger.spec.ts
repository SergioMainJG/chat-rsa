import { formatStartupBanner, PrettyLogger, shouldUseJsonLogs } from './pretty-logger.js';

describe('PrettyLogger', () => {
  it('selects pretty logs in interactive terminals even in production, and JSON in non-TTY prod', () => {
    expect(shouldUseJsonLogs({ isProduction: true, isTty: true })).toBe(false);
    expect(shouldUseJsonLogs({ isProduction: true, isTty: false })).toBe(true);
    expect(shouldUseJsonLogs({ isProduction: false, isTty: false })).toBe(false);
    expect(shouldUseJsonLogs({ isProduction: true, isTty: true, logFormat: 'json' })).toBe(true);
    expect(shouldUseJsonLogs({ isProduction: true, isTty: false, logFormat: 'pretty' })).toBe(false);
  });

  it('formats aligned plain-text lines when colors are disabled', () => {
    const logger = new PrettyLogger({ colors: false });
    const fixed = new Date(2026, 11, 21, 18, 9, 42, 104);
    const line = logger.formatPrettyLine('Listening on port 3000', 'Bootstrap', 'log', { port: 3000 }, fixed);

    expect(line).toBe('18:09:42.104  ● INFO   Bootstrap               Listening on port 3000  port=3000');
  });

  it('uses distinct icons for warn and error levels', () => {
    const logger = new PrettyLogger({ colors: false });
    const fixed = new Date(2026, 11, 21, 8, 5, 1, 7);

    expect(logger.formatPrettyLine('Slow query', 'Drizzle', 'warn', undefined, fixed)).toContain('▲ WARN ');
    expect(logger.formatPrettyLine('Failed', 'AuthService', 'error', undefined, fixed)).toContain('✖ ERROR');
  });

  it('renders a clean startup banner with URL and runtime info', () => {
    const banner = formatStartupBanner({
      env: 'development',
      nodeVersion: 'v26.3.1',
      port: 3000,
      useColor: false,
    });

    expect(banner).toContain('Komwasai API (NestJS 12 + Angular 22)');
    expect(banner).toContain('http://localhost:3000/api/health');
    expect(banner).toContain('Node v26.3.1 · development');
  });
});
