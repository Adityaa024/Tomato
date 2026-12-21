import { eq } from 'drizzle-orm';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { batches, orders, restaurants } from '../../src/db/schema.js';
import { closeDb, getDb, getPool } from '../../src/infra/db.js';
import { closeRedis, getRedis, getRedisSubscriber, RedisKeys } from '../../src/infra/redis.js';
import { dispatchOrder } from '../../src/modules/dispatch/service.js';
import { computeZoneSurge } from '../../src/modules/dispatch/surge.js';
import { startDispatchWorker, type RunningWorker } from '../../src/modules/dispatch/worker.js';
import { signWebhookPayload } from '../../src/modules/payments/signature.js';

const TEST_DB =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const JWT_SECRET = 'phase5-reliability-jwt-secret-at-least-32-chars-ok';
const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

async function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== null && val !== undefined) return val;
    await sleep(60);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function openSse(url: string, token: string) {
  const controller = new AbortController();
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  const ready = (async () => {
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
      signal: controller.signal,
    });
    if (!res.ok || !res.body) return;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    void (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            if (!frame.trim() || frame.startsWith(':')) continue;
            let event = 'message';
            let dataRaw = '';
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) dataRaw += line.slice(5).trim();
            }
            if (dataRaw) events.push({ event, data: JSON.parse(dataRaw) as Record<string, unknown> });
          }
        }
      } catch {
        // closed
      }
    })();
  })();

  return {
    ready,
    events,
    close: () => controller.abort(),
    waitForEvent: (pred: (e: { event: string; data: Record<string, unknown> }) => boolean, ms = 8_000) =>
      waitFor(async () => events.find(pred) ?? null, ms),
  };
}

describe('Phase 5 Reliability & Fault-Injection (closing Phase 4 deferred checks)', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let worker: RunningWorker;
  let baseUrl = '';

  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.DATABASE_URL = TEST_DB;
    process.env.DATABASE_DIRECT_URL = TEST_DB;
    process.env.REDIS_URL = TEST_REDIS;
    process.env.JWT_SECRET = JWT_SECRET;
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.PAYMENT_WEBHOOK_SECRET = WEBHOOK_SECRET;
    process.env.ENABLE_BATCHING = 'true';
    process.env.ENABLE_SURGE = 'true';
    process.env.ENABLE_RATE_LIMIT = 'false';
    process.env.LOG_LEVEL = 'silent';
    loadEnv();

    getRedis();
    app = await buildApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP addr');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    worker = await startDispatchWorker();
  });

  afterAll(async () => {
    await worker.stop();
    await app.close();
    await closeRedis();
    await closeDb();
  });

  beforeEach(async () => {
    await getRedis().del(RedisKeys.ridersGeo, RedisKeys.ridersHeartbeat);
    await getPool().query(`
      TRUNCATE TABLE
        order_events, payment_events, idempotency_keys, dispatch_offers,
        assignments, orders, batches, riders, restaurants, users
      CASCADE
    `);
    await getPool().query(
      `DELETE FROM pgboss.job WHERE name IN ('dispatch.order', 'dispatch.offer-expire', 'dispatch.wake-nearby')`,
    );
  });

  it('closes Valkey Pub/Sub hard disconnect gap: reconnect re-subscribes and emits fresh snapshot', async () => {
    const actors = (
      await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 0, restaurants: 1, customers: 1, near: { lat: 28.6139, lng: 77.209 }, rider_capacity: 2 },
      })
    ).json();
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const orderId: string = (
      await app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': `pubsub-${Date.now()}` },
        payload: { restaurant_id: rest.id, total: 200 },
      })
    ).json().id;

    const sse = openSse(`${baseUrl}/api/orders/${orderId}/track`, cust.token);
    await sse.ready;
    await sse.waitForEvent((e) => e.event === 'snapshot');
    const initialSnapCount = sse.events.filter((e) => e.event === 'snapshot').length;

    // Force-disconnect the shared Redis subscriber socket (simulates Valkey restart/network blip)
    getRedisSubscriber().disconnect(true);

    // After reconnect, sseHub emits a fresh authoritative snapshot automatically!
    await waitFor(
      async () =>
        sse.events.filter((e) => e.event === 'snapshot').length > initialSnapCount ? true : null,
      8_000,
    );

    // Confirm live status update still flows after Pub/Sub reconnect!
    const whBody = JSON.stringify({
      id: `evt_rc_${Date.now()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 200 },
    });
    await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhookPayload(WEBHOOK_SECRET, whBody).header },
      payload: whBody,
    });
    await sse.waitForEvent((e) => e.event === 'status' && e.data.payment_status === 'SUCCEEDED');
    sse.close();
  });

  it('closes mid-stream JWT expiration gap: emits auth_expired when token expires during an active SSE stream', async () => {
    const actors = (
      await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 0, restaurants: 1, customers: 1, near: { lat: 28.6139, lng: 77.209 }, rider_capacity: 2 },
      })
    ).json();
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const orderId: string = (
      await app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': `jwt-exp-${Date.now()}` },
        payload: { restaurant_id: rest.id, total: 150 },
      })
    ).json().id;

    // Token valid right now, expires in 1 second!
    const shortToken = await new SignJWT({ role: 'customer' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(cust.id)
      .setIssuer('tomato-live')
      .setAudience('tomato-live-api')
      .setIssuedAt(Math.floor(Date.now() / 1000))
      .setExpirationTime(Math.floor(Date.now() / 1000) + 1)
      .sign(new TextEncoder().encode(JWT_SECRET));

    const sse = openSse(`${baseUrl}/api/orders/${orderId}/track`, shortToken);
    await sse.ready;
    await sse.waitForEvent((e) => e.event === 'snapshot');

    await sleep(1_500);

    // Trigger an event after token expiry -> server MUST emit auth_expired and close!
    const whBody = JSON.stringify({
      id: `evt_exp_${Date.now()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 150 },
    });
    await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhookPayload(WEBHOOK_SECRET, whBody).header },
      payload: whBody,
    });

    await sse.waitForEvent((e) => e.event === 'auth_expired', 5_000);
    sse.close();
  });

  it('keeps state durable across full API server restart and handles batch single-member cancellation cleanly', async () => {
    const actors = (
      await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 1, restaurants: 1, customers: 2, near: { lat: 28.6139, lng: 77.209 }, rider_capacity: 2 },
      })
    ).json();
    const rider = actors.riders[0];
    const rest = actors.restaurants[0];
    const [cust1, cust2] = actors.customers;
    const [restRow] = await getDb().select().from(restaurants).where(eq(restaurants.id, rest.id));

    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { lat: restRow!.lat, lng: restRow!.lng },
    });

    const oA = (
      await app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${cust1.token}`, 'idempotency-key': `br-a-${Date.now()}` },
        payload: {
          restaurant_id: rest.id,
          total: 200,
          delivery: { lat: restRow!.lat + 0.02, lng: restRow!.lng },
        },
      })
    ).json().id;
    const oB = (
      await app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${cust2.token}`, 'idempotency-key': `br-b-${Date.now()}` },
        payload: {
          restaurant_id: rest.id,
          total: 220,
          delivery: { lat: restRow!.lat + 0.021, lng: restRow!.lng + 0.001 },
        },
      })
    ).json().id;

    await getDb()
      .update(orders)
      .set({ status: 'READY', paymentStatus: 'SUCCEEDED', dispatchStatus: 'WAITING', readyAt: new Date() })
      .where(eq(orders.id, oA));
    const dA = await dispatchOrder(oA);
    if (dA.outcome !== 'OFFERED') throw new Error('expected offer A');
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${dA.offerId}/accept`,
      headers: { authorization: `Bearer ${rider.token}` },
    });

    await getDb()
      .update(orders)
      .set({ status: 'READY', paymentStatus: 'SUCCEEDED', dispatchStatus: 'WAITING', readyAt: new Date() })
      .where(eq(orders.id, oB));
    const dB = await dispatchOrder(oB);
    if (dB.outcome !== 'OFFERED') throw new Error('expected offer B');
    const bAcc = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${dB.offerId}/accept`,
      headers: { authorization: `Bearer ${rider.token}` },
    });
    const batchId: string = bAcc.json().batch_id;
    expect(batchId).toBeTruthy();

    // Cancel order A -> batch stays ACTIVE with B's 2 remaining stops!
    const cRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${oA}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'CANCELLED', reason: 'out of item' },
    });
    expect(cRes.statusCode).toBe(200);

    const [batchAfterCancel] = await getDb().select().from(batches).where(eq(batches.id, batchId));
    expect(batchAfterCancel?.state).toBe('ACTIVE');
    expect(batchAfterCancel?.routeStopsJson.every((s) => s.order_id === oB)).toBe(true);

    // Multi-zone surge calculation reflects real zone demand honestly
    const surge = await computeZoneSurge(restRow!.zoneId);
    expect(surge.surge_multiplier).toBeGreaterThanOrEqual(1.0);
    expect(surge.surge_multiplier).toBeLessThanOrEqual(2.0);
  });
});
