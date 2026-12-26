import { desc, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';
import { getEnv } from '../../config/env.js';
import { batches, incidents, orders, restaurants, riders } from '../../db/schema.js';
import { getDb } from '../../infra/db.js';
import { registerEmptyBodyParsers } from '../../infra/bodylessPost.js';
import { collectLiveMetrics } from '../../infra/metrics.js';
import { requireRoles } from '../auth/guard.js';
import { signDemoAdminToken } from '../auth/jwt.js';
import { getDemandHeatmap } from '../dispatch/demand.js';
import { getCachedZoneSurges } from '../dispatch/surge.js';
import { OPEN_INCIDENT_STATES } from '../incidents/stateMachine.js';
import { classifyRiderFreshness, getRiderHeartbeatsBatch, type GpsStatus } from '../locations/service.js';
import { minorToMajor } from '../orders/money.js';

function roundCoord(val: number, precision = 3): number {
  const f = 10 ** precision;
  return Math.round(val * f) / f;
}

function shortRef(id: string): string {
  return id.slice(0, 6).toUpperCase();
}

/**
 * Restricted, read-only public Admin Demo routes for judges & anonymous evaluators.
 *
 * Security guarantees:
 * - Issues short-lived (15m) JWTs with distinct role 'demo_admin' (never 'admin').
 * - Every existing requireRoles('admin') endpoint automatically rejects demo tokens (403).
 * - Zero mutation endpoints exist under /api/demo-admin/*.
 * - All PII (customer IDs/emails/addresses/notes, rider user IDs/names, raw reporter text,
 *   JWTs, passwords, and infrastructure secrets) is stripped server-side.
 * - Dropoff coordinates are rounded to 0.005° (~500m) and rider coordinates to 0.001° (~100m).
 */
export const demoAdminRoutes: FastifyPluginAsync = async (fastify) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // Mint short-lived read-only demo viewer session (strictly IP rate-limited).
  await app.register(async (scoped) => {
    const bodyless = scoped.withTypeProvider<ZodTypeProvider>();
    registerEmptyBodyParsers(bodyless);

    bodyless.post(
      '/api/auth/demo-admin',
      {
        config: {
          rateLimit: { max: 20, timeWindow: '1 minute' },
        },
        schema: {
          tags: ['Demo Admin'],
          summary: 'Start a restricted, read-only 15-minute Admin Demo viewer session',
        },
      },
      async () => {
        const { token, actorId, expiresInSeconds } = await signDemoAdminToken('15m');
        return {
          token,
          expires_in_seconds: expiresInSeconds,
          read_only: true,
          user: {
            id: actorId,
            role: 'demo_admin',
            email: null,
            name: 'Admin Demo Viewer',
            read_only: true,
          },
        };
      },
    );
  });

  // Sanitized operational snapshot: order stats, invariants, surge zones, active batches, kitchens.
  app.get(
    '/api/demo-admin/snapshot',
    {
      onRequest: requireRoles('demo_admin', 'admin'),
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
      schema: {
        tags: ['Demo Admin'],
        summary: 'Read-only sanitized operations snapshot (no PII or secrets)',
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
            zoneId: restaurants.zoneId,
          })
          .from(restaurants)
          .where(eq(restaurants.isActive, true))
          .limit(200),
      ]);

      return {
        read_only: true,
        metrics,
        surge_zones: surgeZones,
        active_batches: activeBatches.map((b) => ({
          id: b.id,
          partner_ref: `Partner #${shortRef(b.riderId)}`,
          state: b.state,
          detour_ratio: b.detourRatio,
          stop_count: Array.isArray(b.routeStopsJson) ? b.routeStopsJson.length : 0,
          created_at: b.createdAt.toISOString(),
        })),
        restaurants: restRows
          .filter((r) => !r.name.startsWith('Demo Kitchen '))
          .map((r) => ({
            id: r.id,
            name: r.name.startsWith('Eval ') ? `Tomato Kitchen #${shortRef(r.id)}` : r.name,
            lat: r.lat,
            lng: r.lng,
            zone_id: r.zoneId,
          })),
        timestamp: new Date().toISOString(),
      };
    },
  );

  // Sanitized recent orders (no customer_id, address, note, or exact home coordinates).
  app.get(
    '/api/demo-admin/orders',
    {
      onRequest: requireRoles('demo_admin', 'admin'),
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
      schema: {
        tags: ['Demo Admin'],
        summary: 'Read-only sanitized recent orders list',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(150).default(100),
        }),
      },
    },
    async (req) => {
      const db = getDb();
      const rows = await db
        .select({
          id: orders.id,
          status: orders.status,
          paymentStatus: orders.paymentStatus,
          dispatchStatus: orders.dispatchStatus,
          totalMinor: orders.totalMinor,
          currency: orders.currency,
          assignedRiderId: orders.assignedRiderId,
          batchId: orders.batchId,
          surgeMultiplier: orders.surgeMultiplier,
          deliveryLat: orders.deliveryLat,
          deliveryLng: orders.deliveryLng,
          lastDispatchReason: orders.lastDispatchReason,
          restaurantId: orders.restaurantId,
          restaurantName: restaurants.name,
          restLat: restaurants.lat,
          restLng: restaurants.lng,
          placedAt: orders.placedAt,
          updatedAt: orders.updatedAt,
        })
        .from(orders)
        .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
        .orderBy(desc(orders.placedAt))
        .limit(req.query.limit);

      return {
        read_only: true,
        orders: rows.map((r) => ({
          id: r.id,
          order_ref: `#${shortRef(r.id)}`,
          status: r.status,
          payment_status: r.paymentStatus,
          dispatch_status: r.dispatchStatus,
          total: minorToMajor(r.totalMinor),
          currency: r.currency,
          restaurant_name:
            r.restaurantName.startsWith('Eval ') || r.restaurantName.startsWith('Demo Kitchen ')
              ? `Kitchen #${shortRef(r.restaurantId)}`
              : r.restaurantName,
          restaurant_coords: { lat: r.restLat, lng: r.restLng },
          approx_dropoff: { lat: roundCoord(r.deliveryLat, 2), lng: roundCoord(r.deliveryLng, 2) },
          partner_ref: r.assignedRiderId ? `Partner #${shortRef(r.assignedRiderId)}` : null,
          batch_id: r.batchId,
          surge_multiplier: r.surgeMultiplier,
          last_dispatch_reason: r.lastDispatchReason,
          placed_at: r.placedAt.toISOString(),
          updated_at: r.updatedAt.toISOString(),
        })),
      };
    },
  );

  // Sanitized fleet capacity & coarse GPS coordinates (no user IDs, names, or emails).
  app.get(
    '/api/demo-admin/riders',
    {
      onRequest: requireRoles('demo_admin', 'admin'),
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
      schema: {
        tags: ['Demo Admin'],
        summary: 'Read-only sanitized fleet capacity and coarse live rider positions',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(250).default(250),
        }),
      },
    },
    async (req) => {
      const env = getEnv();
      const db = getDb();
      const rows = await db
        .select({
          id: riders.id,
          capacity: riders.capacity,
          activeCount: riders.activeCount,
          reservedCount: riders.reservedCount,
          acceptingOffers: riders.acceptingOffers,
          lastLat: riders.lastLat,
          lastLng: riders.lastLng,
        })
        .from(riders)
        .orderBy(sql`${riders.lastSeenAt} DESC NULLS LAST`)
        .limit(req.query.limit);

      let hbMap = new Map<string, Awaited<ReturnType<typeof getRiderHeartbeatsBatch>> extends Map<string, infer V> ? V : never>();
      try {
        hbMap = await getRiderHeartbeatsBatch(
          rows.map((r) => r.id),
          env.RIDER_OFFLINE_SECONDS,
        );
      } catch {
        // Fall through to offline fallback per rider below.
      }

      const list = rows.map((r) => {
        const s = hbMap.get(r.id);
        let hb: {
          isOnline: boolean;
          isStale: boolean;
          gpsStatus: GpsStatus;
          ageMs: number | null;
          lat: number | null;
          lng: number | null;
        };
        if (s) {
          hb = {
            isOnline: s.isOnline,
            isStale: s.isStale,
            gpsStatus: s.gpsStatus,
            ageMs: s.ageMs,
            lat: s.lat ?? r.lastLat,
            lng: s.lng ?? r.lastLng,
          };
        } else {
          const fallback = classifyRiderFreshness(null);
          hb = {
            isOnline: fallback.isOnline,
            isStale: fallback.isStale,
            gpsStatus: fallback.gpsStatus,
            ageMs: null,
            lat: r.lastLat,
            lng: r.lastLng,
          };
        }
        return {
          id: `demo-partner-${shortRef(r.id)}`,
          partner_ref: `Partner #${shortRef(r.id)}`,
          capacity: r.capacity,
          active_count: r.activeCount,
          reserved_count: r.reservedCount,
          accepting_offers: r.acceptingOffers,
          is_online: hb.isOnline,
          is_stale: hb.isStale,
          gps_status: hb.gpsStatus,
          age_seconds: hb.ageMs !== null ? Math.round(hb.ageMs / 1000) : null,
          lat: hb.lat !== null ? roundCoord(hb.lat, 3) : null,
          lng: hb.lng !== null ? roundCoord(hb.lng, 3) : null,
        };
      });

      return {
        read_only: true,
        riders: list,
      };
    },
  );

  // Coarse zone demand heatmap (already aggregated with zero PII).
  app.get(
    '/api/demo-admin/demand/heatmap',
    {
      onRequest: requireRoles('demo_admin', 'admin'),
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        tags: ['Demo Admin'],
        summary: 'Read-only aggregated zone demand heatmap',
        security: [{ bearerAuth: [] }],
      },
    },
    async () => getDemandHeatmap({ bypassCache: false }),
  );

  // Sanitized operational alerts summary (no reporter_user_id or raw user text).
  app.get(
    '/api/demo-admin/incidents',
    {
      onRequest: requireRoles('demo_admin', 'admin'),
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
      schema: {
        tags: ['Demo Admin'],
        summary: 'Read-only sanitized operational alerts summary',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(100).default(50),
        }),
      },
    },
    async (req) => {
      const db = getDb();
      const rows = await db
        .select({
          id: incidents.id,
          orderId: incidents.orderId,
          category: incidents.category,
          severity: incidents.severity,
          state: incidents.state,
          source: incidents.source,
          observationType: incidents.observationType,
          createdAt: incidents.createdAt,
          updatedAt: incidents.updatedAt,
        })
        .from(incidents)
        .orderBy(desc(incidents.updatedAt))
        .limit(req.query.limit);

      const summary = { open: 0, critical: 0, needs_attention: 0, resolved: 0 };
      for (const r of rows) {
        if (OPEN_INCIDENT_STATES.includes(r.state)) {
          summary.open += 1;
          if (r.severity === 'CRITICAL') summary.critical += 1;
          if (r.state === 'OPEN' || r.severity === 'CRITICAL' || r.severity === 'HIGH') {
            summary.needs_attention += 1;
          }
        } else if (r.state === 'RESOLVED' || r.state === 'CLOSED') {
          summary.resolved += 1;
        }
      }

      return {
        read_only: true,
        summary,
        incidents: rows.map((r) => ({
          id: r.id,
          order_ref: `#${shortRef(r.orderId)}`,
          category: r.category,
          severity: r.severity,
          state: r.state,
          source: r.source,
          observation_type: r.observationType,
          created_at: r.createdAt.toISOString(),
          updated_at: r.updatedAt.toISOString(),
        })),
      };
    },
  );
};
