import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { orderEvents } from '../../src/db/schema.js';
import { closeDb, getDb, getPool } from '../../src/infra/db.js';
import { getDispatchQueue } from '../../src/infra/queue.js';
import { closeRedis, getRedis } from '../../src/infra/redis.js';
import { signWebhookPayload } from '../../src/modules/payments/signature.js';

const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';

describe('Remediation Verification — Atomic Rate-Limit Burst & SSE Replay Edge Cases', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let baseUrl: string;

  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.DATABASE_URL = TEST_DB;
    process.env.DATABASE_DIRECT_URL = TEST_DB;
    process.env.REDIS_URL = TEST_REDIS;
    process.env.JWT_SECRET = 'remediation-test-signing-secret-32chars!!';
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.ENABLE_RATE_LIMIT = 'true';
    process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
    process.env.LOG_LEVEL = 'silent';
    loadEnv();

    await getRedis().flushdb();
    await getPool().query(`
      TRUNCATE TABLE refund_events, refunds, complaint_evidence, support_messages, support_conversations,
        incident_events, incidents, notifications, order_reviews, favourite_restaurants, customer_addresses,
        menu_items, rider_sessions, payment_events, idempotency_keys, order_events, assignments,
        dispatch_offers, orders, batches, riders, restaurants, users CASCADE;
    `);
    await getDispatchQueue().start();
    app = await buildApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 3000}`;
  });

  afterAll(async () => {
    await app?.close();
    await getDispatchQueue().stop().catch(() => {});
    await closeRedis().catch(() => {});
    await closeDb().catch(() => {});
  });

  it('enforces exact atomic Redis limit (30 allowed, 10 x 429) on 40 concurrent login bursts', async () => {
    const reqs = Array.from({ length: 40 }, () =>
      fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'nobody@example.com', password: 'wrongpassword123' }),
      }),
    );
    const responses = await Promise.all(reqs);
    const statuses = responses.map((r) => r.status);
    const count429 = statuses.filter((s) => s === 429).length;
    const count401 = statuses.filter((s) => s === 401).length;
    expect(count401).toBe(30);
    expect(count429).toBe(10);

    const limited = responses.find((r) => r.status === 429)!;
    expect(limited.headers.get('retry-after')).toBeTruthy();
    expect(limited.headers.get('x-ratelimit-limit')).toBe('30');
    expect(limited.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(limited.headers.get('x-ratelimit-reset')).toBeTruthy();
  });

  it('handles invalid cursor, >50 replay cap, and terminal CANCELLED done frame cleanly', async () => {
    const actors = (await (await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ riders: 1, restaurants: 1, customers: 1, near: { lat: 21.1458, lng: 79.0882 }, rider_capacity: 2 }),
    })).json()) as {
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
    const rest = actors.restaurants[0]!;
    const cust = actors.customers[0]!;

    const order = (await (await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cust.token}`, 'idempotency-key': `rem-sse-${Date.now()}` },
      body: JSON.stringify({ restaurant_id: rest.id, total: 300, delivery: { lat: 21.15, lng: 79.09 } }),
    })).json()) as { id: string };

    // Capture initial durable cursor
    const ac0 = new AbortController();
    const s0 = await fetch(`${baseUrl}/api/orders/${order.id}/track`, {
      headers: { authorization: `Bearer ${cust.token}` },
      signal: ac0.signal,
    });
    const firstChunk = new TextDecoder().decode((await s0.body!.getReader().read()).value);
    const cursorId = firstChunk.match(/id:\s*(\d+)/)![1]!;
    ac0.abort();

    // Invalid cursor falls back cleanly to snapshot with zero replay
    const acInv = new AbortController();
    const sInv = await fetch(`${baseUrl}/api/orders/${order.id}/track`, {
      headers: { authorization: `Bearer ${cust.token}`, 'last-event-id': 'not-a-number' },
      signal: acInv.signal,
    });
    const invText = new TextDecoder().decode((await sInv.body!.getReader().read()).value);
    acInv.abort();
    expect(invText).not.toContain('event: replay');
    expect(invText).toContain('event: snapshot');

    // Insert 55 durable events (>50 replay cap) at version 1 to verify bounded replay of max 50
    const db = getDb();
    await db.insert(orderEvents).values(
      Array.from({ length: 55 }, (_, i) => ({
        orderId: order.id,
        eventType: `SYNTH_NOTE_${i + 1}`,
        fromStatus: 'PLACED',
        toStatus: 'PLACED',
        orderVersion: 1,
        actorRole: 'system',
        payloadJson: { seq: i + 1 },
      })),
    );

    const acCap = new AbortController();
    const sCap = await fetch(`${baseUrl}/api/orders/${order.id}/track`, {
      headers: { authorization: `Bearer ${cust.token}`, 'last-event-id': cursorId },
      signal: acCap.signal,
    });
    const rCap = sCap.body!.getReader();
    let capText = '';
    while (true) {
      const { value, done } = await rCap.read();
      if (done) break;
      capText += new TextDecoder().decode(value);
      if (capText.includes('event: snapshot')) break;
    }
    acCap.abort();
    const replayCount = (capText.match(/event: replay/g) ?? []).length;
    expect(replayCount).toBe(50);

    // Cancel order and confirm terminal snapshot + id-less done event
    const raw = Buffer.from(JSON.stringify({ id: `evt_rem_${Date.now()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 300 } }));
    await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhookPayload('whsec_aiopen_r2_test', raw.toString('utf8')).header },
      body: raw,
    });
    await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
      body: JSON.stringify({ status: 'CANCELLED' }),
    });

    const sTerm = await fetch(`${baseUrl}/api/orders/${order.id}/track`, {
      headers: { authorization: `Bearer ${cust.token}` },
    });
    const termText = await sTerm.text();
    expect(termText).toContain('event: snapshot');
    expect(termText).toContain('event: done');
    expect(termText).not.toMatch(/id:\s*\d+\nevent: done/);
  });
});
