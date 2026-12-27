import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { getEnv } from './config/env.js';
import { AppError, formatErrorResponse } from './infra/errors.js';
import { loggerOptions } from './infra/logger.js';
import { enhanceOpenApiDocument } from './infra/openapi.js';
import { registerRateLimiting } from './infra/rateLimit.js';
import { adminDemoRoutes } from './modules/admin/demoRoutes.js';
import { demoAdminRoutes } from './modules/admin/demoAdminRoutes.js';
import { adminRoutes } from './modules/admin/routes.js';
import { authRoutes } from './modules/auth/routes.js';
import { dispatchRoutes } from './modules/dispatch/routes.js';
import { evalRoutes } from './modules/eval/routes.js';
import { incidentRoutes } from './modules/incidents/routes.js';
import { locationRoutes } from './modules/locations/routes.js';
import { marketplaceRoutes } from './modules/marketplace/routes.js';
import { observabilityRoutes } from './modules/observability/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { paymentWebhookRoutes } from './modules/payments/routes.js';
import { multimodalSupportRoutes } from './modules/support/multimodalRoutes.js';
import { supportRoutes } from './modules/support/routes.js';
import { trackingRoutes } from './modules/tracking/routes.js';

export async function buildApp(): Promise<FastifyInstance> {
  const env = getEnv();

  const app = Fastify({
    logger: { ...loggerOptions, level: env.LOG_LEVEL },
    genReqId: (req) => {
      const header = req.headers['x-request-id'];
      if (typeof header === 'string' && header.trim().length > 0 && header.length <= 128) {
        return header.trim();
      }
      return `req_${randomUUID()}`;
    },
    trustProxy: true,
    bodyLimit: 1024 * 1024, // 1 MiB default (webhook plugin overrides to 64 KiB in Phase 3)
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.addHook('onRequest', async (req, reply) => {
    // Reject unsupported media types (e.g., text/plain) on JSON API mutation routes with 415
    // while preserving multipart uploads, webhook raw-body handling, and empty octet-stream bodyless POSTs.
    if (req.method !== 'POST' && req.method !== 'PUT' && req.method !== 'PATCH') return;
    const rawCt = req.headers['content-type'];
    if (!rawCt || rawCt.trim().length === 0) return;
    const ct = rawCt.split(';')[0]!.trim().toLowerCase();
    if (ct === 'application/json' || ct.endsWith('+json')) return;
    if (ct === 'multipart/form-data' || ct === 'application/octet-stream') return;
    const url = req.url.split('?')[0] ?? req.url;
    if (!url.startsWith('/api/')) return;
    return reply
      .status(415)
      .send(
        formatErrorResponse(
          'UNSUPPORTED_MEDIA_TYPE',
          `Unsupported Content-Type '${ct}'. Use application/json.`,
          req.id,
        ),
      );
  });

  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('X-Request-Id', req.id);
    // Apply strict CSP on API JSON responses while preserving Swagger UI inline assets at /docs.
    if (!req.url.startsWith('/docs')) {
      reply.header(
        'Content-Security-Policy',
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      );
    }
    return payload;
  });

  await app.register(cors, {
    origin: env.CORS_ORIGINS === '*' ? true : env.CORS_ORIGINS.split(',').map((s) => s.trim()),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Signature', 'X-Request-Id', 'Last-Event-ID'],
    exposedHeaders: [
      'X-Request-Id',
      'Idempotency-Replayed',
      'Retry-After',
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
    ],
  });

  await app.register(helmet, {
    contentSecurityPolicy: false, // Allows Swagger UI inline assets at /docs cleanly
  });

  await app.register(multipart, {
    limits: {
      fileSize: env.EVIDENCE_MAX_BYTES,
      files: 1,
      fields: 10,
    },
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Tomato Live API',
        description:
          'Race-safe order dispatch, live SSE tracking, signed payment webhooks, and grounded AI support backend.',
        version: '1.0.0',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
      tags: [
        { name: 'System', description: 'Health and readiness probes' },
        { name: 'Auth', description: 'Authentication and role-based JWT tokens' },
        { name: 'Evaluation', description: 'Automated evaluation hooks (env-flag gated)' },
        { name: 'Orders', description: 'Idempotent order creation and state machine' },
        { name: 'Locations', description: 'High-frequency rider GPS ingestion and heartbeat' },
        { name: 'Dispatch', description: 'Rider offer listing, acceptance, and decline' },
        { name: 'Payments', description: 'HMAC-SHA256 signed payment provider webhooks' },
        { name: 'Demo Admin', description: 'Public read-only zero-PII operations demonstration endpoints' },
        { name: 'Tracking', description: 'Live SSE order tracking and dynamic ETA' },
        { name: 'Support', description: 'Grounded AI order support with read-only tool calls' },
        { name: 'Incidents', description: 'Incident reporting, lifecycle, audit history, and notifications' },
        { name: 'Admin', description: 'Protected operations APIs and live metrics' },
      ],
    },
    transform: jsonSchemaTransform,
    transformObject: (doc) => {
      if ('openapiObject' in doc) {
        return enhanceOpenApiDocument(doc.openapiObject ?? {});
      }
      return doc.swaggerObject;
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
    staticCSP: false,
  });

  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());

  // Centralized unified error envelope across all routes
  app.setErrorHandler((err: FastifyError | AppError | Error, req, reply) => {
    if (err instanceof AppError) {
      return reply
        .status(err.statusCode)
        .send(formatErrorResponse(err.code, err.message, req.id, err.details));
    }

    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.status(422).send(
        formatErrorResponse('VALIDATION_ERROR', 'Request validation failed', req.id, {
          issues: err.validation.map((v) => ({
            path: v.instancePath || (v.params as { missingProperty?: string } | undefined)?.missingProperty || '',
            message: v.message,
          })),
        }),
      );
    }

    if (isResponseSerializationError(err)) {
      req.log.error({ err }, 'Response serialization failed');
      return reply
        .status(500)
        .send(formatErrorResponse('SERIALIZATION_ERROR', 'Internal response formatting error', req.id));
    }

    const statusCode =
      'statusCode' in err && typeof err.statusCode === 'number' ? err.statusCode : 500;

    if (statusCode === 400) {
      return reply
        .status(400)
        .send(formatErrorResponse('BAD_REQUEST', err.message || 'Malformed request', req.id));
    }

    if (statusCode === 415) {
      return reply
        .status(415)
        .send(
          formatErrorResponse(
            'UNSUPPORTED_MEDIA_TYPE',
            err.message || 'Unsupported Content-Type',
            req.id,
          ),
        );
    }

    if (statusCode === 429) {
      const nested =
        'error' in err && err.error && typeof err.error === 'object'
          ? (err.error as { code?: string; message?: string; details?: Record<string, unknown> })
          : undefined;
      return reply
        .status(429)
        .send(
          formatErrorResponse(
            nested?.code || 'RATE_LIMIT_EXCEEDED',
            nested?.message || err.message || 'Too many requests',
            req.id,
            nested?.details,
          ),
        );
    }

    if (statusCode >= 500) {
      req.log.error({ err }, 'Unhandled server error');
      return reply
        .status(500)
        .send(formatErrorResponse('INTERNAL_ERROR', 'An unexpected internal error occurred', req.id));
    }

    return reply
      .status(statusCode)
      .send(formatErrorResponse('REQUEST_ERROR', err.message || 'Request failed', req.id));
  });

  app.setNotFoundHandler((req, reply) => {
    return reply
      .status(404)
      .send(
        formatErrorResponse('NOT_FOUND', `Route ${req.method} ${req.url} not found`, req.id),
      );
  });

  await registerRateLimiting(app);

  await app.register(observabilityRoutes);
  await app.register(authRoutes);
  if (env.ENABLE_EVAL_HOOKS) {
    await app.register(evalRoutes);
  }
  await app.register(orderRoutes);
  await app.register(marketplaceRoutes);
  await app.register(locationRoutes);
  await app.register(dispatchRoutes);
  await app.register(paymentWebhookRoutes);
  await app.register(trackingRoutes);
  await app.register(supportRoutes);
  await app.register(multimodalSupportRoutes);
  await app.register(incidentRoutes);
  await app.register(adminRoutes);
  await app.register(adminDemoRoutes);
  await app.register(demoAdminRoutes);

  return app;
}
