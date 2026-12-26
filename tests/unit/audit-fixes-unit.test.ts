import { describe, expect, it } from 'vitest';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { evaluateTwoOrderBatch } from '../../src/modules/dispatch/batching.js';
import { computeDispatchJobPriority, computeSurgeMultiplier } from '../../src/modules/dispatch/surge.js';
import { verifyGroundedAnswer } from '../../src/modules/support/groundingGuard.js';
import type { AuthoritativeSupportFacts } from '../../src/modules/support/tools.js';

resetEnvCacheForTests();
process.env.JWT_SECRET ??= 'unit-test-audit-fixes-secret-32chars!';
loadEnv();

function baseFacts(overrides: Partial<AuthoritativeSupportFacts> = {}): AuthoritativeSupportFacts {
  return {
    order_id: '11111111-1111-4111-8111-111111111111',
    order_status: 'DELIVERED',
    payment_status: 'SUCCEEDED',
    dispatch_status: 'COMPLETED',
    total: 500,
    currency: 'INR',
    assigned_rider_id: '22222222-2222-4222-8222-222222222222',
    batch_id: null,
    rider_location: null,
    eta: {
      eta_seconds: 0,
      eta_status: 'DELIVERED',
      distance_km: 0,
      method: 'haversine_road_factor',
      road_factor: 1.25,
      speed_kmh: 20,
    },
    delay_reason: {
      code: 'ON_TIME',
      severity: 'none',
      evidence: 'Delivered within expected SLA',
      elapsed_seconds: 600,
      threshold_seconds: 900,
    },
    timeline_summary: [],
    ...overrides,
  };
}

describe('Audit Fixes — Unit Regressions (D-04, D-17, B1/B2)', () => {
  it('D-04: groundingGuard accepts APPROVED/PROCESSING refund claim when refunds_summary contains it', () => {
    const res = verifyGroundedAnswer(
      'Your simulated refund has been approved and is being reviewed.',
      baseFacts({
        payment_status: 'SUCCEEDED',
        refunds_summary: [
          {
            refund_id: '33333333-3333-4333-8333-333333333333',
            status: 'APPROVED',
            amount: 200,
            complaint_category: 'MISSING_ITEM',
            policy_decision: 'AUTO_APPROVE',
            is_simulated: true,
          },
        ],
      }),
    );
    expect(res.grounded).toBe(true);
  });

  it('D-04: groundingGuard still rejects invented refund claim when only REJECTED/UNDER_REVIEW refunds exist', () => {
    const res = verifyGroundedAnswer(
      'Your refund has been issued to your account.',
      baseFacts({
        payment_status: 'SUCCEEDED',
        refunds_summary: [
          {
            refund_id: '33333333-3333-4333-8333-333333333333',
            status: 'REJECTED',
            amount: 200,
            complaint_category: 'OTHER',
            policy_decision: 'REJECT',
            is_simulated: true,
          },
        ],
      }),
    );
    expect(res.grounded).toBe(false);
  });

  it('D-17: evaluateTwoOrderBatch picks a feasible route honoring extra-delay SLA and dropoff buffer', () => {
    const res = evaluateTwoOrderBatch({
      riderPos: { lat: 28.6139, lng: 77.209 },
      existingOrder: {
        orderId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        status: 'READY',
        pickup: { lat: 28.6145, lng: 77.2095 },
        dropoff: { lat: 28.628, lng: 77.212 },
      },
      candidateOrder: {
        orderId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        status: 'READY',
        pickup: { lat: 28.615, lng: 77.21 },
        dropoff: { lat: 28.63, lng: 77.214 },
      },
    });
    expect(res.compatible).toBe(true);
    expect(res.batchedTotalKm).toBeLessThan(res.soloCombinedKm);
    expect(res.detourRatio).toBeLessThanOrEqual(1.35);
    expect(res.extraDelayForExistingSec).toBeLessThanOrEqual(600);
    // Pickup-before-dropoff precedence holds for both orders.
    const idx = (id: string, type: 'PICKUP' | 'DROPOFF') =>
      res.routeStops.findIndex((s) => s.order_id === id && s.type === type);
    expect(idx('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'PICKUP')).toBeLessThan(
      idx('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'DROPOFF'),
    );
    expect(idx('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'PICKUP')).toBeLessThan(
      idx('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'DROPOFF'),
    );
  });

  it('B2: surge multiplier & bounded waiting-time aging cap strictly at 2.0x / priority 15', () => {
    expect(computeSurgeMultiplier(0, 10).multiplier).toBe(1);
    expect(computeSurgeMultiplier(10, 2).multiplier).toBe(2);
    expect(
      computeDispatchJobPriority({
        basePriority: 10,
        surgeMultiplier: 2.0,
        waitSeconds: 300,
        enableSurge: true,
      }),
    ).toBe(15);
    expect(
      computeDispatchJobPriority({
        basePriority: 10,
        surgeMultiplier: 2.0,
        waitSeconds: 300,
        enableSurge: false,
      }),
    ).toBe(10);
  });
});
