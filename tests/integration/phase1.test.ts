import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import {
  assignments,
  dispatchOffers,
  idempotencyKeys,
  orderEvents,
  orders,
  riders,
} from '../../src/db/schema.js';
import { closeDb, getDb, getPool } from '../../src/infra/db.js';
import { getDispatchQueue } from '../../src/infra/queue.js';
import { closeRedis, getRedis } from '../../src/infra/redis.js';
import { signAccessToken } from '../../src/modules/auth/jwt.js';

const TEST_DB =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const TEST_JWT_SECRET = 'integration-test-jwt-secret-must-be-at-least-32-bytes';

describe('Phase 1 Integration (real PostgreSQL + real Redis + pg-boss)', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.DATABASE_URL = TEST_DB;
    process.env.DATABASE_DIRECT_URL = TEST_DB;
    process.env.REDIS_URL = TEST_REDIS;
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.LOG_LEVEL = 'silent';
    loadEnv();

    await getDispatchQueue().start();
    getRedis();
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await getDispatchQueue().stop();
    await closeRedis();
    await closeDb();
  });

  it('reports truthful /ready status when PostgreSQL and Redis are connected', async () => {
    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ready');
    expect(body.checks.postgres).toBe(true);
    expect(body.checks.valkey).toBe(true);
    expect(typeof body.checks.worker).toBe('boolean');
  });

  it('registers and logs in normal users and enforces role profile mapping on /api/auth/me', async () => {
    const suffix = Date.now();
    const riderReg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: `rider-${suffix}@tomato.test`,
        password: 'StrongPassword#2026',
        name: 'Test Rider',
        role: 'rider',
        rider_capacity: 3,
      },
    });
    expect(riderReg.statusCode).toBe(201);
    const riderBody = riderReg.json();
    expect(riderBody.user.role).toBe('rider');
    expect(riderBody.user.rider_id).toBeTruthy();

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        email: `rider-${suffix}@tomato.test`,
        password: 'StrongPassword#2026',
      },
    });
    expect(loginRes.statusCode).toBe(200);

    const meRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${loginRes.json().token}` },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json().rider_id).toBe(riderBody.user.rider_id);

    const wrongPwd = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        email: `rider-${suffix}@tomato.test`,
        password: 'WrongPassword!',
      },
    });
    expect(wrongPwd.statusCode).toBe(401);
  });

  it('provisions exact POST /api/eval/actors shape and all generated tokens work', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 10,
        restaurants: 3,
        customers: 12,
        near: { lat: 28.6139, lng: 77.209 },
        rider_capacity: 2,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['customers', 'restaurants', 'riders']);
    expect(body.riders).toHaveLength(10);
    expect(body.restaurants).toHaveLength(3);
    expect(body.customers).toHaveLength(12);
    expect(body.riders[0]).toHaveProperty('id');
    expect(body.riders[0]).toHaveProperty('token');
    expect(body.riders[0].capacity).toBe(2);
    expect(Object.keys(body.riders[0]).sort()).toEqual(['capacity', 'id', 'token']);
    expect(Object.keys(body.restaurants[0]).sort()).toEqual(['id', 'token']);
    expect(Object.keys(body.customers[0]).sort()).toEqual(['id', 'token']);

    // Verify eval rider token resolves cleanly on /api/auth/me with matching rider_id
    const riderMe = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${body.riders[0].token}` },
    });
    expect(riderMe.statusCode).toBe(200);
    expect(riderMe.json().role).toBe('rider');
    expect(riderMe.json().rider_id).toBe(body.riders[0].id);

    // Verify eval restaurant token resolves cleanly on /api/auth/me with matching restaurant_id
    const restMe = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${body.restaurants[0].token}` },
    });
    expect(restMe.statusCode).toBe(200);
    expect(restMe.json().role).toBe('restaurant');
    expect(restMe.json().restaurant_ids).toContain(body.restaurants[0].id);

    // Verify eval customer token resolves cleanly on /api/auth/me
    const custMe = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${body.customers[0].token}` },
    });
    expect(custMe.statusCode).toBe(200);
    expect(custMe.json().role).toBe('customer');
    expect(custMe.json().id).toBe(body.customers[0].id);

    // Riders start offline until first ping (per blueprint policy)
    const [dbRider] = await getDb()
      .select()
      .from(riders)
      .where(eq(riders.id, body.riders[0].id))
      .limit(1);
    expect(dbRider?.isOnlineHint).toBe(false);
    expect(dbRider?.lastSeenAt).toBeNull();
  });

  it('validates eval actor inputs and rejects invalid counts/coordinates', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: -1,
        restaurants: 1,
        customers: 1,
        near: { lat: 95, lng: 77.2 },
        rider_capacity: 99,
      },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('handles order creation, idempotency replay/conflict, scoping, and 50x concurrency safely', async () => {
    const actors = (
      await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: {
          riders: 0,
          restaurants: 1,
          customers: 2,
          near: { lat: 28.6139, lng: 77.209 },
          rider_capacity: 2,
        },
      })
    ).json();

    const rest = actors.restaurants[0];
    const cust1 = actors.customers[0];
    const cust2 = actors.customers[1];

    // 50 concurrent identical requests with the same Idempotency-Key -> EXACTLY 1 order
    const sharedKey = `race-key-${Date.now()}`;
    const payload = {
      restaurant_id: rest.id,
      items: [
        { name: 'Margherita', qty: 2, price: 249.5 },
      ],
    };

    const responses = await Promise.all(
      Array.from({ length: 50 }, () =>
        app.inject({
          method: 'POST',
          url: '/api/orders',
          headers: {
            authorization: `Bearer ${cust1.token}`,
            'idempotency-key': sharedKey,
          },
          payload,
        }),
      ),
    );

    expect(responses.every((r) => r.statusCode === 201)).toBe(true);
    const ids = new Set(responses.map((r) => r.json().id));
    expect(ids.size).toBe(1);
    const orderId = [...ids][0]!;
    expect(responses[0]!.json().total).toBe(499);
    expect(responses[0]!.json().status).toBe('PLACED');
    expect(responses[0]!.json().payment_status).toBe('PENDING');

    const replayCount = responses.filter((r) => r.headers['idempotency-replayed'] === 'true').length;
    expect(replayCount).toBe(49);

    // Same key + different payload -> 409 conflict
    const conflictRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust1.token}`,
        'idempotency-key': sharedKey,
      },
      payload: {
        restaurant_id: rest.id,
        items: [{ name: 'Margherita', qty: 3, price: 249.5 }],
      },
    });
    expect(conflictRes.statusCode).toBe(409);
    expect(conflictRes.json().error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');

    // Different customer with the SAME Idempotency-Key creates a distinct order
    const cust2Res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust2.token}`,
        'idempotency-key': sharedKey,
      },
      payload,
    });
    expect(cust2Res.statusCode).toBe(201);
    expect(cust2Res.json().id).not.toBe(orderId);

    // Customer 2 cannot read Customer 1's order (IDOR guard)
    const idorRead = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}`,
      headers: { authorization: `Bearer ${cust2.token}` },
    });
    expect(idorRead.statusCode).toBe(403);

    // Customer 1 cannot forge status / role via request body
    const forgeRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust1.token}`,
        'idempotency-key': `forge-${Date.now()}`,
      },
      payload: {
        restaurant_id: rest.id,
        total: 100,
        status: 'DELIVERED',
        payment_status: 'SUCCEEDED',
        customer_id: cust2.id,
      },
    });
    expect(forgeRes.statusCode).toBe(201);
    expect(forgeRes.json().status).toBe('PLACED');
    expect(forgeRes.json().payment_status).toBe('PENDING');
    expect(forgeRes.json().customer_id).toBe(cust1.id);

    const dbKeys = await getDb()
      .select()
      .from(idempotencyKeys)
      .where(eq(idempotencyKeys.key, sharedKey));
    expect(dbKeys).toHaveLength(2);
  });

  it('enforces state machine, unpaid acceptance gate, READY pg-boss enqueue, pickup/deliver & cancel slot release', async () => {
    const actors = (
      await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: {
          riders: 2,
          restaurants: 2,
          customers: 1,
          near: { lat: 28.6139, lng: 77.209 },
          rider_capacity: 2,
        },
      })
    ).json();

    const rest1 = actors.restaurants[0];
    const rest2 = actors.restaurants[1];
    const rider1 = actors.riders[0];
    const rider2 = actors.riders[1];
    const cust = actors.customers[0];
    const db = getDb();

    // 1. Place order
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': `sm-${Date.now()}`,
      },
      payload: { restaurant_id: rest1.id, total: 350 },
    });
    expect(createRes.statusCode).toBe(201);
    const orderId: string = createRes.json().id;

    // 2. Restaurant 2 cannot transition Restaurant 1's order
    const wrongRest = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest2.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(wrongRest.statusCode).toBe(403);

    // 2b. Owning customer receives 403 (not 409) when attempting unauthorized target statuses, without leaking allowed transitions
    for (const target of ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'] as const) {
      const custUnauthorized = await app.inject({
        method: 'POST',
        url: `/api/orders/${orderId}/status`,
        headers: { authorization: `Bearer ${cust.token}` },
        payload: { status: target },
      });
      expect(custUnauthorized.statusCode).toBe(403);
      expect(custUnauthorized.json().error.code).toBe('FORBIDDEN_TRANSITION_ROLE');
      expect(custUnauthorized.json().error.details?.allowed).toBeUndefined();
      expect(custUnauthorized.json().error.details?.payment_status).toBeUndefined();
    }

    // 3. Cannot accept unpaid order -> 409 PAYMENT_REQUIRED
    const unpaidAccept = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest1.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(unpaidAccept.statusCode).toBe(409);
    expect(unpaidAccept.json().error.code).toBe('PAYMENT_REQUIRED');

    // 4. Controlled Phase 1 test fixture: mark payment_status='SUCCEEDED' directly in DB
    // (Phase 3 implements POST /api/payments/webhook).
    await db.update(orders).set({ paymentStatus: 'SUCCEEDED' }).where(eq(orders.id, orderId));

    // 5. Illegal skip PLACED -> READY rejected
    const skipRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest1.token}` },
      payload: { status: 'READY' },
    });
    expect(skipRes.statusCode).toBe(409);
    expect(skipRes.json().error.code).toBe('INVALID_STATUS_TRANSITION');

    // 6. PLACED -> ACCEPTED succeeds
    const acceptRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest1.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(acceptRes.statusCode).toBe(200);
    expect(acceptRes.json().status).toBe('ACCEPTED');

    // 7. Customer cannot cancel after ACCEPTED
    const custCancelLate = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${cust.token}` },
      payload: { status: 'CANCELLED' },
    });
    expect(custCancelLate.statusCode).toBe(403);

    // 8. ACCEPTED -> READY transitions and enqueues dispatch.order in pg-boss atomically
    const readyRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest1.token}` },
      payload: { status: 'READY' },
    });
    expect(readyRes.statusCode).toBe(200);
    expect(readyRes.json().status).toBe('READY');
    expect(readyRes.json().dispatch_status).toBe('WAITING');

    const enqueued = await getPool().query(
      `SELECT name, singleton_key FROM pgboss.job WHERE name = 'dispatch.order' AND singleton_key = $1`,
      [`dispatch:${orderId}:r1`],
    );
    expect(enqueued.rows).toHaveLength(1);

    // 9. Controlled Phase 1 fixture: simulate active assignment to rider1 (Phase 2 owns offer/accept)
    await db.update(riders).set({ activeCount: 1 }).where(eq(riders.id, rider1.id));
    await db.insert(assignments).values({
      orderId,
      riderId: rider1.id,
      state: 'ACTIVE',
    });
    await db
      .update(orders)
      .set({ assignedRiderId: rider1.id, dispatchStatus: 'ASSIGNED' })
      .where(eq(orders.id, orderId));

    // Unassigned rider2 cannot pick up
    const wrongRiderPickup = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rider2.token}` },
      payload: { status: 'PICKED_UP' },
    });
    expect(wrongRiderPickup.statusCode).toBe(403);

    // Assigned rider1 picks up and delivers (releases active_count back to 0)
    const pickupRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rider1.token}` },
      payload: { status: 'PICKED_UP' },
    });
    expect(pickupRes.statusCode).toBe(200);
    expect(pickupRes.json().status).toBe('PICKED_UP');

    // Cannot cancel after PICKED_UP even as admin
    const adminToken = await signAccessToken({
      actorId: cust.id,
      role: 'admin',
    });
    const adminCancelLate = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { status: 'CANCELLED' },
    });
    expect(adminCancelLate.statusCode).toBe(409);

    const deliverRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rider1.token}` },
      payload: { status: 'DELIVERED' },
    });
    expect(deliverRes.statusCode).toBe(200);
    expect(deliverRes.json().status).toBe('DELIVERED');
    expect(deliverRes.json().dispatch_status).toBe('COMPLETED');

    const [freedRider] = await db.select().from(riders).where(eq(riders.id, rider1.id)).limit(1);
    expect(freedRider?.activeCount).toBe(0);

    // Terminal DELIVERED cannot transition back
    const rewindRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { status: 'READY' },
    });
    expect(rewindRes.statusCode).toBe(409);

    // Verify chronological order_events persisted
    const events = await db.select().from(orderEvents).where(eq(orderEvents.orderId, orderId));
    expect(events.map((e) => e.eventType)).toEqual([
      'ORDER_PLACED',
      'STATUS_ACCEPTED',
      'STATUS_READY',
      'STATUS_PICKED_UP',
      'STATUS_DELIVERED',
    ]);

    // 10. Verify cancelling a paid READY order with a pending offer releases reserved_count & marks REFUND_PENDING
    const cancelOrderRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': `cancel-${Date.now()}`,
      },
      payload: { restaurant_id: rest1.id, total: 200 },
    });
    const cancelOrderId: string = cancelOrderRes.json().id;
    await db
      .update(orders)
      .set({ status: 'READY', paymentStatus: 'SUCCEEDED', dispatchStatus: 'OFFERED' })
      .where(eq(orders.id, cancelOrderId));
    await db.update(riders).set({ reservedCount: 1 }).where(eq(riders.id, rider2.id));
    await db.insert(dispatchOffers).values({
      orderId: cancelOrderId,
      riderId: rider2.id,
      state: 'PENDING',
      distanceKm: 0.8,
      score: 0.8,
      expiresAt: new Date(Date.now() + 30_000),
    });

    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${cancelOrderId}/status`,
      headers: { authorization: `Bearer ${rest1.token}` },
      payload: { status: 'CANCELLED', reason: 'Out of stock' },
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json().status).toBe('CANCELLED');
    expect(cancelRes.json().payment_status).toBe('REFUND_PENDING');

    const [releasedRider2] = await db.select().from(riders).where(eq(riders.id, rider2.id)).limit(1);
    expect(releasedRider2?.reservedCount).toBe(0);
  });

  it('enforces PostgreSQL CHECK, FK, and partial UNIQUE constraints directly', async () => {
    const pool = getPool();

    const actors = (
      await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: {
          riders: 2,
          restaurants: 1,
          customers: 1,
          near: { lat: 28.6139, lng: 77.209 },
          rider_capacity: 2,
        },
      })
    ).json();

    const rider1Id = actors.riders[0].id;
    const rider2Id = actors.riders[1].id;
    const restId = actors.restaurants[0].id;
    const custId = actors.customers[0].id;

    // Rider capacity CHECK: active + reserved > capacity must fail
    await expect(
      pool.query(`UPDATE riders SET active_count = 2, reserved_count = 1 WHERE id = $1`, [rider1Id]),
    ).rejects.toThrow(/chk_rider_within_capacity/);

    // Negative count CHECK must fail
    await expect(
      pool.query(`UPDATE riders SET reserved_count = -1 WHERE id = $1`, [rider1Id]),
    ).rejects.toThrow(/chk_rider_counts_nonneg/);

    // FK enforcement: order referencing non-existent restaurant must fail
    await expect(
      pool.query(
        `INSERT INTO orders (customer_id, restaurant_id, total_minor, delivery_lat, delivery_lng)
         VALUES ($1, $2, 1000, 28.6, 77.2)`,
        [custId, '00000000-0000-4000-8000-999999999999'],
      ),
    ).rejects.toThrow(/foreign key/i);

    // Partial UNIQUE index: two PENDING offers for same order must fail
    const ord = await pool.query(
      `INSERT INTO orders (customer_id, restaurant_id, status, dispatch_status, total_minor, delivery_lat, delivery_lng)
       VALUES ($1, $2, 'READY', 'OFFERED', 1000, 28.6, 77.2) RETURNING id`,
      [custId, restId],
    );
    const ordId = ord.rows[0].id;

    await pool.query(
      `INSERT INTO dispatch_offers (order_id, rider_id, state, distance_km, score, expires_at)
       VALUES ($1, $2, 'PENDING', 0.5, 0.5, NOW() + interval '30s')`,
      [ordId, rider1Id],
    );
    await expect(
      pool.query(
        `INSERT INTO dispatch_offers (order_id, rider_id, state, distance_km, score, expires_at)
         VALUES ($1, $2, 'PENDING', 0.6, 0.6, NOW() + interval '30s')`,
        [ordId, rider2Id],
      ),
    ).rejects.toThrow(/uq_one_pending_offer_per_order/);

    // Partial UNIQUE index: two ACTIVE assignments for same order must fail
    await pool.query(
      `INSERT INTO assignments (order_id, rider_id, state) VALUES ($1, $2, 'ACTIVE')`,
      [ordId, rider1Id],
    );
    await expect(
      pool.query(
        `INSERT INTO assignments (order_id, rider_id, state) VALUES ($1, $2, 'ACTIVE')`,
        [ordId, rider2Id],
      ),
    ).rejects.toThrow(/uq_one_active_assignment_per_order/);

    // Clean up synthetic constraint-test rows so subsequent invariant audits reflect real dispatch state.
    await pool.query(`DELETE FROM assignments WHERE order_id = $1`, [ordId]);
    await pool.query(`DELETE FROM dispatch_offers WHERE order_id = $1`, [ordId]);
    await pool.query(`DELETE FROM orders WHERE id = $1`, [ordId]);

    // Transaction rollback test: error inside tx rolls back order insert cleanly
    const client = await pool.connect();
    let rolledBackOrderId: string | null = null;
    try {
      await client.query('BEGIN');
      const ins = await client.query(
        `INSERT INTO orders (customer_id, restaurant_id, total_minor, delivery_lat, delivery_lng)
         VALUES ($1, $2, 5000, 28.6, 77.2) RETURNING id`,
        [custId, restId],
      );
      rolledBackOrderId = ins.rows[0].id;
      throw new Error('simulated crash');
    } catch {
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    const check = await pool.query(`SELECT id FROM orders WHERE id = $1`, [rolledBackOrderId]);
    expect(check.rows).toHaveLength(0);
  });

  it('provisions 100 riders, 10 restaurants, and 300 customers swiftly via POST /api/eval/actors', async () => {
    const t0 = Date.now();
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 100,
        restaurants: 10,
        customers: 300,
        near: { lat: 28.6139, lng: 77.209 },
        rider_capacity: 2,
      },
    });
    const elapsedMs = Date.now() - t0;
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.riders).toHaveLength(100);
    expect(body.restaurants).toHaveLength(10);
    expect(body.customers).toHaveLength(300);
    expect(elapsedMs).toBeLessThan(5000);
  });

  it('rejects cross-city orders exceeding MAX_DELIVERY_DISTANCE_KM and supports GET /api/restaurants filters', async () => {
    const kochiRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 0,
        restaurants: 1,
        customers: 1,
        near: { lat: 9.9312, lng: 76.2673 },
        rider_capacity: 2,
      },
    });
    expect(kochiRes.statusCode).toBe(200);
    const kochi = kochiRes.json() as {
      restaurants: Array<{ id: string }>;
      customers: Array<{ token: string }>;
    };

    const farOrder = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${kochi.customers[0]!.token}`,
        'idempotency-key': `far-order-${Date.now()}`,
      },
      payload: {
        restaurant_id: kochi.restaurants[0]!.id,
        total: 249,
        delivery: { lat: 28.6315, lng: 77.2167, address: 'Connaught Place' },
      },
    });
    expect(farOrder.statusCode).toBe(422);
    expect(farOrder.json().error.code).toBe('DELIVERY_OUT_OF_RANGE');

    const byId = await app.inject({
      method: 'GET',
      url: `/api/restaurants?ids=${kochi.restaurants[0]!.id}`,
      headers: { authorization: `Bearer ${kochi.customers[0]!.token}` },
    });
    expect(byId.statusCode).toBe(200);
    expect(byId.json().restaurants).toHaveLength(1);
    expect(byId.json().restaurants[0].id).toBe(kochi.restaurants[0]!.id);

    const nearDelhi = await app.inject({
      method: 'GET',
      url: '/api/restaurants?near_lat=28.6139&near_lng=77.2090&radius_km=25',
      headers: { authorization: `Bearer ${kochi.customers[0]!.token}` },
    });
    expect(nearDelhi.statusCode).toBe(200);
    const nearIds = (nearDelhi.json().restaurants as Array<{ id: string }>).map((r) => r.id);
    expect(nearIds).not.toContain(kochi.restaurants[0]!.id);
  });
});
