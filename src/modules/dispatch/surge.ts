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
        radiusKm: 4,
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

/**
 * Refreshes surge metrics across all active zones with restaurants.
 */
export async function refreshAllZoneSurges(): Promise<ZoneSurgeMetrics[]> {
  const db = getDb();
  const zones = await db
    .selectDistinct({ zoneId: restaurants.zoneId })
    .from(restaurants)
    .where(eq(restaurants.isActive, true));

  const results: ZoneSurgeMetrics[] = [];
  for (const z of zones) {
    results.push(await computeZoneSurge(z.zoneId));
  }
  return results;
}
