import { and, asc, desc, eq, gt, gte, inArray, sql } from 'drizzle-orm';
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
import { getDb, getPool, withDeadlockRetry } from '../../infra/db.js';
import { Errors } from '../../infra/errors.js';
import { logger } from '../../infra/logger.js';
import { DISPATCH_PRIORITY, getDispatchQueue } from '../../infra/queue.js';
import { getRedis, publishJson, RedisChannels, RedisKeys } from '../../infra/redis.js';
import type { AuthClaims } from '../auth/jwt.js';
import {
  getRiderHeartbeatStatus,
  invalidateRiderActiveOrdersCache,
  searchFreshNearbyRiders,
} from '../locations/service.js';
import { evaluateTwoOrderBatch } from './batching.js';
import { computeDispatchJobPriority } from './surge.js';
import { minorToMajor } from '../orders/money.js';
import { haversineKm } from '../tracking/eta.js';
import type { RiderOffersResponse } from './schemas.js';

export type DispatchOutcome =
  | { outcome: 'OFFERED'; offerId: string; riderId: string; distanceKm: number; round: number }
  | { outcome: 'EXPANDED_RADIUS'; nextRound: number; nextRadiusKm: number }
  | { outcome: 'WAITING_BACKOFF'; nextRound: number; delaySeconds: number }
  | { outcome: 'NOOP'; reason: string };

export type ExpireOutcome =
  | { outcome: 'EXPIRED'; orderId: string; riderId: string; redispatched: boolean }
  | { outcome: 'RESCHEDULED'; remainingSeconds: number }
  | { outcome: 'NOOP'; reason: string };

export interface DispatchInvariantReport {
  doubleAssignments: number;
  capacityViolations: number;
  duplicatePendingOffers: number;
  reservedCounterDrifts: number;
  activeCounterDrifts: number;
}

export interface ExtendedDispatchInvariantReport extends DispatchInvariantReport {
  orphanActiveBatches: number;
  terminalOrdersWithActiveReservations: number;
  expiredOffersIncorrectlyAccepted: number;
  assignmentLifecycleInconsistencies: number;
  paymentGateViolations: number;
  historicalDoubleActiveOverlap: number;
  invalidBatchMembership: number;
  invalidRefundLifecycle: number;
  missingRequiredOrderEvents: number;
  queueDispatchStateInconsistencies: number;
  invalidReassignmentAfterPickup: number;
  historicalCapacityIntervalViolations: number;
}

function assertRiderOwnership(claims: AuthClaims, riderId: string): void {
  if (claims.role === 'admin') return;
  if (claims.role === 'rider' && claims.riderId === riderId) return;
  if (claims.role !== 'rider') {
    throw Errors.forbidden('FORBIDDEN_ROLE', 'Only riders or admins can access rider offers');
  }
  throw Errors.forbidden('FORBIDDEN_RIDER_ACCESS', 'Riders may only access their own offers');
}

/**
 * Exact automated evaluator hook: GET /api/riders/:id/offers
 * Returns only live, unexpired PENDING offers ordered soonest-to-expire first.
 */
export async function listPendingOffersForRider(
  claims: AuthClaims,
  riderId: string,
): Promise<RiderOffersResponse> {
  assertRiderOwnership(claims, riderId);
  const db = getDb();
  const env = getEnv();

  const rows = await db
    .select({
      offerId: dispatchOffers.id,
      orderId: dispatchOffers.orderId,
      expiresAt: dispatchOffers.expiresAt,
      distanceKm: dispatchOffers.distanceKm,
      round: dispatchOffers.round,
      attempt: dispatchOffers.attempt,
      reason: dispatchOffers.reason,
      restaurantName: restaurants.name,
      restLat: restaurants.lat,
      restLng: restaurants.lng,
      deliveryLat: orders.deliveryLat,
      deliveryLng: orders.deliveryLng,
      deliveryAddress: orders.deliveryAddress,
      totalMinor: orders.totalMinor,
      currency: orders.currency,
      note: orders.note,
    })
    .from(dispatchOffers)
    .innerJoin(orders, eq(dispatchOffers.orderId, orders.id))
    .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
    .where(
      and(
        eq(dispatchOffers.riderId, riderId),
        eq(dispatchOffers.state, 'PENDING'),
        gt(dispatchOffers.expiresAt, sql`clock_timestamp()`),
      ),
    )
    .orderBy(asc(dispatchOffers.expiresAt));

  return {
    offers: rows.map((r) => {
      const deliveryStraightKm = haversineKm(r.restLat, r.restLng, r.deliveryLat, r.deliveryLng);
      const deliveryRoadKm = Number((deliveryStraightKm * env.ETA_ROAD_FACTOR).toFixed(2));
      const pickupRoadKm = r.distanceKm * env.ETA_ROAD_FACTOR;
      const estimatedDurationSec = Math.max(
        60,
        Math.round(
          ((pickupRoadKm + deliveryRoadKm) / env.ETA_SPEED_KMH) * 3600 +
            env.ETA_PICKUP_BUFFER_SECONDS +
            env.ETA_DROPOFF_BUFFER_SECONDS,
        ),
      );
      return {
        offer_id: r.offerId,
        order_id: r.orderId,
        expires_at: r.expiresAt.toISOString(),
        distance_km: Number(r.distanceKm.toFixed(3)),
        round: r.round,
        attempt: r.attempt,
        restaurant_name: r.restaurantName,
        pickup: { lat: r.restLat, lng: r.restLng },
        dropoff: {
          lat: r.deliveryLat,
          lng: r.deliveryLng,
          address: r.deliveryAddress ?? null,
        },
        delivery_distance_km: deliveryRoadKm,
        estimated_duration_seconds: estimatedDurationSec,
        is_batched: Boolean(r.reason?.startsWith('BATCH_CANDIDATE:')),
        order_total: minorToMajor(r.totalMinor),
        currency: r.currency,
        note: r.note ?? null,
      };
    }),
  };
}

/**
 * Pause or resume new offer dispatch for a rider (break mode).
 * Does NOT interrupt live GPS pings, SSE tracking, or existing active deliveries.
 */
export async function setRiderAvailability(params: {
  claims: AuthClaims;
  riderId: string;
  acceptingOffers: boolean;
}) {
  assertRiderOwnership(params.claims, params.riderId);
  const db = getDb();
  const env = getEnv();

  const [updated] = await db
    .update(riders)
    .set({ acceptingOffers: params.acceptingOffers })
    .where(eq(riders.id, params.riderId))
    .returning({
      id: riders.id,
      acceptingOffers: riders.acceptingOffers,
      capacity: riders.capacity,
      activeCount: riders.activeCount,
      reservedCount: riders.reservedCount,
    });

  if (!updated) {
    throw Errors.notFound('RIDER_NOT_FOUND', `Rider ${params.riderId} not found`);
  }

  let wokenOrders = 0;
  if (
    params.acceptingOffers &&
    updated.activeCount + updated.reservedCount < updated.capacity
  ) {
    try {
      const hb = await getRiderHeartbeatStatus(params.riderId, env.RIDER_OFFLINE_SECONDS);
      if (hb.isOnline && hb.lat !== null && hb.lng !== null) {
        const zoneLat = (Math.round(hb.lat * 100) / 100).toFixed(2);
        const zoneLng = (Math.round(hb.lng * 100) / 100).toFixed(2);
        wokenOrders = await wakeNearbyWaitingOrders(`z_${zoneLat}_${zoneLng}`, params.riderId);
      }
    } catch {
      // Non-fatal: reconciler will pick up waiting orders automatically.
    }
  }

  return {
    rider_id: updated.id,
    accepting_offers: updated.acceptingOffers,
    woken_orders: wokenOrders,
  };
}

/**
 * Completed/cancelled delivery history strictly scoped to the authenticated rider (or admin).
 */
export async function getRiderHistory(params: {
  claims: AuthClaims;
  riderId: string;
  filter: 'all' | 'delivered' | 'batched' | 'cancelled';
  search?: string;
  limit: number;
}) {
  assertRiderOwnership(params.claims, params.riderId);
  const db = getDb();
  const env = getEnv();

  const [exists] = await db
    .select({ id: riders.id })
    .from(riders)
    .where(eq(riders.id, params.riderId))
    .limit(1);
  if (!exists) {
    throw Errors.notFound('RIDER_NOT_FOUND', `Rider ${params.riderId} not found`);
  }

  const rows = await db
    .select({
      orderId: orders.id,
      status: orders.status,
      totalMinor: orders.totalMinor,
      currency: orders.currency,
      batchId: orders.batchId,
      restaurantName: restaurants.name,
      restLat: restaurants.lat,
      restLng: restaurants.lng,
      deliveryLat: orders.deliveryLat,
      deliveryLng: orders.deliveryLng,
      deliveryAddress: orders.deliveryAddress,
      pickedUpAt: orders.pickedUpAt,
      deliveredAt: orders.deliveredAt,
      cancelledAt: orders.cancelledAt,
      placedAt: orders.placedAt,
    })
    .from(assignments)
    .innerJoin(orders, eq(assignments.orderId, orders.id))
    .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
    .where(
      and(
        eq(assignments.riderId, params.riderId),
        inArray(orders.status, ['DELIVERED', 'CANCELLED']),
      ),
    )
    .orderBy(desc(orders.updatedAt))
    .limit(200);

  let completedCount = 0;
  let batchedCount = 0;
  let cancelledCount = 0;
  const tripDurations: number[] = [];

  const allItems = rows.map((r) => {
    const durationSec =
      r.pickedUpAt && r.deliveredAt
        ? Math.max(0, Math.round((r.deliveredAt.getTime() - r.pickedUpAt.getTime()) / 1000))
        : null;
    if (r.status === 'DELIVERED') {
      completedCount += 1;
      if (durationSec !== null) tripDurations.push(durationSec);
    } else if (r.status === 'CANCELLED') {
      cancelledCount += 1;
    }
    if (r.batchId) batchedCount += 1;
    const distanceKm = Number(
      (haversineKm(r.restLat, r.restLng, r.deliveryLat, r.deliveryLng) * env.ETA_ROAD_FACTOR).toFixed(2),
    );
    return {
      id: r.orderId,
      status: r.status,
      restaurant_name: r.restaurantName,
      total: minorToMajor(r.totalMinor),
      currency: r.currency,
      batch_id: r.batchId ?? null,
      is_batched: Boolean(r.batchId),
      distance_km: distanceKm,
      delivery_address: r.deliveryAddress ?? null,
      picked_up_at: r.pickedUpAt?.toISOString() ?? null,
      delivered_at: r.deliveredAt?.toISOString() ?? null,
      cancelled_at: r.cancelledAt?.toISOString() ?? null,
      duration_seconds: durationSec,
    };
  });

  const q = params.search?.trim().toLowerCase() ?? '';
  const filtered = allItems
    .filter((item) => {
      if (params.filter === 'delivered' && item.status !== 'DELIVERED') return false;
      if (params.filter === 'cancelled' && item.status !== 'CANCELLED') return false;
      if (params.filter === 'batched' && !item.is_batched) return false;
      if (!q) return true;
      return (
        item.id.toLowerCase().includes(q) ||
        item.restaurant_name.toLowerCase().includes(q) ||
        (item.delivery_address ?? '').toLowerCase().includes(q)
      );
    })
    .slice(0, params.limit);

  const avgTripSec =
    tripDurations.length > 0
      ? Math.round(tripDurations.reduce((a, b) => a + b, 0) / tripDurations.length)
      : null;

  return {
    items: filtered,
    stats: {
      completed_count: completedCount,
      batched_count: batchedCount,
      cancelled_count: cancelledCount,
      avg_delivery_seconds: avgTripSec,
    },
  };
}

export interface RankableRiderCandidate {
  riderId: string;
  distanceKm: number;
  freeSlots: number;
}

/**
 * Mandatory M4 closest-eligible-rider ranking.
 * Always orders eligible riders strictly by ascending distance from the restaurant
 * pickup location (at Valkey GEOSEARCH WITHDIST precision).
 *
 * Secondary ranking (surge free-capacity balance, then deterministic riderId order)
 * applies ONLY when two eligible candidates have genuinely equal distances — a
 * strictly farther eligible rider is never promoted ahead of a nearer one.
 */
export function rankEligibleCandidates<T extends RankableRiderCandidate>(
  candidates: readonly T[],
  enableSurge: boolean,
): T[] {
  return [...candidates].sort((a, b) => {
    if (a.distanceKm !== b.distanceKm) {
      return a.distanceKm - b.distanceKm;
    }
    if (enableSurge && b.freeSlots !== a.freeSlots) {
      return b.freeSlots - a.freeSlots;
    }
    return a.riderId.localeCompare(b.riderId);
  });
}

/**
 * Core asynchronous dispatch step (invoked by pg-boss worker, NEVER inside HTTP request).
 * Uses Valkey GEOSEARCH for candidate discovery and PostgreSQL strict row-locking
 * (orders -> riders) + partial unique indexes for authoritative offer creation.
 */
export async function dispatchOrder(orderId: string): Promise<DispatchOutcome> {
  const env = getEnv();
  const db = getDb();
  const queue = getDispatchQueue();
  const radii = env.DISPATCH_RADII_KM;
  const backoffs = env.DISPATCH_BACKOFF_SECONDS;

  // Single joined query for order + restaurant + dropoff coords (replaces 3 separate SELECTs).
  const [initial] = await db
    .select({
      id: orders.id,
      status: orders.status,
      dispatchStatus: orders.dispatchStatus,
      dispatchRound: orders.dispatchRound,
      dispatchAttempt: orders.dispatchAttempt,
      readyAt: orders.readyAt,
      restaurantId: orders.restaurantId,
      deliveryLat: orders.deliveryLat,
      deliveryLng: orders.deliveryLng,
      restLat: restaurants.lat,
      restLng: restaurants.lng,
      zoneId: restaurants.zoneId,
    })
    .from(orders)
    .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
    .where(eq(orders.id, orderId))
    .limit(1);

  if (!initial) return { outcome: 'NOOP', reason: 'ORDER_NOT_FOUND' };
  if (initial.status !== 'READY') return { outcome: 'NOOP', reason: `STATUS_${initial.status}` };
  if (initial.dispatchStatus !== 'WAITING') {
    return { outcome: 'NOOP', reason: `DISPATCH_${initial.dispatchStatus}` };
  }

  const restaurant = {
    id: initial.restaurantId,
    lat: initial.restLat,
    lng: initial.restLng,
    zoneId: initial.zoneId,
  };
  const candOrderCoords = {
    deliveryLat: initial.deliveryLat,
    deliveryLng: initial.deliveryLng,
  };

  // B2 Surge: read cached zone surge multiplier from Valkey (refreshed every 15s by reconciler).
  // Eliminates 3 PG queries + full GEOSEARCH from every dispatch attempt.
  let currentSurgeMultiplier = 1.0;
  if (env.ENABLE_SURGE) {
    try {
      const cachedMult = await getRedis().hget(RedisKeys.surgeZone(restaurant.zoneId), 'surge_multiplier');
      const parsed = cachedMult !== null ? Number(cachedMult) : NaN;
      if (Number.isFinite(parsed) && parsed >= 1.0 && parsed <= 2.0) {
        currentSurgeMultiplier = parsed;
      }
    } catch {
      currentSurgeMultiplier = 1.0;
    }
  }

  const currentRound = Math.max(1, initial.dispatchRound);
  const radiusIndex = (currentRound - 1) % radii.length;
  const radiusKm = radii[radiusIndex]!;
  const cycleStartRound = Math.floor((currentRound - 1) / radii.length) * radii.length + 1;

  // Exclude riders already tried in the current radius-expansion cycle.
  const priorOffers = await db
    .select({ riderId: dispatchOffers.riderId })
    .from(dispatchOffers)
    .where(
      and(
        eq(dispatchOffers.orderId, orderId),
        gte(dispatchOffers.round, cycleStartRound),
        inArray(dispatchOffers.state, ['EXPIRED', 'DECLINED', 'CANCELLED']),
      ),
    );
  const excludedSet = new Set(priorOffers.map((o) => o.riderId));

  // Discover fresh online riders from Valkey sorted strictly by ascending distance.
  const nearby = await searchFreshNearbyRiders({
    lat: restaurant.lat,
    lng: restaurant.lng,
    radiusKm,
    offlineSeconds: env.RIDER_OFFLINE_SECONDS,
  });

  const filteredIds = nearby
    .filter((c) => !excludedSet.has(c.riderId))
    .map((c) => c.riderId);

  let skippedCapacityCount = 0;
  let skippedPausedCount = 0;
  let skippedBatchIncompatibleCount = 0;

  if (filteredIds.length > 0) {
    // Authoritative capacity pre-filter from PostgreSQL (re-checked under lock before commit).
    const capRows = await db
      .select({
        id: riders.id,
        capacity: riders.capacity,
        activeCount: riders.activeCount,
        reservedCount: riders.reservedCount,
        acceptingOffers: riders.acceptingOffers,
      })
      .from(riders)
      .where(inArray(riders.id, filteredIds));
    const capMap = new Map<string, (typeof capRows)[number]>();
    for (const r of capRows) {
      if (!r.acceptingOffers) {
        skippedPausedCount += 1;
      } else if (r.activeCount + r.reservedCount >= r.capacity) {
        skippedCapacityCount += 1;
      } else {
        capMap.set(r.id, r);
      }
    }

    const orderedEligible = rankEligibleCandidates(
      nearby
        .filter((c) => capMap.has(c.riderId))
        .map((c) => {
          const cap = capMap.get(c.riderId)!;
          return {
            ...c,
            freeSlots: cap.capacity - cap.activeCount - cap.reservedCount,
            activeCount: cap.activeCount,
            reservedCount: cap.reservedCount,
            capacity: cap.capacity,
          };
        }),
      env.ENABLE_SURGE,
    );

    // Preload active orders AND live pending offers for all eligible riders with activeCount + reservedCount >= 1
    // (fixes BUG-001 where activeCount===0 && reservedCount>=1 skipped batch compatibility!).
    type HeldOrderRow = {
      riderId: string;
      orderId: string;
      status: typeof orders.$inferSelect.status;
      deliveryLat: number;
      deliveryLng: number;
      restLat: number;
      restLng: number;
      kind: 'ACTIVE' | 'PENDING_OFFER';
    };
    const heldOrdersByRider = new Map<string, HeldOrderRow[]>();
    const addHeldOrder = (row: HeldOrderRow) => {
      const list = heldOrdersByRider.get(row.riderId) ?? [];
      if (!list.some((x) => x.orderId === row.orderId)) {
        list.push(row);
        heldOrdersByRider.set(row.riderId, list);
      }
    };
    if (env.ENABLE_BATCHING) {
      const busyRiderIds = orderedEligible
        .filter((c) => c.activeCount + c.reservedCount >= 1 && c.capacity >= 2)
        .map((c) => c.riderId);
      if (busyRiderIds.length > 0) {
        const [activeRows, pendingRows] = await Promise.all([
          db
            .select({
              riderId: assignments.riderId,
              orderId: orders.id,
              status: orders.status,
              deliveryLat: orders.deliveryLat,
              deliveryLng: orders.deliveryLng,
              restLat: restaurants.lat,
              restLng: restaurants.lng,
            })
            .from(assignments)
            .innerJoin(orders, eq(assignments.orderId, orders.id))
            .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
            .where(
              and(
                inArray(assignments.riderId, busyRiderIds),
                eq(assignments.state, 'ACTIVE'),
              ),
            ),
          db
            .select({
              riderId: dispatchOffers.riderId,
              orderId: orders.id,
              status: orders.status,
              deliveryLat: orders.deliveryLat,
              deliveryLng: orders.deliveryLng,
              restLat: restaurants.lat,
              restLng: restaurants.lng,
            })
            .from(dispatchOffers)
            .innerJoin(orders, eq(dispatchOffers.orderId, orders.id))
            .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
            .where(
              and(
                inArray(dispatchOffers.riderId, busyRiderIds),
                eq(dispatchOffers.state, 'PENDING'),
                gt(dispatchOffers.expiresAt, sql`clock_timestamp()`),
              ),
            ),
        ]);
        for (const row of activeRows) addHeldOrder({ ...row, kind: 'ACTIVE' });
        for (const row of pendingRows) addHeldOrder({ ...row, kind: 'PENDING_OFFER' });
      }
    }

    for (const candidate of orderedEligible) {
      // B1 Route-aware 2-order batching pre-filter when rider already holds ANY active order or pending offer.
      let batchCandidateOrderId: string | null = null;
      let batchPreviewDetour: number | null = null;
      if (env.ENABLE_BATCHING && candidate.activeCount + candidate.reservedCount >= 1 && candidate.capacity >= 2) {
        const heldList = heldOrdersByRider.get(candidate.riderId) ?? [];
        if (heldList.length === 0) continue;

        let incompatible = false;
        for (const existingOrd of heldList) {
          const evalRes = evaluateTwoOrderBatch({
            riderPos: { lat: candidate.lat, lng: candidate.lng },
            existingOrder: {
              orderId: existingOrd.orderId,
              status: existingOrd.status,
              pickup: { lat: existingOrd.restLat, lng: existingOrd.restLng },
              dropoff: { lat: existingOrd.deliveryLat, lng: existingOrd.deliveryLng },
            },
            candidateOrder: {
              orderId,
              status: 'READY',
              pickup: { lat: restaurant.lat, lng: restaurant.lng },
              dropoff: { lat: candOrderCoords.deliveryLat, lng: candOrderCoords.deliveryLng },
            },
          });
          if (!evalRes.compatible) {
            incompatible = true;
            break;
          }
          if (!batchCandidateOrderId || existingOrd.kind === 'ACTIVE') {
            batchCandidateOrderId = existingOrd.orderId;
            batchPreviewDetour = evalRes.detourRatio;
          }
        }
        if (incompatible) {
          skippedBatchIncompatibleCount += 1;
          continue;
        }
      }
      const attemptResult = await withDeadlockRetry(() =>
        db.transaction(async (tx) => {
          // Global lock order step 1: orders (single FOR UPDATE returning full row)
          const [order] = await tx
            .select()
            .from(orders)
            .where(eq(orders.id, orderId))
            .for('update');

          if (!order || order.status !== 'READY' || order.dispatchStatus !== 'WAITING') {
            return { kind: 'order_unavailable' as const, reason: order?.dispatchStatus ?? 'MISSING' };
          }

          // Single round-trip guard against competing pending offer or active assignment.
          const conflictRes = await tx.execute(sql`
            SELECT
              EXISTS (SELECT 1 FROM dispatch_offers WHERE order_id = ${orderId} AND state = 'PENDING') AS has_pending,
              EXISTS (SELECT 1 FROM assignments WHERE order_id = ${orderId} AND state = 'ACTIVE') AS has_active
          `);
          const conflictRow = conflictRes.rows[0] as { has_pending: boolean; has_active: boolean };
          if (conflictRow.has_pending) {
            return { kind: 'order_unavailable' as const, reason: 'PENDING_OFFER_EXISTS' };
          }
          if (conflictRow.has_active) {
            return { kind: 'order_unavailable' as const, reason: 'ACTIVE_ASSIGNMENT_EXISTS' };
          }

          // Global lock order step 2: riders (single FOR UPDATE returning full row)
          const [rider] = await tx
            .select()
            .from(riders)
            .where(eq(riders.id, candidate.riderId))
            .for('update');

          if (!rider || !rider.acceptingOffers || rider.activeCount + rider.reservedCount >= rider.capacity) {
            return { kind: 'rider_full' as const };
          }

          const clockRes = await tx.execute(sql`
            SELECT
              clock_timestamp() AS now_ts,
              clock_timestamp() + make_interval(secs => ${env.OFFER_TTL_SECONDS}) AS exp_ts
          `);
          const clockRow = clockRes.rows[0] as { now_ts: unknown; exp_ts: unknown };
          const now = new Date(String(clockRow.now_ts));
          const expiresAt = new Date(String(clockRow.exp_ts));
          const nextAttempt = order.dispatchAttempt + 1;

          // Transactional BUG-001 guard: re-check ALL active assignments and unexpired pending offers
          // held by this rider UNDER the rider FOR UPDATE lock so concurrent workers can never bypass
          // route compatibility even when both saw activeCount=0, reservedCount=0 before the lock!
          let lockedBatchCandidateOrderId = batchCandidateOrderId;
          let lockedBatchDetour = batchPreviewDetour;
          if (env.ENABLE_BATCHING && rider.capacity >= 2 && rider.activeCount + rider.reservedCount >= 1) {
            const [lockedActives, lockedPendings] = await Promise.all([
              tx
                .select({
                  orderId: orders.id,
                  status: orders.status,
                  deliveryLat: orders.deliveryLat,
                  deliveryLng: orders.deliveryLng,
                  restLat: restaurants.lat,
                  restLng: restaurants.lng,
                })
                .from(assignments)
                .innerJoin(orders, eq(assignments.orderId, orders.id))
                .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
                .where(and(eq(assignments.riderId, rider.id), eq(assignments.state, 'ACTIVE'))),
              tx
                .select({
                  orderId: orders.id,
                  status: orders.status,
                  deliveryLat: orders.deliveryLat,
                  deliveryLng: orders.deliveryLng,
                  restLat: restaurants.lat,
                  restLng: restaurants.lng,
                })
                .from(dispatchOffers)
                .innerJoin(orders, eq(dispatchOffers.orderId, orders.id))
                .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
                .where(
                  and(
                    eq(dispatchOffers.riderId, rider.id),
                    eq(dispatchOffers.state, 'PENDING'),
                    gt(dispatchOffers.expiresAt, now),
                  ),
                ),
            ]);
            const seenIds = new Set<string>();
            const heldInTx = [...lockedActives, ...lockedPendings].filter((h) => {
              if (h.orderId === orderId || seenIds.has(h.orderId)) return false;
              seenIds.add(h.orderId);
              return true;
            });
            for (const h of heldInTx) {
              const evalTx = evaluateTwoOrderBatch({
                riderPos: { lat: candidate.lat, lng: candidate.lng },
                existingOrder: {
                  orderId: h.orderId,
                  status: h.status,
                  pickup: { lat: h.restLat, lng: h.restLng },
                  dropoff: { lat: h.deliveryLat, lng: h.deliveryLng },
                },
                candidateOrder: {
                  orderId,
                  status: 'READY',
                  pickup: { lat: restaurant.lat, lng: restaurant.lng },
                  dropoff: { lat: candOrderCoords.deliveryLat, lng: candOrderCoords.deliveryLng },
                },
              });
              if (!evalTx.compatible) {
                return { kind: 'batch_incompatible' as const };
              }
              lockedBatchCandidateOrderId = h.orderId;
              lockedBatchDetour = evalTx.detourRatio;
            }
          }

          const [offer] = await tx
            .insert(dispatchOffers)
            .values({
              orderId,
              riderId: candidate.riderId,
              state: 'PENDING',
              round: currentRound,
              attempt: nextAttempt,
              distanceKm: candidate.distanceKm,
              score: candidate.distanceKm,
              reason: lockedBatchCandidateOrderId ? `BATCH_CANDIDATE:${lockedBatchCandidateOrderId}` : null,
              offeredAt: now,
              expiresAt,
            })
            .returning();

          if (!offer) {
            throw new Error('Failed to insert dispatch offer');
          }

          const reservedRows = await tx
            .update(riders)
            .set({ reservedCount: sql`${riders.reservedCount} + 1` })
            .where(
              and(
                eq(riders.id, candidate.riderId),
                sql`${riders.activeCount} + ${riders.reservedCount} < ${riders.capacity}`,
              ),
            )
            .returning({ id: riders.id });
          if (reservedRows.length === 0) {
            throw new Error('Failed to atomically reserve rider capacity slot');
          }

          await tx
            .update(orders)
            .set({
              dispatchStatus: 'OFFERED',
              dispatchAttempt: nextAttempt,
              surgeMultiplier: currentSurgeMultiplier,
              lastDispatchReason: null,
              updatedAt: now,
            })
            .where(eq(orders.id, orderId));

          await tx.insert(orderEvents).values({
            orderId,
            eventType: 'OFFER_CREATED',
            fromStatus: 'READY',
            toStatus: 'READY',
            actorRole: 'system',
            orderVersion: order.version,
            metadataJson: {
              offer_id: offer.id,
              rider_id: candidate.riderId,
              distance_km: Number(candidate.distanceKm.toFixed(3)),
              radius_km: radiusKm,
              round: currentRound,
              attempt: nextAttempt,
              surge_multiplier: currentSurgeMultiplier,
              reason_code: lockedBatchCandidateOrderId
                ? 'CLOSEST_BATCH_COMPATIBLE_RIDER'
                : 'CLOSEST_ELIGIBLE_RIDER',
              candidates_checked: filteredIds.length,
              skipped_capacity: skippedCapacityCount,
              skipped_paused: skippedPausedCount,
              skipped_batch_incompatible: skippedBatchIncompatibleCount,
              ...(lockedBatchCandidateOrderId
                ? { batch_candidate_order_id: lockedBatchCandidateOrderId, batch_detour_ratio: lockedBatchDetour }
                : {}),
              expires_at: expiresAt.toISOString(),
            },
          });

          // Atomic delayed timeout job in the same transaction as the offer.
          await queue.enqueueOfferExpire(
            { offerId: offer.id },
            {
              tx,
              startAfter: expiresAt,
              singletonKey: `expire:${offer.id}`,
            },
          );

          return {
            kind: 'offered' as const,
            offerId: offer.id,
            expiresAt: expiresAt.toISOString(),
          };
        }),
      );

      if (attemptResult.kind === 'order_unavailable') {
        return { outcome: 'NOOP', reason: attemptResult.reason };
      }
      if (attemptResult.kind === 'batch_incompatible') {
        skippedBatchIncompatibleCount += 1;
        continue;
      }
      if (attemptResult.kind === 'rider_full') {
        // Another order grabbed the rider's last slot under concurrency — try next candidate!
        continue;
      }

      // Publish live notifications AFTER commit.
      await Promise.all([
        publishJson(RedisChannels.rider(candidate.riderId), {
          type: 'offer',
          offer_id: attemptResult.offerId,
          order_id: orderId,
          distance_km: Number(candidate.distanceKm.toFixed(3)),
          expires_at: attemptResult.expiresAt,
        }),
        publishJson(RedisChannels.order(orderId), {
          type: 'dispatch',
          order_id: orderId,
          dispatch_status: 'OFFERED',
          offer_id: attemptResult.offerId,
          rider_id: candidate.riderId,
          distance_km: Number(candidate.distanceKm.toFixed(3)),
          expires_at: attemptResult.expiresAt,
        }),
      ]);

      return {
        outcome: 'OFFERED',
        offerId: attemptResult.offerId,
        riderId: candidate.riderId,
        distanceKm: candidate.distanceKm,
        round: currentRound,
      };
    }
  }

  // No eligible rider succeeded in this round -> check max radius fast-path so stranded areas
  // jump straight to backoff instead of burning 4 separate DB transactions per retry cycle.
  const maxRadiusKm = radii[radii.length - 1]!;
  let skipToBackoff = false;
  if (radiusIndex < radii.length - 1 && nearby.length === 0) {
    try {
      const anyInMax = await searchFreshNearbyRiders({
        lat: restaurant.lat,
        lng: restaurant.lng,
        radiusKm: maxRadiusKm,
        offlineSeconds: env.RIDER_OFFLINE_SECONDS,
      });
      if (anyInMax.length === 0) {
        skipToBackoff = true;
      }
    } catch {
      skipToBackoff = false;
    }
  }

  const isEndOfCycle = radiusIndex === radii.length - 1 || skipToBackoff;
  const nextRound = currentRound + 1;
  const cycleNumber = Math.floor((currentRound - 1) / radii.length);

  const waitReasonCode =
    skippedBatchIncompatibleCount > 0 && skippedCapacityCount === 0 && skippedPausedCount === 0
      ? 'BATCH_ROUTE_INCOMPATIBLE'
      : skippedCapacityCount > 0 && skippedPausedCount === 0
        ? 'ALL_RIDERS_CAPACITY_EXHAUSTED'
        : skippedPausedCount > 0 && skippedCapacityCount === 0
          ? 'ALL_RIDERS_PAUSED'
          : `NO_RIDER_IN_${radiusKm}KM`;

  if (!isEndOfCycle) {
    const nextRadiusKm = radii[radiusIndex + 1]!;
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`);
      const [ord] = await tx
        .select({ status: orders.status, dispatchStatus: orders.dispatchStatus, dispatchRound: orders.dispatchRound })
        .from(orders)
        .where(eq(orders.id, orderId))
        .limit(1);
      if (!ord || ord.status !== 'READY' || ord.dispatchStatus !== 'WAITING') return;
      if (ord.dispatchRound !== currentRound) return;

      await tx
        .update(orders)
        .set({
          dispatchRound: nextRound,
          lastDispatchReason: waitReasonCode,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(orders.id, orderId));

      const waitSec = initial.readyAt ? Math.max(0, (Date.now() - initial.readyAt.getTime()) / 1000) : 0;
      const expandPriority = computeDispatchJobPriority({
        basePriority: DISPATCH_PRIORITY.FRESH,
        surgeMultiplier: currentSurgeMultiplier,
        waitSeconds: waitSec,
        enableSurge: env.ENABLE_SURGE,
      });
      await queue.enqueueDispatchOrder(
        { orderId, round: nextRound },
        { tx, priority: expandPriority, singletonKey: `dispatch:${orderId}:r${nextRound}` },
      );
    });

    return { outcome: 'EXPANDED_RADIUS', nextRound, nextRadiusKm };
  }

  // Stop infinite background retry loops for ancient unmatched orders (>30 min since READY).
  // Order remains READY/WAITING honestly and can still be manually re-dispatched via admin /reassign.
  if (initial.readyAt && Date.now() - initial.readyAt.getTime() > 30 * 60_000) {
    await db
      .update(orders)
      .set({
        lastDispatchReason: 'NO_AVAILABLE_RIDER',
        updatedAt: sql`clock_timestamp()`,
      })
      .where(and(eq(orders.id, orderId), eq(orders.status, 'READY'), eq(orders.dispatchStatus, 'WAITING')));
    return { outcome: 'NOOP', reason: 'MAX_AUTO_WAIT_EXCEEDED' };
  }

  // Exponential backoff capped at 120s for repeated empty-supply cycles (instant wake-up still fires
  // immediately when a rider reconnects or frees capacity in the same geographic area).
  const baseDelay = backoffs[Math.min(cycleNumber, backoffs.length - 1)]!;
  const delaySeconds = Math.min(120, cycleNumber >= backoffs.length ? Math.max(baseDelay * 2, 60) : baseDelay);
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`);
    const [ord] = await tx
      .select({ status: orders.status, dispatchStatus: orders.dispatchStatus, dispatchRound: orders.dispatchRound })
      .from(orders)
      .where(eq(orders.id, orderId))
      .limit(1);
    if (!ord || ord.status !== 'READY' || ord.dispatchStatus !== 'WAITING') return;
    if (ord.dispatchRound !== currentRound) return;

    await tx
      .update(orders)
      .set({
        dispatchRound: nextRound,
        lastDispatchReason:
          waitReasonCode.startsWith('NO_RIDER_IN_') ? 'NO_AVAILABLE_RIDER' : waitReasonCode,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(orders.id, orderId));

    const waitSec = initial.readyAt ? Math.max(0, (Date.now() - initial.readyAt.getTime()) / 1000) : 0;
    const retryPriority = computeDispatchJobPriority({
      basePriority: DISPATCH_PRIORITY.RETRY,
      surgeMultiplier: currentSurgeMultiplier,
      waitSeconds: waitSec,
      enableSurge: env.ENABLE_SURGE,
    });
    await queue.enqueueDispatchOrder(
      { orderId, round: nextRound },
      {
        tx,
        priority: retryPriority,
        startAfterSeconds: delaySeconds,
        singletonKey: `dispatch:${orderId}:r${nextRound}`,
      },
    );
  });

  return { outcome: 'WAITING_BACKOFF', nextRound, delaySeconds };
}

/**
 * Authoritative offer acceptance.
 * Enforces strict global lock order (orders -> riders -> dispatch_offers),
 * post-lock clock_timestamp() deadline check, inline atomic expiration + re-dispatch
 * on late acceptance (committed BEFORE returning 409 OFFER_EXPIRED!).
 */
export async function acceptOffer(params: {
  claims: AuthClaims;
  riderId: string;
  offerId: string;
}) {
  const { claims, riderId, offerId } = params;
  assertRiderOwnership(claims, riderId);

  const env = getEnv();
  const db = getDb();
  const queue = getDispatchQueue();

  // Immutable foreign-key pre-read (orderId and riderId never change after INSERT).
  const [offerRef] = await db
    .select({
      id: dispatchOffers.id,
      orderId: dispatchOffers.orderId,
      riderId: dispatchOffers.riderId,
      reason: dispatchOffers.reason,
    })
    .from(dispatchOffers)
    .where(eq(dispatchOffers.id, offerId))
    .limit(1);

  if (!offerRef) {
    throw Errors.notFound('OFFER_NOT_FOUND', `Offer ${offerId} not found`);
  }
  if (offerRef.riderId !== riderId) {
    throw Errors.forbidden(
      'FORBIDDEN_OFFER_ACCESS',
      'This offer does not belong to the specified rider',
    );
  }

  const batchPartnerOrderId =
    env.ENABLE_BATCHING && offerRef.reason?.startsWith('BATCH_CANDIDATE:')
      ? offerRef.reason.slice('BATCH_CANDIDATE:'.length)
      : null;

  // Always pre-collect any active assignment order IDs held by this rider when batching is enabled
  // so acceptOffer revalidates route compatibility & creates the batch row EVEN in reversed-order acceptance
  // (where offer #1 originally had reason=null and offer #2 was accepted first!).
  const extraOrderIds = new Set<string>();
  if (batchPartnerOrderId) extraOrderIds.add(batchPartnerOrderId);
  if (env.ENABLE_BATCHING) {
    const activePartnerRefs = await db
      .select({ orderId: assignments.orderId })
      .from(assignments)
      .where(and(eq(assignments.riderId, riderId), eq(assignments.state, 'ACTIVE')));
    for (const row of activePartnerRefs) {
      if (row.orderId !== offerRef.orderId) extraOrderIds.add(row.orderId);
    }
  }

  // Check Valkey freshness & latest coordinates outside the DB lock so network I/O never holds row locks.
  let riderIsFresh = true;
  let riderPosForBatch: { lat: number; lng: number } | null = null;
  if (env.REQUIRE_FRESH_ON_ACCEPT || extraOrderIds.size > 0 || env.ENABLE_BATCHING) {
    try {
      const hb = await getRiderHeartbeatStatus(riderId, env.RIDER_OFFLINE_SECONDS);
      riderIsFresh = hb.isOnline;
      if (hb.lat !== null && hb.lng !== null) {
        riderPosForBatch = { lat: hb.lat, lng: hb.lng };
      }
    } catch (err) {
      logger.warn({ err, riderId }, 'Could not verify rider heartbeat in Valkey during accept');
      throw Errors.serviceUnavailable(
        'LOCATION_STORE_UNAVAILABLE',
        'Location store is temporarily unavailable; please retry accepting this offer',
      );
    }
  }

  let txResult: any = null;
  for (let lockAttempt = 0; lockAttempt < 4; lockAttempt++) {
    const orderIdsToLock = Array.from(new Set([offerRef.orderId, ...extraOrderIds])).sort();
    txResult = await withDeadlockRetry(() =>
      db.transaction(async (tx) => {
        // Strict global lock order: orders (sorted ID ASC!) -> riders -> dispatch_offers -> assignments
        const lockedOrders = await tx
          .select()
          .from(orders)
          .where(inArray(orders.id, orderIdsToLock))
          .orderBy(asc(orders.id))
          .for('update');
      const [rider] = await tx
        .select()
        .from(riders)
        .where(eq(riders.id, offerRef.riderId))
        .for('update');
      const [offer] = await tx
        .select()
        .from(dispatchOffers)
        .where(eq(dispatchOffers.id, offerRef.id))
        .for('update');

      const order = lockedOrders.find((o) => o.id === offerRef.orderId);

      if (!order || !rider || !offer) {
        return { kind: 'error' as const, error: Errors.notFound('OFFER_NOT_FOUND', 'Offer context missing') };
      }

      if (offer.state !== 'PENDING') {
        const codeMap: Record<string, string> = {
          ACCEPTED: 'OFFER_ALREADY_ACCEPTED',
          EXPIRED: 'OFFER_EXPIRED',
          DECLINED: 'OFFER_DECLINED',
          CANCELLED: 'OFFER_CANCELLED',
        };
        return {
          kind: 'error' as const,
          error: Errors.conflict(
            codeMap[offer.state] ?? 'OFFER_NOT_PENDING',
            `Offer cannot be accepted because its state is ${offer.state}`,
            { offer_state: offer.state },
          ),
        };
      }

      // Authoritative database wall clock evaluated AFTER lock acquisition!
      const nowRes = await tx.execute(sql`SELECT clock_timestamp() AS ts`);
      const now = new Date(String((nowRes.rows[0] as { ts: unknown }).ts));

      // Case A: Expired -> inline expire, release reservation, enqueue next, COMMIT, then return 409.
      if (now.getTime() >= offer.expiresAt.getTime()) {
        await tx
          .update(dispatchOffers)
          .set({ state: 'EXPIRED', respondedAt: now, reason: 'ACCEPTANCE_TIMEOUT' })
          .where(eq(dispatchOffers.id, offer.id));

        await tx
          .update(riders)
          .set({ reservedCount: sql`${riders.reservedCount} - 1` })
          .where(and(eq(riders.id, rider.id), sql`${riders.reservedCount} >= 1`));

        let redispatched = false;
        if (order.status === 'READY' && order.dispatchStatus === 'OFFERED') {
          await tx
            .update(orders)
            .set({
              dispatchStatus: 'WAITING',
              lastDispatchReason: 'RIDER_ACCEPTANCE_TIMEOUT',
              updatedAt: now,
            })
            .where(eq(orders.id, order.id));

          await queue.enqueueDispatchOrder(
            { orderId: order.id, round: order.dispatchRound },
            { tx, priority: DISPATCH_PRIORITY.FRESH, singletonKey: `dispatch:${order.id}:after:${offer.id}` },
          );
          redispatched = true;
        }

        await tx.insert(orderEvents).values({
          orderId: order.id,
          eventType: 'OFFER_EXPIRED',
          fromStatus: order.status,
          toStatus: order.status,
          actorId: claims.actorId,
          actorRole: claims.role,
          orderVersion: order.version,
          metadataJson: {
            offer_id: offer.id,
            rider_id: rider.id,
            expired_inline_on_accept: true,
            redispatched,
          },
        });

        return {
          kind: 'expired_inline' as const,
          orderId: order.id,
          riderId: rider.id,
          expiresAt: offer.expiresAt.toISOString(),
        };
      }

      // Case B: Order no longer READY -> cancel stale offer & release slot cleanly.
      if (order.status !== 'READY' || order.dispatchStatus !== 'OFFERED') {
        await tx
          .update(dispatchOffers)
          .set({ state: 'CANCELLED', respondedAt: now, reason: 'ORDER_NOT_READY' })
          .where(eq(dispatchOffers.id, offer.id));

        await tx
          .update(riders)
          .set({ reservedCount: sql`${riders.reservedCount} - 1` })
          .where(and(eq(riders.id, rider.id), sql`${riders.reservedCount} >= 1`));

        return {
          kind: 'error_committed' as const,
          error: Errors.conflict(
            'INVALID_ORDER_STATE',
            `Order is no longer available for acceptance (status=${order.status})`,
            { order_status: order.status, dispatch_status: order.dispatchStatus },
          ),
        };
      }

      // Case C: Rider went offline (>60s silent) while holding offer.
      if (env.REQUIRE_FRESH_ON_ACCEPT && !riderIsFresh) {
        await tx
          .update(dispatchOffers)
          .set({ state: 'CANCELLED', respondedAt: now, reason: 'RIDER_OFFLINE' })
          .where(eq(dispatchOffers.id, offer.id));

        await tx
          .update(riders)
          .set({ reservedCount: sql`${riders.reservedCount} - 1` })
          .where(and(eq(riders.id, rider.id), sql`${riders.reservedCount} >= 1`));

        await tx
          .update(orders)
          .set({
            dispatchStatus: 'WAITING',
            lastDispatchReason: 'RIDER_OFFLINE',
            updatedAt: now,
          })
          .where(eq(orders.id, order.id));

        await queue.enqueueDispatchOrder(
          { orderId: order.id, round: order.dispatchRound },
          { tx, priority: DISPATCH_PRIORITY.FRESH, singletonKey: `dispatch:${order.id}:offline:${offer.id}` },
        );

        await tx.insert(orderEvents).values({
          orderId: order.id,
          eventType: 'OFFER_CANCELLED',
          fromStatus: order.status,
          toStatus: order.status,
          actorId: claims.actorId,
          actorRole: claims.role,
          orderVersion: order.version,
          metadataJson: {
            offer_id: offer.id,
            rider_id: rider.id,
            reason: 'RIDER_OFFLINE',
          },
        });

        return {
          kind: 'error_committed' as const,
          error: Errors.conflict(
            'RIDER_OFFLINE',
            'Rider heartbeat is stale (>60s); send a fresh location ping to stay online',
          ),
        };
      }

      // Case D: Valid acceptance -> reserved -> active, create ACTIVE assignment, keep order READY!
      const [existingActive] = await tx
        .select({ id: assignments.id })
        .from(assignments)
        .where(and(eq(assignments.orderId, order.id), eq(assignments.state, 'ACTIVE')))
        .limit(1);
      if (existingActive) {
        return {
          kind: 'error' as const,
          error: Errors.conflict('ORDER_ALREADY_ASSIGNED', 'Order already has an active assignment'),
        };
      }

      if (rider.reservedCount < 1) {
        return {
          kind: 'error' as const,
          error: Errors.conflict('RESERVATION_MISSING', 'Rider reservation slot is missing'),
        };
      }

      // B1: Always check ANY currently ACTIVE assignment held by this rider under lock
      // (closes reversed-order accept & concurrent race bypasses even when offer.reason was null!).
      let createdBatchId: string | null = null;
      if (env.ENABLE_BATCHING && rider.capacity >= 2) {
        const activeAssigns = await tx
          .select({ id: assignments.id, orderId: assignments.orderId, batchId: assignments.batchId })
          .from(assignments)
          .where(and(eq(assignments.riderId, rider.id), eq(assignments.state, 'ACTIVE')));
        const partnerAssign = activeAssigns.find((a) => a.orderId !== order.id);

        if (partnerAssign) {
          // If partner appeared concurrently after pre-read, abort tx and re-lock sorted ASC (zero deadlock!).
          if (!orderIdsToLock.includes(partnerAssign.orderId)) {
            return { kind: 'retry_lock_partner' as const, partnerOrderId: partnerAssign.orderId };
          }
          const partnerOrder = lockedOrders.find((o) => o.id === partnerAssign.orderId);
          const [[partnerRest], [candRest]] = await Promise.all([
            partnerOrder
              ? tx.select().from(restaurants).where(eq(restaurants.id, partnerOrder.restaurantId)).limit(1)
              : Promise.resolve([undefined]),
            tx.select().from(restaurants).where(eq(restaurants.id, order.restaurantId)).limit(1),
          ]);

          const riderPos =
            riderPosForBatch ??
            (rider.lastLat !== null && rider.lastLng !== null
              ? { lat: rider.lastLat, lng: rider.lastLng }
              : candRest
                ? { lat: candRest.lat, lng: candRest.lng }
                : null);

          const batchEval =
            partnerOrder && partnerRest && candRest && riderPos
              ? evaluateTwoOrderBatch({
                  riderPos,
                  existingOrder: {
                    orderId: partnerOrder.id,
                    status: partnerOrder.status,
                    pickup: { lat: partnerRest.lat, lng: partnerRest.lng },
                    dropoff: { lat: partnerOrder.deliveryLat, lng: partnerOrder.deliveryLng },
                  },
                  candidateOrder: {
                    orderId: order.id,
                    status: order.status,
                    pickup: { lat: candRest.lat, lng: candRest.lng },
                    dropoff: { lat: order.deliveryLat, lng: order.deliveryLng },
                  },
                })
              : null;

          if (!batchEval || !batchEval.compatible) {
            await tx
              .update(dispatchOffers)
              .set({ state: 'CANCELLED', respondedAt: now, reason: batchEval?.reason ?? 'BATCH_INCOMPATIBLE' })
              .where(eq(dispatchOffers.id, offer.id));
            await tx
              .update(riders)
              .set({ reservedCount: sql`${riders.reservedCount} - 1` })
              .where(and(eq(riders.id, rider.id), sql`${riders.reservedCount} >= 1`));
            await tx
              .update(orders)
              .set({ dispatchStatus: 'WAITING', lastDispatchReason: 'BATCH_INCOMPATIBLE', updatedAt: now })
              .where(eq(orders.id, order.id));
            await queue.enqueueDispatchOrder(
              { orderId: order.id, round: order.dispatchRound },
              { tx, singletonKey: `dispatch:${order.id}:batchfail:${offer.id}` },
            );
            return {
              kind: 'error_committed' as const,
              error: Errors.conflict(
                'BATCH_INCOMPATIBLE',
                'Batch compatibility changed before acceptance; offer released and order re-dispatched',
                { reason: batchEval?.reason ?? 'PARTNER_CHANGED' },
              ),
            };
          }

          const previousBatchId = partnerAssign.batchId ?? partnerOrder?.batchId ?? null;

          const [createdBatch] = await tx
            .insert(batches)
            .values({
              riderId: rider.id,
              state: 'ACTIVE',
              routeStopsJson: batchEval.routeStops,
              detourRatio: batchEval.detourRatio,
            })
            .returning();
          createdBatchId = createdBatch!.id;

          await tx
            .update(assignments)
            .set({ batchId: createdBatchId })
            .where(eq(assignments.id, partnerAssign.id));
          await tx
            .update(orders)
            .set({ batchId: createdBatchId, updatedAt: now })
            .where(eq(orders.id, partnerAssign.orderId));

          // Complete/prune the superseded previous batch when a surviving order is re-batched onto a new pair.
          if (previousBatchId && previousBatchId !== createdBatchId) {
            await tx.execute(sql`SELECT id FROM batches WHERE id = ${previousBatchId} FOR UPDATE`);
            const [prevBatch] = await tx
              .select()
              .from(batches)
              .where(eq(batches.id, previousBatchId))
              .limit(1);
            if (prevBatch) {
              const remainingStops = prevBatch.routeStopsJson.filter(
                (s) => s.order_id !== partnerAssign.orderId,
              );
              const remainingActive = await tx
                .select({ id: assignments.id })
                .from(assignments)
                .where(and(eq(assignments.batchId, previousBatchId), eq(assignments.state, 'ACTIVE')))
                .limit(1);
              await tx
                .update(batches)
                .set({
                  routeStopsJson: remainingStops,
                  state: remainingActive.length === 0 ? 'COMPLETED' : 'ACTIVE',
                  updatedAt: now,
                })
                .where(eq(batches.id, previousBatchId));
            }
          }
        }
        // If partner order already finished/cancelled, seamlessly accept candidate as a solo assignment!
      }

      await tx
        .update(dispatchOffers)
        .set({ state: 'ACCEPTED', respondedAt: now, ...(createdBatchId ? { batchId: createdBatchId } : {}) })
        .where(eq(dispatchOffers.id, offer.id));

      await tx
        .update(riders)
        .set({
          reservedCount: sql`${riders.reservedCount} - 1`,
          activeCount: sql`${riders.activeCount} + 1`,
        })
        .where(and(eq(riders.id, rider.id), sql`${riders.reservedCount} >= 1`));

      const [assignment] = await tx
        .insert(assignments)
        .values({
          orderId: order.id,
          riderId: rider.id,
          batchId: createdBatchId,
          state: 'ACTIVE',
          acceptedAt: now,
        })
        .returning();

      if (!assignment) {
        throw new Error('Failed to create active assignment');
      }

      const nextVersion = order.version + 1;
      await tx
        .update(orders)
        .set({
          assignedRiderId: rider.id,
          batchId: createdBatchId,
          dispatchStatus: 'ASSIGNED',
          version: nextVersion,
          lastDispatchReason: null,
          updatedAt: now,
        })
        .where(eq(orders.id, order.id));

      await tx.insert(orderEvents).values({
        orderId: order.id,
        eventType: 'OFFER_ACCEPTED',
        fromStatus: order.status,
        toStatus: order.status,
        actorId: claims.actorId,
        actorRole: claims.role,
        orderVersion: nextVersion,
        metadataJson: {
          offer_id: offer.id,
          rider_id: rider.id,
          assignment_id: assignment.id,
          ...(createdBatchId ? { batch_id: createdBatchId } : {}),
        },
      });

        return {
          kind: 'accepted' as const,
          payload: {
            offer_id: offer.id,
            order_id: order.id,
            rider_id: rider.id,
            assignment_id: assignment.id,
            ...(createdBatchId ? { batch_id: createdBatchId } : {}),
            order_status: order.status,
            dispatch_status: 'ASSIGNED' as const,
            accepted_at: now.toISOString(),
          },
        };
      }),
    );
    if (txResult.kind === 'retry_lock_partner') {
      extraOrderIds.add(txResult.partnerOrderId);
      continue;
    }
    break;
  }
  if (!txResult || txResult.kind === 'retry_lock_partner') {
    throw Errors.conflict('BATCH_LOCK_CONTENTION', 'Rider active orders changed concurrently; please retry');
  }

  if (txResult.kind === 'error' || txResult.kind === 'error_committed') {
    throw txResult.error;
  }

  if (txResult.kind === 'expired_inline') {
    await publishJson(RedisChannels.order(txResult.orderId), {
      type: 'dispatch',
      order_id: txResult.orderId,
      dispatch_status: 'WAITING',
      reason: 'OFFER_EXPIRED',
    });
    throw Errors.conflict(
      'OFFER_EXPIRED',
      'Offer acceptance deadline has passed; reservation released and order re-dispatched',
      { expires_at: txResult.expiresAt },
    );
  }

  await Promise.all([
    invalidateRiderActiveOrdersCache(txResult.payload.rider_id),
    publishJson(RedisChannels.order(txResult.payload.order_id), {
      type: 'dispatch',
      order_id: txResult.payload.order_id,
      dispatch_status: 'ASSIGNED',
      rider_id: txResult.payload.rider_id,
      assignment_id: txResult.payload.assignment_id,
      accepted_at: txResult.payload.accepted_at,
    }),
    publishJson(RedisChannels.opsDispatch(), {
      type: 'offer_accepted',
      order_id: txResult.payload.order_id,
      rider_id: txResult.payload.rider_id,
      offer_id: txResult.payload.offer_id,
    }),
  ]);

  return txResult.payload;
}

export async function declineOffer(params: {
  claims: AuthClaims;
  riderId: string;
  offerId: string;
}) {
  const { claims, riderId, offerId } = params;
  assertRiderOwnership(claims, riderId);

  const db = getDb();
  const queue = getDispatchQueue();

  const [offerRef] = await db
    .select({ id: dispatchOffers.id, orderId: dispatchOffers.orderId, riderId: dispatchOffers.riderId })
    .from(dispatchOffers)
    .where(eq(dispatchOffers.id, offerId))
    .limit(1);

  if (!offerRef) throw Errors.notFound('OFFER_NOT_FOUND', `Offer ${offerId} not found`);
  if (offerRef.riderId !== riderId) {
    throw Errors.forbidden('FORBIDDEN_OFFER_ACCESS', 'This offer does not belong to the specified rider');
  }

  const res = await withDeadlockRetry(() =>
    db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM orders WHERE id = ${offerRef.orderId} FOR UPDATE`);
      await tx.execute(sql`SELECT id FROM riders WHERE id = ${offerRef.riderId} FOR UPDATE`);
      await tx.execute(sql`SELECT id FROM dispatch_offers WHERE id = ${offerRef.id} FOR UPDATE`);

      const [order] = await tx.select().from(orders).where(eq(orders.id, offerRef.orderId)).limit(1);
      const [offer] = await tx
        .select()
        .from(dispatchOffers)
        .where(eq(dispatchOffers.id, offerRef.id))
        .limit(1);

      if (!order || !offer) {
        throw Errors.notFound('OFFER_NOT_FOUND', 'Offer not found');
      }
      if (offer.state !== 'PENDING') {
        throw Errors.conflict('OFFER_NOT_PENDING', `Offer is already ${offer.state}`);
      }

      const nowRes = await tx.execute(sql`SELECT clock_timestamp() AS ts`);
      const now = new Date(String((nowRes.rows[0] as { ts: unknown }).ts));

      await tx
        .update(dispatchOffers)
        .set({ state: 'DECLINED', respondedAt: now, reason: 'RIDER_DECLINED' })
        .where(eq(dispatchOffers.id, offer.id));

      await tx
        .update(riders)
        .set({ reservedCount: sql`${riders.reservedCount} - 1` })
        .where(and(eq(riders.id, riderId), sql`${riders.reservedCount} >= 1`));

      if (order.status === 'READY' && order.dispatchStatus === 'OFFERED') {
        await tx
          .update(orders)
          .set({ dispatchStatus: 'WAITING', updatedAt: now })
          .where(eq(orders.id, order.id));

        await queue.enqueueDispatchOrder(
          { orderId: order.id, round: order.dispatchRound },
          { tx, priority: DISPATCH_PRIORITY.FRESH, singletonKey: `dispatch:${order.id}:declined:${offer.id}` },
        );
      }

      const redispatched = order.status === 'READY' && order.dispatchStatus === 'OFFERED';

      await tx.insert(orderEvents).values({
        orderId: order.id,
        eventType: 'OFFER_DECLINED',
        fromStatus: order.status,
        toStatus: order.status,
        actorId: claims.actorId,
        actorRole: claims.role,
        orderVersion: order.version,
        metadataJson: { offer_id: offer.id, rider_id: riderId },
      });

      return {
        offer_id: offer.id,
        order_id: order.id,
        rider_id: riderId,
        offer_state: 'DECLINED' as const,
        redispatched,
      };
    }),
  );

  // BUG-010: Publish WAITING state change AFTER commit so customer SSE matches authoritative DB state.
  if (res.redispatched) {
    await publishJson(RedisChannels.order(res.order_id), {
      type: 'dispatch',
      order_id: res.order_id,
      dispatch_status: 'WAITING',
      reason: 'RIDER_DECLINED',
    });
  }

  return {
    offer_id: res.offer_id,
    order_id: res.order_id,
    rider_id: res.rider_id,
    offer_state: res.offer_state,
  };
}

/**
 * Authoritative expiry handler (called by delayed pg-boss job and reconciler).
 * Safe under repeated execution, race with accept/cancel, or early wakeup.
 */
export async function expireOffer(offerId: string): Promise<ExpireOutcome> {
  const db = getDb();
  const queue = getDispatchQueue();

  const [offerRef] = await db
    .select({ id: dispatchOffers.id, orderId: dispatchOffers.orderId, riderId: dispatchOffers.riderId })
    .from(dispatchOffers)
    .where(eq(dispatchOffers.id, offerId))
    .limit(1);

  if (!offerRef) return { outcome: 'NOOP', reason: 'OFFER_NOT_FOUND' };

  const result = await withDeadlockRetry(() =>
    db.transaction(async (tx): Promise<ExpireOutcome> => {
      // Strict global lock order: orders -> riders -> dispatch_offers
      await tx.execute(sql`SELECT id FROM orders WHERE id = ${offerRef.orderId} FOR UPDATE`);
      await tx.execute(sql`SELECT id FROM riders WHERE id = ${offerRef.riderId} FOR UPDATE`);
      await tx.execute(sql`SELECT id FROM dispatch_offers WHERE id = ${offerRef.id} FOR UPDATE`);

      const [order] = await tx.select().from(orders).where(eq(orders.id, offerRef.orderId)).limit(1);
      const [offer] = await tx
        .select()
        .from(dispatchOffers)
        .where(eq(dispatchOffers.id, offerRef.id))
        .limit(1);

      if (!order || !offer) return { outcome: 'NOOP', reason: 'MISSING_ROW' };
      if (offer.state !== 'PENDING') return { outcome: 'NOOP', reason: `ALREADY_${offer.state}` };

      const nowRes = await tx.execute(sql`SELECT clock_timestamp() AS ts`);
      const now = new Date(String((nowRes.rows[0] as { ts: unknown }).ts));

      if (now.getTime() < offer.expiresAt.getTime()) {
        const remainingSeconds = Math.max(
          1,
          Math.ceil((offer.expiresAt.getTime() - now.getTime()) / 1000),
        );
        await queue.enqueueOfferExpire(
          { offerId: offer.id },
          {
            tx,
            startAfter: new Date(offer.expiresAt.getTime() + 500),
            singletonKey: `expire:${offer.id}:retry:${remainingSeconds}`,
          },
        );
        return { outcome: 'RESCHEDULED', remainingSeconds };
      }

      await tx
        .update(dispatchOffers)
        .set({ state: 'EXPIRED', respondedAt: now, reason: 'ACCEPTANCE_TIMEOUT' })
        .where(eq(dispatchOffers.id, offer.id));

      await tx
        .update(riders)
        .set({ reservedCount: sql`${riders.reservedCount} - 1` })
        .where(and(eq(riders.id, offer.riderId), sql`${riders.reservedCount} >= 1`));

      let redispatched = false;
      if (order.status === 'READY' && order.dispatchStatus === 'OFFERED') {
        await tx
          .update(orders)
          .set({
            dispatchStatus: 'WAITING',
            lastDispatchReason: 'RIDER_ACCEPTANCE_TIMEOUT',
            updatedAt: now,
          })
          .where(eq(orders.id, order.id));

        await queue.enqueueDispatchOrder(
          { orderId: order.id, round: order.dispatchRound },
          { tx, priority: DISPATCH_PRIORITY.FRESH, singletonKey: `dispatch:${order.id}:after:${offer.id}` },
        );
        redispatched = true;
      }

      await tx.insert(orderEvents).values({
        orderId: order.id,
        eventType: 'OFFER_EXPIRED',
        fromStatus: order.status,
        toStatus: order.status,
        actorRole: 'system',
        orderVersion: order.version,
        metadataJson: {
          offer_id: offer.id,
          rider_id: offer.riderId,
          redispatched,
        },
      });

      return { outcome: 'EXPIRED', orderId: order.id, riderId: offer.riderId, redispatched };
    }),
  );

  if (result.outcome === 'EXPIRED') {
    await publishJson(RedisChannels.order(result.orderId), {
      type: 'dispatch',
      order_id: result.orderId,
      dispatch_status: result.redispatched ? 'WAITING' : undefined,
      reason: 'OFFER_EXPIRED',
    });
  }

  return result;
}

/**
 * Wakes waiting READY orders geographically near the zone where a rider came online or freed a slot.
 * Scoped to the rider's coordinate neighborhood (~12 km box), bounded to orders READY within 30 min,
 * and deduplicated against active/queued pg-boss jobs so cross-city backlog can never storm the queue.
 */
export async function wakeNearbyWaitingOrders(zoneId: string, _riderId?: string): Promise<number> {
  const db = getDb();
  const queue = getDispatchQueue();

  const match = /^z_(-?\d+(?:\.\d+)?)_(-?\d+(?:\.\d+)?)$/.exec(zoneId);
  const geoFilter = match
    ? and(
        sql`${restaurants.lat} BETWEEN ${Number(match[1]) - 0.12} AND ${Number(match[1]) + 0.12}`,
        sql`${restaurants.lng} BETWEEN ${Number(match[2]) - 0.12} AND ${Number(match[2]) + 0.12}`,
      )
    : eq(restaurants.zoneId, zoneId);

  // B2 Surge: read cached zone surge multipliers from Valkey (fallback to orders.surgeMultiplier),
  // then sort highest surge first and oldest readyAt first (starvation-free).
  const env = getEnv();
  const waiting = await db
    .select({
      id: orders.id,
      dispatchRound: orders.dispatchRound,
      surgeMultiplier: orders.surgeMultiplier,
      zoneId: restaurants.zoneId,
      readyAt: orders.readyAt,
    })
    .from(orders)
    .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
    .where(
      and(
        eq(orders.status, 'READY'),
        eq(orders.dispatchStatus, 'WAITING'),
        geoFilter,
        sql`${orders.readyAt} >= clock_timestamp() - interval '30 minutes'`,
        sql`NOT EXISTS (
          SELECT 1 FROM pgboss.job j
          WHERE j.name = 'dispatch.order'
            AND j.state IN ('created', 'retry', 'active')
            AND j.start_after <= clock_timestamp() + interval '1 second'
            AND j.data->>'orderId' = ${orders.id}::text
        )`,
      ),
    )
    .orderBy(asc(orders.readyAt))
    .limit(20);

  const liveZoneMult = new Map<string, number>();
  if (env.ENABLE_SURGE && waiting.length > 0) {
    const zones = Array.from(new Set(waiting.map((w) => w.zoneId)));
    try {
      const pipe = getRedis().pipeline();
      for (const z of zones) pipe.hget(RedisKeys.surgeZone(z), 'surge_multiplier');
      const res = await pipe.exec();
      zones.forEach((z, idx) => {
        const raw = res?.[idx]?.[1];
        const parsed = typeof raw === 'string' ? Number(raw) : NaN;
        if (Number.isFinite(parsed) && parsed >= 1.0 && parsed <= 2.0) {
          liveZoneMult.set(z, parsed);
        }
      });
    } catch {
      // Fallback to orders.surgeMultiplier if Valkey unavailable
    }
  }

  const rankedWaiting = waiting
    .map((ord) => ({
      ...ord,
      effectiveSurge: liveZoneMult.get(ord.zoneId) ?? ord.surgeMultiplier,
    }))
    .sort((a, b) => {
      if (b.effectiveSurge !== a.effectiveSurge) return b.effectiveSurge - a.effectiveSurge;
      return (a.readyAt?.getTime() ?? 0) - (b.readyAt?.getTime() ?? 0);
    });

  const bucket = Math.floor(Date.now() / 15_000);
  const nowMs = Date.now();
  let enqueued = 0;
  for (const ord of rankedWaiting) {
    const waitSec = ord.readyAt ? Math.max(0, (nowMs - ord.readyAt.getTime()) / 1000) : 0;
    const wakePriority = computeDispatchJobPriority({
      basePriority: DISPATCH_PRIORITY.WAKE,
      surgeMultiplier: ord.effectiveSurge,
      waitSeconds: waitSec,
      enableSurge: env.ENABLE_SURGE,
    });
    await queue.enqueueDispatchOrder(
      { orderId: ord.id, round: ord.dispatchRound },
      { priority: wakePriority, singletonKey: `dispatch:${ord.id}:wake:${bucket}` },
    );
    enqueued += 1;
  }
  return enqueued;
}

/**
 * Direct SQL invariant audit comparing live counters against real rows (5 core checks).
 * Kept strictly backward-compatible for callers expecting the original 5-field report.
 */
export async function checkDispatchInvariants(): Promise<DispatchInvariantReport> {
  const pool = getPool();

  const [dupAssign, capViol, dupOffers, resDrift, actDrift] = await Promise.all([
    pool.query(`
      SELECT COUNT(*)::int AS cnt FROM (
        SELECT order_id FROM assignments WHERE state = 'ACTIVE'
        GROUP BY order_id HAVING COUNT(*) > 1
      ) s
    `),
    pool.query(`
      SELECT COUNT(*)::int AS cnt FROM riders
      WHERE active_count < 0 OR reserved_count < 0 OR active_count + reserved_count > capacity
    `),
    pool.query(`
      SELECT COUNT(*)::int AS cnt FROM (
        SELECT order_id FROM dispatch_offers WHERE state = 'PENDING'
        GROUP BY order_id HAVING COUNT(*) > 1
      ) s
    `),
    pool.query(`
      SELECT COUNT(*)::int AS cnt FROM riders r
      WHERE r.reserved_count <> (
        SELECT COUNT(*) FROM dispatch_offers o
        WHERE o.rider_id = r.id AND o.state = 'PENDING'
      )
    `),
    pool.query(`
      SELECT COUNT(*)::int AS cnt FROM riders r
      WHERE r.active_count <> (
        SELECT COUNT(*) FROM assignments a
        WHERE a.rider_id = r.id AND a.state = 'ACTIVE'
      )
    `),
  ]);

  return {
    doubleAssignments: dupAssign.rows[0].cnt,
    capacityViolations: capViol.rows[0].cnt,
    duplicatePendingOffers: dupOffers.rows[0].cnt,
    reservedCounterDrifts: resDrift.rows[0].cnt,
    activeCounterDrifts: actDrift.rows[0].cnt,
  };
}

/**
 * Extended SQL invariant audit (17 checks) covering live counters, batch/terminal
 * integrity, payment/refund gates, offer deadlines, lifecycle events, queue state,
 * post-pickup assignment exclusivity, historical half-open interval overlaps, and
 * sweep-line historical rider capacity.
 */
export async function checkExtendedDispatchInvariants(): Promise<ExtendedDispatchInvariantReport> {
  const pool = getPool();
  const [
    core,
    orphanBatches,
    terminalRes,
    expiredAccepted,
    lifecycleBad,
    payGateBad,
    histOverlap,
    badBatchMember,
    badRefund,
    missingEvents,
    queueStateBad,
    reassignAfterPickup,
    histCapViolations,
  ] = await Promise.all([
    checkDispatchInvariants(),
    // Strict active batch integrity:
    // - Must never have 0 or >2 active assignments owned by b.rider_id.
    // - A legitimate final-leg batch with 1 active assignment MUST have originated from
    //   a real >=2-order batch AND still hold only the surviving order's valid dropoff stop.
    pool.query(`
      WITH batch_stats AS (
        SELECT
          b.id,
          b.rider_id,
          b.route_stops_json,
          COUNT(a.id) FILTER (WHERE a.state = 'ACTIVE' AND a.rider_id = b.rider_id) AS active_cnt,
          COUNT(DISTINCT a.order_id) AS total_orders_ever,
          MIN(a.order_id::text) FILTER (WHERE a.state = 'ACTIVE' AND a.rider_id = b.rider_id) AS sole_order_id
        FROM batches b
        LEFT JOIN assignments a ON a.batch_id = b.id
        WHERE b.state = 'ACTIVE'
        GROUP BY b.id, b.rider_id, b.route_stops_json
      )
      SELECT COUNT(*)::int AS cnt FROM batch_stats bs
      WHERE bs.active_cnt = 0
         OR bs.active_cnt > 2
         OR (
           bs.active_cnt = 1
           AND (
             bs.total_orders_ever < 2
             OR EXISTS (
               SELECT 1 FROM jsonb_array_elements(bs.route_stops_json) s
               WHERE s->>'order_id' IS DISTINCT FROM bs.sole_order_id
             )
             OR NOT EXISTS (
               SELECT 1 FROM jsonb_array_elements(bs.route_stops_json) s
               WHERE s->>'order_id' = bs.sole_order_id AND UPPER(s->>'type') = 'DROPOFF'
             )
           )
         )
    `),
    pool.query(`
      SELECT COUNT(*)::int AS cnt FROM (
        SELECT o.id FROM orders o
        INNER JOIN dispatch_offers f ON f.order_id = o.id AND f.state = 'PENDING'
        WHERE o.status IN ('DELIVERED', 'CANCELLED')
        UNION
        SELECT o.id FROM orders o
        INNER JOIN assignments a ON a.order_id = o.id AND a.state = 'ACTIVE'
        WHERE o.status IN ('DELIVERED', 'CANCELLED')
      ) s
    `),
    pool.query(`
      SELECT COUNT(*)::int AS cnt FROM dispatch_offers
      WHERE state = 'ACCEPTED'
        AND responded_at IS NOT NULL
        AND responded_at >= expires_at
    `),
    pool.query(`
      SELECT COUNT(*)::int AS cnt FROM (
        SELECT o.id FROM orders o
        LEFT JOIN assignments a ON a.order_id = o.id AND a.state IN ('ACTIVE', 'COMPLETED')
        WHERE o.status IN ('PICKED_UP', 'DELIVERED') AND a.id IS NULL
        UNION
        SELECT o.id FROM orders o
        INNER JOIN assignments a ON a.order_id = o.id AND a.state = 'ACTIVE'
        WHERE o.status IN ('PLACED', 'ACCEPTED')
      ) s
    `),
    pool.query(`
      SELECT COUNT(*)::int AS cnt FROM orders
      WHERE status IN ('ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED')
        AND payment_status NOT IN ('SUCCEEDED', 'REFUND_PENDING', 'REFUNDED')
    `),
    pool.query(`
      SELECT COUNT(*)::int AS cnt FROM assignments a1
      JOIN assignments a2
        ON a1.order_id = a2.order_id
       AND a1.id < a2.id
       AND tstzrange(a1.accepted_at, COALESCE(a1.ended_at, 'infinity'::timestamptz), '[)')
           && tstzrange(a2.accepted_at, COALESCE(a2.ended_at, 'infinity'::timestamptz), '[)')
    `),
    pool.query(`
      SELECT COUNT(*)::int AS cnt FROM (
        SELECT b.id FROM batches b
        JOIN assignments a ON a.batch_id = b.id AND a.state = 'ACTIVE'
        WHERE a.rider_id <> b.rider_id
        UNION
        SELECT b.id FROM batches b
        WHERE b.state = 'ACTIVE'
          AND (SELECT COUNT(*) FROM assignments a WHERE a.batch_id = b.id AND a.state = 'ACTIVE') > 2
      ) s
    `),
    pool.query(`
      SELECT COUNT(*)::int AS cnt FROM (
        SELECT r.id FROM refunds r
        WHERE r.amount_minor <= 0 OR r.amount_minor > r.payment_amount_minor
        UNION
        SELECT o.id FROM orders o
        JOIN refunds r ON r.order_id = o.id
        WHERE r.status IN ('REQUESTED', 'UNDER_REVIEW', 'APPROVED', 'PROCESSING', 'REFUNDED')
        GROUP BY o.id, o.total_minor
        HAVING SUM(r.amount_minor) > o.total_minor
      ) s
    `),
    pool.query(`
      SELECT COUNT(*)::int AS cnt FROM orders o
      WHERE o.status = 'DELIVERED'
        AND NOT EXISTS (
          SELECT 1 FROM order_events e
          WHERE e.order_id = o.id AND e.to_status = 'DELIVERED'
        )
    `),
    pool.query(`
      SELECT COUNT(*)::int AS cnt FROM (
        SELECT o.id FROM orders o
        LEFT JOIN dispatch_offers f ON f.order_id = o.id AND f.state = 'PENDING'
        WHERE o.dispatch_status = 'OFFERED' AND f.id IS NULL
        UNION
        SELECT o.id FROM orders o
        LEFT JOIN assignments a ON a.order_id = o.id AND a.state = 'ACTIVE'
        WHERE o.dispatch_status = 'ASSIGNED' AND a.id IS NULL
      ) s
    `),
    pool.query(`
      SELECT COUNT(*)::int AS cnt FROM (
        SELECT o.id FROM orders o
        JOIN assignments a ON a.order_id = o.id
        WHERE o.picked_up_at IS NOT NULL
          AND a.accepted_at > o.picked_up_at
        GROUP BY o.id
      ) s
    `),
    pool.query(`
      SELECT COUNT(*)::int AS cnt FROM (
        WITH ev AS (
          SELECT a.rider_id, a.accepted_at AS ts, 1 AS delta
          FROM assignments a
          WHERE a.ended_at IS NULL OR a.ended_at > a.accepted_at
          UNION ALL
          SELECT a.rider_id, a.ended_at AS ts, -1 AS delta
          FROM assignments a
          WHERE a.ended_at IS NOT NULL AND a.ended_at > a.accepted_at
        ),
        running AS (
          SELECT ev.rider_id, r.capacity,
            SUM(ev.delta) OVER (
              PARTITION BY ev.rider_id
              ORDER BY ev.ts, ev.delta ASC
              ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
            ) AS concurrent
          FROM ev
          JOIN riders r ON r.id = ev.rider_id
        )
        SELECT rider_id FROM running WHERE concurrent > capacity GROUP BY rider_id
      ) s
    `),
  ]);

  return {
    ...core,
    orphanActiveBatches: orphanBatches.rows[0].cnt,
    terminalOrdersWithActiveReservations: terminalRes.rows[0].cnt,
    expiredOffersIncorrectlyAccepted: expiredAccepted.rows[0].cnt,
    assignmentLifecycleInconsistencies: lifecycleBad.rows[0].cnt,
    paymentGateViolations: payGateBad.rows[0].cnt,
    historicalDoubleActiveOverlap: histOverlap.rows[0].cnt,
    invalidBatchMembership: badBatchMember.rows[0].cnt,
    invalidRefundLifecycle: badRefund.rows[0].cnt,
    missingRequiredOrderEvents: missingEvents.rows[0].cnt,
    queueDispatchStateInconsistencies: queueStateBad.rows[0].cnt,
    invalidReassignmentAfterPickup: reassignAfterPickup.rows[0].cnt,
    historicalCapacityIntervalViolations: histCapViolations.rows[0].cnt,
  };
}
