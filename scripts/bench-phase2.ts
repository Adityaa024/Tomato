import 'dotenv/config';
import { eq } from 'drizzle-orm';
import { buildApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { orders } from '../src/db/schema.js';
import { closeDb, getDb, getPool } from '../src/infra/db.js';
import { closeRedis, getRedis, RedisKeys } from '../src/infra/redis.js';
import { checkDispatchInvariants } from '../src/modules/dispatch/service.js';
import { startDispatchWorker } from '../src/modules/dispatch/worker.js';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx]!;
}

async function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Preliminary Phase 2 stress test (real Fastify HTTP + real PostgreSQL + real Redis + real pg-boss worker).
 * NOT the full Phase 5 300-order/120s evaluator simulator.
 */
async function main() {
  process.env.ENABLE_EVAL_HOOKS = 'true';
  process.env.LOG_LEVEL = 'silent';
  loadEnv();

  // Clean slate for accurate benchmark measurement
  const pool = getPool();
  await pool.query(`
    TRUNCATE TABLE
      order_events, payment_events, idempotency_keys, dispatch_offers,
      assignments, orders, batches, riders, restaurants, users
    CASCADE
  `);
  await pool.query(`DELETE FROM pgboss.job WHERE name IN ('dispatch.order', 'dispatch.offer-expire', 'dispatch.wake-nearby')`);
  await getRedis().del(RedisKeys.ridersGeo, RedisKeys.ridersHeartbeat);
  const app = await buildApp();
  await app.ready();
  const worker = await startDispatchWorker();

  const RIDERS = 25;
  const ORDERS = 40;
  const CAPACITY = 2;

  console.log(`Starting preliminary Phase 2 stress run: ${RIDERS} riders (cap ${CAPACITY}), ${ORDERS} orders...`);

  const actorsRes = await app.inject({
    method: 'POST',
    url: '/api/eval/actors',
    payload: {
      riders: RIDERS,
      restaurants: 4,
      customers: ORDERS,
      near: { lat: 28.6139, lng: 77.209 },
      rider_capacity: CAPACITY,
    },
  });
  const actors = actorsRes.json();

  // Ping all riders online around the city
  await Promise.all(
    actors.riders.map((r: { id: string; token: string }, idx: number) =>
      app.inject({
        method: 'POST',
        url: `/api/riders/${r.id}/location`,
        headers: { authorization: `Bearer ${r.token}` },
        payload: {
          lat: 28.6139 + (idx % 5) * 0.002,
          lng: 77.209 + Math.floor(idx / 5) * 0.002,
        },
      }),
    ),
  );

  // Create, mark paid (Phase 2 fixture), accept, and mark READY concurrently
  const readyAtByOrder = new Map<string, number>();
  const orderIds: string[] = [];

  await Promise.all(
    Array.from({ length: ORDERS }, async (_, i) => {
      const cust = actors.customers[i];
      const rest = actors.restaurants[i % actors.restaurants.length];
      const created = await app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${cust.token}`,
          'idempotency-key': `bench-${Date.now()}-${i}`,
        },
        payload: { restaurant_id: rest.id, total: 250 + i },
      });
      const orderId: string = created.json().id;
      orderIds.push(orderId);

      await getDb().update(orders).set({ paymentStatus: 'SUCCEEDED' }).where(eq(orders.id, orderId));

      await app.inject({
        method: 'POST',
        url: `/api/orders/${orderId}/status`,
        headers: { authorization: `Bearer ${rest.token}` },
        payload: { status: 'ACCEPTED' },
      });

      readyAtByOrder.set(orderId, Date.now());
      await app.inject({
        method: 'POST',
        url: `/api/orders/${orderId}/status`,
        headers: { authorization: `Bearer ${rest.token}` },
        payload: { status: 'READY' },
      });
    }),
  );

  // Riders poll & accept offers as they arrive
  const readyToOfferMs: number[] = [];
  const acceptedOrders = new Set<string>();
  const deadline = Date.now() + 20_000;

  while (acceptedOrders.size < ORDERS && Date.now() < deadline) {
    await Promise.all(
      actors.riders.map(async (r: { id: string; token: string }) => {
        const res = await app.inject({
          method: 'GET',
          url: `/api/riders/${r.id}/offers`,
          headers: { authorization: `Bearer ${r.token}` },
        });
        for (const o of res.json().offers as Array<{ offer_id: string; order_id: string }>) {
          const tReady = readyAtByOrder.get(o.order_id);
          if (tReady && !acceptedOrders.has(o.order_id)) {
            readyToOfferMs.push(Date.now() - tReady);
          }
          const acc = await app.inject({
            method: 'POST',
            url: `/api/riders/${r.id}/offers/${o.offer_id}/accept`,
            headers: { authorization: `Bearer ${r.token}` },
          });
          if (acc.statusCode === 200) {
            acceptedOrders.add(o.order_id);
          }
        }
      }),
    );
    if (acceptedOrders.size < ORDERS) await sleep(150);
  }

  readyToOfferMs.sort((a, b) => a - b);
  const dbLatRes = await pool.query<{ ms: number }>(`
    SELECT GREATEST(0, EXTRACT(EPOCH FROM (d.offered_at - o.ready_at)) * 1000)::float AS ms
    FROM dispatch_offers d
    JOIN orders o ON o.id = d.order_id
    WHERE o.ready_at IS NOT NULL
    ORDER BY ms ASC
  `);
  const dbReadyToOfferMs = dbLatRes.rows.map((r) => Math.round(Number(r.ms)));
  const invariants = await checkDispatchInvariants();

  console.log(
    JSON.stringify(
      {
        ordersSubmitted: ORDERS,
        ridersOnline: RIDERS,
        riderCapacity: CAPACITY,
        ordersAssigned: acceptedOrders.size,
        ordersWaiting: ORDERS - acceptedOrders.size,
        dbReadyToOfferLatencyMs: {
          p50: percentile(dbReadyToOfferMs, 50),
          p95: percentile(dbReadyToOfferMs, 95),
          p99: percentile(dbReadyToOfferMs, 99),
          max: dbReadyToOfferMs[dbReadyToOfferMs.length - 1] ?? 0,
        },
        riderObservedReadyToOfferMs: {
          p50: percentile(readyToOfferMs, 50),
          p95: percentile(readyToOfferMs, 95),
          p99: percentile(readyToOfferMs, 99),
          max: readyToOfferMs[readyToOfferMs.length - 1] ?? 0,
        },
        invariants,
      },
      null,
      2,
    ),
  );

  await worker.stop();
  await app.close();
  await closeRedis();
  await closeDb();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
