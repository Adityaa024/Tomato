import { beforeAll, describe, expect, it } from 'vitest';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { evaluateTwoOrderBatch } from '../../src/modules/dispatch/batching.js';
import { computeSurgeMultiplier } from '../../src/modules/dispatch/surge.js';

describe('B2 surge & B3 route-aware two-order batching', () => {
  beforeAll(() => {
    resetEnvCacheForTests();
    process.env.JWT_SECRET = 'batch-unit-test-secret-at-least-32-chars-long-ok!';
    process.env.BATCH_MAX_PICKUP_KM = '0.5';
    process.env.BATCH_MAX_DETOUR_RATIO = '1.35';
    process.env.BATCH_MAX_EXTRA_DELAY_SECONDS = '600';
    loadEnv();
  });

  it('computes bounded surge multipliers from real demand/supply ratios', () => {
    expect(computeSurgeMultiplier(0, 10)).toEqual({ ratio: 0, multiplier: 1 });
    expect(computeSurgeMultiplier(5, 5)).toEqual({ ratio: 1, multiplier: 1 });
    expect(computeSurgeMultiplier(10, 5)).toEqual({ ratio: 2, multiplier: 1.25 });
    expect(computeSurgeMultiplier(100, 1).multiplier).toBe(2.0);
  });

  it('batches two compatible nearby orders with pickup-before-dropoff precedence', () => {
    const res = evaluateTwoOrderBatch({
      riderPos: { lat: 28.613, lng: 77.209 },
      existingOrder: {
        orderId: 'A',
        status: 'READY',
        pickup: { lat: 28.6139, lng: 77.209 },
        dropoff: { lat: 28.6339, lng: 77.209 },
      },
      candidateOrder: {
        orderId: 'B',
        status: 'READY',
        pickup: { lat: 28.6145, lng: 77.2092 }, // ~70m apart
        dropoff: { lat: 28.635, lng: 77.21 }, // same corridor!
      },
    });

    expect(res.compatible).toBe(true);
    expect(res.detourRatio).toBeLessThanOrEqual(1.35);
    expect(res.routeStops).toHaveLength(4);

    const pA = res.routeStops.findIndex((s) => s.order_id === 'A' && s.type === 'PICKUP');
    const dA = res.routeStops.findIndex((s) => s.order_id === 'A' && s.type === 'DROPOFF');
    const pB = res.routeStops.findIndex((s) => s.order_id === 'B' && s.type === 'PICKUP');
    const dB = res.routeStops.findIndex((s) => s.order_id === 'B' && s.type === 'DROPOFF');
    expect(pA).toBeLessThan(dA);
    expect(pB).toBeLessThan(dB);
  });

  it('rejects incompatible pickups (>0.5km) and opposite-direction dropoffs', () => {
    const farPickups = evaluateTwoOrderBatch({
      riderPos: { lat: 28.613, lng: 77.209 },
      existingOrder: {
        orderId: 'A',
        status: 'READY',
        pickup: { lat: 28.6139, lng: 77.209 },
        dropoff: { lat: 28.6339, lng: 77.209 },
      },
      candidateOrder: {
        orderId: 'B',
        status: 'READY',
        pickup: { lat: 28.63, lng: 77.209 }, // ~1.8km apart
        dropoff: { lat: 28.635, lng: 77.209 },
      },
    });
    expect(farPickups.compatible).toBe(false);
    expect(farPickups.reason).toMatch(/PICKUPS_TOO_FAR/);

    // Enforce tight detour on opposite directions
    process.env.BATCH_MAX_DETOUR_RATIO = '1.05';
    resetEnvCacheForTests();
    loadEnv();
    const opposite = evaluateTwoOrderBatch({
      riderPos: { lat: 28.6139, lng: 77.209 },
      existingOrder: {
        orderId: 'A',
        status: 'READY',
        pickup: { lat: 28.6139, lng: 77.209 },
        dropoff: { lat: 28.64, lng: 77.209 }, // north
      },
      candidateOrder: {
        orderId: 'B',
        status: 'READY',
        pickup: { lat: 28.614, lng: 77.209 },
        dropoff: { lat: 28.58, lng: 77.209 }, // opposite south
      },
    });
    expect(opposite.compatible).toBe(false);
    expect(opposite.reason).toMatch(/DETOUR_TOO_HIGH/);
  });

  it('handles PICKED_UP existing order with 3 remaining stops', () => {
    process.env.BATCH_MAX_DETOUR_RATIO = '1.35';
    resetEnvCacheForTests();
    loadEnv();
    const res = evaluateTwoOrderBatch({
      riderPos: { lat: 28.6139, lng: 77.209 },
      existingOrder: {
        orderId: 'A',
        status: 'PICKED_UP',
        pickup: { lat: 28.6139, lng: 77.209 },
        dropoff: { lat: 28.635, lng: 77.209 },
      },
      candidateOrder: {
        orderId: 'B',
        status: 'READY',
        pickup: { lat: 28.6142, lng: 77.209 },
        dropoff: { lat: 28.638, lng: 77.209 },
      },
    });
    expect(res.compatible).toBe(true);
    expect(res.routeStops).toHaveLength(3);
    const pB = res.routeStops.findIndex((s) => s.order_id === 'B' && s.type === 'PICKUP');
    const dB = res.routeStops.findIndex((s) => s.order_id === 'B' && s.type === 'DROPOFF');
    expect(pB).toBeLessThan(dB);
  });

  it('BUG-002: rejects opposite-direction pairs even when rider starts far away or legs are asymmetric', () => {
    process.env.BATCH_MAX_DETOUR_RATIO = '1.35';
    process.env.BATCH_MAX_EXTRA_DELAY_SECONDS = '600';
    resetEnvCacheForTests();
    loadEnv();

    // Case 1: Live-reproduced BUG-002-far — rider 3 km S of restaurant, A = 1 km N, B = 1 km S (180 deg opposite!)
    const farStartOpposite = evaluateTwoOrderBatch({
      riderPos: { lat: 23.2329, lng: 77.4126 }, // ~3 km S of restaurant
      existingOrder: {
        orderId: 'A',
        status: 'READY',
        pickup: { lat: 23.2599, lng: 77.4126 },
        dropoff: { lat: 23.2689, lng: 77.4126 }, // ~1 km N
      },
      candidateOrder: {
        orderId: 'B',
        status: 'READY',
        pickup: { lat: 23.2599, lng: 77.4126 },
        dropoff: { lat: 23.2509, lng: 77.4126 }, // ~1 km S
      },
    });
    expect(farStartOpposite.compatible).toBe(false);

    // Case 2: Live-reproduced PA-TA-017 — A = 2.24 km NE, B = 9.09 km SW (180 deg opposite!)
    const asymmetricOpposite = evaluateTwoOrderBatch({
      riderPos: { lat: 28.6139, lng: 77.209 },
      existingOrder: {
        orderId: 'A',
        status: 'READY',
        pickup: { lat: 28.6139, lng: 77.209 },
        dropoff: { lat: 28.628, lng: 77.225 }, // ~2.2 km NE
      },
      candidateOrder: {
        orderId: 'B',
        status: 'READY',
        pickup: { lat: 28.6139, lng: 77.209 },
        dropoff: { lat: 28.556, lng: 77.143 }, // ~9.1 km SW
      },
    });
    expect(asymmetricOpposite.compatible).toBe(false);

    // Case 3: Extreme asymmetry (0.7 km N vs 10 km S) — still opposite direction!
    const extremeAsymmetric = evaluateTwoOrderBatch({
      riderPos: { lat: 28.6139, lng: 77.209 },
      existingOrder: {
        orderId: 'A',
        status: 'READY',
        pickup: { lat: 28.6139, lng: 77.209 },
        dropoff: { lat: 28.6202, lng: 77.209 }, // ~0.7 km N
      },
      candidateOrder: {
        orderId: 'B',
        status: 'READY',
        pickup: { lat: 28.6139, lng: 77.209 },
        dropoff: { lat: 28.5239, lng: 77.209 }, // ~10.0 km S
      },
    });
    expect(extremeAsymmetric.compatible).toBe(false);
  });

  it('BUG-002: evaluates symmetric extra delay for candidate B and preserves same-route batching', () => {
    process.env.BATCH_MAX_DETOUR_RATIO = '1.35';
    process.env.BATCH_MAX_EXTRA_DELAY_SECONDS = '600';
    resetEnvCacheForTests();
    loadEnv();

    // Two same-corridor orders (both heading NE from same restaurant) remain compatible
    const sameRoute = evaluateTwoOrderBatch({
      riderPos: { lat: 26.82, lng: 80.9462 }, // ~3 km south approach
      existingOrder: {
        orderId: 'A',
        status: 'READY',
        pickup: { lat: 26.8467, lng: 80.9462 },
        dropoff: { lat: 26.8587, lng: 80.9472 }, // ~1.3 km N
      },
      candidateOrder: {
        orderId: 'B',
        status: 'READY',
        pickup: { lat: 26.8467, lng: 80.9462 },
        dropoff: { lat: 26.8617, lng: 80.9482 }, // ~1.7 km N (same corridor)
      },
    });
    expect(sameRoute.compatible).toBe(true);
    expect(sameRoute.extraDelayForCandidateSec).toBeLessThanOrEqual(600);
    expect(sameRoute.extraDelayForExistingSec).toBeLessThanOrEqual(600);
  });
});
