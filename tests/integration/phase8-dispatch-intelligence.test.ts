import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { orderEvents, orders, riders } from '../../src/db/schema.js';
import { closeDb, getDb } from '../../src/infra/db.js';
import { closeRedis, getRedis, RedisKeys } from '../../src/infra/redis.js';
import { signAccessToken } from '../../src/modules/auth/jwt.js';
import { getDemandHeatmap } from '../../src/modules/dispatch/demand.js';
import { recoverOfflineAssignedOrders } from '../../src/modules/dispatch/recovery.js';
import { checkDispatchInvariants, dispatchOrder } from '../../src/modules/dispatch/service.js';
import { startDispatchWorker, type RunningWorker } from '../../src/modules/dispatch/worker.js';
import { signWebhookPayload } from '../../src/modules/payments/signature.js';

const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

async function payOrder(app: FastifyInstance, orderId: string, amount: number) {
  const raw = JSON.stringify({
    id: `evt_p8_${randomUUID()}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount },
  });
  const sig = signWebhookPayload(WEBHOOK_SECRET, raw).header;
  return app.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    headers: { 'content-type': 'application/json', 'x-signature': sig },
    payload: raw,
  });
}

async function waitForOffer(
  app: FastifyInstance,
  riderId: string,
  token: string,
  orderId: string,
  timeoutMs = 7000,
) {
  const dl = Date.now() + timeoutMs;
  while (Date.now() < dl) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/riders/${riderId}/offers`,
      headers: { authorization: `Bearer ${token}` },
    });
    const list = (res.json().offers ?? []) as Array<Record<string, unknown>>;
    const hit = list.find((o) => o.order_id === orderId);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

describe('Phase 8 Integration — Demand Heatmap, Busy Areas, Auto-Recovery, GPS Quality & Explanations', () => {
  let app: FastifyInstance;
  let worker: RunningWorker;
  let adminToken: string;

  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.JWT_SECRET = 'phase8-integration-test-secret-minimum-32-chars';
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.ENABLE_RATE_LIMIT = 'false';
    process.env.ENABLE_DEMAND_HEATMAP = 'true';
    process.env.ENABLE_AUTO_RECOVERY = 'true';
    process.env.PAYMENT_WEBHOOK_SECRET = WEBHOOK_SECRET;
    process.env.DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5432/tomato_live';
    process.env.REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
    loadEnv();

    await migrate(getDb(), { migrationsFolder: path.resolve(process.cwd(), 'src/db/migrations') });
    await getRedis().ping();
    app = await buildApp();
    await app.ready();
    worker = await startDispatchWorker();

    adminToken = await signAccessToken({
      actorId: randomUUID(),
      role: 'admin',
    });
  }, 30000);

  afterAll(async () => {
    await worker?.stop().catch(() => {});
    await app?.close().catch(() => {});
    await closeDb().catch(() => {});
    await closeRedis().catch(() => {});
  });

  it('builds real demand hotspot, excludes historical/no-demand zones, enforces hotspot privacy & cross-role 403', async () => {
    // Isolated randomized zones far away from Delhi & prior test runs
    const off = Math.random() * 0.8;
    const zone = { lat: Number((24.2 + off).toFixed(4)), lng: Number((73.2 + off).toFixed(4)) };
    const idleZone = { lat: Number((22.2 + off).toFixed(4)), lng: Number((71.2 + off).toFixed(4)) };

    const actRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 2, restaurants: 1, customers: 1, near: zone, rider_capacity: 1 },
    });
    expect(actRes.statusCode).toBe(200);
    const { riders: rList, restaurants: restList, customers: cList } = actRes.json();
    const [rider1, rider2] = rList;
    const [rest] = restList;
    const [cust] = cList;

    // Create an idle restaurant with zero live demand
    const idleRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 0, restaurants: 1, customers: 0, near: idleZone, rider_capacity: 1 },
    });
    expect(idleRes.statusCode).toBe(200);

    // Create an order and backdate it > 3h to prove historical orders don't inflate live heatmap
    const histOrder = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': `p8-hist-${randomUUID()}` },
      payload: {
        restaurant_id: idleRes.json().restaurants[0].id,
        total: 150,
        delivery: { lat: idleZone.lat + 0.005, lng: idleZone.lng + 0.005 },
      },
    });
    expect(histOrder.statusCode).toBe(201);
    await getDb()
      .update(orders)
      .set({
        status: 'READY',
        dispatchStatus: 'WAITING',
        placedAt: sql`clock_timestamp() - interval '4 hours'`,
        readyAt: sql`clock_timestamp() - interval '4 hours'`,
        updatedAt: sql`clock_timestamp() - interval '4 hours'`,
      })
      .where(eq(orders.id, histOrder.json().id));

    // Create real READY waiting order in active zone with ZERO online riders -> CRITICAL shortage
    const o1 = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': `p8-hot-${randomUUID()}` },
      payload: {
        restaurant_id: rest.id,
        total: 320,
        delivery: { lat: zone.lat + 0.008, lng: zone.lng + 0.008, address: 'SECRET_CUST_ADDR_99' },
      },
    });
    expect(o1.statusCode).toBe(201);
    await payOrder(app, o1.json().id, 320);
    await app.inject({
      method: 'POST',
      url: `/api/orders/${o1.json().id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'ACCEPTED' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/orders/${o1.json().id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });

    const heatmap = await getDemandHeatmap({ bypassCache: true });
    const hotZone = heatmap.zones.find(
      (z) => z.waiting_orders >= 1 && Math.abs(z.center.lat - zone.lat) < 0.05 && Math.abs(z.center.lng - zone.lng) < 0.05,
    );
    expect(hotZone).toBeDefined();
    expect(hotZone!.severity).toBe('CRITICAL');
    expect(hotZone!.available_capacity).toBe(0);

    // Idle zone with only 4h-old order must NOT appear in live heatmap
    const staleInMap = heatmap.zones.find(
      (z) => Math.abs(z.center.lat - idleZone.lat) < 0.05 && Math.abs(z.center.lng - idleZone.lng) < 0.05,
    );
    expect(staleInMap).toBeUndefined();

    // GPS validation: reject negative accuracy_m, accept optional client_timestamp_ms (server time authoritative)
    const badAcc = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1.id}/location`,
      headers: { authorization: `Bearer ${rider1.token}` },
      payload: { lat: zone.lat, lng: zone.lng, accuracy_m: -5 },
    });
    expect(badAcc.statusCode).toBe(422);

    const ancientTs = 1_500_000_000_000;
    const stalePing = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1.id}/location`,
      headers: { authorization: `Bearer ${rider1.token}` },
      payload: { lat: zone.lat + 0.01, lng: zone.lng + 0.01, accuracy_m: 18, client_timestamp_ms: ancientTs },
    });
    expect(stalePing.statusCode).toBe(200);
    expect(stalePing.json().accepted).toBe(false);
    expect(stalePing.json().ignored_reason).toBe('EXPIRED_CLIENT_TIMESTAMP');
    expect(stalePing.json().received_at_ms).toBeGreaterThan(ancientTs + 100_000_000);

    const recentClientTs = Date.now() - 2_000;
    const goodPing = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1.id}/location`,
      headers: { authorization: `Bearer ${rider1.token}` },
      payload: { lat: zone.lat + 0.01, lng: zone.lng + 0.01, accuracy_m: 18, client_timestamp_ms: recentClientTs },
    });
    expect(goodPing.statusCode).toBe(200);
    expect(goodPing.json().accepted).toBe(true);
    expect(goodPing.json().received_at_ms).toBeGreaterThanOrEqual(recentClientTs);

    // Rider hotspots privacy & authorization
    const hsRes = await app.inject({
      method: 'GET',
      url: `/api/riders/${rider1.id}/hotspots`,
      headers: { authorization: `Bearer ${rider1.token}` },
    });
    expect(hsRes.statusCode).toBe(200);
    const rawHs = JSON.stringify(hsRes.json());
    expect(hsRes.json().advisory_only).toBe(true);
    expect(hsRes.json().hotspots.length).toBeGreaterThanOrEqual(1);
    expect(rawHs).not.toContain('SECRET_CUST_ADDR_99');
    expect(rawHs).not.toContain(cust.id);
    expect(rawHs).not.toContain(o1.json().id);
    expect(rawHs).not.toContain(rider2.id);

    // Cross-role unauthorized access checks
    const crossHs = await app.inject({
      method: 'GET',
      url: `/api/riders/${rider1.id}/hotspots`,
      headers: { authorization: `Bearer ${rider2.token}` },
    });
    expect(crossHs.statusCode).toBe(403);

    for (const url of [
      '/api/admin/demand/heatmap',
      '/api/admin/recovery/events',
      `/api/admin/orders/${o1.json().id}/dispatch-explanation`,
    ]) {
      const cRes = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${cust.token}` } });
      expect(cRes.statusCode).toBe(403);
      const rRes = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${rider1.token}` } });
      expect(rRes.statusCode).toBe(403);
      const restRes = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${rest.token}` } });
      expect(restRes.statusCode).toBe(403);
    }

    // Admin access succeeds
    const adminHm = await app.inject({
      method: 'GET',
      url: '/api/admin/demand/heatmap',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(adminHm.statusCode).toBe(200);
    expect(adminHm.json().enabled).toBe(true);

    const adminExplain = await app.inject({
      method: 'GET',
      url: `/api/admin/orders/${o1.json().id}/dispatch-explanation`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(adminExplain.statusCode).toBe(200);
    expect(adminExplain.json().order_id).toBe(o1.json().id);
  }, 25000);

  it('recovers offline assigned rider pre-pickup concurrently exactly once, never reassigns after pickup, and handles capacity exhaustion', async () => {
    const zone = { lat: 25.1234, lng: 74.5678 };
    const actRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 2, restaurants: 1, customers: 1, near: zone, rider_capacity: 1 },
    });
    const { riders: [rider1, rider2], restaurants: [rest], customers: [cust] } = actRes.json();

    // Put rider1 online near restaurant
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1.id}/location`,
      headers: { authorization: `Bearer ${rider1.token}` },
      payload: { lat: zone.lat + 0.0004, lng: zone.lng + 0.0004, accuracy_m: 10 },
    });

    // Order A -> accepted by rider1 (capacity 1 now exhausted!)
    const oA = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': `p8-a-${randomUUID()}` },
      payload: { restaurant_id: rest.id, total: 250, delivery: { lat: zone.lat + 0.007, lng: zone.lng + 0.007 } },
    });
    await payOrder(app, oA.json().id, 250);
    await app.inject({ method: 'POST', url: `/api/orders/${oA.json().id}/status`, headers: { authorization: `Bearer ${rest.token}` }, payload: { status: 'ACCEPTED' } });
    await app.inject({ method: 'POST', url: `/api/orders/${oA.json().id}/status`, headers: { authorization: `Bearer ${rest.token}` }, payload: { status: 'READY' } });
    const offA = await waitForOffer(app, rider1.id, rider1.token, oA.json().id);
    expect(offA).not.toBeNull();
    const accA = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1.id}/offers/${offA!.offer_id}/accept`,
      headers: { authorization: `Bearer ${rider1.token}` },
    });
    expect(accA.statusCode).toBe(200);

    // Order B while rider1 is FULL -> dispatchOrder records ALL_RIDERS_CAPACITY_EXHAUSTED
    const oB = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': `p8-b-${randomUUID()}` },
      payload: { restaurant_id: rest.id, total: 220, delivery: { lat: zone.lat + 0.008, lng: zone.lng + 0.006 } },
    });
    await payOrder(app, oB.json().id, 220);
    await app.inject({ method: 'POST', url: `/api/orders/${oB.json().id}/status`, headers: { authorization: `Bearer ${rest.token}` }, payload: { status: 'ACCEPTED' } });
    await app.inject({ method: 'POST', url: `/api/orders/${oB.json().id}/status`, headers: { authorization: `Bearer ${rest.token}` }, payload: { status: 'READY' } });
    await dispatchOrder(oB.json().id);
    const [oBRow] = await getDb().select().from(orders).where(eq(orders.id, oB.json().id)).limit(1);
    expect(oBRow?.lastDispatchReason).toBe('ALL_RIDERS_CAPACITY_EXHAUSTED');

    // Force rider1 heartbeat stale (>65s old) in Valkey to simulate rider going offline BEFORE pickup
    const staleMs = Date.now() - 75_000;
    await getRedis().zadd(RedisKeys.ridersHeartbeat, staleMs, rider1.id);

    // Run TWO concurrent recovery passes -> must release rider1 slot EXACTLY ONCE!
    const [r1, r2] = await Promise.all([recoverOfflineAssignedOrders(), recoverOfflineAssignedOrders()]);
    expect(r1.reassignedPrePickup + r2.reassignedPrePickup).toBe(1);

    // Verify rider1 cannot accept the old offer again (409)
    const oldAcc = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1.id}/offers/${offA!.offer_id}/accept`,
      headers: { authorization: `Bearer ${rider1.token}` },
    });
    expect(oldAcc.statusCode).toBe(409);

    // Verify rider1 active_count released cleanly to 0
    const [rider1Row] = await getDb().select().from(riders).where(eq(riders.id, rider1.id)).limit(1);
    expect(rider1Row?.activeCount).toBe(0);

    // Cancel oA during recovery so rider2 (cap=1) cleanly tests oB in-transit offline flag without contention
    const cancelA = await app.inject({
      method: 'POST',
      url: `/api/orders/${oA.json().id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'CANCELLED', reason: 'Cancelled during recovery test' },
    });
    expect(cancelA.statusCode).toBe(200);

    // Now test in-transit (PICKED_UP): rider2 accepts Order B, picks it up, then goes offline
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider2.id}/location`,
      headers: { authorization: `Bearer ${rider2.token}` },
      payload: { lat: zone.lat + 0.0003, lng: zone.lng + 0.0003, accuracy_m: 12 },
    });
    await dispatchOrder(oB.json().id);
    const offB = await waitForOffer(app, rider2.id, rider2.token, oB.json().id);
    expect(offB).not.toBeNull();
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider2.id}/offers/${offB!.offer_id}/accept`,
      headers: { authorization: `Bearer ${rider2.token}` },
    });
    const puB = await app.inject({
      method: 'POST',
      url: `/api/orders/${oB.json().id}/status`,
      headers: { authorization: `Bearer ${rider2.token}` },
      payload: { status: 'PICKED_UP' },
    });
    expect(puB.statusCode).toBe(200);

    // Force rider2 offline AFTER pickup -> NEVER auto-reassign, flag deduped!
    await getRedis().zadd(RedisKeys.ridersHeartbeat, staleMs, rider2.id);
    const f1 = await recoverOfflineAssignedOrders();
    const f2 = await recoverOfflineAssignedOrders();
    expect(f1.flaggedInTransit).toBe(1);
    expect(f2.flaggedInTransit).toBe(0); // deduped — no retry storm!

    const [oBAfter] = await getDb().select().from(orders).where(eq(orders.id, oB.json().id)).limit(1);
    expect(oBAfter?.status).toBe('PICKED_UP');
    expect(oBAfter?.assignedRiderId).toBe(rider2.id);
    expect(oBAfter?.lastDispatchReason).toBe('IN_TRANSIT_RIDER_OFFLINE');

    // Rider2 reconnects -> logs RIDER_RECONNECTED and clears IN_TRANSIT_RIDER_OFFLINE flag
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider2.id}/location`,
      headers: { authorization: `Bearer ${rider2.token}` },
      payload: { lat: zone.lat + 0.003, lng: zone.lng + 0.003, accuracy_m: 8 },
    });
    await new Promise((r) => setTimeout(r, 300));
    const evs = await getDb().select().from(orderEvents).where(eq(orderEvents.orderId, oB.json().id));
    expect(evs.some((e) => e.eventType === 'IN_TRANSIT_RIDER_OFFLINE_FLAGGED')).toBe(true);
    expect(evs.some((e) => e.eventType === 'RIDER_RECONNECTED')).toBe(true);

    // Admin recovery feed includes OFFLINE_RIDER_REASSIGNED & IN_TRANSIT_RIDER_OFFLINE_FLAGGED
    const recRes = await app.inject({
      method: 'GET',
      url: '/api/admin/recovery/events?limit=50',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(recRes.statusCode).toBe(200);
    const types = (recRes.json().events as Array<{ event_type: string }>).map((e) => e.event_type);
    expect(types).toContain('OFFLINE_RIDER_REASSIGNED');
    expect(types).toContain('IN_TRANSIT_RIDER_OFFLINE_FLAGGED');

    // Global SQL invariants remain completely clean
    const inv = await checkDispatchInvariants();
    expect(inv).toEqual({
      doubleAssignments: 0,
      capacityViolations: 0,
      duplicatePendingOffers: 0,
      reservedCounterDrifts: 0,
      activeCounterDrifts: 0,
    });
  }, 30000);
});
