import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { closeDb, getPool } from '../../src/infra/db.js';
import {
  DISPATCH_PRIORITY,
  getDispatchQueue,
  PgBossQueueAdapter,
  QUEUES,
  setDispatchQueueForTests,
} from '../../src/infra/queue.js';
import { computeDispatchJobPriority } from '../../src/modules/dispatch/surge.js';

const TEST_DB =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';

describe('Surge Priority & Waiting-Time Fairness in Real pg-boss Queue (B2)', () => {
  let queue: PgBossQueueAdapter;

  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.DATABASE_URL = TEST_DB;
    process.env.DATABASE_DIRECT_URL = TEST_DB;
    process.env.JWT_SECRET = 'surge-scheduling-test-secret-at-least-32-chars!!';
    process.env.ENABLE_SURGE = 'true';
    process.env.LOG_LEVEL = 'silent';
    loadEnv();

    queue = getDispatchQueue() as PgBossQueueAdapter;
    await queue.start();
    // Clear any leftover dispatch.order jobs from prior runs in the test DB.
    await getPool().query(`DELETE FROM pgboss.job WHERE name = $1`, [QUEUES.dispatchOrder]);
  });

  afterAll(async () => {
    await getPool().query(`DELETE FROM pgboss.job WHERE name = $1`, [QUEUES.dispatchOrder]);
    await queue.stop();
    setDispatchQueueForTests(null);
    await closeDb();
  });

  it('dequeues high-surge READY job strictly ahead of normal-surge job in pg-boss', async () => {
    const normalId = randomUUID();
    const surgeId = randomUUID();
    const agedNormalId = randomUUID();

    // Normal surge, 0s wait -> priority 10
    const pNormal = computeDispatchJobPriority({
      basePriority: DISPATCH_PRIORITY.FRESH,
      surgeMultiplier: 1.0,
      waitSeconds: 0,
      enableSurge: true,
    });
    // High surge (2.0), 0s wait -> priority 14
    const pSurge = computeDispatchJobPriority({
      basePriority: DISPATCH_PRIORITY.FRESH,
      surgeMultiplier: 2.0,
      waitSeconds: 0,
      enableSurge: true,
    });
    // Aged normal-surge order waiting 60s -> priority 14 (fairness tie, never starved!)
    const pAged = computeDispatchJobPriority({
      basePriority: DISPATCH_PRIORITY.FRESH,
      surgeMultiplier: 1.0,
      waitSeconds: 60,
      enableSurge: true,
    });

    expect(pNormal).toBe(10);
    expect(pSurge).toBe(14);
    expect(pAged).toBe(14);

    // Enqueue normal FIRST, then aged normal, then high-surge LAST to prove priority wins over FIFO.
    await queue.enqueueDispatchOrder(
      { orderId: normalId, round: 1 },
      { priority: pNormal, singletonKey: `test-surge-${normalId}` },
    );
    await queue.enqueueDispatchOrder(
      { orderId: agedNormalId, round: 1 },
      { priority: pAged, singletonKey: `test-surge-${agedNormalId}` },
    );
    await queue.enqueueDispatchOrder(
      { orderId: surgeId, round: 1 },
      { priority: pSurge, singletonKey: `test-surge-${surgeId}` },
    );

    const boss = queue.getRawBoss();
    const first = await boss.fetch<{ orderId: string; round: number }>(QUEUES.dispatchOrder, { batchSize: 1 });
    const second = await boss.fetch<{ orderId: string; round: number }>(QUEUES.dispatchOrder, { batchSize: 1 });
    const third = await boss.fetch<{ orderId: string; round: number }>(QUEUES.dispatchOrder, { batchSize: 1 });

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(third).toHaveLength(1);

    // Both priority-14 jobs (aged normal & high surge) MUST dequeue before priority-10 normal!
    const topTwo = [first[0]!.data.orderId, second[0]!.data.orderId];
    expect(topTwo).toContain(agedNormalId);
    expect(topTwo).toContain(surgeId);
    expect(third[0]!.data.orderId).toBe(normalId);
  });
});
