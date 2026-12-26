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
  batchedTotalKm: number;
  detourRatio: number;
  extraDelayForExistingSec: number;
  routeStops: RouteStop[];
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
 * existing ACTIVE order A already held by a rider (capacity >= 2).
 *
 * Enforces:
 * 1. Pickup proximity <= BATCH_MAX_PICKUP_KM
 * 2. Strict pickup-before-dropoff precedence for both orders
 * 3. Total route detour ratio <= BATCH_MAX_DETOUR_RATIO vs solo trips
 * 4. Added ETA delay on existing order A <= BATCH_MAX_EXTRA_DELAY_SECONDS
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

  const soloA =
    existingOrder.status === 'PICKED_UP'
      ? haversineKm(riderPos.lat, riderPos.lng, existingOrder.dropoff.lat, existingOrder.dropoff.lng)
      : haversineKm(riderPos.lat, riderPos.lng, existingOrder.pickup.lat, existingOrder.pickup.lng) +
        haversineKm(
          existingOrder.pickup.lat,
          existingOrder.pickup.lng,
          existingOrder.dropoff.lat,
          existingOrder.dropoff.lng,
        );

  const soloB =
    haversineKm(riderPos.lat, riderPos.lng, candidateOrder.pickup.lat, candidateOrder.pickup.lng) +
    haversineKm(
      candidateOrder.pickup.lat,
      candidateOrder.pickup.lng,
      candidateOrder.dropoff.lat,
      candidateOrder.dropoff.lng,
    );

  const soloCombinedKm = soloA + soloB;

  if (existingOrder.status !== 'READY' && existingOrder.status !== 'PICKED_UP') {
    return {
      compatible: false,
      reason: `EXISTING_ORDER_NOT_BATCHABLE_${existingOrder.status}`,
      pickupDistanceKm,
      soloCombinedKm,
      batchedTotalKm: soloCombinedKm,
      detourRatio: 1,
      extraDelayForExistingSec: 0,
      routeStops: [],
    };
  }

  if (pickupDistanceKm > env.BATCH_MAX_PICKUP_KM) {
    return {
      compatible: false,
      reason: `PICKUPS_TOO_FAR_${pickupDistanceKm.toFixed(2)}KM`,
      pickupDistanceKm,
      soloCombinedKm,
      batchedTotalKm: soloCombinedKm,
      detourRatio: 1,
      extraDelayForExistingSec: 0,
      routeStops: [],
    };
  }

  const perms = legalStopPermutations(existingOrder, candidateOrder);
  // Track both best feasible route (meeting extra-delay SLA) and best overall route for diagnostics.
  let bestFeasible: { stops: RouteStop[]; totalKm: number; extraDelaySec: number } | null = null;
  let bestOverall: { stops: RouteStop[]; totalKm: number; extraDelaySec: number } = {
    stops: perms[0]!,
    totalKm: Number.POSITIVE_INFINITY,
    extraDelaySec: Number.POSITIVE_INFINITY,
  };

  for (const stops of perms) {
    const totalKm = routeLengthKm(riderPos, stops);
    const aDistKm = distanceToOrderDropoffKm(riderPos, stops, existingOrder.orderId);
    const extraKmA = Math.max(0, aDistKm - soloA);
    const extraDelaySec = Math.round(((extraKmA * env.ETA_ROAD_FACTOR) / env.ETA_SPEED_KMH) * 3600);
    // Include pickup service buffer if B's pickup is before A's dropoff AND dropoff buffer if B's dropoff precedes A's dropoff.
    const dAIdx = stops.findIndex((s) => s.order_id === existingOrder.orderId && s.type === 'DROPOFF');
    const pBIdx = stops.findIndex((s) => s.order_id === candidateOrder.orderId && s.type === 'PICKUP');
    const dBIdx = stops.findIndex((s) => s.order_id === candidateOrder.orderId && s.type === 'DROPOFF');
    const totalExtraDelaySec =
      extraDelaySec +
      (pBIdx >= 0 && pBIdx < dAIdx ? env.ETA_PICKUP_BUFFER_SECONDS : 0) +
      (dBIdx >= 0 && dBIdx < dAIdx ? env.ETA_DROPOFF_BUFFER_SECONDS : 0);

    if (totalKm < bestOverall.totalKm) {
      bestOverall = { stops, totalKm, extraDelaySec: totalExtraDelaySec };
    }
    if (
      totalExtraDelaySec <= env.BATCH_MAX_EXTRA_DELAY_SECONDS &&
      (!bestFeasible || totalKm < bestFeasible.totalKm)
    ) {
      bestFeasible = { stops, totalKm, extraDelaySec: totalExtraDelaySec };
    }
  }

  const chosen = bestFeasible ?? bestOverall;
  const bestStops = chosen.stops;
  const bestKm = chosen.totalKm;
  const bestExtraDelaySec = chosen.extraDelaySec;

  const detourRatio = soloCombinedKm > 0.001 ? bestKm / soloCombinedKm : 1;

  if (detourRatio > env.BATCH_MAX_DETOUR_RATIO) {
    return {
      compatible: false,
      reason: `DETOUR_TOO_HIGH_${detourRatio.toFixed(2)}X`,
      pickupDistanceKm: Number(pickupDistanceKm.toFixed(3)),
      soloCombinedKm: Number(soloCombinedKm.toFixed(3)),
      batchedTotalKm: Number(bestKm.toFixed(3)),
      detourRatio: Number(detourRatio.toFixed(3)),
      extraDelayForExistingSec: bestExtraDelaySec,
      routeStops: bestStops,
    };
  }

  if (bestExtraDelaySec > env.BATCH_MAX_EXTRA_DELAY_SECONDS) {
    return {
      compatible: false,
      reason: `EXTRA_DELAY_TOO_HIGH_${bestExtraDelaySec}S`,
      pickupDistanceKm: Number(pickupDistanceKm.toFixed(3)),
      soloCombinedKm: Number(soloCombinedKm.toFixed(3)),
      batchedTotalKm: Number(bestKm.toFixed(3)),
      detourRatio: Number(detourRatio.toFixed(3)),
      extraDelayForExistingSec: bestExtraDelaySec,
      routeStops: bestStops,
    };
  }

  return {
    compatible: true,
    pickupDistanceKm: Number(pickupDistanceKm.toFixed(3)),
    soloCombinedKm: Number(soloCombinedKm.toFixed(3)),
    batchedTotalKm: Number(bestKm.toFixed(3)),
    detourRatio: Number(detourRatio.toFixed(3)),
    extraDelayForExistingSec: bestExtraDelaySec,
    routeStops: bestStops,
  };
}
