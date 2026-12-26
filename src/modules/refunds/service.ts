import { and, asc, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import {
  complaintEvidence,
  orders,
  refundEvents,
  refunds,
  type ComplaintCategory,
  type RefundStatus,
  type RefundType,
} from '../../db/schema.js';
import { getDb, withDeadlockRetry } from '../../infra/db.js';
import { Errors } from '../../infra/errors.js';
import type { AuthClaims } from '../auth/jwt.js';
import { createNotification } from '../incidents/notifications.js';
import { majorToMinor, minorToMajor } from '../orders/money.js';
import { assertCanReadOrder } from '../orders/service.js';
import { evaluateRefundPolicy } from './policy.js';

const ACTIVE_RESERVED_STATUSES: RefundStatus[] = [
  'REQUESTED',
  'UNDER_REVIEW',
  'APPROVED',
  'PROCESSING',
  'REFUNDED',
];

const LEGAL_REFUND_TRANSITIONS: Record<RefundStatus, ReadonlySet<RefundStatus>> = {
  REQUESTED: new Set(['UNDER_REVIEW', 'APPROVED', 'REJECTED']),
  UNDER_REVIEW: new Set(['APPROVED', 'REJECTED']),
  APPROVED: new Set(['PROCESSING', 'REFUNDED', 'REJECTED']),
  PROCESSING: new Set(['REFUNDED', 'REJECTED']),
  REFUNDED: new Set([]),
  REJECTED: new Set(['UNDER_REVIEW']), // Allowed via customer appeal / admin reopen
};

export function serializeRefund(row: typeof refunds.$inferSelect) {
  return {
    id: row.id,
    order_id: row.orderId,
    incident_id: row.incidentId,
    evidence_id: row.evidenceId,
    customer_id: row.customerId,
    payment_amount: minorToMajor(row.paymentAmountMinor),
    payment_amount_minor: row.paymentAmountMinor.toString(),
    amount: minorToMajor(row.amountMinor),
    amount_minor: row.amountMinor.toString(),
    refund_type: row.refundType,
    affected_items: row.affectedItemsJson ?? [],
    complaint_category: row.complaintCategory,
    status: row.status,
    policy_decision: row.policyDecision,
    reason: row.reason,
    review_note: row.reviewNote,
    reviewed_by_user_id: row.reviewedByUserId,
    is_simulated: row.isSimulated,
    escalated: row.escalated,
    appeal_note: row.appealNote,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
    completed_at: row.completedAt?.toISOString() ?? null,
  };
}

export async function getOrderRefundSummary(orderId: string) {
  const db = getDb();
  const rows = await db
    .select()
    .from(refunds)
    .where(eq(refunds.orderId, orderId))
    .orderBy(desc(refunds.createdAt));

  let reservedOrRefundedMinor = 0n;
  let completedRefundedMinor = 0n;
  for (const r of rows) {
    if (ACTIVE_RESERVED_STATUSES.includes(r.status)) {
      reservedOrRefundedMinor += r.amountMinor;
    }
    if (r.status === 'REFUNDED') {
      completedRefundedMinor += r.amountMinor;
    }
  }

  return {
    refunds: rows.map(serializeRefund),
    reserved_or_refunded_minor: reservedOrRefundedMinor.toString(),
    reserved_or_refunded: minorToMajor(reservedOrRefundedMinor),
    completed_refunded_minor: completedRefundedMinor.toString(),
    completed_refunded: minorToMajor(completedRefundedMinor),
  };
}

/**
 * Deterministic, concurrency-safe mock refund request engine.
 * Locks the `orders` row `FOR UPDATE` so concurrent requests can NEVER exceed captured payment amount.
 * Food refunds NEVER mutate `orders.status` from `DELIVERED` to `CANCELLED`.
 */
export async function requestMockRefund(params: {
  claims: AuthClaims;
  orderId: string;
  complaintCategory: ComplaintCategory | string;
  requestedAmount?: number;
  affectedItemName?: string;
  incidentId?: string;
  evidenceId?: string;
  idempotencyKey: string;
  reason?: string;
}) {
  const { claims, orderId } = params;
  if (claims.role === 'demo_admin') {
    throw Errors.forbidden('DEMO_READ_ONLY', 'Read-only demo sessions cannot request refunds');
  }
  if (claims.role !== 'customer' && claims.role !== 'admin') {
    throw Errors.forbidden('FORBIDDEN_ROLE', 'Only the order customer or admin can request a refund');
  }

  const key = params.idempotencyKey.trim();
  if (key.length === 0 || key.length > 128) {
    throw Errors.unprocessable('INVALID_IDEMPOTENCY_KEY', 'Valid idempotency key is required');
  }

  const db = getDb();

  const result = await withDeadlockRetry(() =>
    db.transaction(async (tx) => {
      // Strict lock order: lock order row FIRST to serialize all concurrent refunds on this order.
      await tx.execute(sql`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`);
      const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1);
      if (!order) {
        throw Errors.notFound('ORDER_NOT_FOUND', `Order ${orderId} not found`);
      }
      if (claims.role === 'customer' && order.customerId !== claims.actorId) {
        throw Errors.forbidden('FORBIDDEN_ORDER_ACCESS', 'You can only request refunds for your own orders');
      }

      // Idempotency check
      const [existingByKey] = await tx
        .select()
        .from(refunds)
        .where(and(eq(refunds.orderId, orderId), eq(refunds.idempotencyKey, key)))
        .limit(1);
      if (existingByKey) {
        return { refund: existingByKey, replayed: true };
      }

      // Compute currently reserved + completed refunds under the orders row lock
      const existingOrderRefunds = await tx
        .select()
        .from(refunds)
        .where(eq(refunds.orderId, orderId));

      let reservedMinor = 0n;
      for (const r of existingOrderRefunds) {
        if (ACTIVE_RESERVED_STATUSES.includes(r.status)) reservedMinor += r.amountMinor;
      }

      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000);
      const [recentCountRow] = await tx
        .select({ cnt: sql<number>`COUNT(*)::int` })
        .from(refunds)
        .where(and(eq(refunds.customerId, order.customerId), gte(refunds.createdAt, sevenDaysAgo)));

      // Determine requested amount strictly from persisted order items/total (never trust arbitrary negative/over-balance amounts)
      let requestedMinor = 0n;
      const affectedItems: Array<{ name: string; qty: number; amount_minor: string }> = [];

      if (params.affectedItemName && Array.isArray(order.itemsJson) && order.itemsJson.length > 0) {
        const needle = params.affectedItemName.trim().toLowerCase();
        const match = order.itemsJson.find((i) => i.name.toLowerCase().includes(needle));
        if (match) {
          const lineMinor = match.line_total_minor
            ? BigInt(match.line_total_minor)
            : majorToMinor(match.price) * BigInt(match.qty);
          requestedMinor = lineMinor;
          affectedItems.push({ name: match.name, qty: match.qty, amount_minor: lineMinor.toString() });
        }
      }

      if (params.requestedAmount !== undefined) {
        const supplied = majorToMinor(params.requestedAmount);
        if (supplied <= 0n) {
          throw Errors.unprocessable('INVALID_REFUND_AMOUNT', 'Refund amount must be greater than zero');
        }
        const remaining = order.totalMinor > reservedMinor ? order.totalMinor - reservedMinor : 0n;
        if (supplied > remaining) {
          throw Errors.conflict(
            'REFUND_EXCEEDS_BALANCE',
            `Requested refund (₹${minorToMajor(supplied)}) exceeds remaining refundable balance (₹${minorToMajor(remaining)}).`,
            { requested_minor: supplied.toString(), remaining_minor: remaining.toString() },
          );
        }
        requestedMinor = supplied;
      }

      let evidenceRow: typeof complaintEvidence.$inferSelect | undefined;
      if (params.evidenceId) {
        const [ev] = await tx
          .select()
          .from(complaintEvidence)
          .where(and(eq(complaintEvidence.id, params.evidenceId), eq(complaintEvidence.orderId, orderId)))
          .limit(1);
        evidenceRow = ev;
      }

      const policy = evaluateRefundPolicy({
        orderStatus: order.status,
        paymentStatus: order.paymentStatus,
        orderTotalMinor: order.totalMinor,
        existingReservedOrRefundedMinor: reservedMinor,
        requestedAmountMinor: requestedMinor,
        complaintCategory: params.complaintCategory,
        orderTimestamp: order.deliveredAt ?? order.placedAt,
        recentCustomerRefundCount7d: recentCountRow?.cnt ?? 0,
        existingComplaintCountOnOrder: existingOrderRefunds.length,
        evidenceAnalysis: evidenceRow?.aiAnalysisJson ?? null,
        hasEvidence: Boolean(evidenceRow),
      });

      if (!policy.eligible && policy.decision === 'REJECTED') {
        throw Errors.conflict('REFUND_NOT_ELIGIBLE', policy.reason, {
          policy_clause: policy.policyClause,
          remaining_minor: policy.remainingRefundableMinor.toString(),
        });
      }

      const amountMinor = policy.recommendedAmountMinor;
      if (amountMinor <= 0n || reservedMinor + amountMinor > order.totalMinor) {
        throw Errors.conflict(
          'REFUND_EXCEEDS_BALANCE',
          'Insufficient refundable balance remaining on this order',
        );
      }

      const refundType: RefundType =
        amountMinor === order.totalMinor ? 'FULL' : 'PARTIAL_ITEM';

      // Auto-approved simulated refunds progress through APPROVED -> PROCESSING -> REFUNDED immediately.
      const isAuto = policy.decision === 'AUTO_APPROVED';
      const now = new Date();
      const initialStatus: RefundStatus = isAuto ? 'REFUNDED' : 'UNDER_REVIEW';

      const [created] = await tx
        .insert(refunds)
        .values({
          orderId,
          incidentId: params.incidentId ?? evidenceRow?.incidentId ?? null,
          evidenceId: evidenceRow?.id ?? null,
          customerId: order.customerId,
          paymentAmountMinor: order.totalMinor,
          amountMinor,
          refundType,
          affectedItemsJson: affectedItems,
          complaintCategory: params.complaintCategory,
          status: initialStatus,
          policyDecision: policy.decision,
          reason: params.reason?.trim() || policy.reason,
          idempotencyKey: key,
          isSimulated: true,
          escalated: !isAuto,
          completedAt: isAuto ? now : null,
          updatedAt: now,
        })
        .returning();

      const steps: Array<{ from: RefundStatus | null; to: RefundStatus; msg: string }> = isAuto
        ? [
            { from: null, to: 'REQUESTED', msg: `Simulated refund requested (${params.complaintCategory}).` },
            { from: 'REQUESTED', to: 'APPROVED', msg: policy.reason },
            { from: 'APPROVED', to: 'PROCESSING', msg: 'Processing simulated mock refund.' },
            { from: 'PROCESSING', to: 'REFUNDED', msg: 'Simulated mock refund completed (no real money moved).' },
          ]
        : [
            { from: null, to: 'REQUESTED', msg: `Refund requested (${params.complaintCategory}).` },
            { from: 'REQUESTED', to: 'UNDER_REVIEW', msg: policy.reason },
          ];

      for (const s of steps) {
        await tx.insert(refundEvents).values({
          refundId: created!.id,
          fromStatus: s.from,
          toStatus: s.to,
          actorId: claims.actorId,
          actorRole: claims.role,
          message: s.msg,
        });
      }

      return { refund: created!, replayed: false, policy };
    }),
  );

  if (!result.replayed) {
    void createNotification({
      recipientUserId: null,
      recipientRole: 'admin',
      orderId,
      type: result.refund.status === 'UNDER_REVIEW' ? 'refund.review_required' : 'refund.auto_approved',
      title:
        result.refund.status === 'UNDER_REVIEW'
          ? `Refund Review Needed (${params.complaintCategory})`
          : `Auto Simulated Refund ₹${minorToMajor(result.refund.amountMinor)}`,
      body: `Order #${orderId.slice(0, 6).toUpperCase()} — ${result.refund.policyDecision}.`,
      severity: result.refund.status === 'UNDER_REVIEW' ? 'warning' : 'info',
    });
  }

  return {
    refund: serializeRefund(result.refund),
    replayed: result.replayed,
  };
}

/**
 * Genuine `admin` only refund transition (demo_admin is strictly blocked).
 */
export async function transitionRefundState(params: {
  claims: AuthClaims;
  refundId: string;
  toStatus: RefundStatus;
  reviewNote?: string;
}) {
  if (params.claims.role !== 'admin') {
    throw Errors.forbidden(
      'FORBIDDEN_ROLE',
      'Only genuine administrators may approve, reject, or process refunds',
    );
  }

  const db = getDb();
  const updated = await withDeadlockRetry(() =>
    db.transaction(async (tx) => {
      const [existingRef] = await tx
        .select()
        .from(refunds)
        .where(eq(refunds.id, params.refundId))
        .limit(1);
      if (!existingRef) {
        throw Errors.notFound('REFUND_NOT_FOUND', `Refund ${params.refundId} not found`);
      }

      // Always lock order row first for consistent lock ordering
      await tx.execute(sql`SELECT id FROM orders WHERE id = ${existingRef.orderId} FOR UPDATE`);
      await tx.execute(sql`SELECT id FROM refunds WHERE id = ${params.refundId} FOR UPDATE`);

      const [row] = await tx
        .select()
        .from(refunds)
        .where(eq(refunds.id, params.refundId))
        .limit(1);
      if (!row) throw Errors.notFound('REFUND_NOT_FOUND', 'Refund not found');

      if (!LEGAL_REFUND_TRANSITIONS[row.status]?.has(params.toStatus)) {
        throw Errors.conflict(
          'INVALID_REFUND_TRANSITION',
          `Cannot transition refund from ${row.status} to ${params.toStatus}`,
          { from: row.status, to: params.toStatus },
        );
      }

      // Re-validate refundable balance when re-entering an active reserved status (e.g. REJECTED -> UNDER_REVIEW).
      if (
        !ACTIVE_RESERVED_STATUSES.includes(row.status) &&
        ACTIVE_RESERVED_STATUSES.includes(params.toStatus)
      ) {
        const [orderRow] = await tx
          .select({ totalMinor: orders.totalMinor })
          .from(orders)
          .where(eq(orders.id, row.orderId))
          .limit(1);
        if (!orderRow) throw Errors.notFound('ORDER_NOT_FOUND', 'Order not found');
        const otherRefunds = await tx
          .select({ amountMinor: refunds.amountMinor, status: refunds.status })
          .from(refunds)
          .where(eq(refunds.orderId, row.orderId));
        const otherReservedMinor = otherRefunds
          .filter((r) => ACTIVE_RESERVED_STATUSES.includes(r.status))
          .reduce((sum, r) => sum + r.amountMinor, 0n);
        if (otherReservedMinor + row.amountMinor > orderRow.totalMinor) {
          throw Errors.conflict(
            'REFUND_EXCEEDS_BALANCE',
            'Reopening this refund would exceed the remaining refundable order balance',
          );
        }
      }

      const now = new Date();
      const [saved] = await tx
        .update(refunds)
        .set({
          status: params.toStatus,
          reviewNote: params.reviewNote?.trim() || row.reviewNote,
          reviewedByUserId: params.claims.actorId,
          completedAt: params.toStatus === 'REFUNDED' ? now : row.completedAt,
          updatedAt: now,
        })
        .where(eq(refunds.id, row.id))
        .returning();

      await tx.insert(refundEvents).values({
        refundId: row.id,
        fromStatus: row.status,
        toStatus: params.toStatus,
        actorId: params.claims.actorId,
        actorRole: 'admin',
        message:
          params.reviewNote?.trim() ||
          (params.toStatus === 'REFUNDED'
            ? 'Simulated mock refund completed by administrator.'
            : `Refund moved from ${row.status} to ${params.toStatus}.`),
      });

      return saved!;
    }),
  );

  void createNotification({
    recipientUserId: updated.customerId,
    recipientRole: 'customer',
    orderId: updated.orderId,
    type: 'refund.updated',
    title: `Simulated Refund ${updated.status.replaceAll('_', ' ')}`,
    body: `Order #${updated.orderId.slice(0, 6).toUpperCase()} — ₹${minorToMajor(updated.amountMinor)} (${updated.status}).`,
    severity: updated.status === 'REJECTED' ? 'warning' : 'info',
  });

  return { refund: serializeRefund(updated) };
}

export async function appealRefund(params: {
  claims: AuthClaims;
  refundId: string;
  appealNote: string;
}) {
  if (params.claims.role === 'demo_admin') {
    throw Errors.forbidden('DEMO_READ_ONLY', 'Read-only demo sessions cannot appeal refunds');
  }
  const db = getDb();
  const updated = await withDeadlockRetry(() =>
    db.transaction(async (tx) => {
      const [refMeta] = await tx
        .select({ id: refunds.id, orderId: refunds.orderId })
        .from(refunds)
        .where(eq(refunds.id, params.refundId))
        .limit(1);
      if (!refMeta) throw Errors.notFound('REFUND_NOT_FOUND', 'Refund not found');

      // Consistent lock order: orders -> refunds
      const [orderRow] = await tx
        .select({ id: orders.id, totalMinor: orders.totalMinor })
        .from(orders)
        .where(eq(orders.id, refMeta.orderId))
        .for('update');
      const [row] = await tx
        .select()
        .from(refunds)
        .where(eq(refunds.id, params.refundId))
        .for('update');
      if (!row || !orderRow) throw Errors.notFound('REFUND_NOT_FOUND', 'Refund not found');
      if (params.claims.role !== 'admin' && row.customerId !== params.claims.actorId) {
        throw Errors.forbidden('FORBIDDEN_ORDER_ACCESS', 'You can only appeal your own refund');
      }
      if (row.status !== 'REJECTED') {
        throw Errors.conflict('APPEAL_NOT_ALLOWED', 'Only rejected refunds can be appealed');
      }

      const otherRefunds = await tx
        .select({ amountMinor: refunds.amountMinor, status: refunds.status })
        .from(refunds)
        .where(eq(refunds.orderId, row.orderId));
      const reservedMinor = otherRefunds
        .filter((r) => ACTIVE_RESERVED_STATUSES.includes(r.status))
        .reduce((sum, r) => sum + r.amountMinor, 0n);
      if (reservedMinor + row.amountMinor > orderRow.totalMinor) {
        throw Errors.conflict(
          'REFUND_EXCEEDS_BALANCE',
          'Appealing this refund would exceed the remaining refundable order balance',
        );
      }

      const [saved] = await tx
        .update(refunds)
        .set({
          status: 'UNDER_REVIEW',
          escalated: true,
          appealNote: params.appealNote.trim(),
          updatedAt: new Date(),
        })
        .where(eq(refunds.id, row.id))
        .returning();

      await tx.insert(refundEvents).values({
        refundId: row.id,
        fromStatus: 'REJECTED',
        toStatus: 'UNDER_REVIEW',
        actorId: params.claims.actorId,
        actorRole: params.claims.role,
        message: `Customer appealed decision: ${params.appealNote.trim().slice(0, 300)}`,
      });
      return saved!;
    }),
  );
  return { refund: serializeRefund(updated) };
}

export async function listOrderRefunds(claims: AuthClaims, orderId: string) {
  const db = getDb();
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order) throw Errors.notFound('ORDER_NOT_FOUND', 'Order not found');
  if (claims.role !== 'admin' && (claims.role !== 'customer' || order.customerId !== claims.actorId)) {
    throw Errors.forbidden(
      'FORBIDDEN_ORDER_ACCESS',
      'Only the owning customer or an administrator may access order refund records',
    );
  }

  const summary = await getOrderRefundSummary(orderId);
  const refundIds = summary.refunds.map((r) => r.id);
  const events =
    refundIds.length > 0
      ? await db
          .select()
          .from(refundEvents)
          .where(inArray(refundEvents.refundId, refundIds))
          .orderBy(asc(refundEvents.id))
      : [];

  return {
    ...summary,
    events: events.map((e) => ({
      id: e.id,
      refund_id: e.refundId,
      from_status: e.fromStatus,
      to_status: e.toStatus,
      actor_role: e.actorRole,
      message: e.message,
      created_at: e.createdAt.toISOString(),
    })),
  };
}

export async function listAdminRefunds(claims: AuthClaims, status?: RefundStatus, limit = 100) {
  if (claims.role !== 'admin') {
    throw Errors.forbidden('FORBIDDEN_ROLE', 'Only genuine administrators can access the refund review queue');
  }
  const db = getDb();
  const rows = await db
    .select()
    .from(refunds)
    .where(status ? eq(refunds.status, status) : undefined)
    .orderBy(desc(refunds.updatedAt))
    .limit(limit);
  return { refunds: rows.map(serializeRefund) };
}
