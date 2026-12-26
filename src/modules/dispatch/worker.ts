import { getEnv } from '../../config/env.js';
import { logger } from '../../infra/logger.js';
import {
  getDispatchQueue,
  PgBossQueueAdapter,
  QUEUES,
  type DispatchOrderPayload,
  type OfferExpirePayload,
  type WakeNearbyPayload,
} from '../../infra/queue.js';
import { getRedis, RedisKeys } from '../../infra/redis.js';
import { closeStaleRiderSessions } from '../locations/sessions.js';
import { runReconcilePass } from './reconciler.js';
import { dispatchOrder, expireOffer, wakeNearbyWaitingOrders } from './service.js';

export interface RunningWorker {
  stop(): Promise<void>;
}

/**
 * Registers pg-boss consumers for dispatch.order, dispatch.offer-expire, and
 * dispatch.wake-nearby, starts the 15s reconciler safety net, and writes worker
 * heartbeat to Valkey every 10s.
 */
export async function startDispatchWorker(): Promise<RunningWorker> {
  const env = getEnv();
  const queue = getDispatchQueue();
  await queue.start();

  if (!(queue instanceof PgBossQueueAdapter)) {
    throw new Error('Dispatch worker requires PgBossQueueAdapter');
  }

  const boss = queue.getRawBoss();

  // Recover sessions left open across VM/process restarts (closed at last_ping_at).
  void closeStaleRiderSessions(env.RIDER_OFFLINE_SECONDS, 'RESTART_RECOVERY').catch(() => {});

  // Use pg-boss v12 perJobResults so concurrent batch dispatch retries ONLY failed jobs.
  await boss.work<DispatchOrderPayload>(
    QUEUES.dispatchOrder,
    {
      batchSize: env.WORKER_DISPATCH_BATCH_SIZE,
      localConcurrency: env.WORKER_DISPATCH_CONCURRENCY,
      pollingIntervalSeconds: 0.5,
      notifyPollingIntervalSeconds: 0.5,
      burstWhenBatchFull: true,
      perJobResults: true,
    },
    async (jobs) => {
      return Promise.all(
        jobs.map(async (job) => {
          try {
            const res = await dispatchOrder(job.data.orderId);
            logger.debug({ jobId: job.id, orderId: job.data.orderId, res }, 'Processed dispatch.order');
            return { id: job.id, status: 'completed' as const, output: res };
          } catch (err) {
            logger.error({ err, jobId: job.id, orderId: job.data.orderId }, 'dispatch.order job failed; marking only this job for retry');
            return {
              id: job.id,
              status: 'failed' as const,
              output: { error: err instanceof Error ? err.message : String(err) },
            };
          }
        }),
      );
    },
  );

  await boss.work<OfferExpirePayload>(
    QUEUES.offerExpire,
    {
      batchSize: 1,
      localConcurrency: env.WORKER_EXPIRE_CONCURRENCY,
      pollingIntervalSeconds: 1,
      notifyPollingIntervalSeconds: 1,
      burstWhenBatchFull: true,
    },
    async (jobs) => {
      for (const job of jobs) {
        const res = await expireOffer(job.data.offerId);
        logger.debug(
          { jobId: job.id, offerId: job.data.offerId, res },
          'Processed dispatch.offer-expire',
        );
      }
    },
  );

  await boss.work<WakeNearbyPayload>(
    QUEUES.wakeNearby,
    {
      batchSize: 1,
      localConcurrency: env.WORKER_WAKE_CONCURRENCY,
      pollingIntervalSeconds: 1,
      notifyPollingIntervalSeconds: 2,
      burstWhenBatchFull: true,
    },
    async (jobs) => {
      for (const job of jobs) {
        const count = await wakeNearbyWaitingOrders(job.data.zoneId, job.data.riderId);
        if (count > 0) {
          logger.debug({ jobId: job.id, zoneId: job.data.zoneId, count }, 'Woke waiting orders');
        }
      }
    },
  );

  const beat = async () => {
    try {
      await getRedis().set(RedisKeys.workerHeartbeat, new Date().toISOString(), 'EX', 30);
    } catch (err) {
      logger.warn({ err }, 'Worker heartbeat write failed');
    }
  };
  await beat();
  const hbTimer = setInterval(() => void beat(), 10_000);
  hbTimer.unref();

  let reconciling = false;
  const reconcileTimer = setInterval(() => {
    if (reconciling) return;
    reconciling = true;
    void runReconcilePass()
      .then((summary) => {
        if (
          summary.expiredOffersProcessed > 0 ||
          summary.waitingOrdersRequeued > 0 ||
          summary.staleRidersEvicted > 0
        ) {
          logger.info({ summary }, 'Reconciler recovered pending dispatch work');
        }
      })
      .catch((err) => {
        logger.error({ err }, 'Reconciler pass failed');
      })
      .finally(() => {
        reconciling = false;
      });
  }, env.RECONCILER_INTERVAL_SECONDS * 1000);
  reconcileTimer.unref();

  logger.info(
    {
      notify: env.PG_BOSS_USE_LISTEN_NOTIFY,
      reconcilerSec: env.RECONCILER_INTERVAL_SECONDS,
      offerTtlSec: env.OFFER_TTL_SECONDS,
    },
    'Tomato Live dispatch worker started',
  );

  return {
    async stop() {
      clearInterval(hbTimer);
      clearInterval(reconcileTimer);
      await Promise.allSettled([
        boss.offWork(QUEUES.dispatchOrder),
        boss.offWork(QUEUES.offerExpire),
        boss.offWork(QUEUES.wakeNearby),
      ]);
      await queue.stop();
    },
  };
}
