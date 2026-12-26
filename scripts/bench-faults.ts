import 'dotenv/config';
import fs from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { eq, sql } from 'drizzle-orm';
import { loadEnv, resetEnvCacheForTests } from '../src/config/env.js';
import { orders, restaurants } from '../src/db/schema.js';
import { closeDb, getDb, getPool } from '../src/infra/db.js';
import { closeRedis, getRedis } from '../src/infra/redis.js';
import { checkExtendedDispatchInvariants } from '../src/modules/dispatch/service.js';
import { signWebhookPayload } from '../src/modules/payments/signature.js';
import { assertDisposableEnvironment } from './_guard.js';

/**
 * Controlled local fault-injection & recovery verification:
 * 1. Dual concurrent worker OS processes sharing pg-boss queue
 * 2. Hard SIGKILL of 1 active worker mid-workload while 2nd worker continues
 * 3. Valkey FLUSHDB total cache loss + fresh rider reconnect recovery
 * 4. Final 16-check SQL invariant audit
 */
const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const SHARED_ENV = {
  ...process.env,
  DATABASE_URL: TEST_DB,
  DATABASE_DIRECT_URL: TEST_DB,
  REDIS_URL: TEST_REDIS,
  JWT_SECRET: 'fault-inject-signing-secret-at-least-32-chars!',
  ENABLE_EVAL_HOOKS: 'true',
  ENABLE_RATE_LIMIT: 'false',
  PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
  RUN_WORKER_IN_API: 'false',
  CHECK_WORKER_HEALTH: 'true',
  LOG_LEVEL: 'error',
  PORT: '3109',
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function startChild(script: string): ChildProcess {
  return spawn(process.execPath, [script], { env: SHARED_ENV, stdio: 'ignore' });
}

async function waitReady(baseUrl: string) {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${baseUrl}/ready`);
      if (r.status === 200) return;
    } catch { /* retrying */ }
    await sleep(300);
  }
  throw new Error('API/worker failed to become ready');
}

async function main() {
  resetEnvCacheForTests();
  assertDisposableEnvironment({ databaseUrl: TEST_DB, redisUrl: TEST_REDIS, scriptName: 'bench-faults' });
  Object.assign(process.env, SHARED_ENV);
  loadEnv();

  await getRedis().flushdb();
  await getPool().query(`
    TRUNCATE TABLE refund_events, refunds, complaint_evidence, support_messages, support_conversations,
      incident_events, incidents, notifications, order_reviews, favourite_restaurants, customer_addresses,
      menu_items, rider_sessions, payment_events, idempotency_keys, order_events, assignments,
      dispatch_offers, orders, batches, riders, restaurants, users CASCADE;
  `);

  const baseUrl = 'http://127.0.0.1:3109';
  const api = startChild('dist/src/server.js');
  const w1 = startChild('dist/src/worker.js');
  let w2 = startChild('dist/src/worker.js');

  try {
    await waitReady(baseUrl);
    const t0 = Date.now();

    // Provision 20 riders, 2 restaurants, 40 orders
    const actors = (await (await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ riders: 20, restaurants: 2, customers: 40, near: { lat: 25.5941, lng: 85.1376 }, rider_capacity: 2 }),
    })).json()) as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    // Bring all 20 riders online
    await Promise.all(
      actors.riders.map((r, i) =>
        fetch(`${baseUrl}/api/riders/${r.id}/location`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
          body: JSON.stringify({ lat: 25.5941 + (i % 5) * 0.001, lng: 85.1376 + Math.floor(i / 5) * 0.001 }),
        }),
      ),
    );

    const orderIds: string[] = [];
    for (let i = 0; i < 40; i++) {
      // Mid-workload fault injection #1: kill worker 1 at order 15!
      if (i === 15) w1.kill('SIGKILL');
      // Mid-workload fault injection #2: FLUSHDB total Valkey cache loss at order 25, then riders reconnect!
      if (i === 25) {
        await getRedis().flushdb();
        await Promise.all(
          actors.riders.map((r, idx) =>
            fetch(`${baseUrl}/api/riders/${r.id}/location`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
              body: JSON.stringify({ lat: 25.5945 + (idx % 5) * 0.001, lng: 85.138 + Math.floor(idx / 5) * 0.001 }),
            }),
          ),
        );
      }

      const rest = actors.restaurants[i % 2]!;
      const cust = actors.customers[i]!;
      const cr = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${cust.token}`, 'idempotency-key': `flt-${i}-${Date.now()}` },
        body: JSON.stringify({ restaurant_id: rest.id, total: 250, delivery: { lat: 25.60, lng: 85.145 } }),
      });
      const o = (await cr.json()) as { id: string };
      orderIds.push(o.id);
      const raw = Buffer.from(JSON.stringify({ id: `evt_flt_${i}_${Date.now()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: 250 } }));
      await fetch(`${baseUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-signature': signWebhookPayload('whsec_aiopen_r2_test', raw.toString('utf8')).header },
        body: raw,
      });
      await fetch(`${baseUrl}/api/orders/${o.id}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
        body: JSON.stringify({ status: 'ACCEPTED' }),
      });
      await fetch(`${baseUrl}/api/orders/${o.id}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
        body: JSON.stringify({ status: 'READY' }),
      });
    }

    // Wait up to 20s for remaining worker 2 (+ reconciler) to offer/assign all 40 orders
    let offeredOrAssigned = 0;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const [row] = await getDb()
        .select({ cnt: sql<number>`COUNT(*)::int` })
        .from(orders)
        .where(sql`${orders.dispatchStatus} IN ('OFFERED', 'ASSIGNED', 'COMPLETED')`);
      offeredOrAssigned = row?.cnt ?? 0;
      if (offeredOrAssigned === 40) break;
      await sleep(500);
    }

    const inv = await checkExtendedDispatchInvariants();
    const invViol = Object.values(inv).reduce((a, b) => a + b, 0);
    const report = {
      artifact_schema: 'tomato-fault-recovery-v1',
      audited_at: new Date().toISOString(),
      environment: 'Local isolated OS processes (1 API + 2 workers + PostgreSQL 17 + Valkey 8)',
      faults_injected: [
        'Worker 1 SIGKILL at order 15/40 while Worker 2 kept running',
        'Valkey FLUSHDB total cache loss at order 25/40 followed by rider GPS reconnect',
      ],
      orders_submitted: 40,
      orders_offered_or_assigned: offeredOrAssigned,
      lost_orders: 40 - offeredOrAssigned,
      elapsed_ms: Date.now() - t0,
      sql_invariants_16_checks: inv,
      sql_invariant_violations: invViol,
      passed: offeredOrAssigned === 40 && invViol === 0,
      reproduction_command: 'pnpm build && pnpm exec tsx scripts/bench-faults.ts',
    };

    fs.mkdirSync('docs/benchmarks', { recursive: true });
    fs.writeFileSync('docs/benchmarks/local-fault-recovery.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    if (!report.passed) process.exitCode = 1;
  } finally {
    api.kill('SIGTERM');
    w1.kill('SIGTERM');
    w2.kill('SIGTERM');
    await closeRedis().catch(() => {});
    await closeDb().catch(() => {});
  }
}

main().catch(async (err) => {
  console.error(err);
  await closeRedis().catch(() => {});
  await closeDb().catch(() => {});
  process.exit(1);
});
