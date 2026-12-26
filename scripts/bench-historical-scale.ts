import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { eq } from 'drizzle-orm';
import { loadEnv, resetEnvCacheForTests } from '../src/config/env.js';
import { restaurants } from '../src/db/schema.js';
import { closeDb, getDb, getPool } from '../src/infra/db.js';
import { getDispatchQueue } from '../src/infra/queue.js';
import { closeRedis, getRedis } from '../src/infra/redis.js';
import { checkExtendedDispatchInvariants, dispatchOrder } from '../src/modules/dispatch/service.js';
import { provisionEvalActors } from '../src/modules/eval/service.js';
import { recordRiderLocation } from '../src/modules/locations/service.js';
import { createOrder, updateOrderStatus } from '../src/modules/orders/service.js';
import { processPaymentWebhook } from '../src/modules/payments/service.js';
import { signWebhookPayload } from '../src/modules/payments/signature.js';
import type { AuthClaims } from '../src/modules/auth/jwt.js';
import { assertDisposableEnvironment } from './_guard.js';

/**
 * Phase 7: Progressive Historical DB Endurance Benchmark (1k -> 50k -> 100k -> 250k -> 500k -> 1M rows).
 * Measures dispatchOrder latency, order lookup, replay cursor, EXPLAIN ANALYZE plans,
 * table/index sizes, and full 17-check SQL invariant audit time at each milestone.
 */
const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const STAGES = (process.argv.find((a) => a.startsWith('--stages='))?.split('=')[1] ?? '1000,50000,100000,500000')
  .split(',')
  .map(Number)
  .filter((n) => n > 0)
  .sort((a, b) => a - b);
const OUT_FILE = process.argv.find((a) => a.startsWith('--out='))?.split('=')[1] ?? 'docs/benchmarks/local-historical-scale.json';
const PROBES = 25;

function pct(vals: number[]) {
  if (!vals.length) return { count: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const s = [...vals].sort((a, b) => a - b);
  const pick = (p: number) => Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! * 10) / 10;
  return { count: s.length, p50: pick(50), p95: pick(95), p99: pick(99), max: Math.round(s[s.length - 1]! * 10) / 10 };
}

async function seedChunked(startIdx: number, targetAdd: number, restId: string, custId: string, riderId: string) {
  const pool = getPool();
  const chunkSize = 10_000;
  for (let done = 0; done < targetAdd; done += chunkSize) {
    const n = Math.min(chunkSize, targetAdd - done);
    const offset = startIdx + done;
    await pool.query(
      `
      WITH gen AS (
        SELECT
          gen_random_uuid() AS oid,
          now() - (($5::bigint + g::bigint) * interval '20 minutes') AS base_ts
        FROM generate_series(1, $1) AS g
      ),
      ins_o AS (
        INSERT INTO orders (
          id, customer_id, restaurant_id, assigned_rider_id, status, payment_status, dispatch_status,
          currency, subtotal_minor, delivery_fee_minor, total_minor,
          delivery_lat, delivery_lng, surge_multiplier,
          placed_at, accepted_at, ready_at, picked_up_at, delivered_at, updated_at
        )
        SELECT
          oid, $2::uuid, $3::uuid, $4::uuid, 'DELIVERED', 'SUCCEEDED', 'COMPLETED',
          'INR', 300, 0, 300,
          19.0860, 72.8877, 1.0,
          base_ts, base_ts + interval '30 seconds', base_ts + interval '5 minutes',
          base_ts + interval '8 minutes', base_ts + interval '18 minutes', base_ts + interval '18 minutes'
        FROM gen
        RETURNING id, placed_at, delivered_at
      ),
      ins_a AS (
        INSERT INTO assignments (id, order_id, rider_id, state, accepted_at, ended_at)
        SELECT gen_random_uuid(), id, $4::uuid, 'COMPLETED', placed_at + interval '6 minutes', delivered_at
        FROM ins_o
      )
      INSERT INTO order_events (order_id, event_type, actor_role, from_status, to_status, order_version, created_at)
      SELECT id, 'STATUS_DELIVERED', 'rider', 'PICKED_UP', 'DELIVERED', 5, delivered_at
      FROM ins_o
      `,
      [n, custId, restId, riderId, offset],
    );
  }
}

async function main() {
  assertDisposableEnvironment({ databaseUrl: TEST_DB, redisUrl: TEST_REDIS, scriptName: 'bench-historical-scale' });
  resetEnvCacheForTests();
  process.env.DATABASE_URL = TEST_DB;
  process.env.DATABASE_DIRECT_URL = TEST_DB;
  process.env.REDIS_URL = TEST_REDIS;
  process.env.JWT_SECRET = 'hist-scale-signing-secret-32chars-ok!!';
  process.env.ENABLE_EVAL_HOOKS = 'true';
  process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
  process.env.LOG_LEVEL = 'silent';
  loadEnv();

  await getRedis().flushdb();
  await getPool().query(`
    TRUNCATE TABLE refund_events, refunds, complaint_evidence, support_messages, support_conversations,
      incident_events, incidents, notifications, order_reviews, favourite_restaurants, customer_addresses,
      menu_items, rider_sessions, payment_events, idempotency_keys, order_events, assignments,
      dispatch_offers, orders, batches, riders, restaurants, users CASCADE;
  `);
  await getDispatchQueue().start();

  const actors = await provisionEvalActors({
    riders: 10, restaurants: 1, customers: 1, near: { lat: 19.076, lng: 72.8777 }, rider_capacity: 2,
  });
  const rest = actors.restaurants[0]!;
  const [restRow] = await getDb().select().from(restaurants).where(eq(restaurants.id, rest.id));
  const restClaims: AuthClaims = { actorId: randomUUID(), role: 'restaurant', restaurantIds: [rest.id] };
  const adminClaims: AuthClaims = { actorId: randomUUID(), role: 'admin' };
  const custId = actors.customers[0]!.id;
  const riderIds = actors.riders.map((r) => r.id);
  const riderClaims: AuthClaims[] = riderIds.map((rid) => ({ actorId: randomUUID(), role: 'rider', riderId: rid }));

  let seeded = 0;
  const stageResults = [];
  const pool = getPool();

  for (const target of STAGES) {
    const add = Math.max(0, target - seeded);
    const seedT0 = Date.now();
    if (add > 0) {
      console.log(`[hist-scale] Seeding +${add} rows -> ${target}...`);
      await seedChunked(seeded, add, rest.id, custId, riderIds[0]!);
      seeded += add;
    }
    const seedMs = Date.now() - seedT0;
    await pool.query('ANALYZE orders, assignments, order_events;');

    const dispLat: number[] = [];
    const lookupLat: number[] = [];
    let lastOrderId = '';
    for (let i = 0; i < PROBES; i++) {
      const rIdx = i % riderIds.length;
      await recordRiderLocation({
        claims: riderClaims[rIdx]!, riderId: riderIds[rIdx]!,
        input: { lat: restRow!.lat + 0.001 * (rIdx % 5), lng: restRow!.lng + 0.001 * Math.floor(rIdx / 5) },
      });
      const { order } = await createOrder({
        claims: { actorId: custId, role: 'customer' },
        idempotencyKey: `hs-${target}-${i}-${randomUUID()}`,
        input: { restaurant_id: rest.id, total: 299, delivery: { lat: restRow!.lat + 0.01, lng: restRow!.lng + 0.01 } },
      });
      lastOrderId = order.id;
      const raw = Buffer.from(JSON.stringify({ id: `evt_hs_${target}_${i}_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 299 } }));
      await processPaymentWebhook({ rawBody: raw, signatureHeader: signWebhookPayload('whsec_aiopen_r2_test', raw.toString('utf8')).header });
      await updateOrderStatus({ claims: restClaims, orderId: order.id, input: { status: 'ACCEPTED' } });
      await updateOrderStatus({ claims: restClaims, orderId: order.id, input: { status: 'READY' } });

      const t0 = performance.now();
      await dispatchOrder(order.id);
      dispLat.push(performance.now() - t0);

      const q0 = performance.now();
      await pool.query('SELECT id, status, payment_status, dispatch_status FROM orders WHERE id = $1', [order.id]);
      lookupLat.push(performance.now() - q0);

      await updateOrderStatus({ claims: adminClaims, orderId: order.id, input: { status: 'CANCELLED', reason: 'cleanup' } });
    }

    const planRes = await pool.query(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT id FROM orders WHERE status = 'READY' AND dispatch_status = 'WAITING' ORDER BY ready_at LIMIT 20`,
    );
    const planObj = planRes.rows[0]['QUERY PLAN'][0];
    const replayPlan = await pool.query(
      `EXPLAIN (ANALYZE, FORMAT JSON) SELECT id, event_type FROM order_events WHERE order_id = $1 ORDER BY id ASC LIMIT 50`,
      [lastOrderId],
    );

    await pool.query('SET statement_timeout = 180000');
    const auditT0 = Date.now();
    const inv = await checkExtendedDispatchInvariants();
    const auditMs = Date.now() - auditT0;
    await pool.query('SET statement_timeout = 0');
    const invViol = Object.values(inv).reduce((a, b) => a + b, 0);

    const sizes = (await pool.query(`
      SELECT
        pg_size_pretty(pg_total_relation_size('orders')) AS orders_total,
        pg_size_pretty(pg_indexes_size('orders')) AS orders_idx,
        pg_size_pretty(pg_total_relation_size('assignments')) AS assignments_total,
        pg_size_pretty(pg_total_relation_size('order_events')) AS events_total,
        (SELECT COUNT(*)::int FROM orders) AS orders_rows
    `)).rows[0];

    const stageSummary = {
      target_orders: target,
      actual_orders: sizes.orders_rows,
      seed_elapsed_ms: seedMs,
      dispatch_latency_ms: pct(dispLat),
      order_pk_lookup_ms: pct(lookupLat),
      waiting_query_plan_node: planObj.Plan['Node Type'],
      waiting_query_exec_ms: Number(planObj['Execution Time'].toFixed(3)),
      replay_query_exec_ms: Number(replayPlan.rows[0]['QUERY PLAN'][0]['Execution Time'].toFixed(3)),
      audit_17_checks_ms: auditMs,
      audit_17_violations: invViol,
      sizes,
    };
    console.log(`[hist-scale] stage ${target}:`, JSON.stringify(stageSummary));
    stageResults.push(stageSummary);
    if (invViol > 0) break;
  }

  const report = {
    artifact_schema: 'tomato-historical-scale-v1',
    audited_at: new Date().toISOString(),
    environment: process.env.HISTORICAL_ENV_LABEL ?? 'Local isolated PostgreSQL 17 + Valkey 8 (accelerated synthetic historical rows)',
    stages: stageResults,
    passed: stageResults.every((s) => s.audit_17_violations === 0),
  };

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));

  await getDispatchQueue().stop().catch(() => {});
  await closeRedis().catch(() => {});
  await closeDb().catch(() => {});
  if (!report.passed) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  await getDispatchQueue().stop().catch(() => {});
  await closeRedis().catch(() => {});
  await closeDb().catch(() => {});
  process.exit(1);
});
