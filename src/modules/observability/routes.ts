import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';
import { getEnv } from '../../config/env.js';
import { checkDbHealth } from '../../infra/db.js';
import { checkRedisHealth, getRedis, RedisKeys } from '../../infra/redis.js';

async function checkWorkerHealth(): Promise<boolean> {
  try {
    const val = await getRedis().get(RedisKeys.workerHeartbeat);
    return val !== null;
  } catch {
    return false;
  }
}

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
            git_sha: z.string().optional(),
          }),
        },
      },
    },
    async () => {
      const env = getEnv();
      const sha = (env.GIT_SHA || process.env.RENDER_GIT_COMMIT || process.env.GITHUB_SHA || '').trim();
      return {
        status: 'ok' as const,
        service: 'tomato-live',
        uptime_seconds: Math.round(process.uptime()),
        ...(sha ? { git_sha: sha } : {}),
      };
    },
  );

  app.get(
    '/ready',
    {
      schema: {
        tags: ['System'],
        summary: 'Readiness probe checking PostgreSQL, Valkey, and worker heartbeat',
        response: {
          200: z.object({
            status: z.literal('ready'),
            checks: z.object({
              postgres: z.boolean(),
              valkey: z.boolean(),
              worker: z.boolean(),
            }),
          }),
          503: z.object({
            status: z.literal('not_ready'),
            checks: z.object({
              postgres: z.boolean(),
              valkey: z.boolean(),
              worker: z.boolean(),
            }),
          }),
        },
      },
    },
    async (_req, reply) => {
      const env = getEnv();
      const [postgres, valkey, worker] = await Promise.all([
        checkDbHealth(),
        checkRedisHealth(),
        checkWorkerHealth(),
      ]);
      const ready = postgres && valkey && (!env.CHECK_WORKER_HEALTH || worker);
      return reply.status(ready ? 200 : 503).send({
        status: ready ? ('ready' as const) : ('not_ready' as const),
        checks: { postgres, valkey, worker },
      });
    },
  );
};
