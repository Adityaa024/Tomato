import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';
import { checkDbHealth } from '../../infra/db.js';
import { checkRedisHealth } from '../../infra/redis.js';

export const observabilityRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/health',
    {
      schema: {
        tags: ['System'],
        summary: 'Liveness probe',
        response: {
          200: z.object({
            status: z.literal('ok'),
            service: z.string(),
            uptime_seconds: z.number(),
          }),
        },
      },
    },
    async () => ({
      status: 'ok' as const,
      service: 'tomato-live',
      uptime_seconds: Math.round(process.uptime()),
    }),
  );

  app.get(
    '/ready',
    {
      schema: {
        tags: ['System'],
        summary: 'Readiness probe checking PostgreSQL and Valkey connectivity',
        response: {
          200: z.object({
            status: z.literal('ready'),
            checks: z.object({
              postgres: z.boolean(),
              valkey: z.boolean(),
            }),
          }),
          503: z.object({
            status: z.literal('not_ready'),
            checks: z.object({
              postgres: z.boolean(),
              valkey: z.boolean(),
            }),
          }),
        },
      },
    },
    async (_req, reply) => {
      const [postgres, valkey] = await Promise.all([checkDbHealth(), checkRedisHealth()]);
      const ready = postgres && valkey;
      return reply.status(ready ? 200 : 503).send({
        status: ready ? ('ready' as const) : ('not_ready' as const),
        checks: { postgres, valkey },
      });
    },
  );
};
