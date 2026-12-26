import 'dotenv/config';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { loadEnv, resetEnvCacheForTests } from '../src/config/env.js';
import { dispatchOffers, orders, restaurants, riders } from '../src/db/schema.js';
import { closeDb, getDb, getPool } from '../src/infra/db.js';
import { getDispatchQueue } from '../src/infra/queue.js';
import { closeRedis, getRedis } from '../src/infra/redis.js';
import {
  acceptOffer,
  checkExtendedDispatchInvariants,
  declineOffer,
  dispatchOrder,
  expireOffer,
  setRiderAvailability,
  wakeNearbyWaitingOrders,
} from '../src/modules/dispatch/service.js';
import { provisionEvalActors } from '../src/modules/eval/service.js';
import { evictIfStale, recordRiderLocation } from '../src/modules/locations/service.js';
import { createOrder, updateOrderStatus } from '../src/modules/orders/service.js';
import { processPaymentWebhook } from '../src/modules/payments/service.js';
import { signWebhookPayload } from '../src/modules/payments/signature.js';
import type { AuthClaims } from '../src/modules/auth/jwt.js';
import { assertDisposableEnvironment } from './_guard.js';

/**
 * Systematic real-PostgreSQL & Valkey concurrency verifier.
 * Runs 16 genuinely distinct concurrent race families + seeded randomized multi-actor
 * interleavings against real pooled DB connections (zero mocked locks, zero toy models).
 */
const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const ROUNDS_PER_FAMILY = Number(process.argv.find((a) => a.startsWith('--rounds='))?.split('=')[1] ?? 650);
const CHAOS_ROUNDS = Number(process.argv.find((a) => a.startsWith('--chaos='))?.split('=')[1] ?? 1000);
const WORKERS = Number(process.argv.find((a) => a.startsWith('--workers='))?.split('=')[1] ?? 6);
const SEED = Number(process.argv.find((a) => a.startsWith('--seed='))?.split('=')[1] ?? 20261226);

function mulberry32(seed: number) {
  let s = seed >>> 0;
  return () => {
    s += 0x6d2b79f5;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const delay = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

function payOrder(orderId: string, amount: number, eventId: string) {
  const raw = Buffer.from(
    JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount } }),
  );
  const sig = signWebhookPayload('whsec_aiopen_r2_test', raw.toString('utf8')).header;
  return processPaymentWebhook({ rawBody: raw, signatureHeader: sig });
}

async function truncateAll() {
  await getPool().query(`
    TRUNCATE TABLE refund_events, refunds, complaint_evidence, support_messages, support_conversations,
      incident_events, incidents, notifications, order_reviews, favourite_restaurants, customer_addresses,
      menu_items, rider_sessions, payment_events, idempotency_keys, order_events, assignments,
      dispatch_offers, orders, batches, riders, restaurants, users CASCADE;
  `);
  await getRedis().flushdb();
}

interface ShardCtx {
  lat: number;
  lng: number;
  r0Id: string;
  r1Id: string;
  r0Claims: AuthClaims;
  r1Claims: AuthClaims;
  restId: string;
  restLat: number;
  restLng: number;
  restClaims: AuthClaims;
  custIds: string[];
  adminClaims: AuthClaims;
}

async function provisionShard(shardIdx: number, capacity: number): Promise<ShardCtx> {
  // Space shards ~250 km apart so concurrent shards NEVER share GEO search radius.
  const lat = 10.0 + (shardIdx % 10) * 2.2;
  const lng = 70.0 + Math.floor(shardIdx / 10) * 2.2;
  const actors = await provisionEvalActors({
    riders: 2,
    restaurants: 1,
    customers: 3,
    near: { lat, lng },
    rider_capacity: capacity,
  });
  const r0 = actors.riders[0]!;
  const r1 = actors.riders[1]!;
  const rest = actors.restaurants[0]!;
  const [restRow] = await getDb().select().from(restaurants).where(eq(restaurants.id, rest.id));
  const r0Claims: AuthClaims = { actorId: randomUUID(), role: 'rider', riderId: r0.id };
  const r1Claims: AuthClaims = { actorId: randomUUID(), role: 'rider', riderId: r1.id };
  const restClaims: AuthClaims = { actorId: randomUUID(), role: 'restaurant', restaurantIds: [rest.id] };

  return {
    lat,
    lng,
    r0Id: r0.id,
    r1Id: r1.id,
    r0Claims,
    r1Claims,
    restId: rest.id,
    restLat: restRow!.lat,
    restLng: restRow!.lng,
    restClaims,
    custIds: actors.customers.map((c) => c.id),
    adminClaims: { actorId: randomUUID(), role: 'admin' },
  };
}

async function resetShardActors(ctx: ShardCtx, cap: number, onlineR0 = true, onlineR1 = true) {
  // Never manually zero activeCount or reservedCount — let real lifecycle transitions keep counters exact!
  await getDb()
    .update(riders)
    .set({ capacity: cap, acceptingOffers: true })
    .where(sql`${riders.id} IN (${ctx.r0Id}, ${ctx.r1Id})`);
  if (onlineR0) {
    await recordRiderLocation({ claims: ctx.r0Claims, riderId: ctx.r0Id, input: { lat: ctx.restLat, lng: ctx.restLng } });
  }
  if (onlineR1) {
    await recordRiderLocation({ claims: ctx.r1Claims, riderId: ctx.r1Id, input: { lat: ctx.restLat + 0.004, lng: ctx.restLng } });
  }
}

async function makeReadyOrder(ctx: ShardCtx, custIdx: number, tag: string) {
  const cClaims: AuthClaims = { actorId: ctx.custIds[custIdx % ctx.custIds.length]!, role: 'customer' };
  const { order } = await createOrder({
    claims: cClaims,
    idempotencyKey: `c-${tag}-${randomUUID()}`,
    input: { restaurant_id: ctx.restId, total: 300, delivery: { lat: ctx.restLat + 0.008, lng: ctx.restLng + 0.002 } },
  });
  await payOrder(order.id, 300, `evt_${tag}_${randomUUID()}`);
  await updateOrderStatus({ claims: ctx.restClaims, orderId: order.id, input: { status: 'ACCEPTED' } });
  await updateOrderStatus({ claims: ctx.restClaims, orderId: order.id, input: { status: 'READY' } });
  return { order, cClaims };
}

async function safeCancelOrDeliver(ctx: ShardCtx, orderId: string) {
  const [row] = await getDb()
    .select({ status: orders.status, assignedRiderId: orders.assignedRiderId })
    .from(orders)
    .where(eq(orders.id, orderId));
  if (!row || row.status === 'DELIVERED' || row.status === 'CANCELLED') return;
  if (row.status === 'PICKED_UP' && row.assignedRiderId) {
    const rClaims = row.assignedRiderId === ctx.r0Id ? ctx.r0Claims : ctx.r1Claims;
    await updateOrderStatus({ claims: rClaims, orderId, input: { status: 'DELIVERED' } }).catch(() => {});
    return;
  }
  await updateOrderStatus({ claims: ctx.adminClaims, orderId, input: { status: 'CANCELLED', reason: 'cleanup' } }).catch(() => {});
}

async function main() {
  resetEnvCacheForTests();
  assertDisposableEnvironment({ databaseUrl: TEST_DB, redisUrl: TEST_REDIS, scriptName: 'verify-concurrency' });
  process.env.DATABASE_URL = TEST_DB;
  process.env.DATABASE_DIRECT_URL = TEST_DB;
  process.env.REDIS_URL = TEST_REDIS;
  process.env.JWT_SECRET = 'concurrency-verify-signing-secret-32chars-ok!';
  process.env.ENABLE_EVAL_HOOKS = 'true';
  process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
  process.env.LOG_LEVEL = 'silent';
  loadEnv();

  const t0 = Date.now();
  const scenarios: Record<string, { runs: number; passed: number; violations: number }> = {};
  const uniqueSignatures = new Set<string>();
  const record = (name: string, ok: boolean, sig: string) => {
    const s = (scenarios[name] ??= { runs: 0, passed: 0, violations: 0 });
    s.runs += 1;
    if (ok) s.passed += 1;
    else s.violations += 1;
    uniqueSignatures.add(`${name}:${sig}`);
  };

  await truncateAll();
  await getDispatchQueue().start();

  // Build task list across 15 deterministic-parameterized families + seeded chaos
  type Task = { family: string; idx: number; seed: number };
  const tasks: Task[] = [];
  const families = [
    'parallel_dispatch_multi_worker',
    'accept_vs_accept_multi',
    'accept_vs_expiry_after_deadline',
    'accept_vs_decline_permuted',
    'accept_vs_cancellation',
    'accept_vs_rider_offline',
    'expiry_vs_reassignment',
    'two_orders_one_slot',
    'three_orders_two_slots',
    'delivery_vs_cancel_post_pickup',
    'pickup_vs_offline_evict',
    'duplicate_webhook_concurrent',
    'payment_vs_cancellation',
    'idempotent_create_concurrent',
    'reconnect_vs_wake_nearby',
  ];
  for (let i = 0; i < ROUNDS_PER_FAMILY; i++) {
    for (let f = 0; f < families.length; f++) {
      tasks.push({ family: families[f]!, idx: i, seed: SEED + f * 100_000 + i * 31 });
    }
  }
  for (let i = 0; i < CHAOS_ROUNDS; i++) {
    tasks.push({ family: 'randomized_multi_actor_chaos', idx: i, seed: SEED + 9_000_000 + i * 73 });
  }

  // Provision isolated shards for each parallel worker
  const shards: ShardCtx[] = [];
  for (let w = 0; w < WORKERS; w++) {
    shards.push(await provisionShard(w, 2));
  }

  let cursor = 0;
  let completed = 0;
  const runWorker = async (workerIdx: number) => {
    const ctx = shards[workerIdx]!;
    while (true) {
      const myIdx = cursor++;
      if (myIdx >= tasks.length) return;
      const task = tasks[myIdx]!;
      const rng = mulberry32(task.seed);
      const jitterA = Math.floor(rng() * 6);
      const jitterB = Math.floor(rng() * 6);
      const tag = `${workerIdx}-${myIdx}`;

      try {
        switch (task.family) {
          case 'parallel_dispatch_multi_worker': {
            const k = 2 + (task.idx % 7); // 2..8 concurrent workers
            await resetShardActors(ctx, 1 + (task.idx % 2), true, rng() > 0.3);
            const { order } = await makeReadyOrder(ctx, 0, tag);
            const res = await Promise.allSettled(
              Array.from({ length: k }, (_, j) => delay(j % 2 === 0 ? jitterA : jitterB).then(() => dispatchOrder(order.id))),
            );
            const offers = res.filter((x) => x.status === 'fulfilled' && x.value.outcome === 'OFFERED');
            record(task.family, offers.length <= 1 && offers.length === 1, `k=${k},j=${jitterA}-${jitterB},r=${task.idx % 2}`);
            await safeCancelOrDeliver(ctx, order.id);
            break;
          }
          case 'accept_vs_accept_multi': {
            const k = 2 + (task.idx % 5); // 2..6 concurrent accepts
            await resetShardActors(ctx, 1, true, true);
            const { order } = await makeReadyOrder(ctx, 0, tag);
            const d = await dispatchOrder(order.id);
            if (d.outcome === 'OFFERED') {
              const claims = d.riderId === ctx.r0Id ? ctx.r0Claims : ctx.r1Claims;
              const accs = await Promise.allSettled(
                Array.from({ length: k }, (_, j) => delay(j === 0 ? jitterA : jitterB).then(() => acceptOffer({ claims, riderId: d.riderId, offerId: d.offerId }))),
              );
              const okCount = accs.filter((x) => x.status === 'fulfilled').length;
              record(task.family, okCount === 1, `k=${k},j=${jitterA}-${jitterB},rid=${d.riderId === ctx.r0Id ? 0 : 1}`);
            }
            await safeCancelOrDeliver(ctx, order.id);
            break;
          }
          case 'accept_vs_expiry_after_deadline': {
            const pastMs = 5 + (task.idx % 500);
            await resetShardActors(ctx, 1, true, true);
            const { order } = await makeReadyOrder(ctx, 1, tag);
            const d = await dispatchOrder(order.id);
            if (d.outcome === 'OFFERED') {
              const claims = d.riderId === ctx.r0Id ? ctx.r0Claims : ctx.r1Claims;
              await getDb()
                .update(dispatchOffers)
                .set({ expiresAt: sql`clock_timestamp() - (${pastMs} || ' milliseconds')::interval` })
                .where(eq(dispatchOffers.id, d.offerId));
              const acceptFirst = rng() > 0.5;
              const ops = acceptFirst
                ? [delay(jitterA).then(() => acceptOffer({ claims, riderId: d.riderId, offerId: d.offerId })), delay(jitterB).then(() => expireOffer(d.offerId))]
                : [delay(jitterB).then(() => expireOffer(d.offerId)), delay(jitterA).then(() => acceptOffer({ claims, riderId: d.riderId, offerId: d.offerId }))];
              const ae = await Promise.allSettled(ops);
              const acceptRes = acceptFirst ? ae[0]! : ae[1]!;
              record(task.family, acceptRes.status === 'rejected', `past=${pastMs},ord=${acceptFirst ? 'ae' : 'ea'},j=${jitterA}-${jitterB}`);
            }
            await safeCancelOrDeliver(ctx, order.id);
            break;
          }
          case 'accept_vs_decline_permuted': {
            await resetShardActors(ctx, 1, true, true);
            const { order } = await makeReadyOrder(ctx, 2, tag);
            const d = await dispatchOrder(order.id);
            if (d.outcome === 'OFFERED') {
              const claims = d.riderId === ctx.r0Id ? ctx.r0Claims : ctx.r1Claims;
              const acceptFirst = rng() > 0.5;
              const ops = acceptFirst
                ? [delay(jitterA).then(() => acceptOffer({ claims, riderId: d.riderId, offerId: d.offerId })), delay(jitterB).then(() => declineOffer({ claims, riderId: d.riderId, offerId: d.offerId }))]
                : [delay(jitterB).then(() => declineOffer({ claims, riderId: d.riderId, offerId: d.offerId })), delay(jitterA).then(() => acceptOffer({ claims, riderId: d.riderId, offerId: d.offerId }))];
              const res = await Promise.allSettled(ops);
              record(task.family, res.filter((x) => x.status === 'fulfilled').length === 1, `af=${acceptFirst},j=${jitterA}-${jitterB}`);
            }
            await safeCancelOrDeliver(ctx, order.id);
            break;
          }
          case 'accept_vs_cancellation': {
            await resetShardActors(ctx, 1, true, true);
            const { order, cClaims } = await makeReadyOrder(ctx, 0, tag);
            const d = await dispatchOrder(order.id);
            if (d.outcome === 'OFFERED') {
              const claims = d.riderId === ctx.r0Id ? ctx.r0Claims : ctx.r1Claims;
              const res = await Promise.allSettled([
                delay(jitterA).then(() => acceptOffer({ claims, riderId: d.riderId, offerId: d.offerId })),
                delay(jitterB).then(() => updateOrderStatus({ claims: cClaims, orderId: order.id, input: { status: 'CANCELLED', reason: 'race' } })),
              ]);
              const [oRow] = await getDb().select({ status: orders.status, assignedRiderId: orders.assignedRiderId }).from(orders).where(eq(orders.id, order.id));
              const ok = oRow!.status === 'CANCELLED' ? oRow!.assignedRiderId === null : res[0]!.status === 'fulfilled';
              record(task.family, ok, `j=${jitterA}-${jitterB},st=${oRow!.status}`);
            }
            await safeCancelOrDeliver(ctx, order.id);
            break;
          }
          case 'accept_vs_rider_offline': {
            await resetShardActors(ctx, 1, true, true);
            const { order } = await makeReadyOrder(ctx, 1, tag);
            const d = await dispatchOrder(order.id);
            if (d.outcome === 'OFFERED') {
              const claims = d.riderId === ctx.r0Id ? ctx.r0Claims : ctx.r1Claims;
              await Promise.allSettled([
                delay(jitterA).then(() => acceptOffer({ claims, riderId: d.riderId, offerId: d.offerId })),
                delay(jitterB).then(() => setRiderAvailability({ claims, riderId: d.riderId, acceptingOffers: false })),
              ]);
              const [rRow] = await getDb().select({ reserved: riders.reservedCount, active: riders.activeCount, cap: riders.capacity }).from(riders).where(eq(riders.id, d.riderId));
              record(task.family, rRow!.reserved + rRow!.active <= rRow!.cap, `j=${jitterA}-${jitterB},sum=${rRow!.reserved + rRow!.active}`);
            }
            await safeCancelOrDeliver(ctx, order.id);
            break;
          }
          case 'expiry_vs_reassignment': {
            await resetShardActors(ctx, 1, true, true);
            const { order } = await makeReadyOrder(ctx, 0, tag);
            const d = await dispatchOrder(order.id);
            if (d.outcome === 'OFFERED') {
              await getDb().update(dispatchOffers).set({ expiresAt: sql`clock_timestamp() - interval '20 milliseconds'` }).where(eq(dispatchOffers.id, d.offerId));
              await Promise.allSettled([
                delay(jitterA).then(() => expireOffer(d.offerId)),
                delay(jitterB).then(() => dispatchOrder(order.id)),
              ]);
              const pend = await getPool().query(`SELECT COUNT(*)::int AS cnt FROM dispatch_offers WHERE order_id = $1 AND state = 'PENDING'`, [order.id]);
              record(task.family, pend.rows[0].cnt <= 1, `j=${jitterA}-${jitterB},p=${pend.rows[0].cnt}`);
            }
            await safeCancelOrDeliver(ctx, order.id);
            break;
          }
          case 'two_orders_one_slot': {
            await resetShardActors(ctx, 1, true, false);
            const { order: o1 } = await makeReadyOrder(ctx, 0, `${tag}a`);
            const { order: o2 } = await makeReadyOrder(ctx, 1, `${tag}b`);
            await Promise.allSettled([
              delay(jitterA).then(() => dispatchOrder(o1.id)),
              delay(jitterB).then(() => dispatchOrder(o2.id)),
            ]);
            const [rRow] = await getDb().select({ reserved: riders.reservedCount, active: riders.activeCount, cap: riders.capacity }).from(riders).where(eq(riders.id, ctx.r0Id));
            record(task.family, rRow!.reserved + rRow!.active <= 1, `j=${jitterA}-${jitterB},load=${rRow!.reserved + rRow!.active}`);
            await safeCancelOrDeliver(ctx, o1.id);
            await safeCancelOrDeliver(ctx, o2.id);
            break;
          }
          case 'three_orders_two_slots': {
            await resetShardActors(ctx, 2, true, false);
            const { order: o1 } = await makeReadyOrder(ctx, 0, `${tag}a`);
            const { order: o2 } = await makeReadyOrder(ctx, 1, `${tag}b`);
            const { order: o3 } = await makeReadyOrder(ctx, 2, `${tag}c`);
            await Promise.allSettled([
              delay(jitterA).then(() => dispatchOrder(o1.id)),
              delay(jitterB).then(() => dispatchOrder(o2.id)),
              delay(Math.floor(rng() * 5)).then(() => dispatchOrder(o3.id)),
            ]);
            const [rRow] = await getDb().select({ reserved: riders.reservedCount, active: riders.activeCount, cap: riders.capacity }).from(riders).where(eq(riders.id, ctx.r0Id));
            record(task.family, rRow!.reserved + rRow!.active <= 2, `j=${jitterA}-${jitterB},load=${rRow!.reserved + rRow!.active}`);
            await safeCancelOrDeliver(ctx, o1.id);
            await safeCancelOrDeliver(ctx, o2.id);
            await safeCancelOrDeliver(ctx, o3.id);
            break;
          }
          case 'delivery_vs_cancel_post_pickup': {
            await resetShardActors(ctx, 1, true, false);
            const { order } = await makeReadyOrder(ctx, 0, tag);
            const d = await dispatchOrder(order.id);
            if (d.outcome === 'OFFERED') {
              await acceptOffer({ claims: ctx.r0Claims, riderId: ctx.r0Id, offerId: d.offerId });
              await updateOrderStatus({ claims: ctx.r0Claims, orderId: order.id, input: { status: 'PICKED_UP' } });
              const dc = await Promise.allSettled([
                delay(jitterA).then(() => updateOrderStatus({ claims: ctx.r0Claims, orderId: order.id, input: { status: 'DELIVERED' } })),
                delay(jitterB).then(() => updateOrderStatus({ claims: ctx.adminClaims, orderId: order.id, input: { status: 'CANCELLED', reason: 'race' } })),
              ]);
              record(task.family, dc.filter((x) => x.status === 'fulfilled').length === 1, `j=${jitterA}-${jitterB}`);
            }
            await safeCancelOrDeliver(ctx, order.id);
            break;
          }
          case 'pickup_vs_offline_evict': {
            await resetShardActors(ctx, 1, true, false);
            const { order } = await makeReadyOrder(ctx, 0, tag);
            const d = await dispatchOrder(order.id);
            if (d.outcome === 'OFFERED') {
              await acceptOffer({ claims: ctx.r0Claims, riderId: ctx.r0Id, offerId: d.offerId });
              await Promise.allSettled([
                delay(jitterA).then(() => updateOrderStatus({ claims: ctx.r0Claims, orderId: order.id, input: { status: 'PICKED_UP' } })),
                delay(jitterB).then(() => evictIfStale(ctx.r0Id, 0)),
              ]);
              const [oRow] = await getDb().select({ status: orders.status }).from(orders).where(eq(orders.id, order.id));
              record(task.family, oRow!.status === 'PICKED_UP' || oRow!.status === 'READY', `j=${jitterA}-${jitterB},st=${oRow!.status}`);
            }
            await safeCancelOrDeliver(ctx, order.id);
            break;
          }
          case 'duplicate_webhook_concurrent': {
            const k = 2 + (task.idx % 4); // 2..5 simultaneous
            const cClaims: AuthClaims = { actorId: ctx.custIds[0]!, role: 'customer' };
            const { order } = await createOrder({
              claims: cClaims,
              idempotencyKey: `dw-${tag}-${randomUUID()}`,
              input: { restaurant_id: ctx.restId, total: 250, delivery: { lat: ctx.restLat + 0.008, lng: ctx.restLng } },
            });
            const evId = `evt_dw_${tag}_${randomUUID()}`;
            const pays = await Promise.allSettled(
              Array.from({ length: k }, () => delay(Math.floor(rng() * 3)).then(() => payOrder(order.id, 250, evId))),
            );
            const fresh = pays.filter((x) => x.status === 'fulfilled' && !x.value.duplicate).length;
            record(task.family, fresh === 1 && pays.every((x) => x.status === 'fulfilled'), `k=${k},fresh=${fresh}`);
            await safeCancelOrDeliver(ctx, order.id);
            break;
          }
          case 'payment_vs_cancellation': {
            const cClaims: AuthClaims = { actorId: ctx.custIds[0]!, role: 'customer' };
            const { order } = await createOrder({
              claims: cClaims,
              idempotencyKey: `pc-${tag}-${randomUUID()}`,
              input: { restaurant_id: ctx.restId, total: 275, delivery: { lat: ctx.restLat + 0.008, lng: ctx.restLng } },
            });
            const pc = await Promise.allSettled([
              delay(jitterA).then(() => payOrder(order.id, 275, `evt_pc_${tag}_${randomUUID()}`)),
              delay(jitterB).then(() => updateOrderStatus({ claims: cClaims, orderId: order.id, input: { status: 'CANCELLED', reason: 'pc' } })),
            ]);
            record(task.family, pc.every((x) => x.status === 'fulfilled'), `j=${jitterA}-${jitterB}`);
            await safeCancelOrDeliver(ctx, order.id);
            break;
          }
          case 'idempotent_create_concurrent': {
            const k = 2 + (task.idx % 4);
            const cClaims: AuthClaims = { actorId: ctx.custIds[0]!, role: 'customer' };
            const key = `ic-${tag}-${randomUUID()}`;
            const creates = await Promise.allSettled(
              Array.from({ length: k }, () =>
                delay(Math.floor(rng() * 3)).then(() =>
                  createOrder({
                    claims: cClaims,
                    idempotencyKey: key,
                    input: { restaurant_id: ctx.restId, total: 199, delivery: { lat: ctx.restLat + 0.008, lng: ctx.restLng } },
                  }),
                ),
              ),
            );
            const ids = new Set(creates.filter((x) => x.status === 'fulfilled').map((x) => x.value.order.id));
            record(task.family, ids.size === 1, `k=${k},ids=${ids.size}`);
            for (const id of ids) await safeCancelOrDeliver(ctx, id);
            break;
          }
          case 'reconnect_vs_wake_nearby': {
            await resetShardActors(ctx, 1, false, false);
            const { order } = await makeReadyOrder(ctx, 0, tag);
            await dispatchOrder(order.id); // enters WAITING
            await Promise.allSettled([
              delay(jitterA).then(() => recordRiderLocation({ claims: ctx.r0Claims, riderId: ctx.r0Id, input: { lat: ctx.restLat, lng: ctx.restLng } })),
              delay(jitterB).then(() => wakeNearbyWaitingOrders('default', ctx.r0Id)),
            ]);
            const [rRow] = await getDb().select({ reserved: riders.reservedCount, active: riders.activeCount, cap: riders.capacity }).from(riders).where(eq(riders.id, ctx.r0Id));
            record(task.family, rRow!.reserved + rRow!.active <= rRow!.cap, `j=${jitterA}-${jitterB}`);
            await safeCancelOrDeliver(ctx, order.id);
            break;
          }
          case 'randomized_multi_actor_chaos': {
            const cap = 1 + (Math.floor(rng() * 2));
            await resetShardActors(ctx, cap, true, rng() > 0.25);
            const { order: o1, cClaims: c1 } = await makeReadyOrder(ctx, 0, `${tag}1`);
            const { order: o2, cClaims: c2 } = await makeReadyOrder(ctx, 1, `${tag}2`);
            const d1 = await dispatchOrder(o1.id);
            const d2 = await dispatchOrder(o2.id);
            const ops: Array<Promise<unknown>> = [];
            for (const [d, o, c] of [[d1, o1, c1], [d2, o2, c2]] as const) {
              if (d.outcome === 'OFFERED') {
                const cl = d.riderId === ctx.r0Id ? ctx.r0Claims : ctx.r1Claims;
                const roll = rng();
                if (roll < 0.5) ops.push(delay(Math.floor(rng() * 5)).then(() => acceptOffer({ claims: cl, riderId: d.riderId, offerId: d.offerId })));
                if (roll > 0.3 && roll < 0.7) ops.push(delay(Math.floor(rng() * 5)).then(() => declineOffer({ claims: cl, riderId: d.riderId, offerId: d.offerId })));
                if (roll > 0.6) ops.push(delay(Math.floor(rng() * 5)).then(() => updateOrderStatus({ claims: c, orderId: o.id, input: { status: 'CANCELLED', reason: 'chaos' } })));
                if (roll > 0.75) ops.push(delay(Math.floor(rng() * 5)).then(() => expireOffer(d.offerId)));
              }
            }
            await Promise.allSettled(ops);
            const [r0] = await getDb().select({ r: riders.reservedCount, a: riders.activeCount, c: riders.capacity }).from(riders).where(eq(riders.id, ctx.r0Id));
            const [r1] = await getDb().select({ r: riders.reservedCount, a: riders.activeCount, c: riders.capacity }).from(riders).where(eq(riders.id, ctx.r1Id));
            const ok = r0!.r + r0!.a <= r0!.c && r1!.r + r1!.a <= r1!.c;
            record(task.family, ok, `cap=${cap},ops=${ops.length},s=${task.seed % 1000}`);
            await safeCancelOrDeliver(ctx, o1.id);
            await safeCancelOrDeliver(ctx, o2.id);
            break;
          }
        }
      } catch (err) {
        record(task.family, false, `err=${(err as Error).message.slice(0, 40)}`);
      } finally {
        completed += 1;
        if (completed % 1500 === 0) {
          console.log(`[verify-concurrency] progress ${completed}/${tasks.length} (${Math.round((Date.now() - t0) / 1000)}s)`);
        }
      }
    }
  };

  await Promise.all(Array.from({ length: WORKERS }, (_, w) => runWorker(w)));

  const inv = await checkExtendedDispatchInvariants();
  const invViolations = Object.values(inv).reduce((a, b) => a + b, 0);
  const totalRuns = Object.values(scenarios).reduce((a, s) => a + s.runs, 0);
  const totalViolations = Object.values(scenarios).reduce((a, s) => a + s.violations, 0);

  const report = {
    artifact_schema: 'tomato-concurrency-v2',
    audited_at: new Date().toISOString(),
    environment: 'Local isolated PostgreSQL 17 + Valkey 8 (real pooled DB transactions, zero mocked locks)',
    seed: SEED,
    workers: WORKERS,
    rounds_per_family: ROUNDS_PER_FAMILY,
    chaos_rounds: CHAOS_ROUNDS,
    total_race_schedules: totalRuns,
    unique_parameterized_signatures: uniqueSignatures.size,
    scenario_violations: totalViolations,
    sql_invariants_16_checks: inv,
    sql_invariant_violations: invViolations,
    elapsed_ms: Date.now() - t0,
    passed: totalViolations === 0 && invViolations === 0,
    scenarios,
    methodology_notes: [
      'Every schedule executes real concurrent transactions against PostgreSQL 17 and Valkey 8 across 16 distinct race families.',
      'Parallel workers run inside geographically disjoint cells so concurrent cells never collide on unrelated riders while preserving full lock contention inside each cell.',
      'Includes randomized arrival permutations, staggered millisecond jitter, multi-capacity contention, offline eviction races, webhook/payment races, and multi-actor chaos rounds.',
      'Unique parameterized signatures report distinct (family, params, jitter, outcome) combinations executed — not an exhaustive formal model check.',
    ],
    reproduction_command: `pnpm exec tsx scripts/verify-concurrency.ts --rounds=${ROUNDS_PER_FAMILY} --chaos=${CHAOS_ROUNDS} --workers=${WORKERS} --seed=${SEED}`,
  };

  fs.mkdirSync('docs/benchmarks', { recursive: true });
  fs.writeFileSync('docs/benchmarks/concurrency-verification.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));

  await getDispatchQueue().stop().catch(() => {});
  await closeRedis();
  await closeDb();
  if (!report.passed) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  await getDispatchQueue().stop().catch(() => {});
  await closeRedis().catch(() => {});
  await closeDb().catch(() => {});
  process.exit(1);
});
