import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { dispatchOffers, orders, restaurants, riders } from '../../src/db/schema.js';
import { closeDb, getDb } from '../../src/infra/db.js';
import { getDispatchQueue } from '../../src/infra/queue.js';
import { closeRedis, getRedis, RedisKeys } from '../../src/infra/redis.js';
import {
  checkDispatchInvariants,
  dispatchOrder,
  expireOffer,
  rankEligibleCandidates,
} from '../../src/modules/dispatch/service.js';
import { signWebhookPayload } from '../../src/modules/payments/signature.js';

const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

async function payOrder(app: FastifyInstance, orderId: string, amount: number) {
  const raw = JSON.stringify({
    id: `evt_nr_${randomUUID()}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount },
  });
  return app.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    headers: { 'content-type': 'application/json', 'x-signature': signWebhookPayload(WEBHOOK_SECRET, raw).header },
    payload: raw,
  });
}

async function ping(app: FastifyInstance, rider: { id: string; token: string }, lat: number, lng: number) {
  const res = await app.inject({
    method: 'POST',
    url: `/api/riders/${rider.id}/location`,
    headers: { authorization: `Bearer ${rider.token}` },
    payload: { lat, lng, accuracy_m: 10 },
  });
  expect(res.statusCode).toBe(200);
}

async function makeReadyOrder(
  app: FastifyInstance,
  cust: { id: string; token: string },
  rest: { id: string; token: string },
  lat: number,
  lng: number,
  price = 250,
) {
  const cr = await app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': `nr-${randomUUID()}` },
    payload: {
      restaurant_id: rest.id,
      delivery: { lat, lng, address: 'Nearest Rider QA' },
      items: [{ name: 'Meal', qty: 1, price }],
    },
  });
  expect(cr.statusCode).toBe(201);
  const order = cr.json();
  expect((await payOrder(app, order.id, price)).statusCode).toBe(200);
  expect(
    (
      await app.inject({
        method: 'POST',
        url: `/api/orders/${order.id}/status`,
        headers: { authorization: `Bearer ${rest.token}` },
        payload: { status: 'ACCEPTED' },
      })
    ).statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject({
        method: 'POST',
        url: `/api/orders/${order.id}/status`,
        headers: { authorization: `Bearer ${rest.token}` },
        payload: { status: 'READY' },
      })
    ).statusCode,
  ).toBe(200);
  return order.id as string;
}

describe('P1 Nearest-Rider Dispatch Regressions (Scenarios A–M)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.JWT_SECRET = 'nearest-rider-regression-secret-min-32-chars';
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.ENABLE_RATE_LIMIT = 'false';
    process.env.ENABLE_SURGE = 'true';
    process.env.ENABLE_BATCHING = 'true';
    loadEnv();
    await migrate(getDb(), { migrationsFolder: path.resolve(process.cwd(), 'src/db/migrations') });
    await getDispatchQueue().start();
    app = await buildApp();
    await app.ready();
  });

  beforeEach(async () => {
    resetEnvCacheForTests();
    process.env.ENABLE_SURGE = 'true';
    process.env.ENABLE_BATCHING = 'true';
    loadEnv();
  });

  afterAll(async () => {
    await app.close();
    await getDispatchQueue().stop();
    await closeRedis();
    await closeDb();
  });

  async function spawnAt(zone: { lat: number; lng: number }, nRiders: number, nCust = 1, cap = 2) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: nRiders, restaurants: 1, customers: nCust, near: zone, rider_capacity: cap },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    // Read exact restaurant coords from DB so every test distance is anchored strictly to pickup!
    const [restRow] = await getDb()
      .select()
      .from(restaurants)
      .where(eq(restaurants.id, body.restaurants[0].id))
      .limit(1);
    return {
      riders: body.riders as Array<{ id: string; token: string; capacity: number }>,
      rest: { ...body.restaurants[0], lat: restRow!.lat, lng: restRow!.lng, zoneId: restRow!.zoneId } as {
        id: string;
        token: string;
        lat: number;
        lng: number;
        zoneId: string;
      },
      customers: body.customers as Array<{ id: string; token: string }>,
    };
  }

  it('A & B: strictly picks closest eligible rider regardless of actor creation order', async () => {
    const { riders: rs, rest, customers } = await spawnAt({ lat: 11.1, lng: 75.1 }, 3);
    // Created order r0, r1, r2 — place r2 closest (~30m), r0 middle (~300m), r1 farthest (~700m).
    await ping(app, rs[1]!, rest.lat + 0.0063, rest.lng);
    await ping(app, rs[0]!, rest.lat + 0.0027, rest.lng);
    await ping(app, rs[2]!, rest.lat + 0.0003, rest.lng);

    const oid = await makeReadyOrder(app, customers[0]!, rest, rest.lat + 0.005, rest.lng + 0.005);
    const d = await dispatchOrder(oid);
    expect(d.outcome).toBe('OFFERED');
    if (d.outcome === 'OFFERED') {
      expect(d.riderId).toBe(rs[2]!.id);
    }

    // Two-rider subset check (A): r0 closer than r1
    const { riders: r2, rest: rest2, customers: c2 } = await spawnAt({ lat: 11.3, lng: 75.3 }, 2);
    await ping(app, r2[0]!, rest2.lat + 0.0005, rest2.lng);
    await ping(app, r2[1]!, rest2.lat + 0.0025, rest2.lng);
    const oid2 = await makeReadyOrder(app, c2[0]!, rest2, rest2.lat + 0.004, rest2.lng + 0.004);
    const d2 = await dispatchOrder(oid2);
    expect(d2.outcome).toBe('OFFERED');
    if (d2.outcome === 'OFFERED') expect(d2.riderId).toBe(r2[0]!.id);
  });

  it('C & D: inside the same 150m bucket, closer rider with 1 free slot beats farther rider with 2 free slots (even with ENABLE_SURGE=true)', async () => {
    const { riders: rs, rest, customers } = await spawnAt({ lat: 11.5, lng: 75.5 }, 2, 2, 2);
    const [closer, farther] = rs;
    // closer = ~30m, farther = ~110m (BOTH inside old 150m bucket!)
    await ping(app, closer!, rest.lat + 0.0003, rest.lng);
    // Give closer 1 active order (1 free slot left) with compatible dropoff direction.
    const o1 = await makeReadyOrder(app, customers[0]!, rest, rest.lat + 0.005, rest.lng + 0.005);
    const d1 = await dispatchOrder(o1);
    expect(d1.outcome).toBe('OFFERED');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/riders/${closer!.id}/offers/${d1.outcome === 'OFFERED' ? d1.offerId : ''}/accept`,
          headers: { authorization: `Bearer ${closer!.token}` },
        })
      ).statusCode,
    ).toBe(200);

    // Bring farther online with 2 free slots at ~110m (same 150m bucket).
    await ping(app, closer!, rest.lat + 0.0003, rest.lng);
    await ping(app, farther!, rest.lat + 0.0010, rest.lng);

    const o2 = await makeReadyOrder(app, customers[1]!, rest, rest.lat + 0.0052, rest.lng + 0.0052);
    const d2 = await dispatchOrder(o2);
    expect(d2.outcome).toBe('OFFERED');
    if (d2.outcome === 'OFFERED') {
      expect(d2.riderId).toBe(closer!.id);
    }
  });

  it('E & F: skips offline closest rider and full-capacity closest rider', async () => {
    // E: Closest rider offline (stale heartbeat >60s)
    const { riders: rsE, rest: restE, customers: cE } = await spawnAt({ lat: 11.7, lng: 75.7 }, 2);
    await ping(app, rsE[0]!, restE.lat + 0.0002, restE.lng);
    await ping(app, rsE[1]!, restE.lat + 0.0020, restE.lng);
    await getRedis().zadd(RedisKeys.ridersHeartbeat, Date.now() - 120_000, rsE[0]!.id);
    const oidE = await makeReadyOrder(app, cE[0]!, restE, restE.lat + 0.004, restE.lng + 0.004);
    const dE = await dispatchOrder(oidE);
    expect(dE.outcome).toBe('OFFERED');
    if (dE.outcome === 'OFFERED') expect(dE.riderId).toBe(rsE[1]!.id);

    // F: Closest rider at full capacity (1/1)
    const { riders: rsF, rest: restF, customers: cF } = await spawnAt({ lat: 11.9, lng: 75.9 }, 2, 2, 1);
    await ping(app, rsF[0]!, restF.lat + 0.0002, restF.lng);
    await ping(app, rsF[1]!, restF.lat + 0.0020, restF.lng);
    const o1F = await makeReadyOrder(app, cF[0]!, restF, restF.lat + 0.004, restF.lng + 0.004);
    const d1F = await dispatchOrder(o1F);
    expect(d1F.outcome).toBe('OFFERED');
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rsF[0]!.id}/offers/${d1F.outcome === 'OFFERED' ? d1F.offerId : ''}/accept`,
      headers: { authorization: `Bearer ${rsF[0]!.token}` },
    });
    const o2F = await makeReadyOrder(app, cF[1]!, restF, restF.lat + 0.004, restF.lng + 0.004);
    const d2F = await dispatchOrder(o2F);
    expect(d2F.outcome).toBe('OFFERED');
    if (d2F.outcome === 'OFFERED') expect(d2F.riderId).toBe(rsF[1]!.id);
  });

  it('G: skips closer rider whose active order makes the proposed batch route incompatible', async () => {
    const { riders: rs, rest, customers } = await spawnAt({ lat: 12.1, lng: 75.1 }, 2, 2, 2);
    const [closer, farther] = rs;
    await ping(app, closer!, rest.lat + 0.0002, rest.lng);
    const o1 = await makeReadyOrder(app, customers[0]!, rest, rest.lat + 0.03, rest.lng + 0.03); // Far NE
    const d1 = await dispatchOrder(o1);
    expect(d1.outcome).toBe('OFFERED');
    await app.inject({
      method: 'POST',
      url: `/api/riders/${closer!.id}/offers/${d1.outcome === 'OFFERED' ? d1.offerId : ''}/accept`,
      headers: { authorization: `Bearer ${closer!.token}` },
    });
    await ping(app, closer!, rest.lat + 0.0002, rest.lng);
    await ping(app, farther!, rest.lat + 0.0010, rest.lng);
    const o2 = await makeReadyOrder(app, customers[1]!, rest, rest.lat - 0.03, rest.lng - 0.03); // Far SW (incompatible!)
    const d2 = await dispatchOrder(o2);
    expect(d2.outcome).toBe('OFFERED');
    if (d2.outcome === 'OFFERED') expect(d2.riderId).toBe(farther!.id);
  });

  it('H & I: surge enabled, surge disabled, and high-demand zone (multiplier 2.0) all strictly select nearest eligible rider', async () => {
    const { riders: rs, rest, customers } = await spawnAt({ lat: 12.3, lng: 75.3 }, 2, 1, 2);
    await ping(app, rs[0]!, rest.lat + 0.0003, rest.lng); // ~33m
    await ping(app, rs[1]!, rest.lat + 0.0011, rest.lng); // ~122m
    // Force high-demand zone cache (2.0x surge)
    await getRedis().hset(RedisKeys.surgeZone(rest.zoneId), 'surge_multiplier', '2.0');

    // Surge enabled
    process.env.ENABLE_SURGE = 'true';
    resetEnvCacheForTests();
    loadEnv();
    const o1 = await makeReadyOrder(app, customers[0]!, rest, rest.lat + 0.005, rest.lng);
    const d1 = await dispatchOrder(o1);
    expect(d1.outcome).toBe('OFFERED');
    if (d1.outcome === 'OFFERED') expect(d1.riderId).toBe(rs[0]!.id);
    const [ordRow] = await getDb().select().from(orders).where(eq(orders.id, o1)).limit(1);
    expect(ordRow!.surgeMultiplier).toBe(2.0);

    // Surge disabled
    process.env.ENABLE_SURGE = 'false';
    resetEnvCacheForTests();
    loadEnv();
    const o2 = await makeReadyOrder(app, customers[0]!, rest, rest.lat + 0.005, rest.lng);
    const d2 = await dispatchOrder(o2);
    expect(d2.outcome).toBe('OFFERED');
    if (d2.outcome === 'OFFERED') expect(d2.riderId).toBe(rs[0]!.id);
  });

  it('J & K: parallel dispatch & concurrent reservation gracefully fall through to next nearest eligible rider', async () => {
    const { riders: rs, rest, customers } = await spawnAt({ lat: 12.5, lng: 75.5 }, 3, 2, 1);
    await ping(app, rs[0]!, rest.lat + 0.0002, rest.lng);
    await ping(app, rs[1]!, rest.lat + 0.0008, rest.lng);
    await ping(app, rs[2]!, rest.lat + 0.0018, rest.lng);

    const o1 = await makeReadyOrder(app, customers[0]!, rest, rest.lat + 0.004, rest.lng);
    const o2 = await makeReadyOrder(app, customers[1]!, rest, rest.lat + 0.004, rest.lng);
    const [d1, d2] = await Promise.all([dispatchOrder(o1), dispatchOrder(o2)]);
    expect(d1.outcome).toBe('OFFERED');
    expect(d2.outcome).toBe('OFFERED');
    const chosen = [d1.outcome === 'OFFERED' ? d1.riderId : '', d2.outcome === 'OFFERED' ? d2.riderId : ''].sort();
    expect(chosen).toEqual([rs[0]!.id, rs[1]!.id].sort());

    const inv = await checkDispatchInvariants();
    expect(inv.doubleAssignments).toBe(0);
    expect(inv.capacityViolations).toBe(0);
    expect(inv.reservedCounterDrifts).toBe(0);
  });

  it('L: expired offer cascades to the next nearest eligible rider', async () => {
    const { riders: rs, rest, customers } = await spawnAt({ lat: 12.7, lng: 75.7 }, 3, 1, 2);
    await ping(app, rs[0]!, rest.lat + 0.0002, rest.lng); // closest
    await ping(app, rs[1]!, rest.lat + 0.0009, rest.lng); // 2nd closest
    await ping(app, rs[2]!, rest.lat + 0.0020, rest.lng); // farthest

    const oid = await makeReadyOrder(app, customers[0]!, rest, rest.lat + 0.004, rest.lng);
    const d1 = await dispatchOrder(oid);
    expect(d1.outcome).toBe('OFFERED');
    if (d1.outcome !== 'OFFERED') return;
    expect(d1.riderId).toBe(rs[0]!.id);

    // Backdate expiry and run expireOffer()
    await getDb()
      .update(dispatchOffers)
      .set({ expiresAt: new Date(Date.now() - 5000) })
      .where(eq(dispatchOffers.id, d1.offerId));
    await expireOffer(d1.offerId);

    const d2 = await dispatchOrder(oid);
    expect(d2.outcome).toBe('OFFERED');
    if (d2.outcome === 'OFFERED') {
      expect(d2.riderId).toBe(rs[1]!.id);
    }
    // Verify rs[0] reserved count was released cleanly
    const [r0Row] = await getDb().select().from(riders).where(eq(riders.id, rs[0]!.id)).limit(1);
    expect(r0Row!.reservedCount).toBe(0);
  });

  it('M: equal-distance candidates break ties deterministically', () => {
    const tied = [
      { riderId: 'rider-b', distanceKm: 0.25, freeSlots: 1 },
      { riderId: 'rider-a', distanceKm: 0.25, freeSlots: 1 },
      { riderId: 'rider-c', distanceKm: 0.25, freeSlots: 2 },
    ];
    // Surge enabled: equal distance prefers more free slots (rider-c), then riderId.
    expect(rankEligibleCandidates(tied, true).map((c) => c.riderId)).toEqual(['rider-c', 'rider-a', 'rider-b']);
    // Surge disabled: deterministic riderId order.
    expect(rankEligibleCandidates(tied, false).map((c) => c.riderId)).toEqual(['rider-a', 'rider-b', 'rider-c']);
    // Even 0.0001 km (0.1 m) difference strictly overrides freeSlots.
    const almostTied = [
      { riderId: 'rider-far-free', distanceKm: 0.2501, freeSlots: 5 },
      { riderId: 'rider-near-busy', distanceKm: 0.2500, freeSlots: 1 },
    ];
    expect(rankEligibleCandidates(almostTied, true).map((c) => c.riderId)).toEqual([
      'rider-near-busy',
      'rider-far-free',
    ]);
  });
});
