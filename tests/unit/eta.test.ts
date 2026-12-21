import { beforeAll, describe, expect, it } from 'vitest';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { calculateEta, haversineKm, isValidGeoPoint } from '../../src/modules/tracking/eta.js';

describe('ETA engine & geospatial bounds', () => {
  beforeAll(() => {
    resetEnvCacheForTests();
    process.env.JWT_SECRET = 'eta-unit-test-secret-must-be-at-least-32-bytes-long!';
    process.env.ETA_ROAD_FACTOR = '1.25';
    process.env.ETA_SPEED_KMH = '20';
    process.env.ETA_PICKUP_BUFFER_SECONDS = '180';
    process.env.ETA_DROPOFF_BUFFER_SECONDS = '60';
    loadEnv();
  });

  it('validates EPSG:3857 Valkey/Redis GEO bounds strictly', () => {
    expect(isValidGeoPoint(28.6139, 77.209)).toBe(true);
    expect(isValidGeoPoint(85.05112878, 180)).toBe(true);
    expect(isValidGeoPoint(-85.05112878, -180)).toBe(true);
    expect(isValidGeoPoint(86, 77)).toBe(false);
    expect(isValidGeoPoint(-86, 77)).toBe(false);
    expect(isValidGeoPoint(28, 181)).toBe(false);
    expect(isValidGeoPoint(Number.NaN, 77)).toBe(false);
  });

  it('computes honest Haversine distances and shorter ETA after pickup', () => {
    const restaurant = { lat: 28.6139, lng: 77.209 };
    const dropoff = { lat: 28.6339, lng: 77.209 }; // ~2.22 km north
    const rider = { lat: 28.6039, lng: 77.209, isOnline: true }; // ~1.11 km south of restaurant

    expect(haversineKm(restaurant.lat, restaurant.lng, dropoff.lat, dropoff.lng)).toBeCloseTo(2.22, 1);

    const beforePickup = calculateEta({ status: 'READY', restaurant, dropoff, riderLocation: rider });
    const afterPickup = calculateEta({ status: 'PICKED_UP', restaurant, dropoff, riderLocation: rider });

    expect(beforePickup.eta_status).toBe('ESTIMATED');
    expect(afterPickup.eta_status).toBe('ESTIMATED');
    expect(beforePickup.eta_seconds!).toBeGreaterThan(afterPickup.eta_seconds!);
  });

  it('never fabricates ETA when unassigned, offline, awaiting acceptance, or cancelled', () => {
    const base = {
      restaurant: { lat: 28.6139, lng: 77.209 },
      dropoff: { lat: 28.6339, lng: 77.209 },
    };

    expect(
      calculateEta({ ...base, status: 'PLACED', riderLocation: null }).eta_seconds,
    ).toBeNull();
    expect(
      calculateEta({ ...base, status: 'READY', riderLocation: null }).eta_status,
    ).toBe('AWAITING_RIDER');
    expect(
      calculateEta({
        ...base,
        status: 'PICKED_UP',
        riderLocation: { lat: 28.62, lng: 77.209, isOnline: false },
      }),
    ).toMatchObject({ eta_seconds: null, eta_status: 'RIDER_OFFLINE' });
    expect(
      calculateEta({ ...base, status: 'CANCELLED', riderLocation: null }).eta_seconds,
    ).toBeNull();
    expect(
      calculateEta({ ...base, status: 'DELIVERED', riderLocation: null }),
    ).toMatchObject({ eta_seconds: 0, eta_status: 'DELIVERED' });
  });
});
