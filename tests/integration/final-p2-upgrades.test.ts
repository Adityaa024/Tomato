import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { closeDb, getPool } from '../../src/infra/db.js';
import { getDispatchQueue } from '../../src/infra/queue.js';
import { closeRedis, getRedis } from '../../src/infra/redis.js';
import { checkExtendedDispatchInvariants } from '../../src/modules/dispatch/service.js';
import { signWebhookPayload } from '../../src/modules/payments/signature.js';

const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';

describe('Final P2 Upgrades — Bounded Last-Event-ID SSE Replay & Historical Capacity Sweep', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let baseUrl: string;

  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.DATABASE_URL = TEST_DB;
    process.env.DATABASE_DIRECT_URL = TEST_DB;
    process.env.REDIS_URL = TEST_REDIS;
    process.env.JWT_SECRET = 'final-p2-test-signing-secret-32chars-ok!!';
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.ENABLE_RATE_LIMIT = 'false';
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

  it('replays missed durable events on valid Last-Event-ID, blocks cross-order cursors, and passes 17-check SQL audit', async () => {
    const actors = (await (await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ riders: 1, restaurants: 1, customers: 2, near: { lat: 21.1458, lng: 79.0882 }, rider_capacity: 2 }),
    })).json()) as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    const rest = actors.restaurants[0]!;
    const c1 = actors.customers[0]!;
    const c2 = actors.customers[1]!;

    // Create order 1 & order 2
    const o1 = (await (await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${c1.token}`, 'idempotency-key': `p2-o1-${Date.now()}` },
      body: JSON.stringify({ restaurant_id: rest.id, total: 200, delivery: { lat: 21.15, lng: 79.09 } }),
    })).json()) as { id: string };

    const o2 = (await (await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${c2.token}`, 'idempotency-key': `p2-o2-${Date.now()}` },
      body: JSON.stringify({ restaurant_id: rest.id, total: 210, delivery: { lat: 21.15, lng: 79.09 } }),
    })).json()) as { id: string };

    // Initial SSE connect on order 1 -> capture snapshot id: cursor
    const ac1 = new AbortController();
    const s1 = await fetch(`${baseUrl}/api/orders/${o1.id}/track`, {
      headers: { authorization: `Bearer ${c1.token}` },
      signal: ac1.signal,
    });
    const r1 = s1.body!.getReader();
    const firstChunk = new TextDecoder().decode((await r1.read()).value);
    const idMatch = firstChunk.match(/id:\s*(\d+)/);
    expect(idMatch).toBeTruthy();
    const cursorId = idMatch![1]!;
    ac1.abort();

    // Advance order 1 while disconnected: payment + ACCEPTED + READY
    const raw = Buffer.from(JSON.stringify({ id: `evt_p2_${Date.now()}`, type: 'payment.succeeded', data: { order_id: o1.id, amount: 200 } }));
    await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhookPayload('whsec_aiopen_r2_test', raw.toString('utf8')).header },
      body: raw,
    });
    await fetch(`${baseUrl}/api/orders/${o1.id}/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    await fetch(`${baseUrl}/api/orders/${o1.id}/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
      body: JSON.stringify({ status: 'READY' }),
    });

    // Reconnect WITH Last-Event-ID -> receives replay events + authoritative snapshot!
    const ac2 = new AbortController();
    const s2 = await fetch(`${baseUrl}/api/orders/${o1.id}/track`, {
      headers: { authorization: `Bearer ${c1.token}`, 'last-event-id': cursorId },
      signal: ac2.signal,
    });
    const r2 = s2.body!.getReader();
    let replayText = '';
    for (let i = 0; i < 6; i++) {
      const { value, done } = await r2.read();
      if (done) break;
      replayText += new TextDecoder().decode(value);
      if (replayText.includes('event: snapshot')) break;
    }
    ac2.abort();
    expect(replayText).toContain('event: replay');
    expect(replayText).toContain('STATUS_ACCEPTED');
    expect(replayText).toContain('STATUS_READY');
    expect(replayText).toContain('event: snapshot');

    // Cross-order cursor probe: customer 2 sends order 1's cursor on order 2 -> ZERO replay, only snapshot!
    const ac3 = new AbortController();
    const s3 = await fetch(`${baseUrl}/api/orders/${o2.id}/track`, {
      headers: { authorization: `Bearer ${c2.token}`, 'last-event-id': cursorId },
      signal: ac3.signal,
    });
    const r3 = s3.body!.getReader();
    const probeText = new TextDecoder().decode((await r3.read()).value);
    ac3.abort();
    expect(probeText).not.toContain('event: replay');
    expect(probeText).toContain('event: snapshot');
    expect(probeText).toContain(o2.id);

    // 17-check SQL invariant audit includes historicalCapacityIntervalViolations
    const inv = await checkExtendedDispatchInvariants();
    expect(Object.keys(inv)).toHaveLength(17);
    expect(inv.historicalCapacityIntervalViolations).toBe(0);
    expect(Object.values(inv).reduce((a, b) => a + b, 0)).toBe(0);
  });
});
