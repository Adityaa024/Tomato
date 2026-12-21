import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { Errors } from '../../infra/errors.js';
import { authenticateRequest } from '../auth/guard.js';
import {
  createOrderRequestSchema,
  orderIdParamSchema,
  orderResponseSchema,
  updateOrderStatusRequestSchema,
} from './schemas.js';
import { createOrder, getOrderById, updateOrderStatus } from './service.js';

export const orderRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/api/orders',
    {
      preHandler: authenticateRequest,
      config: {
        rateLimit: { max: 120, timeWindow: '1 minute' },
      },
      schema: {
        tags: ['Orders'],
        summary: 'Create an order idempotently (requires Idempotency-Key header)',
        security: [{ bearerAuth: [] }],
        body: createOrderRequestSchema,
        response: {
          201: orderResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const idempotencyKey = req.headers['idempotency-key'];
      if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
        throw Errors.badRequest(
          'MISSING_IDEMPOTENCY_KEY',
          'Idempotency-Key header is required for order creation',
        );
      }

      const result = await createOrder({
        claims: req.auth!,
        idempotencyKey,
        input: req.body,
      });

      if (result.replayed) {
        reply.header('Idempotency-Replayed', 'true');
      }
      return reply.status(result.statusCode as 201).send(result.order);
    },
  );

  app.get(
    '/api/orders/:id',
    {
      preHandler: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'Fetch an order by ID (authorized owner, restaurant, assigned rider, or admin)',
        security: [{ bearerAuth: [] }],
        params: orderIdParamSchema,
        response: {
          200: orderResponseSchema,
        },
      },
    },
    async (req) => {
      return getOrderById(req.auth!, req.params.id);
    },
  );

  app.post(
    '/api/orders/:id/status',
    {
      preHandler: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'Transition an order through the legal state machine',
        security: [{ bearerAuth: [] }],
        params: orderIdParamSchema,
        body: updateOrderStatusRequestSchema,
        response: {
          200: orderResponseSchema,
        },
      },
    },
    async (req) => {
      return updateOrderStatus({
        claims: req.auth!,
        orderId: req.params.id,
        input: req.body,
      });
    },
  );
};
