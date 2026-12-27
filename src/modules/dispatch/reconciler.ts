import { and, asc, eq, lte, sql } from 'drizzle-orm';
import { getEnv } from '../../config/env.js';
import { dispatchOffers, orders, restaurants } from '../../db/schema.js';
import { getDb } from '../../infra/db.js';
import { logger } from '../../infra/logger.js';
import { DISPATCH_PRIORITY, getDispatchQueue } from '../../infra/queue.js';
import { getRedis, RedisKeys } from '../../infra/redis.js';
import { sweepStaleRiders } from '../locations/service.js';
import { closeStaleRiderSessions } from '../locations/sessions.js';
import { runProactiveIncidentDetection } from '../incidents/detector.js';
import { pruneExpiredIdempotencyKeys } from '../orders/service.js';
import { recoverOfflineAssignedOrders } from './recovery.js';
import { computeDispatchJobPriority, refreshAllZoneSurges } from './surge.js';
import { checkExtendedDispatchInvariants, expireOffer } from './service.js';

export interface ReconcileSummary {
  expiredOffersProcessed: number;
  waitingOrdersRequeued: number;
  staleRidersEvicted: number;
  offlineReassignedPrePickup: number;
  inTransitOfflineFlagged: number;
}

/**
 * Safety-net reconciler (NOT the primary dispatch loop).
 * Recovers overdue pending offers, stranded READY+WAITING orders, and stale GEO members.
 * Also audits DB invariants and logs loudly if any counter drift ever appears.
 */
export async function runReconcilePass(): Promise<ReconcileSummary> {
  const env = getEnv();
  const db = getDb();
  const queue = getDispatchQueue();

  let expiredOffersProcessed = 0;
  let waitingOrdersRequeued = 0;
  let staleRidersEvicted = 0;
  let offlineReassignedPrePickup = 0;
  let inTransitOfflineFlagged = 0;

  // 1. Recover overdue PENDING offers missed by delayed jobs
  const overdueOffers = await db
    .select({ id: dispatchOffers.id })
    .from(dispatchOffers)
    .where(
      and(
        eq(dispatchOffers.state, 'PENDING'),
        lte(dispatchOffers.expiresAt, sql`clock_timestamp() - interval '1 second'`),
      ),
    )
    .orderBy(asc(dispatchOffers.expiresAt))
    .limit(100);

  for (const row of overdueOffers) {
    try {
      const res = await expireOffer(row.id);
      if (res.outcome === 'EXPIRED') expiredOffersProcessed += 1;
    } catch (err) {
      logger.error({ err, offerId: row.id }, 'Reconciler failed to expire overdue offer');
    }
  }

  // 2. Recover genuinely stranded READY + WAITING orders WITHOUT coupling to pgboss.job directly:
  //    Query candidate orders from domain tables, then ask the queue adapter which lack active jobs.
  const candidateStranded = await db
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
        lte(orders.updatedAt, sql`clock_timestamp() - interval '15 seconds'`),
        sql`${orders.readyAt} >= clock_timestamp() - interval '30 minutes'`,
      ),
    )
    .orderBy(asc(orders.readyAt))
    .limit(60);

  const missingJobIds = new Set(
    await queue.filterOrderIdsWithoutActiveDispatchJob(candidateStranded.map((c) => c.id)),
  );
  const strandedOrders = candidateStranded.filter((c) => missingJobIds.has(c.id)).slice(0, 20);

  const liveZoneMult = new Map<string, number>();
  if (env.ENABLE_SURGE && strandedOrders.length > 0) {
    const zones = Array.from(new Set(strandedOrders.map((s) => s.zoneId)));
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
      // Fallback to orders.surgeMultiplier when Valkey is unavailable
    }
  }

  const rankedStranded = strandedOrders
    .map((row) => ({
      ...row,
      effectiveSurge: liveZoneMult.get(row.zoneId) ?? row.surgeMultiplier,
    }))
    .sort((a, b) => {
      if (b.effectiveSurge !== a.effectiveSurge) return b.effectiveSurge - a.effectiveSurge;
      return (a.readyAt?.getTime() ?? 0) - (b.readyAt?.getTime() ?? 0);
    });

  const nowMs = Date.now();
  for (const row of rankedStranded) {
    try {
      const waitSec = row.readyAt ? Math.max(0, (nowMs - row.readyAt.getTime()) / 1000) : 0;
      const priority = computeDispatchJobPriority({
        basePriority: DISPATCH_PRIORITY.RETRY,
        surgeMultiplier: row.effectiveSurge,
        waitSeconds: waitSec,
        enableSurge: env.ENABLE_SURGE,
      });
      await queue.enqueueDispatchOrder(
        { orderId: row.id, round: row.dispatchRound },
        {
          priority,
          singletonKey: `dispatch:${row.id}:reconcile:${Math.floor(nowMs / 30_000)}`,
        },
      );
      waitingOrdersRequeued += 1;
    } catch (err) {
      logger.error({ err, orderId: row.id }, 'Reconciler failed to requeue waiting order');
    }
  }

  // 3. Sweep stale GEO members atomically via Valkey Lua & close stale durable sessions
  try {
    staleRidersEvicted = await sweepStaleRiders(env.RIDER_OFFLINE_SECONDS);
  } catch (err) {
    logger.warn({ err }, 'Reconciler stale rider sweep skipped due to Valkey error');
  }
  await closeStaleRiderSessions(env.RIDER_OFFLINE_SECONDS, 'STALE_TIMEOUT');

  // 3b. Recover offline assigned riders pre-pickup; flag (never reassign) in-transit offline riders.
  try {
    const rec = await recoverOfflineAssignedOrders();
    offlineReassignedPrePickup = rec.reassignedPrePickup;
    inTransitOfflineFlagged = rec.flaggedInTransit;
  } catch (err) {
    logger.warn({ err }, 'Reconciler offline assigned rider recovery failed');
  }

  // 3c. Run bounded proactive incident detection & auto-recovery
  try {
    await runProactiveIncidentDetection();
  } catch (err) {
    logger.warn({ err }, 'Reconciler proactive incident detection failed');
  }

  // 3d. Prune expired completed idempotency keys safely (BUG-011; 1h grace past 24h expiry).
  try {
    await pruneExpiredIdempotencyKeys(500);
  } catch (err) {
    logger.warn({ err }, 'Reconciler idempotency key cleanup skipped');
  }

  // 4. Refresh live zone surge metrics (B2)
  if (env.ENABLE_SURGE) {
    try {
      await refreshAllZoneSurges();
    } catch (err) {
      logger.warn({ err }, 'Reconciler surge refresh failed');
    }
  }

  // 5. Audit DB invariants loudly (never hide drift!)
  try {
    const invariants = await checkExtendedDispatchInvariants();
    if (
      invariants.doubleAssignments > 0 ||
      invariants.capacityViolations > 0 ||
      invariants.duplicatePendingOffers > 0 ||
      invariants.reservedCounterDrifts > 0 ||
      invariants.activeCounterDrifts > 0 ||
      invariants.orphanActiveBatches > 0 ||
      invariants.terminalOrdersWithActiveReservations > 0 ||
      invariants.expiredOffersIncorrectlyAccepted > 0 ||
      invariants.assignmentLifecycleInconsistencies > 0 ||
      invariants.paymentGateViolations > 0 ||
      invariants.historicalDoubleActiveOverlap > 0 ||
      invariants.invalidBatchMembership > 0 ||
      invariants.invalidRefundLifecycle > 0 ||
      invariants.missingRequiredOrderEvents > 0 ||
      invariants.queueDispatchStateInconsistencies > 0 ||
      invariants.invalidReassignmentAfterPickup > 0 ||
      invariants.historicalCapacityIntervalViolations > 0
    ) {
      logger.error({ invariants }, 'CRITICAL: Dispatch invariant violation detected!');
    }
  } catch (err) {
    logger.warn({ err }, 'Reconciler invariant check failed');
  }

  return {
    expiredOffersProcessed,
    waitingOrdersRequeued,
    staleRidersEvicted,
    offlineReassignedPrePickup,
    inTransitOfflineFlagged,
  };
}
