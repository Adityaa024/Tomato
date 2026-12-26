import 'dotenv/config';
import fs from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { sql } from 'drizzle-orm';
import { loadEnv, resetEnvCacheForTests } from '../src/config/env.js';
import { orders } from '../src/db/schema.js';
import { closeDb, getDb, getPool } from '../src/infra/db.js';
import { closeRedis, getRedis } from '../src/infra/redis.js';
import { checkExtendedDispatchInvariants } from '../src/modules/dispatch/service.js';
import { signWebhookPayload } from '../src/modules/payments/signature.js';
import { assertDisposableEnvironment } from './_guard.js';

/**
 * Full-lifecycle isolated fault-injection & recovery verification (300 orders):
 * 1. Dual concurrent OS worker processes sharing pg-boss queue
 * 2. Hard SIGKILL of Worker 1 at order 100/300 while Worker 2 continues
 * 3. Valkey FLUSHDB total cache loss at order 200/300 + full rider GPS reconnect
 * 4. Complete end-to-end delivery verification (READY -> OFFER -> ACCEPT -> PICKED_UP -> DELIVERED)
 * 5. Final 16-check SQL invariant audit
 */
const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const TOTAL_ORDERS = Number(process.argv.find((a) => a.startsWith('--orders='))?.split('=')[1] ?? 300);
const TOTAL_RIDERS = Number(process.argv.find((a) => a.startsWith('--riders='))?.split('=')[1] ?? 60);
const SHARED_ENV = {
  ...process.env,
  DATABASE_URL: TEST_DB,
  DATABASE_DIRECT_URL: TEST_DB,
  REDIS_URL: TEST_REDIS,
  JWT_SECRET: 'fault-inject-300-signing-secret-at-least-32-chars!',
  ENABLE_EVAL_HOOKS: 'true',
  ENABLE_RATE_LIMIT: 'false',
  PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
  RUN_WORKER_IN_API: 'false',
  CHECK_WORKER_HEALTH: 'true',
  LOG_LEVEL: 'error',
  PORT: '3112',
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const startChild = (script: string): ChildProcess => spawn(process.execPath, [script], { env: SHARED_ENV, stdio: 'ignore' });

async function waitReady(baseUrl: string) {
  for (let i = 0; i < 60; i++) {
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
  assertDisposableEnvironment({ databaseUrl: TEST_DB, redisUrl: TEST_REDIS, scriptName: 'bench-faults-300' });
  Object.assign(process.env, SHARED_ENV);
  loadEnv();

  await getRedis().flushdb();
  await getPool().query(`
    TRUNCATE TABLE refund_events, refunds, complaint_evidence, support_messages, support_conversations,
      incident_events, incidents, notifications, order_reviews, favourite_restaurants, customer_addresses,
      menu_items, rider_sessions, payment_events, idempotency_keys, order_events, assignments,
      dispatch_offers, orders, batches, riders, restaurants, users CASCADE;
  `);

  const baseUrl = 'http://127.0.0.1:3112';
  const api = startChild('dist/src/server.js');
  const w1 = startChild('dist/src/worker.js');
  const w2 = startChild('dist/src/worker.js');
  let stopRiders = false;

  try {
    await waitReady(baseUrl);
    const t0 = Date.now();

    const actors = (await (await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        riders: TOTAL_RIDERS,
        restaurants: 6,
        customers: TOTAL_ORDERS,
        near: { lat: 25.5941, lng: 85.1376 },
        rider_capacity: 2,
      }),
    })).json()) as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    const pingAllRiders = async (offset = 0) => {
      for (let i = 0; i < actors.riders.length; i += 20) {
        await Promise.all(
          actors.riders.slice(i, i + 20).map((r, j) => {
            const idx = i + j;
            return fetch(`${baseUrl}/api/riders/${r.id}/location`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
              body: JSON.stringify({
                lat: 25.5941 + ((idx % 10) * 0.001) + offset,
                lng: 85.1376 + (Math.floor(idx / 10) * 0.001) + offset,
              }),
            });
          }),
        );
      }
    };

    await pingAllRiders(0);

    // Background rider poll-accept-pickup-deliver loop (real HTTP lifecycle!)
    let acceptedCount = 0;
    let deliveredCount = 0;
    const riderLoop = async (rider: { id: string; token: string }, idx: number) => {
      let lastPing = Date.now();
      while (!stopRiders) {
        if (Date.now() - lastPing > 10_000) {
          lastPing = Date.now();
          await fetch(`${baseUrl}/api/riders/${rider.id}/location`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${rider.token}` },
            body: JSON.stringify({ lat: 25.5941 + (idx % 10) * 0.001, lng: 85.1376 + Math.floor(idx / 10) * 0.001 }),
          }).catch(() => {});
        }
        try {
          const r = await fetch(`${baseUrl}/api/riders/${rider.id}/offers`, {
            headers: { authorization: `Bearer ${rider.token}` },
          });
          if (r.ok) {
            const { offers } = (await r.json()) as { offers: Array<{ offer_id: string; order_id: string }> };
            for (const o of offers) {
              const acc = await fetch(`${baseUrl}/api/riders/${rider.id}/offers/${o.offer_id}/accept`, {
                method: 'POST',
                headers: { authorization: `Bearer ${rider.token}` },
              });
              if (acc.ok) {
                acceptedCount += 1;
                await fetch(`${baseUrl}/api/orders/${o.order_id}/status`, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json', authorization: `Bearer ${rider.token}` },
                  body: JSON.stringify({ status: 'PICKED_UP' }),
                });
                const del = await fetch(`${baseUrl}/api/orders/${o.order_id}/status`, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json', authorization: `Bearer ${rider.token}` },
                  body: JSON.stringify({ status: 'DELIVERED' }),
                });
                if (del.ok) deliveredCount += 1;
              }
            }
          }
        } catch { /* retry next tick */ }
        await sleep(250);
      }
    };

    const riderLoops = actors.riders.map((r, i) => riderLoop(r, i));

    // Submit 300 orders in batches of 10 with mid-workload fault injections!
    let w1Killed = false;
    let redisFlushed = false;
    let submitted = 0;

    for (let i = 0; i < TOTAL_ORDERS; i++) {
      if (i === Math.floor(TOTAL_ORDERS / 3) && !w1Killed) {
        w1.kill('SIGKILL');
        w1Killed = true;
        console.log(`[fault-300] Injected Worker 1 SIGKILL at order ${i}/${TOTAL_ORDERS}`);
      }
      if (i === Math.floor((TOTAL_ORDERS * 2) / 3) && !redisFlushed) {
        await getRedis().flushdb();
        redisFlushed = true;
        await pingAllRiders(0.0002);
        console.log(`[fault-300] Injected Valkey FLUSHDB + rider reconnect at order ${i}/${TOTAL_ORDERS}`);
      }

      const rest = actors.restaurants[i % actors.restaurants.length]!;
      const cust = actors.customers[i]!;
      const cr = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${cust.token}`, 'idempotency-key': `flt300-${i}-${Date.now()}` },
        body: JSON.stringify({ restaurant_id: rest.id, total: 250, delivery: { lat: 25.60 + (i % 5) * 0.001, lng: 85.145 } }),
      });
      if (!cr.ok) continue;
      const o = (await cr.json()) as { id: string };
      submitted += 1;
      const raw = Buffer.from(JSON.stringify({ id: `evt_flt300_${i}_${Date.now()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: 250 } }));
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
      if ((i + 1) % 50 === 0) {
        console.log(`[fault-300] submitted=${submitted} accepted=${acceptedCount} delivered=${deliveredCount}`);
      }
    }

    // Drain until all 300 orders reach DELIVERED (up to 90s)
    const deadline = Date.now() + 90_000;
    let dbDelivered = 0;
    while (Date.now() < deadline) {
      const [row] = await getDb()
        .select({ cnt: sql<number>`COUNT(*)::int` })
        .from(orders)
        .where(sql`${orders.status} = 'DELIVERED'`);
      dbDelivered = row?.cnt ?? 0;
      if (dbDelivered === TOTAL_ORDERS) break;
      await sleep(500);
    }

    stopRiders = true;
    await Promise.allSettled(riderLoops);

    const inv = await checkExtendedDispatchInvariants();
    const invViol = Object.values(inv).reduce((a, b) => a + b, 0);
    const report = {
      artifact_schema: 'tomato-fault-recovery-v2',
      audited_at: new Date().toISOString(),
      environment: 'Local isolated OS processes (1 API + 2 workers + PostgreSQL 17 + Valkey 8)',
      faults_injected: [
        `Worker 1 hard SIGKILL at order ${Math.floor(TOTAL_ORDERS / 3)}/${TOTAL_ORDERS} while Worker 2 kept serving`,
        `Valkey FLUSHDB total cache loss at order ${Math.floor((TOTAL_ORDERS * 2) / 3)}/${TOTAL_ORDERS} followed by rider GPS reconnect`,
      ],
      riders: TOTAL_RIDERS,
      orders_submitted: submitted,
      orders_delivered: dbDelivered,
      lost_orders: TOTAL_ORDERS - dbDelivered,
      elapsed_ms: Date.now() - t0,
      sql_invariants_16_checks: inv,
      sql_invariant_violations: invViol,
      passed: submitted === TOTAL_ORDERS && dbDelivered === TOTAL_ORDERS && invViol === 0,
      reproduction_command: `pnpm build && pnpm exec tsx scripts/bench-faults-300.ts --orders=${TOTAL_ORDERS} --riders=${TOTAL_RIDERS}`,
    };

    fs.mkdirSync('docs/benchmarks', { recursive: true });
    fs.writeFileSync('docs/benchmarks/local-fault-recovery-300.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    if (!report.passed) process.exitCode = 1;
  } finally {
    stopRiders = true;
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
