import { and, eq, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { getEnv } from '../../config/env.js';
import { assignments, batches, orders, riders } from '../../db/schema.js';
import { getDb } from '../../infra/db.js';
import { registerEmptyBodyParsers } from '../../infra/bodylessPost.js';
import { Errors } from '../../infra/errors.js';
import { authenticateRequest } from '../auth/guard.js';
import { classifyRiderFreshness, getRiderHeartbeatStatus } from '../locations/service.js';
import { z } from 'zod/v4';
import { REDIS_GEO_MAX_LAT, REDIS_GEO_MIN_LAT } from '../tracking/eta.js';
import { getRiderHotspots } from './demand.js';
import {
  buildCsv,
  getRiderHistoryPaginated,
  getRiderPerformance,
  MAX_CSV_EXPORT_ROWS,
} from './analytics.js';
import {
  acceptOfferResponseSchema,
  declineOfferResponseSchema,
  riderAvailabilityBodySchema,
  riderHistoryQuerySchema,
  riderOfferActionParamSchema,
  riderOffersParamSchema,
  riderOffersResponseSchema,
  riderPerformanceQuerySchema,
} from './schemas.js';
import {
  acceptOffer,
  declineOffer,
  listPendingOffersForRider,
  setRiderAvailability,
} from './service.js';

export const dispatchRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/api/riders/:id/summary',
    {
      onRequest: authenticateRequest,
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
      let isStale = true;
      let gpsStatus: 'ONLINE' | 'STALE' | 'OFFLINE' = 'OFFLINE';
      let gpsQuality: 'HIGH' | 'GOOD' | 'POOR' | 'UNKNOWN' = 'UNKNOWN';
      let ageSeconds: number | null = null;
      let accuracyM: number | null = null;
      let speedMps: number | null = null;
      let stationarySeconds: number | null = null;
      let lat = rider.lastLat;
      let lng = rider.lastLng;
      try {
        const hb = await getRiderHeartbeatStatus(rider.id, env.RIDER_OFFLINE_SECONDS);
        isOnline = hb.isOnline;
        isStale = hb.isStale;
        gpsStatus = hb.gpsStatus;
        gpsQuality = hb.gpsQuality;
        ageSeconds = hb.ageMs !== null ? Math.round(hb.ageMs / 1000) : null;
        accuracyM = hb.accuracyM ?? null;
        speedMps = hb.speedMps ?? null;
        stationarySeconds = hb.stationarySeconds ?? null;
        if (hb.lat !== null && hb.lng !== null) {
          lat = hb.lat;
          lng = hb.lng;
        }
      } catch {
        const dbAgeMs = rider.lastSeenAt ? Math.max(0, Date.now() - rider.lastSeenAt.getTime()) : null;
        const fallback = classifyRiderFreshness(dbAgeMs);
        isOnline = fallback.isOnline;
        isStale = fallback.isStale;
        gpsStatus = fallback.gpsStatus;
        ageSeconds = dbAgeMs !== null ? Math.round(dbAgeMs / 1000) : null;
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
        is_stale: isStale,
        gps_status: gpsStatus,
        gps_quality: gpsQuality,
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
      onRequest: authenticateRequest,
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
    '/api/riders/:id/hotspots',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Dispatch'],
        summary: 'Advisory-only nearby Busy Areas recommendations (privacy-safe)',
        security: [{ bearerAuth: [] }],
        params: riderOffersParamSchema,
        querystring: z.object({
          lat: z.coerce.number().finite().min(REDIS_GEO_MIN_LAT).max(REDIS_GEO_MAX_LAT).optional(),
          lng: z.coerce.number().finite().min(-180).max(180).optional(),
          max_radius_km: z.coerce.number().finite().min(1).max(50).default(25),
          limit: z.coerce.number().int().min(1).max(10).default(5),
        }),
      },
    },
    async (req) => {
      const claims = req.auth!;
      const riderId = req.params.id;
      if (claims.role !== 'admin' && (claims.role !== 'rider' || claims.riderId !== riderId)) {
        throw Errors.forbidden('FORBIDDEN_RIDER_ACCESS', 'Riders may only view their own hotspot recommendations');
      }
      if ((req.query.lat !== undefined) !== (req.query.lng !== undefined)) {
        throw Errors.unprocessable('INVALID_COORDS', 'Both lat and lng query parameters must be supplied together');
      }
      return getRiderHotspots({
        riderId,
        overrideLat: req.query.lat,
        overrideLng: req.query.lng,
        maxRadiusKm: req.query.max_radius_km,
        limit: req.query.limit,
      });
    },
  );

  app.get(
    '/api/riders/:id/performance',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Dispatch'],
        summary: 'Backend-computed rider performance analytics with IST daily buckets',
        security: [{ bearerAuth: [] }],
        params: riderOffersParamSchema,
        querystring: riderPerformanceQuerySchema,
      },
    },
    async (req) => {
      return getRiderPerformance({
        claims: req.auth!,
        riderId: req.params.id,
        preset: req.query.preset,
        from: req.query.from,
        to: req.query.to,
        tz: req.query.tz,
      });
    },
  );

  app.get(
    '/api/riders/:id/performance/export.csv',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Dispatch'],
        summary: 'Export rider performance analytics as formula-safe CSV',
        security: [{ bearerAuth: [] }],
        params: riderOffersParamSchema,
        querystring: riderPerformanceQuerySchema,
      },
    },
    async (req, reply) => {
      const report = await getRiderPerformance({
        claims: req.auth!,
        riderId: req.params.id,
        preset: req.query.preset,
        from: req.query.from,
        to: req.query.to,
        tz: req.query.tz,
      });
      const csv = buildCsv(
        [
          'date',
          'timezone',
          'completed_deliveries',
          'online_seconds',
          'accepted_offers',
          'declined_offers',
          'expired_offers',
          'avg_delivery_seconds',
        ],
        report.daily.map((d: {
          date: string;
          completed_deliveries: number;
          online_seconds: number;
          accepted_offers: number;
          declined_offers: number;
          expired_offers: number;
          avg_delivery_seconds: number | null;
        }) => [
          d.date,
          report.range.timezone,
          d.completed_deliveries,
          d.online_seconds,
          d.accepted_offers,
          d.declined_offers,
          d.expired_offers,
          d.avg_delivery_seconds ?? '',
        ]),
      );
      return reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header(
          'Content-Disposition',
          `attachment; filename="rider-performance-${report.range.from}-to-${report.range.to}.csv"`,
        )
        .send(csv);
    },
  );

  app.get(
    '/api/riders/:id/history',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Dispatch'],
        summary: 'Fetch paginated delivery history and stats for authenticated rider',
        security: [{ bearerAuth: [] }],
        params: riderOffersParamSchema,
        querystring: riderHistoryQuerySchema,
      },
    },
    async (req) => {
      return getRiderHistoryPaginated({
        claims: req.auth!,
        riderId: req.params.id,
        filter: req.query.filter,
        search: req.query.search,
        page: req.query.page,
        limit: req.query.limit,
        preset: req.query.preset,
        from: req.query.from,
        to: req.query.to,
        tz: req.query.tz,
      });
    },
  );

  app.get(
    '/api/riders/:id/history/export.csv',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Dispatch'],
        summary: 'Export rider delivery history as formula-safe CSV (bounded, no secrets/PII)',
        security: [{ bearerAuth: [] }],
        params: riderOffersParamSchema,
        querystring: riderHistoryQuerySchema,
      },
    },
    async (req, reply) => {
      const report = await getRiderHistoryPaginated({
        claims: req.auth!,
        riderId: req.params.id,
        filter: req.query.filter,
        search: req.query.search,
        page: 1,
        limit: MAX_CSV_EXPORT_ROWS,
        preset: req.query.preset ?? '30d',
        from: req.query.from,
        to: req.query.to,
        tz: req.query.tz,
      });
      const csv = buildCsv(
        [
          'order_id',
          'restaurant_name',
          'status',
          'assignment_state',
          'reassigned',
          'is_batched',
          'assigned_at_utc',
          'picked_up_at_utc',
          'delivered_at_utc',
          'duration_seconds',
          'distance_km',
        ],
        report.items.map((it) => [
          it.id,
          it.restaurant_name,
          it.status,
          it.assignment_state,
          it.reassigned,
          it.is_batched,
          it.assigned_at,
          it.picked_up_at ?? '',
          it.delivered_at ?? '',
          it.duration_seconds ?? '',
          it.distance_km,
        ]),
      );
      return reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', 'attachment; filename="rider-delivery-history.csv"')
        .send(csv);
    },
  );

  app.get(
    '/api/riders/:id/offers',
    {
      onRequest: authenticateRequest,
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

  await app.register(async (scoped) => {
    const bodyless = registerEmptyBodyParsers(scoped);

    bodyless.post(
      '/api/riders/:id/offers/:offerId/accept',
      {
        onRequest: authenticateRequest,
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

    bodyless.post(
      '/api/riders/:id/offers/:offerId/decline',
      {
        onRequest: authenticateRequest,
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
  });
};
