import { and, asc, eq, lte, sql } from 'drizzle-orm';
import { getEnv } from '../../config/env.js';
import { dispatchOffers, orders } from '../../db/schema.js';
import { getDb } from '../../infra/db.js';
import { logger } from '../../infra/logger.js';
import { getDispatchQueue } from '../../infra/queue.js';
import { sweepStaleRiders } from '../locations/service.js';
import { refreshAllZoneSurges } from './surge.js';
import { checkDispatchInvariants, expireOffer } from './service.js';

export interface ReconcileSummary {
  expiredOffersProcessed: number;
  waitingOrdersRequeued: number;
  staleRidersEvicted: number;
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

  // 2. Recover stranded READY + WAITING orders
  const strandedOrders = await db
    .select({ id: orders.id, dispatchRound: orders.dispatchRound })
    .from(orders)
    .where(
      and(
        eq(orders.status, 'READY'),
        eq(orders.dispatchStatus, 'WAITING'),
        lte(orders.updatedAt, sql`clock_timestamp() - interval '10 seconds'`),
      ),
    )
    .orderBy(asc(orders.readyAt))
    .limit(100);

  for (const row of strandedOrders) {
    try {
      await queue.enqueueDispatchOrder(
        { orderId: row.id, round: row.dispatchRound },
        { singletonKey: `dispatch:${row.id}:reconcile:${Math.floor(Date.now() / 10_000)}` },
      );
      waitingOrdersRequeued += 1;
    } catch (err) {
      logger.error({ err, orderId: row.id }, 'Reconciler failed to requeue waiting order');
    }
  }

  // 3. Sweep stale GEO members atomically via Valkey Lua
  try {
    staleRidersEvicted = await sweepStaleRiders(env.RIDER_OFFLINE_SECONDS);
  } catch (err) {
    logger.warn({ err }, 'Reconciler stale rider sweep skipped due to Valkey error');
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
    const invariants = await checkDispatchInvariants();
    if (
      invariants.doubleAssignments > 0 ||
      invariants.capacityViolations > 0 ||
      invariants.duplicatePendingOffers > 0 ||
      invariants.reservedCounterDrifts > 0 ||
      invariants.activeCounterDrifts > 0
    ) {
      logger.error({ invariants }, 'CRITICAL: Dispatch invariant violation detected!');
    }
  } catch (err) {
    logger.warn({ err }, 'Reconciler invariant check failed');
  }

  return { expiredOffersProcessed, waitingOrdersRequeued, staleRidersEvicted };
}
