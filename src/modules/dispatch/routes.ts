import { and, eq, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { getEnv } from '../../config/env.js';
import { assignments, batches, orders, riders } from '../../db/schema.js';
import { getDb } from '../../infra/db.js';
import { Errors } from '../../infra/errors.js';
import { authenticateRequest } from '../auth/guard.js';
import { getRiderHeartbeatStatus } from '../locations/service.js';
import {
  acceptOfferResponseSchema,
  declineOfferResponseSchema,
  riderAvailabilityBodySchema,
  riderHistoryQuerySchema,
  riderOfferActionParamSchema,
  riderOffersParamSchema,
  riderOffersResponseSchema,
} from './schemas.js';
import {
  acceptOffer,
  declineOffer,
  getRiderHistory,
  listPendingOffersForRider,
  setRiderAvailability,
} from './service.js';

export const dispatchRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/api/riders/:id/summary',
    {
      preHandler: authenticateRequest,
      schema: {
        tags: ['Dispatch'],
        summary: 'Inspect own rider capacity, online heartbeat, location, and active batch',
        security: [{ bearerAuth: [] }],
        params: riderOffersParamSchema,
      },
    },
    async (req) => {
      const claims = req.auth!;
      const riderId = req.params.id;
      if (claims.role !== 'admin' && (claims.role !== 'rider' || claims.riderId !== riderId)) {
        throw Errors.forbidden('FORBIDDEN_RIDER_ACCESS', 'Riders may only view their own profile summary');
      }
      const db = getDb();
      const env = getEnv();
      const [rider] = await db.select().from(riders).where(eq(riders.id, riderId)).limit(1);
      if (!rider) {
        throw Errors.notFound('RIDER_NOT_FOUND', `Rider ${riderId} not found`);
      }

      let isOnline = false;
      let ageSeconds: number | null = null;
      let accuracyM: number | null = null;
      let speedMps: number | null = null;
      let stationarySeconds: number | null = null;
      let lat = rider.lastLat;
      let lng = rider.lastLng;
      try {
        const hb = await getRiderHeartbeatStatus(rider.id, env.RIDER_OFFLINE_SECONDS);
        isOnline = hb.isOnline;
        ageSeconds = hb.ageMs !== null ? Math.round(hb.ageMs / 1000) : null;
        accuracyM = hb.accuracyM ?? null;
        speedMps = hb.speedMps ?? null;
        stationarySeconds = hb.stationarySeconds ?? null;
        if (hb.lat !== null && hb.lng !== null) {
          lat = hb.lat;
          lng = hb.lng;
        }
      } catch {
        // Fallback to throttled DB snapshot
      }

      const [[activeBatch], [completedRow]] = await Promise.all([
        db
          .select()
          .from(batches)
          .where(and(eq(batches.riderId, rider.id), eq(batches.state, 'ACTIVE')))
          .limit(1),
        db
          .select({ cnt: sql<number>`COUNT(*)::int` })
          .from(assignments)
          .innerJoin(orders, eq(assignments.orderId, orders.id))
          .where(and(eq(assignments.riderId, rider.id), eq(orders.status, 'DELIVERED'))),
      ]);

      return {
        id: rider.id,
        capacity: rider.capacity,
        active_count: rider.activeCount,
        reserved_count: rider.reservedCount,
        free_slots: Math.max(0, rider.capacity - rider.activeCount - rider.reservedCount),
        is_online: isOnline,
        accepting_offers: rider.acceptingOffers,
        last_ping_age_seconds: ageSeconds,
        accuracy_m: accuracyM,
        speed_mps: speedMps,
        stationary_seconds: stationarySeconds,
        last_seen_at: rider.lastSeenAt?.toISOString() ?? null,
        completed_deliveries_count: completedRow?.cnt ?? 0,
        location: lat !== null && lng !== null ? { lat, lng } : null,
        active_batch: activeBatch
          ? {
              id: activeBatch.id,
              detour_ratio: activeBatch.detourRatio,
              route_stops: activeBatch.routeStopsJson,
            }
          : null,
      };
    },
  );

  app.post(
    '/api/riders/:id/availability',
    {
      preHandler: authenticateRequest,
      schema: {
        tags: ['Dispatch'],
        summary: 'Pause or resume receiving new delivery offers (break mode)',
        security: [{ bearerAuth: [] }],
        params: riderOffersParamSchema,
        body: riderAvailabilityBodySchema,
      },
    },
    async (req) => {
      return setRiderAvailability({
        claims: req.auth!,
        riderId: req.params.id,
        acceptingOffers: req.body.accepting_offers,
      });
    },
  );

  app.get(
    '/api/riders/:id/history',
    {
      preHandler: authenticateRequest,
      schema: {
        tags: ['Dispatch'],
        summary: 'Fetch completed/cancelled delivery history and stats for authenticated rider',
        security: [{ bearerAuth: [] }],
        params: riderOffersParamSchema,
        querystring: riderHistoryQuerySchema,
      },
    },
    async (req) => {
      return getRiderHistory({
        claims: req.auth!,
        riderId: req.params.id,
        filter: req.query.filter,
        search: req.query.search,
        limit: req.query.limit,
      });
    },
  );

  app.get(
    '/api/riders/:id/offers',
    {
      preHandler: authenticateRequest,
      schema: {
        tags: ['Dispatch'],
        summary: 'List live unexpired pending offers for a rider',
        security: [{ bearerAuth: [] }],
        params: riderOffersParamSchema,
        response: {
          200: riderOffersResponseSchema,
        },
      },
    },
    async (req) => {
      return listPendingOffersForRider(req.auth!, req.params.id);
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: authenticateRequest,
      schema: {
        tags: ['Dispatch'],
        summary: 'Atomically accept a pending unexpired offer',
        security: [{ bearerAuth: [] }],
        params: riderOfferActionParamSchema,
        response: {
          200: acceptOfferResponseSchema,
        },
      },
    },
    async (req) => {
      return acceptOffer({
        claims: req.auth!,
        riderId: req.params.id,
        offerId: req.params.offerId,
      });
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/decline',
    {
      preHandler: authenticateRequest,
      schema: {
        tags: ['Dispatch'],
        summary: 'Decline a pending offer and immediately re-dispatch',
        security: [{ bearerAuth: [] }],
        params: riderOfferActionParamSchema,
        response: {
          200: declineOfferResponseSchema,
        },
      },
    },
    async (req) => {
      return declineOffer({
        claims: req.auth!,
        riderId: req.params.id,
        offerId: req.params.offerId,
      });
    },
  );
};
