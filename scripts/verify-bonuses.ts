import fs from 'node:fs';
import { loadEnv } from '../src/config/env.js';

process.env.JWT_SECRET ??= 'deterministic-bonus-check-secret-32chars!';
loadEnv();

import { evaluateTwoOrderBatch } from '../src/modules/dispatch/batching.js';
import { computeDispatchJobPriority, computeSurgeMultiplier } from '../src/modules/dispatch/surge.js';

/**
 * Deterministic, side-effect-free Bonus Feature Verification (B1 & B2 math).
 * Produces reproducible solo-vs-batched route-distance savings and incompatible
 * rejection cases without touching any database or production environment.
 */
const scenarios = [
  {
    name: 'collinear_same_corridor_ready_ready',
    riderPos: { lat: 28.6139, lng: 77.209 },
    existingOrder: {
      orderId: 'a1111111-1111-4111-8111-111111111111',
      status: 'READY' as const,
      pickup: { lat: 28.6145, lng: 77.2095 },
      dropoff: { lat: 28.63, lng: 77.213 },
    },
    candidateOrder: {
      orderId: 'b1111111-1111-4111-8111-111111111111',
      status: 'READY' as const,
      pickup: { lat: 28.6152, lng: 77.2102 },
      dropoff: { lat: 28.634, lng: 77.2145 },
    },
  },
  {
    name: 'same_kitchen_picked_up_plus_ready',
    riderPos: { lat: 28.6145, lng: 77.2095 },
    existingOrder: {
      orderId: 'a2222222-2222-4222-8222-222222222222',
      status: 'PICKED_UP' as const,
      pickup: { lat: 28.6145, lng: 77.2095 },
      dropoff: { lat: 28.631, lng: 77.218 },
    },
    candidateOrder: {
      orderId: 'b2222222-2222-4222-8222-222222222222',
      status: 'READY' as const,
      pickup: { lat: 28.6155, lng: 77.2102 },
      dropoff: { lat: 28.636, lng: 77.22 },
    },
  },
  {
    name: 'nearby_dropoffs_slightly_offset_pickup',
    riderPos: { lat: 12.9716, lng: 77.5946 },
    existingOrder: {
      orderId: 'a3333333-3333-4333-8333-333333333333',
      status: 'READY' as const,
      pickup: { lat: 12.972, lng: 77.595 },
      dropoff: { lat: 12.989, lng: 77.606 },
    },
    candidateOrder: {
      orderId: 'b3333333-3333-4333-8333-333333333333',
      status: 'READY' as const,
      pickup: { lat: 12.9735, lng: 77.596 },
      dropoff: { lat: 12.992, lng: 77.608 },
    },
  },
  {
    name: 'incompatible_pickups_too_far',
    riderPos: { lat: 28.6139, lng: 77.209 },
    existingOrder: {
      orderId: 'a4444444-4444-4444-8444-444444444444',
      status: 'READY' as const,
      pickup: { lat: 28.614, lng: 77.209 },
      dropoff: { lat: 28.63, lng: 77.212 },
    },
    candidateOrder: {
      orderId: 'b4444444-4444-4444-8444-444444444444',
      status: 'READY' as const,
      pickup: { lat: 28.635, lng: 77.235 },
      dropoff: { lat: 28.64, lng: 77.24 },
    },
  },
  {
    name: 'incompatible_opposite_direction_detour',
    riderPos: { lat: 28.6139, lng: 77.209 },
    existingOrder: {
      orderId: 'a5555555-5555-4555-8555-555555555555',
      status: 'READY' as const,
      pickup: { lat: 28.6142, lng: 77.2092 },
      dropoff: { lat: 28.645, lng: 77.21 },
    },
    candidateOrder: {
      orderId: 'b5555555-5555-4555-8555-555555555555',
      status: 'READY' as const,
      pickup: { lat: 28.6145, lng: 77.2095 },
      dropoff: { lat: 28.58, lng: 77.208 },
    },
  },
];

const results = scenarios.map((s) => {
  const res = evaluateTwoOrderBatch({
    riderPos: s.riderPos,
    existingOrder: s.existingOrder,
    candidateOrder: s.candidateOrder,
  });
  const savedKm = res.compatible ? Number((res.soloCombinedKm - res.batchedTotalKm).toFixed(3)) : 0;
  const savedPct =
    res.compatible && res.soloCombinedKm > 0
      ? Number(((savedKm / res.soloCombinedKm) * 100).toFixed(1))
      : 0;
  return {
    scenario: s.name,
    compatible: res.compatible,
    reason: res.compatible ? null : res.reason,
    pickup_distance_km: Number(res.pickupDistanceKm.toFixed(3)),
    solo_combined_km: Number(res.soloCombinedKm.toFixed(3)),
    batched_total_km: Number(res.batchedTotalKm.toFixed(3)),
    km_saved: savedKm,
    km_saved_pct: savedPct,
    detour_ratio: Number(res.detourRatio.toFixed(3)),
    extra_delay_existing_sec: res.extraDelayForExistingSec,
    stop_sequence: res.routeStops.map((st) => `${st.type}:${st.order_id.slice(0, 4)}`),
  };
});

const compatible = results.filter((r) => r.compatible);
const totalSolo = Number(compatible.reduce((s, r) => s + r.solo_combined_km, 0).toFixed(3));
const totalBatched = Number(compatible.reduce((s, r) => s + r.batched_total_km, 0).toFixed(3));
const totalSaved = Number((totalSolo - totalBatched).toFixed(3));
const totalSavedPct = totalSolo > 0 ? Number(((totalSaved / totalSolo) * 100).toFixed(1)) : 0;

const surgeSchedule = [
  { label: 'normal_supply', waiting: 2, freeSlots: 10, waitSec: 0, basePriority: 10 },
  { label: 'moderate_surge_fresh', waiting: 8, freeSlots: 4, waitSec: 0, basePriority: 10 },
  { label: 'high_surge_fresh', waiting: 20, freeSlots: 4, waitSec: 0, basePriority: 10 },
  { label: 'normal_aged_60s', waiting: 2, freeSlots: 10, waitSec: 60, basePriority: 10 },
  { label: 'high_surge_aged_90s_capped', waiting: 20, freeSlots: 4, waitSec: 90, basePriority: 10 },
  { label: 'reconciler_retry_surge', waiting: 12, freeSlots: 3, waitSec: 45, basePriority: 1 },
].map((x) => {
  const { ratio, multiplier } = computeSurgeMultiplier(x.waiting, x.freeSlots);
  return {
    ...x,
    demand_supply_ratio: ratio,
    surge_multiplier: multiplier,
    job_priority_with_surge: computeDispatchJobPriority({
      basePriority: x.basePriority,
      surgeMultiplier: multiplier,
      waitSeconds: x.waitSec,
      enableSurge: true,
    }),
    job_priority_without_surge: computeDispatchJobPriority({
      basePriority: x.basePriority,
      surgeMultiplier: multiplier,
      waitSeconds: x.waitSec,
      enableSurge: false,
    }),
  };
});

const report = {
  artifact_schema: 'tomato-bonus-deterministic-verification-v1',
  audited_at: new Date().toISOString(),
  note: 'Deterministic evaluation of real production evaluateTwoOrderBatch(), computeSurgeMultiplier(), and computeDispatchJobPriority() functions.',
  b1_batching: {
    thresholds: {
      max_pickup_km: 0.5,
      max_detour_ratio: 1.35,
      max_extra_delay_sec: 600,
    },
    compatible_summary: {
      scenarios: compatible.length,
      total_solo_km: totalSolo,
      total_batched_km: totalBatched,
      total_km_saved: totalSaved,
      total_km_saved_pct: totalSavedPct,
    },
    scenarios: results,
  },
  b2_surge_scheduling: {
    nearest_rider_rule: 'Ascending distanceKm strictly; surge freeSlots breaks exact equal-distance ties only.',
    priority_matrix: surgeSchedule,
  },
};

fs.mkdirSync('docs/benchmarks', { recursive: true });
fs.writeFileSync('docs/benchmarks/bonus-b1-b2-deterministic.json', JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
