import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { authenticateRequest } from '../auth/guard.js';
import { supportAskRequestSchema, supportAskResponseSchema } from './schemas.js';
import { askOrderSupport } from './service.js';

export const supportRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/api/support/ask',
    {
      preHandler: authenticateRequest,
      config: {
        rateLimit: {
          max: 20,
          timeWindow: '1 minute',
        },
      },
      schema: {
        tags: ['Support'],
        summary: 'Grounded AI support assistant using authorized read-only order tools',
        security: [{ bearerAuth: [] }],
        body: supportAskRequestSchema,
        response: {
          200: supportAskResponseSchema,
        },
      },
    },
    async (req) => {
      return askOrderSupport({
        claims: req.auth!,
        input: req.body,
      });
    },
  );
};
