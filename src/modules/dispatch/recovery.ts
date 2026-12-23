import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { getEnv } from '../../config/env.js';
import {
  assignments,
  batches,
  dispatchOffers,
  orderEvents,
  orders,
  riders,
} from '../../db/schema.js';
import { getDb, withDeadlockRetry } from '../../infra/db.js';
import { Errors } from '../../infra/errors.js';
import { logger } from '../../infra/logger.js';
import { DISPATCH_PRIORITY, getDispatchQueue } from '../../infra/queue.js';
import { getRedis, publishJson, RedisChannels, RedisKeys } from '../../infra/redis.js';
import {
  getRiderHeartbeatStatus,
  invalidateRiderActiveOrdersCache,
} from '../locations/service.js';

export const RECOVERY_EVENT_TYPES = [
  'OFFER_EXPIRED',
  'OFFER_DECLINED',
  'OFFER_CANCELLED',
  'OFFLINE_RIDER_REASSIGNED',
  'IN_TRANSIT_RIDER_OFFLINE_FLAGGED',
  'ADMIN_REASSIGNED',
  'RIDER_RECONNECTED',
] as const;

export interface OfflineRecoverySummary {
  reassignedPrePickup: number;
  flaggedInTransit: number;
}

/**
 * Automated recovery for assigned orders whose rider went silent (> RIDER_OFFLINE_SECONDS).
 * - Pre-pickup (READY + ASSIGNED): atomically cancels stale assignment, releases capacity
 *   exactly once, shrinks/completes batch, writes audit event, and enqueues fresh dispatch.
 * - In-transit (PICKED_UP): NEVER reassigns automatically; flags for admin review (deduped).
 */
export async function recoverOfflineAssignedOrders(): Promise<OfflineRecoverySummary> {
  const env = getEnv();
  if (!env.ENABLE_AUTO_RECOVERY) {
    return { reassignedPrePickup: 0, flaggedInTransit: 0 };
  }

  const db = getDb();
  const queue = getDispatchQueue();
  let reassignedPrePickup = 0;
  let flaggedInTransit = 0;

  // Bounded check of active assigned orders updated within last 6 hours.
  const activeAssigned = await db
    .select({
      orderId: orders.id,
      status: orders.status,
      dispatchStatus: orders.dispatchStatus,
      riderId: orders.assignedRiderId,
      version: orders.version,
      lastDispatchReason: orders.lastDispatchReason,
    })
    .from(orders)
    .where(
      and(
        inArray(orders.status, ['READY', 'PICKED_UP']),
        eq(orders.dispatchStatus, 'ASSIGNED'),
        sql`${orders.assignedRiderId} IS NOT NULL`,
        sql`${orders.updatedAt} >= clock_timestamp() - interval '6 hours'`,
      ),
    )
    .limit(100);

  for (const row of activeAssigned) {
    if (!row.riderId) continue;

    let isOnline = true;
    let ageSec: number | null = null;
    try {
      const hb = await getRiderHeartbeatStatus(row.riderId, env.RIDER_OFFLINE_SECONDS);
      isOnline = hb.isOnline;
      ageSec = hb.ageMs !== null ? Math.round(hb.ageMs / 1000) : null;
    } catch {
      // Never mistakenly reassign during a transient Valkey outage!
      continue;
    }

    if (isOnline) continue;

    // Case B: In-transit (PICKED_UP) -> NEVER auto-reassign, flag for admin review (deduped 5 min).
    if (row.status === 'PICKED_UP') {
      const flagKey = RedisKeys.recoveryFlag(row.orderId, row.riderId);
      let shouldFlag = true;
      try {
        const setRes = await getRedis().set(flagKey, '1', 'EX', 300, 'NX');
        shouldFlag = setRes === 'OK';
      } catch {
        shouldFlag = row.lastDispatchReason !== 'IN_TRANSIT_RIDER_OFFLINE';
      }
      if (!shouldFlag) continue;

      await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM orders WHERE id = ${row.orderId} FOR UPDATE`);
        const [ord] = await tx
          .select({ status: orders.status, assignedRiderId: orders.assignedRiderId, version: orders.version })
          .from(orders)
          .where(eq(orders.id, row.orderId))
          .limit(1);
        if (!ord || ord.status !== 'PICKED_UP' || ord.assignedRiderId !== row.riderId) return;

        await tx
          .update(orders)
          .set({
            lastDispatchReason: 'IN_TRANSIT_RIDER_OFFLINE',
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(orders.id, row.orderId));

        await tx.insert(orderEvents).values({
          orderId: row.orderId,
          eventType: 'IN_TRANSIT_RIDER_OFFLINE_FLAGGED',
          fromStatus: 'PICKED_UP',
          toStatus: 'PICKED_UP',
          actorRole: 'system',
          orderVersion: ord.version,
          metadataJson: {
            rider_id: row.riderId,
            offline_seconds: ageSec,
            reason_code: 'IN_TRANSIT_RIDER_OFFLINE',
            explanation: 'Assigned rider went offline after pickup; flagged for admin review without reassigning.',
          },
        });
      });

      await publishJson(RedisChannels.opsDispatch(), {
        type: 'recovery_flag',
        order_id: row.orderId,
        rider_id: row.riderId,
        reason_code: 'IN_TRANSIT_RIDER_OFFLINE',
      });
      flaggedInTransit += 1;
      continue;
    }

    // Case A: Pre-pickup (READY + ASSIGNED) -> safe atomic reassignment!
    const txOut = await withDeadlockRetry(() =>
      db.transaction(async (tx) => {
        // Strict global lock order: orders -> riders -> assignments -> batches
        await tx.execute(sql`SELECT id FROM orders WHERE id = ${row.orderId} FOR UPDATE`);
        await tx.execute(sql`SELECT id FROM riders WHERE id = ${row.riderId} FOR UPDATE`);

        const [ord] = await tx.select().from(orders).where(eq(orders.id, row.orderId)).limit(1);
        if (
          !ord ||
          ord.status !== 'READY' ||
          ord.dispatchStatus !== 'ASSIGNED' ||
          ord.assignedRiderId !== row.riderId
        ) {
          return { reassigned: false as const };
        }

        // Guard against reconnected rider immediately before releasing assignment.
        try {
          const hbNow = await getRiderHeartbeatStatus(row.riderId!, env.RIDER_OFFLINE_SECONDS);
          if (hbNow.isOnline) return { reassigned: false as const };
        } catch {
          return { reassigned: false as const };
        }

        const [activeAssign] = await tx
          .select()
          .from(assignments)
          .where(
            and(
              eq(assignments.orderId, row.orderId),
              eq(assignments.riderId, row.riderId!),
              eq(assignments.state, 'ACTIVE'),
            ),
          )
          .limit(1);

        if (!activeAssign) {
          return { reassigned: false as const };
        }

        const nowRes = await tx.execute(sql`SELECT clock_timestamp() AS ts`);
        const now = new Date(String((nowRes.rows[0] as { ts: unknown }).ts));

        const updatedAssign = await tx
          .update(assignments)
          .set({ state: 'CANCELLED', endedAt: now })
          .where(and(eq(assignments.id, activeAssign.id), eq(assignments.state, 'ACTIVE')))
          .returning({ id: assignments.id });

        if (updatedAssign.length === 0) {
          return { reassigned: false as const };
        }

        await tx
          .update(riders)
          .set({ activeCount: sql`${riders.activeCount} - 1` })
          .where(and(eq(riders.id, row.riderId!), sql`${riders.activeCount} >= 1`));

        if (ord.batchId) {
          await tx.execute(sql`SELECT id FROM batches WHERE id = ${ord.batchId} FOR UPDATE`);
          const [batch] = await tx
            .select()
            .from(batches)
            .where(eq(batches.id, ord.batchId))
            .limit(1);
          if (batch && batch.state === 'ACTIVE') {
            const remainingStops = batch.routeStopsJson.filter((s) => s.order_id !== row.orderId);
            const remainingActiveRes = await tx.execute<{ cnt: number }>(sql`
              SELECT COUNT(*)::int AS cnt
              FROM assignments
              WHERE batch_id = ${ord.batchId}
                AND state = 'ACTIVE'
                AND order_id <> ${row.orderId}
            `);
            const remainingActive = remainingActiveRes.rows[0]?.cnt ?? 0;
            await tx
              .update(batches)
              .set({
                state: remainingActive === 0 ? 'COMPLETED' : 'ACTIVE',
                routeStopsJson: remainingActive === 0 ? [] : remainingStops,
                updatedAt: now,
              })
              .where(eq(batches.id, ord.batchId));
          }
        }

        const nextVersion = ord.version + 1;
        await tx
          .update(orders)
          .set({
            assignedRiderId: null,
            batchId: null,
            dispatchStatus: 'WAITING',
            lastDispatchReason: 'RIDER_OFFLINE_REASSIGNED',
            version: nextVersion,
            updatedAt: now,
          })
          .where(eq(orders.id, row.orderId));

        await tx.insert(orderEvents).values({
          orderId: row.orderId,
          eventType: 'OFFLINE_RIDER_REASSIGNED',
          fromStatus: 'READY',
          toStatus: 'READY',
          actorRole: 'system',
          orderVersion: nextVersion,
          metadataJson: {
            previous_rider_id: row.riderId,
            previous_assignment_id: activeAssign.id,
            offline_seconds: ageSec,
            reason_code: 'RIDER_OFFLINE_REASSIGNED',
            explanation: 'Assigned rider went offline before pickup; slot released and order re-queued for dispatch.',
          },
        });

        await queue.enqueueDispatchOrder(
          { orderId: row.orderId, round: ord.dispatchRound },
          {
            tx,
            priority: DISPATCH_PRIORITY.FRESH,
            singletonKey: `dispatch:${row.orderId}:offline-reassign:${activeAssign.id}`,
          },
        );

        return {
          reassigned: true as const,
          version: nextVersion,
        };
      }),
    ).catch((err) => {
      logger.error({ err, orderId: row.orderId }, 'Offline assigned rider recovery failed');
      return { reassigned: false as const };
    });

    if (txOut.reassigned) {
      await invalidateRiderActiveOrdersCache(row.riderId);
      await Promise.all([
        publishJson(RedisChannels.order(row.orderId), {
          type: 'dispatch',
          order_id: row.orderId,
          dispatch_status: 'WAITING',
          version: txOut.version,
          reason: 'RIDER_OFFLINE_REASSIGNED',
        }),
        publishJson(RedisChannels.opsDispatch(), {
          type: 'recovery_reassign',
          order_id: row.orderId,
          previous_rider_id: row.riderId,
          reason_code: 'RIDER_OFFLINE_REASSIGNED',
        }),
      ]);
      reassignedPrePickup += 1;
    }
  }

  return { reassignedPrePickup, flaggedInTransit };
}

export async function getRecentRecoveryEvents(limit = 40) {
  const db = getDb();
  const rows = await db
    .select({
      id: orderEvents.id,
      orderId: orderEvents.orderId,
      eventType: orderEvents.eventType,
      fromStatus: orderEvents.fromStatus,
      toStatus: orderEvents.toStatus,
      actorRole: orderEvents.actorRole,
      orderVersion: orderEvents.orderVersion,
      metadataJson: orderEvents.metadataJson,
      createdAt: orderEvents.createdAt,
    })
    .from(orderEvents)
    .where(inArray(orderEvents.eventType, [...RECOVERY_EVENT_TYPES]))
    .orderBy(desc(orderEvents.createdAt))
    .limit(limit);

  return {
    events: rows.map((r) => ({
      id: r.id,
      order_id: r.orderId,
      event_type: r.eventType,
      from_status: r.fromStatus,
      to_status: r.toStatus,
      actor_role: r.actorRole,
      order_version: r.orderVersion,
      metadata: r.metadataJson,
      created_at: r.createdAt.toISOString(),
    })),
  };
}

function humanizeDispatchReason(code: string | null, status: string, dispatchStatus: string): string {
  if (!code) {
    if (status === 'PICKED_UP') return 'Picked up and on the way to the customer.';
    if (status === 'DELIVERED') return 'Order delivered successfully.';
    if (status === 'CANCELLED') return 'Order was cancelled.';
    if (dispatchStatus === 'ASSIGNED') return 'Closest eligible rider accepted this delivery.';
    if (dispatchStatus === 'OFFERED') return 'Waiting for the offered rider to respond within 30 seconds.';
    if (dispatchStatus === 'WAITING') return 'Searching nearby online riders with available capacity.';
    return 'Waiting for the restaurant to mark this order ready.';
  }
  if (code === 'CLOSEST_ELIGIBLE_RIDER') return 'Closest eligible online rider selected.';
  if (code === 'CLOSEST_BATCH_COMPATIBLE_RIDER') return 'Closest compatible rider selected for a shared 2-order route.';
  if (code === 'ALL_RIDERS_CAPACITY_EXHAUSTED') return 'Nearby online riders were found, but all are currently at full capacity.';
  if (code === 'BATCH_ROUTE_INCOMPATIBLE') return 'Nearby busy riders could not batch this order within detour limits.';
  if (code === 'ALL_RIDERS_PAUSED') return 'Nearby online riders have paused incoming offers (break mode).';
  if (code === 'RIDER_ACCEPTANCE_TIMEOUT') return 'Previous offer expired after 30 seconds; searching the next closest rider.';
  if (code === 'RIDER_OFFLINE_REASSIGNED') return 'Previous rider went offline before pickup; order released and re-dispatched.';
  if (code === 'IN_TRANSIT_RIDER_OFFLINE') return 'Rider went offline after pickup; flagged for admin review (never auto-reassigned).';
  if (code === 'RIDER_RECONNECTED') return 'Assigned rider resumed GPS heartbeats.';
  if (code === 'NO_AVAILABLE_RIDER') return 'No eligible online rider available within the configured search radius.';
  if (code.startsWith('NO_RIDER_IN_')) return `No eligible rider found in ${code.replace('NO_RIDER_IN_', '')}; expanding search radius.`;
  return code;
}

export async function getOrderDispatchExplanation(orderId: string) {
  const db = getDb();
  const env = getEnv();

  const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order) {
    throw Errors.notFound('ORDER_NOT_FOUND', `Order ${orderId} not found`);
  }

  const [events, offerRows] = await Promise.all([
    db
      .select()
      .from(orderEvents)
      .where(eq(orderEvents.orderId, orderId))
      .orderBy(asc(orderEvents.id))
      .limit(100),
    db
      .select()
      .from(dispatchOffers)
      .where(eq(dispatchOffers.orderId, orderId))
      .orderBy(asc(dispatchOffers.attempt))
      .limit(50),
  ]);

  let assignedRiderGps: {
    rider_id: string;
    gps_status: string;
    gps_quality: string;
    accuracy_m: number | null;
    last_ping_age_seconds: number | null;
  } | null = null;
  if (order.assignedRiderId) {
    try {
      const hb = await getRiderHeartbeatStatus(order.assignedRiderId, env.RIDER_OFFLINE_SECONDS);
      assignedRiderGps = {
        rider_id: order.assignedRiderId,
        gps_status: hb.gpsStatus,
        gps_quality: hb.gpsQuality,
        accuracy_m: hb.accuracyM ?? null,
        last_ping_age_seconds: hb.ageMs !== null ? Math.round(hb.ageMs / 1000) : null,
      };
    } catch {
      assignedRiderGps = {
        rider_id: order.assignedRiderId,
        gps_status: 'UNKNOWN',
        gps_quality: 'UNKNOWN',
        accuracy_m: null,
        last_ping_age_seconds: null,
      };
    }
  }

  const dispatchTimeline = events
    .filter((e) =>
      [
        'STATUS_CHANGED',
        'OFFER_CREATED',
        'OFFER_ACCEPTED',
        'OFFER_EXPIRED',
        'OFFER_DECLINED',
        'OFFER_CANCELLED',
        'OFFLINE_RIDER_REASSIGNED',
        'IN_TRANSIT_RIDER_OFFLINE_FLAGGED',
        'ADMIN_REASSIGNED',
        'RIDER_RECONNECTED',
      ].includes(e.eventType),
    )
    .map((e) => ({
      id: e.id,
      event_type: e.eventType,
      actor_role: e.actorRole,
      from_status: e.fromStatus,
      to_status: e.toStatus,
      metadata: e.metadataJson,
      created_at: e.createdAt.toISOString(),
    }));

  return {
    order_id: order.id,
    status: order.status,
    dispatch_status: order.dispatchStatus,
    surge_multiplier: order.surgeMultiplier,
    dispatch_round: order.dispatchRound,
    dispatch_attempt: order.dispatchAttempt,
    last_dispatch_reason: order.lastDispatchReason,
    summary: humanizeDispatchReason(order.lastDispatchReason, order.status, order.dispatchStatus),
    assigned_rider_gps: assignedRiderGps,
    offers: offerRows.map((o) => ({
      offer_id: o.id,
      rider_id: o.riderId,
      state: o.state,
      round: o.round,
      attempt: o.attempt,
      distance_km: Number(o.distanceKm.toFixed(3)),
      reason: o.reason,
      offered_at: o.offeredAt.toISOString(),
      expires_at: o.expiresAt.toISOString(),
      responded_at: o.respondedAt?.toISOString() ?? null,
    })),
    timeline: dispatchTimeline,
  };
}
