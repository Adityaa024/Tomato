import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { orders, paymentEvents } from '../../src/db/schema.js';
import { closeDb, getDb, getPool } from '../../src/infra/db.js';
import { getDispatchQueue } from '../../src/infra/queue.js';
import { closeRedis, getRedis } from '../../src/infra/redis.js';
import { signWebhookPayload } from '../../src/modules/payments/signature.js';

const TEST_DB =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

describe('Phase 3 Integration — M6 Signed Payment Webhooks', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.DATABASE_URL = TEST_DB;
    process.env.DATABASE_DIRECT_URL = TEST_DB;
    process.env.REDIS_URL = TEST_REDIS;
    process.env.JWT_SECRET = 'phase3-payments-jwt-secret-at-least-32-chars-long!!';
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.PAYMENT_WEBHOOK_SECRET = WEBHOOK_SECRET;
    process.env.WEBHOOK_TOLERANCE_SECONDS = '300';
    process.env.LOG_LEVEL = 'silent';
    loadEnv();

    getRedis();
    await getDispatchQueue().start();
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await getDispatchQueue().stop();
    await closeRedis();
    await closeDb();
  });

  beforeEach(async () => {
    await getPool().query(`
      TRUNCATE TABLE
        order_events, payment_events, idempotency_keys, dispatch_offers,
        assignments, orders, batches, riders, restaurants, users
      CASCADE
    `);
  });

  async function createTestOrder(total = 499) {
    const actors = (
      await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: {
          riders: 0,
          restaurants: 1,
          customers: 1,
          near: { lat: 28.6139, lng: 77.209 },
          rider_capacity: 2,
        },
      })
    ).json();
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': `pay-${Date.now()}-${Math.random()}`,
      },
      payload: { restaurant_id: rest.id, total },
    });
    return { rest, cust, orderId: res.json().id as string, total };
  }

  async function sendRawWebhook(rawBody: string, signature?: string) {
    return app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        ...(signature !== undefined ? { 'x-signature': signature } : {}),
      },
      payload: rawBody,
    });
  }

  it('rejects forged, missing, stale, future, whitespace-altered, and malformed signatures', async () => {
    const { orderId } = await createTestOrder(499);
    const body = JSON.stringify({
      id: 'evt_sec_1',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 499 },
    });
    const nowSec = Math.floor(Date.now() / 1000);

    // Missing header
    expect((await sendRawWebhook(body)).statusCode).toBe(401);

    // Wrong secret
    const wrongSig = signWebhookPayload('whsec_wrong_secret', body, nowSec).header;
    expect((await sendRawWebhook(body, wrongSig)).statusCode).toBe(401);

    // Modified body (amount changed)
    const goodSig = signWebhookPayload(WEBHOOK_SECRET, body, nowSec).header;
    const modifiedBody = body.replace('499', '1');
    expect((await sendRawWebhook(modifiedBody, goodSig)).statusCode).toBe(401);

    // Whitespace-modified JSON body (proves raw bytes are signed, NOT reserialized JSON!)
    const spacedBody = `{ "id": "evt_sec_1", "type": "payment.succeeded", "data": { "order_id": "${orderId}", "amount": 499 } }`;
    expect((await sendRawWebhook(spacedBody, goodSig)).statusCode).toBe(401);

    // Malformed hex digest
    expect((await sendRawWebhook(body, `t=${nowSec},v1=${'z'.repeat(64)}`)).statusCode).toBe(401);

    // Stale replay (>300s old)
    const staleSig = signWebhookPayload(WEBHOOK_SECRET, body, nowSec - 301).header;
    expect((await sendRawWebhook(body, staleSig)).statusCode).toBe(401);

    // Future-dated replay (>300s ahead) — recompute now so prior requests crossing a second boundary cannot flake.
    const futureSig = signWebhookPayload(WEBHOOK_SECRET, body, Math.floor(Date.now() / 1000) + 305).header;
    expect((await sendRawWebhook(body, futureSig)).statusCode).toBe(401);

    // Order must remain UNPAID after all failed attempts
    const [ord] = await getDb().select().from(orders).where(eq(orders.id, orderId));
    expect(ord?.paymentStatus).toBe('PENDING');
  });

  it('validates event type, unknown order, underpayment, and overpayment', async () => {
    const { orderId } = await createTestOrder(499);

    const unsupported = JSON.stringify({
      id: 'evt_bad_type',
      type: 'charge.refunded',
      data: { order_id: orderId, amount: 499 },
    });
    expect(
      (await sendRawWebhook(unsupported, signWebhookPayload(WEBHOOK_SECRET, unsupported).header))
        .statusCode,
    ).toBe(422);

    const unknownOrder = JSON.stringify({
      id: 'evt_unknown_ord',
      type: 'payment.succeeded',
      data: { order_id: '00000000-0000-4000-8000-999999999999', amount: 499 },
    });
    expect(
      (await sendRawWebhook(unknownOrder, signWebhookPayload(WEBHOOK_SECRET, unknownOrder).header))
        .statusCode,
    ).toBe(404);

    const underpay = JSON.stringify({
      id: 'evt_under',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 498.99 },
    });
    const underRes = await sendRawWebhook(
      underpay,
      signWebhookPayload(WEBHOOK_SECRET, underpay).header,
    );
    expect(underRes.statusCode).toBe(422);
    expect(underRes.json().error.code).toBe('PAYMENT_AMOUNT_MISMATCH');

    // Replaying an already-rejected REJECTED_AMOUNT event must stay 422 (never misleading 200).
    const underReplayRes = await sendRawWebhook(
      underpay,
      signWebhookPayload(WEBHOOK_SECRET, underpay).header,
    );
    expect(underReplayRes.statusCode).toBe(422);
    expect(underReplayRes.json().error.code).toBe('PAYMENT_AMOUNT_MISMATCH');

    const overpay = JSON.stringify({
      id: 'evt_over',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 500 },
    });
    const overRes = await sendRawWebhook(
      overpay,
      signWebhookPayload(WEBHOOK_SECRET, overpay).header,
    );
    expect(overRes.statusCode).toBe(422);

    const [ord] = await getDb().select().from(orders).where(eq(orders.id, orderId));
    expect(ord?.paymentStatus).toBe('PENDING');

    // Audit rows persisted for rejected amounts
    const evs = await getDb().select().from(paymentEvents).where(eq(paymentEvents.orderId, orderId));
    expect(evs.filter((e) => e.status === 'REJECTED_AMOUNT')).toHaveLength(2);
  });

  it('processes valid payment idempotently, rejects conflicting event ID, handles 10x concurrent delivery & distinct dup events, and unlocks restaurant acceptance', async () => {
    const { rest, orderId } = await createTestOrder(499.5);

    // Before payment: restaurant acceptance MUST fail with 409 PAYMENT_REQUIRED
    const prePayAccept = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(prePayAccept.statusCode).toBe(409);
    expect(prePayAccept.json().error.code).toBe('PAYMENT_REQUIRED');

    // 10 concurrent identical signed deliveries -> 1 processed, 9 duplicates, zero errors
    const raw = JSON.stringify({
      id: 'evt_exact_1',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 499.5 },
    });
    const sig = signWebhookPayload(WEBHOOK_SECRET, raw).header;

    const parallel = await Promise.all(Array.from({ length: 10 }, () => sendRawWebhook(raw, sig)));
    expect(parallel.every((r) => r.statusCode === 200)).toBe(true);
    expect(parallel.filter((r) => r.json().duplicate === false)).toHaveLength(1);
    expect(parallel.filter((r) => r.json().duplicate === true)).toHaveLength(9);

    // Order stays PLACED until restaurant explicitly accepts!
    const [afterPay] = await getDb().select().from(orders).where(eq(orders.id, orderId));
    expect(afterPay?.paymentStatus).toBe('SUCCEEDED');
    expect(afterPay?.status).toBe('PLACED');

    // Conflicting payload reusing SAME event ID -> 409 WEBHOOK_EVENT_CONFLICT
    const conflictRaw = JSON.stringify({
      id: 'evt_exact_1',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 100 },
    });
    const conflictRes = await sendRawWebhook(
      conflictRaw,
      signWebhookPayload(WEBHOOK_SECRET, conflictRaw).header,
    );
    expect(conflictRes.statusCode).toBe(409);
    expect(conflictRes.json().error.code).toBe('WEBHOOK_EVENT_CONFLICT');

    // Distinct event ID for ALREADY-PAID order -> safely ignored (already_paid: true)
    const secondEvt = JSON.stringify({
      id: 'evt_exact_2',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 499.5 },
    });
    const secondRes = await sendRawWebhook(
      secondEvt,
      signWebhookPayload(WEBHOOK_SECRET, secondEvt).header,
    );
    expect(secondRes.statusCode).toBe(200);
    expect(secondRes.json().duplicate).toBe(true);
    expect(secondRes.json().already_paid).toBe(true);

    // Restaurant can now accept the paid order!
    const acceptRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(acceptRes.statusCode).toBe(200);
    expect(acceptRes.json().status).toBe('ACCEPTED');
  });

  it('never resurrects a cancelled order when payment.succeeded arrives late (marks REFUND_PENDING)', async () => {
    const { cust, orderId } = await createTestOrder(300);

    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${cust.token}` },
      payload: { status: 'CANCELLED', reason: 'changed mind' },
    });
    expect(cancelRes.statusCode).toBe(200);

    const raw = JSON.stringify({
      id: 'evt_after_cancel',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 300 },
    });
    const res = await sendRawWebhook(raw, signWebhookPayload(WEBHOOK_SECRET, raw).header);
    expect(res.statusCode).toBe(200);
    expect(res.json().order_status).toBe('CANCELLED');
    expect(res.json().payment_status).toBe('REFUND_PENDING');

    const [ord] = await getDb().select().from(orders).where(eq(orders.id, orderId));
    expect(ord?.status).toBe('CANCELLED');
    expect(ord?.paymentStatus).toBe('REFUND_PENDING');
  });

  it('ignores delayed payment.failed after payment.succeeded and returns authoritative order payment_status on duplicate replays', async () => {
    const { orderId } = await createTestOrder(350);

    // 1. Succeed payment first
    const succRaw = JSON.stringify({
      id: 'evt_succ_then_fail_1',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 350 },
    });
    const succRes = await sendRawWebhook(succRaw, signWebhookPayload(WEBHOOK_SECRET, succRaw).header);
    expect(succRes.statusCode).toBe(200);
    expect(succRes.json().payment_status).toBe('SUCCEEDED');

    // 2. Delayed payment.failed (distinct event_id) must NOT downgrade order payment_status
    const delayedFailRaw = JSON.stringify({
      id: 'evt_delayed_fail_1',
      type: 'payment.failed',
      data: { order_id: orderId, amount: 350 },
    });
    const failRes1 = await sendRawWebhook(
      delayedFailRaw,
      signWebhookPayload(WEBHOOK_SECRET, delayedFailRaw).header,
    );
    expect(failRes1.statusCode).toBe(200);
    expect(failRes1.json().duplicate).toBe(false);
    expect(failRes1.json().payment_status).toBe('SUCCEEDED');

    // 3. Replaying the same delayed payment.failed event_id must return authoritative SUCCEEDED (never IGNORED_STATE)
    const failRes2 = await sendRawWebhook(
      delayedFailRaw,
      signWebhookPayload(WEBHOOK_SECRET, delayedFailRaw).header,
    );
    expect(failRes2.statusCode).toBe(200);
    expect(failRes2.json().duplicate).toBe(true);
    expect(failRes2.json().payment_status).toBe('SUCCEEDED');

    // 4. Replaying a distinct duplicate payment.succeeded event_id must return authoritative SUCCEEDED (never DUPLICATE_ORDER_PAYMENT)
    const dupSuccRaw = JSON.stringify({
      id: 'evt_succ_dup_distinct_1',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 350 },
    });
    const dupSucc1 = await sendRawWebhook(
      dupSuccRaw,
      signWebhookPayload(WEBHOOK_SECRET, dupSuccRaw).header,
    );
    expect(dupSucc1.statusCode).toBe(200);
    expect(dupSucc1.json().duplicate).toBe(true);
    expect(dupSucc1.json().already_paid).toBe(true);
    expect(dupSucc1.json().payment_status).toBe('SUCCEEDED');

    const dupSucc2 = await sendRawWebhook(
      dupSuccRaw,
      signWebhookPayload(WEBHOOK_SECRET, dupSuccRaw).header,
    );
    expect(dupSucc2.statusCode).toBe(200);
    expect(dupSucc2.json().duplicate).toBe(true);
    expect(dupSucc2.json().payment_status).toBe('SUCCEEDED');

    // 5. DB state check: order remains SUCCEEDED; audit events retain IGNORED_STATE / DUPLICATE_ORDER_PAYMENT
    const [ord] = await getDb().select().from(orders).where(eq(orders.id, orderId));
    expect(ord?.paymentStatus).toBe('SUCCEEDED');
    const evs = await getDb().select().from(paymentEvents).where(eq(paymentEvents.orderId, orderId));
    expect(evs.find((e) => e.providerEventId === 'evt_delayed_fail_1')?.status).toBe('IGNORED_STATE');
    expect(evs.find((e) => e.providerEventId === 'evt_succ_dup_distinct_1')?.status).toBe('DUPLICATE_ORDER_PAYMENT');

    // 6. Verify fresh delayed payment.failed replay on an already-failed order that later recovered returns SUCCEEDED
    const { orderId: ord2Id } = await createTestOrder(180);
    const earlyFailRaw = JSON.stringify({
      id: 'evt_early_fail_recover',
      type: 'payment.failed',
      data: { order_id: ord2Id, amount: 180 },
    });
    const ef1 = await sendRawWebhook(earlyFailRaw, signWebhookPayload(WEBHOOK_SECRET, earlyFailRaw).header);
    expect(ef1.statusCode).toBe(200);
    expect(ef1.json().payment_status).toBe('FAILED');
    const recSuccRaw = JSON.stringify({
      id: 'evt_recover_succ',
      type: 'payment.succeeded',
      data: { order_id: ord2Id, amount: 180 },
    });
    const rs1 = await sendRawWebhook(recSuccRaw, signWebhookPayload(WEBHOOK_SECRET, recSuccRaw).header);
    expect(rs1.statusCode).toBe(200);
    expect(rs1.json().payment_status).toBe('SUCCEEDED');
    const efReplay = await sendRawWebhook(earlyFailRaw, signWebhookPayload(WEBHOOK_SECRET, earlyFailRaw).header);
    expect(efReplay.statusCode).toBe(200);
    expect(efReplay.json().duplicate).toBe(true);
    expect(efReplay.json().payment_status).toBe('SUCCEEDED');
  });
});
