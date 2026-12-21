import type { Server } from 'node:http';

import { ConsoleLogger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';

import type { Env } from './config/env.config.js';

import { AppModule, ObserveInstrument } from './app.module.js';
import { configureApp } from './app.setup.js';

const isProduction = process.env.NODE_ENV === 'production';

const app = configureApp(
  await NestFactory.create(AppModule, {
    forceCloseConnections: true,
    instrument: ObserveInstrument,
    ...(isProduction
      ? {
          logger: new ConsoleLogger({
            json: true,
            logLevels: ['log', 'warn', 'error', 'fatal'],
          }),
        }
      : {}),
  }),
);

// Keep idle connections open longer than upstream load balancers (typically 60s) to avoid 502s.
const httpServer: unknown = app.getHttpServer();
if (isHttpServer(httpServer)) {
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;
}

const port = app.get(ConfigService<Env, true>).get('PORT', { infer: true });
await app.listen(port, '0.0.0.0');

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
