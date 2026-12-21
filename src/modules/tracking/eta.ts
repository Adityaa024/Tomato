import type { OrderStatus } from '../../db/schema.js';
import { getEnv } from '../../config/env.js';

export const REDIS_GEO_MAX_LAT = 85.05112878;
export const REDIS_GEO_MIN_LAT = -85.05112878;
export const EARTH_RADIUS_KM = 6371;

export function isValidGeoPoint(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= REDIS_GEO_MIN_LAT &&
    lat <= REDIS_GEO_MAX_LAT &&
    lng >= -180 &&
    lng <= 180
  );
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.asin(Math.min(1, Math.sqrt(a)));
  return EARTH_RADIUS_KM * c;
}

export interface EtaInput {
  status: OrderStatus;
  restaurant: { lat: number; lng: number };
  dropoff: { lat: number; lng: number };
  riderLocation: { lat: number; lng: number; isOnline: boolean } | null;
}

export interface EtaResult {
  eta_seconds: number | null;
  eta_status:
    | 'ESTIMATED'
    | 'DELIVERED'
    | 'CANCELLED'
    | 'AWAITING_ACCEPTANCE'
    | 'AWAITING_RIDER'
    | 'RIDER_OFFLINE';
  distance_km: number | null;
  method: 'haversine_road_factor' | null;
  road_factor: number | null;
  speed_kmh: number | null;
}

/**
 * Computes an honest, deterministic ETA without fabricating positions or travel times.
 * Returns null eta_seconds when the rider is unassigned or offline (>60s silent).
 */
export function calculateEta(input: EtaInput): EtaResult {
  const env = getEnv();
  const baseNull = (eta_status: EtaResult['eta_status']): EtaResult => ({
    eta_seconds: null,
    eta_status,
    distance_km: null,
    method: null,
    road_factor: null,
    speed_kmh: null,
  });

  if (input.status === 'DELIVERED') {
    return {
      eta_seconds: 0,
      eta_status: 'DELIVERED',
      distance_km: 0,
      method: 'haversine_road_factor',
      road_factor: env.ETA_ROAD_FACTOR,
      speed_kmh: env.ETA_SPEED_KMH,
    };
  }
  if (input.status === 'CANCELLED') return baseNull('CANCELLED');
  if (input.status === 'PLACED' || input.status === 'ACCEPTED') {
    return baseNull('AWAITING_ACCEPTANCE');
  }

  if (!input.riderLocation) return baseNull('AWAITING_RIDER');
  if (!input.riderLocation.isOnline) return baseNull('RIDER_OFFLINE');

  let straightKm: number;
  let serviceBufferSec: number;

  if (input.status === 'READY') {
    const leg1 = haversineKm(
      input.riderLocation.lat,
      input.riderLocation.lng,
      input.restaurant.lat,
      input.restaurant.lng,
    );
    const leg2 = haversineKm(
      input.restaurant.lat,
      input.restaurant.lng,
      input.dropoff.lat,
      input.dropoff.lng,
    );
    straightKm = leg1 + leg2;
    serviceBufferSec = env.ETA_PICKUP_BUFFER_SECONDS + env.ETA_DROPOFF_BUFFER_SECONDS;
  } else {
    // PICKED_UP
    straightKm = haversineKm(
      input.riderLocation.lat,
      input.riderLocation.lng,
      input.dropoff.lat,
      input.dropoff.lng,
    );
    serviceBufferSec = env.ETA_DROPOFF_BUFFER_SECONDS;
  }

  const roadKm = straightKm * env.ETA_ROAD_FACTOR;
  const travelSeconds = (roadKm / env.ETA_SPEED_KMH) * 3600;
  const etaSeconds = Math.max(30, Math.round(travelSeconds + serviceBufferSec));

  return {
    eta_seconds: etaSeconds,
    eta_status: 'ESTIMATED',
    distance_km: Number(roadKm.toFixed(2)),
    method: 'haversine_road_factor',
    road_factor: env.ETA_ROAD_FACTOR,
    speed_kmh: env.ETA_SPEED_KMH,
  };
}
