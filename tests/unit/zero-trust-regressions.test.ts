import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.js';
import { resolveRateLimitKey } from '../../src/infra/rateLimit.js';
import { verifyGroundedAnswer } from '../../src/modules/support/groundingGuard.js';
import { calculateEta } from '../../src/modules/tracking/eta.js';
import type { AuthoritativeSupportFacts } from '../../src/modules/support/tools.js';
import type { FastifyRequest } from 'fastify';

describe('Zero-trust audit regressions', () => {
  it('P1 #2: bucketed 150m surge tie-break comparator satisfies strict weak ordering (transitivity)', () => {
    const BUCKET_KM = 0.15;
    const cmp = (a: { distanceKm: number; freeSlots: number }, b: { distanceKm: number; freeSlots: number }) => {
      const ba = Math.floor(a.distanceKm / BUCKET_KM);
      const bb = Math.floor(b.distanceKm / BUCKET_KM);
      if (ba !== bb) return ba - bb;
      if (b.freeSlots !== a.freeSlots) return b.freeSlots - a.freeSlots;
      return a.distanceKm - b.distanceKm;
    };

    const items = [
      { id: 'A', distanceKm: 0.10, freeSlots: 1 },
      { id: 'B', distanceKm: 0.22, freeSlots: 2 },
      { id: 'C', distanceKm: 0.34, freeSlots: 3 },
      { id: 'D', distanceKm: 0.14, freeSlots: 2 },
    ];

    for (const x of items) {
      expect(cmp(x, x)).toBe(0);
      for (const y of items) {
        expect(Math.sign(cmp(x, y)) || 0).toBe(-Math.sign(cmp(y, x)) || 0);
        for (const z of items) {
          if (cmp(x, y) < 0 && cmp(y, z) < 0) {
            expect(cmp(x, z)).toBeLessThan(0);
          }
        }
      }
    }

    const sorted = [...items].sort(cmp).map((i) => i.id);
    // Bucket 0 (<0.15km): D (2 free) beats A (1 free); Bucket 1: B; Bucket 2: C
    expect(sorted).toEqual(['D', 'A', 'B', 'C']);
  });

  it('P2 #4: forged JWT with arbitrary sub falls back to IP rate-limit bucket', async () => {
    process.env.JWT_SECRET ??= 'unit-test-secret-minimum-32-characters-long';
    loadEnv();
    const forgedPayload = Buffer.from(JSON.stringify({ sub: 'random-attacker-sub-12345', role: 'customer' })).toString('base64url');
    const forgedHeader = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const forgedToken = `${forgedHeader}.${forgedPayload}.invalid_signature`;
    const fakeReq = {
      headers: { authorization: `Bearer ${forgedToken}` },
      ip: '203.0.113.9',
    } as unknown as FastifyRequest;

    const key = await resolveRateLimitKey(fakeReq);
    expect(key).toBe('ip:203.0.113.9');
  });

  it('P2 #8: grounding guard blocks READY hallucination, "in 10 minutes", "half an hour", and AIza/postgres secrets', () => {
    const baseFacts: AuthoritativeSupportFacts = {
      order_id: '00000000-0000-4000-8000-000000000001',
      order_status: 'PLACED',
      payment_status: 'PENDING',
      dispatch_status: 'NOT_STARTED',
      total: 499,
      currency: 'INR',
      assigned_rider_id: null,
      batch_id: null,
      rider_location: null,
      eta: {
        eta_seconds: null,
        eta_status: 'AWAITING_ACCEPTANCE',
        distance_km: null,
        method: null,
        road_factor: null,
        speed_kmh: null,
      },
      delay_reason: {
        code: 'PAYMENT_PENDING',
        severity: 'low',
        evidence: 'Payment pending',
        elapsed_seconds: 10,
        threshold_seconds: null,
      },
      timeline_summary: [],
    };

    expect(verifyGroundedAnswer('Good news, your order is ready for pickup!', baseFacts).grounded).toBe(false);
    expect(verifyGroundedAnswer('Your order is not yet ready for pickup.', baseFacts).grounded).toBe(true);
    expect(verifyGroundedAnswer('It will arrive in 10 minutes.', baseFacts).grounded).toBe(false);
    expect(verifyGroundedAnswer('It should take about half an hour.', baseFacts).grounded).toBe(false);
    expect(verifyGroundedAnswer('Key is AIzaSyFakeKey123456789012345678901234', baseFacts).grounded).toBe(false);
    expect(verifyGroundedAnswer('DB is postgres://user:pass@host/db', baseFacts).grounded).toBe(false);
  });

  it('P2 #9: multi-stop batch ETA chains travel distance through preceding batch stops', () => {
    process.env.JWT_SECRET ??= 'unit-test-secret-minimum-32-characters-long';
    loadEnv();
    const rider = { lat: 28.61, lng: 77.21, isOnline: true };
    const rest = { lat: 28.615, lng: 77.215 };
    const dropB = { lat: 28.62, lng: 77.22 };
    const dropAFirst = { lat: 28.63, lng: 77.23 };

    const directEta = calculateEta({
      status: 'PICKED_UP',
      restaurant: rest,
      dropoff: dropB,
      riderLocation: rider,
    });

    const batchedEta = calculateEta({
      status: 'PICKED_UP',
      restaurant: rest,
      dropoff: dropB,
      riderLocation: rider,
      targetOrderId: 'order-b',
      batchStops: [
        { type: 'DROPOFF', order_id: 'order-a', lat: dropAFirst.lat, lng: dropAFirst.lng },
        { type: 'DROPOFF', order_id: 'order-b', lat: dropB.lat, lng: dropB.lng },
      ],
    });

    expect(batchedEta.eta_seconds).not.toBeNull();
    expect(directEta.eta_seconds).not.toBeNull();
    expect(batchedEta.eta_seconds!).toBeGreaterThan(directEta.eta_seconds!);
    expect(batchedEta.distance_km!).toBeGreaterThan(directEta.distance_km!);
  });
});
