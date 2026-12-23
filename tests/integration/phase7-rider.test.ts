import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { closeDb, getDb } from '../../src/infra/db.js';
import { closeRedis, getRedis } from '../../src/infra/redis.js';
import { startDispatchWorker, type RunningWorker } from '../../src/modules/dispatch/worker.js';
import { signWebhookPayload } from '../../src/modules/payments/signature.js';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import path from 'node:path';

const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

async function payOrder(app: FastifyInstance, orderId: string, amount: number) {
  const raw = JSON.stringify({
    id: `evt_p7_${randomUUID()}`,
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

async function waitForOffer(app: FastifyInstance, riderId: string, token: string, orderId: string, timeoutMs = 6000) {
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

describe('Phase 7 Integration — Rider Break Mode, Enriched Offers, Accuracy & History', () => {
  let app: FastifyInstance;
  let worker: RunningWorker;

  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.JWT_SECRET = 'phase7-integration-test-secret-minimum-32-chars';
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.ENABLE_RATE_LIMIT = 'false';
    process.env.PAYMENT_WEBHOOK_SECRET = WEBHOOK_SECRET;
    process.env.DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5432/tomato_live';
    process.env.REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
    loadEnv();

    await migrate(getDb(), { migrationsFolder: path.resolve(process.cwd(), 'src/db/migrations') });
    await getRedis().ping();
    app = await buildApp();
    await app.ready();
    worker = await startDispatchWorker();
  }, 30000);

  afterAll(async () => {
    await worker?.stop().catch(() => {});
    await app?.close().catch(() => {});
    await closeDb().catch(() => {});
    await closeRedis().catch(() => {});
  });

  it('enriches offers, enforces break mode (pause/resume wakes waiting), tracks accuracy_m, and isolates rider history', async () => {
    // Provision isolated zone in Bhopal (23.2599, 77.4126)
    const actorsRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 2, restaurants: 1, customers: 1, near: { lat: 23.2599, lng: 77.4126 }, rider_capacity: 2 },
    });
    expect(actorsRes.statusCode).toBe(200);
    const { riders: [r1, r2], restaurants: [rest], customers: [cust] } = actorsRes.json();

    // Record location with explicit accuracy_m for r1 only
    const ping1 = await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/location`,
      headers: { authorization: `Bearer ${r1.token}` },
      payload: { lat: 23.2602, lng: 77.4129, accuracy_m: 14, speed_mps: 3.5 },
    });
    expect(ping1.statusCode).toBe(200);

    // Pause r1 new offers (break mode)
    const pauseRes = await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/availability`,
      headers: { authorization: `Bearer ${r1.token}` },
      payload: { accepting_offers: false },
    });
    expect(pauseRes.statusCode).toBe(200);
    expect(pauseRes.json().accepting_offers).toBe(false);

    // Cross-rider availability update MUST fail 403
    const badPause = await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/availability`,
      headers: { authorization: `Bearer ${r2.token}` },
      payload: { accepting_offers: true },
    });
    expect(badPause.statusCode).toBe(403);

    // Summary reflects paused state + real GPS accuracy_m
    const sumPaused = await app.inject({
      method: 'GET',
      url: `/api/riders/${r1.id}/summary`,
      headers: { authorization: `Bearer ${r1.token}` },
    });
    expect(sumPaused.statusCode).toBe(200);
    expect(sumPaused.json().accepting_offers).toBe(false);
    expect(sumPaused.json().is_online).toBe(true);
    expect(sumPaused.json().accuracy_m).toBe(14);

    // Create, pay, accept, and mark READY order — paused r1 MUST NOT receive it!
    const ordRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': `p7-${randomUUID()}` },
      payload: {
        restaurant_id: rest.id,
        total: 420,
        note: 'Ring bell twice',
        delivery: { lat: 23.2705, lng: 77.4205, address: 'MP Nagar Zone 2' },
      },
    });
    expect(ordRes.statusCode).toBe(201);
    const orderId = ordRes.json().id;
    expect((await payOrder(app, orderId, 420)).statusCode).toBe(200);
    await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'ACCEPTED' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });

    const noOfferWhilePaused = await waitForOffer(app, r1.id, r1.token, orderId, 1800);
    expect(noOfferWhilePaused).toBeNull();

    // Resume r1 availability -> wakes waiting order & delivers enriched offer!
    const resumeRes = await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/availability`,
      headers: { authorization: `Bearer ${r1.token}` },
      payload: { accepting_offers: true },
    });
    expect(resumeRes.statusCode).toBe(200);
    expect(resumeRes.json().accepting_offers).toBe(true);
    expect(resumeRes.json().woken_orders).toBeGreaterThanOrEqual(1);

    const enrichedOffer = await waitForOffer(app, r1.id, r1.token, orderId, 6000);
    expect(enrichedOffer).not.toBeNull();
    expect(enrichedOffer!.offer_id).toBeTruthy();
    expect(enrichedOffer!.order_id).toBe(orderId);
    expect(enrichedOffer!.restaurant_name).toBeTruthy();
    expect(enrichedOffer!.pickup).toBeTruthy();
    expect((enrichedOffer!.dropoff as { address: string }).address).toBe('MP Nagar Zone 2');
    expect(enrichedOffer!.delivery_distance_km).toBeGreaterThan(0);
    expect(enrichedOffer!.estimated_duration_seconds).toBeGreaterThan(60);
    expect(enrichedOffer!.order_total).toBe(420);
    expect(enrichedOffer!.note).toBe('Ring bell twice');

    // Accept, pick up, pause again (verify active delivery continues!), deliver
    const accRes = await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/offers/${enrichedOffer!.offer_id}/accept`,
      headers: { authorization: `Bearer ${r1.token}` },
    });
    expect(accRes.statusCode).toBe(200);

    await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${r1.token}` },
      payload: { status: 'PICKED_UP' },
    });

    // Pausing during an active delivery must NOT prevent delivery completion!
    await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/availability`,
      headers: { authorization: `Bearer ${r1.token}` },
      payload: { accepting_offers: false },
    });
    const delRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${r1.token}` },
      payload: { status: 'DELIVERED' },
    });
    expect(delRes.statusCode).toBe(200);

    // Rider history returns completed order + real stats; cross-rider MUST 403!
    const histRes = await app.inject({
      method: 'GET',
      url: `/api/riders/${r1.id}/history?filter=delivered&search=MP%20Nagar`,
      headers: { authorization: `Bearer ${r1.token}` },
    });
    expect(histRes.statusCode).toBe(200);
    expect(histRes.json().stats.completed_count).toBe(1);
    expect(histRes.json().items).toHaveLength(1);
    expect(histRes.json().items[0].id).toBe(orderId);

    const crossHist = await app.inject({
      method: 'GET',
      url: `/api/riders/${r1.id}/history`,
      headers: { authorization: `Bearer ${r2.token}` },
    });
    expect(crossHist.statusCode).toBe(403);
  }, 30000);
});
