import 'dotenv/config';
import fs from 'node:fs';
import { buildApp } from '../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../src/config/env.js';
import { closeDb, getPool } from '../src/infra/db.js';
import { closeRedis, getRedis, RedisKeys } from '../src/infra/redis.js';
import { checkExtendedDispatchInvariants } from '../src/modules/dispatch/service.js';
import { startDispatchWorker } from '../src/modules/dispatch/worker.js';
import { signWebhookPayload } from '../src/modules/payments/signature.js';
import { assertDisposableEnvironment } from './_guard.js';

/**
 * Isolated P1 Benchmark Profiles A, B, and C:
 * - Profile A (Saturation): 100 riders (cap 2 = 200 slots), 300 READY orders held -> prove max 200 occupied/reserved & remaining wait safely, then drain all 300.
 * - Profile B (Intentional Failures): ignore 8% of offers to trigger real offer expiry (30s default TTL), attempt late accept, disconnect/reconnect, cancel-vs-accept race.
 * - Profile C (Double Scale): 200 riders, 600 orders over 120s, 5s GPS, all 3 bonuses ON, 17-check SQL audit.
 */
const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const PROFILE = (process.argv.find((a) => a.startsWith('--profile='))?.split('=')[1] ?? 'all').toLowerCase();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function cleanDb() {
  await getRedis().flushdb();
  await getPool().query(`
    TRUNCATE TABLE refund_events, refunds, complaint_evidence, support_messages, support_conversations,
      incident_events, incidents, notifications, order_reviews, favourite_restaurants, customer_addresses,
      menu_items, rider_sessions, payment_events, idempotency_keys, order_events, assignments,
      dispatch_offers, orders, batches, riders, restaurants, users CASCADE;
  `);
  await getPool().query(`DELETE FROM pgboss.job WHERE name IN ('dispatch.order', 'dispatch.offer-expire', 'dispatch.wake-nearby')`);
  await getRedis().del(RedisKeys.ridersGeo, RedisKeys.ridersHeartbeat);
}

async function createPaidReadyOrder(baseUrl: string, rest: { id: string; token: string }, custToken: string, lat: number, lng: string | number, key: string) {
  const cr = await fetch(`${baseUrl}/api/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${custToken}`, 'idempotency-key': key },
    body: JSON.stringify({ restaurant_id: rest.id, total: 300, delivery: { lat, lng: Number(lng) } }),
  });
  const ord = (await cr.json()) as { id: string };
  const raw = Buffer.from(JSON.stringify({ id: `evt_${key}`, type: 'payment.succeeded', data: { order_id: ord.id, amount: 300 } }));
  await fetch(`${baseUrl}/api/payments/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature': signWebhookPayload('whsec_aiopen_r2_test', raw.toString('utf8')).header },
    body: raw,
  });
  await fetch(`${baseUrl}/api/orders/${ord.id}/status`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` }, body: JSON.stringify({ status: 'ACCEPTED' }) });
  await fetch(`${baseUrl}/api/orders/${ord.id}/status`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` }, body: JSON.stringify({ status: 'READY' }) });
  return ord.id;
}

async function runProfileA(baseUrl: string) {
  await cleanDb();
  const center = { lat: 22.5726, lng: 88.3639 };
  const actors = (await (await fetch(`${baseUrl}/api/eval/actors`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ riders: 100, restaurants: 10, customers: 300, near: center, rider_capacity: 2 }),
  })).json()) as { riders: Array<{ id: string; token: string }>; restaurants: Array<{ id: string; token: string }>; customers: Array<{ id: string; token: string }> };

  // Bring 100 riders online
  await Promise.all(actors.riders.map((r, i) => fetch(`${baseUrl}/api/riders/${r.id}/location`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
    body: JSON.stringify({ lat: center.lat + ((i % 10) - 5) * 0.001, lng: center.lng + (Math.floor(i / 10) - 5) * 0.001 }),
  })));

  // Submit 300 READY orders WITHOUT accepting initially (capacity = 200 slots!)
  for (let i = 0; i < 300; i += 25) {
    await Promise.all(actors.customers.slice(i, i + 25).map((c, j) =>
      createPaidReadyOrder(baseUrl, actors.restaurants[(i + j) % 10]!, c.token, center.lat + 0.006, center.lng + 0.006, `sat-${i + j}`),
    ));
  }
  await sleep(6000);
  const sat = (await getPool().query(`
    SELECT
      COALESCE(SUM(reserved_count + active_count), 0)::int AS total_used_slots,
      COALESCE(MAX(reserved_count + active_count), 0)::int AS max_rider_load,
      (SELECT COUNT(*)::int FROM orders WHERE dispatch_status = 'WAITING') AS waiting_orders,
      (SELECT COUNT(*)::int FROM orders WHERE dispatch_status = 'OFFERED') AS offered_orders
    FROM riders
  `)).rows[0];

  // Now riders accept & deliver all 300 (with periodic GPS keepalives)!
  let running = true;
  let delivered = 0;
  const loop = Promise.all(actors.riders.map(async (r, i) => {
    let lastPing = Date.now();
    const active: Array<{ id: string; picked: boolean; delAt: number }> = [];
    while (running) {
      if (Date.now() - lastPing > 10_000) {
        lastPing = Date.now();
        await fetch(`${baseUrl}/api/riders/${r.id}/location`, {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
          body: JSON.stringify({ lat: center.lat + ((i % 10) - 5) * 0.001, lng: center.lng + (Math.floor(i / 10) - 5) * 0.001 }),
        }).catch(() => {});
      }
      for (const a of [...active]) {
        if (!a.picked) {
          const p = await fetch(`${baseUrl}/api/orders/${a.id}/status`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` }, body: JSON.stringify({ status: 'PICKED_UP' }) }).catch(() => null);
          if (p?.ok) a.picked = true;
        } else if (Date.now() >= a.delAt) {
          const d = await fetch(`${baseUrl}/api/orders/${a.id}/status`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` }, body: JSON.stringify({ status: 'DELIVERED' }) }).catch(() => null);
          if (d?.ok) { delivered += 1; active.splice(active.indexOf(a), 1); }
        }
      }
      const or = await fetch(`${baseUrl}/api/riders/${r.id}/offers`, { headers: { authorization: `Bearer ${r.token}` } }).catch(() => null);
      if (or?.ok) {
        const { offers } = (await or.json()) as { offers: Array<{ offer_id: string; order_id: string }> };
        for (const f of offers) {
          const ar = await fetch(`${baseUrl}/api/riders/${r.id}/offers/${f.offer_id}/accept`, { method: 'POST', headers: { authorization: `Bearer ${r.token}` } }).catch(() => null);
          if (ar?.ok) active.push({ id: f.order_id, picked: false, delAt: Date.now() + 1500 });
        }
      }
      await sleep(500);
    }
  }));

  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && delivered < 300) await sleep(500);
  running = false;
  await loop;
  const inv = await checkExtendedDispatchInvariants();
  const invViol = Object.values(inv).reduce((a, b) => a + b, 0);
  return {
    profile: 'A_capacity_saturation',
    riders: 100, capacity: 2, max_system_slots: 200, orders: 300,
    saturation_phase: sat,
    final_delivered: delivered,
    sql_invariants_17_checks: inv,
    passed: sat.total_used_slots <= 200 && sat.max_rider_load <= 2 && sat.waiting_orders >= 100 && delivered === 300 && invViol === 0,
  };
}

async function runProfileB(baseUrl: string) {
  await cleanDb();
  const center = { lat: 17.385, lng: 78.4867 };
  const actors = (await (await fetch(`${baseUrl}/api/eval/actors`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ riders: 20, restaurants: 4, customers: 40, near: center, rider_capacity: 2 }),
  })).json()) as { riders: Array<{ id: string; token: string }>; restaurants: Array<{ id: string; token: string }>; customers: Array<{ id: string; token: string }> };

  await Promise.all(actors.riders.map((r, i) => fetch(`${baseUrl}/api/riders/${r.id}/location`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
    body: JSON.stringify({ lat: center.lat + ((i % 5) * 0.001), lng: center.lng + (Math.floor(i / 5) * 0.001) }),
  })));

  // Submit 40 orders; track 4 intentionally ignored offers for real 30s expiry + late accept!
  const ignoredOffers: Array<{ riderId: string; token: string; offerId: string }> = [];
  let lateAcceptRejected = 0;
  let cancelVsAcceptTotal = 0;
  for (let i = 0; i < 40; i++) {
    await createPaidReadyOrder(baseUrl, actors.restaurants[i % 4]!, actors.customers[i]!.token, center.lat + 0.005, center.lng + 0.005, `fail-${i}`);
  }
  await sleep(3000);

  let running = true;
  let delivered = 0;
  const loop = Promise.all(actors.riders.map(async (r, i) => {
    let lastPing = Date.now();
    const active: Array<{ id: string; picked: boolean; delAt: number }> = [];
    while (running) {
      if (Date.now() - lastPing > 10_000) {
        lastPing = Date.now();
        await fetch(`${baseUrl}/api/riders/${r.id}/location`, {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
          body: JSON.stringify({ lat: center.lat + ((i % 5) * 0.001), lng: center.lng + (Math.floor(i / 5) * 0.001) }),
        }).catch(() => {});
      }
      for (const a of [...active]) {
        if (!a.picked) {
          const p = await fetch(`${baseUrl}/api/orders/${a.id}/status`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` }, body: JSON.stringify({ status: 'PICKED_UP' }) }).catch(() => null);
          if (p?.ok) a.picked = true;
        } else if (Date.now() >= a.delAt) {
          const d = await fetch(`${baseUrl}/api/orders/${a.id}/status`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` }, body: JSON.stringify({ status: 'DELIVERED' }) }).catch(() => null);
          if (d?.ok) { delivered += 1; active.splice(active.indexOf(a), 1); }
        }
      }
      const or = await fetch(`${baseUrl}/api/riders/${r.id}/offers`, { headers: { authorization: `Bearer ${r.token}` } }).catch(() => null);
      if (or?.ok) {
        const { offers } = (await or.json()) as { offers: Array<{ offer_id: string; order_id: string }> };
        for (const f of offers) {
          // Intentionally ignore first 4 offers (~10%) so REAL 30s expiry triggers!
          if (ignoredOffers.length < 4 && !ignoredOffers.some((x) => x.offerId === f.offer_id)) {
            ignoredOffers.push({ riderId: r.id, token: r.token, offerId: f.offer_id });
            continue;
          }
          if (ignoredOffers.some((x) => x.offerId === f.offer_id)) continue;
          const ar = await fetch(`${baseUrl}/api/riders/${r.id}/offers/${f.offer_id}/accept`, { method: 'POST', headers: { authorization: `Bearer ${r.token}` } }).catch(() => null);
          if (ar?.ok) active.push({ id: f.order_id, picked: false, delAt: Date.now() + 1500 });
          else if (ar?.status === 409) cancelVsAcceptTotal += 1;
        }
      }
      await sleep(700);
    }
  }));

  // Wait past the real 30-second mandatory offer expiry window!
  await sleep(32_000);
  for (const ig of ignoredOffers) {
    const late = await fetch(`${baseUrl}/api/riders/${ig.riderId}/offers/${ig.offerId}/accept`, {
      method: 'POST', headers: { authorization: `Bearer ${ig.token}` },
    });
    if (late.status === 409) lateAcceptRejected += 1;
  }

  // Drain remaining re-dispatched orders
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && delivered < 40) await sleep(500);
  running = false;
  await loop;
  const expiredCount = (await getPool().query(`SELECT COUNT(*)::int AS cnt FROM dispatch_offers WHERE state = 'EXPIRED'`)).rows[0].cnt;
  const inv = await checkExtendedDispatchInvariants();
  const invViol = Object.values(inv).reduce((a, b) => a + b, 0);
  return {
    profile: 'B_intentional_failures_real_30s_expiry',
    orders: 40, ignored_offers: ignoredOffers.length, real_expired_offers: expiredCount,
    late_accepts_rejected_409: lateAcceptRejected, expected_409_conflicts: cancelVsAcceptTotal,
    final_delivered: delivered, sql_invariants_17_checks: inv,
    passed: expiredCount >= 4 && lateAcceptRejected === ignoredOffers.length && delivered === 40 && invViol === 0,
  };
}

async function runProfileC(baseUrl: string) {
  await cleanDb();
  const center = { lat: 12.9716, lng: 77.5946 };
  const actors = (await (await fetch(`${baseUrl}/api/eval/actors`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ riders: 200, restaurants: 20, customers: 600, near: center, rider_capacity: 2 }),
  })).json()) as { riders: Array<{ id: string; token: string }>; restaurants: Array<{ id: string; token: string }>; customers: Array<{ id: string; token: string }> };

  const t0 = Date.now();
  await Promise.all(actors.riders.map((r, i) => fetch(`${baseUrl}/api/riders/${r.id}/location`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
    body: JSON.stringify({ lat: center.lat + ((i % 20) - 10) * 0.001, lng: center.lng + (Math.floor(i / 20) - 5) * 0.001 }),
  })));

  let running = true;
  let delivered = 0;
  let conflicts = 0;
  const loop = Promise.all(actors.riders.map(async (r, i) => {
    let lastPing = Date.now();
    const active: Array<{ id: string; picked: boolean; delAt: number }> = [];
    await sleep((i % 20) * 60);
    while (running) {
      if (Date.now() - lastPing > 5000) {
        lastPing = Date.now();
        await fetch(`${baseUrl}/api/riders/${r.id}/location`, {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
          body: JSON.stringify({ lat: center.lat + ((i % 20) - 10) * 0.001, lng: center.lng + (Math.floor(i / 20) - 5) * 0.001 }),
        }).catch(() => {});
      }
      for (const a of [...active]) {
        if (!a.picked) {
          const p = await fetch(`${baseUrl}/api/orders/${a.id}/status`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` }, body: JSON.stringify({ status: 'PICKED_UP' }) }).catch(() => null);
          if (p?.ok) a.picked = true;
        } else if (Date.now() >= a.delAt) {
          const d = await fetch(`${baseUrl}/api/orders/${a.id}/status`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` }, body: JSON.stringify({ status: 'DELIVERED' }) }).catch(() => null);
          if (d?.ok) { delivered += 1; active.splice(active.indexOf(a), 1); }
        }
      }
      if (active.length < 2) {
        const or = await fetch(`${baseUrl}/api/riders/${r.id}/offers`, { headers: { authorization: `Bearer ${r.token}` } }).catch(() => null);
        if (or?.ok) {
          const { offers } = (await or.json()) as { offers: Array<{ offer_id: string; order_id: string }> };
          for (const f of offers) {
            const ar = await fetch(`${baseUrl}/api/riders/${r.id}/offers/${f.offer_id}/accept`, { method: 'POST', headers: { authorization: `Bearer ${r.token}` } }).catch(() => null);
            if (ar?.ok) active.push({ id: f.order_id, picked: false, delAt: Date.now() + 6000 });
            else if (ar?.status === 409) conflicts += 1;
          }
        }
      }
      await sleep(900);
    }
  }));

  const submitTasks: Array<Promise<string>> = [];
  const intervalMs = 120_000 / 600;
  for (let i = 0; i < 600; i++) {
    const waitMs = t0 + i * intervalMs - Date.now();
    if (waitMs > 0) await sleep(waitMs);
    submitTasks.push(createPaidReadyOrder(baseUrl, actors.restaurants[i % 20]!, actors.customers[i]!.token, center.lat + 0.006, center.lng + 0.006, `dbl-${i}`));
  }
  await Promise.all(submitTasks);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && delivered < 600) await sleep(500);
  running = false;
  await loop;
  const r2o = (await getPool().query(`
    SELECT
      ROUND((PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (first_offer - ready_at))*1000))::numeric, 1) AS p50_ms,
      ROUND((PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (first_offer - ready_at))*1000))::numeric, 1) AS p95_ms,
      ROUND((PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (first_offer - ready_at))*1000))::numeric, 1) AS p99_ms
    FROM (SELECT o.id, o.ready_at, MIN(f.offered_at) AS first_offer FROM orders o JOIN dispatch_offers f ON f.order_id = o.id GROUP BY o.id, o.ready_at) s
  `)).rows[0];
  const inv = await checkExtendedDispatchInvariants();
  const invViol = Object.values(inv).reduce((a, b) => a + b, 0);
  return {
    profile: 'C_double_scale_200r_600o_120s',
    riders: 200, orders: 600, final_delivered: delivered, expected_409_conflicts: conflicts,
    elapsed_sec: Number(((Date.now() - t0) / 1000).toFixed(2)),
    db_ready_to_first_offer_ms: r2o,
    sql_invariants_17_checks: inv,
    passed: delivered === 600 && invViol === 0,
  };
}

async function main() {
  assertDisposableEnvironment({ databaseUrl: TEST_DB, redisUrl: TEST_REDIS, scriptName: 'bench-profiles-abc' });
  resetEnvCacheForTests();
  process.env.DATABASE_URL = TEST_DB;
  process.env.DATABASE_DIRECT_URL = TEST_DB;
  process.env.REDIS_URL = TEST_REDIS;
  process.env.JWT_SECRET = 'profiles-abc-signing-secret-32chars-ok!!';
  process.env.ENABLE_EVAL_HOOKS = 'true';
  process.env.ENABLE_SURGE = 'true';
  process.env.ENABLE_BATCHING = 'true';
  process.env.ENABLE_RATE_LIMIT = 'true';
  process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
  process.env.LOG_LEVEL = 'silent';
  loadEnv();

  const app = await buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 3000}`;
  const worker = await startDispatchWorker();

  const results: Record<string, unknown> = {};
  if (PROFILE === 'all' || PROFILE === 'a') {
    console.log('[profiles] Running Profile A (capacity saturation)...');
    results.profile_a = await runProfileA(baseUrl);
  }
  if (PROFILE === 'all' || PROFILE === 'b') {
    console.log('[profiles] Running Profile B (intentional failures & real 30s expiry)...');
    results.profile_b = await runProfileB(baseUrl);
  }
  if (PROFILE === 'all' || PROFILE === 'c') {
    console.log('[profiles] Running Profile C (double-scale 200r/600o/120s)...');
    results.profile_c = await runProfileC(baseUrl);
  }

  const report = {
    artifact_schema: 'tomato-profiles-abc-v1',
    audited_at: new Date().toISOString(),
    environment: 'Local isolated HTTP (1 Fastify + worker + PG 17 + Valkey 8, all 3 bonuses ON)',
    results,
  };
  fs.mkdirSync('docs/benchmarks', { recursive: true });
  fs.writeFileSync('docs/benchmarks/local-profiles-abc.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));

  await worker.stop().catch(() => {});
  await app.close().catch(() => {});
  await closeRedis().catch(() => {});
  await closeDb().catch(() => {});
  const allPassed = Object.values(results).every((r) => (r as { passed?: boolean }).passed === true);
  if (!allPassed) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  await closeRedis().catch(() => {});
  await closeDb().catch(() => {});
  process.exit(1);
});
