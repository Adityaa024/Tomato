import { getEnv } from '../../config/env.js';
import type { DispatchStatus, OrderStatus, PaymentStatus } from '../../db/schema.js';
import { haversineKm } from '../tracking/eta.js';

export type DelayReasonCode =
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_DELAY'
  | 'NO_AVAILABLE_RIDER'
  | 'RIDER_ACCEPTANCE_TIMEOUT'
  | 'RIDER_OFFLINE'
  | 'DELIVERY_DELAY'
  | 'ORDER_CANCELLED'
  | 'ON_TIME'
  | 'UNKNOWN';

export interface DelayClassification {
  code: DelayReasonCode;
  severity: 'none' | 'low' | 'medium' | 'high';
  evidence: string;
  elapsed_seconds: number | null;
  threshold_seconds: number | null;
}

export interface DelayClassifierInput {
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  dispatchStatus: DispatchStatus;
  placedAt: Date;
  acceptedAt: Date | null;
  readyAt: Date | null;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  expectedPrepSec: number;
  lastDispatchReason: string | null;
  expiredOfferCount: number;
  hasActiveAssignment: boolean;
  riderHeartbeat: {
    isOnline: boolean;
    isStale?: boolean;
    gpsStatus?: 'ONLINE' | 'STALE' | 'OFFLINE';
    ageSeconds: number | null;
    stationarySeconds?: number | null;
  } | null;
  restaurantCoords: { lat: number; lng: number };
  dropoffCoords: { lat: number; lng: number };
  now?: Date;
}

const DELIVERY_SLA_SLACK_SECONDS = 300; // 5-minute buffer over static baseline travel time
const STATIONARY_RIDER_SECONDS = 180; // 3 minutes without ~16m movement while online & PICKED_UP

/**
 * Static baseline travel estimate from restaurant -> dropoff.
 * Intentionally does NOT move with recalculated live ETA so lateness detection
 * stays grounded against a stable baseline SLA.
 */
export function computeBaselineDeliverySeconds(
  restaurant: { lat: number; lng: number },
  dropoff: { lat: number; lng: number },
): number {
  const env = getEnv();
  const roadKm = haversineKm(restaurant.lat, restaurant.lng, dropoff.lat, dropoff.lng) * env.ETA_ROAD_FACTOR;
  const travelSec = (roadKm / env.ETA_SPEED_KMH) * 3600;
  return Math.max(120, Math.round(travelSec + env.ETA_DROPOFF_BUFFER_SECONDS));
}

/**
 * Deterministic operational delay classifier.
 * Precedence (highest to lowest):
 * 1. ORDER_CANCELLED
 * 2. DELIVERED -> DELIVERY_DELAY (if exceeded static baseline) else ON_TIME
 * 3. PAYMENT_PENDING (PLACED & unpaid)
 * 4. RESTAURANT_DELAY (ACCEPTED & elapsed > expectedPrepSec)
 * 5. RIDER_OFFLINE (active assignment & rider silent > offline threshold)
 * 6. DELIVERY_DELAY (PICKED_UP & elapsed > static baseline + 300s SLA slack)
 * 7. RIDER_ACCEPTANCE_TIMEOUT (READY unassigned & >= 1 expired offer)
 * 8. NO_AVAILABLE_RIDER (READY unassigned & NO_* dispatch reason or waiting > 60s)
 * 9. ON_TIME (normal progress within thresholds)
 * 10. UNKNOWN (insufficient evidence)
 */
export function classifyDelayReason(input: DelayClassifierInput): DelayClassification {
  const env = getEnv();
  const now = input.now ?? new Date();
  const secSince = (d: Date) => Math.max(0, Math.round((now.getTime() - d.getTime()) / 1000));

  if (input.status === 'CANCELLED') {
    return {
      code: 'ORDER_CANCELLED',
      severity: 'none',
      evidence: 'Order has been cancelled; delivery is no longer in progress.',
      elapsed_seconds: null,
      threshold_seconds: null,
    };
  }

  const baselineDeliverySec = computeBaselineDeliverySeconds(
    input.restaurantCoords,
    input.dropoffCoords,
  );
  const deliveryThresholdSec = baselineDeliverySec + DELIVERY_SLA_SLACK_SECONDS;

  if (input.status === 'DELIVERED') {
    if (input.pickedUpAt && input.deliveredAt) {
      const actualSec = Math.max(
        0,
        Math.round((input.deliveredAt.getTime() - input.pickedUpAt.getTime()) / 1000),
      );
      if (actualSec > deliveryThresholdSec) {
        return {
          code: 'DELIVERY_DELAY',
          severity: 'low',
          evidence: `Delivered in ${actualSec}s after pickup, exceeding the static baseline SLA of ${deliveryThresholdSec}s.`,
          elapsed_seconds: actualSec,
          threshold_seconds: deliveryThresholdSec,
        };
      }
      return {
        code: 'ON_TIME',
        severity: 'none',
        evidence: `Delivered in ${actualSec}s after pickup (within baseline SLA of ${deliveryThresholdSec}s).`,
        elapsed_seconds: actualSec,
        threshold_seconds: deliveryThresholdSec,
      };
    }
    return {
      code: 'ON_TIME',
      severity: 'none',
      evidence: 'Order status is DELIVERED.',
      elapsed_seconds: null,
      threshold_seconds: null,
    };
  }

  if (input.status === 'PLACED' && input.paymentStatus !== 'SUCCEEDED') {
    return {
      code: 'PAYMENT_PENDING',
      severity: 'low',
      evidence: `Payment status is ${input.paymentStatus}; restaurant cannot accept the order until payment succeeds.`,
      elapsed_seconds: secSince(input.placedAt),
      threshold_seconds: null,
    };
  }

  if (input.status === 'ACCEPTED') {
    if (!input.acceptedAt) {
      return {
        code: 'UNKNOWN',
        severity: 'low',
        evidence: 'Order is ACCEPTED but accepted_at timestamp is missing.',
        elapsed_seconds: null,
        threshold_seconds: input.expectedPrepSec,
      };
    }
    const elapsed = secSince(input.acceptedAt);
    if (elapsed > input.expectedPrepSec) {
      return {
        code: 'RESTAURANT_DELAY',
        severity: elapsed > input.expectedPrepSec * 1.5 ? 'high' : 'medium',
        evidence: `Order has been in preparation for ${elapsed}s since acceptance, exceeding the ${input.expectedPrepSec}s prep threshold.`,
        elapsed_seconds: elapsed,
        threshold_seconds: input.expectedPrepSec,
      };
    }
    return {
      code: 'ON_TIME',
      severity: 'none',
      evidence: `Order accepted ${elapsed}s ago; within ${input.expectedPrepSec}s preparation threshold.`,
      elapsed_seconds: elapsed,
      threshold_seconds: input.expectedPrepSec,
    };
  }

  // Active assigned rider offline (> RIDER_OFFLINE_SECONDS) takes precedence over generic travel delay
  if (
    input.hasActiveAssignment &&
    input.riderHeartbeat &&
    (input.riderHeartbeat.gpsStatus === 'OFFLINE' || !input.riderHeartbeat.isOnline)
  ) {
    return {
      code: 'RIDER_OFFLINE',
      severity: 'high',
      evidence:
        input.riderHeartbeat.ageSeconds !== null
          ? `Assigned rider has not sent a GPS ping for ${input.riderHeartbeat.ageSeconds}s (offline threshold: ${env.RIDER_OFFLINE_SECONDS}s).`
          : `Assigned rider has no live GPS heartbeat within the ${env.RIDER_OFFLINE_SECONDS}s offline threshold.`,
      elapsed_seconds: input.riderHeartbeat.ageSeconds,
      threshold_seconds: env.RIDER_OFFLINE_SECONDS,
    };
  }

  if (input.status === 'PICKED_UP') {
    if (!input.pickedUpAt) {
      return {
        code: 'UNKNOWN',
        severity: 'low',
        evidence: 'Order is PICKED_UP but picked_up_at timestamp is missing.',
        elapsed_seconds: null,
        threshold_seconds: deliveryThresholdSec,
      };
    }
    if (
      input.riderHeartbeat?.isOnline &&
      typeof input.riderHeartbeat.stationarySeconds === 'number' &&
      input.riderHeartbeat.stationarySeconds >= STATIONARY_RIDER_SECONDS
    ) {
      return {
        code: 'DELIVERY_DELAY',
        severity: input.riderHeartbeat.stationarySeconds >= STATIONARY_RIDER_SECONDS * 2 ? 'high' : 'medium',
        evidence: `Assigned rider is online but has not moved (~16m) for ${input.riderHeartbeat.stationarySeconds}s (stationary threshold: ${STATIONARY_RIDER_SECONDS}s).`,
        elapsed_seconds: input.riderHeartbeat.stationarySeconds,
        threshold_seconds: STATIONARY_RIDER_SECONDS,
      };
    }
    const elapsed = secSince(input.pickedUpAt);
    if (elapsed > deliveryThresholdSec) {
      return {
        code: 'DELIVERY_DELAY',
        severity: elapsed > deliveryThresholdSec * 1.5 ? 'high' : 'medium',
        evidence: `Order has been in transit for ${elapsed}s since pickup, exceeding the static baseline SLA of ${deliveryThresholdSec}s.`,
        elapsed_seconds: elapsed,
        threshold_seconds: deliveryThresholdSec,
      };
    }
    return {
      code: 'ON_TIME',
      severity: 'none',
      evidence: `Order picked up ${elapsed}s ago; within the static baseline SLA of ${deliveryThresholdSec}s.`,
      elapsed_seconds: elapsed,
      threshold_seconds: deliveryThresholdSec,
    };
  }

  if (input.status === 'READY' && !input.hasActiveAssignment) {
    if (input.expiredOfferCount > 0) {
      return {
        code: 'RIDER_ACCEPTANCE_TIMEOUT',
        severity: 'medium',
        evidence: `${input.expiredOfferCount} dispatch offer(s) expired without rider acceptance; order is waiting for another rider.`,
        elapsed_seconds: input.readyAt ? secSince(input.readyAt) : null,
        threshold_seconds: env.OFFER_TTL_SECONDS,
      };
    }

    const readyElapsed = input.readyAt ? secSince(input.readyAt) : null;
    if (
      (input.lastDispatchReason && input.lastDispatchReason.startsWith('NO_')) ||
      (readyElapsed !== null && readyElapsed > 60 && input.dispatchStatus === 'WAITING')
    ) {
      return {
        code: 'NO_AVAILABLE_RIDER',
        severity: readyElapsed !== null && readyElapsed > 180 ? 'high' : 'medium',
        evidence: input.lastDispatchReason
          ? `Order is READY and unassigned (${input.lastDispatchReason}).`
          : `Order has been READY and waiting for a rider for ${readyElapsed}s.`,
        elapsed_seconds: readyElapsed,
        threshold_seconds: 60,
      };
    }

    return {
      code: 'ON_TIME',
      severity: 'none',
      evidence: `Order is READY and dispatch status is ${input.dispatchStatus}.`,
      elapsed_seconds: readyElapsed,
      threshold_seconds: 60,
    };
  }

  if (input.status === 'READY' && input.hasActiveAssignment) {
    const readyElapsed = input.readyAt ? secSince(input.readyAt) : null;
    return {
      code: 'ON_TIME',
      severity: 'none',
      evidence: 'A rider is assigned and heading to pick up the order.',
      elapsed_seconds: readyElapsed,
      threshold_seconds: null,
    };
  }

  return {
    code: 'UNKNOWN',
    severity: 'low',
    evidence: 'Insufficient verified order telemetry to determine delay status.',
    elapsed_seconds: null,
    threshold_seconds: null,
  };
}
