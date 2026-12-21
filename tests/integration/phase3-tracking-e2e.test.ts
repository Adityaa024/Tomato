import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { riders } from '../../src/db/schema.js';
import { closeDb, getDb, getPool } from '../../src/infra/db.js';
import { closeRedis, getRedis, publishJson, RedisChannels, RedisKeys } from '../../src/infra/redis.js';
import { checkDispatchInvariants } from '../../src/modules/dispatch/service.js';
import { startDispatchWorker, type RunningWorker } from '../../src/modules/dispatch/worker.js';
import { getRedisServerTimeMs } from '../../src/modules/locations/service.js';
import { signWebhookPayload } from '../../src/modules/payments/signature.js';

const TEST_DB =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

interface SseMessage {
  id?: string;
  event: string;
  data: Record<string, unknown>;
}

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

function openSseClient(url: string, headers: Record<string, string>) {
  const controller = new AbortController();
  const events: SseMessage[] = [];
  let connectedHeaders: Headers | null = null;
  let status = 0;
  let closed = false;

  const readyPromise = (async () => {
    const res = await fetch(url, {
      headers: { accept: 'text/event-stream', ...headers },
      signal: controller.signal,
    });
    status = res.status;
    connectedHeaders = res.headers;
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
            let id: string | undefined;
            let dataRaw = '';
            for (const line of frame.split('\n')) {
              if (line.startsWith('id:')) id = line.slice(3).trim();
              else if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) dataRaw += line.slice(5).trim();
            }
            if (dataRaw) {
              events.push({ id, event, data: JSON.parse(dataRaw) as Record<string, unknown> });
            }
          }
        }
      } catch {
        // aborted on close
      } finally {
        closed = true;
      }
    })();
  })();

  return {
    ready: readyPromise,
    getStatus: () => status,
    getHeaders: () => connectedHeaders,
    events,
    isClosed: () => closed,
    close: () => controller.abort(),
    waitForEvent: (predicate: (e: SseMessage) => boolean, timeoutMs = 8_000) =>
      waitFor(async () => events.find(predicate) ?? null, timeoutMs),
  };
}

describe('Phase 3 Integration — M5 Live SSE Tracking & Full Zero-Fixture E2E Lifecycle', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let worker: RunningWorker;
  let baseUrl = '';

  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.DATABASE_URL = TEST_DB;
    process.env.DATABASE_DIRECT_URL = TEST_DB;
    process.env.REDIS_URL = TEST_REDIS;
    process.env.JWT_SECRET = 'phase3-tracking-jwt-secret-at-least-32-chars-long!!';
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.PAYMENT_WEBHOOK_SECRET = WEBHOOK_SECRET;
    process.env.RIDER_OFFLINE_SECONDS = '60';
    process.env.OFFER_TTL_SECONDS = '30';
    process.env.LOG_LEVEL = 'silent';
    loadEnv();

    getRedis();
    app = await buildApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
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

  it('runs complete 17-step zero-fixture HTTP lifecycle with dual SSE streams, live ETA, 60s offline detection, recovery, and terminal cleanup', async () => {
    // 1. Provision actors via official hook
    const actorsRes = await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        riders: 2,
        restaurants: 1,
        customers: 2,
        near: { lat: 28.6139, lng: 77.209 },
        rider_capacity: 2,
      }),
    });
    expect(actorsRes.status).toBe(200);
    const actors = (await actorsRes.json()) as {
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
    const [rider1, rider2] = actors.riders;
    const rest = actors.restaurants[0]!;
    const [cust1, cust2] = actors.customers;

    // 2. Start real rider GPS heartbeat near restaurant
    const ping1 = await fetch(`${baseUrl}/api/riders/${rider1!.id}/location`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${rider1!.token}`,
      },
      body: JSON.stringify({ lat: 28.6139, lng: 77.209 }),
    });
    expect(ping1.status).toBe(200);

    // 3. Create idempotent customer order
    const orderRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cust1!.token}`,
        'idempotency-key': `e2e-${Date.now()}`,
      },
      body: JSON.stringify({
        restaurant_id: rest.id,
        items: [{ name: 'Paneer Bowl', qty: 1, price: 499 }],
        delivery: { lat: 28.6339, lng: 77.209, address: 'Connaught Place' },
      }),
    });
    expect(orderRes.status).toBe(201);
    const order = (await orderRes.json()) as { id: string; status: string; total: number };
    expect(order.total).toBe(499);
    expect(order.status).toBe('PLACED');

    // Unauthorized & cross-user SSE rejections
    const noAuthSse = await fetch(`${baseUrl}/api/orders/${order.id}/track`);
    expect(noAuthSse.status).toBe(401);
    const wrongCustSse = await fetch(`${baseUrl}/api/orders/${order.id}/track`, {
      headers: { authorization: `Bearer ${cust2!.token}` },
    });
    expect(wrongCustSse.status).toBe(403);

    // 4. Reject restaurant acceptance BEFORE payment
    const unpaidAccept = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${rest.token}`,
      },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    expect(unpaidAccept.status).toBe(409);

    // 5. Generate & send valid signed mock payment webhook
    const whBody = JSON.stringify({
      id: `evt_e2e_${Date.now()}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 499 },
    });
    const whSig = signWebhookPayload(WEBHOOK_SECRET, whBody);
    const whRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-signature': whSig.header,
      },
      body: whBody,
    });
    expect(whRes.status).toBe(200);
    expect(((await whRes.json()) as { payment_status: string }).payment_status).toBe('SUCCEEDED');

    // 6. Restaurant accepts paid order
    const acceptRes = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${rest.token}`,
      },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    expect(acceptRes.status).toBe(200);

    // 7. Restaurant marks READY -> async dispatch worker runs
    const readyRes = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${rest.token}`,
      },
      body: JSON.stringify({ status: 'READY' }),
    });
    expect(readyRes.status).toBe(200);

    // 8. Rider polls GET /api/riders/:id/offers
    const offerObj = await waitFor(async () => {
      const r = await fetch(`${baseUrl}/api/riders/${rider1!.id}/offers`, {
        headers: { authorization: `Bearer ${rider1!.token}` },
      });
      const j = (await r.json()) as { offers: Array<{ offer_id: string; order_id: string }> };
      return j.offers.find((o) => o.order_id === order.id) ?? null;
    });

    // 9. Rider accepts offer
    const riderAcceptRes = await fetch(
      `${baseUrl}/api/riders/${rider1!.id}/offers/${offerObj.offer_id}/accept`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${rider1!.token}` },
      },
    );
    expect(riderAcceptRes.status).toBe(200);

    // 10. Single-use ticket check + TWO concurrent authorized SSE subscribers (Bearer + Ticket!)
    const ticketRes = await fetch(`${baseUrl}/api/orders/${order.id}/track-ticket`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cust1!.token}` },
    });
    expect(ticketRes.status).toBe(200);
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    const sse1 = openSseClient(`${baseUrl}/api/orders/${order.id}/track`, {
      authorization: `Bearer ${cust1!.token}`,
    });
    const sse2 = openSseClient(`${baseUrl}/api/orders/${order.id}/track?ticket=${ticket}`, {});
    await Promise.all([sse1.ready, sse2.ready]);

    expect(sse1.getStatus()).toBe(200);
    expect(sse1.getHeaders()?.get('content-type')).toContain('text/event-stream');
    expect(sse1.getHeaders()?.get('cache-control')).toContain('no-cache');
    expect(sse1.getHeaders()?.get('x-accel-buffering')).toBe('no');
    expect(sse2.getStatus()).toBe(200);

    // Reusing the SAME single-use ticket must be rejected with 401!
    const reusedTicket = await fetch(`${baseUrl}/api/orders/${order.id}/track?ticket=${ticket}`);
    expect(reusedTicket.status).toBe(401);

    // 11. Both clients receive initial authoritative snapshot with assigned rider & ETA
    const snap1 = await sse1.waitForEvent((e) => e.event === 'snapshot');
    const snap2 = await sse2.waitForEvent((e) => e.event === 'snapshot');
    expect(snap1.data.assigned_rider_id).toBe(rider1!.id);
    expect((snap1.data.eta as { eta_seconds: number }).eta_seconds).toBeGreaterThan(0);
    expect(snap2.data.status).toBe('READY');

    // Spoofed/unassigned rider2 location must NOT appear on order stream
    await publishJson(RedisChannels.order(order.id), {
      type: 'location',
      order_id: order.id,
      rider_id: rider2!.id,
      lat: 10.0,
      lng: 10.0,
      ts_ms: Date.now(),
    });

    // 12. Real rider1 moves -> live location & ETA arrive on both streams
    await fetch(`${baseUrl}/api/riders/${rider1!.id}/location`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${rider1!.token}`,
      },
      body: JSON.stringify({ lat: 28.6189, lng: 77.209 }),
    });
    const locEvt = await sse1.waitForEvent(
      (e) => e.event === 'location' && e.data.lat === 28.6189,
    );
    expect(locEvt.data.rider_id).toBe(rider1!.id);
    expect(sse1.events.some((e) => e.event === 'location' && e.data.rider_id === rider2!.id)).toBe(false);
    await sse2.waitForEvent((e) => e.event === 'location' && e.data.lat === 28.6189);
    await sse1.waitForEvent((e) => e.event === 'eta' && e.data.eta_status === 'ESTIMATED');

    // 13. Rider marks PICKED_UP -> live status update arrives
    const pickupRes = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${rider1!.token}`,
      },
      body: JSON.stringify({ status: 'PICKED_UP' }),
    });
    expect(pickupRes.status).toBe(200);
    await sse1.waitForEvent((e) => e.event === 'status' && e.data.status === 'PICKED_UP');

    // 14. Active 60s offline detection (NO rider ping required!)
    const nowMs = await getRedisServerTimeMs();
    await getRedis().zadd(RedisKeys.ridersHeartbeat, nowMs - 65_000, rider1!.id);
    const offlineEvt = await sse1.waitForEvent((e) => e.event === 'rider_offline', 5_000);
    expect(offlineEvt.data.is_stale).toBe(true);
    const offlineEta = await sse1.waitForEvent(
      (e) => e.event === 'eta' && e.data.eta_status === 'RIDER_OFFLINE',
      5_000,
    );
    expect(offlineEta.data.eta_seconds).toBeNull();

    // 15. Fresh ping restores live tracking and ETA!
    await fetch(`${baseUrl}/api/riders/${rider1!.id}/location`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${rider1!.token}`,
      },
      body: JSON.stringify({ lat: 28.6289, lng: 77.209 }),
    });
    await sse1.waitForEvent((e) => e.event === 'location' && e.data.lat === 28.6289 && e.data.is_stale === false);

    // 16. Rider marks DELIVERED -> terminal done event & clean stream close
    const deliverRes = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${rider1!.token}`,
      },
      body: JSON.stringify({ status: 'DELIVERED' }),
    });
    expect(deliverRes.status).toBe(200);
    await sse1.waitForEvent((e) => e.event === 'done' && e.data.status === 'DELIVERED');
    await sse2.waitForEvent((e) => e.event === 'done' && e.data.status === 'DELIVERED');

    // 17. Reconnect after terminal returns snapshot + done immediately; rider capacity is 0/0!
    const reconnect = openSseClient(`${baseUrl}/api/orders/${order.id}/track`, {
      authorization: `Bearer ${cust1!.token}`,
    });
    await reconnect.ready;
    const finalSnap = await reconnect.waitForEvent((e) => e.event === 'snapshot');
    expect(finalSnap.data.status).toBe('DELIVERED');
    expect(finalSnap.data.assigned_rider_id).toBeNull();
    await reconnect.waitForEvent((e) => e.event === 'done');

    const [freed] = await getDb().select().from(riders).where(eq(riders.id, rider1!.id));
    expect(freed?.activeCount).toBe(0);
    expect(freed?.reservedCount).toBe(0);

    expect(await checkDispatchInvariants()).toEqual({
      doubleAssignments: 0,
      capacityViolations: 0,
      duplicatePendingOffers: 0,
      reservedCounterDrifts: 0,
      activeCounterDrifts: 0,
    });

    sse1.close();
    sse2.close();
    reconnect.close();
  });
});
