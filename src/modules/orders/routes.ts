import { and, desc, eq, inArray } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';
import { orders, restaurants } from '../../db/schema.js';
import { getDb } from '../../infra/db.js';
import { Errors } from '../../infra/errors.js';
import { authenticateRequest } from '../auth/guard.js';
import { minorToMajor } from './money.js';
import {
  createOrderRequestSchema,
  orderIdParamSchema,
  orderResponseSchema,
  orderStatusSchema,
  updateOrderStatusRequestSchema,
} from './schemas.js';
import { createOrder, getOrderById, updateOrderStatus } from './service.js';

export const orderRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/api/restaurants',
    {
      preHandler: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'List active restaurants for order creation',
        security: [{ bearerAuth: [] }],
      },
    },
    async () => {
      const rows = await getDb()
        .select({
          id: restaurants.id,
          name: restaurants.name,
          lat: restaurants.lat,
          lng: restaurants.lng,
          zone_id: restaurants.zoneId,
        })
        .from(restaurants)
        .where(eq(restaurants.isActive, true))
        .limit(100);
      return { restaurants: rows };
    },
  );

  app.get(
    '/api/orders',
    {
      preHandler: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'List orders strictly scoped to the authenticated actor',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          status: orderStatusSchema.optional(),
          limit: z.coerce.number().int().min(1).max(100).default(50),
        }),
      },
    },
    async (req) => {
      const claims = req.auth!;
      const db = getDb();
      const conditions = [];

      if (claims.role === 'customer') {
        conditions.push(eq(orders.customerId, claims.actorId));
      } else if (claims.role === 'restaurant') {
        if (!claims.restaurantIds || claims.restaurantIds.length === 0) {
          return { orders: [] };
        }
        conditions.push(inArray(orders.restaurantId, claims.restaurantIds));
      } else if (claims.role === 'rider') {
        if (!claims.riderId) {
          return { orders: [] };
        }
        conditions.push(eq(orders.assignedRiderId, claims.riderId));
      }
      if (req.query.status) {
        conditions.push(eq(orders.status, req.query.status));
      }

      const rows = await db
        .select({
          order: orders,
          restaurantName: restaurants.name,
          restLat: restaurants.lat,
          restLng: restaurants.lng,
          zoneId: restaurants.zoneId,
        })
        .from(orders)
        .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(orders.updatedAt))
        .limit(req.query.limit);

      return {
        orders: rows.map(({ order: row, restaurantName, restLat, restLng, zoneId }) => ({
          id: row.id,
          status: row.status,
          total: minorToMajor(row.totalMinor),
          total_minor: row.totalMinor.toString(),
          currency: row.currency,
          payment_status: row.paymentStatus,
          dispatch_status: row.dispatchStatus,
          customer_id: row.customerId,
          restaurant_id: row.restaurantId,
          restaurant_name: restaurantName,
          zone_id: zoneId,
          assigned_rider_id: row.assignedRiderId,
          batch_id: row.batchId,
          pickup: { lat: restLat, lng: restLng },
          delivery: {
            lat: row.deliveryLat,
            lng: row.deliveryLng,
            address: row.deliveryAddress ?? null,
          },
          version: row.version,
          dispatch_round: row.dispatchRound,
          dispatch_attempt: row.dispatchAttempt,
          last_dispatch_reason: row.lastDispatchReason ?? null,
          placed_at: row.placedAt.toISOString(),
          accepted_at: row.acceptedAt?.toISOString() ?? null,
          ready_at: row.readyAt?.toISOString() ?? null,
          picked_up_at: row.pickedUpAt?.toISOString() ?? null,
          delivered_at: row.deliveredAt?.toISOString() ?? null,
          cancelled_at: row.cancelledAt?.toISOString() ?? null,
          updated_at: row.updatedAt.toISOString(),
        })),
      };
    },
  );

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
