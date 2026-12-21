import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { signAccessToken } from '../../src/modules/auth/jwt.js';

describe('API contract & Fastify foundation', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.JWT_SECRET = 'contract-test-secret-must-be-at-least-32-chars-long!!';
    process.env.ENABLE_EVAL_HOOKS = 'false';
    process.env.ENABLE_RATE_LIMIT = 'false';
    process.env.LOG_LEVEL = 'silent';
    loadEnv();
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('serves GET /health with X-Request-Id header', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('ok');
    expect(res.headers['x-request-id']).toBeTruthy();
  });

  it('serves OpenAPI specification at /openapi.json and UI at /docs', async () => {
    const specRes = await app.inject({ method: 'GET', url: '/openapi.json' });
    expect(specRes.statusCode).toBe(200);
    const spec = specRes.json();
    expect(spec.openapi).toMatch(/^3\./);
    expect(spec.paths['/api/orders']).toBeDefined();
    expect(spec.paths['/api/orders/{id}']).toBeDefined();
    expect(spec.paths['/api/orders/{id}/status']).toBeDefined();
    expect(spec.paths['/api/riders/{id}/location']).toBeDefined();
    expect(spec.paths['/api/riders/{id}/offers']).toBeDefined();
    expect(spec.paths['/api/riders/{id}/offers/{offerId}/accept']).toBeDefined();
    expect(spec.paths['/api/payments/webhook']).toBeDefined();
    expect(spec.paths['/api/orders/{id}/track']).toBeDefined();
    expect(spec.paths['/api/orders/{id}/track-ticket']).toBeDefined();
    expect(spec.paths['/api/support/ask']).toBeDefined();
    expect(spec.paths['/api/admin/ops/snapshot']).toBeDefined();
    expect(spec.paths['/metrics']).toBeDefined();

    const uiRes = await app.inject({ method: 'GET', url: '/docs/' });
    expect([200, 302]).toContain(uiRes.statusCode);
  });

  it('hides POST /api/eval/actors when ENABLE_EVAL_HOOKS=false', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 28.6139, lng: 77.209 },
        rider_capacity: 2,
      },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
    expect(res.json().error.request_id).toBeTruthy();
  });

  it('returns consistent 401 envelope when JWT is missing on protected routes', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { 'idempotency-key': 'k1' },
      payload: {
        restaurant_id: '00000000-0000-4000-8000-000000000001',
        total: 499,
      },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('MISSING_TOKEN');
  });

  it('returns 400 when Idempotency-Key header is missing on POST /api/orders', async () => {
    const token = await signAccessToken({
      actorId: '00000000-0000-4000-8000-000000000001',
      role: 'customer',
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        restaurant_id: '00000000-0000-4000-8000-000000000002',
        total: 499,
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('MISSING_IDEMPOTENCY_KEY');
  });

  it('rejects out-of-range Redis GEO coordinates (>85.05112878) with 422', async () => {
    const token = await signAccessToken({
      actorId: '00000000-0000-4000-8000-000000000001',
      role: 'customer',
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${token}`,
        'idempotency-key': 'coord-check',
      },
      payload: {
        restaurant_id: '00000000-0000-4000-8000-000000000002',
        total: 499,
        delivery: { lat: 89.5, lng: 77.2 },
      },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });
});
