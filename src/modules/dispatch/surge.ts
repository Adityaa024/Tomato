import { and, eq, inArray, sql } from 'drizzle-orm';
import { getEnv } from '../../config/env.js';
import { orders, restaurants, riders } from '../../db/schema.js';
import { getDb } from '../../infra/db.js';
import { logger } from '../../infra/logger.js';
import { getRedis, RedisKeys } from '../../infra/redis.js';
import { searchFreshNearbyRiders } from '../locations/service.js';

export interface ZoneSurgeMetrics {
  zone_id: string;
  waiting_orders: number;
  online_riders: number;
  free_capacity_slots: number;
  demand_supply_ratio: number;
  surge_multiplier: number;
  computed_at: string;
}

/**
 * Pure surge calculation formula (capped at 1.0 - 2.0).
 * Never mutates order totals or payment amounts; guides dispatch queue priority
 * and near-equidistant rider load-balancing tie-breaks.
 */
export function computeSurgeMultiplier(waitingOrders: number, freeCapacitySlots: number): {
  ratio: number;
  multiplier: number;
} {
  const safeSupply = Math.max(1, freeCapacitySlots);
  const ratio = waitingOrders / safeSupply;
  const raw = 1.0 + Math.max(0, ratio - 1.0) * 0.25;
  const multiplier = Math.min(2.0, Math.max(1.0, raw));
  return {
    ratio: Number(ratio.toFixed(2)),
    multiplier: Number(multiplier.toFixed(2)),
  };
}

/**
 * Computes a bounded, starvation-free pg-boss dispatch job priority.
 * Never overrides nearest-eligible-rider selection (`distanceKm` always ranks first).
 *
 * - Surge boost: 0..4 points from zone surgeMultiplier (1.0..2.0)
 * - Waiting-time aging boost: 0..4 points (+1 per 15s waiting since READY)
 * - Combined boost capped at +5 and final priority capped at 15 so high-surge
 *   bursts never starve older low-surge orders.
 */
export function computeDispatchJobPriority(params: {
  basePriority: number;
  surgeMultiplier?: number;
  waitSeconds?: number;
  enableSurge?: boolean;
}): number {
  const { basePriority, surgeMultiplier = 1.0, waitSeconds = 0, enableSurge = true } = params;
  if (!enableSurge) return basePriority;
  const surgeBoost = Math.min(4, Math.max(0, Math.round((surgeMultiplier - 1.0) * 4)));
  const agingBoost = Math.min(4, Math.floor(Math.max(0, waitSeconds) / 15));
  return Math.min(15, basePriority + Math.min(5, surgeBoost + agingBoost));
}

/**
 * Computes live surge metrics for a single zone from real PostgreSQL demand
 * and Valkey fresh rider supply, persisting snapshot in Valkey (60s TTL).
 */
export async function computeZoneSurge(zoneId: string): Promise<ZoneSurgeMetrics> {
  const env = getEnv();
  const db = getDb();

  const [zoneRests, waitingRes] = await Promise.all([
    db
      .select({ lat: restaurants.lat, lng: restaurants.lng })
      .from(restaurants)
      .where(and(eq(restaurants.zoneId, zoneId), eq(restaurants.isActive, true))),
    db
      .select({ cnt: sql<number>`COUNT(*)::int` })
      .from(orders)
      .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
      .where(
        and(
          eq(restaurants.zoneId, zoneId),
          eq(orders.status, 'READY'),
          eq(orders.dispatchStatus, 'WAITING'),
        ),
      ),
  ]);

  const waitingOrders = waitingRes[0]?.cnt ?? 0;

  let onlineRiders = 0;
  let freeCapacitySlots = 0;

  if (zoneRests.length > 0) {
    const avgLat = zoneRests.reduce((s, r) => s + r.lat, 0) / zoneRests.length;
    const avgLng = zoneRests.reduce((s, r) => s + r.lng, 0) / zoneRests.length;

    try {
      const fresh = await searchFreshNearbyRiders({
        lat: avgLat,
        lng: avgLng,
        radiusKm: SURGE_RADIUS_KM,
        offlineSeconds: env.RIDER_OFFLINE_SECONDS,
      });
      onlineRiders = fresh.length;
      if (fresh.length > 0) {
        const capRes = await db
          .select({
            availableRiders: sql<number>`COUNT(*) FILTER (WHERE ${riders.acceptingOffers} = true)::int`,
            free: sql<number>`COALESCE(SUM(GREATEST(0, ${riders.capacity} - ${riders.activeCount} - ${riders.reservedCount})) FILTER (WHERE ${riders.acceptingOffers} = true), 0)::int`,
          })
          .from(riders)
          .where(inArray(riders.id, fresh.map((f) => f.riderId)));
        onlineRiders = capRes[0]?.availableRiders ?? 0;
        freeCapacitySlots = capRes[0]?.free ?? 0;
      }
    } catch (err) {
      logger.warn({ err, zoneId }, 'Surge supply check skipped due to Valkey error');
    }
  }

  const { ratio, multiplier } = computeSurgeMultiplier(waitingOrders, freeCapacitySlots);
  const metrics: ZoneSurgeMetrics = {
    zone_id: zoneId,
    waiting_orders: waitingOrders,
    online_riders: onlineRiders,
    free_capacity_slots: freeCapacitySlots,
    demand_supply_ratio: ratio,
    surge_multiplier: multiplier,
    computed_at: new Date().toISOString(),
  };

  try {
    const redis = getRedis();
    await redis.hset(RedisKeys.surgeZone(zoneId), {
      zone_id: metrics.zone_id,
      waiting_orders: String(metrics.waiting_orders),
      online_riders: String(metrics.online_riders),
      free_capacity_slots: String(metrics.free_capacity_slots),
      demand_supply_ratio: String(metrics.demand_supply_ratio),
      surge_multiplier: String(metrics.surge_multiplier),
      computed_at: metrics.computed_at,
    });
    await redis.expire(RedisKeys.surgeZone(zoneId), 60);
  } catch {
    // Non-fatal cache write
  }

  return metrics;
}

const SURGE_CACHE_TTL_MS = 15_000;
const SURGE_REFRESH_CONCURRENCY = 8;
const SURGE_ACTIVE_WINDOW_HOURS = 24;
// Documented surge zone aggregation radius (4 km matches typical urban micro-zone dispatch radii).
const SURGE_RADIUS_KM = 4;
let surgeSnapshotCache: { data: ZoneSurgeMetrics[]; expiresAtMs: number } | null = null;
let surgeSnapshotInFlight: Promise<ZoneSurgeMetrics[]> | null = null;

async function listActiveSurgeZones(): Promise<Array<{ zoneId: string }>> {
  const db = getDb();
  // Safe retention (BUG-006): skip dead historical zero-demand eval zones idle > 24h
  // while keeping every zone with active orders or recent activity live.
  return db
    .selectDistinct({ zoneId: restaurants.zoneId })
    .from(restaurants)
    .where(
      and(
        eq(restaurants.isActive, true),
        sql`EXISTS (
          SELECT 1 FROM orders o
          WHERE o.restaurant_id = ${restaurants.id}
            AND (
              o.status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP')
              OR o.updated_at >= clock_timestamp() - make_interval(hours => ${SURGE_ACTIVE_WINDOW_HOURS})
            )
        )`,
      ),
    );
}

/**
 * Returns zone surge metrics using a short in-memory TTL cache + single-flight
 * deduplication and pipelined Valkey reads before falling back to recomputation.
 * Protects public read-only snapshots from N+1 sequential zone queries.
 */
export async function getCachedZoneSurges(maxAgeMs = SURGE_CACHE_TTL_MS): Promise<ZoneSurgeMetrics[]> {
  const now = Date.now();
  if (surgeSnapshotCache && surgeSnapshotCache.expiresAtMs > now) {
    return surgeSnapshotCache.data;
  }
  if (surgeSnapshotInFlight) {
    return surgeSnapshotInFlight;
  }

  surgeSnapshotInFlight = (async () => {
    try {
      const zones = await listActiveSurgeZones();

      if (zones.length === 0) {
        surgeSnapshotCache = { data: [], expiresAtMs: Date.now() + maxAgeMs };
        return [];
      }

      const cachedByZone = new Map<string, ZoneSurgeMetrics>();
      try {
        const redis = getRedis();
        const pipe = redis.pipeline();
        for (const z of zones) {
          pipe.hgetall(RedisKeys.surgeZone(z.zoneId));
        }
        const replies = await pipe.exec();
        if (replies) {
          for (let i = 0; i < zones.length; i++) {
            const z = zones[i]!;
            const row = replies[i];
            if (!row || row[0]) continue;
            const h = row[1] as Record<string, string> | null;
            if (h && h.zone_id && h.surge_multiplier !== undefined && h.computed_at) {
              cachedByZone.set(z.zoneId, {
                zone_id: h.zone_id,
                waiting_orders: Number(h.waiting_orders ?? 0),
                online_riders: Number(h.online_riders ?? 0),
                free_capacity_slots: Number(h.free_capacity_slots ?? 0),
                demand_supply_ratio: Number(h.demand_supply_ratio ?? 0),
                surge_multiplier: Number(h.surge_multiplier),
                computed_at: h.computed_at,
              });
            }
          }
        }
      } catch {
        // Fall through to DB recomputation for uncached zones.
      }

      const missingZones = zones.filter((z) => !cachedByZone.has(z.zoneId));
      for (let i = 0; i < missingZones.length; i += SURGE_REFRESH_CONCURRENCY) {
        const chunk = missingZones.slice(i, i + SURGE_REFRESH_CONCURRENCY);
        const computed = await Promise.all(chunk.map((z) => computeZoneSurge(z.zoneId)));
        for (const m of computed) {
          cachedByZone.set(m.zone_id, m);
        }
      }

      const data = zones.map((z) => cachedByZone.get(z.zoneId)!);
      surgeSnapshotCache = { data, expiresAtMs: Date.now() + maxAgeMs };
      return data;
    } finally {
      surgeSnapshotInFlight = null;
    }
  })();

  return surgeSnapshotInFlight;
}

/**
 * Refreshes surge metrics across all active zones with restaurants.
 */
export async function refreshAllZoneSurges(): Promise<ZoneSurgeMetrics[]> {
  const zones = await listActiveSurgeZones();

  const results: ZoneSurgeMetrics[] = [];
  for (let i = 0; i < zones.length; i += SURGE_REFRESH_CONCURRENCY) {
    const chunk = zones.slice(i, i + SURGE_REFRESH_CONCURRENCY);
    results.push(...(await Promise.all(chunk.map((z) => computeZoneSurge(z.zoneId)))));
  }
  surgeSnapshotCache = { data: results, expiresAtMs: Date.now() + SURGE_CACHE_TTL_MS };
  return results;
}
