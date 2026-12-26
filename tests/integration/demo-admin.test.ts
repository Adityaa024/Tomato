import 'dotenv/config';
import path from 'node:path';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { closeDb, getDb } from '../../src/infra/db.js';
import { closeRedis } from '../../src/infra/redis.js';

describe('Explore Admin Demo — Read-Only Fail-Closed Security', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.JWT_SECRET = 'demo-admin-security-test-secret-min-32-chars';
    process.env.METRICS_TOKEN = 'demo-admin-metrics-secret-test';
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.ENABLE_RATE_LIMIT = 'false';
    loadEnv();
    await migrate(getDb(), { migrationsFolder: path.resolve(process.cwd(), 'src/db/migrations') });
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await closeRedis();
    await closeDb();
  });

  it('mints short-lived demo_admin token, serves sanitized read-only views, and strictly rejects all admin/mutating APIs (403)', async () => {
    const start = await app.inject({ method: 'POST', url: '/api/auth/demo-admin' });
    expect(start.statusCode).toBe(200);
    const body = start.json();
    expect(body.read_only).toBe(true);
    expect(body.expires_in_seconds).toBe(900);
    expect(body.user.role).toBe('demo_admin');
    expect(body.user.email).toBeNull();
    const token = body.token as string;
    const auth = { authorization: `Bearer ${token}` };

    // Verify /api/auth/me works safely without touching users table
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: auth });
    expect(me.statusCode).toBe(200);
    expect(me.json().role).toBe('demo_admin');

    // Allowed sanitized read-only routes
    for (const url of [
      '/api/demo-admin/snapshot',
      '/api/demo-admin/orders?limit=20',
      '/api/demo-admin/riders?limit=20',
      '/api/demo-admin/demand/heatmap',
      '/api/demo-admin/incidents?limit=20',
    ]) {
      const r = await app.inject({ method: 'GET', url, headers: auth });
      expect(r.statusCode, `${url} should return 200`).toBe(200);
      const txt = r.body;
      // Zero sensitive keys leaked
      expect(txt).not.toContain('password_hash');
      expect(txt).not.toContain('delivery_address');
      expect(txt).not.toContain('customer_id');
      expect(txt).not.toContain('reporter_user_id');
      expect(txt).not.toContain('whsec_aiopen_r2_test');
    }

    // Fail-closed: EVERY real admin & mutation endpoint MUST return 403!
    const fakeId = '00000000-0000-4000-8000-000000000001';
    const blocked: Array<{ method: 'GET' | 'POST'; url: string; payload?: unknown }> = [
      { method: 'GET', url: '/api/admin/ops/snapshot' },
      { method: 'GET', url: '/api/admin/riders' },
      { method: 'GET', url: '/api/admin/riders/analytics' },
      { method: 'GET', url: '/api/admin/ops/stream' },
      { method: 'POST', url: `/api/orders/${fakeId}/status`, payload: { status: 'CANCELLED' } },
      { method: 'POST', url: `/api/admin/orders/${fakeId}/reassign`, payload: {} },
      { method: 'POST', url: '/api/incidents', payload: { order_id: fakeId, category: 'ORDER_DELAYED', description: 'Blocked' } },
      { method: 'POST', url: `/api/incidents/${fakeId}/transition`, payload: { state: 'CLOSED' } },
      { method: 'POST', url: `/api/incidents/${fakeId}/reassign`, payload: {} },
      { method: 'POST', url: `/api/admin/incidents/${fakeId}/analyze`, payload: {} },
      { method: 'POST', url: '/api/notifications/ticket' },
    ];

    for (const b of blocked) {
      const r = await app.inject({
        method: b.method,
        url: b.url,
        headers: auth,
        ...(b.payload ? { payload: b.payload } : {}),
      });
      expect(r.statusCode, `${b.method} ${b.url} must be 403`).toBe(403);
    }

    // /metrics rejects demo token too (401/403)
    const m = await app.inject({ method: 'GET', url: '/metrics', headers: auth });
    expect([401, 403]).toContain(m.statusCode);
  });

  it('uses deterministic hex restaurant aliases for Eval kitchens instead of array index cycling', async () => {
    const actorsRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 0,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      },
    });
    expect(actorsRes.statusCode).toBe(200);
    const actors = actorsRes.json() as {
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
    const restId = actors.restaurants[0]!.id;
    const expectedShort = restId.slice(0, 6).toUpperCase();

    const orderRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${actors.customers[0]!.token}`,
        'idempotency-key': `demo-alias-${restId}`,
      },
      payload: {
        restaurant_id: restId,
        items: [{ name: 'Alias Check Bowl', qty: 1, price: 150 }],
        delivery_address: 'Test Rd, Bengaluru',
        delivery_lat: 12.972,
        delivery_lng: 77.595,
      },
    });
    expect(orderRes.statusCode).toBe(201);

    const start = await app.inject({ method: 'POST', url: '/api/auth/demo-admin' });
    const auth = { authorization: `Bearer ${start.json().token as string}` };

    const snap = await app.inject({ method: 'GET', url: '/api/demo-admin/snapshot', headers: auth });
    expect(snap.statusCode).toBe(200);
    const snapRest = (snap.json().restaurants as Array<{ id: string; name: string }>).find((r) => r.id === restId);
    expect(snapRest?.name).toBe(`Tomato Kitchen #${expectedShort}`);

    const ordList = await app.inject({ method: 'GET', url: '/api/demo-admin/orders?limit=20', headers: auth });
    expect(ordList.statusCode).toBe(200);
    const ordRow = (ordList.json().orders as Array<{ id: string; restaurant_name: string }>).find(
      (o) => o.id === orderRes.json().id,
    );
    expect(ordRow?.restaurant_name).toBe(`Kitchen #${expectedShort}`);
  });
});
