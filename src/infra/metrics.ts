import { checkDbHealth, getPool } from './db.js';
import { checkRedisHealth, getRedis, RedisKeys } from './redis.js';
import { checkDispatchInvariants } from '../modules/dispatch/service.js';
import { sseHub } from '../modules/tracking/sseHub.js';
import { getRedisServerTimeMs } from '../modules/locations/service.js';
import { getEnv } from '../config/env.js';

export interface LiveMetricsSnapshot {
  ordersByStatus: Record<string, number>;
  waitingReadyOrders: number;
  pendingOffers: number;
  activeAssignments: number;
  activeBatches: number;
  offersExpiredTotal: number;
  offersDeclinedTotal: number;
  ridersTotal: number;
  ridersOnline: number;
  ridersOffline: number;
  reservedCapacityTotal: number;
  activeCapacityTotal: number;
  dispatchLatencyMs: { p50: number; p95: number; p99: number; samples: number };
  sseActiveClients: number;
  dependencies: { postgres: boolean; valkey: boolean; worker: boolean };
  invariants: {
    doubleAssignments: number;
    capacityViolations: number;
    duplicatePendingOffers: number;
    reservedCounterDrifts: number;
    activeCounterDrifts: number;
  };
}

export async function collectLiveMetrics(): Promise<LiveMetricsSnapshot> {
  const env = getEnv();
  const pool = getPool();

  const [
    statusRows,
    countsRow,
    riderAggRow,
    latencyRow,
    invariants,
    pgOk,
    vkOk,
  ] = await Promise.all([
    pool.query<{ status: string; cnt: number }>(
      `SELECT status, COUNT(*)::int AS cnt FROM orders GROUP BY status`,
    ),
    pool.query<{
      waiting_ready: number;
      pending_offers: number;
      active_assignments: number;
      active_batches: number;
      expired_offers: number;
      declined_offers: number;
    }>(`
      SELECT
        (SELECT COUNT(*)::int FROM orders WHERE status = 'READY' AND dispatch_status = 'WAITING') AS waiting_ready,
        (SELECT COUNT(*)::int FROM dispatch_offers WHERE state = 'PENDING') AS pending_offers,
        (SELECT COUNT(*)::int FROM assignments WHERE state = 'ACTIVE') AS active_assignments,
        (SELECT COUNT(*)::int FROM batches WHERE state = 'ACTIVE') AS active_batches,
        (SELECT COUNT(*)::int FROM dispatch_offers WHERE state = 'EXPIRED') AS expired_offers,
        (SELECT COUNT(*)::int FROM dispatch_offers WHERE state = 'DECLINED') AS declined_offers
    `),
    pool.query<{ total: number; reserved: number; active: number }>(`
      SELECT
        COUNT(*)::int AS total,
        COALESCE(SUM(reserved_count), 0)::int AS reserved,
        COALESCE(SUM(active_count), 0)::int AS active
      FROM riders
    `),
    pool.query<{ p50: number | null; p95: number | null; p99: number | null; samples: number }>(`
      SELECT
        percentile_cont(0.50) WITHIN GROUP (ORDER BY ms) AS p50,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) AS p95,
        percentile_cont(0.99) WITHIN GROUP (ORDER BY ms) AS p99,
        COUNT(*)::int AS samples
      FROM (
        SELECT GREATEST(0, EXTRACT(EPOCH FROM (d.offered_at - o.ready_at)) * 1000)::float AS ms
        FROM dispatch_offers d
        JOIN orders o ON o.id = d.order_id
        WHERE o.ready_at IS NOT NULL
        ORDER BY d.offered_at DESC
        LIMIT 500
      ) recent
    `),
    checkDispatchInvariants(),
    checkDbHealth(),
    checkRedisHealth(),
  ]);

  let ridersOnline = 0;
  let workerOk = false;
  if (vkOk) {
    try {
      const redis = getRedis();
      const nowMs = await getRedisServerTimeMs();
      const cutoff = nowMs - env.RIDER_OFFLINE_SECONDS * 1000;
      const [onlineCnt, hb] = await Promise.all([
        redis.zcount(RedisKeys.ridersHeartbeat, cutoff, '+inf'),
        redis.get(RedisKeys.workerHeartbeat),
      ]);
      ridersOnline = onlineCnt;
      workerOk = hb !== null;
    } catch {
      ridersOnline = 0;
      workerOk = false;
    }
  }

  const ordersByStatus: Record<string, number> = {
    PLACED: 0,
    ACCEPTED: 0,
    READY: 0,
    PICKED_UP: 0,
    DELIVERED: 0,
    CANCELLED: 0,
  };
  for (const row of statusRows.rows) {
    ordersByStatus[row.status] = row.cnt;
  }

  const counts = countsRow.rows[0]!;
  const riderAgg = riderAggRow.rows[0]!;
  const lat = latencyRow.rows[0]!;
  const ridersOffline = Math.max(0, riderAgg.total - ridersOnline);

  return {
    ordersByStatus,
    waitingReadyOrders: counts.waiting_ready,
    pendingOffers: counts.pending_offers,
    activeAssignments: counts.active_assignments,
    activeBatches: counts.active_batches,
    offersExpiredTotal: counts.expired_offers,
    offersDeclinedTotal: counts.declined_offers,
    ridersTotal: riderAgg.total,
    ridersOnline,
    ridersOffline,
    reservedCapacityTotal: riderAgg.reserved,
    activeCapacityTotal: riderAgg.active,
    dispatchLatencyMs: {
      p50: Math.round(lat.p50 ?? 0),
      p95: Math.round(lat.p95 ?? 0),
      p99: Math.round(lat.p99 ?? 0),
      samples: lat.samples,
    },
    sseActiveClients: sseHub.getActiveListenerCount(),
    dependencies: { postgres: pgOk, valkey: vkOk, worker: workerOk },
    invariants,
  };
}

export function formatPrometheusMetrics(m: LiveMetricsSnapshot): string {
  const lines: string[] = [
    '# HELP tomato_orders_total Current orders grouped by status',
    '# TYPE tomato_orders_total gauge',
    ...Object.entries(m.ordersByStatus).map(
      ([status, cnt]) => `tomato_orders_total{status="${status}"} ${cnt}`,
    ),
    '# HELP tomato_waiting_ready_orders READY orders awaiting rider assignment',
    '# TYPE tomato_waiting_ready_orders gauge',
    `tomato_waiting_ready_orders ${m.waitingReadyOrders}`,
    '# HELP tomato_pending_offers Live pending dispatch offers',
    '# TYPE tomato_pending_offers gauge',
    `tomato_pending_offers ${m.pendingOffers}`,
    '# HELP tomato_active_assignments Active rider assignments',
    '# TYPE tomato_active_assignments gauge',
    `tomato_active_assignments ${m.activeAssignments}`,
    '# HELP tomato_active_batches Active route-aware multi-order batches',
    '# TYPE tomato_active_batches gauge',
    `tomato_active_batches ${m.activeBatches}`,
    '# HELP tomato_offers_expired_total Total expired dispatch offers',
    '# TYPE tomato_offers_expired_total counter',
    `tomato_offers_expired_total ${m.offersExpiredTotal}`,
    '# HELP tomato_offers_declined_total Total declined dispatch offers',
    '# TYPE tomato_offers_declined_total counter',
    `tomato_offers_declined_total ${m.offersDeclinedTotal}`,
    '# HELP tomato_riders_online Riders with fresh heartbeat (<=60s)',
    '# TYPE tomato_riders_online gauge',
    `tomato_riders_online ${m.ridersOnline}`,
    '# HELP tomato_riders_offline Riders silent beyond offline threshold',
    '# TYPE tomato_riders_offline gauge',
    `tomato_riders_offline ${m.ridersOffline}`,
    '# HELP tomato_rider_capacity_reserved Reserved rider capacity slots',
    '# TYPE tomato_rider_capacity_reserved gauge',
    `tomato_rider_capacity_reserved ${m.reservedCapacityTotal}`,
    '# HELP tomato_rider_capacity_active Active rider capacity slots',
    '# TYPE tomato_rider_capacity_active gauge',
    `tomato_rider_capacity_active ${m.activeCapacityTotal}`,
    '# HELP tomato_ready_to_offer_ms Dispatch latency percentiles (last 500 offers)',
    '# TYPE tomato_ready_to_offer_ms gauge',
    `tomato_ready_to_offer_ms{quantile="0.5"} ${m.dispatchLatencyMs.p50}`,
    `tomato_ready_to_offer_ms{quantile="0.95"} ${m.dispatchLatencyMs.p95}`,
    `tomato_ready_to_offer_ms{quantile="0.99"} ${m.dispatchLatencyMs.p99}`,
    '# HELP tomato_sse_active_clients Active SSE tracking subscribers',
    '# TYPE tomato_sse_active_clients gauge',
    `tomato_sse_active_clients ${m.sseActiveClients}`,
    '# HELP tomato_invariant_violations Real SQL-audited invariant violations (must be 0)',
    '# TYPE tomato_invariant_violations gauge',
    `tomato_invariant_violations{type="double_assignments"} ${m.invariants.doubleAssignments}`,
    `tomato_invariant_violations{type="capacity_violations"} ${m.invariants.capacityViolations}`,
    `tomato_invariant_violations{type="duplicate_pending_offers"} ${m.invariants.duplicatePendingOffers}`,
    `tomato_invariant_violations{type="reserved_counter_drifts"} ${m.invariants.reservedCounterDrifts}`,
    `tomato_invariant_violations{type="active_counter_drifts"} ${m.invariants.activeCounterDrifts}`,
    '# HELP tomato_dependency_up Dependency health (1=up, 0=down)',
    '# TYPE tomato_dependency_up gauge',
    `tomato_dependency_up{name="postgres"} ${m.dependencies.postgres ? 1 : 0}`,
    `tomato_dependency_up{name="valkey"} ${m.dependencies.valkey ? 1 : 0}`,
    `tomato_dependency_up{name="worker"} ${m.dependencies.worker ? 1 : 0}`,
  ];
  return `${lines.join('\n')}\n`;
}
