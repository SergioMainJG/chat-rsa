import type { INestApplication } from '@nestjs/common';
import type { Request, Response } from 'express';

import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { apiReference } from '@scalar/nestjs-api-reference';

export const API_DOCS_PATH = '/api/docs';
export const API_DOCS_JSON_PATH = '/api/docs-json';

/**
 * Mounts private OpenAPI JSON (`/api/docs-json`) and Scalar API Reference (`/api/docs`). Only
 * called when `NODE_ENV !== 'production'` so docs are never exposed publicly.
 */
export function setupPrivateApiDocs(app: INestApplication): void {
  const documentConfig = new DocumentBuilder()
    .setTitle('Komwasai API')
    .setDescription('E2EE messaging and authentication API')
    .setVersion('1.0')
    .addBearerAuth()
    .build();

  const document = SwaggerModule.createDocument(app, documentConfig);
  const httpAdapter = app.getHttpAdapter();

  httpAdapter.get(API_DOCS_JSON_PATH, (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(document);
  });

  const scalarHandler = apiReference({
    content: document,
    withFastify: false,
  }) as (req: Request, res: Response) => void;

  httpAdapter.get(API_DOCS_PATH, (req: Request, res: Response) => {
    // Scalar UI loads its bundle and styles inside this non-production-only docs route.
    res.removeHeader('Content-Security-Policy');
    res.setHeader('Cache-Control', 'no-store');
    scalarHandler(req, res);
  });
}
