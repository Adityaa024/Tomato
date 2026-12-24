import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { dispatchOffers, orders, riderSessions } from '../../src/db/schema.js';
import { closeDb, getDb } from '../../src/infra/db.js';
import { closeRedis, getRedis } from '../../src/infra/redis.js';
import { signAccessToken } from '../../src/modules/auth/jwt.js';
import { csvCell, resolveDateRange } from '../../src/modules/dispatch/analytics.js';
import { startDispatchWorker, type RunningWorker } from '../../src/modules/dispatch/worker.js';
import { closeStaleRiderSessions, recordRiderSessionHeartbeat } from '../../src/modules/locations/sessions.js';
import { signWebhookPayload } from '../../src/modules/payments/signature.js';

const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

async function payOrder(app: FastifyInstance, orderId: string, amount: number) {
  const raw = JSON.stringify({
    id: `evt_p9_${randomUUID()}`,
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

async function waitForOffer(
  app: FastifyInstance,
  riderId: string,
  token: string,
  orderId: string,
  timeoutMs = 7000,
) {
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
    await new Promise((r) => setTimeout(r, 120));
  }
  return null;
}

describe('Phase 9 Integration — Performance Analytics, Sessions, Paginated History & Safe CSV Export', () => {
  let app: FastifyInstance;
  let worker: RunningWorker;
  let adminToken: string;

  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.JWT_SECRET = 'phase9-integration-test-secret-minimum-32-chars';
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

    adminToken = await signAccessToken({ actorId: randomUUID(), role: 'admin' });
  }, 30000);

  afterAll(async () => {
    await worker?.stop().catch(() => {});
    await app?.close().catch(() => {});
    await closeDb().catch(() => {});
    await closeRedis().catch(() => {});
  });

  it('neutralizes CSV formula injection and computes exact Asia/Kolkata midnight boundaries', () => {
    expect(csvCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(csvCell('+cmd|calc')).toBe("'+cmd|calc");
    expect(csvCell('-10+20')).toBe("'-10+20");
    expect(csvCell('@HYPERLINK("x")')).toBe('"\'@HYPERLINK(""x"")"');
    expect(csvCell('Safe Name, Block A')).toBe('"Safe Name, Block A"');

    const ist = resolveDateRange({ preset: 'custom', from: '2026-12-24', to: '2026-12-24', tz: 'Asia/Kolkata' });
    // 2026-12-24 00:00:00 IST === 2026-12-23 18:30:00 UTC
    expect(ist.startUtc.toISOString()).toBe('2026-12-23T18:30:00.000Z');
    expect(ist.endUtcExclusive.toISOString()).toBe('2026-12-24T18:30:00.000Z');
    expect(ist.days).toEqual(['2026-12-24']);

    expect(() => resolveDateRange({ preset: 'custom', from: '2026-12-25', to: '2026-12-20' })).toThrow();
    expect(() => resolveDateRange({ preset: 'custom', from: '2026-01-01', to: '2026-05-01' })).toThrow();
    expect(() => resolveDateRange({ preset: 'custom', from: '2026-13-40', to: '2026-13-41' })).toThrow();
  });

  it('handles zero-data rider, full lifecycle metrics, batched/declined/expired/cancelled/reassigned orders, sessions, pagination, auth & CSV export', async () => {
    const off = Math.random() * 0.7;
    const zone = { lat: Number((21.5 + off).toFixed(4)), lng: Number((78.5 + off).toFixed(4)) };

    const actRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 2, restaurants: 1, customers: 1, near: zone, rider_capacity: 2 },
    });
    const { riders: [rider1, rider2], restaurants: [rest], customers: [cust] } = actRes.json();

    // 1. New rider with zero deliveries -> null rates/averages (no divide-by-zero!)
    const zeroPerf = await app.inject({
      method: 'GET',
      url: `/api/riders/${rider1.id}/performance?preset=7d`,
      headers: { authorization: `Bearer ${rider1.token}` },
    });
    expect(zeroPerf.statusCode).toBe(200);
    expect(zeroPerf.json().metrics.completed_deliveries).toBe(0);
    expect(zeroPerf.json().metrics.acceptance_rate_pct).toBeNull();
    expect(zeroPerf.json().metrics.avg_pickup_seconds).toBeNull();
    expect(zeroPerf.json().metrics.avg_delivery_seconds).toBeNull();
    expect(zeroPerf.json().metrics.online_duration_seconds).toBe(0);

    // 2. Durable online session tracking: gap >60s closes old session at last_ping_at, no overlap!
    const t0 = Date.now() - 10 * 60_000;
    await recordRiderSessionHeartbeat({ riderId: rider1.id, pingTimeMs: t0 });
    await recordRiderSessionHeartbeat({ riderId: rider1.id, pingTimeMs: t0 + 30_000 });
    // Simulate a 5-minute outage / VM restart gap -> must NOT count the 5m gap!
    await recordRiderSessionHeartbeat({ riderId: rider1.id, pingTimeMs: t0 + 360_000 });
    await recordRiderSessionHeartbeat({ riderId: rider1.id, pingTimeMs: t0 + 420_000 });
    await closeStaleRiderSessions(60, 'RESTART_RECOVERY');

    const sessRows = await getDb()
      .select()
      .from(riderSessions)
      .where(eq(riderSessions.riderId, rider1.id));
    expect(sessRows.length).toBe(2);
    expect(sessRows.filter((s) => s.endedAt === null).length).toBe(0);

    // Bring rider1 online for live orders
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider1.id}/location`,
      headers: { authorization: `Bearer ${rider1.token}` },
      payload: { lat: zone.lat + 0.0003, lng: zone.lng + 0.0003, accuracy_m: 10 },
    });

    const createReady = async (note: string, price: number, dLat = 0.006, dLng = 0.006) => {
      const o = await app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': `p9-${randomUUID()}` },
        payload: {
          restaurant_id: rest.id,
          total: price,
          delivery: { lat: zone.lat + dLat, lng: zone.lng + dLng, address: note },
        },
      });
      await payOrder(app, o.json().id, price);
      await app.inject({ method: 'POST', url: `/api/orders/${o.json().id}/status`, headers: { authorization: `Bearer ${rest.token}` }, payload: { status: 'ACCEPTED' } });
      await app.inject({ method: 'POST', url: `/api/orders/${o.json().id}/status`, headers: { authorization: `Bearer ${rest.token}` }, payload: { status: 'READY' } });
      return o.json().id as string;
    };

    // Formula-injection string in order address check + 2 batched delivered orders
    const o1 = await createReady('=SUM(1,2) Malicious Addr', 280, 0.005, 0.005);
    const off1 = await waitForOffer(app, rider1.id, rider1.token, o1);
    await app.inject({ method: 'POST', url: `/api/riders/${rider1.id}/offers/${off1!.offer_id}/accept`, headers: { authorization: `Bearer ${rider1.token}` } });

    const o2 = await createReady('Batch Partner Block', 310, 0.007, 0.006);
    const off2 = await waitForOffer(app, rider1.id, rider1.token, o2);
    await app.inject({ method: 'POST', url: `/api/riders/${rider1.id}/offers/${off2!.offer_id}/accept`, headers: { authorization: `Bearer ${rider1.token}` } });

    await app.inject({ method: 'POST', url: `/api/orders/${o1}/status`, headers: { authorization: `Bearer ${rider1.token}` }, payload: { status: 'PICKED_UP' } });
    await app.inject({ method: 'POST', url: `/api/orders/${o1}/status`, headers: { authorization: `Bearer ${rider1.token}` }, payload: { status: 'DELIVERED' } });
    await app.inject({ method: 'POST', url: `/api/orders/${o2}/status`, headers: { authorization: `Bearer ${rider1.token}` }, payload: { status: 'PICKED_UP' } });
    await app.inject({ method: 'POST', url: `/api/orders/${o2}/status`, headers: { authorization: `Bearer ${rider1.token}` }, payload: { status: 'DELIVERED' } });

    // Declined offer on o3
    const o3 = await createReady('Decline Test', 200);
    const off3 = await waitForOffer(app, rider1.id, rider1.token, o3);
    await app.inject({ method: 'POST', url: `/api/riders/${rider1.id}/offers/${off3!.offer_id}/decline`, headers: { authorization: `Bearer ${rider1.token}` } });

    // Synthetic expired offer record on o3 for rider1 to verify analytics counts cleanly
    await getDb().insert(dispatchOffers).values({
      orderId: o3,
      riderId: rider1.id,
      state: 'EXPIRED',
      round: 2,
      attempt: 99,
      distanceKm: 0.4,
      score: 0.4,
      offeredAt: new Date(),
      expiresAt: new Date(Date.now() - 1000),
      respondedAt: new Date(),
    });

    // Cancelled order assigned to rider1 (o4)
    const o4 = await createReady('Cancel After Assign', 240);
    const off4 = await waitForOffer(app, rider1.id, rider1.token, o4);
    await app.inject({ method: 'POST', url: `/api/riders/${rider1.id}/offers/${off4!.offer_id}/accept`, headers: { authorization: `Bearer ${rider1.token}` } });
    await app.inject({ method: 'POST', url: `/api/orders/${o4}/status`, headers: { authorization: `Bearer ${rest.token}` }, payload: { status: 'CANCELLED', reason: 'Kitchen out of stock' } });

    // Verify rider performance matches underlying DB records!
    const perfRes = await app.inject({
      method: 'GET',
      url: `/api/riders/${rider1.id}/performance?preset=today&tz=Asia/Kolkata`,
      headers: { authorization: `Bearer ${rider1.token}` },
    });
    expect(perfRes.statusCode).toBe(200);
    const m = perfRes.json().metrics;
    expect(m.completed_deliveries).toBe(2);
    expect(m.batched_deliveries).toBe(2);
    expect(m.batch_utilization_pct).toBe(100);
    expect(m.accepted_offers).toBe(3); // o1, o2, o4
    expect(m.declined_offers).toBe(1); // o3 decline
    expect(m.expired_offers).toBe(1);  // o3 expired
    expect(m.acceptance_rate_pct).toBe(60); // 3 / (3 + 1 + 1) = 60%
    expect(m.order_cancelled_count).toBe(1);
    // Online duration should count ~30s + ~60s = ~90s (NOT the 5-minute outage gap!)
    expect(m.online_duration_seconds).toBeGreaterThanOrEqual(80);
    expect(m.online_duration_seconds).toBeLessThan(200);

    // Invalid date range returns 422
    const badRange = await app.inject({
      method: 'GET',
      url: `/api/riders/${rider1.id}/performance?preset=custom&from=2026-12-25&to=2026-12-20`,
      headers: { authorization: `Bearer ${rider1.token}` },
    });
    expect(badRange.statusCode).toBe(422);

    // Paginated rider history
    const histP1 = await app.inject({
      method: 'GET',
      url: `/api/riders/${rider1.id}/history?page=1&limit=2&preset=today`,
      headers: { authorization: `Bearer ${rider1.token}` },
    });
    expect(histP1.statusCode).toBe(200);
    expect(histP1.json().items.length).toBe(2);
    expect(histP1.json().pagination.total).toBe(3); // o1, o2, o4
    expect(histP1.json().pagination.has_more).toBe(true);
    expect(histP1.json().pagination.total_pages).toBe(2);

    // Cross-rider and non-admin 403 checks
    for (const url of [
      `/api/riders/${rider1.id}/performance?preset=7d`,
      `/api/riders/${rider1.id}/performance/export.csv?preset=7d`,
      `/api/riders/${rider1.id}/history/export.csv?preset=7d`,
    ]) {
      const r2Res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${rider2.token}` } });
      expect(r2Res.statusCode).toBe(403);
    }
    const custAdmin = await app.inject({
      method: 'GET',
      url: '/api/admin/riders/analytics?preset=7d',
      headers: { authorization: `Bearer ${cust.token}` },
    });
    expect(custAdmin.statusCode).toBe(403);

    // Admin analytics + search + CSV export
    const admRes = await app.inject({
      method: 'GET',
      url: `/api/admin/riders/analytics?preset=today&search=${rider1.id.slice(0, 8)}&page=1&limit=10`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(admRes.statusCode).toBe(200);
    expect(admRes.json().items.length).toBe(1);
    expect(admRes.json().items[0].completed_deliveries).toBe(2);
    expect(admRes.json().items[0].acceptance_rate_pct).toBe(60);

    const csvRes = await app.inject({
      method: 'GET',
      url: `/api/riders/${rider1.id}/history/export.csv?preset=today`,
      headers: { authorization: `Bearer ${rider1.token}` },
    });
    expect(csvRes.statusCode).toBe(200);
    expect(csvRes.headers['content-type']).toContain('text/csv');
    expect(csvRes.body).toContain('order_id,restaurant_name,status');
    // No customer email/token leaked in CSV!
    expect(csvRes.body).not.toContain(cust.token);
    expect(csvRes.body).not.toContain('Bearer');

    // Performance CSV export
    const pCsv = await app.inject({
      method: 'GET',
      url: `/api/riders/${rider1.id}/performance/export.csv?preset=today`,
      headers: { authorization: `Bearer ${rider1.token}` },
    });
    expect(pCsv.statusCode).toBe(200);
    expect(pCsv.body).toContain('completed_deliveries,online_seconds');
  }, 30000);
});
