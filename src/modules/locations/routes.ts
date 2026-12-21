import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { authenticateRequest } from '../auth/guard.js';
import {
  riderIdParamSchema,
  riderLocationBodySchema,
  riderLocationResponseSchema,
} from './schemas.js';
import { recordRiderLocation } from './service.js';

export const locationRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/api/riders/:id/location',
    {
      preHandler: authenticateRequest,
      config: {
        rateLimit: { max: 60, timeWindow: '1 minute' },
      },
      schema: {
        tags: ['Locations'],
        summary: 'Ingest a rider GPS ping into Valkey GEO with atomic server-clock heartbeat',
        security: [{ bearerAuth: [] }],
        params: riderIdParamSchema,
        body: riderLocationBodySchema,
        response: {
          200: riderLocationResponseSchema,
        },
      },
    },
    async (req) => {
      return recordRiderLocation({
        claims: req.auth!,
        riderId: req.params.id,
        input: req.body,
      });
    },
  );
};
