import { beforeAll, describe, expect, it } from 'vitest';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import {
  classifyDelayReason,
  computeBaselineDeliverySeconds,
} from '../../src/modules/support/delayClassifier.js';

describe('delay reason classifier', () => {
  const baseNow = new Date('2026-12-21T12:00:00Z');
  const restaurantCoords = { lat: 28.6139, lng: 77.209 };
  const dropoffCoords = { lat: 28.6339, lng: 77.209 }; // ~2.22 km

  const baseInput = {
    status: 'PLACED' as const,
    paymentStatus: 'PENDING' as const,
    dispatchStatus: 'NOT_STARTED' as const,
    placedAt: new Date('2026-12-21T11:55:00Z'),
    acceptedAt: null,
    readyAt: null,
    pickedUpAt: null,
    deliveredAt: null,
    expectedPrepSec: 900,
    lastDispatchReason: null,
    expiredOfferCount: 0,
    hasActiveAssignment: false,
    riderHeartbeat: null,
    restaurantCoords,
    dropoffCoords,
    now: baseNow,
  };

  beforeAll(() => {
    resetEnvCacheForTests();
    process.env.JWT_SECRET = 'delay-test-secret-must-be-at-least-32-chars-long-ok';
    loadEnv();
  });

  it('classifies PAYMENT_PENDING, ORDER_CANCELLED, and ON_TIME accurately', () => {
    expect(classifyDelayReason(baseInput).code).toBe('PAYMENT_PENDING');
    expect(classifyDelayReason({ ...baseInput, status: 'CANCELLED' }).code).toBe('ORDER_CANCELLED');
    expect(
      classifyDelayReason({
        ...baseInput,
        status: 'DELIVERED',
        paymentStatus: 'SUCCEEDED',
        pickedUpAt: new Date('2026-12-21T11:50:00Z'),
        deliveredAt: new Date('2026-12-21T11:59:00Z'),
      }).code,
    ).toBe('ON_TIME');
  });

  it('classifies RESTAURANT_DELAY when prep exceeds threshold', () => {
    const res = classifyDelayReason({
      ...baseInput,
      status: 'ACCEPTED',
      paymentStatus: 'SUCCEEDED',
      acceptedAt: new Date('2026-12-21T11:35:00Z'), // 25m > 15m
    });
    expect(res.code).toBe('RESTAURANT_DELAY');
    expect(res.severity).toBe('high');
  });

  it('classifies RIDER_ACCEPTANCE_TIMEOUT and NO_AVAILABLE_RIDER', () => {
    expect(
      classifyDelayReason({
        ...baseInput,
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        dispatchStatus: 'WAITING',
        readyAt: new Date('2026-12-21T11:58:00Z'),
        expiredOfferCount: 2,
      }).code,
    ).toBe('RIDER_ACCEPTANCE_TIMEOUT');

    expect(
      classifyDelayReason({
        ...baseInput,
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        dispatchStatus: 'WAITING',
        readyAt: new Date('2026-12-21T11:57:00Z'),
        lastDispatchReason: 'NO_AVAILABLE_RIDER',
      }).code,
    ).toBe('NO_AVAILABLE_RIDER');
  });

  it('prioritizes RIDER_OFFLINE and uses static baseline for DELIVERY_DELAY', () => {
    expect(
      classifyDelayReason({
        ...baseInput,
        status: 'PICKED_UP',
        paymentStatus: 'SUCCEEDED',
        dispatchStatus: 'ASSIGNED',
        pickedUpAt: new Date('2026-12-21T11:55:00Z'),
        hasActiveAssignment: true,
        riderHeartbeat: { isOnline: false, ageSeconds: 120 },
      }).code,
    ).toBe('RIDER_OFFLINE');

    const stationary = classifyDelayReason({
      ...baseInput,
      status: 'PICKED_UP',
      paymentStatus: 'SUCCEEDED',
      dispatchStatus: 'ASSIGNED',
      pickedUpAt: new Date('2026-12-21T11:55:00Z'),
      hasActiveAssignment: true,
      riderHeartbeat: { isOnline: true, ageSeconds: 4, stationarySeconds: 240 },
    });
    expect(stationary.code).toBe('DELIVERY_DELAY');
    expect(stationary.evidence).toMatch(/has not moved/i);

    const baseline = computeBaselineDeliverySeconds(restaurantCoords, dropoffCoords);
    expect(baseline).toBeGreaterThan(300);

    expect(
      classifyDelayReason({
        ...baseInput,
        status: 'PICKED_UP',
        paymentStatus: 'SUCCEEDED',
        dispatchStatus: 'ASSIGNED',
        pickedUpAt: new Date(baseNow.getTime() - (baseline + 400) * 1000),
        hasActiveAssignment: true,
        riderHeartbeat: { isOnline: true, ageSeconds: 5 },
      }).code,
    ).toBe('DELIVERY_DELAY');
  });

  it('returns UNKNOWN when critical timestamps are missing', () => {
    expect(
      classifyDelayReason({
        ...baseInput,
        status: 'ACCEPTED',
        paymentStatus: 'SUCCEEDED',
        acceptedAt: null,
      }).code,
    ).toBe('UNKNOWN');
  });
});
