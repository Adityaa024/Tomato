import { sql } from 'drizzle-orm';
import { PgBoss, fromDrizzle } from 'pg-boss';
import { getEnv } from '../config/env.js';
import type { DbTransaction } from './db.js';
import { logger } from './logger.js';

export const QUEUES = {
  dispatchOrder: 'dispatch.order',
  offerExpire: 'dispatch.offer-expire',
  wakeNearby: 'dispatch.wake-nearby',
  deadLetter: 'dispatch.dlq',
} as const;

export interface DispatchOrderPayload {
  orderId: string;
  round: number;
}

export interface OfferExpirePayload {
  offerId: string;
}

export interface WakeNearbyPayload {
  zoneId: string;
  riderId?: string;
}

export const DISPATCH_PRIORITY = {
  FRESH: 10, // New READY, decline, expiry, offline-release, admin reassign
  WAKE: 5,   // Nearby rider came online or completed delivery
  RETRY: 1,  // Backoff retry & reconciler safety-net recovery
} as const;

export interface EnqueueOptions {
  tx?: DbTransaction;
  singletonKey?: string;
  priority?: number;
  startAfterSeconds?: number;
  startAfter?: Date;
}

export interface DispatchQueuePort {
  start(): Promise<void>;
  stop(): Promise<void>;
  ensureQueues(): Promise<void>;
  enqueueDispatchOrder(payload: DispatchOrderPayload, options?: EnqueueOptions): Promise<string | null>;
  enqueueOfferExpire(payload: OfferExpirePayload, options?: EnqueueOptions): Promise<string | null>;
  enqueueWakeNearby(payload: WakeNearbyPayload, options?: EnqueueOptions): Promise<string | null>;
  filterOrderIdsWithoutActiveDispatchJob(orderIds: string[]): Promise<string[]>;
}

export class PgBossQueueAdapter implements DispatchQueuePort {
  private readonly boss: PgBoss;
  private started = false;

  constructor(connectionString?: string, useListenNotify?: boolean) {
    const env = getEnv();
    this.boss = new PgBoss({
      connectionString: connectionString ?? env.effectiveDirectDatabaseUrl,
      schema: 'pgboss',
      useListenNotify: useListenNotify ?? env.PG_BOSS_USE_LISTEN_NOTIFY,
      application_name: 'tomato-live-boss',
      maintenanceIntervalSeconds: 60,
      monitorIntervalSeconds: 60,
    });

    this.boss.on('error', (err) => {
      logger.error({ err }, 'pg-boss error event');
    });
  }

  getRawBoss(): PgBoss {
    return this.boss;
  }

  async start(): Promise<void> {
    if (this.started) return;
    await this.boss.start();
    this.started = true;
    await this.ensureQueues();
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    await this.boss.stop({ graceful: true, timeout: 15_000 });
    this.started = false;
  }

  async ensureQueues(): Promise<void> {
    const env = getEnv();
    const notify = env.PG_BOSS_USE_LISTEN_NOTIFY;

    // Create DLQ first so other queues can reference it.
    await this.boss.createQueue(QUEUES.deadLetter, {
      policy: 'standard',
      retentionSeconds: 7 * 24 * 3600,
    });

    await this.boss.createQueue(QUEUES.dispatchOrder, {
      policy: 'standard',
      notify,
      retryLimit: 5,
      retryDelay: 2,
      retryBackoff: true,
      deadLetter: QUEUES.deadLetter,
      retentionSeconds: 24 * 3600,
    });

    await this.boss.createQueue(QUEUES.offerExpire, {
      policy: 'standard',
      notify,
      retryLimit: 5,
      retryDelay: 1,
      retryBackoff: true,
      deadLetter: QUEUES.deadLetter,
      retentionSeconds: 24 * 3600,
    });

    await this.boss.createQueue(QUEUES.wakeNearby, {
      policy: 'short',
      notify,
      retryLimit: 3,
      retryDelay: 1,
      deadLetter: QUEUES.deadLetter,
      retentionSeconds: 3600,
    });
  }

  private buildSendOptions(options?: EnqueueOptions) {
    return {
      ...(options?.tx ? { db: fromDrizzle(options.tx, sql) } : {}),
      ...(options?.singletonKey ? { singletonKey: options.singletonKey } : {}),
      ...(options?.priority !== undefined ? { priority: options.priority } : {}),
      ...(options?.startAfter
        ? { startAfter: options.startAfter }
        : options?.startAfterSeconds !== undefined
          ? { startAfter: options.startAfterSeconds }
          : {}),
    };
  }

  async enqueueDispatchOrder(
    payload: DispatchOrderPayload,
    options?: EnqueueOptions,
  ): Promise<string | null> {
    return this.boss.send(QUEUES.dispatchOrder, payload, this.buildSendOptions(options));
  }

  async enqueueOfferExpire(
    payload: OfferExpirePayload,
    options?: EnqueueOptions,
  ): Promise<string | null> {
    return this.boss.send(QUEUES.offerExpire, payload, this.buildSendOptions(options));
  }

  async enqueueWakeNearby(
    payload: WakeNearbyPayload,
    options?: EnqueueOptions,
  ): Promise<string | null> {
    return this.boss.send(QUEUES.wakeNearby, payload, this.buildSendOptions(options));
  }

  /**
   * Encapsulates pg-boss active-job inspection inside the queue adapter so
   * reconciler/domain modules never couple directly to the pgboss.job table.
   */
  async filterOrderIdsWithoutActiveDispatchJob(orderIds: string[]): Promise<string[]> {
    if (orderIds.length === 0) return [];
    const { getPool } = await import('./db.js');
    const res = await getPool().query<{ order_id: string }>(
      `
      SELECT DISTINCT data->>'orderId' AS order_id
      FROM pgboss.job
      WHERE name = $1
        AND state IN ('created', 'retry', 'active')
        AND data->>'orderId' = ANY($2::text[])
      `,
      [QUEUES.dispatchOrder, orderIds],
    );
    const activeSet = new Set(res.rows.map((r) => r.order_id));
    return orderIds.filter((id) => !activeSet.has(id));
  }
}

let activeQueue: DispatchQueuePort | null = null;

export function getDispatchQueue(): DispatchQueuePort {
  if (!activeQueue) {
    activeQueue = new PgBossQueueAdapter();
  }
  return activeQueue;
}

export function setDispatchQueueForTests(queue: DispatchQueuePort | null): void {
  activeQueue = queue;
}
