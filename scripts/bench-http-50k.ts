import 'dotenv/config';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { buildApp } from '../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../src/config/env.js';
import { closeDb, getPool } from '../src/infra/db.js';
import { closeRedis, getRedis, RedisKeys } from '../src/infra/redis.js';
import { checkExtendedDispatchInvariants } from '../src/modules/dispatch/service.js';
import { startDispatchWorker } from '../src/modules/dispatch/worker.js';
import { signWebhookPayload } from '../src/modules/payments/signature.js';
import { assertDisposableEnvironment } from './_guard.js';

/**
 * Full HTTP Lifecycle Endurance Benchmark (1k -> 3k -> 10k -> 50k orders).
 * Every single order executes real HTTP requests through ALL 8 lifecycle stages:
 *   POST /api/orders -> signed POST /api/payments/webhook -> ACCEPTED -> READY
 *   -> async pg-boss dispatch -> GET /api/riders/:id/offers -> accept
 *   -> PICKED_UP -> DELIVERED
 * Plus continuous 5-second moving rider GPS pings.
 *
 * Uses an accelerated synthetic delivery hold (default 0 ms) explicitly separated
 * from the official 100r/300o/120s benchmark (deliverySimSec=8).
 * Never counts synthetic SQL inserts as completed HTTP orders.
 */
const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const ORDERS = Number(process.argv.find((a) => a.startsWith('--orders='))?.split('=')[1] ?? 1000);
const TARGET_RPS = Number(process.argv.find((a) => a.startsWith('--rate='))?.split('=')[1] ?? 100);
const RIDERS = Number(process.argv.find((a) => a.startsWith('--riders='))?.split('=')[1] ?? 200);
const RESTAURANTS = Number(process.argv.find((a) => a.startsWith('--restaurants='))?.split('=')[1] ?? 20);
const CUSTOMERS = Number(process.argv.find((a) => a.startsWith('--customers='))?.split('=')[1] ?? 200);
const CAPACITY = Number(process.argv.find((a) => a.startsWith('--capacity='))?.split('=')[1] ?? 4);
const RL_ON = process.argv.find((a) => a.startsWith('--rate-limit='))?.split('=')[1] === 'true';
const OUT_FILE = process.argv.find((a) => a.startsWith('--out='))?.split('=')[1] ?? `docs/benchmarks/local-http-${ORDERS}.json`;
const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Bounded reservoir sampler so 50k–100k order runs stay constant-memory. */
class Reservoir {
  private readonly samples: number[] = [];
  public count = 0;
  private maxVal = 0;
  constructor(private readonly cap = 8000) {}
  add(v: number) {
    this.count += 1;
    if (v > this.maxVal) this.maxVal = v;
    if (this.samples.length < this.cap) {
      this.samples.push(v);
    } else {
      const idx = Math.floor(Math.random() * this.count);
      if (idx < this.cap) this.samples[idx] = v;
    }
  }
  stats() {
    if (!this.samples.length) return { count: 0, p50: 0, p95: 0, p99: 0, max: 0 };
    const s = [...this.samples].sort((a, b) => a - b);
    const pick = (p: number) => Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! * 10) / 10;
    return { count: this.count, p50: pick(50), p95: pick(95), p99: pick(99), max: Math.round(this.maxVal * 10) / 10 };
  }
}

async function main() {
  assertDisposableEnvironment({ databaseUrl: TEST_DB, redisUrl: TEST_REDIS, scriptName: 'bench-http-50k' });
  resetEnvCacheForTests();
  process.env.DATABASE_URL = TEST_DB;
  process.env.DATABASE_DIRECT_URL = TEST_DB;
  process.env.REDIS_URL = TEST_REDIS;
  process.env.JWT_SECRET = 'http-50k-endurance-signing-secret-32chars!';
  process.env.ENABLE_EVAL_HOOKS = 'true';
  process.env.ENABLE_RATE_LIMIT = RL_ON ? 'true' : 'false';
  process.env.ENABLE_SURGE = 'true';
  process.env.ENABLE_BATCHING = 'true';
  process.env.PAYMENT_WEBHOOK_SECRET = WEBHOOK_SECRET;
  process.env.WORKER_DISPATCH_CONCURRENCY = process.env.WORKER_DISPATCH_CONCURRENCY ?? '16';
  process.env.WORKER_EXPIRE_CONCURRENCY = process.env.WORKER_EXPIRE_CONCURRENCY ?? '4';
  process.env.PG_POOL_MAX = process.env.PG_POOL_MAX ?? '40';
  process.env.LOG_LEVEL = 'error';
  loadEnv();

  await getRedis().flushdb();
  await getPool().query(`
    TRUNCATE TABLE refund_events, refunds, complaint_evidence, support_messages, support_conversations,
      incident_events, incidents, notifications, order_reviews, favourite_restaurants, customer_addresses,
      menu_items, rider_sessions, payment_events, idempotency_keys, order_events, assignments,
      dispatch_offers, orders, batches, riders, restaurants, users CASCADE;
  `);
  await getPool().query(`DELETE FROM pgboss.job WHERE name IN ('dispatch.order', 'dispatch.offer-expire', 'dispatch.wake-nearby')`);
  await getRedis().del(RedisKeys.ridersGeo, RedisKeys.ridersHeartbeat);

  const app = await buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 3000}`;
  const worker = await startDispatchWorker();

  const center = { lat: 12.9716, lng: 77.5946 };
  const actors = (await (await fetch(`${baseUrl}/api/eval/actors`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      riders: RIDERS,
      restaurants: RESTAURANTS,
      customers: CUSTOMERS,
      near: center,
      rider_capacity: CAPACITY,
    }),
  })).json()) as {
    riders: Array<{ id: string; token: string }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  };

  // Seed all riders online immediately
  await Promise.all(
    actors.riders.map((r, i) =>
      fetch(`${baseUrl}/api/riders/${r.id}/location`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
        body: JSON.stringify({
          lat: center.lat + ((i % 20) - 10) * 0.001,
          lng: center.lng + (Math.floor(i / 20) - 5) * 0.001,
        }),
      }),
    ),
  );

  const latCreate = new Reservoir();
  const latWebhook = new Reservoir();
  const latReady = new Reservoir();
  const latAccept = new Reservoir();
  const latDeliver = new Reservoir();
  const latPing = new Reservoir();

  let running = true;
  let created = 0;
  let delivered = 0;
  let errors = 0;
  let serverErrors = 0;
  let conflicts409 = 0;
  let pings = 0;
  let peakRssMb = 0;
  const tStart = performance.now();

  const sampleRss = () => {
    const mb = Math.round(process.memoryUsage().rss / (1024 * 1024));
    if (mb > peakRssMb) peakRssMb = mb;
  };

  // 5-second rider GPS keepalive loop (real HTTP!)
  const pingLoop = Promise.all(
    actors.riders.map(async (r, i) => {
      await sleep((i % 25) * 200);
      while (running) {
        const p0 = performance.now();
        const pr = await fetch(`${baseUrl}/api/riders/${r.id}/location`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
          body: JSON.stringify({
            lat: center.lat + ((i % 20) - 10) * 0.001 + Math.sin(Date.now() / 15000 + i) * 0.0002,
            lng: center.lng + (Math.floor(i / 20) - 5) * 0.001 + Math.cos(Date.now() / 15000 + i) * 0.0002,
          }),
        }).catch(() => null);
        if (pr?.ok) { pings += 1; latPing.add(performance.now() - p0); }
        await sleep(5000);
      }
    }),
  );

  // Rider offer-poll -> accept -> PICKED_UP -> DELIVERED loop (accelerated 0 ms delivery hold)
  const riderLoop = Promise.all(
    actors.riders.map(async (r) => {
      while (running) {
        const or = await fetch(`${baseUrl}/api/riders/${r.id}/offers`, {
          headers: { authorization: `Bearer ${r.token}` },
        }).catch(() => null);
        if (or?.ok) {
          const { offers } = (await or.json()) as { offers: Array<{ offer_id: string; order_id: string }> };
          for (const f of offers) {
            const a0 = performance.now();
            const ar = await fetch(`${baseUrl}/api/riders/${r.id}/offers/${f.offer_id}/accept`, {
              method: 'POST',
              headers: { authorization: `Bearer ${r.token}` },
            }).catch(() => null);
            if (!ar) { errors += 1; continue; }
            if (ar.status === 409) { conflicts409 += 1; continue; }
            if (!ar.ok) { errors += 1; if (ar.status >= 500) serverErrors += 1; continue; }
            latAccept.add(performance.now() - a0);

            const p1 = await fetch(`${baseUrl}/api/orders/${f.order_id}/status`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
              body: JSON.stringify({ status: 'PICKED_UP' }),
            }).catch(() => null);
            if (!p1?.ok) { errors += 1; if (p1 && p1.status >= 500) serverErrors += 1; continue; }

            const d0 = performance.now();
            const d1 = await fetch(`${baseUrl}/api/orders/${f.order_id}/status`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
              body: JSON.stringify({ status: 'DELIVERED' }),
            }).catch(() => null);
            if (d1?.ok) {
              delivered += 1;
              latDeliver.add(performance.now() - d0);
            } else {
              errors += 1;
              if (d1 && d1.status >= 500) serverErrors += 1;
            }
          }
        }
        await sleep(120);
      }
    }),
  );

  // Progress logger
  const progressTimer = setInterval(() => {
    sampleRss();
    const sec = ((performance.now() - tStart) / 1000).toFixed(1);
    console.log(`[http-${ORDERS}] t=${sec}s created=${created}/${ORDERS} delivered=${delivered}/${ORDERS} errors=${errors} 409=${conflicts409} pings=${pings} rss=${peakRssMb}MB`);
  }, 15_000);

  // Paced producer loop with bounded in-flight concurrency (no unbounded memory spike!)
  const maxInFlight = Math.min(200, Math.max(40, Math.round(TARGET_RPS * 1.5)));
  const inFlight = new Set<Promise<void>>();
  const intervalMs = 1000 / TARGET_RPS;
  const runId = Date.now();

  const submitOne = async (i: number) => {
    const cust = actors.customers[i % actors.customers.length]!;
    const rest = actors.restaurants[i % actors.restaurants.length]!;
    const t0 = performance.now();
    const cr = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': `h50k-${runId}-${i}`,
      },
      body: JSON.stringify({
        restaurant_id: rest.id,
        total: 299,
        delivery: { lat: center.lat + 0.005, lng: center.lng + 0.005 },
      }),
    }).catch(() => null);
    if (!cr?.ok) { errors += 1; if (cr && cr.status >= 500) serverErrors += 1; return; }
    const ord = (await cr.json()) as { id: string };
    created += 1;
    latCreate.add(performance.now() - t0);

    const w0 = performance.now();
    const raw = JSON.stringify({ id: `evt_h50k_${runId}_${i}`, type: 'payment.succeeded', data: { order_id: ord.id, amount: 299 } });
    const wr = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhookPayload(WEBHOOK_SECRET, raw).header },
      body: raw,
    }).catch(() => null);
    if (!wr?.ok) { errors += 1; if (wr && wr.status >= 500) serverErrors += 1; return; }
    latWebhook.add(performance.now() - w0);

    const ar = await fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    }).catch(() => null);
    if (!ar?.ok) { errors += 1; if (ar && ar.status >= 500) serverErrors += 1; return; }

    const r0 = performance.now();
    const rr = await fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
      body: JSON.stringify({ status: 'READY' }),
    }).catch(() => null);
    if (!rr?.ok) { errors += 1; if (rr && rr.status >= 500) serverErrors += 1; return; }
    latReady.add(performance.now() - r0);
  };

  for (let i = 0; i < ORDERS; i++) {
    const due = tStart + i * intervalMs;
    const wait = due - performance.now();
    if (wait > 2) await sleep(wait);

    // Backpressure if producer outruns worker
    while (inFlight.size >= maxInFlight || created - delivered > RIDERS * CAPACITY * 2) {
      await sleep(25);
    }
    const p = submitOne(i).finally(() => inFlight.delete(p));
    inFlight.add(p);
  }
  await Promise.allSettled(inFlight);
  const submitSec = (performance.now() - tStart) / 1000;

  // Drain all remaining orders to DELIVERED
  const drainDeadline = Date.now() + Math.max(90_000, ORDERS * 2);
  while (Date.now() < drainDeadline && delivered < created) {
    await sleep(500);
  }
  running = false;
  clearInterval(progressTimer);
  sampleRss();
  await Promise.allSettled([pingLoop, riderLoop]);
  const totalSec = (performance.now() - tStart) / 1000;

  // Authoritative DB verification + O(N) 17-check SQL invariant audit
  const statusRows = (await getPool().query(`SELECT status, COUNT(*)::int AS cnt FROM orders GROUP BY status`)).rows;
  const dbDelivered = statusRows.find((r) => r.status === 'DELIVERED')?.cnt ?? 0;
  const r2o = (await getPool().query(`
    SELECT
      COUNT(*)::int AS cnt,
      ROUND((PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (first_offer - ready_at))*1000))::numeric, 1) AS p50_ms,
      ROUND((PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (first_offer - ready_at))*1000))::numeric, 1) AS p95_ms,
      ROUND((PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (first_offer - ready_at))*1000))::numeric, 1) AS p99_ms
    FROM (
      SELECT o.id, o.ready_at, MIN(f.offered_at) AS first_offer
      FROM orders o JOIN dispatch_offers f ON f.order_id = o.id
      WHERE o.ready_at IS NOT NULL
      GROUP BY o.id, o.ready_at
    ) s
  `)).rows[0];

  const auditT0 = Date.now();
  const inv = await checkExtendedDispatchInvariants();
  const auditMs = Date.now() - auditT0;
  const invViol = Object.values(inv).reduce((a, b) => a + b, 0);

  const report = {
    artifact_schema: 'tomato-http-lifecycle-endurance-v1',
    audited_at: new Date().toISOString(),
    environment: 'Local isolated HTTP (1 Fastify + dedicated pg-boss worker + PG 18 + Redis 8)',
    profile: 'accelerated_synthetic_http_lifecycle_0ms_delivery_hold',
    config: {
      orders: ORDERS,
      target_rps: TARGET_RPS,
      riders: RIDERS,
      restaurants: RESTAURANTS,
      customers: CUSTOMERS,
      rider_capacity: CAPACITY,
      rate_limit_enabled: RL_ON,
      batching_enabled: true,
      surge_enabled: true,
      delivery_hold_ms: 0,
    },
    timing: {
      submit_elapsed_sec: Number(submitSec.toFixed(2)),
      total_elapsed_sec: Number(totalSec.toFixed(2)),
      achieved_create_rps: Number((created / Math.max(0.1, submitSec)).toFixed(2)),
      achieved_delivered_rps: Number((dbDelivered / Math.max(0.1, totalSec)).toFixed(2)),
      audit_17_checks_ms: auditMs,
    },
    outcomes: {
      orders_created: created,
      orders_delivered_client: delivered,
      orders_delivered_db: dbDelivered,
      status_breakdown: statusRows,
      location_pings_ok: pings,
      expected_409_conflicts: conflicts409,
      errors,
      server_errors: serverErrors,
      peak_rss_mb: peakRssMb,
    },
    latency_ms: {
      order_create: latCreate.stats(),
      payment_webhook: latWebhook.stats(),
      ready_http: latReady.stats(),
      offer_accept: latAccept.stats(),
      deliver_http: latDeliver.stats(),
      location_ping: latPing.stats(),
      db_ready_to_first_offer: r2o,
    },
    sql_invariants_17_checks: inv,
    sql_invariant_violations: invViol,
    passed: dbDelivered === ORDERS && errors === 0 && serverErrors === 0 && invViol === 0,
    methodology_notes: [
      'Every order executes real individual HTTP requests through create -> HMAC webhook -> ACCEPTED -> READY -> async dispatch -> offer accept -> PICKED_UP -> DELIVERED.',
      'Accelerated 0 ms delivery hold tests backend/queue/DB lifecycle throughput and correctness — NOT real-world courier travel time.',
      'Latency percentiles use bounded reservoir sampling (cap 8,000) to keep generator RAM constant.',
    ],
  };

  fs.mkdirSync('docs/benchmarks', { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));

  await worker.stop().catch(() => {});
  await app.close().catch(() => {});
  await closeRedis().catch(() => {});
  await closeDb().catch(() => {});
  if (!report.passed) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  await closeRedis().catch(() => {});
  await closeDb().catch(() => {});
  process.exit(1);
});
