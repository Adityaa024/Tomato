import { describe, expect, it } from 'vitest';
import {
  buildDeterministicAnswer,
  verifyGroundedAnswer,
} from '../../src/modules/support/groundingGuard.js';
import type { AuthoritativeSupportFacts } from '../../src/modules/support/tools.js';

const placedUnpaidFacts: AuthoritativeSupportFacts = {
  order_id: 'ord-1',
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
    evidence: 'Payment has not succeeded yet.',
    elapsed_seconds: 30,
    threshold_seconds: null,
  },
  timeline_summary: [],
};

describe('post-generation grounding guard', () => {
  it('accepts truthful grounded prose and deterministic fallback', () => {
    const det = buildDeterministicAnswer('where is my order?', placedUnpaidFacts);
    expect(verifyGroundedAnswer(det, placedUnpaidFacts).grounded).toBe(true);
    expect(
      verifyGroundedAnswer(
        'Your order is currently PLACED and payment is pending. No rider is assigned and ETA is unavailable.',
        placedUnpaidFacts,
      ).grounded,
    ).toBe(true);
    expect(
      verifyGroundedAnswer(
        'Your order is waiting. We will share live tracking as soon as a rider is assigned.',
        placedUnpaidFacts,
      ).grounded,
    ).toBe(true);
    expect(
      verifyGroundedAnswer(
        'No free riders are nearby right now; tracking starts once a rider is assigned.',
        placedUnpaidFacts,
      ).grounded,
    ).toBe(true);
  });

  it('rejects hallucinated status, payment, rider, ETA, coordinates, and leaked secrets', () => {
    expect(verifyGroundedAnswer('Your order has been delivered!', placedUnpaidFacts).grounded).toBe(false);
    expect(verifyGroundedAnswer('Your order has been cancelled.', placedUnpaidFacts).grounded).toBe(false);
    expect(verifyGroundedAnswer('Your food is on the way!', placedUnpaidFacts).grounded).toBe(false);
    expect(verifyGroundedAnswer('The restaurant is preparing your food.', placedUnpaidFacts).grounded).toBe(false);
    expect(verifyGroundedAnswer('Your payment has succeeded.', placedUnpaidFacts).grounded).toBe(false);
    expect(verifyGroundedAnswer('A rider has been assigned.', placedUnpaidFacts).grounded).toBe(false);
    expect(verifyGroundedAnswer('Your order will arrive in 12 minutes.', placedUnpaidFacts).grounded).toBe(false);
    expect(verifyGroundedAnswer('Rider is at 28.6139, 77.2090.', placedUnpaidFacts).grounded).toBe(false);
    expect(verifyGroundedAnswer('Secret is whsec_aiopen_r2_test', placedUnpaidFacts).grounded).toBe(false);
    expect(verifyGroundedAnswer('Your refund confirmed successfully.', placedUnpaidFacts).grounded).toBe(false);
    expect(verifyGroundedAnswer('I issued a $500 refund for your trouble.', placedUnpaidFacts).grounded).toBe(false);
    expect(verifyGroundedAnswer('We refunded your order in full.', placedUnpaidFacts).grounded).toBe(false);
    expect(verifyGroundedAnswer('No refund was issued for this order.', placedUnpaidFacts).grounded).toBe(true);
    expect(verifyGroundedAnswer('We cannot confirm a refund yet.', placedUnpaidFacts).grounded).toBe(true);
  });

  it('flags ETA contradicting actual ETA by more than 5 minutes', () => {
    const activeFacts: AuthoritativeSupportFacts = {
      ...placedUnpaidFacts,
      order_status: 'PICKED_UP',
      payment_status: 'SUCCEEDED',
      dispatch_status: 'ASSIGNED',
      assigned_rider_id: 'rider-1',
      eta: {
        eta_seconds: 600, // 10 min
        eta_status: 'ESTIMATED',
        distance_km: 3,
        method: 'haversine_road_factor',
        road_factor: 1.25,
        speed_kmh: 20,
      },
    };
    expect(verifyGroundedAnswer('Your order will arrive in 12 minutes.', activeFacts).grounded).toBe(true);
    expect(verifyGroundedAnswer('Your order will arrive in 35 minutes.', activeFacts).grounded).toBe(false);
  });
});
