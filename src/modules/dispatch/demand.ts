import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import { getEnv } from '../../config/env.js';
import { orders, restaurants, riders } from '../../db/schema.js';
import { getDb } from '../../infra/db.js';
import { logger } from '../../infra/logger.js';
import { getRedis, RedisKeys } from '../../infra/redis.js';
import { haversineKm } from '../tracking/eta.js';
import { getRiderHeartbeatStatus, searchFreshNearbyRiders } from '../locations/service.js';
import { computeSurgeMultiplier } from './surge.js';

export type DemandSeverity = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export interface DemandZoneSnapshot {
  zone_id: string;
  area_label: string;
  center: { lat: number; lng: number };
  radius_km: number;
  waiting_orders: number;
  recent_orders: number;
  ready_orders: number;
  active_deliveries: number;
  online_riders: number;
  available_capacity: number;
  demand_supply_ratio: number;
  surge_multiplier: number;
  severity: DemandSeverity;
  computed_at: string;
  freshness_seconds: number;
  is_stale: boolean;
}

export interface DemandHeatmapResponse {
  enabled: boolean;
  window_minutes: number;
  zones: DemandZoneSnapshot[];
  summary: {
    total_zones: number;
    critical_zones: number;
    high_zones: number;
    total_waiting_orders: number;
    total_active_deliveries: number;
    total_online_riders: number;
    total_available_capacity: number;
  };
  generated_at: string;
  cache_ttl_seconds: number;
  cached: boolean;
}

export interface RiderHotspotItem {
  zone_id: string;
  area_label: string;
  center: { lat: number; lng: number };
  approx_distance_km: number;
  demand_level: DemandSeverity;
  surge_multiplier: number;
  explanation: string;
  updated_at: string;
}

export interface RiderHotspotsResponse {
  advisory_only: true;
  location_available: boolean;
  rider_location: { lat: number; lng: number } | null;
  hotspots: RiderHotspotItem[];
  generated_at: string;
}

function friendlyAreaLabel(zoneId: string): string {
  const m = /^z_(-?\d+(?:\.\d+)?)_(-?\d+(?:\.\d+)?)$/.exec(zoneId);
  if (!m) return zoneId;
  return `Area ${Number(m[1]).toFixed(2)}, ${Number(m[2]).toFixed(2)}`;
}

export function classifyDemandSeverity(params: {
  waitingOrders: number;
  recentOrders: number;
  activeDeliveries: number;
  availableCapacity: number;
  ratio: number;
}): DemandSeverity {
  const { waitingOrders, recentOrders, activeDeliveries, availableCapacity, ratio } = params;
  if (waitingOrders > 0 && availableCapacity === 0) return 'CRITICAL';
  if (ratio >= 2.5 || (waitingOrders >= 3 && ratio >= 1.5)) return 'CRITICAL';
  if (ratio >= 1.25 || waitingOrders >= 2) return 'HIGH';
  if (waitingOrders >= 1 || activeDeliveries >= 2 || recentOrders >= 3) return 'MEDIUM';
  return 'LOW';
}

/**
 * Bounded, aggregated demand heatmap across active zones.
 * Cached in Valkey for DEMAND_CACHE_SECONDS to avoid repeated DB queries on dashboards.
 */
export async function getDemandHeatmap(options?: { bypassCache?: boolean }): Promise<DemandHeatmapResponse> {
  const env = getEnv();
  const windowMin = env.DEMAND_WINDOW_MINUTES;
  const cacheSec = env.DEMAND_CACHE_SECONDS;

  if (!env.ENABLE_DEMAND_HEATMAP) {
    return {
      enabled: false,
      window_minutes: windowMin,
      zones: [],
      summary: {
        total_zones: 0,
        critical_zones: 0,
        high_zones: 0,
        total_waiting_orders: 0,
        total_active_deliveries: 0,
        total_online_riders: 0,
        total_available_capacity: 0,
      },
      generated_at: new Date().toISOString(),
      cache_ttl_seconds: cacheSec,
      cached: false,
    };
  }

  const cacheKey = RedisKeys.demandHeatmap(windowMin);
  if (!options?.bypassCache) {
    try {
      const raw = await getRedis().get(cacheKey);
      if (raw) {
        const parsed = JSON.parse(raw) as DemandHeatmapResponse;
        const nowMs = Date.now();
        return {
          ...parsed,
          cached: true,
          zones: parsed.zones.map((z) => {
            const ageSec = Math.max(0, Math.round((nowMs - new Date(z.computed_at).getTime()) / 1000));
            return { ...z, freshness_seconds: ageSec, is_stale: ageSec > cacheSec * 3 };
          }),
        };
      }
    } catch {
      // Cache miss or Valkey blip -> compute fresh safely.
    }
  }

  const db = getDb();
  const nowIso = new Date().toISOString();

  // Single bounded aggregated query over recent window + active live orders (never historical full scan).
  const [zoneCenters, demandRows] = await Promise.all([
    db
      .select({
        zoneId: restaurants.zoneId,
        lat: sql<number>`AVG(${restaurants.lat})::double precision`,
        lng: sql<number>`AVG(${restaurants.lng})::double precision`,
      })
      .from(restaurants)
      .where(eq(restaurants.isActive, true))
      .groupBy(restaurants.zoneId),
    db
      .select({
        zoneId: restaurants.zoneId,
        waitingOrders: sql<number>`COUNT(*) FILTER (WHERE ${orders.status} = 'READY' AND ${orders.dispatchStatus} = 'WAITING' AND ${orders.readyAt} >= clock_timestamp() - make_interval(mins => ${windowMin}))::int`,
        recentOrders: sql<number>`COUNT(*) FILTER (WHERE ${orders.placedAt} >= clock_timestamp() - make_interval(mins => ${windowMin}))::int`,
        readyOrders: sql<number>`COUNT(*) FILTER (WHERE ${orders.status} = 'READY' AND ${orders.readyAt} >= clock_timestamp() - make_interval(mins => ${Math.max(windowMin, 60)}))::int`,
        activeDeliveries: sql<number>`COUNT(*) FILTER (WHERE (${orders.status} = 'PICKED_UP' OR (${orders.status} = 'READY' AND ${orders.dispatchStatus} = 'ASSIGNED')) AND ${orders.updatedAt} >= clock_timestamp() - interval '2 hours')::int`,
      })
      .from(orders)
      .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
      .where(
        and(
          eq(restaurants.isActive, true),
          gte(orders.placedAt, sql`clock_timestamp() - interval '2 hours'`),
        ),
      )
      .groupBy(restaurants.zoneId),
  ]);

  const demandMap = new Map(demandRows.map((r) => [r.zoneId, r]));

  // Bounded zone cap (most active / recent) to keep Valkey GEO queries fast under many test zones.
  const activeZones = zoneCenters
    .map((zc) => ({
      ...zc,
      d: demandMap.get(zc.zoneId) ?? {
        zoneId: zc.zoneId,
        waitingOrders: 0,
        recentOrders: 0,
        readyOrders: 0,
        activeDeliveries: 0,
      },
    }))
    .sort(
      (a, b) =>
        b.d.waitingOrders * 5 +
        b.d.activeDeliveries * 2 +
        b.d.recentOrders -
        (a.d.waitingOrders * 5 + a.d.activeDeliveries * 2 + a.d.recentOrders),
    )
    .slice(0, 60);

  // Batch capacity lookup for all online riders discovered across active zones.
  const zoneRiderIds = new Map<string, string[]>();
  const allOnlineIds = new Set<string>();

  await Promise.all(
    activeZones.map(async (z) => {
      try {
        const fresh = await searchFreshNearbyRiders({
          lat: z.lat,
          lng: z.lng,
          radiusKm: 4,
          offlineSeconds: env.RIDER_OFFLINE_SECONDS,
        });
        const ids = fresh.map((f) => f.riderId);
        zoneRiderIds.set(z.zoneId, ids);
        for (const id of ids) allOnlineIds.add(id);
      } catch (err) {
        logger.warn({ err, zoneId: z.zoneId }, 'Heatmap supply check skipped due to Valkey error');
        zoneRiderIds.set(z.zoneId, []);
      }
    }),
  );

  const riderFreeMap = new Map<string, number>();
  if (allOnlineIds.size > 0) {
    const capRows = await db
      .select({
        id: riders.id,
        capacity: riders.capacity,
        activeCount: riders.activeCount,
        reservedCount: riders.reservedCount,
        acceptingOffers: riders.acceptingOffers,
      })
      .from(riders)
      .where(inArray(riders.id, Array.from(allOnlineIds)));
    for (const r of capRows) {
      const free = r.acceptingOffers ? Math.max(0, r.capacity - r.activeCount - r.reservedCount) : 0;
      riderFreeMap.set(r.id, free);
    }
  }

  const zones: DemandZoneSnapshot[] = [];
  let totalWaiting = 0;
  let totalActive = 0;
  let criticalZones = 0;
  let highZones = 0;

  for (const z of activeZones) {
    const ids = zoneRiderIds.get(z.zoneId) ?? [];
    const onlineRiders = ids.length;
    const availableCapacity = ids.reduce((acc, rid) => acc + (riderFreeMap.get(rid) ?? 0), 0);

    // Exclude completely idle historical zones with zero live demand and zero online riders.
    if (
      z.d.waitingOrders === 0 &&
      z.d.recentOrders === 0 &&
      z.d.readyOrders === 0 &&
      z.d.activeDeliveries === 0 &&
      onlineRiders === 0
    ) {
      continue;
    }

    const { ratio, multiplier } = computeSurgeMultiplier(z.d.waitingOrders, availableCapacity);
    const severity = classifyDemandSeverity({
      waitingOrders: z.d.waitingOrders,
      recentOrders: z.d.recentOrders,
      activeDeliveries: z.d.activeDeliveries,
      availableCapacity,
      ratio,
    });

    totalWaiting += z.d.waitingOrders;
    totalActive += z.d.activeDeliveries;
    if (severity === 'CRITICAL') criticalZones += 1;
    if (severity === 'HIGH') highZones += 1;

    zones.push({
      zone_id: z.zoneId,
      area_label: friendlyAreaLabel(z.zoneId),
      center: { lat: Number(z.lat.toFixed(5)), lng: Number(z.lng.toFixed(5)) },
      radius_km: 2.0,
      waiting_orders: z.d.waitingOrders,
      recent_orders: z.d.recentOrders,
      ready_orders: z.d.readyOrders,
      active_deliveries: z.d.activeDeliveries,
      online_riders: onlineRiders,
      available_capacity: availableCapacity,
      demand_supply_ratio: ratio,
      surge_multiplier: multiplier,
      severity,
      computed_at: nowIso,
      freshness_seconds: 0,
      is_stale: false,
    });
  }

  const severityRank: Record<DemandSeverity, number> = {
    CRITICAL: 4,
    HIGH: 3,
    MEDIUM: 2,
    LOW: 1,
  };
  zones.sort((a, b) => {
    const sr = severityRank[b.severity] - severityRank[a.severity];
    if (sr !== 0) return sr;
    return b.demand_supply_ratio - a.demand_supply_ratio;
  });

  const totalOnlineUnique = allOnlineIds.size;
  const totalAvailableUnique = Array.from(allOnlineIds).reduce(
    (sum, rid) => sum + (riderFreeMap.get(rid) ?? 0),
    0,
  );

  const response: DemandHeatmapResponse = {
    enabled: true,
    window_minutes: windowMin,
    zones,
    summary: {
      total_zones: zones.length,
      critical_zones: criticalZones,
      high_zones: highZones,
      total_waiting_orders: totalWaiting,
      total_active_deliveries: totalActive,
      total_online_riders: totalOnlineUnique,
      total_available_capacity: totalAvailableUnique,
    },
    generated_at: nowIso,
    cache_ttl_seconds: cacheSec,
    cached: false,
  };

  try {
    await getRedis().set(cacheKey, JSON.stringify(response), 'EX', cacheSec);
  } catch {
    // Non-fatal cache population.
  }

  return response;
}

/**
 * Privacy-safe, advisory-only nearby Busy Areas recommendations for riders.
 * Never exposes customer info, order IDs, or other riders' identities.
 */
export async function getRiderHotspots(params: {
  riderId: string;
  overrideLat?: number;
  overrideLng?: number;
  maxRadiusKm?: number;
  limit?: number;
}): Promise<RiderHotspotsResponse> {
  const env = getEnv();
  const maxRadiusKm = params.maxRadiusKm ?? 25;
  const limit = params.limit ?? 5;

  let riderPos: { lat: number; lng: number } | null = null;
  if (params.overrideLat !== undefined && params.overrideLng !== undefined) {
    riderPos = { lat: params.overrideLat, lng: params.overrideLng };
  } else {
    try {
      const hb = await getRiderHeartbeatStatus(params.riderId, env.RIDER_OFFLINE_SECONDS);
      if (hb.lat !== null && hb.lng !== null) {
        riderPos = { lat: hb.lat, lng: hb.lng };
      }
    } catch {
      riderPos = null;
    }
    if (!riderPos) {
      const [row] = await getDb()
        .select({ lat: riders.lastLat, lng: riders.lastLng })
        .from(riders)
        .where(eq(riders.id, params.riderId))
        .limit(1);
      if (row && row.lat !== null && row.lng !== null) {
        riderPos = { lat: row.lat, lng: row.lng };
      }
    }
  }

  if (!riderPos) {
    return {
      advisory_only: true,
      location_available: false,
      rider_location: null,
      hotspots: [],
      generated_at: new Date().toISOString(),
    };
  }

  const heatmap = await getDemandHeatmap();
  const scoreSeverity: Record<DemandSeverity, number> = {
    CRITICAL: 4,
    HIGH: 3,
    MEDIUM: 2,
    LOW: 1,
  };

  const candidates = heatmap.zones
    .filter((z) => z.waiting_orders > 0 || z.severity !== 'LOW')
    .map((z) => {
      const distKm = Number(
        haversineKm(riderPos!.lat, riderPos!.lng, z.center.lat, z.center.lng).toFixed(1),
      );
      const rankScore =
        scoreSeverity[z.severity] * 10 +
        Math.min(10, z.waiting_orders * 2) +
        (z.surge_multiplier - 1.0) * 6 -
        distKm * 0.4;
      return { z, distKm, rankScore };
    })
    .filter((c) => c.distKm <= maxRadiusKm)
    .sort((a, b) => b.rankScore - a.rankScore)
    .slice(0, limit);

  const hotspots: RiderHotspotItem[] = candidates.map(({ z, distKm }) => {
    let explanation: string;
    if (z.severity === 'CRITICAL') {
      explanation =
        z.available_capacity === 0
          ? 'Critical rider shortage — orders are waiting with no free capacity nearby.'
          : `Very busy area — demand is outpacing available riders (${z.surge_multiplier.toFixed(1)}× demand index).`;
    } else if (z.severity === 'HIGH') {
      explanation = `High nearby demand with limited free capacity (${z.surge_multiplier.toFixed(1)}× demand index).`;
    } else {
      explanation = 'Moderate live activity — additional partners can help reduce waiting times.';
    }

    return {
      zone_id: z.zone_id,
      area_label: z.area_label,
      center: z.center,
      approx_distance_km: distKm,
      demand_level: z.severity,
      surge_multiplier: z.surge_multiplier,
      explanation,
      updated_at: z.computed_at,
    };
  });

  return {
    advisory_only: true,
    location_available: true,
    rider_location: riderPos,
    hotspots,
    generated_at: heatmap.generated_at,
  };
}
