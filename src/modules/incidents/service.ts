import { and, asc, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { getEnv } from '../../config/env.js';
import {
  assignments,
  batches,
  dispatchOffers,
  incidentEvents,
  incidents,
  orderEvents,
  orders,
  restaurants,
  riders,
  type IncidentSeverity,
  type IncidentState,
} from '../../db/schema.js';
import { getDb, withDeadlockRetry } from '../../infra/db.js';
import { Errors } from '../../infra/errors.js';
import { DISPATCH_PRIORITY, getDispatchQueue } from '../../infra/queue.js';
import { publishJson, RedisChannels } from '../../infra/redis.js';
import type { AuthClaims } from '../auth/jwt.js';
import {
  getRiderHeartbeatStatus,
  invalidateRiderActiveOrdersCache,
} from '../locations/service.js';
import { authorizeTrackingOrder } from '../tracking/service.js';
import { createNotification } from './notifications.js';
import {
  canTransitionIncident,
  defaultSeverityForCategory,
  isCategoryAllowedForRole,
  OPEN_INCIDENT_STATES,
} from './stateMachine.js';

export function formatIncidentRow(r: typeof incidents.$inferSelect) {
  return {
    id: r.id,
    order_id: r.orderId,
    reporter_user_id: r.reporterUserId,
    reporter_role: r.reporterRole,
    category: r.category,
    description: r.description,
    severity: r.severity,
    state: r.state,
    source: r.source,
    observation_type: r.observationType,
    suspected_cause: r.suspectedCause,
    resolution_note: r.resolutionNote,
    resolved_by_user_id: r.resolvedByUserId,
    resolved_at: r.resolvedAt?.toISOString() ?? null,
    closed_at: r.closedAt?.toISOString() ?? null,
    created_at: r.createdAt.toISOString(),
    updated_at: r.updatedAt.toISOString(),
  };
}

async function getOrderParticipantUsers(orderId: string): Promise<{
  customerUserId: string;
  restaurantOwnerUserId: string;
  assignedRiderUserId: string | null;
}> {
  const db = getDb();
  const [ord] = await db
    .select({
      customerId: orders.customerId,
      restOwner: restaurants.ownerUserId,
      riderUserId: riders.userId,
    })
    .from(orders)
    .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
    .leftJoin(riders, eq(orders.assignedRiderId, riders.id))
    .where(eq(orders.id, orderId))
    .limit(1);

  if (!ord) throw Errors.notFound('ORDER_NOT_FOUND', `Order ${orderId} not found`);
  return {
    customerUserId: ord.customerId,
    restaurantOwnerUserId: ord.restOwner,
    assignedRiderUserId: ord.riderUserId ?? null,
  };
}

/**
 * Create a user-reported or admin-created incident.
 * Never modifies the underlying order status machine.
 * Uses partial unique index (`uq_open_incident_dedupe`) to stop duplicate open reports.
 */
export async function createIncident(params: {
  claims: AuthClaims;
  orderId: string;
  category: string;
  description: string;
  severity?: IncidentSeverity;
}) {
  const { claims, orderId, category, description } = params;
  if (claims.role === 'demo_admin') {
    throw Errors.forbidden('DEMO_READ_ONLY', 'Read-only demo sessions cannot create incidents');
  }
  await authorizeTrackingOrder(claims, orderId);

  if (!isCategoryAllowedForRole(claims.role, category)) {
    throw Errors.unprocessable(
      'INVALID_INCIDENT_CATEGORY',
      `Category "${category}" is not permitted for role "${claims.role}"`,
    );
  }

  const db = getDb();
  const [ord] = await db.select({ status: orders.status }).from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!ord) throw Errors.notFound('ORDER_NOT_FOUND', `Order ${orderId} not found`);

  const severity =
    claims.role === 'admin' && params.severity
      ? params.severity
      : defaultSeverityForCategory(category, ord.status);

  const dedupeKey = `user:${orderId}:${claims.actorId}:${category}`;

  // Check if an identical open incident already exists for this order+actor+category
  const [existing] = await db
    .select()
    .from(incidents)
    .where(
      and(
        eq(incidents.dedupeKey, dedupeKey),
        inArray(incidents.state, OPEN_INCIDENT_STATES),
      ),
    )
    .limit(1);

  if (existing) {
    throw Errors.conflict(
      'DUPLICATE_OPEN_INCIDENT',
      'An open incident of this category already exists for this order.',
      { incident_id: existing.id, state: existing.state },
    );
  }

  let created: typeof incidents.$inferSelect | undefined;
  try {
    created = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(incidents)
        .values({
          orderId,
          reporterUserId: claims.actorId,
          reporterRole: claims.role,
          category,
          description: description.trim(),
          severity,
          state: 'OPEN',
          source: 'USER_REPORTED',
          observationType: 'REPORTED',
          dedupeKey,
        })
        .returning();

      if (!row) throw new Error('Failed to create incident');

      await tx.insert(incidentEvents).values({
        incidentId: row.id,
        eventType: 'CREATED',
        fromState: null,
        toState: 'OPEN',
        actorId: claims.actorId,
        actorRole: claims.role,
        message: `Issue reported (${category.replaceAll('_', ' ')})`,
        metadataJson: { source: 'USER_REPORTED', severity },
      });

      return row;
    });
  } catch (err: unknown) {
    const pgCode = (err as { code?: string; cause?: { code?: string } })?.code ??
      (err as { cause?: { code?: string } })?.cause?.code;
    if (pgCode === '23505') {
      throw Errors.conflict(
        'DUPLICATE_OPEN_INCIDENT',
        'An open incident of this category already exists for this order.',
      );
    }
    throw err;
  }

  if (!created) throw new Error('Incident creation failed');

  // Notify admins of new user-reported incident
  void createNotification({
    recipientUserId: null,
    recipientRole: 'admin',
    orderId,
    incidentId: created.id,
    type: 'incident.created',
    title: `New ${severity} Incident: ${category.replaceAll('_', ' ')}`,
    body: `Order #${orderId.slice(0, 6).toUpperCase()} — reported by ${claims.role}.`,
    severity: severity === 'CRITICAL' ? 'critical' : severity === 'HIGH' ? 'warning' : 'info',
  });

  // Notify ops stream too
  void publishJson(RedisChannels.opsDispatch(), {
    type: 'incident_created',
    incident_id: created.id,
    order_id: orderId,
    category,
    severity,
    state: 'OPEN',
  });

  return formatIncidentRow(created);
}

export async function listIncidents(params: {
  claims: AuthClaims;
  state?: IncidentState;
  severity?: IncidentSeverity;
  category?: string;
  search?: string;
  from?: string;
  to?: string;
  limit: number;
}) {
  const { claims } = params;
  const db = getDb();
  const conds = [];

  if (claims.role !== 'admin') {
    // Strictly scope non-admin listing to incidents reported by this actor
    // OR belonging to orders the actor participates in.
    conds.push(eq(incidents.reporterUserId, claims.actorId));
  }
  if (params.state) conds.push(eq(incidents.state, params.state));
  if (params.severity) conds.push(eq(incidents.severity, params.severity));
  if (params.category) conds.push(eq(incidents.category, params.category));
  if (params.from) conds.push(gte(incidents.createdAt, new Date(`${params.from}T00:00:00.000Z`)));
  if (params.to) {
    const end = new Date(`${params.to}T00:00:00.000Z`);
    end.setUTCDate(end.getUTCDate() + 1);
    conds.push(lt(incidents.createdAt, end));
  }

  const rows = await db
    .select()
    .from(incidents)
    .where(conds.length > 0 ? and(...conds) : undefined)
    .orderBy(desc(incidents.updatedAt))
    .limit(params.limit);

  const q = params.search?.trim().toLowerCase() ?? '';
  const filtered = q
    ? rows.filter(
        (r) =>
          r.id.toLowerCase().includes(q) ||
          r.orderId.toLowerCase().includes(q) ||
          r.category.toLowerCase().includes(q) ||
          r.description.toLowerCase().includes(q),
      )
    : rows;

  const summary = {
    open: 0,
    critical: 0,
    needs_attention: 0,
    resolved: 0,
  };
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
    incidents: filtered.map(formatIncidentRow),
    summary,
  };
}

export async function listOrderIncidents(claims: AuthClaims, orderId: string) {
  await authorizeTrackingOrder(claims, orderId);
  const db = getDb();
  const conds = [eq(incidents.orderId, orderId)];
  if (claims.role !== 'admin') {
    // Non-admins only see reports they personally submitted (never internal ops alerts or other actors' notes).
    conds.push(eq(incidents.source, 'USER_REPORTED'));
    conds.push(eq(incidents.reporterUserId, claims.actorId));
  }
  const rows = await db
    .select()
    .from(incidents)
    .where(and(...conds))
    .orderBy(desc(incidents.createdAt))
    .limit(50);

  return { incidents: rows.map(formatIncidentRow) };
}

export async function getIncidentDetail(claims: AuthClaims, incidentId: string) {
  const db = getDb();
  const env = getEnv();

  const [inc] = await db.select().from(incidents).where(eq(incidents.id, incidentId)).limit(1);
  if (!inc) throw Errors.notFound('INCIDENT_NOT_FOUND', `Incident ${incidentId} not found`);

  await authorizeTrackingOrder(claims, inc.orderId);

  const [timeline, [ord]] = await Promise.all([
    db
      .select()
      .from(incidentEvents)
      .where(eq(incidentEvents.incidentId, incidentId))
      .orderBy(asc(incidentEvents.id))
      .limit(100),
    db
      .select()
      .from(orders)
      .where(eq(orders.id, inc.orderId))
      .limit(1),
  ]);

  const base = {
    incident: formatIncidentRow(inc),
    audit_timeline: timeline.map((e) => ({
      id: e.id,
      event_type: e.eventType,
      from_state: e.fromState,
      to_state: e.toState,
      actor_role: e.actorRole,
      message: e.message,
      metadata: claims.role === 'admin' ? e.metadataJson : {},
      created_at: e.createdAt.toISOString(),
    })),
    order: ord
      ? {
          id: ord.id,
          status: ord.status,
          payment_status: ord.paymentStatus,
          dispatch_status: ord.dispatchStatus,
          assigned_rider_id: ord.assignedRiderId,
          batch_id: ord.batchId,
          placed_at: ord.placedAt.toISOString(),
          accepted_at: ord.acceptedAt?.toISOString() ?? null,
          ready_at: ord.readyAt?.toISOString() ?? null,
          picked_up_at: ord.pickedUpAt?.toISOString() ?? null,
          delivered_at: ord.deliveredAt?.toISOString() ?? null,
          cancelled_at: ord.cancelledAt?.toISOString() ?? null,
        }
      : null,
  };

  if (claims.role !== 'admin') {
    return base;
  }

  let riderTelemetry: {
    rider_id: string;
    gps_status: string;
    gps_quality: string;
    accuracy_m: number | null;
    last_ping_age_seconds: number | null;
    stationary_seconds: number | null;
  } | null = null;

  if (ord?.assignedRiderId) {
    try {
      const hb = await getRiderHeartbeatStatus(ord.assignedRiderId, env.RIDER_OFFLINE_SECONDS);
      riderTelemetry = {
        rider_id: ord.assignedRiderId,
        gps_status: hb.gpsStatus,
        gps_quality: hb.gpsQuality,
        accuracy_m: hb.accuracyM ?? null,
        last_ping_age_seconds: hb.ageMs !== null ? Math.round(hb.ageMs / 1000) : null,
        stationary_seconds: hb.stationarySeconds ?? null,
      };
    } catch {
      riderTelemetry = null;
    }
  }

  const dispatchHistory = await db
    .select()
    .from(orderEvents)
    .where(eq(orderEvents.orderId, inc.orderId))
    .orderBy(asc(orderEvents.id))
    .limit(50);

  return {
    ...base,
    rider_telemetry: riderTelemetry,
    dispatch_events: dispatchHistory.map((e) => ({
      id: e.id,
      event_type: e.eventType,
      from_status: e.fromStatus,
      to_status: e.toStatus,
      actor_role: e.actorRole,
      metadata: e.metadataJson,
      created_at: e.createdAt.toISOString(),
    })),
  };
}

export async function transitionIncidentState(params: {
  claims: AuthClaims;
  incidentId: string;
  toState: IncidentState;
  note?: string;
}) {
  if (params.claims.role !== 'admin') {
    throw Errors.forbidden('FORBIDDEN_ROLE', 'Only admins can change incident lifecycle state');
  }

  const db = getDb();
  const updated = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM incidents WHERE id = ${params.incidentId} FOR UPDATE`);
    const [inc] = await tx.select().from(incidents).where(eq(incidents.id, params.incidentId)).limit(1);
    if (!inc) throw Errors.notFound('INCIDENT_NOT_FOUND', `Incident ${params.incidentId} not found`);

    if (inc.state === params.toState) {
      throw Errors.conflict(
        'INCIDENT_ALREADY_IN_STATE',
        `Incident is already in state ${inc.state}`,
      );
    }

    if (!canTransitionIncident(inc.state, params.toState)) {
      throw Errors.conflict(
        'INVALID_INCIDENT_TRANSITION',
        `Illegal incident transition: ${inc.state} -> ${params.toState}`,
        { from_state: inc.state, to_state: params.toState },
      );
    }

    const now = new Date();
    const isResolved = params.toState === 'RESOLVED';
    const isClosed = params.toState === 'CLOSED';
    const [row] = await tx
      .update(incidents)
      .set({
        state: params.toState,
        resolutionNote: isResolved || isClosed ? (params.note ?? inc.resolutionNote) : inc.resolutionNote,
        resolvedByUserId: isResolved ? params.claims.actorId : inc.resolvedByUserId,
        resolvedAt: isResolved ? now : inc.resolvedAt,
        closedAt: isClosed ? now : inc.closedAt,
        updatedAt: now,
      })
      .where(eq(incidents.id, inc.id))
      .returning();

    await tx.insert(incidentEvents).values({
      incidentId: inc.id,
      eventType: 'STATE_CHANGED',
      fromState: inc.state,
      toState: params.toState,
      actorId: params.claims.actorId,
      actorRole: 'admin',
      message: params.note?.trim() || `Incident moved from ${inc.state} to ${params.toState}`,
      metadataJson: {},
    });

    return { prevState: inc.state, row: row! };
  });

  // Notify reporter of status change (scoped strictly to reporter!)
  if (updated.row.reporterUserId) {
    void createNotification({
      recipientUserId: updated.row.reporterUserId,
      recipientRole: updated.row.reporterRole as 'customer' | 'restaurant' | 'rider' | 'admin',
      orderId: updated.row.orderId,
      incidentId: updated.row.id,
      type: 'incident.updated',
      title: `Issue Update: ${params.toState.replaceAll('_', ' ')}`,
      body: params.note?.trim() || `Your reported issue moved to ${params.toState.replaceAll('_', ' ')}.`,
      severity: params.toState === 'RESOLVED' ? 'info' : 'warning',
    });
  }

  void publishJson(RedisChannels.opsDispatch(), {
    type: 'incident_updated',
    incident_id: updated.row.id,
    order_id: updated.row.orderId,
    state: updated.row.state,
  });

  return formatIncidentRow(updated.row);
}

export async function addIncidentNote(params: {
  claims: AuthClaims;
  incidentId: string;
  message: string;
}) {
  const db = getDb();
  const [inc] = await db.select().from(incidents).where(eq(incidents.id, params.incidentId)).limit(1);
  if (!inc) throw Errors.notFound('INCIDENT_NOT_FOUND', `Incident ${params.incidentId} not found`);

  await authorizeTrackingOrder(params.claims, inc.orderId);

  const [ev] = await db
    .insert(incidentEvents)
    .values({
      incidentId: inc.id,
      eventType: 'NOTE_ADDED',
      fromState: inc.state,
      toState: inc.state,
      actorId: params.claims.actorId,
      actorRole: params.claims.role,
      message: params.message.trim(),
      metadataJson: {},
    })
    .returning();

  await db
    .update(incidents)
    .set({ updatedAt: new Date() })
    .where(eq(incidents.id, inc.id));

  // Notify opposite party (if admin notes, notify reporter; if reporter notes, notify admin)
  if (params.claims.role === 'admin' && inc.reporterUserId) {
    void createNotification({
      recipientUserId: inc.reporterUserId,
      recipientRole: inc.reporterRole as 'customer' | 'restaurant' | 'rider' | 'admin',
      orderId: inc.orderId,
      incidentId: inc.id,
      type: 'incident.note',
      title: 'Support Update on Your Issue',
      body: params.message.trim().slice(0, 200),
      severity: 'info',
    });
  } else if (params.claims.role !== 'admin') {
    void createNotification({
      recipientUserId: null,
      recipientRole: 'admin',
      orderId: inc.orderId,
      incidentId: inc.id,
      type: 'incident.note',
      title: `New Note from ${params.claims.role}`,
      body: `Order #${inc.orderId.slice(0, 6).toUpperCase()}: ${params.message.trim().slice(0, 160)}`,
      severity: 'info',
    });
  }

  return {
    id: ev!.id,
    incident_id: inc.id,
    event_type: ev!.eventType,
    actor_role: ev!.actorRole,
    message: ev!.message,
    created_at: ev!.createdAt.toISOString(),
  };
}

/**
 * Safely triggers pre-pickup (READY) reassignment for an incident's order.
 * Strictly blocks PICKED_UP orders (escalates for human review instead).
 */
export async function triggerIncidentReassignment(params: {
  claims: AuthClaims;
  incidentId: string;
  reason?: string;
}) {
  if (params.claims.role !== 'admin') {
    throw Errors.forbidden('FORBIDDEN_ROLE', 'Only admins can trigger reassignment from an incident');
  }

  const db = getDb();
  const queue = getDispatchQueue();
  const [inc] = await db.select().from(incidents).where(eq(incidents.id, params.incidentId)).limit(1);
  if (!inc) throw Errors.notFound('INCIDENT_NOT_FOUND', `Incident ${params.incidentId} not found`);

  const reason = params.reason?.trim() || `INCIDENT_REASSIGN_${inc.id.slice(0, 8)}`;

  const txResult = await withDeadlockRetry(() =>
    db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM orders WHERE id = ${inc.orderId} FOR UPDATE`);
      const [order] = await tx.select().from(orders).where(eq(orders.id, inc.orderId)).limit(1);
      if (!order) throw Errors.notFound('ORDER_NOT_FOUND', `Order ${inc.orderId} not found`);
      if (order.status !== 'READY') {
        throw Errors.conflict(
          'CANNOT_REASSIGN_ORDER',
          `Only READY (pre-pickup) orders can be reassigned automatically (current status: ${order.status}). Escalate in-transit orders for manual support.`,
        );
      }

      const pendingOffers = await tx
        .select({ id: dispatchOffers.id, riderId: dispatchOffers.riderId })
        .from(dispatchOffers)
        .where(and(eq(dispatchOffers.orderId, inc.orderId), eq(dispatchOffers.state, 'PENDING')));
      const activeAssigns = await tx
        .select({ id: assignments.id, riderId: assignments.riderId })
        .from(assignments)
        .where(and(eq(assignments.orderId, inc.orderId), eq(assignments.state, 'ACTIVE')));

      const riderIds = Array.from(
        new Set([...pendingOffers.map((o) => o.riderId), ...activeAssigns.map((a) => a.riderId)]),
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
        await tx
          .update(dispatchOffers)
          .set({ state: 'CANCELLED', respondedAt: now, reason })
          .where(inArray(dispatchOffers.id, pendingOffers.map((o) => o.id).sort()));
        for (const o of pendingOffers) {
          await tx
            .update(riders)
            .set({ reservedCount: sql`${riders.reservedCount} - 1` })
            .where(and(eq(riders.id, o.riderId), sql`${riders.reservedCount} >= 1`));
        }
      }

      if (activeAssigns.length > 0) {
        await tx
          .update(assignments)
          .set({ state: 'CANCELLED', endedAt: now })
          .where(inArray(assignments.id, activeAssigns.map((a) => a.id).sort()));
        for (const a of activeAssigns) {
          await tx
            .update(riders)
            .set({ activeCount: sql`${riders.activeCount} - 1` })
            .where(and(eq(riders.id, a.riderId), sql`${riders.activeCount} >= 1`));
        }
      }

      if (order.batchId) {
        await tx.execute(sql`SELECT id FROM batches WHERE id = ${order.batchId} FOR UPDATE`);
        const [batch] = await tx.select().from(batches).where(eq(batches.id, order.batchId)).limit(1);
        if (batch && batch.state === 'ACTIVE') {
          const remainingStops = batch.routeStopsJson.filter((s) => s.order_id !== inc.orderId);
          const remRes = await tx.execute<{ cnt: number }>(sql`
            SELECT COUNT(*)::int AS cnt FROM assignments
            WHERE batch_id = ${order.batchId} AND state = 'ACTIVE' AND order_id <> ${inc.orderId}
          `);
          const rem = remRes.rows[0]?.cnt ?? 0;
          await tx
            .update(batches)
            .set({
              state: rem === 0 ? 'COMPLETED' : 'ACTIVE',
              routeStopsJson: rem === 0 ? [] : remainingStops,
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
        .where(eq(orders.id, inc.orderId));

      await tx.insert(orderEvents).values({
        orderId: inc.orderId,
        eventType: 'ADMIN_REASSIGNED',
        fromStatus: order.status,
        toStatus: order.status,
        actorId: params.claims.actorId,
        actorRole: 'admin',
        orderVersion: nextVersion,
        metadataJson: { reason, incident_id: inc.id },
      });

      await tx.insert(incidentEvents).values({
        incidentId: inc.id,
        eventType: 'REASSIGNMENT_TRIGGERED',
        fromState: inc.state,
        toState: inc.state === 'OPEN' ? 'IN_PROGRESS' : inc.state,
        actorId: params.claims.actorId,
        actorRole: 'admin',
        message: 'Pre-pickup reassignment triggered; order returned to dispatch queue.',
        metadataJson: { affected_riders: riderIds.length, order_version: nextVersion },
      });

      if (inc.state === 'OPEN' || inc.state === 'ACKNOWLEDGED') {
        await tx
          .update(incidents)
          .set({ state: 'IN_PROGRESS', updatedAt: now })
          .where(eq(incidents.id, inc.id));
      }

      await queue.enqueueDispatchOrder(
        { orderId: inc.orderId, round: order.dispatchRound },
        { tx, priority: DISPATCH_PRIORITY.FRESH, singletonKey: `dispatch:${inc.orderId}:inc:${Date.now()}` },
      );

      return { order_id: inc.orderId, status: order.status, version: nextVersion, affected_rider_ids: riderIds };
    }),
  );

  await Promise.all(txResult.affected_rider_ids.map((rid) => invalidateRiderActiveOrdersCache(rid)));

  const participants = await getOrderParticipantUsers(inc.orderId).catch(() => null);
  if (participants) {
    void createNotification({
      recipientUserId: participants.restaurantOwnerUserId,
      recipientRole: 'restaurant',
      orderId: inc.orderId,
      incidentId: inc.id,
      type: 'dispatch.reassigned',
      title: 'Delivery Partner Being Reassigned',
      body: `Order #${inc.orderId.slice(0, 6).toUpperCase()} is being matched to a new delivery partner.`,
      severity: 'warning',
    });
  }

  return {
    incident_id: inc.id,
    order_id: txResult.order_id,
    order_status: txResult.status,
    dispatch_status: 'WAITING',
    order_version: txResult.version,
  };
}
