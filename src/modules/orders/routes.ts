import { and, desc, eq, inArray } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';
import { orders, restaurants } from '../../db/schema.js';
import { getDb } from '../../infra/db.js';
import { Errors } from '../../infra/errors.js';
import { authenticateRequest } from '../auth/guard.js';
import { haversineKm, REDIS_GEO_MAX_LAT, REDIS_GEO_MIN_LAT } from '../tracking/eta.js';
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
      onRequest: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'List active restaurants (newest first; supports ids and near filters)',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          ids: z.string().max(4000).optional(),
          near_lat: z.coerce.number().finite().min(REDIS_GEO_MIN_LAT).max(REDIS_GEO_MAX_LAT).optional(),
          near_lng: z.coerce.number().finite().min(-180).max(180).optional(),
          radius_km: z.coerce.number().finite().min(1).max(100).default(25),
          limit: z.coerce.number().int().min(1).max(100).default(50),
        }),
      },
    },
    async (req) => {
      const { ids, near_lat, near_lng, radius_km, limit } = req.query;
      const db = getDb();
      const conditions = [eq(restaurants.isActive, true)];

      if (ids && ids.trim().length > 0) {
        const parsedIds = ids
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        for (const id of parsedIds) {
          if (!z.uuid().safeParse(id).success) {
            throw Errors.unprocessable('INVALID_RESTAURANT_ID', `Invalid restaurant UUID: ${id}`);
          }
        }
        if (parsedIds.length > 0) {
          conditions.push(inArray(restaurants.id, parsedIds.slice(0, 50)));
        }
      }

      if ((near_lat === undefined) !== (near_lng === undefined)) {
        throw Errors.unprocessable(
          'INVALID_GEO_FILTER',
          'Both near_lat and near_lng must be provided together',
        );
      }

      const rows = await db
        .select({
          id: restaurants.id,
          name: restaurants.name,
          lat: restaurants.lat,
          lng: restaurants.lng,
          zone_id: restaurants.zoneId,
        })
        .from(restaurants)
        .where(and(...conditions))
        .orderBy(desc(restaurants.createdAt))
        .limit(near_lat !== undefined && near_lng !== undefined ? 500 : limit);

      if (near_lat !== undefined && near_lng !== undefined) {
        const filtered = rows
          .map((r) => ({
            ...r,
            distance_km: Number(haversineKm(near_lat, near_lng, r.lat, r.lng).toFixed(2)),
          }))
          .filter((r) => r.distance_km <= radius_km)
          .sort((a, b) => a.distance_km - b.distance_km)
          .slice(0, limit);
        return { restaurants: filtered };
      }

      return { restaurants: rows };
    },
  );

  app.get(
    '/api/orders',
    {
      onRequest: authenticateRequest,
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
      } else if (claims.role === 'admin') {
        // Admins may inspect all orders across actors.
      } else {
        throw Errors.forbidden('FORBIDDEN_ROLE', 'Role is not permitted to list orders');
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
          subtotal: row.subtotalMinor !== null && row.subtotalMinor !== undefined ? minorToMajor(row.subtotalMinor) : null,
          subtotal_minor: row.subtotalMinor !== null && row.subtotalMinor !== undefined ? row.subtotalMinor.toString() : null,
          delivery_fee: minorToMajor(row.deliveryFeeMinor ?? 0n),
          delivery_fee_minor: (row.deliveryFeeMinor ?? 0n).toString(),
          is_marketplace_order: Boolean(row.isMarketplaceOrder),
          currency: row.currency,
          payment_status: row.paymentStatus,
          dispatch_status: row.dispatchStatus,
          customer_id: row.customerId,
          restaurant_id: row.restaurantId,
          restaurant_name: restaurantName,
          zone_id: zoneId,
          assigned_rider_id: row.assignedRiderId,
          batch_id: row.batchId,
          items: row.itemsJson ?? [],
          pickup: { lat: restLat, lng: restLng },
          delivery: {
            lat: row.deliveryLat,
            lng: row.deliveryLng,
            address: row.deliveryAddress ?? null,
          },
          delivery_instructions: row.deliveryInstructions ?? null,
          cooking_instructions: row.cookingInstructions ?? null,
          note: row.note ?? null,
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
      onRequest: authenticateRequest,
      config: {
        rateLimit: { max: 300, timeWindow: '1 minute' },
      },
      schema: {
        tags: ['Orders'],
        summary: 'Create an order idempotently (requires Idempotency-Key header)',
        description:
          'Creates an order with required `Idempotency-Key` HTTP header (missing returns 400 `MISSING_IDEMPOTENCY_KEY`; conflicting payload reuse returns 409 `IDEMPOTENCY_KEY_CONFLICT`). Provide `restaurant_id`, delivery location (`delivery.lat` & `delivery.lng`, falling back to customer/restaurant coords if omitted), and EITHER non-empty `items` OR numeric `total` (422 `ORDER_AMOUNT_REQUIRED` if neither is provided).',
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
      onRequest: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'Fetch an order by ID (authorized owner, restaurant, assigned rider, or admin)',
        description:
          'Returns authoritative order state. On `CANCELLED` orders, any prior `assigned_rider_id` is intentionally preserved as audit history while `dispatch_status` becomes `CANCELLED` and rider capacity reservations/assignments are released.',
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
      onRequest: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'Transition an order through the legal state machine',
        description:
          'Enforces legal transitions `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`. Cancellation policy: `PLACED -> CANCELLED` is allowed for `customer`, `restaurant`, or `admin`; `ACCEPTED -> CANCELLED` and `READY -> CANCELLED` are restricted to `restaurant` or `admin` (customers receive `403 FORBIDDEN_TRANSITION_ROLE` once accepted); cancellation after `PICKED_UP` or `DELIVERED` is rejected (`409`). On cancellation, pending offers and active assignments are cancelled and rider capacity is released atomically while `assigned_rider_id` retains audit history.',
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
