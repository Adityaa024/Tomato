import { and, asc, desc, eq, gt, lte } from 'drizzle-orm';
import { getEnv } from '../../config/env.js';
import { assignments, batches, orderEvents, orders, restaurants, riders } from '../../db/schema.js';
import { getDb } from '../../infra/db.js';
import { Errors } from '../../infra/errors.js';
import type { AuthClaims } from '../auth/jwt.js';
import {
  classifyRiderFreshness,
  getRiderHeartbeatStatus,
  type GpsStatus,
} from '../locations/service.js';
import { assertCanReadOrder } from '../orders/service.js';
import { calculateEta, type EtaResult } from './eta.js';

export interface TrackingRiderLocation {
  rider_id: string;
  lat: number;
  lng: number;
  is_online: boolean;
  is_stale: boolean;
  gps_status: GpsStatus;
  age_seconds: number | null;
  updated_at: string | null;
  source: 'valkey_live' | 'postgres_fallback';
}

export interface TrackingSnapshot {
  order_id: string;
  status: string;
  payment_status: string;
  dispatch_status: string;
  version: number;
  assigned_rider_id: string | null;
  batch_id: string | null;
  route_stops: Array<{ type: string; order_id: string; lat: number; lng: number }> | null;
  other_stops_ahead: number;
  restaurant: {
    id: string;
    name: string;
    lat: number;
    lng: number;
  };
  dropoff: {
    lat: number;
    lng: number;
    address: string | null;
  };
  rider_location: TrackingRiderLocation | null;
  eta: EtaResult & { disclaimer: string };
  snapshot_at: string;
}

const ETA_DISCLAIMER =
  'Estimated using Haversine distance with configured road factor and average speed; not a live road-routing prediction.';

/**
 * Returns full active batch stops strictly for internal multi-stop ETA calculation.
 * Never serialize the return value directly to customer/restaurant clients.
 */
export async function getActiveBatchStopsForEta(
  batchId: string | null | undefined,
): Promise<Array<{ type: string; order_id: string; lat: number; lng: number }> | null> {
  if (!batchId) return null;
  const db = getDb();
  const [batch] = await db
    .select({ routeStopsJson: batches.routeStopsJson })
    .from(batches)
    .where(and(eq(batches.id, batchId), eq(batches.state, 'ACTIVE')))
    .limit(1);
  return batch ? batch.routeStopsJson : null;
}

export async function authorizeTrackingOrder(claims: AuthClaims, orderId: string) {
  const db = getDb();
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order) {
    throw Errors.notFound('ORDER_NOT_FOUND', `Order ${orderId} not found`);
  }
  await assertCanReadOrder(claims, order);
  return order;
}

export interface ReplayableOrderEvent {
  id: number;
  order_id: string;
  event_type: string;
  from_status: string | null;
  to_status: string | null;
  order_version: number;
  created_at: string;
}

/**
 * Returns the latest durable order_events.id for an order (optionally capped at
 * `maxOrderVersion` so an emitted SSE frame ID never runs ahead of its snapshot).
 */
export async function getLatestOrderEventId(
  orderId: string,
  maxOrderVersion?: number,
): Promise<number | null> {
  const db = getDb();
  const whereClause =
    maxOrderVersion !== undefined
      ? and(eq(orderEvents.orderId, orderId), lte(orderEvents.orderVersion, maxOrderVersion))
      : eq(orderEvents.orderId, orderId);
  const [latest] = await db
    .select({ id: orderEvents.id })
    .from(orderEvents)
    .where(whereClause)
    .orderBy(desc(orderEvents.id))
    .limit(1);
  return latest ? Number(latest.id) : null;
}

/**
 * Fetches bounded durable order events strictly scoped to `orderId` after a verified
 * Last-Event-ID cursor. Never leaks events from another order; returns empty when the
 * supplied cursor does not belong to `orderId`.
 */
export async function getReplayableOrderEvents(
  orderId: string,
  lastEventId: number,
  limit = 50,
  maxOrderVersion?: number,
): Promise<{ events: ReplayableOrderEvent[]; latestEventId: number | null }> {
  const db = getDb();
  const latestEventId = await getLatestOrderEventId(orderId, maxOrderVersion);

  if (!Number.isSafeInteger(lastEventId) || lastEventId <= 0) {
    return { events: [], latestEventId };
  }

  // Verify cursor belongs strictly to this order before replaying (prevents ID probing).
  const [cursor] = await db
    .select({ id: orderEvents.id })
    .from(orderEvents)
    .where(and(eq(orderEvents.orderId, orderId), eq(orderEvents.id, lastEventId)))
    .limit(1);
  if (!cursor) {
    return { events: [], latestEventId };
  }

  const replayWhere =
    maxOrderVersion !== undefined
      ? and(
          eq(orderEvents.orderId, orderId),
          gt(orderEvents.id, lastEventId),
          lte(orderEvents.orderVersion, maxOrderVersion),
        )
      : and(eq(orderEvents.orderId, orderId), gt(orderEvents.id, lastEventId));
  const rows = await db
    .select({
      id: orderEvents.id,
      orderId: orderEvents.orderId,
      eventType: orderEvents.eventType,
      fromStatus: orderEvents.fromStatus,
      toStatus: orderEvents.toStatus,
      orderVersion: orderEvents.orderVersion,
      createdAt: orderEvents.createdAt,
    })
    .from(orderEvents)
    .where(replayWhere)
    .orderBy(asc(orderEvents.id))
    .limit(limit);

  return {
    events: rows.map((r) => ({
      id: Number(r.id),
      order_id: r.orderId,
      event_type: r.eventType,
      from_status: r.fromStatus,
      to_status: r.toStatus,
      order_version: r.orderVersion,
      created_at: r.createdAt.toISOString(),
    })),
    latestEventId,
  };
}

/**
 * Builds the authoritative tracking snapshot from PostgreSQL (order, restaurant,
 * ACTIVE assignment) and Valkey (fresh rider GPS + heartbeat). Never fabricates
 * an assigned rider, GPS coordinate, or ETA when offline or unassigned.
 */
export async function buildTrackingSnapshot(
  orderId: string,
  viewerRole: AuthClaims['role'] = 'admin',
): Promise<TrackingSnapshot | null> {
  const env = getEnv();
  const db = getDb();

  const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order) return null;

  const [[restaurant], [activeAssignment]] = await Promise.all([
    db.select().from(restaurants).where(eq(restaurants.id, order.restaurantId)).limit(1),
    db
      .select({ riderId: assignments.riderId })
      .from(assignments)
      .where(and(eq(assignments.orderId, order.id), eq(assignments.state, 'ACTIVE')))
      .limit(1),
  ]);

  if (!restaurant) return null;

  // Never expose a rider's GPS unless an ACTIVE assignment still links them to this order!
  const activeRiderId =
    order.status === 'DELIVERED' || order.status === 'CANCELLED'
      ? null
      : (activeAssignment?.riderId ?? null);

  let riderLocation: TrackingRiderLocation | null = null;
  let etaRiderInput: { lat: number; lng: number; isOnline: boolean } | null = null;

  if (activeRiderId) {
    let hbStatus: Awaited<ReturnType<typeof getRiderHeartbeatStatus>> | null = null;
    try {
      hbStatus = await getRiderHeartbeatStatus(activeRiderId, env.RIDER_OFFLINE_SECONDS);
    } catch {
      hbStatus = null;
    }

    if (hbStatus && hbStatus.lat !== null && hbStatus.lng !== null) {
      const ageSeconds = hbStatus.ageMs !== null ? Math.round(hbStatus.ageMs / 1000) : null;
      riderLocation = {
        rider_id: activeRiderId,
        lat: hbStatus.lat,
        lng: hbStatus.lng,
        is_online: hbStatus.isOnline,
        is_stale: hbStatus.isStale,
        gps_status: hbStatus.gpsStatus,
        age_seconds: ageSeconds,
        updated_at:
          hbStatus.ageMs !== null
            ? new Date(hbStatus.serverNowMs - hbStatus.ageMs).toISOString()
            : null,
        source: 'valkey_live',
      };
      etaRiderInput = {
        lat: hbStatus.lat,
        lng: hbStatus.lng,
        isOnline: hbStatus.isOnline,
      };
    } else {
      // Fallback to throttled PostgreSQL snapshot using unified stale (>30s) and offline (>60s) thresholds.
      const [dbRider] = await db
        .select({
          lastLat: riders.lastLat,
          lastLng: riders.lastLng,
          lastSeenAt: riders.lastSeenAt,
        })
        .from(riders)
        .where(eq(riders.id, activeRiderId))
        .limit(1);

      if (dbRider && dbRider.lastLat !== null && dbRider.lastLng !== null) {
        const ageMs = dbRider.lastSeenAt ? Math.max(0, Date.now() - dbRider.lastSeenAt.getTime()) : null;
        const freshness = classifyRiderFreshness(ageMs);
        riderLocation = {
          rider_id: activeRiderId,
          lat: dbRider.lastLat,
          lng: dbRider.lastLng,
          is_online: freshness.isOnline,
          is_stale: freshness.isStale,
          gps_status: freshness.gpsStatus,
          age_seconds: ageMs !== null ? Math.round(ageMs / 1000) : null,
          updated_at: dbRider.lastSeenAt?.toISOString() ?? null,
          source: 'postgres_fallback',
        };
        etaRiderInput = {
          lat: dbRider.lastLat,
          lng: dbRider.lastLng,
          isOnline: freshness.isOnline,
        };
      }
    }
  }

  let fullRouteStops: Array<{ type: string; order_id: string; lat: number; lng: number }> | null = null;
  if (order.batchId && order.status !== 'DELIVERED' && order.status !== 'CANCELLED') {
    const [batch] = await db
      .select({ routeStopsJson: batches.routeStopsJson })
      .from(batches)
      .where(and(eq(batches.id, order.batchId), eq(batches.state, 'ACTIVE')))
      .limit(1);
    if (batch) fullRouteStops = batch.routeStopsJson;
  }

  const eta = calculateEta({
    status: order.status,
    restaurant: { lat: restaurant.lat, lng: restaurant.lng },
    dropoff: { lat: order.deliveryLat, lng: order.deliveryLng },
    riderLocation: etaRiderInput,
    batchStops: fullRouteStops,
    targetOrderId: order.id,
  });

  // Security / Privacy (P1): Never expose another customer's order_id or home delivery GPS
  // coordinates to customer/restaurant viewers of a batched order.
  let routeStops: TrackingSnapshot['route_stops'] = fullRouteStops;
  let otherStopsAhead = 0;
  if (fullRouteStops && (viewerRole === 'customer' || viewerRole === 'restaurant')) {
    const targetDropIdx = fullRouteStops.findIndex(
      (s) => s.order_id === order.id && s.type.toUpperCase() === 'DROPOFF',
    );
    if (targetDropIdx > 0) {
      otherStopsAhead = fullRouteStops
        .slice(0, targetDropIdx)
        .filter((s) => s.order_id !== order.id).length;
    }
    routeStops = fullRouteStops.filter((s) => s.order_id === order.id);
  }

  return {
    order_id: order.id,
    status: order.status,
    payment_status: order.paymentStatus,
    dispatch_status: order.dispatchStatus,
    version: order.version,
    assigned_rider_id: activeRiderId,
    batch_id: order.batchId ?? null,
    route_stops: routeStops,
    other_stops_ahead: otherStopsAhead,
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      lat: restaurant.lat,
      lng: restaurant.lng,
    },
    dropoff: {
      lat: order.deliveryLat,
      lng: order.deliveryLng,
      address: order.deliveryAddress ?? null,
    },
    rider_location: riderLocation,
    eta: { ...eta, disclaimer: ETA_DISCLAIMER },
    snapshot_at: new Date().toISOString(),
  };
}
