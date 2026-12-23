import type { Server } from 'node:http';

import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';

import type { Env } from './config/env.config.js';

import { AppModule, ObserveInstrument } from './app.module.js';
import { APP_OPTIONS, configureApp } from './app.setup.js';
import { isObserveConfigured } from './common/guards/proxy-throttler.guard.js';
import {
  formatStartupBanner,
  PrettyLogger,
  shouldUseJsonLogs,
} from './common/logger/pretty-logger.js';
import { applyDatabaseSchema } from './database/apply-schema.js';

const isProduction = process.env.NODE_ENV === 'production';
const useJsonLogs = shouldUseJsonLogs({
  isProduction,
  isTty: process.stdout.isTTY,
  logFormat: process.env['LOG_FORMAT'],
});

const logger = new PrettyLogger({
  json: useJsonLogs,
  ...(isProduction ? { logLevels: ['log', 'warn', 'error', 'fatal'] } : {}),
});

const app = configureApp(
  await NestFactory.create(AppModule, {
    ...APP_OPTIONS,
    forceCloseConnections: true,
    ...(isObserveConfigured() ? { instrument: ObserveInstrument } : {}),
    logger,
  }),
);

// Keep idle connections open longer than upstream load balancers (typically 60s) to avoid 502s.
const httpServer: unknown = app.getHttpServer();
if (isHttpServer(httpServer)) {
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;
}

const config = app.get(ConfigService<Env, true>);
const migrationUrl =
  config.get('DATABASE_URL_UNPOOLED', { infer: true }) ??
  config.get('DATABASE_URL', { infer: true });
await applyDatabaseSchema(migrationUrl);
logger.log('Database schema applied', 'Bootstrap');

const port = config.get('PORT', { infer: true });
await app.listen(port, '0.0.0.0');

if (!useJsonLogs) {
  process.stdout.write(
    formatStartupBanner({
      env: config.get('NODE_ENV', { infer: true }),
      nodeVersion: process.version,
      port,
    }),
  );
}

// Exit cleanly with code 0 after NestJS shutdown hooks close HTTP, Socket.IO, Drizzle, and Valkey.
let shuttingDown = false;
const shutdown = (): void => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  process.exitCode = 0;
  void app.close();
};
process.removeAllListeners('SIGTERM');
process.removeAllListeners('SIGINT');
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

function isHttpServer(value: unknown): value is Server {
  return typeof value === 'object' && value !== null && 'keepAliveTimeout' in value;
}
