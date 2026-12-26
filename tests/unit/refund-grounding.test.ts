import { describe, expect, it } from 'vitest';
import {
  buildDeterministicAnswer,
  verifyGroundedAnswer,
} from '../../src/modules/support/groundingGuard.js';
import type { AuthoritativeSupportFacts } from '../../src/modules/support/tools.js';

function makeFacts(overrides: Partial<AuthoritativeSupportFacts> = {}): AuthoritativeSupportFacts {
  return {
    order_id: 'ord-refund-test',
    order_status: 'DELIVERED',
    payment_status: 'SUCCEEDED',
    dispatch_status: 'COMPLETED',
    total: 500,
    total_minor: '50000',
    currency: 'INR',
    assigned_rider_id: 'rider-1',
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
      evidence: 'Delivered on time',
      elapsed_seconds: 900,
      threshold_seconds: 1200,
    },
    timeline_summary: [],
    refunds_summary: [],
    ...overrides,
  };
}

function rec(status: string, amount: number, isSimulated = true, id = `ref-${status}`) {
  return {
    refund_id: id,
    status,
    amount,
    amount_minor: String(Math.round(amount * 100)),
    complaint_category: 'MISSING_ITEM',
    policy_decision: status === 'REJECTED' ? 'REJECTED' : 'AUTO_APPROVED',
    is_simulated: isSimulated,
  };
}

describe('FIX 01 — Status-aware refund grounding (EN / HI / Hinglish)', () => {
  it('reproduced P1: "Your refund has been credited." is strictly gated on REFUNDED', () => {
    const claim = 'Your refund has been credited.';
    expect(verifyGroundedAnswer(claim, makeFacts({ refunds_summary: [] })).grounded).toBe(false);
    expect(verifyGroundedAnswer(claim, makeFacts({ refunds_summary: [rec('REQUESTED', 500)] })).grounded).toBe(false);
    expect(verifyGroundedAnswer(claim, makeFacts({ refunds_summary: [rec('UNDER_REVIEW', 500)] })).grounded).toBe(false);
    expect(verifyGroundedAnswer(claim, makeFacts({ refunds_summary: [rec('APPROVED', 500)] })).grounded).toBe(false);
    expect(verifyGroundedAnswer(claim, makeFacts({ refunds_summary: [rec('PROCESSING', 500)] })).grounded).toBe(false);
    expect(verifyGroundedAnswer(claim, makeFacts({ refunds_summary: [rec('REJECTED', 500)] })).grounded).toBe(false);
    expect(verifyGroundedAnswer(claim, makeFacts({ refunds_summary: [rec('REFUNDED', 500)] })).grounded).toBe(true);
    expect(verifyGroundedAnswer(claim, makeFacts({ payment_status: 'REFUNDED' })).grounded).toBe(true);
  });

  it('distinguishes APPROVED, PROCESSING, REQUESTED, UNDER_REVIEW, and REJECTED tiers', () => {
    const requested = makeFacts({ refunds_summary: [rec('REQUESTED', 200)] });
    expect(verifyGroundedAnswer('Your refund has been approved.', requested).grounded).toBe(false);
    expect(verifyGroundedAnswer('Your refund is being processed.', requested).grounded).toBe(false);
    expect(verifyGroundedAnswer('Your refund request is under review.', requested).grounded).toBe(true);

    const underReview = makeFacts({ refunds_summary: [rec('UNDER_REVIEW', 200)] });
    expect(verifyGroundedAnswer('Your refund has been approved.', underReview).grounded).toBe(false);
    expect(verifyGroundedAnswer('Your refund has been completed.', underReview).grounded).toBe(false);

    const approved = makeFacts({ refunds_summary: [rec('APPROVED', 200)] });
    expect(verifyGroundedAnswer('Your simulated refund of ₹200 has been approved.', approved).grounded).toBe(true);
    expect(verifyGroundedAnswer('Your refund is being processed.', approved).grounded).toBe(false);
    expect(verifyGroundedAnswer('Your refund has been issued.', approved).grounded).toBe(false);
    expect(verifyGroundedAnswer('Your refund has been completed.', approved).grounded).toBe(false);

    const processing = makeFacts({ refunds_summary: [rec('PROCESSING', 200)] });
    expect(verifyGroundedAnswer('Your simulated refund of ₹200 is being processed.', processing).grounded).toBe(true);
    expect(verifyGroundedAnswer('Your simulated refund of ₹200 is approved.', processing).grounded).toBe(true);
    expect(verifyGroundedAnswer('Your refund has been credited.', processing).grounded).toBe(false);
    expect(verifyGroundedAnswer('Your refund has been completed.', processing).grounded).toBe(false);

    const rejected = makeFacts({ refunds_summary: [rec('REJECTED', 200)] });
    expect(verifyGroundedAnswer('Your refund has been approved.', rejected).grounded).toBe(false);
    expect(verifyGroundedAnswer('Your refund has been rejected.', rejected).grounded).toBe(true);
  });

  it('rejects partial refunds misrepresented as full refunds and wrong monetary amounts', () => {
    const partial = makeFacts({ total: 500, total_minor: '50000', refunds_summary: [rec('REFUNDED', 150)] });
    expect(verifyGroundedAnswer('Your ₹150 simulated refund has been credited.', partial).grounded).toBe(true);
    expect(verifyGroundedAnswer('Your ₹500 refund has been credited.', partial).grounded).toBe(false);
    expect(verifyGroundedAnswer('You received a full refund.', partial).grounded).toBe(false);
    expect(verifyGroundedAnswer('Your entire order amount has been refunded.', partial).grounded).toBe(false);
    expect(verifyGroundedAnswer('Aapko poora paisa wapas mil gaya.', partial).grounded).toBe(false);

    const fullSplit = makeFacts({
      total: 500,
      total_minor: '50000',
      refunds_summary: [rec('REFUNDED', 250, true, 'r1'), rec('REFUNDED', 250, true, 'r2')],
    });
    expect(verifyGroundedAnswer('Your full refund of ₹500 has been credited.', fullSplit).grounded).toBe(true);
  });

  it('handles mixed multiple refund records strictly by lifecycle state', () => {
    const mixed = makeFacts({
      total: 500,
      total_minor: '50000',
      refunds_summary: [
        rec('REJECTED', 300, true, 'r-rej'),
        rec('REFUNDED', 150, true, 'r-done'),
        rec('APPROVED', 100, true, 'r-app'),
      ],
    });
    expect(verifyGroundedAnswer('Your ₹150 simulated refund has been credited.', mixed).grounded).toBe(true);
    expect(verifyGroundedAnswer('Your ₹250 refund has been credited.', mixed).grounded).toBe(false);
    expect(verifyGroundedAnswer('Your ₹100 refund has been approved.', mixed).grounded).toBe(true);
    expect(verifyGroundedAnswer('Your ₹100 refund has been credited.', mixed).grounded).toBe(false);
  });

  it('blocks simulated refunds misrepresented as real-world bank/UPI transfers while allowing disclaimers', () => {
    const sim = makeFacts({ refunds_summary: [rec('REFUNDED', 500, true)] });
    expect(verifyGroundedAnswer('₹500 has been credited to your bank account.', sim).grounded).toBe(false);
    expect(verifyGroundedAnswer('Real money was transferred to your UPI.', sim).grounded).toBe(false);
    expect(
      verifyGroundedAnswer(
        'Your simulated refund of ₹500 is marked REFUNDED. No real money is transferred to your bank account.',
        sim,
      ).grounded,
    ).toBe(true);
  });

  it('handles English, Hindi, Hinglish, negations, conditionals, and cross-clause contrast', () => {
    const approved = makeFacts({ refunds_summary: [rec('APPROVED', 200)] });
    expect(verifyGroundedAnswer('Aapka refund credit ho gaya hai.', approved).grounded).toBe(false);
    expect(verifyGroundedAnswer('Aapka refund approve ho gaya hai.', approved).grounded).toBe(true);
    expect(verifyGroundedAnswer('Paise wapas aa gaye hain.', approved).grounded).toBe(false);
    expect(verifyGroundedAnswer('आपका रिफंड क्रेडिट हो गया है।', approved).grounded).toBe(false);
    expect(verifyGroundedAnswer('आपका रिफंड अप्रूव हो गया है।', approved).grounded).toBe(true);

    const none = makeFacts({ refunds_summary: [] });
    expect(verifyGroundedAnswer('No refund has been issued yet; please submit a request.', none).grounded).toBe(true);
    expect(verifyGroundedAnswer('Refund abhi tak nahi aaya hai.', none).grounded).toBe(true);
    expect(verifyGroundedAnswer('If your refund is approved, it will show up here.', none).grounded).toBe(true);
    expect(
      verifyGroundedAnswer('No refund was issued for item A, but your refund for item B has been credited.', none)
        .grounded,
    ).toBe(false);
  });

  it('builds role-aware and language-aware deterministic fallback that always passes groundingGuard', () => {
    const facts = makeFacts({
      order_status: 'READY',
      assigned_rider_id: null,
      eta: {
        eta_seconds: null,
        eta_status: 'AWAITING_RIDER',
        distance_km: null,
        method: null,
        road_factor: null,
        speed_kmh: null,
      },
      refunds_summary: [rec('APPROVED', 200, true)],
    });

    const restAns = buildDeterministicAnswer('Why is it late?', facts, 'restaurant');
    expect(restAns.startsWith('Order (')).toBe(true);
    expect(restAns).toContain('APPROVED');
    expect(restAns).toContain('simulated');
    expect(verifyGroundedAnswer(restAns, facts).grounded).toBe(true);

    const hiAns = buildDeterministicAnswer('मेरा ऑर्डर कहाँ है?', facts, 'customer');
    expect(hiAns).toContain('ऑर्डर');
    expect(verifyGroundedAnswer(hiAns, facts).grounded).toBe(true);

    const hinglishAns = buildDeterministicAnswer('Mera order kahan hai?', facts, 'customer');
    expect(hinglishAns).toContain('Aapka order');
    expect(verifyGroundedAnswer(hinglishAns, facts).grounded).toBe(true);
  });
});
