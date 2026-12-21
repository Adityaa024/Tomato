import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { evalActorsRequestSchema, evalActorsResponseSchema } from './schemas.js';
import { provisionEvalActors } from './service.js';

/**
 * Exact automated evaluator actor provisioning hook.
 * Mounted ONLY when ENABLE_EVAL_HOOKS=true.
 */
export const evalRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/api/eval/actors',
    {
      config: {
        rateLimit: { max: 60, timeWindow: '1 minute' },
      },
      schema: {
        tags: ['Evaluation'],
        summary: 'Provision test riders, restaurants, and customers with valid JWTs',
        body: evalActorsRequestSchema,
        response: {
          200: evalActorsResponseSchema,
        },
      },
    },
    async (req) => {
      return provisionEvalActors(req.body);
    },
  );
};
