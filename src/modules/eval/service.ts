import { randomUUID } from 'node:crypto';
import { getDb } from '../../infra/db.js';
import { getRedis, RedisKeys } from '../../infra/redis.js';
import { restaurants, riders, users } from '../../db/schema.js';
import { signAccessToken } from '../auth/jwt.js';
import { REDIS_GEO_MAX_LAT, REDIS_GEO_MIN_LAT } from '../tracking/eta.js';
import type { EvalActorsRequest, EvalActorsResponse } from './schemas.js';

function clampLat(lat: number): number {
  return Math.max(REDIS_GEO_MIN_LAT, Math.min(REDIS_GEO_MAX_LAT, lat));
}

function wrapLng(lng: number): number {
  if (lng > 180) return lng - 360;
  if (lng < -180) return lng + 360;
  return lng;
}

/**
 * Deterministic small offset (~0.2 - 1.2 km) around `near` so eval restaurants
 * and default customer drop-off locations are realistic without random flakiness.
 */
function offsetCoord(
  lat: number,
  lng: number,
  index: number,
  scaleDeg = 0.008,
): { lat: number; lng: number } {
  const angle = (index * 2.399963229728653) % (Math.PI * 2); // golden angle
  const radius = scaleDeg * Math.sqrt((index + 1) / 16);
  const capped = Math.min(radius, scaleDeg * 1.5);
  return {
    lat: clampLat(lat + Math.sin(angle) * capped),
    lng: wrapLng(lng + Math.cos(angle) * capped),
  };
}

function zoneIdForCoords(lat: number, lng: number): string {
  return `z_${lat.toFixed(2)}_${lng.toFixed(2)}`;
}

/**
 * Provisions persisted actors in bulk within a single PostgreSQL transaction.
 * Per approved blueprint policy:
 * - Restaurants are placed near `near` with real coordinates & zone IDs.
 * - Customers store default delivery coordinates near `near`.
 * - Riders start offline with NO heartbeat until their first POST /api/riders/:id/location ping.
 */
export async function provisionEvalActors(input: EvalActorsRequest): Promise<EvalActorsResponse> {
  const db = getDb();
  const batchTag = randomUUID().slice(0, 8);

  const riderUserRows = Array.from({ length: input.riders }, (_, i) => ({
    id: randomUUID(),
    role: 'rider' as const,
    name: `Eval Rider ${batchTag}-${i + 1}`,
    defaultLat: input.near.lat,
    defaultLng: input.near.lng,
  }));

  const restaurantUserRows = Array.from({ length: input.restaurants }, (_, i) => ({
    id: randomUUID(),
    role: 'restaurant' as const,
    name: `Eval Restaurant Owner ${batchTag}-${i + 1}`,
    defaultLat: input.near.lat,
    defaultLng: input.near.lng,
  }));

  const customerUserRows = Array.from({ length: input.customers }, (_, i) => {
    const pos = offsetCoord(input.near.lat, input.near.lng, i, 0.009);
    return {
      id: randomUUID(),
      role: 'customer' as const,
      name: `Eval Customer ${batchTag}-${i + 1}`,
      defaultLat: pos.lat,
      defaultLng: pos.lng,
    };
  });

  const riderRows = riderUserRows.map((u) => ({
    id: randomUUID(),
    userId: u.id,
    capacity: input.rider_capacity,
    activeCount: 0,
    reservedCount: 0,
    isOnlineHint: false,
  }));

  const restaurantRows = restaurantUserRows.map((u, i) => {
    const pos = offsetCoord(input.near.lat, input.near.lng, i, 0.006);
    return {
      id: randomUUID(),
      ownerUserId: u.id,
      name: `Eval Kitchen ${batchTag}-${i + 1}`,
      lat: pos.lat,
      lng: pos.lng,
      zoneId: zoneIdForCoords(pos.lat, pos.lng),
      isActive: true,
    };
  });

  await db.transaction(async (tx) => {
    const allUsers = [...riderUserRows, ...restaurantUserRows, ...customerUserRows];
    if (allUsers.length > 0) {
      await tx.insert(users).values(allUsers);
    }
    if (riderRows.length > 0) {
      await tx.insert(riders).values(riderRows);
    }
    if (restaurantRows.length > 0) {
      await tx.insert(restaurants).values(restaurantRows);
    }
  });

  const [signedRiders, signedRestaurants, signedCustomers] = await Promise.all([
    Promise.all(
      riderRows.map(async (r) => ({
        id: r.id,
        token: await signAccessToken({ actorId: r.userId, role: 'rider', riderId: r.id }, '24h'),
        capacity: r.capacity,
      })),
    ),
    Promise.all(
      restaurantRows.map(async (s) => ({
        id: s.id,
        token: await signAccessToken(
          { actorId: s.ownerUserId, role: 'restaurant', restaurantIds: [s.id] },
          '24h',
        ),
      })),
    ),
    Promise.all(
      customerUserRows.map(async (c) => ({
        id: c.id,
        token: await signAccessToken({ actorId: c.id, role: 'customer' }, '24h'),
      })),
    ),
  ]);

  if (riderRows.length > 0) {
    // Prime brand-new riders (guaranteed 0 assignments) so initial GPS bursts skip PG cold-start lookups.
    try {
      const pipe = getRedis().pipeline();
      for (const r of riderRows) {
        pipe.set(RedisKeys.riderActiveOrders(r.id), '__none__', 'EX', 30);
      }
      await pipe.exec();
    } catch {
      // Non-fatal: cache miss falls back cleanly to PostgreSQL.
    }
  }

  return {
    riders: signedRiders,
    restaurants: signedRestaurants,
    customers: signedCustomers,
  };
}
