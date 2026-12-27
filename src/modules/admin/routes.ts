import { timingSafeEqual } from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';
import { getEnv } from '../../config/env.js';
import {
  assignments,
  batches,
  dispatchOffers,
  orderEvents,
  orders,
  restaurants,
  riders,
} from '../../db/schema.js';
import { getDb, withDeadlockRetry } from '../../infra/db.js';
import { registerEmptyBodyParsers } from '../../infra/bodylessPost.js';
import { Errors } from '../../infra/errors.js';
import { collectLiveMetrics, formatPrometheusMetrics } from '../../infra/metrics.js';
import { DISPATCH_PRIORITY, getDispatchQueue } from '../../infra/queue.js';
import { publishJson, RedisChannels } from '../../infra/redis.js';
import { requireRoles } from '../auth/guard.js';
import { buildCsv, getAdminRiderAnalytics, MAX_CSV_EXPORT_ROWS } from '../dispatch/analytics.js';
import { getDemandHeatmap } from '../dispatch/demand.js';
import { getOrderDispatchExplanation, getRecentRecoveryEvents } from '../dispatch/recovery.js';
import { getCachedZoneSurges } from '../dispatch/surge.js';
import {
  classifyRiderFreshness,
  getRiderHeartbeatsBatch,
  invalidateRiderActiveOrdersCache,
} from '../locations/service.js';
import { orderIdParamSchema, orderStatusSchema } from '../orders/schemas.js';
import { minorToMajor } from '../orders/money.js';
import { classifyDelayReason } from '../support/delayClassifier.js';
import { sseHub } from '../tracking/sseHub.js';

export const adminRoutes: FastifyPluginAsyncZod = async (app) => {
  // Prometheus scrape endpoint — fail-closed in production unless METRICS_TOKEN is set or METRICS_PUBLIC=true (BUG-003).
  app.get(
    '/metrics',
    {
      schema: {
        tags: ['System'],
        summary: 'Live Prometheus metrics including real SQL-audited invariants',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const env = getEnv();
      const configuredToken = env.METRICS_TOKEN?.trim() ?? '';
      if (configuredToken.length > 0) {
        const expected = Buffer.from(`Bearer ${configuredToken}`);
        const provided = Buffer.from(typeof req.headers.authorization === 'string' ? req.headers.authorization : '');
        const match = expected.length === provided.length && timingSafeEqual(expected, provided);
        if (!match) {
          throw Errors.unauthorized('INVALID_METRICS_TOKEN', 'Valid metrics bearer token required');
        }
      } else if (env.NODE_ENV === 'production' && !env.METRICS_PUBLIC) {
        throw Errors.unauthorized(
          'METRICS_TOKEN_REQUIRED',
          'METRICS_TOKEN must be configured (or METRICS_PUBLIC=true set explicitly) in production',
        );
      }
      const snapshot = await collectLiveMetrics();
      return reply
        .header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
        .send(formatPrometheusMetrics(snapshot));
    },
  );

  app.get(
    '/api/admin/orders',
    {
      onRequest: requireRoles('admin'),
      schema: {
        tags: ['Admin'],
        summary: 'List orders with live delay classifications for operations',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          status: orderStatusSchema.optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
      },
    },
    async (req) => {
      const db = getDb();
      const env = getEnv();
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
        .where(req.query.status ? eq(orders.status, req.query.status) : undefined)
        .orderBy(desc(orders.updatedAt))
        .limit(req.query.limit);

      const expiredMap = new Map<string, number>();
      const pendingOfferMap = new Map<
        string,
        { offer_id: string; rider_id: string; expires_at: string }
      >();
      if (rows.length > 0) {
        const orderIds = rows.map((r) => r.order.id);
        const [expRows, pendingRows] = await Promise.all([
          db
            .select({ orderId: dispatchOffers.orderId, cnt: sql<number>`COUNT(*)::int` })
            .from(dispatchOffers)
            .where(and(inArray(dispatchOffers.orderId, orderIds), eq(dispatchOffers.state, 'EXPIRED')))
            .groupBy(dispatchOffers.orderId),
          db
            .select({
              orderId: dispatchOffers.orderId,
              offerId: dispatchOffers.id,
              riderId: dispatchOffers.riderId,
              expiresAt: dispatchOffers.expiresAt,
            })
            .from(dispatchOffers)
            .where(and(inArray(dispatchOffers.orderId, orderIds), eq(dispatchOffers.state, 'PENDING'))),
        ]);
        for (const e of expRows) expiredMap.set(e.orderId, e.cnt);
        for (const p of pendingRows) {
          pendingOfferMap.set(p.orderId, {
            offer_id: p.offerId,
            rider_id: p.riderId,
            expires_at: p.expiresAt.toISOString(),
          });
        }
      }

      // BUG-006: Batch heartbeat lookup in 3 Valkey round-trips instead of 3N sequential calls.
      const activeRiderIds = Array.from(
        new Set(
          rows
            .filter((r) => r.order.assignedRiderId && r.order.status !== 'DELIVERED' && r.order.status !== 'CANCELLED')
            .map((r) => r.order.assignedRiderId!),
        ),
      );
      let hbMap = new Map<string, Awaited<ReturnType<typeof getRiderHeartbeatsBatch>> extends Map<string, infer V> ? V : never>();
      if (activeRiderIds.length > 0) {
        try {
          hbMap = await getRiderHeartbeatsBatch(activeRiderIds, env.RIDER_OFFLINE_SECONDS);
        } catch {
          hbMap = new Map();
        }
      }

      const items = rows.map(({ order, restaurantName, restLat, restLng, zoneId }) => {
        let hb: {
          isOnline: boolean;
          isStale: boolean;
          gpsStatus: 'ONLINE' | 'STALE' | 'OFFLINE';
          ageSeconds: number | null;
          stationarySeconds?: number | null;
        } | null = null;
        if (order.assignedRiderId && order.status !== 'DELIVERED' && order.status !== 'CANCELLED') {
          const s = hbMap.get(order.assignedRiderId);
          if (s) {
            hb = {
              isOnline: s.isOnline,
              isStale: s.isStale,
              gpsStatus: s.gpsStatus,
              ageSeconds: s.ageMs !== null ? Math.round(s.ageMs / 1000) : null,
              stationarySeconds: s.stationarySeconds ?? null,
            };
          }
        }
        const delay = classifyDelayReason({
          status: order.status,
          paymentStatus: order.paymentStatus,
          dispatchStatus: order.dispatchStatus,
          placedAt: order.placedAt,
          acceptedAt: order.acceptedAt,
          readyAt: order.readyAt,
          pickedUpAt: order.pickedUpAt,
          deliveredAt: order.deliveredAt,
          expectedPrepSec: order.expectedPrepSec,
          lastDispatchReason: order.lastDispatchReason,
          expiredOfferCount: expiredMap.get(order.id) ?? 0,
          hasActiveAssignment: Boolean(order.assignedRiderId && order.status !== 'DELIVERED' && order.status !== 'CANCELLED'),
          riderHeartbeat: hb,
          restaurantCoords: { lat: restLat, lng: restLng },
          dropoffCoords: { lat: order.deliveryLat, lng: order.deliveryLng },
        });

        return {
          id: order.id,
          status: order.status,
          payment_status: order.paymentStatus,
          dispatch_status: order.dispatchStatus,
          total: minorToMajor(order.totalMinor),
          currency: order.currency,
          restaurant_id: order.restaurantId,
          restaurant_name: restaurantName,
          zone_id: zoneId,
          assigned_rider_id: order.assignedRiderId,
          pending_offer: pendingOfferMap.get(order.id) ?? null,
          batch_id: order.batchId,
          surge_multiplier: order.surgeMultiplier,
          last_dispatch_reason: order.lastDispatchReason,
          delay_reason: delay,
          pickup: { lat: restLat, lng: restLng },
          dropoff: { lat: order.deliveryLat, lng: order.deliveryLng },
          updated_at: order.updatedAt.toISOString(),
        };
      });

      return { orders: items };
    },
  );

  app.get(
    '/api/admin/riders',
    {
      onRequest: requireRoles('admin'),
      schema: {
        tags: ['Admin'],
        summary: 'List riders with live heartbeat freshness and capacity usage',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(500).default(100),
        }),
      },
    },
    async (req) => {
      const db = getDb();
      const env = getEnv();
      const rows = await db
        .select()
        .from(riders)
        .orderBy(sql`${riders.lastSeenAt} DESC NULLS LAST`)
        .limit(req.query.limit);

      // BUG-006: Single batched heartbeat read (TIME + ZMSCORE + pipelined HMGET)
      // eliminates exact 3N Redis N+1 amplification measured at 315 cmds for 105 riders!
      let hbMap: Awaited<ReturnType<typeof getRiderHeartbeatsBatch>> | null = null;
      if (rows.length > 0) {
        try {
          hbMap = await getRiderHeartbeatsBatch(
            rows.map((r) => r.id),
            env.RIDER_OFFLINE_SECONDS,
          );
        } catch {
          hbMap = null;
        }
      }

      const list = rows.map((r) => {
        let isOnline = false;
        let isStale = true;
        let gpsStatus: 'ONLINE' | 'STALE' | 'OFFLINE' = 'OFFLINE';
        let gpsQuality: 'HIGH' | 'GOOD' | 'POOR' | 'UNKNOWN' = 'UNKNOWN';
        let accuracyM: number | null = null;
        let ageSeconds: number | null = null;
        let lat = r.lastLat;
        let lng = r.lastLng;
        const hb = hbMap?.get(r.id);
        if (hb) {
          isOnline = hb.isOnline;
          isStale = hb.isStale;
          gpsStatus = hb.gpsStatus;
          gpsQuality = hb.gpsQuality;
          accuracyM = hb.accuracyM ?? null;
          ageSeconds = hb.ageMs !== null ? Math.round(hb.ageMs / 1000) : null;
          if (hb.lat !== null && hb.lng !== null) {
            lat = hb.lat;
            lng = hb.lng;
          }
        } else {
          const dbAgeMs = r.lastSeenAt ? Math.max(0, Date.now() - r.lastSeenAt.getTime()) : null;
          const fallback = classifyRiderFreshness(dbAgeMs);
          isOnline = fallback.isOnline;
          isStale = fallback.isStale;
          gpsStatus = fallback.gpsStatus;
          ageSeconds = dbAgeMs !== null ? Math.round(dbAgeMs / 1000) : null;
        }
        return {
          id: r.id,
          capacity: r.capacity,
          active_count: r.activeCount,
          reserved_count: r.reservedCount,
          free_slots: Math.max(0, r.capacity - r.activeCount - r.reservedCount),
          is_online: isOnline,
          is_stale: isStale,
          gps_status: gpsStatus,
          gps_quality: gpsQuality,
          accuracy_m: accuracyM,
          accepting_offers: r.acceptingOffers,
          last_ping_age_seconds: ageSeconds,
          location: lat !== null && lng !== null ? { lat, lng } : null,
        };
      });

      return { riders: list };
    },
  );

  app.get(
    '/api/admin/riders/analytics',
    {
      onRequest: requireRoles('admin'),
      schema: {
        tags: ['Admin'],
        summary: 'Searchable, paginated rider performance analytics for operations',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          preset: z.enum(['today', '7d', '30d', 'custom']).optional(),
          from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          tz: z.enum(['Asia/Kolkata', 'UTC']).default('Asia/Kolkata'),
          search: z.string().max(120).optional(),
          page: z.coerce.number().int().min(1).default(1),
          limit: z.coerce.number().int().min(1).max(100).default(20),
        }),
      },
    },
    async (req) => {
      return getAdminRiderAnalytics({
        preset: req.query.preset,
        from: req.query.from,
        to: req.query.to,
        tz: req.query.tz,
        search: req.query.search,
        page: req.query.page,
        limit: req.query.limit,
      });
    },
  );

  app.get(
    '/api/admin/riders/analytics/export.csv',
    {
      onRequest: requireRoles('admin'),
      schema: {
        tags: ['Admin'],
        summary: 'Export filtered rider performance analytics as formula-safe CSV',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          preset: z.enum(['today', '7d', '30d', 'custom']).optional(),
          from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          tz: z.enum(['Asia/Kolkata', 'UTC']).default('Asia/Kolkata'),
          search: z.string().max(120).optional(),
        }),
      },
    },
    async (req, reply) => {
      const report = await getAdminRiderAnalytics({
        preset: req.query.preset,
        from: req.query.from,
        to: req.query.to,
        tz: req.query.tz,
        search: req.query.search,
        page: 1,
        limit: MAX_CSV_EXPORT_ROWS,
      });
      const csv = buildCsv(
        [
          'rider_id',
          'name',
          'gps_status',
          'capacity',
          'completed_deliveries',
          'batched_deliveries',
          'batch_utilization_pct',
          'avg_delivery_seconds',
          'online_duration_seconds',
          'accepted_offers',
          'declined_offers',
          'expired_offers',
          'acceptance_rate_pct',
          'order_cancelled_count',
          'reassigned_count',
        ],
        report.items.map((r) => [
          r.rider_id,
          r.name,
          r.gps_status,
          r.capacity,
          r.completed_deliveries,
          r.batched_deliveries,
          r.batch_utilization_pct ?? '',
          r.avg_delivery_seconds ?? '',
          r.online_duration_seconds,
          r.accepted_offers,
          r.declined_offers,
          r.expired_offers,
          r.acceptance_rate_pct ?? '',
          r.order_cancelled_count,
          r.reassigned_count,
        ]),
      );
      return reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header(
          'Content-Disposition',
          `attachment; filename="admin-rider-analytics-${report.range.from}-to-${report.range.to}.csv"`,
        )
        .send(csv);
    },
  );

  app.get(
    '/api/admin/ops/snapshot',
    {
      onRequest: requireRoles('admin'),
      schema: {
        tags: ['Admin'],
        summary: 'Full live operations snapshot (metrics, invariants, surge zones, active batches)',
        security: [{ bearerAuth: [] }],
      },
    },
    async () => {
      const db = getDb();
      const [metrics, surgeZones, activeBatches, restRows] = await Promise.all([
        collectLiveMetrics(),
        getCachedZoneSurges(),
        db.select().from(batches).where(eq(batches.state, 'ACTIVE')).limit(50),
        db
          .select({
            id: restaurants.id,
            name: restaurants.name,
            lat: restaurants.lat,
            lng: restaurants.lng,
            zone_id: restaurants.zoneId,
          })
          .from(restaurants)
          .where(eq(restaurants.isActive, true))
          .orderBy(desc(restaurants.createdAt))
          .limit(200),
      ]);

      return {
        metrics,
        surge_zones: surgeZones,
        restaurants: restRows,
        active_batches: activeBatches.map((b) => ({
          id: b.id,
          rider_id: b.riderId,
          state: b.state,
          detour_ratio: b.detourRatio,
          route_stops: b.routeStopsJson,
          created_at: b.createdAt.toISOString(),
        })),
        generated_at: new Date().toISOString(),
      };
    },
  );

  app.get(
    '/api/admin/ops/stream',
    {
      onRequest: requireRoles('admin'),
      schema: {
        tags: ['Admin'],
        summary: 'Live SSE operations stream for dispatch console',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      reply.hijack();
      const rawRes = reply.raw;
      const corsHeaders: Record<string, string | string[] | number> = {};
      for (const [k, v] of Object.entries(reply.getHeaders())) {
        if (v !== undefined) corsHeaders[k] = v;
      }
      rawRes.writeHead(200, {
        ...corsHeaders,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      rawRes.flushHeaders();

      let closed = false;
      let seq = 0;

      const expEpochSec =
        req.auth && 'exp' in req.auth && typeof (req.auth as { exp?: unknown }).exp === 'number'
          ? (req.auth as { exp: number }).exp
          : null;

      const write = (event: string, data: unknown) => {
        if (closed || rawRes.writableEnded || rawRes.destroyed) return;
        if (expEpochSec !== null && Math.floor(Date.now() / 1000) >= expEpochSec) {
          try {
            rawRes.write(`event: auth_expired\ndata: ${JSON.stringify({ message: 'JWT expired' })}\n\n`);
          } catch {
            // ignore
          }
          cleanup();
          return;
        }
        seq += 1;
        try {
          rawRes.write(`id: ${seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        } catch {
          cleanup();
        }
      };

      const sub = await sseHub.subscribe(RedisChannels.opsDispatch(), (msg) => {
        write('ops', msg);
      });

      const keepalive = setInterval(() => {
        if (closed || rawRes.writableEnded) {
          cleanup();
          return;
        }
        if (expEpochSec !== null && Math.floor(Date.now() / 1000) >= expEpochSec) {
          cleanup();
          return;
        }
        try {
          rawRes.write(': keepalive\n\n');
        } catch {
          cleanup();
        }
      }, 15_000);
      keepalive.unref();

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(keepalive);
        void sub.unsubscribe();
        try {
          if (!rawRes.writableEnded) rawRes.end();
        } catch {
          // ignore
        }
      };

      req.raw.on('close', cleanup);
      rawRes.on('error', cleanup);

      const snapshot = await collectLiveMetrics();
      write('snapshot', snapshot);
    },
  );

  await app.register(async (scoped) => {
    const bodyless = registerEmptyBodyParsers(scoped);

    bodyless.post(
      '/api/admin/orders/:id/reassign',
      {
        onRequest: requireRoles('admin'),
        schema: {
          tags: ['Admin'],
          summary: 'Safely release pending offer or pre-pickup assignment and re-dispatch a READY order',
          security: [{ bearerAuth: [] }],
          params: orderIdParamSchema,
          body: z
            .object({
              reason: z.string().max(250).optional(),
            })
            .optional(),
        },
      },
      async (req) => {
      const orderId = req.params.id;
      const reason = req.body?.reason ?? 'ADMIN_REASSIGN';
      const db = getDb();
      const queue = getDispatchQueue();

      const result = await withDeadlockRetry(() =>
        db.transaction(async (tx) => {
          await tx.execute(sql`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`);
          const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1);
          if (!order) throw Errors.notFound('ORDER_NOT_FOUND', `Order ${orderId} not found`);
          if (order.status !== 'READY') {
            throw Errors.conflict(
              'CANNOT_REASSIGN_ORDER',
              `Only READY (pre-pickup) orders can be reassigned (current status: ${order.status})`,
            );
          }

          const pendingOffers = await tx
            .select({ id: dispatchOffers.id, riderId: dispatchOffers.riderId })
            .from(dispatchOffers)
            .where(and(eq(dispatchOffers.orderId, orderId), eq(dispatchOffers.state, 'PENDING')));
          const activeAssigns = await tx
            .select({ id: assignments.id, riderId: assignments.riderId })
            .from(assignments)
            .where(and(eq(assignments.orderId, orderId), eq(assignments.state, 'ACTIVE')));

          const riderIds = Array.from(
            new Set([
              ...pendingOffers.map((o) => o.riderId),
              ...activeAssigns.map((a) => a.riderId),
            ]),
          ).sort();

          if (riderIds.length > 0) {
            await tx
              .select({ id: riders.id })
              .from(riders)
              .where(inArray(riders.id, riderIds))
              .orderBy(sql`id ASC`)
              .for('update');
          }

          const nowRes = await tx.execute(sql`SELECT clock_timestamp() AS ts`);
          const now = new Date(String((nowRes.rows[0] as { ts: unknown }).ts));

          if (pendingOffers.length > 0) {
            const ids = pendingOffers.map((o) => o.id).sort();
            await tx
              .update(dispatchOffers)
              .set({ state: 'CANCELLED', respondedAt: now, reason })
              .where(inArray(dispatchOffers.id, ids));
            for (const o of pendingOffers) {
              await tx
                .update(riders)
                .set({ reservedCount: sql`${riders.reservedCount} - 1` })
                .where(and(eq(riders.id, o.riderId), sql`${riders.reservedCount} >= 1`));
            }
          }

          if (activeAssigns.length > 0) {
            const ids = activeAssigns.map((a) => a.id).sort();
            await tx
              .update(assignments)
              .set({ state: 'CANCELLED', endedAt: now })
              .where(inArray(assignments.id, ids));
            for (const a of activeAssigns) {
              await tx
                .update(riders)
                .set({ activeCount: sql`${riders.activeCount} - 1` })
                .where(and(eq(riders.id, a.riderId), sql`${riders.activeCount} >= 1`));
            }
          }

          if (order.batchId) {
            await tx.execute(sql`SELECT id FROM batches WHERE id = ${order.batchId} FOR UPDATE`);
            const [batch] = await tx
              .select()
              .from(batches)
              .where(eq(batches.id, order.batchId))
              .limit(1);
            if (batch && batch.state === 'ACTIVE') {
              const remainingStops = batch.routeStopsJson.filter((s) => s.order_id !== orderId);
              const remainingActiveRes = await tx.execute<{ cnt: number }>(sql`
                SELECT COUNT(*)::int AS cnt
                FROM assignments
                WHERE batch_id = ${order.batchId}
                  AND state = 'ACTIVE'
                  AND order_id <> ${orderId}
              `);
              const remainingActive = remainingActiveRes.rows[0]?.cnt ?? 0;
              await tx
                .update(batches)
                .set({
                  state: remainingActive === 0 ? 'COMPLETED' : 'ACTIVE',
                  routeStopsJson: remainingActive === 0 ? [] : remainingStops,
                  updatedAt: now,
                })
                .where(eq(batches.id, order.batchId));
            }
          }

          const nextVersion = order.version + 1;
          await tx
            .update(orders)
            .set({
              assignedRiderId: null,
              batchId: null,
              dispatchStatus: 'WAITING',
              lastDispatchReason: reason,
              version: nextVersion,
              updatedAt: now,
            })
            .where(eq(orders.id, orderId));

          await tx.insert(orderEvents).values({
            orderId,
            eventType: 'ADMIN_REASSIGNED',
            fromStatus: order.status,
            toStatus: order.status,
            actorId: req.auth!.actorId,
            actorRole: 'admin',
            orderVersion: nextVersion,
            metadataJson: { reason },
          });

          await queue.enqueueDispatchOrder(
            { orderId, round: order.dispatchRound },
            { tx, priority: DISPATCH_PRIORITY.FRESH, singletonKey: `dispatch:${orderId}:admin:${Date.now()}` },
          );

          return {
            order_id: orderId,
            status: order.status,
            dispatch_status: 'WAITING',
            version: nextVersion,
            affected_rider_ids: riderIds,
          };
        }),
      );

      await Promise.all(
        result.affected_rider_ids.map((rid) => invalidateRiderActiveOrdersCache(rid)),
      );

      await publishJson(RedisChannels.order(orderId), {
        type: 'dispatch',
        order_id: orderId,
        dispatch_status: 'WAITING',
        version: result.version,
        reason,
      });

      return {
        order_id: result.order_id,
        status: result.status,
        dispatch_status: result.dispatch_status,
        version: result.version,
      };
      },
    );
  });

  app.get(
    '/api/admin/demand/heatmap',
    {
      onRequest: requireRoles('admin'),
      schema: {
        tags: ['Admin'],
        summary: 'Real-time aggregated zone demand heatmap (cached in Valkey)',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          refresh: z.enum(['true', 'false']).optional(),
        }),
      },
    },
    async (req) => {
      return getDemandHeatmap({ bypassCache: req.query.refresh === 'true' });
    },
  );

  app.get(
    '/api/admin/recovery/events',
    {
      onRequest: requireRoles('admin'),
      schema: {
        tags: ['Admin'],
        summary: 'Recent automated dispatch recovery and reassignment audit events',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(100).default(40),
        }),
      },
    },
    async (req) => {
      return getRecentRecoveryEvents(req.query.limit);
    },
  );

  app.get(
    '/api/admin/orders/:id/dispatch-explanation',
    {
      onRequest: requireRoles('admin'),
      schema: {
        tags: ['Admin'],
        summary: 'Admin-only structured explanation of dispatch decisions and offer history for an order',
        security: [{ bearerAuth: [] }],
        params: orderIdParamSchema,
      },
    },
    async (req) => {
      return getOrderDispatchExplanation(req.params.id);
    },
  );
};
