import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';

import type { Env } from './config/env.config.js';

import { AppModule, ObserveInstrument } from './app.module.js';
import { configureApp } from './app.setup.js';

const app = configureApp(await NestFactory.create(AppModule, { instrument: ObserveInstrument }));
await app.listen(app.get(ConfigService<Env, true>).get('PORT', { infer: true }));
