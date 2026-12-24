import { and, eq, inArray, sql } from 'drizzle-orm';
import { getEnv } from '../../config/env.js';
import {
  dispatchOffers,
  incidentEvents,
  incidents,
  orders,
  restaurants,
  type IncidentSeverity,
} from '../../db/schema.js';
import { getDb } from '../../infra/db.js';
import { logger } from '../../infra/logger.js';
import { getRedis, publishJson, RedisChannels, RedisKeys } from '../../infra/redis.js';
import { getRiderHeartbeatStatus } from '../locations/service.js';
import { classifyDelayReason } from '../support/delayClassifier.js';
import { createNotification } from './notifications.js';
import { OPEN_INCIDENT_STATES } from './stateMachine.js';

export interface ProactiveDetectionSummary {
  created: number;
  autoRecovered: number;
}

interface CandidateAlert {
  category: string;
  severity: IncidentSeverity;
  description: string;
  suspectedCause: string;
}

async function openProactiveIncident(params: {
  orderId: string;
  alert: CandidateAlert;
}): Promise<boolean> {
  const dedupeKey = `auto:${params.orderId}:${params.alert.category}`;
  const db = getDb();

  // Cooldown guard in Valkey so rapid reconciler ticks never churn resolved incidents.
  try {
    const ok = await getRedis().set(RedisKeys.incidentCooldown(dedupeKey), '1', 'EX', 120, 'NX');
    if (ok !== 'OK') return false;
  } catch {
    // DB partial unique index still enforces zero duplicate open incidents.
  }

  try {
    const inserted = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(incidents)
        .values({
          orderId: params.orderId,
          reporterUserId: null,
          reporterRole: 'system',
          category: params.alert.category,
          description: params.alert.description,
          severity: params.alert.severity,
          state: 'OPEN',
          source: 'PROACTIVE_SYSTEM',
          observationType: 'OBSERVED',
          suspectedCause: params.alert.suspectedCause,
          dedupeKey,
        })
        .onConflictDoNothing()
        .returning();

      if (!row) return null;

      await tx.insert(incidentEvents).values({
        incidentId: row.id,
        eventType: 'CREATED',
        fromState: null,
        toState: 'OPEN',
        actorId: null,
        actorRole: 'system',
        message: `Proactive alert detected: ${params.alert.description}`,
        metadataJson: {
          source: 'PROACTIVE_SYSTEM',
          observation_type: 'OBSERVED',
          suspected_cause: params.alert.suspectedCause,
          dedupe_key: dedupeKey,
        },
      });
      return row;
    });

    if (!inserted) return false;

    void createNotification({
      recipientUserId: null,
      recipientRole: 'admin',
      orderId: params.orderId,
      incidentId: inserted.id,
      type: 'incident.proactive_alert',
      title: `${inserted.severity} Alert: ${inserted.category.replaceAll('_', ' ')}`,
      body: inserted.description,
      severity:
        inserted.severity === 'CRITICAL'
          ? 'critical'
          : inserted.severity === 'HIGH'
            ? 'warning'
            : 'info',
    });

    void publishJson(RedisChannels.opsDispatch(), {
      type: 'incident_created',
      incident_id: inserted.id,
      order_id: params.orderId,
      category: inserted.category,
      severity: inserted.severity,
      state: 'OPEN',
    });
    return true;
  } catch (err) {
    logger.warn({ err, dedupeKey }, 'Proactive incident insert skipped');
    return false;
  }
}

async function resolveProactiveIncident(dedupeKey: string, reason: string): Promise<boolean> {
  const db = getDb();
  const res = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(incidents)
      .set({
        state: 'RESOLVED',
        resolutionNote: reason,
        resolvedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(incidents.dedupeKey, dedupeKey),
          eq(incidents.source, 'PROACTIVE_SYSTEM'),
          inArray(incidents.state, OPEN_INCIDENT_STATES),
        ),
      )
      .returning({ id: incidents.id, orderId: incidents.orderId, state: incidents.state });

    if (!row) return false;

    await tx.insert(incidentEvents).values({
      incidentId: row.id,
      eventType: 'AUTO_RECOVERED',
      fromState: 'OPEN',
      toState: 'RESOLVED',
      actorId: null,
      actorRole: 'system',
      message: reason,
      metadataJson: { dedupe_key: dedupeKey },
    });
    return true;
  });
  return res;
}

/**
 * Bounded proactive incident detector executed by the 15s reconciler.
 * Reuses existing `classifyDelayReason()` and Valkey heartbeat status.
 * Never creates incidents per GPS ping; auto-recovers cleared system alerts.
 */
export async function runProactiveIncidentDetection(): Promise<ProactiveDetectionSummary> {
  const env = getEnv();
  if (!env.ENABLE_PROACTIVE_INCIDENTS) {
    return { created: 0, autoRecovered: 0 };
  }

  const db = getDb();
  let created = 0;
  let autoRecovered = 0;

  // 1. Auto-resolve open PROACTIVE_SYSTEM incidents whose orders reached terminal states.
  const terminalAuto = await db
    .select({
      id: incidents.id,
      orderId: incidents.orderId,
      dedupeKey: incidents.dedupeKey,
      orderStatus: orders.status,
    })
    .from(incidents)
    .innerJoin(orders, eq(incidents.orderId, orders.id))
    .where(
      and(
        eq(incidents.source, 'PROACTIVE_SYSTEM'),
        inArray(incidents.state, OPEN_INCIDENT_STATES),
        inArray(orders.status, ['DELIVERED', 'CANCELLED']),
      ),
    )
    .limit(50);

  for (const row of terminalAuto) {
    if (!row.dedupeKey) continue;
    const ok = await resolveProactiveIncident(
      row.dedupeKey,
      `Auto-recovered: order reached terminal status ${row.orderStatus}.`,
    );
    if (ok) autoRecovered += 1;
  }

  // 2. Bounded scan of currently active orders updated within last 6 hours.
  const activeOrders = await db
    .select({
      order: orders,
      restLat: restaurants.lat,
      restLng: restaurants.lng,
    })
    .from(orders)
    .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
    .where(
      and(
        inArray(orders.status, ['ACCEPTED', 'READY', 'PICKED_UP']),
        sql`${orders.updatedAt} >= clock_timestamp() - interval '6 hours'`,
      ),
    )
    .limit(80);

  if (activeOrders.length === 0) return { created, autoRecovered };

  const orderIds = activeOrders.map((r) => r.order.id);
  const expRows = await db
    .select({ orderId: dispatchOffers.orderId, cnt: sql<number>`COUNT(*)::int` })
    .from(dispatchOffers)
    .where(and(inArray(dispatchOffers.orderId, orderIds), eq(dispatchOffers.state, 'EXPIRED')))
    .groupBy(dispatchOffers.orderId);
  const expMap = new Map(expRows.map((e) => [e.orderId, e.cnt]));

  for (const { order, restLat, restLng } of activeOrders) {
    const expiredCount = expMap.get(order.id) ?? 0;
    let hb: { isOnline: boolean; ageSeconds: number | null; stationarySeconds?: number | null } | null = null;
    if (order.assignedRiderId) {
      try {
        const s = await getRiderHeartbeatStatus(order.assignedRiderId, env.RIDER_OFFLINE_SECONDS);
        hb = {
          isOnline: s.isOnline,
          ageSeconds: s.ageMs !== null ? Math.round(s.ageMs / 1000) : null,
          stationarySeconds: s.stationarySeconds ?? null,
        };
      } catch {
        hb = null; // Never falsely raise offline alerts during Valkey blip.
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
      expiredOfferCount: expiredCount,
      hasActiveAssignment: Boolean(order.assignedRiderId),
      riderHeartbeat: hb,
      restaurantCoords: { lat: restLat, lng: restLng },
      dropoffCoords: { lat: order.deliveryLat, lng: order.deliveryLng },
    });

    const activeCategories = new Set<string>();
    const alerts: CandidateAlert[] = [];

    if (order.status === 'ACCEPTED' && delay.code === 'RESTAURANT_DELAY') {
      activeCategories.add('EXCESSIVE_PREP_TIME');
      alerts.push({
        category: 'EXCESSIVE_PREP_TIME',
        severity: delay.severity === 'high' ? 'HIGH' : 'MEDIUM',
        description: `Order has stayed in preparation for ${delay.elapsed_seconds}s (SLA: ${delay.threshold_seconds}s).`,
        suspectedCause: 'Suspected kitchen backlog (observed prep timestamp exceeded SLA).',
      });
    }

    if (order.status === 'READY' && !order.assignedRiderId) {
      const waitSec = order.readyAt ? Math.round((Date.now() - order.readyAt.getTime()) / 1000) : 0;
      if (waitSec >= env.INCIDENT_READY_WAIT_SECONDS) {
        activeCategories.add('READY_WAIT_TOO_LONG');
        alerts.push({
          category: 'READY_WAIT_TOO_LONG',
          severity: waitSec >= env.INCIDENT_READY_WAIT_SECONDS * 2 ? 'HIGH' : 'MEDIUM',
          description: `READY order waiting ${waitSec}s for a rider assignment.`,
          suspectedCause: order.lastDispatchReason ?? 'No rider accepted yet within wait threshold.',
        });
      }
      if (
        order.lastDispatchReason === 'NO_AVAILABLE_RIDER' ||
        order.lastDispatchReason === 'ALL_RIDERS_CAPACITY_EXHAUSTED'
      ) {
        activeCategories.add('NO_ELIGIBLE_RIDER');
        alerts.push({
          category: 'NO_ELIGIBLE_RIDER',
          severity: 'HIGH',
          description:
            order.lastDispatchReason === 'ALL_RIDERS_CAPACITY_EXHAUSTED'
              ? 'All nearby delivery partners are currently at full capacity.'
              : 'No eligible delivery partners are currently online nearby.',
          suspectedCause: `Local rider supply shortage (${order.lastDispatchReason}).`,
        });
      }
      if (expiredCount >= env.INCIDENT_REPEATED_EXPIRY_COUNT) {
        activeCategories.add('REPEATED_OFFER_EXPIRATIONS');
        alerts.push({
          category: 'REPEATED_OFFER_EXPIRATIONS',
          severity: 'HIGH',
          description: `${expiredCount} consecutive dispatch offers expired without acceptance.`,
          suspectedCause: 'Nearby riders may be busy, offline, or declining pickup area.',
        });
      }
    }

    if (order.assignedRiderId && hb && !hb.isOnline) {
      activeCategories.add('RIDER_OFFLINE_ASSIGNED');
      alerts.push({
        category: 'RIDER_OFFLINE_ASSIGNED',
        severity: order.status === 'PICKED_UP' ? 'CRITICAL' : 'HIGH',
        description:
          order.status === 'PICKED_UP'
            ? `In-transit assigned rider silent for ${hb.ageSeconds ?? '60+'}s after PICKED_UP — human review required (auto-reassignment blocked).`
            : `Pre-pickup assigned rider silent for ${hb.ageSeconds ?? '60+'}s.`,
        suspectedCause: 'Suspected device connectivity loss, battery drain, or app closed.',
      });
    }

    if (
      order.status === 'PICKED_UP' &&
      hb?.isOnline &&
      typeof hb.stationarySeconds === 'number' &&
      hb.stationarySeconds >= env.INCIDENT_STATIONARY_SECONDS
    ) {
      activeCategories.add('RIDER_STATIONARY');
      alerts.push({
        category: 'RIDER_STATIONARY',
        severity: hb.stationarySeconds >= env.INCIDENT_STATIONARY_SECONDS * 2 ? 'HIGH' : 'MEDIUM',
        description: `Assigned rider has remained stationary (~16m) for ${hb.stationarySeconds}s during active delivery.`,
        suspectedCause: 'Suspected stop, traffic wait, or handoff delay (cause unverified).',
      });
    }

    if (order.status === 'PICKED_UP' && delay.code === 'DELIVERY_DELAY' && !activeCategories.has('RIDER_STATIONARY')) {
      activeCategories.add('DELIVERY_ETA_EXCEEDED');
      alerts.push({
        category: 'DELIVERY_ETA_EXCEEDED',
        severity: delay.severity === 'high' ? 'HIGH' : 'MEDIUM',
        description: delay.evidence,
        suspectedCause: 'Delivery exceeded static baseline ETA + SLA buffer.',
      });
    }

    for (const alert of alerts) {
      if (await openProactiveIncident({ orderId: order.id, alert })) {
        created += 1;
      }
    }

    // Auto-resolve previously raised alerts for this order that are no longer active
    for (const cat of [
      'READY_WAIT_TOO_LONG',
      'NO_ELIGIBLE_RIDER',
      'RIDER_OFFLINE_ASSIGNED',
      'RIDER_STATIONARY',
    ]) {
      if (!activeCategories.has(cat)) {
        const ok = await resolveProactiveIncident(
          `auto:${order.id}:${cat}`,
          `Auto-recovered: observed condition ${cat} cleared.`,
        );
        if (ok) autoRecovered += 1;
      }
    }
  }

  return { created, autoRecovered };
}
