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
});
