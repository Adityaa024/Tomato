import { getEnv } from '../../config/env.js';
import type { OrderStatus, RouteStop } from '../../db/schema.js';
import { haversineKm } from '../tracking/eta.js';

export interface BatchOrderNode {
  orderId: string;
  status: OrderStatus;
  pickup: { lat: number; lng: number };
  dropoff: { lat: number; lng: number };
}

export interface BatchEvaluationResult {
  compatible: boolean;
  reason?: string;
  pickupDistanceKm: number;
  soloCombinedKm: number;
  sharedApproachKm: number;
  postPickupSoloKm: number;
  postPickupBatchedKm: number;
  batchedTotalKm: number;
  detourRatio: number;
  dropoffAngleDeg: number | null;
  extraDelayForExistingSec: number;
  extraDelayForCandidateSec: number;
  routeStops: RouteStop[];
}

const MAX_OPPOSITE_ANGLE_DEG = 90;
const MIN_ANGLE_LEG_KM = 0.5;

function computeDropoffAngleDeg(
  existing: BatchOrderNode,
  candidate: BatchOrderNode,
): number | null {
  const originA = existing.status === 'PICKED_UP' ? existing.pickup : existing.pickup;
  const latScale = Math.cos(((originA.lat + candidate.pickup.lat) / 2) * (Math.PI / 180));
  const vAx = (existing.dropoff.lng - originA.lng) * latScale;
  const vAy = existing.dropoff.lat - originA.lat;
  const vBx = (candidate.dropoff.lng - candidate.pickup.lng) * latScale;
  const vBy = candidate.dropoff.lat - candidate.pickup.lat;
  const lenAKm = haversineKm(originA.lat, originA.lng, existing.dropoff.lat, existing.dropoff.lng);
  const lenBKm = haversineKm(candidate.pickup.lat, candidate.pickup.lng, candidate.dropoff.lat, candidate.dropoff.lng);
  if (lenAKm < MIN_ANGLE_LEG_KM || lenBKm < MIN_ANGLE_LEG_KM) {
    return null;
  }
  const magA = Math.hypot(vAx, vAy);
  const magB = Math.hypot(vBx, vBy);
  if (magA <= 1e-9 || magB <= 1e-9) return null;
  const cos = Math.max(-1, Math.min(1, (vAx * vBx + vAy * vBy) / (magA * magB)));
  return Number(((Math.acos(cos) * 180) / Math.PI).toFixed(1));
}

function routeLengthKm(start: { lat: number; lng: number }, stops: RouteStop[]): number {
  let total = 0;
  let prev = start;
  for (const s of stops) {
    total += haversineKm(prev.lat, prev.lng, s.lat, s.lng);
    prev = { lat: s.lat, lng: s.lng };
  }
  return total;
}

function distanceToOrderDropoffKm(
  start: { lat: number; lng: number },
  stops: RouteStop[],
  orderId: string,
): number {
  let total = 0;
  let prev = start;
  for (const s of stops) {
    total += haversineKm(prev.lat, prev.lng, s.lat, s.lng);
    prev = { lat: s.lat, lng: s.lng };
    if (s.order_id === orderId && s.type === 'DROPOFF') break;
  }
  return total;
}

function legalStopPermutations(existing: BatchOrderNode, candidate: BatchOrderNode): RouteStop[][] {
  const pA: RouteStop = {
    type: 'PICKUP',
    order_id: existing.orderId,
    lat: existing.pickup.lat,
    lng: existing.pickup.lng,
  };
  const dA: RouteStop = {
    type: 'DROPOFF',
    order_id: existing.orderId,
    lat: existing.dropoff.lat,
    lng: existing.dropoff.lng,
  };
  const pB: RouteStop = {
    type: 'PICKUP',
    order_id: candidate.orderId,
    lat: candidate.pickup.lat,
    lng: candidate.pickup.lng,
  };
  const dB: RouteStop = {
    type: 'DROPOFF',
    order_id: candidate.orderId,
    lat: candidate.dropoff.lat,
    lng: candidate.dropoff.lng,
  };

  if (existing.status === 'PICKED_UP') {
    // pA is already complete; only enforce pB before dB.
    return [
      [pB, dA, dB],
      [pB, dB, dA],
      [dA, pB, dB],
    ];
  }

  // Both pickups still pending: enforce pA before dA AND pB before dB (all 6 legal orderings).
  return [
    [pA, pB, dA, dB],
    [pA, pB, dB, dA],
    [pA, dA, pB, dB],
    [pB, pA, dA, dB],
    [pB, pA, dB, dA],
    [pB, dB, pA, dA],
  ];
}

/**
 * Evaluates whether a READY candidate order B can be route-batched with an
 * existing ACTIVE or PENDING order A held by a rider (capacity >= 2).
 *
 * Enforces:
 * 1. Pickup proximity <= BATCH_MAX_PICKUP_KM
 * 2. Strict pickup-before-dropoff precedence for both orders
 * 3. Delivery direction check (angle <= 90 deg when both legs >= 0.5 km) so
 *    opposite-hemisphere drops are never paired even when legs are asymmetric
 * 4. Post-pickup detour ratio <= BATCH_MAX_DETOUR_RATIO (shared rider->pickup
 *    approach distance is subtracted from BOTH numerator and denominator so a
 *    distant rider cannot artificially dilute an opposite-direction detour!)
 * 5. Symmetric added ETA delay for BOTH existing order A AND candidate order B
 *    <= BATCH_MAX_EXTRA_DELAY_SECONDS
 */
export function evaluateTwoOrderBatch(params: {
  riderPos: { lat: number; lng: number };
  existingOrder: BatchOrderNode;
  candidateOrder: BatchOrderNode;
}): BatchEvaluationResult {
  const env = getEnv();
  const { riderPos, existingOrder, candidateOrder } = params;

  const pickupDistanceKm = haversineKm(
    existingOrder.pickup.lat,
    existingOrder.pickup.lng,
    candidateOrder.pickup.lat,
    candidateOrder.pickup.lng,
  );

  const riderToPA = haversineKm(riderPos.lat, riderPos.lng, existingOrder.pickup.lat, existingOrder.pickup.lng);
  const riderToPB = haversineKm(riderPos.lat, riderPos.lng, candidateOrder.pickup.lat, candidateOrder.pickup.lng);
  const tripAKm =
    existingOrder.status === 'PICKED_UP'
      ? haversineKm(riderPos.lat, riderPos.lng, existingOrder.dropoff.lat, existingOrder.dropoff.lng)
      : haversineKm(existingOrder.pickup.lat, existingOrder.pickup.lng, existingOrder.dropoff.lat, existingOrder.dropoff.lng);
  const tripBKm = haversineKm(
    candidateOrder.pickup.lat,
    candidateOrder.pickup.lng,
    candidateOrder.dropoff.lat,
    candidateOrder.dropoff.lng,
  );

  const soloA = existingOrder.status === 'PICKED_UP' ? tripAKm : riderToPA + tripAKm;
  const soloB = riderToPB + tripBKm;

  // Shared approach distance is paid once on a batched trip when both pickups are still pending.
  const sharedApproachKm = existingOrder.status === 'PICKED_UP' ? 0 : Math.min(riderToPA, riderToPB);
  const postPickupSoloKm = tripAKm + tripBKm;
  const soloCombinedKm = sharedApproachKm + postPickupSoloKm;
  const dropoffAngleDeg = computeDropoffAngleDeg(existingOrder, candidateOrder);

  if (existingOrder.status !== 'READY' && existingOrder.status !== 'PICKED_UP') {
    return {
      compatible: false,
      reason: `EXISTING_ORDER_NOT_BATCHABLE_${existingOrder.status}`,
      pickupDistanceKm,
      soloCombinedKm,
      sharedApproachKm,
      postPickupSoloKm,
      postPickupBatchedKm: postPickupSoloKm,
      batchedTotalKm: soloCombinedKm,
      detourRatio: 1,
      dropoffAngleDeg,
      extraDelayForExistingSec: 0,
      extraDelayForCandidateSec: 0,
      routeStops: [],
    };
  }

  if (pickupDistanceKm > env.BATCH_MAX_PICKUP_KM) {
    return {
      compatible: false,
      reason: `PICKUPS_TOO_FAR_${pickupDistanceKm.toFixed(2)}KM`,
      pickupDistanceKm,
      soloCombinedKm,
      sharedApproachKm,
      postPickupSoloKm,
      postPickupBatchedKm: postPickupSoloKm,
      batchedTotalKm: soloCombinedKm,
      detourRatio: 1,
      dropoffAngleDeg,
      extraDelayForExistingSec: 0,
      extraDelayForCandidateSec: 0,
      routeStops: [],
    };
  }

  const perms = legalStopPermutations(existingOrder, candidateOrder);
  // Track best feasible route (meeting BOTH A and B extra-delay SLAs) and best overall route.
  let bestFeasible: {
    stops: RouteStop[];
    totalKm: number;
    extraDelayASec: number;
    extraDelayBSec: number;
  } | null = null;
  let bestOverall: {
    stops: RouteStop[];
    totalKm: number;
    extraDelayASec: number;
    extraDelayBSec: number;
  } = {
    stops: perms[0]!,
    totalKm: Number.POSITIVE_INFINITY,
    extraDelayASec: Number.POSITIVE_INFINITY,
    extraDelayBSec: Number.POSITIVE_INFINITY,
  };

  for (const stops of perms) {
    const totalKm = routeLengthKm(riderPos, stops);
    const aDistKm = distanceToOrderDropoffKm(riderPos, stops, existingOrder.orderId);
    const bDistKm = distanceToOrderDropoffKm(riderPos, stops, candidateOrder.orderId);
    const extraKmA = Math.max(0, aDistKm - soloA);
    const extraKmB = Math.max(0, bDistKm - soloB);
    const travelExtraASec = Math.round(((extraKmA * env.ETA_ROAD_FACTOR) / env.ETA_SPEED_KMH) * 3600);
    const travelExtraBSec = Math.round(((extraKmB * env.ETA_ROAD_FACTOR) / env.ETA_SPEED_KMH) * 3600);

    const pAIdx = stops.findIndex((s) => s.order_id === existingOrder.orderId && s.type === 'PICKUP');
    const dAIdx = stops.findIndex((s) => s.order_id === existingOrder.orderId && s.type === 'DROPOFF');
    const pBIdx = stops.findIndex((s) => s.order_id === candidateOrder.orderId && s.type === 'PICKUP');
    const dBIdx = stops.findIndex((s) => s.order_id === candidateOrder.orderId && s.type === 'DROPOFF');

    const extraDelayASec =
      travelExtraASec +
      (pBIdx >= 0 && pBIdx < dAIdx ? env.ETA_PICKUP_BUFFER_SECONDS : 0) +
      (dBIdx >= 0 && dBIdx < dAIdx ? env.ETA_DROPOFF_BUFFER_SECONDS : 0);
    const extraDelayBSec =
      travelExtraBSec +
      (pAIdx >= 0 && pAIdx < dBIdx ? env.ETA_PICKUP_BUFFER_SECONDS : 0) +
      (dAIdx >= 0 && dAIdx < dBIdx ? env.ETA_DROPOFF_BUFFER_SECONDS : 0);

    if (totalKm < bestOverall.totalKm) {
      bestOverall = { stops, totalKm, extraDelayASec, extraDelayBSec };
    }
    if (
      extraDelayASec <= env.BATCH_MAX_EXTRA_DELAY_SECONDS &&
      extraDelayBSec <= env.BATCH_MAX_EXTRA_DELAY_SECONDS &&
      (!bestFeasible || totalKm < bestFeasible.totalKm)
    ) {
      bestFeasible = { stops, totalKm, extraDelayASec, extraDelayBSec };
    }
  }

  const chosen = bestFeasible ?? bestOverall;
  const bestStops = chosen.stops;
  const bestKm = chosen.totalKm;
  const postPickupBatchedKm = Math.max(0, bestKm - sharedApproachKm);
  const detourRatio = postPickupSoloKm > 0.001 ? postPickupBatchedKm / postPickupSoloKm : 1;

  if (detourRatio > env.BATCH_MAX_DETOUR_RATIO) {
    return {
      compatible: false,
      reason: `DETOUR_TOO_HIGH_${detourRatio.toFixed(2)}X`,
      pickupDistanceKm: Number(pickupDistanceKm.toFixed(3)),
      soloCombinedKm: Number(soloCombinedKm.toFixed(3)),
      sharedApproachKm: Number(sharedApproachKm.toFixed(3)),
      postPickupSoloKm: Number(postPickupSoloKm.toFixed(3)),
      postPickupBatchedKm: Number(postPickupBatchedKm.toFixed(3)),
      batchedTotalKm: Number(bestKm.toFixed(3)),
      detourRatio: Number(detourRatio.toFixed(3)),
      dropoffAngleDeg,
      extraDelayForExistingSec: chosen.extraDelayASec,
      extraDelayForCandidateSec: chosen.extraDelayBSec,
      routeStops: bestStops,
    };
  }

  if (chosen.extraDelayASec > env.BATCH_MAX_EXTRA_DELAY_SECONDS) {
    return {
      compatible: false,
      reason: `EXTRA_DELAY_TOO_HIGH_EXISTING_${chosen.extraDelayASec}S`,
      pickupDistanceKm: Number(pickupDistanceKm.toFixed(3)),
      soloCombinedKm: Number(soloCombinedKm.toFixed(3)),
      sharedApproachKm: Number(sharedApproachKm.toFixed(3)),
      postPickupSoloKm: Number(postPickupSoloKm.toFixed(3)),
      postPickupBatchedKm: Number(postPickupBatchedKm.toFixed(3)),
      batchedTotalKm: Number(bestKm.toFixed(3)),
      detourRatio: Number(detourRatio.toFixed(3)),
      dropoffAngleDeg,
      extraDelayForExistingSec: chosen.extraDelayASec,
      extraDelayForCandidateSec: chosen.extraDelayBSec,
      routeStops: bestStops,
    };
  }

  if (chosen.extraDelayBSec > env.BATCH_MAX_EXTRA_DELAY_SECONDS) {
    return {
      compatible: false,
      reason: `EXTRA_DELAY_TOO_HIGH_CANDIDATE_${chosen.extraDelayBSec}S`,
      pickupDistanceKm: Number(pickupDistanceKm.toFixed(3)),
      soloCombinedKm: Number(soloCombinedKm.toFixed(3)),
      sharedApproachKm: Number(sharedApproachKm.toFixed(3)),
      postPickupSoloKm: Number(postPickupSoloKm.toFixed(3)),
      postPickupBatchedKm: Number(postPickupBatchedKm.toFixed(3)),
      batchedTotalKm: Number(bestKm.toFixed(3)),
      detourRatio: Number(detourRatio.toFixed(3)),
      dropoffAngleDeg,
      extraDelayForExistingSec: chosen.extraDelayASec,
      extraDelayForCandidateSec: chosen.extraDelayBSec,
      routeStops: bestStops,
    };
  }

  // Documented route-direction invariant: when both dropoff legs are >= 0.5 km,
  // reject divergent/opposite-hemisphere pairs (> 90 deg) even if leg-length
  // asymmetry keeps total ratio under 1.35x.
  if (dropoffAngleDeg !== null && dropoffAngleDeg > MAX_OPPOSITE_ANGLE_DEG) {
    return {
      compatible: false,
      reason: `OPPOSITE_DIRECTION_${dropoffAngleDeg}DEG`,
      pickupDistanceKm: Number(pickupDistanceKm.toFixed(3)),
      soloCombinedKm: Number(soloCombinedKm.toFixed(3)),
      sharedApproachKm: Number(sharedApproachKm.toFixed(3)),
      postPickupSoloKm: Number(postPickupSoloKm.toFixed(3)),
      postPickupBatchedKm: Number(postPickupBatchedKm.toFixed(3)),
      batchedTotalKm: Number(bestKm.toFixed(3)),
      detourRatio: Number(detourRatio.toFixed(3)),
      dropoffAngleDeg,
      extraDelayForExistingSec: chosen.extraDelayASec,
      extraDelayForCandidateSec: chosen.extraDelayBSec,
      routeStops: bestStops,
    };
  }

  return {
    compatible: true,
    pickupDistanceKm: Number(pickupDistanceKm.toFixed(3)),
    soloCombinedKm: Number(soloCombinedKm.toFixed(3)),
    sharedApproachKm: Number(sharedApproachKm.toFixed(3)),
    postPickupSoloKm: Number(postPickupSoloKm.toFixed(3)),
    postPickupBatchedKm: Number(postPickupBatchedKm.toFixed(3)),
    batchedTotalKm: Number(bestKm.toFixed(3)),
    detourRatio: Number(detourRatio.toFixed(3)),
    dropoffAngleDeg,
    extraDelayForExistingSec: chosen.extraDelayASec,
    extraDelayForCandidateSec: chosen.extraDelayBSec,
    routeStops: bestStops,
  };
}
