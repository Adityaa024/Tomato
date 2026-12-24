import { and, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { getEnv } from '../../config/env.js';
import {
  assignments,
  dispatchOffers,
  orders,
  restaurants,
  riders,
  riderSessions,
  users,
} from '../../db/schema.js';
import { getDb, getPool } from '../../infra/db.js';
import { Errors } from '../../infra/errors.js';
import { getRedis } from '../../infra/redis.js';
import type { AuthClaims } from '../auth/jwt.js';
import { getRiderHeartbeatStatus } from '../locations/service.js';
import { minorToMajor } from '../orders/money.js';
import { haversineKm } from '../tracking/eta.js';

export type DatePreset = 'today' | '7d' | '30d' | 'custom';
export type SupportedTz = 'Asia/Kolkata' | 'UTC';

export const MAX_ANALYTICS_RANGE_DAYS = 90;
export const MAX_CSV_EXPORT_ROWS = 5000;

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function tzOffsetMs(tz: SupportedTz): number {
  return tz === 'Asia/Kolkata' ? IST_OFFSET_MS : 0;
}

function formatDateInTz(utcMs: number, tz: SupportedTz): string {
  const shifted = new Date(utcMs + tzOffsetMs(tz));
  return shifted.toISOString().slice(0, 10);
}

function parseYmdToStartUtc(ymd: string, tz: SupportedTz): Date {
  if (!DATE_RE.test(ymd)) {
    throw Errors.unprocessable('INVALID_DATE_RANGE', `Date must be in YYYY-MM-DD format (got "${ymd}")`);
  }
  const [y, m, d] = ymd.split('-').map(Number);
  const utcMidnight = Date.UTC(y!, m! - 1, d!, 0, 0, 0, 0);
  const check = new Date(utcMidnight);
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== m! - 1 ||
    check.getUTCDate() !== d
  ) {
    throw Errors.unprocessable('INVALID_DATE_RANGE', `Invalid calendar date "${ymd}"`);
  }
  return new Date(utcMidnight - tzOffsetMs(tz));
}

export interface ResolvedDateRange {
  preset: DatePreset;
  tz: SupportedTz;
  from: string;
  to: string;
  startUtc: Date;
  endUtcExclusive: Date;
  days: string[];
}

/**
 * Resolves a date preset or custom range into exact half-open UTC boundaries `[startUtc, endUtcExclusive)`
 * aligned to midnight in the requested timezone (default `Asia/Kolkata`).
 */
export function resolveDateRange(params: {
  preset?: DatePreset;
  from?: string;
  to?: string;
  tz?: SupportedTz;
}): ResolvedDateRange {
  const tz: SupportedTz = params.tz ?? 'Asia/Kolkata';
  const preset: DatePreset = params.preset ?? (params.from || params.to ? 'custom' : '7d');
  const todayYmd = formatDateInTz(Date.now(), tz);

  let fromYmd: string;
  let toYmd: string;

  if (preset === 'custom') {
    if (!params.from || !params.to) {
      throw Errors.unprocessable(
        'INVALID_DATE_RANGE',
        'Both "from" and "to" (YYYY-MM-DD) are required for custom date ranges',
      );
    }
    fromYmd = params.from;
    toYmd = params.to;
  } else if (preset === 'today') {
    fromYmd = todayYmd;
    toYmd = todayYmd;
  } else if (preset === '30d') {
    const todayStart = parseYmdToStartUtc(todayYmd, tz).getTime();
    fromYmd = formatDateInTz(todayStart - 29 * DAY_MS, tz);
    toYmd = todayYmd;
  } else {
    const todayStart = parseYmdToStartUtc(todayYmd, tz).getTime();
    fromYmd = formatDateInTz(todayStart - 6 * DAY_MS, tz);
    toYmd = todayYmd;
  }

  const startUtc = parseYmdToStartUtc(fromYmd, tz);
  const endDayStartUtc = parseYmdToStartUtc(toYmd, tz);
  if (startUtc.getTime() > endDayStartUtc.getTime()) {
    throw Errors.unprocessable('INVALID_DATE_RANGE', '"from" date must be on or before "to" date');
  }

  const dayCount = Math.round((endDayStartUtc.getTime() - startUtc.getTime()) / DAY_MS) + 1;
  if (dayCount > MAX_ANALYTICS_RANGE_DAYS) {
    throw Errors.unprocessable(
      'DATE_RANGE_TOO_LARGE',
      `Date range cannot exceed ${MAX_ANALYTICS_RANGE_DAYS} days (requested ${dayCount})`,
    );
  }

  const endUtcExclusive = new Date(endDayStartUtc.getTime() + DAY_MS);
  const days: string[] = [];
  for (let i = 0; i < dayCount; i++) {
    days.push(formatDateInTz(startUtc.getTime() + i * DAY_MS, tz));
  }

  return { preset, tz, from: fromYmd, to: toYmd, startUtc, endUtcExclusive, days };
}

function assertRiderAccess(claims: AuthClaims, riderId: string): void {
  if (claims.role === 'admin') return;
  if (claims.role === 'rider' && claims.riderId === riderId) return;
  if (claims.role !== 'rider') {
    throw Errors.forbidden('FORBIDDEN_ROLE', 'Only riders or admins can access rider analytics');
  }
  throw Errors.forbidden('FORBIDDEN_RIDER_ACCESS', 'Riders may only access their own analytics');
}

/**
 * Formula-injection-safe CSV cell encoder.
 * Prefixes cells starting with `=`, `+`, `-`, `@`, `\t`, or `\r` with a single quote
 * so spreadsheet applications never evaluate untrusted strings as formulas.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    str = `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildCsv(headers: string[], rows: unknown[][]): string {
  const lines = [headers.map(csvCell).join(',')];
  for (const r of rows) {
    lines.push(r.map(csvCell).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

function safeRatePct(num: number, den: number): number | null {
  if (den <= 0) return null;
  return Number(((num / den) * 100).toFixed(1));
}

function clipSessionSecondsByDay(
  sessions: Array<{ startedAt: Date; lastPingAt: Date; endedAt: Date | null }>,
  range: ResolvedDateRange,
): { totalSeconds: number; byDay: Map<string, number> } {
  const nowMs = Date.now();
  const rangeStartMs = range.startUtc.getTime();
  const rangeEndMs = range.endUtcExclusive.getTime();
  const byDay = new Map<string, number>();
  let totalMs = 0;

  for (const s of sessions) {
    const startMs = Math.max(s.startedAt.getTime(), rangeStartMs);
    // Open session stops at last_ping_at (bounded to <= now) — never counts idle gaps!
    const rawEndMs = s.endedAt ? s.endedAt.getTime() : Math.min(s.lastPingAt.getTime(), nowMs);
    const endMs = Math.min(Math.max(rawEndMs, s.startedAt.getTime()), rangeEndMs);
    if (endMs <= startMs) continue;

    totalMs += endMs - startMs;
    // Slice across day boundaries in the requested timezone.
    let cursor = startMs;
    while (cursor < endMs) {
      const ymd = formatDateInTz(cursor, range.tz);
      const dayStartMs = parseYmdToStartUtc(ymd, range.tz).getTime();
      const nextDayMs = dayStartMs + DAY_MS;
      const segEnd = Math.min(endMs, nextDayMs);
      const sec = Math.max(0, Math.round((segEnd - cursor) / 1000));
      byDay.set(ymd, (byDay.get(ymd) ?? 0) + sec);
      cursor = nextDayMs;
    }
  }

  return { totalSeconds: Math.round(totalMs / 1000), byDay };
}

export async function getRiderPerformance(params: {
  claims: AuthClaims;
  riderId: string;
  preset?: DatePreset;
  from?: string;
  to?: string;
  tz?: SupportedTz;
}) {
  assertRiderAccess(params.claims, params.riderId);
  const range = resolveDateRange(params);
  const db = getDb();

  const [riderExists] = await db
    .select({ id: riders.id })
    .from(riders)
    .where(eq(riders.id, params.riderId))
    .limit(1);
  if (!riderExists) {
    throw Errors.notFound('RIDER_NOT_FOUND', `Rider ${params.riderId} not found`);
  }

  const cacheKey = `analytics:rider:${params.riderId}:${range.tz}:${range.from}:${range.to}`;
  try {
    const cached = await getRedis().get(cacheKey);
    if (cached) return JSON.parse(cached);
  } catch {
    // Non-fatal cache miss
  }

  const [assignRows, offerRows, sessionRows] = await Promise.all([
    db
      .select({
        assignmentState: assignments.state,
        acceptedAt: assignments.acceptedAt,
        endedAt: assignments.endedAt,
        orderStatus: orders.status,
        batchId: orders.batchId,
        pickedUpAt: orders.pickedUpAt,
        deliveredAt: orders.deliveredAt,
        cancelledAt: orders.cancelledAt,
      })
      .from(assignments)
      .innerJoin(orders, eq(assignments.orderId, orders.id))
      .where(
        and(
          eq(assignments.riderId, params.riderId),
          sql`(
            (${orders.deliveredAt} >= ${range.startUtc} AND ${orders.deliveredAt} < ${range.endUtcExclusive})
            OR (${orders.cancelledAt} >= ${range.startUtc} AND ${orders.cancelledAt} < ${range.endUtcExclusive})
            OR (${assignments.acceptedAt} >= ${range.startUtc} AND ${assignments.acceptedAt} < ${range.endUtcExclusive})
          )`,
        ),
      ),
    db
      .select({
        state: dispatchOffers.state,
        offeredAt: dispatchOffers.offeredAt,
      })
      .from(dispatchOffers)
      .where(
        and(
          eq(dispatchOffers.riderId, params.riderId),
          gte(dispatchOffers.offeredAt, range.startUtc),
          lt(dispatchOffers.offeredAt, range.endUtcExclusive),
        ),
      ),
    db
      .select({
        startedAt: riderSessions.startedAt,
        lastPingAt: riderSessions.lastPingAt,
        endedAt: riderSessions.endedAt,
      })
      .from(riderSessions)
      .where(
        and(
          eq(riderSessions.riderId, params.riderId),
          lt(riderSessions.startedAt, range.endUtcExclusive),
          sql`COALESCE(${riderSessions.endedAt}, ${riderSessions.lastPingAt}) >= ${range.startUtc}`,
        ),
      ),
  ]);

  let completedDeliveries = 0;
  let batchedDeliveries = 0;
  let orderCancelledCount = 0;
  let reassignedCount = 0;
  const pickupDurations: number[] = [];
  const deliveryDurations: number[] = [];

  const dailyMap = new Map<
    string,
    {
      completed: number;
      accepted: number;
      declined: number;
      expired: number;
      delDurations: number[];
    }
  >();
  for (const d of range.days) {
    dailyMap.set(d, { completed: 0, accepted: 0, declined: 0, expired: 0, delDurations: [] });
  }

  const startMs = range.startUtc.getTime();
  const endMs = range.endUtcExclusive.getTime();

  for (const a of assignRows) {
    if (
      a.orderStatus === 'DELIVERED' &&
      a.assignmentState !== 'CANCELLED' &&
      a.deliveredAt &&
      a.deliveredAt.getTime() >= startMs &&
      a.deliveredAt.getTime() < endMs
    ) {
      completedDeliveries += 1;
      if (a.batchId) batchedDeliveries += 1;
      const dayKey = formatDateInTz(a.deliveredAt.getTime(), range.tz);
      const bucket = dailyMap.get(dayKey);
      if (bucket) bucket.completed += 1;

      if (a.pickedUpAt && a.pickedUpAt.getTime() >= a.acceptedAt.getTime()) {
        pickupDurations.push(Math.round((a.pickedUpAt.getTime() - a.acceptedAt.getTime()) / 1000));
      }
      if (a.pickedUpAt && a.deliveredAt.getTime() >= a.pickedUpAt.getTime()) {
        const dur = Math.round((a.deliveredAt.getTime() - a.pickedUpAt.getTime()) / 1000);
        deliveryDurations.push(dur);
        if (bucket) bucket.delDurations.push(dur);
      }
    } else if (
      a.orderStatus === 'CANCELLED' &&
      a.cancelledAt &&
      a.cancelledAt.getTime() >= startMs &&
      a.cancelledAt.getTime() < endMs
    ) {
      orderCancelledCount += 1;
    } else if (
      a.assignmentState === 'CANCELLED' &&
      a.orderStatus !== 'CANCELLED' &&
      a.endedAt &&
      a.endedAt.getTime() >= startMs &&
      a.endedAt.getTime() < endMs
    ) {
      reassignedCount += 1;
    }
  }

  let acceptedOffers = 0;
  let declinedOffers = 0;
  let expiredOffers = 0;
  for (const o of offerRows) {
    const dayKey = formatDateInTz(o.offeredAt.getTime(), range.tz);
    const bucket = dailyMap.get(dayKey);
    if (o.state === 'ACCEPTED') {
      acceptedOffers += 1;
      if (bucket) bucket.accepted += 1;
    } else if (o.state === 'DECLINED') {
      declinedOffers += 1;
      if (bucket) bucket.declined += 1;
    } else if (o.state === 'EXPIRED') {
      expiredOffers += 1;
      if (bucket) bucket.expired += 1;
    }
  }

  const offerDenominator = acceptedOffers + declinedOffers + expiredOffers;
  const { totalSeconds: onlineDurationSeconds, byDay: onlineByDay } = clipSessionSecondsByDay(
    sessionRows,
    range,
  );

  const avg = (arr: number[]) =>
    arr.length > 0 ? Math.round(arr.reduce((s, v) => s + v, 0) / arr.length) : null;

  const response = {
    rider_id: params.riderId,
    range: {
      preset: range.preset,
      from: range.from,
      to: range.to,
      timezone: range.tz,
      start_utc: range.startUtc.toISOString(),
      end_utc_exclusive: range.endUtcExclusive.toISOString(),
    },
    metrics: {
      completed_deliveries: completedDeliveries,
      accepted_offers: acceptedOffers,
      declined_offers: declinedOffers,
      expired_offers: expiredOffers,
      acceptance_rate_pct: safeRatePct(acceptedOffers, offerDenominator),
      avg_pickup_seconds: avg(pickupDurations),
      avg_delivery_seconds: avg(deliveryDurations),
      batched_deliveries: batchedDeliveries,
      batch_utilization_pct: safeRatePct(batchedDeliveries, completedDeliveries),
      online_duration_seconds: onlineDurationSeconds,
      order_cancelled_count: orderCancelledCount,
      reassigned_count: reassignedCount,
    },
    definitions: {
      online_duration:
        'Sum of durable rider sessions clipped to the date window; open sessions stop at their last server-verified GPS ping so offline gaps and downtime are excluded.',
      acceptance_rate:
        'Accepted offers divided by (accepted + declined + expired offers). Displays null when no offers reached a response or timeout.',
      avg_pickup_duration: 'Average seconds from offer acceptance to PICKED_UP confirmation.',
      avg_delivery_duration: 'Average seconds from PICKED_UP confirmation to DELIVERED.',
    },
    daily: range.days.map((date) => {
      const b = dailyMap.get(date)!;
      return {
        date,
        completed_deliveries: b.completed,
        online_seconds: onlineByDay.get(date) ?? 0,
        accepted_offers: b.accepted,
        declined_offers: b.declined,
        expired_offers: b.expired,
        avg_delivery_seconds: avg(b.delDurations),
      };
    }),
    generated_at: new Date().toISOString(),
  };

  try {
    await getRedis().set(cacheKey, JSON.stringify(response), 'EX', 10);
  } catch {
    // Non-fatal
  }

  return response;
}

export async function getRiderHistoryPaginated(params: {
  claims: AuthClaims;
  riderId: string;
  filter: 'all' | 'delivered' | 'batched' | 'cancelled' | 'reassigned';
  search?: string;
  page: number;
  limit: number;
  preset?: DatePreset;
  from?: string;
  to?: string;
  tz?: SupportedTz;
}) {
  assertRiderAccess(params.claims, params.riderId);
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

  const range =
    params.preset || params.from || params.to
      ? resolveDateRange({ preset: params.preset, from: params.from, to: params.to, tz: params.tz })
      : null;

  const baseConds = [eq(assignments.riderId, params.riderId)];
  if (range) {
    baseConds.push(
      sql`(
        (${orders.deliveredAt} >= ${range.startUtc} AND ${orders.deliveredAt} < ${range.endUtcExclusive})
        OR (${orders.cancelledAt} >= ${range.startUtc} AND ${orders.cancelledAt} < ${range.endUtcExclusive})
        OR (${assignments.acceptedAt} >= ${range.startUtc} AND ${assignments.acceptedAt} < ${range.endUtcExclusive})
      )`,
    );
  }

  const rows = await db
    .select({
      assignmentId: assignments.id,
      assignmentState: assignments.state,
      acceptedAt: assignments.acceptedAt,
      assignmentEndedAt: assignments.endedAt,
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
    })
    .from(assignments)
    .innerJoin(orders, eq(assignments.orderId, orders.id))
    .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
    .where(
      and(
        ...baseConds,
        sql`(${orders.status} IN ('DELIVERED','CANCELLED') OR ${assignments.state} = 'CANCELLED')`,
      ),
    )
    .orderBy(desc(assignments.acceptedAt))
    .limit(MAX_CSV_EXPORT_ROWS);

  let completedCount = 0;
  let batchedCount = 0;
  let cancelledCount = 0;
  let reassignedCount = 0;
  const tripDurations: number[] = [];

  const allItems = rows.map((r) => {
    const isReassigned = r.assignmentState === 'CANCELLED' && r.status !== 'CANCELLED';
    const isDeliveredByThisRider = r.status === 'DELIVERED' && r.assignmentState !== 'CANCELLED';
    const durationSec =
      isDeliveredByThisRider && r.pickedUpAt && r.deliveredAt
        ? Math.max(0, Math.round((r.deliveredAt.getTime() - r.pickedUpAt.getTime()) / 1000))
        : null;

    if (isDeliveredByThisRider) {
      completedCount += 1;
      if (durationSec !== null) tripDurations.push(durationSec);
      if (r.batchId) batchedCount += 1;
    } else if (r.status === 'CANCELLED') {
      cancelledCount += 1;
    } else if (isReassigned) {
      reassignedCount += 1;
    }

    const distanceKm = Number(
      (haversineKm(r.restLat, r.restLng, r.deliveryLat, r.deliveryLng) * env.ETA_ROAD_FACTOR).toFixed(2),
    );

    return {
      id: r.orderId,
      assignment_id: r.assignmentId,
      assignment_state: r.assignmentState,
      reassigned: isReassigned,
      status: r.status,
      restaurant_name: r.restaurantName,
      total: minorToMajor(r.totalMinor),
      currency: r.currency,
      batch_id: r.batchId ?? null,
      is_batched: Boolean(r.batchId),
      distance_km: distanceKm,
      delivery_address: r.deliveryAddress ?? null,
      assigned_at: r.acceptedAt.toISOString(),
      picked_up_at: r.pickedUpAt?.toISOString() ?? null,
      delivered_at: isDeliveredByThisRider ? (r.deliveredAt?.toISOString() ?? null) : null,
      cancelled_at: r.cancelledAt?.toISOString() ?? null,
      ended_at: r.assignmentEndedAt?.toISOString() ?? null,
      duration_seconds: durationSec,
    };
  });

  const q = params.search?.trim().toLowerCase() ?? '';
  const filtered = allItems.filter((item) => {
    if (params.filter === 'delivered' && (item.status !== 'DELIVERED' || item.reassigned)) return false;
    if (params.filter === 'cancelled' && item.status !== 'CANCELLED') return false;
    if (params.filter === 'batched' && (!item.is_batched || item.reassigned)) return false;
    if (params.filter === 'reassigned' && !item.reassigned) return false;
    if (!q) return true;
    return (
      item.id.toLowerCase().includes(q) ||
      item.restaurant_name.toLowerCase().includes(q) ||
      (item.delivery_address ?? '').toLowerCase().includes(q)
    );
  });

  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / params.limit));
  const offset = (params.page - 1) * params.limit;
  const pageItems = filtered.slice(offset, offset + params.limit);

  const avgTripSec =
    tripDurations.length > 0
      ? Math.round(tripDurations.reduce((a, b) => a + b, 0) / tripDurations.length)
      : null;

  return {
    items: pageItems,
    pagination: {
      page: params.page,
      limit: params.limit,
      total,
      total_pages: totalPages,
      has_more: offset + pageItems.length < total,
    },
    stats: {
      completed_count: completedCount,
      batched_count: batchedCount,
      cancelled_count: cancelledCount,
      reassigned_count: reassignedCount,
      avg_delivery_seconds: avgTripSec,
    },
    range: range
      ? { from: range.from, to: range.to, timezone: range.tz, preset: range.preset }
      : null,
  };
}

export async function getAdminRiderAnalytics(params: {
  preset?: DatePreset;
  from?: string;
  to?: string;
  tz?: SupportedTz;
  search?: string;
  page: number;
  limit: number;
}) {
  const range = resolveDateRange(params);
  const env = getEnv();
  const db = getDb();
  const pool = getPool();
  const q = params.search?.trim().toLowerCase() ?? '';

  const riderRows = await db
    .select({
      id: riders.id,
      name: users.name,
      capacity: riders.capacity,
      activeCount: riders.activeCount,
      reservedCount: riders.reservedCount,
    })
    .from(riders)
    .innerJoin(users, eq(riders.userId, users.id))
    .where(
      q
        ? sql`(LOWER(${users.name}) LIKE ${'%' + q + '%'} OR LOWER(${riders.id}::text) LIKE ${q + '%'})`
        : undefined,
    )
    .orderBy(desc(riders.createdAt));

  const total = riderRows.length;
  const totalPages = Math.max(1, Math.ceil(total / params.limit));
  const offset = (params.page - 1) * params.limit;
  const slice = riderRows.slice(offset, offset + params.limit);

  if (slice.length === 0) {
    return {
      range: { from: range.from, to: range.to, timezone: range.tz, preset: range.preset },
      disclaimer:
        'Metrics reflect operational conditions including restaurant prep delays, cancellations, and dispatch demand — not standalone rider quality scores.',
      items: [],
      pagination: { page: params.page, limit: params.limit, total, total_pages: totalPages, has_more: false },
    };
  }

  const ids = slice.map((r) => r.id);

  // Aggregated PostgreSQL queries (no N+1 per rider!)
  const [assignAgg, offerAgg, sessAgg, hbList] = await Promise.all([
    pool.query(
      `
      SELECT
        a.rider_id,
        COUNT(*) FILTER (WHERE o.status = 'DELIVERED' AND a.state <> 'CANCELLED' AND o.delivered_at >= $2 AND o.delivered_at < $3)::int AS completed_deliveries,
        COUNT(*) FILTER (WHERE o.status = 'DELIVERED' AND a.state <> 'CANCELLED' AND o.batch_id IS NOT NULL AND o.delivered_at >= $2 AND o.delivered_at < $3)::int AS batched_deliveries,
        COUNT(*) FILTER (WHERE o.status = 'CANCELLED' AND o.cancelled_at >= $2 AND o.cancelled_at < $3)::int AS order_cancelled_count,
        COUNT(*) FILTER (WHERE a.state = 'CANCELLED' AND o.status <> 'CANCELLED' AND a.ended_at >= $2 AND a.ended_at < $3)::int AS reassigned_count,
        AVG(EXTRACT(EPOCH FROM (o.delivered_at - o.picked_up_at))) FILTER (
          WHERE o.status = 'DELIVERED' AND a.state <> 'CANCELLED'
            AND o.picked_up_at IS NOT NULL AND o.delivered_at >= o.picked_up_at
            AND o.delivered_at >= $2 AND o.delivered_at < $3
        )::double precision AS avg_delivery_sec
      FROM assignments a
      JOIN orders o ON o.id = a.order_id
      WHERE a.rider_id = ANY($1::uuid[])
      GROUP BY a.rider_id
      `,
      [ids, range.startUtc.toISOString(), range.endUtcExclusive.toISOString()],
    ),
    pool.query(
      `
      SELECT
        rider_id,
        COUNT(*) FILTER (WHERE state = 'ACCEPTED')::int AS accepted_offers,
        COUNT(*) FILTER (WHERE state = 'DECLINED')::int AS declined_offers,
        COUNT(*) FILTER (WHERE state = 'EXPIRED')::int AS expired_offers
      FROM dispatch_offers
      WHERE rider_id = ANY($1::uuid[])
        AND offered_at >= $2 AND offered_at < $3
      GROUP BY rider_id
      `,
      [ids, range.startUtc.toISOString(), range.endUtcExclusive.toISOString()],
    ),
    db
      .select({
        riderId: riderSessions.riderId,
        startedAt: riderSessions.startedAt,
        lastPingAt: riderSessions.lastPingAt,
        endedAt: riderSessions.endedAt,
      })
      .from(riderSessions)
      .where(
        and(
          inArray(riderSessions.riderId, ids),
          lt(riderSessions.startedAt, range.endUtcExclusive),
          sql`COALESCE(${riderSessions.endedAt}, ${riderSessions.lastPingAt}) >= ${range.startUtc}`,
        ),
      ),
    Promise.all(
      ids.map(async (rid) => {
        try {
          const hb = await getRiderHeartbeatStatus(rid, env.RIDER_OFFLINE_SECONDS);
          return { rid, isOnline: hb.isOnline, gpsStatus: hb.gpsStatus };
        } catch {
          return { rid, isOnline: false, gpsStatus: 'OFFLINE' as const };
        }
      }),
    ),
  ]);

  const aMap = new Map(assignAgg.rows.map((r) => [r.rider_id as string, r]));
  const oMap = new Map(offerAgg.rows.map((r) => [r.rider_id as string, r]));
  const hbMap = new Map(hbList.map((x) => [x.rid, x]));
  const sessByRider = new Map<string, Array<{ startedAt: Date; lastPingAt: Date; endedAt: Date | null }>>();
  for (const s of sessAgg) {
    const arr = sessByRider.get(s.riderId) ?? [];
    arr.push(s);
    sessByRider.set(s.riderId, arr);
  }

  const items = slice.map((r) => {
    const a = aMap.get(r.id);
    const o = oMap.get(r.id);
    const hb = hbMap.get(r.id);
    const completed = Number(a?.completed_deliveries ?? 0);
    const batched = Number(a?.batched_deliveries ?? 0);
    const accepted = Number(o?.accepted_offers ?? 0);
    const declined = Number(o?.declined_offers ?? 0);
    const expired = Number(o?.expired_offers ?? 0);
    const onlineSec = clipSessionSecondsByDay(sessByRider.get(r.id) ?? [], range).totalSeconds;

    return {
      rider_id: r.id,
      name: r.name,
      is_online: hb?.isOnline ?? false,
      gps_status: hb?.gpsStatus ?? 'OFFLINE',
      capacity: r.capacity,
      active_count: r.activeCount,
      reserved_count: r.reservedCount,
      completed_deliveries: completed,
      batched_deliveries: batched,
      batch_utilization_pct: safeRatePct(batched, completed),
      avg_delivery_seconds:
        a?.avg_delivery_sec !== null && a?.avg_delivery_sec !== undefined
          ? Math.round(Number(a.avg_delivery_sec))
          : null,
      online_duration_seconds: onlineSec,
      accepted_offers: accepted,
      declined_offers: declined,
      expired_offers: expired,
      acceptance_rate_pct: safeRatePct(accepted, accepted + declined + expired),
      order_cancelled_count: Number(a?.order_cancelled_count ?? 0),
      reassigned_count: Number(a?.reassigned_count ?? 0),
    };
  });

  return {
    range: { from: range.from, to: range.to, timezone: range.tz, preset: range.preset },
    disclaimer:
      'Metrics reflect operational conditions including restaurant prep delays, cancellations, and dispatch demand — not standalone rider quality scores.',
    items,
    pagination: {
      page: params.page,
      limit: params.limit,
      total,
      total_pages: totalPages,
      has_more: offset + items.length < total,
    },
  };
}
