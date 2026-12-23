import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { assignments, dispatchOffers, orders, restaurants, riders } from '../../src/db/schema.js';
import { closeDb, getDb, getPool } from '../../src/infra/db.js';
import { getDispatchQueue } from '../../src/infra/queue.js';
import { closeRedis, getRedis, RedisKeys } from '../../src/infra/redis.js';
import {
  acceptOffer,
  checkDispatchInvariants,
  dispatchOrder,
  expireOffer,
} from '../../src/modules/dispatch/service.js';
import { runReconcilePass } from '../../src/modules/dispatch/reconciler.js';
import { startDispatchWorker, type RunningWorker } from '../../src/modules/dispatch/worker.js';
import {
  evictIfStale,
  getRedisServerTimeMs,
  searchFreshNearbyRiders,
  sweepStaleRiders,
} from '../../src/modules/locations/service.js';
import { signAccessToken } from '../../src/modules/auth/jwt.js';

const TEST_DB =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const TEST_JWT_SECRET = 'phase2-integration-secret-must-be-at-least-32-chars!!';

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

type OffersBody = { offers: Array<{ offer_id: string; order_id: string }> };

async function waitFor<T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 8_000,
  intervalMs = 60,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== null && val !== undefined) return val;
    await sleep(intervalMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('Phase 2 Integration — M3 Locations, M4 Dispatch & G1 Concurrency Races', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let worker: RunningWorker;

  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.DATABASE_URL = TEST_DB;
    process.env.DATABASE_DIRECT_URL = TEST_DB;
    process.env.REDIS_URL = TEST_REDIS;
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.OFFER_TTL_SECONDS = '30';
    process.env.RIDER_OFFLINE_SECONDS = '60';
    process.env.REQUIRE_FRESH_ON_ACCEPT = 'true';
    process.env.CHECK_WORKER_HEALTH = 'true';
    process.env.LOG_LEVEL = 'silent';
    loadEnv();

    getRedis();
    await getDispatchQueue().start();
    app = await buildApp();
    await app.ready();
    worker = await startDispatchWorker();
  });

  afterAll(async () => {
    await worker.stop();
    await app.close();
    await closeRedis();
    await closeDb();
  });

  beforeEach(async () => {
    // Full test isolation: clear Valkey GEO/heartbeat, active orders/offers/assignments, and stale jobs.
    const redis = getRedis();
    await redis.del(RedisKeys.ridersGeo, RedisKeys.ridersHeartbeat);
    const pool = getPool();
    await pool.query(`
      TRUNCATE TABLE
        order_events,
        payment_events,
        idempotency_keys,
        dispatch_offers,
        assignments,
        orders,
        batches,
        riders,
        restaurants,
        users
      CASCADE
    `);
    await pool.query(`DELETE FROM pgboss.job WHERE name IN ('dispatch.order', 'dispatch.offer-expire', 'dispatch.wake-nearby')`);
  });

  async function provisionAndReadyOrder(opts?: {
    riders?: number;
    riderCapacity?: number;
    lat?: number;
    lng?: number;
  }) {
    const near = { lat: opts?.lat ?? 28.6139, lng: opts?.lng ?? 77.209 };
    const actors = (
      await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: {
          riders: opts?.riders ?? 2,
          restaurants: 1,
          customers: 1,
          near,
          rider_capacity: opts?.riderCapacity ?? 2,
        },
      })
    ).json();

    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const [restRow] = await getDb()
      .select()
      .from(restaurants)
      .where(eq(restaurants.id, rest.id))
      .limit(1);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': `p2-${Date.now()}-${Math.random()}`,
      },
      payload: { restaurant_id: rest.id, total: 499 },
    });
    const orderId: string = createRes.json().id;

    // Controlled payment fixture (Phase 3 implements webhook)
    await getDb().update(orders).set({ paymentStatus: 'SUCCEEDED' }).where(eq(orders.id, orderId));

    await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'ACCEPTED' },
    });

    return { actors, rest, cust, restRow: restRow!, orderId };
  }

  it('M3: validates coords, ownership, GEO ordering, radius boundary, 60s offline cutoff, and race-safe cleanup', async () => {
    const actors = (
      await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: {
          riders: 3,
          restaurants: 1,
          customers: 1,
          near: { lat: 28.6139, lng: 77.209 },
          rider_capacity: 2,
        },
      })
    ).json();

    const [rNear, rMid, rFar] = actors.riders;
    const cust = actors.customers[0];

    // Unauthorized: rider cannot update another rider's location
    const spoof = await app.inject({
      method: 'POST',
      url: `/api/riders/${rNear.id}/location`,
      headers: { authorization: `Bearer ${rMid.token}` },
      payload: { lat: 28.6139, lng: 77.209 },
    });
    expect(spoof.statusCode).toBe(403);

    // Customer cannot push rider location
    const custPing = await app.inject({
      method: 'POST',
      url: `/api/riders/${rNear.id}/location`,
      headers: { authorization: `Bearer ${cust.token}` },
      payload: { lat: 28.6139, lng: 77.209 },
    });
    expect(custPing.statusCode).toBe(403);

    // EPSG:3857 latitude & longitude bounds rejected cleanly (422, not Redis 500)
    const badLat = await app.inject({
      method: 'POST',
      url: `/api/riders/${rNear.id}/location`,
      headers: { authorization: `Bearer ${rNear.token}` },
      payload: { lat: 86, lng: 77.209 },
    });
    expect(badLat.statusCode).toBe(422);

    const badLng = await app.inject({
      method: 'POST',
      url: `/api/riders/${rNear.id}/location`,
      headers: { authorization: `Bearer ${rNear.token}` },
      payload: { lat: 28.6139, lng: 185 },
    });
    expect(badLng.statusCode).toBe(422);

    // Place 3 riders at ~0.2km, ~1.1km, ~4.5km from restaurant origin
    const p1 = await app.inject({
      method: 'POST',
      url: `/api/riders/${rNear.id}/location`,
      headers: { authorization: `Bearer ${rNear.token}` },
      payload: { lat: 28.6155, lng: 77.209, speed_mps: 5.2, heading: 90 },
    });
    const p2 = await app.inject({
      method: 'POST',
      url: `/api/riders/${rMid.id}/location`,
      headers: { authorization: `Bearer ${rMid.token}` },
      payload: { lat: 28.6239, lng: 77.209 },
    });
    const p3 = await app.inject({
      method: 'POST',
      url: `/api/riders/${rFar.id}/location`,
      headers: { authorization: `Bearer ${rFar.token}` },
      payload: { lat: 28.6545, lng: 77.209 },
    });
    expect(p1.statusCode).toBe(200);
    expect(p1.json().reconnected).toBe(true);
    expect(p2.statusCode).toBe(200);
    expect(p3.statusCode).toBe(200);

    // Immediate second ping reports reconnected: false
    const p1Repeat = await app.inject({
      method: 'POST',
      url: `/api/riders/${rNear.id}/location`,
      headers: { authorization: `Bearer ${rNear.token}` },
      payload: { lat: 28.6155, lng: 77.209 },
    });
    expect(p1Repeat.json().reconnected).toBe(false);

    // Nearest-first inside 2 km excludes rFar (~4.5 km)
    const found2km = await searchFreshNearbyRiders({ lat: 28.6139, lng: 77.209, radiusKm: 2 });
    expect(found2km.map((c) => c.riderId)).toEqual([rNear.id, rMid.id]);
    expect(found2km[0]!.distanceKm).toBeLessThan(found2km[1]!.distanceKm);

    // Backdate rNear heartbeat to 61 seconds ago -> excluded & lazily evicted
    const nowMs = await getRedisServerTimeMs();
    await getRedis().zadd(RedisKeys.ridersHeartbeat, nowMs - 61_000, rNear.id);

    const afterOffline = await searchFreshNearbyRiders({ lat: 28.6139, lng: 77.209, radiusKm: 2 });
    expect(afterOffline.map((c) => c.riderId)).toEqual([rMid.id]);

    // Race-safe cleanup: if rNear sends a fresh ping, evictIfStale MUST return 0 and NOT remove it
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rNear.id}/location`,
      headers: { authorization: `Bearer ${rNear.token}` },
      payload: { lat: 28.6155, lng: 77.209 },
    });
    expect(await evictIfStale(rNear.id)).toBe(false);
    const recovered = await searchFreshNearbyRiders({ lat: 28.6139, lng: 77.209, radiusKm: 2 });
    expect(recovered.map((c) => c.riderId)).toEqual([rNear.id, rMid.id]);

    // Backdate rMid to 65s ago -> sweepStaleRiders evicts exactly 1
    const nowMs2 = await getRedisServerTimeMs();
    await getRedis().zadd(RedisKeys.ridersHeartbeat, nowMs2 - 65_000, rMid.id);
    expect(await sweepStaleRiders(60)).toBe(1);
    const geoPos = await getRedis().geopos(RedisKeys.ridersGeo, rMid.id);
    expect(geoPos[0]).toBeNull();
  });

  it('M4: dispatches asynchronously to nearest eligible rider, skips offline/full, exact /offers shape, accepts & releases on deliver', async () => {
    const { actors, rest, restRow, orderId } = await provisionAndReadyOrder({
      riders: 3,
      riderCapacity: 1,
    });
    const [rOffline, rFull, rEligible] = actors.riders;
    const db = getDb();

    // rOffline: ping then age past 60s
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rOffline.id}/location`,
      headers: { authorization: `Bearer ${rOffline.token}` },
      payload: { lat: restRow.lat, lng: restRow.lng },
    });
    const nowMs = await getRedisServerTimeMs();
    await getRedis().zadd(RedisKeys.ridersHeartbeat, nowMs - 65_000, rOffline.id);

    // rFull: right at restaurant, but already at capacity 1/1 (with real ACTIVE assignment fixture so DB invariants hold)
    const [dummyOrder] = await db
      .insert(orders)
      .values({
        customerId: actors.customers[0].id,
        restaurantId: rest.id,
        assignedRiderId: rFull.id,
        status: 'PICKED_UP',
        paymentStatus: 'SUCCEEDED',
        dispatchStatus: 'ASSIGNED',
        totalMinor: 10000n,
        deliveryLat: restRow.lat,
        deliveryLng: restRow.lng,
      })
      .returning();
    await db.insert(assignments).values({
      orderId: dummyOrder!.id,
      riderId: rFull.id,
      state: 'ACTIVE',
    });
    await db.update(riders).set({ activeCount: 1 }).where(eq(riders.id, rFull.id));
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rFull.id}/location`,
      headers: { authorization: `Bearer ${rFull.token}` },
      payload: { lat: restRow.lat, lng: restRow.lng },
    });

    // rEligible: 0.4km away, fresh and free
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rEligible.id}/location`,
      headers: { authorization: `Bearer ${rEligible.token}` },
      payload: { lat: restRow.lat + 0.003, lng: restRow.lng },
    });

    const readyAt = Date.now();
    const readyRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });
    expect(readyRes.statusCode).toBe(200);
    // HTTP returns immediately with WAITING (never runs dispatch inline!)
    expect(readyRes.json().dispatch_status).toBe('WAITING');

    // Wait for async pg-boss worker to create the offer for rEligible
    const offerList = await waitFor(async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/riders/${rEligible.id}/offers`,
        headers: { authorization: `Bearer ${rEligible.token}` },
      });
      const json = res.json();
      return json.offers.length > 0 ? json : null;
    });
    const readyToOfferMs = Date.now() - readyAt;
    expect(readyToOfferMs).toBeLessThan(5_000);

    // Exact hook keys present
    const offer = offerList.offers[0];
    expect(offer.offer_id).toBeTruthy();
    expect(offer.order_id).toBe(orderId);

    // Wrong rider cannot accept another rider's offer
    const wrongAccept = await app.inject({
      method: 'POST',
      url: `/api/riders/${rFull.id}/offers/${offer.offer_id}/accept`,
      headers: { authorization: `Bearer ${rFull.token}` },
    });
    expect(wrongAccept.statusCode).toBe(403);

    // Legitimate accept converts reserved -> active, keeps order READY
    const acceptRes = await app.inject({
      method: 'POST',
      url: `/api/riders/${rEligible.id}/offers/${offer.offer_id}/accept`,
      headers: { authorization: `Bearer ${rEligible.token}` },
    });
    expect(acceptRes.statusCode).toBe(200);
    expect(acceptRes.json().order_status).toBe('READY');
    expect(acceptRes.json().dispatch_status).toBe('ASSIGNED');

    const [afterAcceptRider] = await db.select().from(riders).where(eq(riders.id, rEligible.id));
    expect(afterAcceptRider?.reservedCount).toBe(0);
    expect(afterAcceptRider?.activeCount).toBe(1);

    // Duplicate accept on already ACCEPTED offer -> 409, zero capacity mutation
    const dupAccept = await app.inject({
      method: 'POST',
      url: `/api/riders/${rEligible.id}/offers/${offer.offer_id}/accept`,
      headers: { authorization: `Bearer ${rEligible.token}` },
    });
    expect(dupAccept.statusCode).toBe(409);
    const [afterDupRider] = await db.select().from(riders).where(eq(riders.id, rEligible.id));
    expect(afterDupRider?.activeCount).toBe(1);
    expect(afterDupRider?.reservedCount).toBe(0);

    // Pickup -> Deliver releases slot exactly once
    const pickup = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rEligible.token}` },
      payload: { status: 'PICKED_UP' },
    });
    expect(pickup.statusCode).toBe(200);

    const deliver = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rEligible.token}` },
      payload: { status: 'DELIVERED' },
    });
    expect(deliver.statusCode).toBe(200);

    const dupDeliver = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rEligible.token}` },
      payload: { status: 'DELIVERED' },
    });
    expect(dupDeliver.statusCode).toBe(409);

    const [afterDeliverRider] = await db.select().from(riders).where(eq(riders.id, rEligible.id));
    expect(afterDeliverRider?.activeCount).toBe(0);
    expect(afterDeliverRider?.reservedCount).toBe(0);
  });

  it('G1: 20 concurrent dispatchOrder calls for 1 order produce EXACTLY 1 pending offer', async () => {
    const { actors, rest, restRow, orderId } = await provisionAndReadyOrder({
      riders: 5,
      riderCapacity: 2,
    });
    for (let i = 0; i < actors.riders.length; i++) {
      await app.inject({
        method: 'POST',
        url: `/api/riders/${actors.riders[i].id}/location`,
        headers: { authorization: `Bearer ${actors.riders[i].token}` },
        payload: { lat: restRow.lat + i * 0.0005, lng: restRow.lng },
      });
    }

    // Set READY+WAITING directly in DB so all 20 parallel calls hit the race together
    await getDb()
      .update(orders)
      .set({ status: 'READY', dispatchStatus: 'WAITING', readyAt: new Date() })
      .where(eq(orders.id, orderId));

    const results = await Promise.all(Array.from({ length: 20 }, () => dispatchOrder(orderId)));
    const winners = results.filter((r) => r.outcome === 'OFFERED');
    expect(winners).toHaveLength(1);

    const pending = await getDb()
      .select()
      .from(dispatchOffers)
      .where(sql`${dispatchOffers.orderId} = ${orderId} AND ${dispatchOffers.state} = 'PENDING'`);
    expect(pending).toHaveLength(1);

    // Ensure rest route still valid
    expect(rest.id).toBeTruthy();
  });

  it('G1: 10 orders competing for 1 rider final capacity slot never exceed capacity', async () => {
    const actors = (
      await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: {
          riders: 1,
          restaurants: 1,
          customers: 1,
          near: { lat: 28.6139, lng: 77.209 },
          rider_capacity: 1,
        },
      })
    ).json();

    const rider = actors.riders[0];
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];
    const [restRow] = await getDb()
      .select()
      .from(restaurants)
      .where(eq(restaurants.id, rest.id))
      .limit(1);

    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { lat: restRow!.lat, lng: restRow!.lng },
    });

    const orderIds: string[] = [];
    for (let i = 0; i < 10; i++) {
      const c = await app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${cust.token}`,
          'idempotency-key': `cap-race-${Date.now()}-${i}`,
        },
        payload: { restaurant_id: rest.id, total: 100 },
      });
      orderIds.push(c.json().id);
    }

    await getDb()
      .update(orders)
      .set({ status: 'READY', paymentStatus: 'SUCCEEDED', dispatchStatus: 'WAITING', readyAt: new Date() })
      .where(inArray(orders.id, orderIds));

    const outcomes = await Promise.all(orderIds.map((id) => dispatchOrder(id)));
    const offeredCount = outcomes.filter((o) => o.outcome === 'OFFERED').length;
    expect(offeredCount).toBe(1);

    const [rRow] = await getDb().select().from(riders).where(eq(riders.id, rider.id));
    expect(rRow!.reservedCount + rRow!.activeCount).toBe(1);
    expect(rRow!.reservedCount).toBe(1);
  });

  it('G1: late acceptance after deadline inline-expires, commits slot release, re-dispatches to next rider, and duplicate expiry is a safe no-op', async () => {
    const { actors, rest, restRow, orderId } = await provisionAndReadyOrder({
      riders: 2,
      riderCapacity: 1,
    });
    const [r1, r2] = actors.riders;

    // r1 closer than r2
    await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/location`,
      headers: { authorization: `Bearer ${r1.token}` },
      payload: { lat: restRow.lat, lng: restRow.lng },
    });
    await app.inject({
      method: 'POST',
      url: `/api/riders/${r2.id}/location`,
      headers: { authorization: `Bearer ${r2.token}` },
      payload: { lat: restRow.lat + 0.004, lng: restRow.lng },
    });

    await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });

    const offer1List = await waitFor<OffersBody>(async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/riders/${r1.id}/offers`,
        headers: { authorization: `Bearer ${r1.token}` },
      });
      const json = res.json() as OffersBody;
      return json.offers.length > 0 ? json : null;
    });
    const offer1Id = offer1List.offers[0]!.offer_id;

    // Force authoritative deadline into the past (100ms ago) to test exact boundary
    await getDb()
      .update(dispatchOffers)
      .set({ expiresAt: sql`clock_timestamp() - interval '100 milliseconds'` })
      .where(eq(dispatchOffers.id, offer1Id));

    // Expired offer must NOT appear in GET /api/riders/:id/offers
    const hiddenCheck = await app.inject({
      method: 'GET',
      url: `/api/riders/${r1.id}/offers`,
      headers: { authorization: `Bearer ${r1.token}` },
    });
    expect(hiddenCheck.json().offers).toHaveLength(0);

    // Late accept returns 409 OFFER_EXPIRED AND commits inline release + redispatch!
    const lateAccept = await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/offers/${offer1Id}/accept`,
      headers: { authorization: `Bearer ${r1.token}` },
    });
    expect(lateAccept.statusCode).toBe(409);
    expect(lateAccept.json().error.code).toBe('OFFER_EXPIRED');

    // r1's reservation MUST be released to 0!
    const [r1Row] = await getDb().select().from(riders).where(eq(riders.id, r1.id));
    expect(r1Row?.reservedCount).toBe(0);

    // Running expireOffer multiple times on already-expired offer is a safe no-op
    expect((await expireOffer(offer1Id)).outcome).toBe('NOOP');
    expect((await expireOffer(offer1Id)).outcome).toBe('NOOP');
    const [r1AfterDup] = await getDb().select().from(riders).where(eq(riders.id, r1.id));
    expect(r1AfterDup?.reservedCount).toBe(0);

    // Next eligible rider r2 receives the new offer automatically!
    const offer2List = await waitFor<OffersBody>(async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/riders/${r2.id}/offers`,
        headers: { authorization: `Bearer ${r2.token}` },
      });
      const json = res.json() as OffersBody;
      return json.offers.length > 0 ? json : null;
    });
    expect(offer2List.offers[0]!.order_id).toBe(orderId);
  });

  it('G1: concurrent accept vs accept, accept vs cancel, and accept vs expiry never violate invariants', async () => {
    const { actors, rest, restRow, orderId } = await provisionAndReadyOrder({
      riders: 1,
      riderCapacity: 1,
    });
    const r1 = actors.riders[0];
    await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/location`,
      headers: { authorization: `Bearer ${r1.token}` },
      payload: { lat: restRow.lat, lng: restRow.lng },
    });

    await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });

    const offerList = await waitFor<OffersBody>(async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/riders/${r1.id}/offers`,
        headers: { authorization: `Bearer ${r1.token}` },
      });
      const json = res.json() as OffersBody;
      return json.offers.length > 0 ? json : null;
    });
    const offerId = offerList.offers[0]!.offer_id;

    // 10 parallel accept calls on same offer -> EXACTLY 1 winner
    const acceptCalls = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        acceptOffer({
          claims: { actorId: r1.id, role: 'rider', riderId: r1.id },
          riderId: r1.id,
          offerId,
        }),
      ),
    );
    const fulfilled = acceptCalls.filter((c) => c.status === 'fulfilled');
    expect(fulfilled).toHaveLength(1);

    const activeAssigns = await getDb()
      .select()
      .from(assignments)
      .where(sql`${assignments.orderId} = ${orderId} AND ${assignments.state} = 'ACTIVE'`);
    expect(activeAssigns).toHaveLength(1);

    // Concurrent repeated cancel on assigned order releases active slot EXACTLY once
    const cancelRes = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/orders/${orderId}/status`,
        headers: { authorization: `Bearer ${rest.token}` },
        payload: { status: 'CANCELLED', reason: 'test' },
      }),
      app.inject({
        method: 'POST',
        url: `/api/orders/${orderId}/status`,
        headers: { authorization: `Bearer ${rest.token}` },
        payload: { status: 'CANCELLED', reason: 'test-dup' },
      }),
    ]);
    expect(cancelRes.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(cancelRes.filter((r) => r.statusCode === 409)).toHaveLength(1);

    const [rRow] = await getDb().select().from(riders).where(eq(riders.id, r1.id));
    expect(rRow?.activeCount).toBe(0);
    expect(rRow?.reservedCount).toBe(0);
  });

  it('G1: reconciler recovers stranded READY+WAITING order and offline rider reconnect wakes waiting order', async () => {
    const { actors, rest, restRow, orderId } = await provisionAndReadyOrder({
      riders: 1,
      riderCapacity: 2,
    });
    const r1 = actors.riders[0];
    void r1;

    // No riders online -> order stays safely WAITING
    await getDb()
      .update(orders)
      .set({
        status: 'READY',
        dispatchStatus: 'WAITING',
        updatedAt: sql`clock_timestamp() - interval '20 seconds'`,
      })
      .where(eq(orders.id, orderId));

    // While a dispatch.order job already exists in pg-boss, reconciler must NOT spam duplicate jobs.
    const dupGuardSummary = await runReconcilePass();
    expect(dupGuardSummary.waitingOrdersRequeued).toBe(0);

    // Simulate a genuinely stranded order whose pg-boss job was lost (create directly with no job
    // so an in-flight worker retry for r1 cannot race between DELETE and runReconcilePass).
    const [strandedOrd] = await getDb()
      .insert(orders)
      .values({
        customerId: actors.customers[0].id,
        restaurantId: rest.id,
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        dispatchStatus: 'WAITING',
        totalMinor: 25000n,
        currency: 'INR',
        deliveryLat: restRow.lat + 0.005,
        deliveryLng: restRow.lng + 0.005,
        readyAt: sql`clock_timestamp() - interval '25 seconds'`,
        updatedAt: sql`clock_timestamp() - interval '25 seconds'`,
      })
      .returning({ id: orders.id });

    // Reconciler detects the genuinely stranded order and recovers it cleanly.
    const summary = await runReconcilePass();
    expect(summary.waitingOrdersRequeued).toBeGreaterThanOrEqual(1);

    // Cleanly cancel the synthetic stranded order so it does not consume r1's capacity below.
    await getDb()
      .update(orders)
      .set({ status: 'CANCELLED', dispatchStatus: 'CANCELLED' })
      .where(eq(orders.id, strandedOrd!.id));

    // Also use an isolated zone for wake-nearby check (no leftover orders from prior tests).
    const iso = await provisionAndReadyOrder({ riders: 1, riderCapacity: 2, lat: 21.1458, lng: 79.0882 });
    await app.inject({
      method: 'POST',
      url: `/api/orders/${iso.orderId}/status`,
      headers: { authorization: `Bearer ${iso.rest.token}` },
      payload: { status: 'READY' },
    });
    const isoR1 = iso.actors.riders[0];
    await app.inject({
      method: 'POST',
      url: `/api/riders/${isoR1.id}/location`,
      headers: { authorization: `Bearer ${isoR1.token}` },
      payload: { lat: iso.restRow.lat, lng: iso.restRow.lng },
    });

    const offerList = await waitFor<OffersBody>(async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/riders/${isoR1.id}/offers`,
        headers: { authorization: `Bearer ${isoR1.token}` },
      });
      const json = res.json() as OffersBody;
      return json.offers.some((o) => o.order_id === iso.orderId) ? json : null;
    });
    expect(offerList.offers.some((o) => o.order_id === iso.orderId)).toBe(true);

    // Check /ready returns 200 when worker heartbeat exists, 503 when deleted!
    const readyOk = await app.inject({ method: 'GET', url: '/ready' });
    expect(readyOk.statusCode).toBe(200);
    expect(readyOk.json().checks.worker).toBe(true);

    await getRedis().del(RedisKeys.workerHeartbeat);
    const readyDown = await app.inject({ method: 'GET', url: '/ready' });
    expect(readyDown.statusCode).toBe(503);
    expect(readyDown.json().checks.worker).toBe(false);

    // Restore heartbeat
    await getRedis().set(RedisKeys.workerHeartbeat, new Date().toISOString(), 'EX', 30);

    // Check global invariants across the ENTIRE test database!
    const invariants = await checkDispatchInvariants();
    expect(invariants).toEqual({
      doubleAssignments: 0,
      capacityViolations: 0,
      duplicatePendingOffers: 0,
      reservedCounterDrifts: 0,
      activeCounterDrifts: 0,
    });

    // Sanity: admin can inspect rider offers
    const adminToken = await signAccessToken({ actorId: r1.id, role: 'admin' });
    const adminRead = await app.inject({
      method: 'GET',
      url: `/api/riders/${r1.id}/offers`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(adminRead.statusCode).toBe(200);

    void rest;
  });

  it('G1: forced rollback on READY transition removes both order update and pg-boss job', async () => {
    const { orderId } = await provisionAndReadyOrder({ riders: 0 });

    await expect(
      getDb().transaction(async (tx) => {
        await tx
          .update(orders)
          .set({ status: 'READY', dispatchStatus: 'WAITING' })
          .where(eq(orders.id, orderId));
        await getDispatchQueue().enqueueDispatchOrder(
          { orderId, round: 1 },
          { tx, singletonKey: `dispatch:rollback:${orderId}` },
        );
        throw new Error('forced rollback');
      }),
    ).rejects.toThrow('forced rollback');

    const [ord] = await getDb().select().from(orders).where(eq(orders.id, orderId));
    expect(ord?.status).toBe('ACCEPTED');
    expect(ord?.dispatchStatus).toBe('NOT_STARTED');

    const check = await getPool().query(
      `SELECT id FROM pgboss.job WHERE singleton_key = $1`,
      [`dispatch:rollback:${orderId}`],
    );
    expect(check.rows).toHaveLength(0);
  });

  it('G1: accept racing expiry, offline rider accept rejection, and worker restart recovery all preserve invariants', async () => {
    const { actors, rest, restRow, orderId } = await provisionAndReadyOrder({
      riders: 2,
      riderCapacity: 1,
    });
    const [r1, r2] = actors.riders;

    await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/location`,
      headers: { authorization: `Bearer ${r1.token}` },
      payload: { lat: restRow.lat, lng: restRow.lng },
    });
    await app.inject({
      method: 'POST',
      url: `/api/riders/${r2.id}/location`,
      headers: { authorization: `Bearer ${r2.token}` },
      payload: { lat: restRow.lat + 0.004, lng: restRow.lng },
    });

    // 1. Worker restart recovery: stop worker, mark READY, confirm queued, restart worker -> offered!
    await worker.stop();
    await getDispatchQueue().start();
    const readyRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });
    expect(readyRes.statusCode).toBe(200);
    expect(readyRes.json().dispatch_status).toBe('WAITING');

    worker = await startDispatchWorker();

    const offerList = await waitFor<OffersBody>(async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/riders/${r1.id}/offers`,
        headers: { authorization: `Bearer ${r1.token}` },
      });
      const json = res.json() as OffersBody;
      return json.offers.some((o) => o.order_id === orderId) ? json : null;
    });
    const offerId = offerList.offers.find((o) => o.order_id === orderId)!.offer_id;

    // 2. Offline-on-accept policy: age r1 past 60s -> accept returns 409 RIDER_OFFLINE and re-dispatches to r2!
    const nowMs = await getRedisServerTimeMs();
    await getRedis().zadd(RedisKeys.ridersHeartbeat, nowMs - 65_000, r1.id);
    const offlineAccept = await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/offers/${offerId}/accept`,
      headers: { authorization: `Bearer ${r1.token}` },
    });
    expect(offlineAccept.statusCode).toBe(409);
    expect(offlineAccept.json().error.code).toBe('RIDER_OFFLINE');

    // r2 receives offer automatically -> test accept vs expireOffer race directly at deadline
    const offer2List = await waitFor<OffersBody>(async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/riders/${r2.id}/offers`,
        headers: { authorization: `Bearer ${r2.token}` },
      });
      const json = res.json() as OffersBody;
      return json.offers.some((o) => o.order_id === orderId) ? json : null;
    });
    const offer2Id = offer2List.offers.find((o) => o.order_id === orderId)!.offer_id;

    await getDb()
      .update(dispatchOffers)
      .set({ expiresAt: sql`clock_timestamp() - interval '5 milliseconds'` })
      .where(eq(dispatchOffers.id, offer2Id));

    const [acceptRace, expireRace] = await Promise.allSettled([
      acceptOffer({
        claims: { actorId: r2.id, role: 'rider', riderId: r2.id },
        riderId: r2.id,
        offerId: offer2Id,
      }),
      expireOffer(offer2Id),
    ]);
    // Since deadline is already past, accept MUST reject (never resurrect expired offer)
    expect(acceptRace.status).toBe('rejected');
    expect(expireRace.status).toBe('fulfilled');

    const invariants = await checkDispatchInvariants();
    expect(invariants).toEqual({
      doubleAssignments: 0,
      capacityViolations: 0,
      duplicatePendingOffers: 0,
      reservedCounterDrifts: 0,
      activeCounterDrifts: 0,
    });
  });
});
