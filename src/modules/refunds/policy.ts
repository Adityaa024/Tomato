import type { ComplaintCategory, EvidenceAnalysis } from '../../db/schema.js';
import { getEnv } from '../../config/env.js';
import { minorToMajor } from '../orders/money.js';

export const FOOD_SAFETY_CATEGORIES = new Set<string>([
  'SPOILED_FOOD',
  'FOREIGN_OBJECT',
  'VEG_NONVEG_MISMATCH',
  'ALLERGY_CONCERN',
]);

export const VISUAL_EVIDENCE_RECOMMENDED = new Set<string>([
  'SPOILED_FOOD',
  'FOREIGN_OBJECT',
  'WRONG_ITEM',
  'FOOD_SPILLAGE',
  'DAMAGED_PACKAGING',
  'VEG_NONVEG_MISMATCH',
  'ALLERGY_CONCERN',
]);

export const NON_VISUAL_COMPLAINT_CATEGORIES = new Set<string>([
  'COLD_FOOD',
  'MISSING_ITEM',
  'ORDER_NOT_DELIVERED',
  'DELIVERY_DELAY',
  'RIDER_UNREACHABLE',
  'PAYMENT_FAILURE',
  'DUPLICATE_PAYMENT',
  'REFUND_NOT_RECEIVED',
  'RESTAURANT_CANCELLATION',
  'INCORRECT_DELIVERY_ADDRESS',
  'OTHER',
]);

export interface RefundPolicyInput {
  orderStatus: string;
  paymentStatus: string;
  orderTotalMinor: bigint;
  existingReservedOrRefundedMinor: bigint;
  requestedAmountMinor: bigint;
  complaintCategory: ComplaintCategory | string;
  orderTimestamp: Date;
  recentCustomerRefundCount7d: number;
  existingComplaintCountOnOrder: number;
  evidenceAnalysis: EvidenceAnalysis | null;
  hasEvidence: boolean;
}

export interface RefundPolicyDecision {
  eligible: boolean;
  decision: 'AUTO_APPROVED' | 'MANUAL_REVIEW' | 'REJECTED';
  recommendedAmountMinor: bigint;
  remainingRefundableMinor: bigint;
  requiresManualReview: boolean;
  requiresPhotoEvidence: boolean;
  reason: string;
  policyClause: string;
}

export const TOMATO_DEMO_REFUND_POLICY = {
  version: '1.0-demo',
  summary:
    'Tomato Live Demonstration Refund Policy (simulated mock payments only — no real money is transferred).',
  window_hours: 48,
  auto_approve_cap_rupees: 400,
  rules: [
    'Food-safety complaints (spoiled food, foreign object, veg/non-veg mismatch, allergy concern) are always escalated for human review and advise customers not to consume the food.',
    'Clear visual packaging/spillage/wrong-item complaints up to ₹400 with supporting image evidence, within 48 hours, and no repeat-claim flags may be automatically approved as a simulated refund.',
    'Lack of a photo NEVER automatically invalidates non-visual complaints such as bad smell, cold food, missing item, or delivery delay.',
    'Accounts with 3 or more refunds in the past 7 days, or repeat claims on the same order, are always escalated to manual review.',
    'Total reserved and completed refunds can never exceed the captured payment amount.',
    'A food-quality refund never mutates a DELIVERED order to CANCELLED.',
  ],
};

/**
 * Deterministic backend refund eligibility policy.
 * The AI assistant NEVER controls refund amounts or bypasses these rules.
 */
export function evaluateRefundPolicy(input: RefundPolicyInput): RefundPolicyDecision {
  const env = getEnv();
  const remaining =
    input.orderTotalMinor > input.existingReservedOrRefundedMinor
      ? input.orderTotalMinor - input.existingReservedOrRefundedMinor
      : 0n;
  const requested = input.requestedAmountMinor > 0n ? input.requestedAmountMinor : remaining;
  const cappedRequested = requested <= remaining ? requested : remaining;
  const requiresPhoto = VISUAL_EVIDENCE_RECOMMENDED.has(input.complaintCategory);

  if (input.paymentStatus !== 'SUCCEEDED' && input.paymentStatus !== 'REFUND_PENDING') {
    return {
      eligible: false,
      decision: 'REJECTED',
      recommendedAmountMinor: 0n,
      remainingRefundableMinor: remaining,
      requiresManualReview: false,
      requiresPhotoEvidence: requiresPhoto,
      reason: `Refunds require a successful captured payment (current status: ${input.paymentStatus}).`,
      policyClause: 'PAYMENT_NOT_CAPTURED',
    };
  }

  if (remaining <= 0n) {
    return {
      eligible: false,
      decision: 'REJECTED',
      recommendedAmountMinor: 0n,
      remainingRefundableMinor: 0n,
      requiresManualReview: false,
      requiresPhotoEvidence: requiresPhoto,
      reason: 'The full order amount has already been refunded or reserved for pending refunds.',
      policyClause: 'BALANCE_EXHAUSTED',
    };
  }

  if (input.orderStatus === 'PLACED' || input.orderStatus === 'ACCEPTED') {
    return {
      eligible: true,
      decision: 'MANUAL_REVIEW',
      recommendedAmountMinor: cappedRequested,
      remainingRefundableMinor: remaining,
      requiresManualReview: true,
      requiresPhotoEvidence: false,
      reason: 'Order has not been delivered yet. Cancel pre-pickup orders directly for automatic refund tracking, or request support review.',
      policyClause: 'PRE_DELIVERY_STATE',
    };
  }

  const ageHours = (Date.now() - input.orderTimestamp.getTime()) / (1000 * 3600);
  if (ageHours > env.REFUND_COMPLAINT_WINDOW_HOURS) {
    return {
      eligible: false,
      decision: 'MANUAL_REVIEW',
      recommendedAmountMinor: cappedRequested,
      remainingRefundableMinor: remaining,
      requiresManualReview: true,
      requiresPhotoEvidence: requiresPhoto,
      reason: `This order is outside the standard ${env.REFUND_COMPLAINT_WINDOW_HOURS}-hour self-service window and has been flagged for manual review.`,
      policyClause: 'WINDOW_EXCEEDED',
    };
  }

  // Abuse / repeat claim protection
  if (input.recentCustomerRefundCount7d >= 3) {
    return {
      eligible: true,
      decision: 'MANUAL_REVIEW',
      recommendedAmountMinor: cappedRequested,
      remainingRefundableMinor: remaining,
      requiresManualReview: true,
      requiresPhotoEvidence: requiresPhoto,
      reason: 'Multiple refund requests detected in the past 7 days. Escalated for manual specialist review.',
      policyClause: 'REPEAT_CLAIM_GUARD',
    };
  }

  // Food-safety complaints ALWAYS go to human review (never auto-resolved from a photograph!)
  if (FOOD_SAFETY_CATEGORIES.has(input.complaintCategory)) {
    return {
      eligible: true,
      decision: 'MANUAL_REVIEW',
      recommendedAmountMinor: cappedRequested,
      remainingRefundableMinor: remaining,
      requiresManualReview: true,
      requiresPhotoEvidence: true,
      reason:
        'Elevated food-safety concern. Please avoid consuming the affected food. Our team must review this manually — photographs alone cannot establish food safety or contamination.',
      policyClause: 'FOOD_SAFETY_ESCALATION',
    };
  }

  const autoCapMinor = BigInt(env.REFUND_AUTO_APPROVE_MAX_MINOR);
  const withinAutoCap = cappedRequested <= autoCapMinor;
  const firstOrderClaim = input.existingComplaintCountOnOrder === 0;

  // Bounded auto-approval for clearly supported low-risk visual complaints
  if (
    ['FOOD_SPILLAGE', 'DAMAGED_PACKAGING', 'WRONG_ITEM'].includes(input.complaintCategory) &&
    input.hasEvidence &&
    input.evidenceAnalysis?.evidence_assessment === 'SUPPORTS_COMPLAINT' &&
    !input.evidenceAnalysis.requires_manual_review &&
    withinAutoCap &&
    firstOrderClaim
  ) {
    return {
      eligible: true,
      decision: 'AUTO_APPROVED',
      recommendedAmountMinor: cappedRequested,
      remainingRefundableMinor: remaining,
      requiresManualReview: false,
      requiresPhotoEvidence: true,
      reason: `Eligible for bounded simulated auto-refund (₹${minorToMajor(cappedRequested)}) based on supporting evidence and policy cap.`,
      policyClause: 'VISUAL_LOW_RISK_AUTO',
    };
  }

  // Non-visual complaints: missing photo NEVER invalidates!
  if (input.complaintCategory === 'MISSING_ITEM' && withinAutoCap && firstOrderClaim && cappedRequested < input.orderTotalMinor) {
    return {
      eligible: true,
      decision: 'AUTO_APPROVED',
      recommendedAmountMinor: cappedRequested,
      remainingRefundableMinor: remaining,
      requiresManualReview: false,
      requiresPhotoEvidence: false,
      reason: `Partial simulated refund (₹${minorToMajor(cappedRequested)}) auto-approved for missing item under low-risk policy. No photo required for missing items.`,
      policyClause: 'MISSING_ITEM_LOW_RISK_AUTO',
    };
  }

  return {
    eligible: true,
    decision: 'MANUAL_REVIEW',
    recommendedAmountMinor: cappedRequested,
    remainingRefundableMinor: remaining,
    requiresManualReview: true,
    requiresPhotoEvidence: requiresPhoto,
    reason: NON_VISUAL_COMPLAINT_CATEGORIES.has(input.complaintCategory)
      ? 'Logged for human review. Lack of a photograph does not invalidate this complaint type.'
      : input.hasEvidence
        ? 'Evidence submitted is inconclusive or exceeds the auto-approval threshold; escalated for human review.'
        : 'Photo evidence recommended to speed up review. You may still escalate for manual review.',
    policyClause: 'STANDARD_MANUAL_REVIEW',
  };
}
