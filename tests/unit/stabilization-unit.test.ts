import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { signAccessToken } from '../../src/modules/auth/jwt.js';
import { classifyGpsStatus, classifyRiderFreshness } from '../../src/modules/locations/service.js';
import { classifyDelayReason } from '../../src/modules/support/delayClassifier.js';
import { buildDeterministicAnswer } from '../../src/modules/support/groundingGuard.js';
import type { AuthoritativeSupportFacts } from '../../src/modules/support/tools.js';

function makeBaseFacts(overrides: Partial<AuthoritativeSupportFacts> = {}): AuthoritativeSupportFacts {
  return {
    order_id: '11111111-1111-4111-8111-111111111111',
    order_status: 'PICKED_UP',
    payment_status: 'SUCCEEDED',
    dispatch_status: 'ASSIGNED',
    total: 499,
    currency: 'INR',
    assigned_rider_id: '22222222-2222-4222-8222-222222222222',
    batch_id: null,
    rider_location: {
      lat: 28.6155,
      lng: 77.209,
      is_online: true,
      is_stale: false,
      gps_status: 'ONLINE',
      age_seconds: 5,
      source: 'valkey_live',
    },
    eta: {
      eta_seconds: 300,
      eta_status: 'ESTIMATED',
      distance_km: 1.5,
      method: 'haversine_road_factor',
      road_factor: 1.4,
      speed_kmh: 22,
    },
    delay_reason: {
      code: 'ON_TIME',
      severity: 'none',
      evidence: 'Order picked up 30s ago; within baseline SLA.',
      elapsed_seconds: 30,
      threshold_seconds: 600,
    },
    timeline_summary: [],
    ...overrides,
  };
}

describe('Stabilization Unit — Unified GPS Freshness, OpenAPI Contract & Auth Ordering', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.JWT_SECRET = 'stabilization-unit-secret-at-least-32-chars-long!';
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.ENABLE_RATE_LIMIT = 'false';
    process.env.GPS_STALE_SECONDS = '30';
    process.env.RIDER_OFFLINE_SECONDS = '60';
    process.env.LOG_LEVEL = 'silent';
    loadEnv();
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('distinguishes ONLINE (<=30s), STALE (31..60s), and OFFLINE (>60s) consistently', () => {
    expect(classifyGpsStatus(null, 30, 60)).toBe('OFFLINE');
    expect(classifyRiderFreshness(0)).toEqual({ gpsStatus: 'ONLINE', isOnline: true, isStale: false });
    expect(classifyRiderFreshness(30_000)).toEqual({ gpsStatus: 'ONLINE', isOnline: true, isStale: false });

    // Stale (>30s) must stay ONLINE until mandatory 60s offline threshold
    expect(classifyRiderFreshness(30_001)).toEqual({ gpsStatus: 'STALE', isOnline: true, isStale: true });
    expect(classifyRiderFreshness(45_000)).toEqual({ gpsStatus: 'STALE', isOnline: true, isStale: true });
    expect(classifyRiderFreshness(60_000)).toEqual({ gpsStatus: 'STALE', isOnline: true, isStale: true });

    // Offline strictly after 60s
    expect(classifyRiderFreshness(60_001)).toEqual({ gpsStatus: 'OFFLINE', isOnline: false, isStale: true });
    expect(classifyRiderFreshness(null)).toEqual({ gpsStatus: 'OFFLINE', isOnline: false, isStale: true });
  });

  it('does not misclassify STALE (31..60s) riders as RIDER_OFFLINE in delay classification or AI answer', () => {
    const now = new Date();
    const delayStaleOnline = classifyDelayReason({
      status: 'PICKED_UP',
      paymentStatus: 'SUCCEEDED',
      dispatchStatus: 'ASSIGNED',
      placedAt: new Date(now.getTime() - 120_000),
      acceptedAt: new Date(now.getTime() - 90_000),
      readyAt: new Date(now.getTime() - 60_000),
      pickedUpAt: new Date(now.getTime() - 30_000),
      deliveredAt: null,
      expectedPrepSec: 600,
      lastDispatchReason: 'ASSIGNED',
      expiredOfferCount: 0,
      hasActiveAssignment: true,
      riderHeartbeat: { isOnline: true, isStale: true, gpsStatus: 'STALE', ageSeconds: 45 },
      restaurantCoords: { lat: 28.6139, lng: 77.209 },
      dropoffCoords: { lat: 28.625, lng: 77.22 },
      now,
    });
    expect(delayStaleOnline.code).toBe('ON_TIME');

    const delayOffline = classifyDelayReason({
      status: 'PICKED_UP',
      paymentStatus: 'SUCCEEDED',
      dispatchStatus: 'ASSIGNED',
      placedAt: new Date(now.getTime() - 120_000),
      acceptedAt: new Date(now.getTime() - 90_000),
      readyAt: new Date(now.getTime() - 60_000),
      pickedUpAt: new Date(now.getTime() - 30_000),
      deliveredAt: null,
      expectedPrepSec: 600,
      lastDispatchReason: 'ASSIGNED',
      expiredOfferCount: 0,
      hasActiveAssignment: true,
      riderHeartbeat: { isOnline: false, isStale: true, gpsStatus: 'OFFLINE', ageSeconds: 65 },
      restaurantCoords: { lat: 28.6139, lng: 77.209 },
      dropoffCoords: { lat: 28.625, lng: 77.22 },
      now,
    });
    expect(delayOffline.code).toBe('RIDER_OFFLINE');

    const staleAns = buildDeterministicAnswer(
      'Where is my order?',
      makeBaseFacts({
        rider_location: {
          lat: 28.6155,
          lng: 77.209,
          is_online: true,
          is_stale: true,
          gps_status: 'STALE',
          age_seconds: 45,
          source: 'valkey_live',
        },
      }),
    );
    expect(staleAns.toLowerCase()).toContain('stale');
    expect(staleAns.toLowerCase()).not.toContain('fresh location update');
    expect(staleAns.toLowerCase()).not.toContain('offline/stale');

    const offlineAns = buildDeterministicAnswer(
      'Where is my order?',
      makeBaseFacts({
        rider_location: {
          lat: 28.6155,
          lng: 77.209,
          is_online: false,
          is_stale: true,
          gps_status: 'OFFLINE',
          age_seconds: 72,
          source: 'valkey_live',
        },
        eta: {
          eta_seconds: null,
          eta_status: 'RIDER_OFFLINE',
          distance_km: null,
          method: null,
          road_factor: null,
          speed_kmh: null,
        },
      }),
    );
    expect(offlineAns.toLowerCase()).toContain('offline');
  });

  it('publishes complete OpenAPI 3.1 contract: Idempotency-Key, items/total, SSE stream, shared errors, bodyless actions', async () => {
    const specRes = await app.inject({ method: 'GET', url: '/openapi.json' });
    expect(specRes.statusCode).toBe(200);
    const spec = specRes.json();

    // Shared error schemas & responses 400, 401, 403, 404, 409, 415, 422, 429
    expect(spec.components.schemas.ErrorResponse).toBeDefined();
    for (const code of ['400', '401', '403', '404', '409', '415', '422', '429']) {
      expect(spec.components.responses[code]).toBeDefined();
    }

    // POST /api/orders
    const createOrderOp = spec.paths['/api/orders'].post;
    const idempParam = (createOrderOp.parameters as Array<Record<string, unknown>>).find(
      (p) => p.in === 'header' && p.name === 'Idempotency-Key',
    );
    expect(idempParam).toBeDefined();
    expect(idempParam?.required).toBe(true);

    const orderBodyMedia = createOrderOp.requestBody.content['application/json'];
    expect(orderBodyMedia.schema.anyOf).toEqual([
      { required: ['restaurant_id', 'items'] },
      { required: ['restaurant_id', 'total'] },
    ]);
    expect(orderBodyMedia.schema.properties.delivery.required).toEqual(['lat', 'lng']);
    expect(orderBodyMedia.example).toBeDefined();
    expect(orderBodyMedia.examples.withItems).toBeDefined();
    expect(createOrderOp.responses['201']).toBeDefined();
    for (const code of ['400', '401', '403', '409', '415', '422', '429']) {
      expect(createOrderOp.responses[code]).toBeDefined();
    }

    // GET /api/orders/:id/track SSE contract
    const trackOp = spec.paths['/api/orders/{id}/track'].get;
    expect(trackOp.responses['200'].content['text/event-stream']).toBeDefined();
    expect(trackOp.responses['200'].content['application/json']).toBeUndefined();
    const trackDesc = `${trackOp.description} ${trackOp.responses['200'].description}`;
    expect(trackDesc).toContain('snapshot');
    expect(trackDesc).toContain('rider_offline');
    expect(trackDesc).toContain('ticket');

    // Historical assigned_rider_id on CANCELLED orders documented
    expect(spec.paths['/api/orders/{id}'].get.description).toContain('assigned_rider_id');

    // Bodyless POST accepted content types documented
    for (const p of [
      '/api/riders/{id}/offers/{offerId}/accept',
      '/api/riders/{id}/offers/{offerId}/decline',
      '/api/orders/{id}/track-ticket',
    ]) {
      const op = spec.paths[p].post;
      expect(op.requestBody.required).toBe(false);
      expect(op.requestBody.content['application/json']).toBeDefined();
      expect(op.requestBody.content['application/octet-stream'].schema.maxLength).toBe(0);
    }
  });

  it('authenticates protected routes BEFORE parameter/body schema validation (401 before 422)', async () => {
    const checks = [
      { method: 'GET' as const, url: '/api/orders/not-a-uuid' },
      { method: 'POST' as const, url: '/api/orders/not-a-uuid/status', payload: {} },
      { method: 'POST' as const, url: '/api/riders/not-a-uuid/location', payload: { lat: 999 } },
      { method: 'POST' as const, url: '/api/riders/not-a-uuid/offers/not-a-uuid/accept' },
      { method: 'POST' as const, url: '/api/orders/not-a-uuid/track-ticket' },
      { method: 'GET' as const, url: '/api/orders/not-a-uuid/track' },
      { method: 'GET' as const, url: '/api/notifications/stream' },
    ];
    for (const c of checks) {
      const res = await app.inject(c);
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('MISSING_TOKEN');
    }

    // With valid token, invalid UUID still returns 422 VALIDATION_ERROR cleanly
    const token = await signAccessToken({
      actorId: '00000000-0000-4000-8000-000000000001',
      role: 'customer',
    });
    const authedBadUuid = await app.inject({
      method: 'GET',
      url: '/api/orders/not-a-uuid',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(authedBadUuid.statusCode).toBe(422);
    expect(authedBadUuid.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('keeps JSON validation strict on JSON-required endpoints while fixing bodyless POSTs', async () => {
    const token = await signAccessToken({
      actorId: '00000000-0000-4000-8000-000000000001',
      role: 'customer',
    });

    // POST /api/orders must still reject 0-byte octet-stream with 415 UNSUPPORTED_MEDIA_TYPE
    const octetOrder = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${token}`,
        'idempotency-key': 'strict-json-check-1',
        'content-type': 'application/octet-stream',
      },
      payload: Buffer.alloc(0),
    });
    expect(octetOrder.statusCode).toBe(415);
    expect(octetOrder.json().error.code).toBe('UNSUPPORTED_MEDIA_TYPE');

    // POST /api/support/ask must still reject 0-byte octet-stream with 415 UNSUPPORTED_MEDIA_TYPE
    const octetSupport = await app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/octet-stream',
      },
      payload: Buffer.alloc(0),
    });
    expect(octetSupport.statusCode).toBe(415);

    // Bodyless POST with non-empty octet-stream MUST still fail with 415 UNSUPPORTED_MEDIA_TYPE
    const nonEmptyOctet = await app.inject({
      method: 'POST',
      url: '/api/riders/00000000-0000-4000-8000-000000000002/offers/00000000-0000-4000-8000-000000000003/accept',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/octet-stream',
      },
      payload: Buffer.from('binary-junk'),
    });
    expect(nonEmptyOctet.statusCode).toBe(415);
    expect(nonEmptyOctet.json().error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });
});
