import { beforeAll, describe, expect, it } from 'vitest';
import { resetEnvCacheForTests } from '../../src/config/env.js';
import { DISPATCH_PRIORITY } from '../../src/infra/queue.js';
import { evaluateTwoOrderBatch } from '../../src/modules/dispatch/batching.js';
import { rankEligibleCandidates } from '../../src/modules/dispatch/service.js';
import { computeDispatchJobPriority, computeSurgeMultiplier } from '../../src/modules/dispatch/surge.js';

beforeAll(() => {
  process.env.JWT_SECRET = 'unit-test-only-signing-secret-at-least-32-chars';
  resetEnvCacheForTests();
});

describe('Bounded starvation-free surge priority & aging (B2)', () => {
  it('computes bounded surge multiplier in [1.0, 2.0]', () => {
    expect(computeSurgeMultiplier(0, 10).multiplier).toBe(1);
    expect(computeSurgeMultiplier(2, 2).multiplier).toBe(1);
    expect(computeSurgeMultiplier(5, 1).multiplier).toBe(2);
    expect(computeSurgeMultiplier(100, 0).multiplier).toBe(2);
  });

  it('adds bounded surge boost and waiting-time aging without exceeding 15', () => {
    expect(
      computeDispatchJobPriority({ basePriority: DISPATCH_PRIORITY.FRESH, surgeMultiplier: 1.0, waitSeconds: 0 }),
    ).toBe(10);
    expect(
      computeDispatchJobPriority({ basePriority: DISPATCH_PRIORITY.FRESH, surgeMultiplier: 1.5, waitSeconds: 0 }),
    ).toBe(12);
    expect(
      computeDispatchJobPriority({ basePriority: DISPATCH_PRIORITY.FRESH, surgeMultiplier: 2.0, waitSeconds: 0 }),
    ).toBe(14);
    expect(
      computeDispatchJobPriority({ basePriority: DISPATCH_PRIORITY.FRESH, surgeMultiplier: 2.0, waitSeconds: 120 }),
    ).toBe(15);
    // Low-surge order waiting 60s ages up to match fresh surge order (prevents starvation)
    const agedNormal = computeDispatchJobPriority({
      basePriority: DISPATCH_PRIORITY.RETRY,
      surgeMultiplier: 1.0,
      waitSeconds: 60,
    });
    expect(agedNormal).toBe(5);
    expect(
      computeDispatchJobPriority({
        basePriority: DISPATCH_PRIORITY.RETRY,
        surgeMultiplier: 2.0,
        waitSeconds: 60,
        enableSurge: false,
      }),
    ).toBe(DISPATCH_PRIORITY.RETRY);
  });

  it('strictly preserves nearest-eligible-rider distance ordering even under surge', () => {
    const ordered = rankEligibleCandidates(
      [
        { riderId: 'far-idle', distanceKm: 1.01, freeSlots: 2 },
        { riderId: 'near-busy', distanceKm: 1.0, freeSlots: 1 },
        { riderId: 'near-idle', distanceKm: 1.0, freeSlots: 2 },
      ],
      true,
    );
    expect(ordered.map((r) => r.riderId)).toEqual(['near-idle', 'near-busy', 'far-idle']);
  });
});

describe('Route-aware 2-order batching matrix (B1)', () => {
  const restA = { lat: 28.6139, lng: 77.209 };

  it('accepts collinear same-pickup batch', () => {
    const res = evaluateTwoOrderBatch({
      riderPos: { lat: 28.614, lng: 77.2091 },
      existingOrder: {
        orderId: 'ord-a',
        status: 'READY',
        pickup: restA,
        dropoff: { lat: 28.625, lng: 77.22 },
      },
      candidateOrder: {
        orderId: 'ord-b',
        status: 'READY',
        pickup: restA,
        dropoff: { lat: 28.628, lng: 77.223 },
      },
    });
    expect(res.compatible).toBe(true);
    expect(res.routeStops).toHaveLength(4);
    expect(res.detourRatio).toBeLessThanOrEqual(1.35);
  });

  it('rejects pickups farther than BATCH_MAX_PICKUP_KM', () => {
    const res = evaluateTwoOrderBatch({
      riderPos: restA,
      existingOrder: {
        orderId: 'ord-a',
        status: 'READY',
        pickup: restA,
        dropoff: { lat: 28.625, lng: 77.22 },
      },
      candidateOrder: {
        orderId: 'ord-b',
        status: 'READY',
        pickup: { lat: 28.63, lng: 77.23 }, // >2 km away
        dropoff: { lat: 28.64, lng: 77.24 },
      },
    });
    expect(res.compatible).toBe(false);
    expect(res.reason).toContain('PICKUPS_TOO_FAR');
  });

  it('rejects opposite-direction dropoffs exceeding detour ratio', () => {
    const res = evaluateTwoOrderBatch({
      riderPos: restA,
      existingOrder: {
        orderId: 'ord-a',
        status: 'READY',
        pickup: restA,
        dropoff: { lat: 28.65, lng: 77.209 }, // far north
      },
      candidateOrder: {
        orderId: 'ord-b',
        status: 'READY',
        pickup: restA,
        dropoff: { lat: 28.57, lng: 77.209 }, // far south
      },
    });
    expect(res.compatible).toBe(false);
    expect(res.reason).toMatch(/DETOUR_TOO_HIGH|EXTRA_DELAY_TOO_HIGH/);
  });

  it('produces 3-stop sequence when existing order is already PICKED_UP', () => {
    const res = evaluateTwoOrderBatch({
      riderPos: { lat: 28.6145, lng: 77.2095 },
      existingOrder: {
        orderId: 'ord-a',
        status: 'PICKED_UP',
        pickup: restA,
        dropoff: { lat: 28.626, lng: 77.221 },
      },
      candidateOrder: {
        orderId: 'ord-b',
        status: 'READY',
        pickup: { lat: 28.6148, lng: 77.2098 },
        dropoff: { lat: 28.629, lng: 77.224 },
      },
    });
    expect(res.compatible).toBe(true);
    expect(res.routeStops).toHaveLength(3);
    const pB = res.routeStops.findIndex((s) => s.order_id === 'ord-b' && s.type === 'PICKUP');
    const dB = res.routeStops.findIndex((s) => s.order_id === 'ord-b' && s.type === 'DROPOFF');
    expect(pB).toBeGreaterThanOrEqual(0);
    expect(pB).toBeLessThan(dB);
  });
});
