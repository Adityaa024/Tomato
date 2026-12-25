import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { closeDb } from '../../src/infra/db.js';
import { closeRedis } from '../../src/infra/redis.js';

const TEST_DB =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const TEST_JWT_SECRET = 'integration-test-jwt-secret-must-be-at-least-32-bytes';
const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

function signWebhookHeader(rawBody: string, secret: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

describe('QA Regressions — BigInt serialization & empty Eval Kitchen filtering', () => {
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB;
    process.env.DATABASE_DIRECT_URL = TEST_DB;
    process.env.REDIS_URL = TEST_REDIS;
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.PAYMENT_WEBHOOK_SECRET = WEBHOOK_SECRET;
    resetEnvCacheForTests();
    loadEnv();
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
    await closeRedis();
    await closeDb();
  });

  it('serializes GET /api/support/conversations/:orderId and GET /api/refunds/orders/:orderId without BigInt 500 after a refund exists', async () => {
    const suffix = randomUUID().slice(0, 8);
    const actorsRes = await app!.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 28.6289, lng: 77.2191 },
        rider_capacity: 2,
      },
    });
    expect(actorsRes.statusCode).toBe(200);
    const actors = actorsRes.json() as {
      customers: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
    };
    const cust = actors.customers[0]!;
    const rest = actors.restaurants[0]!;

    // 1. Legacy Eval Kitchen must NOT clutter customer marketplace discovery or text search
    const discoverRes = await app!.inject({
      method: 'GET',
      url: `/api/marketplace/restaurants?near_lat=28.6289&near_lng=77.2191&q=kitchen`,
      headers: { authorization: `Bearer ${cust.token}` },
    });
    expect(discoverRes.statusCode).toBe(200);
    const found = (discoverRes.json() as { restaurants: Array<{ id: string; name: string }> }).restaurants;
    expect(found.some((r) => r.id === rest.id)).toBe(false);
    expect(found.some((r) => /^Eval Kitchen\b/i.test(r.name))).toBe(false);

    // 2. Create order + pay via signed webhook
    const orderRes = await app!.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': `qa-reg-${suffix}`,
      },
      payload: {
        restaurant_id: rest.id,
        total: 350,
        delivery: { lat: 28.632, lng: 77.222 },
      },
    });
    expect(orderRes.statusCode).toBe(201);
    const order = orderRes.json() as { id: string; total: number };

    const payBody = JSON.stringify({
      id: `evt_qa_reg_${suffix}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const payRes = await app!.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhookHeader(payBody, process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test'),
      },
      payload: payBody,
    });
    expect(payRes.statusCode).toBe(200);

    // 3. Request a mock refund (uses complaint_category)
    const rfRes = await app!.inject({
      method: 'POST',
      url: `/api/refunds/orders/${order.id}`,
      headers: {
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': `qa-rf-${suffix}`,
      },
      payload: {
        complaint_category: 'MISSING_ITEM',
        requested_amount: 100,
        reason: 'Missing side dish in QA regression test',
      },
    });
    expect([200, 201]).toContain(rfRes.statusCode);

    // 4. Both GET endpoints must return HTTP 200 valid JSON (no BigInt TypeError!)
    const getRfRes = await app!.inject({
      method: 'GET',
      url: `/api/refunds/orders/${order.id}`,
      headers: { authorization: `Bearer ${cust.token}` },
    });
    expect(getRfRes.statusCode).toBe(200);
    expect(getRfRes.json()).not.toHaveProperty('raw_reserved_minor');

    const getConvRes = await app!.inject({
      method: 'GET',
      url: `/api/support/conversations/${order.id}`,
      headers: { authorization: `Bearer ${cust.token}` },
    });
    expect(getConvRes.statusCode).toBe(200);
    expect(getConvRes.json().refunds).not.toHaveProperty('raw_reserved_minor');
  });
});
