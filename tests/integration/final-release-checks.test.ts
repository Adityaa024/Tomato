import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { closeDb, getPool } from '../../src/infra/db.js';
import { getDispatchQueue, PgBossQueueAdapter } from '../../src/infra/queue.js';
import { closeRedis, getRedis, getRedisSubscriber, publishJson } from '../../src/infra/redis.js';
import { flushPendingRiderSnapshots, recordRiderLocation } from '../../src/modules/locations/service.js';
import { provisionEvalActors } from '../../src/modules/eval/service.js';
import { sseHub } from '../../src/modules/tracking/sseHub.js';

const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Final Release Focused Checks (perJobResults, SSE reconnect, GPS recovery)', () => {
  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = TEST_DB;
    process.env.DATABASE_DIRECT_URL = TEST_DB;
    process.env.REDIS_URL = TEST_REDIS;
    process.env.JWT_SECRET = 'final-release-checks-secret-32chars!!';
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.LOG_LEVEL = 'silent';
    loadEnv();

    await getRedis().flushdb();
    await getPool().query(`
      TRUNCATE TABLE rider_sessions, orders, assignments, dispatch_offers, batches, riders, restaurants, users CASCADE;
    `);
    await getDispatchQueue().start();
  });

  afterAll(async () => {
    await getDispatchQueue().stop().catch(() => {});
    await closeRedis().catch(() => {});
    await closeDb().catch(() => {});
  });

  it('pg-boss v12 perJobResults completes succeeded sibling and retries ONLY the failed job', async () => {
    const queue = getDispatchQueue();
    expect(queue).toBeInstanceOf(PgBossQueueAdapter);
    const boss = (queue as PgBossQueueAdapter).getRawBoss();

    const qName = `test.perjob.${randomUUID().slice(0, 8)}`;
    await boss.createQueue(qName, {
      policy: 'standard',
      retryLimit: 2,
      retryDelay: 1,
      retryBackoff: false,
      retentionSeconds: 300,
    });

    const seen: Record<string, number> = {};
    const workerId = await boss.work<{ key: string; failOnce?: boolean }>(
      qName,
      {
        batchSize: 2,
        localConcurrency: 1,
        pollingIntervalSeconds: 0.5,
        perJobResults: true,
      },
      async (jobs) => {
        return jobs.map((job) => {
          seen[job.data.key] = (seen[job.data.key] ?? 0) + 1;
          if (job.data.failOnce && seen[job.data.key] === 1) {
            return { id: job.id, status: 'failed' as const, output: { reason: 'simulated_transient_error' } };
          }
          return { id: job.id, status: 'completed' as const, output: { ok: true } };
        });
      },
    );

    const okJobId = await boss.send(qName, { key: 'ok-job' });
    const flakyJobId = await boss.send(qName, { key: 'flaky-job', failOnce: true });
    expect(okJobId).toBeTruthy();
    expect(flakyJobId).toBeTruthy();

    // Wait for initial batch + single retry of ONLY flaky-job.
    let states: Record<string, string> = {};
    for (let i = 0; i < 40; i++) {
      const rows = (
        await getPool().query(
          `SELECT id, state FROM pgboss.job WHERE name = $1`,
          [qName],
        )
      ).rows as Array<{ id: string; state: string }>;
      states = Object.fromEntries(rows.map((r) => [r.id, r.state]));
      if (states[okJobId!] === 'completed' && states[flakyJobId!] === 'completed') break;
      await sleep(200);
    }

    await boss.offWork(qName, { id: workerId });
    await boss.deleteQueue(qName);

    expect(states[okJobId!]).toBe('completed');
    expect(states[flakyJobId!]).toBe('completed');
    // Crucial proof: succeeded sibling ran EXACTLY ONCE; failed sibling retried once (total 2).
    expect(seen['ok-job']).toBe(1);
    expect(seen['flaky-job']).toBe(2);
  });

  it('SseHub cold-start ready + concurrent first subscribers deliver messages and resubscribe cleanly', async () => {
    const sub = getRedisSubscriber();
    // Ensure subscriber is already 'ready' BEFORE sseHub subscribes (cold-start scenario).
    for (let i = 0; i < 20 && sub.status !== 'ready'; i++) {
      await sleep(100);
    }
    expect(sub.status).toBe('ready');

    const ch = `channel:test:reconnect:${randomUUID()}`;
    const recvA: string[] = [];
    const recvB: string[] = [];
    let resyncCountA = 0;
    let resyncCountB = 0;

    // Two concurrent first subscribers share the same subscribePromise.
    const [hA, hB] = await Promise.all([
      sseHub.subscribe(
        ch,
        (msg) => recvA.push(String(msg.seq)),
        () => {
          resyncCountA += 1;
        },
      ),
      sseHub.subscribe(
        ch,
        (msg) => recvB.push(String(msg.seq)),
        () => {
          resyncCountB += 1;
        },
      ),
    ]);

    await publishJson(ch, { seq: 'before' });
    await sleep(150);
    expect(recvA).toContain('before');
    expect(recvB).toContain('before');

    // Simulate Redis subscriber reconnect firing 'ready' again -> MUST resubscribe & invoke resync!
    sub.emit('ready');
    await sleep(250);
    expect(resyncCountA).toBeGreaterThanOrEqual(1);
    expect(resyncCountB).toBeGreaterThanOrEqual(1);

    await publishJson(ch, { seq: 'after' });
    await sleep(150);
    expect(recvA).toContain('after');
    expect(recvB).toContain('after');

    await hA.unsubscribe();
    await hB.unsubscribe();
  });

  it('GPS snapshot micro-batch flush persists queued coordinates and leaves zero pending on drain', async () => {
    const actors = await provisionEvalActors({
      riders: 3,
      restaurants: 0,
      customers: 0,
      near: { lat: 28.6139, lng: 77.209 },
      rider_capacity: 2,
    });

    for (let i = 0; i < actors.riders.length; i++) {
      const r = actors.riders[i]!;
      await recordRiderLocation({
        claims: { actorId: randomUUID(), role: 'rider', riderId: r.id },
        riderId: r.id,
        input: {
          lat: 28.6139 + i * 0.001,
          lng: 77.209 + i * 0.001,
          client_timestamp_ms: Date.now(),
        },
      });
    }

    // Drain explicitly (same path as graceful SIGTERM shutdown in src/server.ts).
    let totalFlushed = 0;
    for (let i = 0; i < 5; i++) {
      const n = await flushPendingRiderSnapshots();
      totalFlushed += n;
      if (n === 0) break;
    }
    expect(totalFlushed).toBeGreaterThanOrEqual(3);

    const rows = (
      await getPool().query(
        `SELECT id, last_lat, last_lng, last_seen_at FROM riders WHERE id = ANY($1::uuid[])`,
        [actors.riders.map((r) => r.id)],
      )
    ).rows as Array<{ id: string; last_lat: number | null; last_lng: number | null; last_seen_at: string | null }>;
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.last_lat).not.toBeNull();
      expect(row.last_lng).not.toBeNull();
      expect(row.last_seen_at).not.toBeNull();
    }
    // Second drain is a clean no-op (zero stuck entries).
    expect(await flushPendingRiderSnapshots()).toBe(0);

    // Simulate transient PG failure during micro-batch flush -> entries MUST be re-queued, not dropped!
    // Use a fresh rider so the 15s per-rider snapshot throttle on actors.riders[0] does not skip enqueue.
    const retryActor = await provisionEvalActors({
      riders: 1,
      restaurants: 0,
      customers: 0,
      near: { lat: 28.6255, lng: 77.2255 },
      rider_capacity: 2,
    });
    const retryLat = 28.6255;
    const retryLng = 77.2255;
    const probe = retryActor.riders[0]!;
    await recordRiderLocation({
      claims: { actorId: randomUUID(), role: 'rider', riderId: probe.id },
      riderId: probe.id,
      input: {
        lat: retryLat,
        lng: retryLng,
        client_timestamp_ms: Date.now() + 5000,
      },
    });
    // Wait past 500ms only if needed; force immediate failure by stubbing pool.query once.
    const pool = getPool();
    const origQuery = pool.query.bind(pool);
    let failedOnce = false;
    (pool as unknown as { query: typeof pool.query }).query = (async (...args: unknown[]) => {
      if (!failedOnce) {
        failedOnce = true;
        throw new Error('simulated_transient_pg_error');
      }
      return origQuery(...(args as [string]));
    }) as typeof pool.query;

    try {
      const firstAttempt = await flushPendingRiderSnapshots();
      expect(failedOnce).toBe(true);
      expect(firstAttempt).toBe(0);
    } finally {
      (pool as unknown as { query: typeof pool.query }).query = origQuery;
    }

    // Retry MUST flush the re-queued entry and persist retryLat/retryLng to PostgreSQL!
    const secondAttempt = await flushPendingRiderSnapshots();
    expect(secondAttempt).toBeGreaterThanOrEqual(1);
    const [persisted] = (
      await getPool().query(`SELECT last_lat, last_lng FROM riders WHERE id = $1`, [probe.id])
    ).rows as Array<{ last_lat: number; last_lng: number }>;
    expect(persisted?.last_lat).toBeCloseTo(retryLat, 4);
    expect(persisted?.last_lng).toBeCloseTo(retryLng, 4);
  });
});
