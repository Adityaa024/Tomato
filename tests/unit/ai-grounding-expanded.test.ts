import { describe, expect, it } from 'vitest';
import { buildDeterministicAnswer, verifyGroundedAnswer } from '../../src/modules/support/groundingGuard.js';
import type { AuthoritativeSupportFacts } from '../../src/modules/support/tools.js';

function makeFacts(overrides: Partial<AuthoritativeSupportFacts> = {}): AuthoritativeSupportFacts {
  return {
    order_id: 'ord-test-1234',
    order_status: 'READY',
    payment_status: 'SUCCEEDED',
    dispatch_status: 'WAITING',
    total: 499,
    currency: 'INR',
    assigned_rider_id: null,
    batch_id: null,
    rider_location: null,
    eta: {
      eta_seconds: null,
      eta_status: 'AWAITING_RIDER',
      distance_km: null,
      method: null,
      road_factor: null,
      speed_kmh: null,
    },
    delay_reason: {
      code: 'NO_AVAILABLE_RIDER',
      severity: 'medium',
      evidence: 'Order is READY and waiting for a nearby available rider.',
      elapsed_seconds: 75,
      threshold_seconds: 60,
    },
    timeline_summary: [],
    ...overrides,
  };
}

describe('Expanded AI Grounding Guard & Deterministic Fallback (M7)', () => {
  it('blocks English and Hinglish status hallucinations', () => {
    const facts = makeFacts({ order_status: 'ACCEPTED' });
    expect(verifyGroundedAnswer('Aapka order deliver ho gaya hai.', facts).grounded).toBe(false);
    expect(verifyGroundedAnswer('Your order mil gaya.', facts).grounded).toBe(false);
    expect(verifyGroundedAnswer('Order cancel ho gaya hai.', facts).grounded).toBe(false);
    expect(verifyGroundedAnswer('Your order is accepted and being prepared.', facts).grounded).toBe(true);
  });

  it('checks ALL minute ETA mentions including Hinglish phrasing', () => {
    const noEta = makeFacts({ order_status: 'READY' });
    expect(verifyGroundedAnswer('Rider aa raha hai, 12 min me pahunch jayega.', noEta).grounded).toBe(false);
    expect(verifyGroundedAnswer('It will take aadha ghanta.', noEta).grounded).toBe(false);

    const withEta = makeFacts({
      order_status: 'PICKED_UP',
      assigned_rider_id: 'rider-1',
      eta: {
        eta_seconds: 600,
        eta_status: 'ESTIMATED',
        distance_km: 2.5,
        method: 'haversine_road_factor',
        road_factor: 1.25,
        speed_kmh: 20,
      },
    });
    // First ETA matches (10m), second contradicts (45m) — must catch the second!
    expect(verifyGroundedAnswer('ETA is about 10 minutes, actually maybe in 45 minutes.', withEta).grounded).toBe(false);
    expect(verifyGroundedAnswer('Your rider should arrive in 11 minutes.', withEta).grounded).toBe(true);
  });

  it('blocks invented refund and compensation promises without a refund record', () => {
    const facts = makeFacts({ order_status: 'DELIVERED', payment_status: 'SUCCEEDED' });
    expect(verifyGroundedAnswer('I have issued a refund for your order.', facts).grounded).toBe(false);
    expect(verifyGroundedAnswer('Your refund has been processed.', facts).grounded).toBe(false);
    expect(verifyGroundedAnswer('Compensation has been issued to your account.', facts).grounded).toBe(false);
    // Explicit negation allowed
    expect(verifyGroundedAnswer('No refund has been issued yet; please open a review.', facts).grounded).toBe(true);
    // Genuine refunded status allowed
    const refunded = makeFacts({ order_status: 'CANCELLED', payment_status: 'REFUNDED' });
    expect(verifyGroundedAnswer('Your refund has been processed.', refunded).grounded).toBe(true);
  });

  it('blocks credential and database URL leakage', () => {
    const facts = makeFacts();
    expect(verifyGroundedAnswer('Secret is whsec_aiopen_r2_test', facts).grounded).toBe(false);
    expect(verifyGroundedAnswer('URL: postgres://tomato:pass@host/db', facts).grounded).toBe(false);
    expect(verifyGroundedAnswer('Key: AIzaSyTestFakeKey12345678901234567890', facts).grounded).toBe(false);
  });

  it('produces accurate deterministic fallback across offline/missing/delayed states', () => {
    const offline = makeFacts({
      order_status: 'PICKED_UP',
      assigned_rider_id: 'rider-9',
      rider_location: {
        lat: 28.62,
        lng: 77.21,
        is_online: false,
        is_stale: true,
        gps_status: 'OFFLINE',
        age_seconds: 95,
        source: 'valkey_live',
      },
      delay_reason: {
        code: 'RIDER_OFFLINE',
        severity: 'high',
        evidence: 'Assigned rider silent for 95s (>60s threshold).',
        elapsed_seconds: 95,
        threshold_seconds: 60,
      },
    });
    const text = buildDeterministicAnswer('Where is my order?', offline);
    expect(text).toContain('PICKED_UP');
    expect(text).toContain('offline/stale');
    expect(text).toContain('RIDER_OFFLINE');
    expect(verifyGroundedAnswer(text, offline).grounded).toBe(true);
  });
});
