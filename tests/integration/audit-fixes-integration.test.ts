import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { batches, orders, refunds, riders } from '../../src/db/schema.js';
import { closeDb, getDb, getPool } from '../../src/infra/db.js';
import { getDispatchQueue } from '../../src/infra/queue.js';
import { closeRedis, getRedis } from '../../src/infra/redis.js';
import { signDemoAdminToken } from '../../src/modules/auth/jwt.js';
import { checkExtendedDispatchInvariants } from '../../src/modules/dispatch/service.js';
import { computeZoneSurge } from '../../src/modules/dispatch/surge.js';
import { startDispatchWorker, type RunningWorker } from '../../src/modules/dispatch/worker.js';
import { signWebhookPayload } from '../../src/modules/payments/signature.js';

const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

describe('Audit Fixes — Integration Regressions (D-01, D-02, D-03, D-15, D-16, D-18, D-19)', () => {
  let app: FastifyInstance;
  let worker: RunningWorker;

  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = TEST_DB;
    process.env.DATABASE_DIRECT_URL = TEST_DB;
    process.env.REDIS_URL = TEST_REDIS;
    process.env.JWT_SECRET = 'audit-fixes-test-secret-min-32-chars!!';
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.ENABLE_BATCHING = 'true';
    process.env.ENABLE_SURGE = 'true';
    process.env.ENABLE_RATE_LIMIT = 'false';
    process.env.PAYMENT_WEBHOOK_SECRET = WEBHOOK_SECRET;
    process.env.LLM_PROVIDER = 'none';
    process.env.LOG_LEVEL = 'silent';
    loadEnv();

    await getRedis().flushdb();
    await getPool().query(`
      TRUNCATE TABLE refund_events, refunds, complaint_evidence, support_messages, support_conversations,
        incident_events, incidents, notifications, order_reviews, favourite_restaurants, customer_addresses,
        menu_items, rider_sessions, payment_events, idempotency_keys, order_events, assignments,
        dispatch_offers, orders, batches, riders, restaurants, users CASCADE;
    `);
    await getPool().query(`DELETE FROM pgboss.job WHERE name IN ('dispatch.order', 'dispatch.offer-expire', 'dispatch.wake-nearby')`);

    app = await buildApp();
    await app.ready();
    worker = await startDispatchWorker();
  });

  afterAll(async () => {
    await worker?.stop();
    await app?.close();
    await closeRedis();
    await closeDb();
  });

  it('D-03 & D-16 & D-15: enforces customer/admin privacy, blocks demo_admin on notifications SSE, and verifies OpenAPI replay docs', async () => {
    const center = { lat: 28.6139, lng: 77.209 };
    const actorsRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 1, restaurants: 1, customers: 1, near: center, rider_capacity: 2 },
    });
    const actors = actorsRes.json() as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
    const cust = actors.customers[0]!;
    const rest = actors.restaurants[0]!;
    const rider = actors.riders[0]!;

    // Create & pay & accept & ready & assign order so rider IS assigned to the order.
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { lat: center.lat, lng: center.lng },
    });
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': `aud-priv-${randomUUID()}` },
      payload: { restaurant_id: rest.id, total: 500, delivery: { lat: center.lat + 0.01, lng: center.lng + 0.01 } },
    });
    const order = createRes.json() as { id: string };
    const raw = JSON.stringify({ id: `evt_aud_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 500 } });
    await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhookPayload(WEBHOOK_SECRET, raw).header },
      payload: raw,
    });
    await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'ACCEPTED' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });

    // Wait briefly for offer & accept
    let offerId: string | null = null;
    for (let i = 0; i < 40; i++) {
      const ofRes = await app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      const offers = (ofRes.json() as { offers: Array<{ offer_id: string }> }).offers;
      if (offers[0]) {
        offerId = offers[0].offer_id;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(offerId).toBeTruthy();
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${offerId}/accept`,
      headers: { authorization: `Bearer ${rider.token}` },
    });

    // D-03: Assigned rider & restaurant MUST get 403 on private support & refund endpoints!
    for (const actorToken of [rider.token, rest.token]) {
      const g = await app.inject({
        method: 'GET',
        url: `/api/support/conversations/${order.id}`,
        headers: { authorization: `Bearer ${actorToken}` },
      });
      expect(g.statusCode).toBe(403);
      const p = await app.inject({
        method: 'POST',
        url: `/api/support/conversations/${order.id}/messages`,
        headers: { authorization: `Bearer ${actorToken}` },
        payload: { message: 'Injected rider note' },
      });
      expect(p.statusCode).toBe(403);
      const rf = await app.inject({
        method: 'GET',
        url: `/api/refunds/orders/${order.id}`,
        headers: { authorization: `Bearer ${actorToken}` },
      });
      expect(rf.statusCode).toBe(403);
    }

    // Owning customer succeeds
    const custConv = await app.inject({
      method: 'GET',
      url: `/api/support/conversations/${order.id}`,
      headers: { authorization: `Bearer ${cust.token}` },
    });
    expect(custConv.statusCode).toBe(200);

    // D-02: Appeal rejected refund after second refund consumed balance -> 409 REFUND_EXCEEDS_BALANCE
    await getDb()
      .update(orders)
      .set({ status: 'DELIVERED', dispatchStatus: 'COMPLETED', deliveredAt: new Date() })
      .where(eq(orders.id, order.id));
    const [rejRef] = await getDb()
      .insert(refunds)
      .values({
        orderId: order.id,
        customerId: cust.id,
        idempotencyKey: `rej-${randomUUID()}`,
        complaintCategory: 'OTHER',
        amountMinor: 40000n,
        paymentAmountMinor: 50000n,
        status: 'REJECTED',
        policyDecision: 'REJECT',
        reason: 'TEST',
      })
      .returning();
    await getDb().insert(refunds).values({
      orderId: order.id,
      customerId: cust.id,
      idempotencyKey: `full-${randomUUID()}`,
      complaintCategory: 'MISSING_ITEM',
      amountMinor: 30000n,
      paymentAmountMinor: 50000n,
      status: 'APPROVED',
      policyDecision: 'AUTO_APPROVE',
      reason: 'TEST',
    });
    const appealRes = await app.inject({
      method: 'POST',
      url: `/api/refunds/${rejRef!.id}/appeal`,
      headers: { authorization: `Bearer ${cust.token}` },
      payload: { appeal_note: 'Please recheck my rejected claim' },
    });
    expect(appealRes.statusCode).toBe(409);
    expect(appealRes.json().error.code).toBe('REFUND_EXCEEDS_BALANCE');

    // D-16: demo_admin rejected on notifications stream
    const { token: demoToken } = await signDemoAdminToken();
    const notifRes = await app.inject({
      method: 'GET',
      url: '/api/notifications/stream',
      headers: { authorization: `Bearer ${demoToken}` },
    });
    expect(notifRes.statusCode).toBe(403);

    // D-15: OpenAPI tracks replay event and Demo Admin tag
    const oaRes = await app.inject({ method: 'GET', url: '/openapi.json' });
    const oa = oaRes.json() as {
      tags: Array<{ name: string }>;
      paths: Record<string, { get?: { responses?: { '200'?: { description?: string } } } }>;
    };
    expect(oa.tags.some((t) => t.name === 'Demo Admin')).toBe(true);
    expect(oa.paths['/api/orders/{id}/track']?.get?.responses?.['200']?.description).toContain('replay');
    expect(oa.paths['/api/restaurants/{id}/orders/stream']).toBeTruthy();

    // D-01: Empty synthetic ACTIVE batch MUST be flagged by stricter orphanActiveBatches check
    const [orphan] = await getDb()
      .insert(batches)
      .values({ riderId: rider.id, state: 'ACTIVE', routeStopsJson: [], detourRatio: 1.0 })
      .returning();
    const invBad = await checkExtendedDispatchInvariants();
    expect(invBad.orphanActiveBatches).toBeGreaterThanOrEqual(1);
    await getDb().delete(batches).where(eq(batches.id, orphan!.id));

    // D-19: Paused rider MUST be excluded from computeZoneSurge free_capacity_slots
    await getDb().update(riders).set({ acceptingOffers: false }).where(eq(riders.id, rider.id));
    const [restRow] = await getPool()
      .query(`SELECT zone_id FROM restaurants WHERE id = $1`, [rest.id])
      .then((r) => r.rows as Array<{ zone_id: string }>);
    const surgePaused = await computeZoneSurge(restRow!.zone_id);
    expect(surgePaused.free_capacity_slots).toBe(0);
    await getDb().update(riders).set({ acceptingOffers: true }).where(eq(riders.id, rider.id));

    // Silence unused import warning check
    expect(getDispatchQueue()).toBeTruthy();
  });
});
