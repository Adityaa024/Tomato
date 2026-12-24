import { and, eq } from 'drizzle-orm';
import { getEnv } from '../../config/env.js';
import { assignments, orderEvents, orders, riders } from '../../db/schema.js';
import { getDb } from '../../infra/db.js';
import { Errors } from '../../infra/errors.js';
import { logger } from '../../infra/logger.js';
import { getDispatchQueue } from '../../infra/queue.js';
import { getRedis, publishJson, RedisChannels, RedisKeys } from '../../infra/redis.js';
import type { AuthClaims } from '../auth/jwt.js';
import { EVICT_IF_STALE_LUA, RECORD_PING_LUA } from './geoScripts.js';
import type {
  RiderLocationBody,
  RiderLocationIgnoredReason,
  RiderLocationResponse,
} from './schemas.js';
import { recordRiderSessionHeartbeat } from './sessions.js';

export interface NearbyRiderCandidate {
  riderId: string;
  distanceKm: number;
  lat: number;
  lng: number;
  ageMs: number;
}

export type GpsStatus = 'ONLINE' | 'STALE' | 'OFFLINE';
export type GpsQuality = 'HIGH' | 'GOOD' | 'POOR' | 'UNKNOWN';

export const MAX_CLIENT_FUTURE_SKEW_MS = 60_000;

export interface RiderFreshness {
  gpsStatus: GpsStatus;
  isOnline: boolean;
  isStale: boolean;
}

export function classifyGpsStatus(ageMs: number | null, staleSeconds: number, offlineSeconds: number): GpsStatus {
  if (ageMs === null) return 'OFFLINE';
  const ageSec = ageMs / 1000;
  if (ageSec > offlineSeconds) return 'OFFLINE';
  if (ageSec > staleSeconds) return 'STALE';
  return 'ONLINE';
}

export function classifyRiderFreshness(
  ageMs: number | null,
  staleSeconds?: number,
  offlineSeconds?: number,
): RiderFreshness {
  const env = getEnv();
  const offSec = offlineSeconds ?? env.RIDER_OFFLINE_SECONDS;
  const staleSec = Math.min(staleSeconds ?? env.GPS_STALE_SECONDS, offSec);
  const gpsStatus = classifyGpsStatus(ageMs, staleSec, offSec);
  return {
    gpsStatus,
    isOnline: gpsStatus !== 'OFFLINE',
    isStale: gpsStatus !== 'ONLINE',
  };
}

export function classifyGpsQuality(accuracyM: number | null | undefined): GpsQuality {
  if (accuracyM === null || accuracyM === undefined || !Number.isFinite(accuracyM)) return 'UNKNOWN';
  if (accuracyM <= 25) return 'HIGH';
  if (accuracyM <= 100) return 'GOOD';
  return 'POOR';
}

export interface RiderHeartbeatStatus {
  isOnline: boolean;
  isStale: boolean;
  gpsStatus: GpsStatus;
  gpsQuality: GpsQuality;
  ageMs: number | null;
  lat: number | null;
  lng: number | null;
  serverNowMs: number;
  stationarySeconds?: number | null;
  accuracyM?: number | null;
  speedMps?: number | null;
}

export async function invalidateRiderActiveOrdersCache(riderId: string): Promise<void> {
  try {
    await getRedis().del(RedisKeys.riderActiveOrders(riderId));
  } catch {
    // Non-fatal: cache has short TTL (30s) and SSE hub enforces assignment ownership defense-in-depth.
  }
}

async function getActiveOrderIdsForFanout(riderId: string): Promise<string[]> {
  const redis = getRedis();
  const key = RedisKeys.riderActiveOrders(riderId);
  try {
    const cached = await redis.get(key);
    if (cached === '__none__') return [];
    if (cached !== null) {
      const parsed = JSON.parse(cached) as unknown;
      if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === 'string');
    }
  } catch {
    // Fall through to authoritative PostgreSQL lookup.
  }

  const rows = await getDb()
    .select({ orderId: assignments.orderId })
    .from(assignments)
    .where(and(eq(assignments.riderId, riderId), eq(assignments.state, 'ACTIVE')));
  const orderIds = rows.map((r) => r.orderId);

  try {
    await redis.set(key, orderIds.length === 0 ? '__none__' : JSON.stringify(orderIds), 'EX', 30);
  } catch {
    // Non-fatal cache population.
  }
  return orderIds;
}

export async function getRedisServerTimeMs(): Promise<number> {
  const redis = getRedis();
  const res = (await redis.time()) as unknown as [string | number, string | number];
  return Number(res[0]) * 1000 + Math.floor(Number(res[1]) / 1000);
}

/**
 * Ingests a rider's GPS heartbeat into Valkey GEO + heartbeat ZSET atomically.
 * Throttles PostgreSQL snapshot writes to at most once every 15s per rider.
 */
export async function recordRiderLocation(params: {
  claims: AuthClaims;
  riderId: string;
  input: RiderLocationBody;
}): Promise<RiderLocationResponse> {
  const { claims, riderId, input } = params;
  const env = getEnv();

  if (claims.role === 'rider') {
    if (claims.riderId !== riderId) {
      throw Errors.forbidden(
        'FORBIDDEN_RIDER_ACCESS',
        'Riders may only update their own location',
      );
    }
  } else if (claims.role !== 'admin') {
    throw Errors.forbidden('FORBIDDEN_ROLE', 'Only riders or admins can update rider locations');
  } else {
    const db = getDb();
    const [exists] = await db
      .select({ id: riders.id })
      .from(riders)
      .where(eq(riders.id, riderId))
      .limit(1);
    if (!exists) {
      throw Errors.notFound('RIDER_NOT_FOUND', `Rider ${riderId} not found`);
    }
  }

  const offlineMs = env.RIDER_OFFLINE_SECONDS * 1000;
  const redis = getRedis();

  let nowMs: number;
  let wasOnline: boolean;
  let accepted: boolean;
  let statusCode: number;
  let reasonCode: string;
  try {
    const result = (await redis.eval(
      RECORD_PING_LUA,
      4,
      RedisKeys.ridersGeo,
      RedisKeys.ridersHeartbeat,
      RedisKeys.riderMeta(riderId),
      RedisChannels.opsDispatch(),
      riderId,
      String(input.lng),
      String(input.lat),
      String(offlineMs),
      input.speed_mps !== undefined ? String(input.speed_mps) : '',
      input.heading !== undefined ? String(input.heading) : '',
      input.accuracy_m !== undefined ? String(input.accuracy_m) : '',
      '3600',
      input.client_timestamp_ms !== undefined ? String(input.client_timestamp_ms) : '',
      String(MAX_CLIENT_FUTURE_SKEW_MS),
    )) as [number | string, number | string, number | string, string];

    nowMs = Number(result[0]);
    wasOnline = Number(result[1]) === 1;
    statusCode = Number(result[2]);
    reasonCode = String(result[3] ?? '');
    accepted = statusCode === 1;
  } catch (err) {
    logger.error({ err, riderId }, 'Failed to record rider location in Valkey/Redis');
    throw Errors.serviceUnavailable(
      'LOCATION_STORE_UNAVAILABLE',
      'Rider location store is temporarily unavailable',
    );
  }

  if (statusCode < 0) {
    throw Errors.unprocessable(
      'INVALID_CLIENT_TIMESTAMP',
      'client_timestamp_ms must be positive and not more than 60 seconds ahead of server time',
    );
  }

  if (!accepted) {
    const ignoredReason: RiderLocationIgnoredReason =
      reasonCode === 'DUPLICATE_TIMESTAMP'
        ? 'DUPLICATE_TIMESTAMP'
        : reasonCode === 'EXPIRED_CLIENT_TIMESTAMP'
          ? 'EXPIRED_CLIENT_TIMESTAMP'
          : 'OUT_OF_ORDER';
    return {
      ok: true,
      rider_id: riderId,
      received_at_ms: nowMs,
      is_online: wasOnline,
      reconnected: false,
      accepted: false,
      ignored_reason: ignoredReason,
    };
  }

  // Throttled PostgreSQL fallback snapshot + session heartbeat (max 1 write per 15s per rider).
  void redis
    .set(RedisKeys.riderDbFlush(riderId), '1', 'EX', 15, 'NX')
    .then(async (acquired) => {
      if (acquired !== 'OK') return;
      await Promise.all([
        getDb()
          .update(riders)
          .set({
            lastLat: input.lat,
            lastLng: input.lng,
            lastSeenAt: new Date(nowMs),
            isOnlineHint: true,
          })
          .where(eq(riders.id, riderId)),
        recordRiderSessionHeartbeat({
          riderId,
          pingTimeMs: nowMs,
          offlineSeconds: env.RIDER_OFFLINE_SECONDS,
        }),
      ]);
    })
    .catch((err) => {
      logger.warn({ err, riderId }, 'Throttled rider DB snapshot write failed');
    });

  // Event-driven wake-up when a previously offline rider comes online.
  const reconnected = !wasOnline;
  if (reconnected) {
    // Always open/rotate durable session on reconnect even if 15s flush lock was held.
    void recordRiderSessionHeartbeat({
      riderId,
      pingTimeMs: nowMs,
      offlineSeconds: env.RIDER_OFFLINE_SECONDS,
    }).catch((err) => {
      logger.warn({ err, riderId }, 'Failed to record rider session on reconnect');
    });
    const zoneId = `z_${input.lat.toFixed(2)}_${input.lng.toFixed(2)}`;
    void getDispatchQueue()
      .enqueueWakeNearby(
        { zoneId, riderId },
        { singletonKey: `wake:rider:${zoneId}` },
      )
      .catch((err) => {
        logger.warn({ err, riderId }, 'Failed to enqueue wake-nearby job on rider reconnect');
      });

    // Clear any in-transit offline review flag and record audit event on active orders.
    void getActiveOrderIdsForFanout(riderId)
      .then(async (activeOrderIds) => {
        if (activeOrderIds.length === 0) return;
        const db = getDb();
        for (const oid of activeOrderIds) {
          await redis.del(RedisKeys.recoveryFlag(oid, riderId)).catch(() => {});
          const [ord] = await db
            .select({ status: orders.status, version: orders.version, lastDispatchReason: orders.lastDispatchReason })
            .from(orders)
            .where(eq(orders.id, oid))
            .limit(1);
          if (!ord) continue;
          if (ord.lastDispatchReason === 'IN_TRANSIT_RIDER_OFFLINE') {
            await db
              .update(orders)
              .set({ lastDispatchReason: 'RIDER_RECONNECTED', updatedAt: new Date(nowMs) })
              .where(eq(orders.id, oid));
          }
          await db.insert(orderEvents).values({
            orderId: oid,
            eventType: 'RIDER_RECONNECTED',
            fromStatus: ord.status,
            toStatus: ord.status,
            actorId: claims.actorId,
            actorRole: claims.role,
            orderVersion: ord.version,
            metadataJson: {
              rider_id: riderId,
              reason: 'Rider resumed GPS heartbeats after offline window',
            },
          });
        }
      })
      .catch((err) => {
        logger.warn({ err, riderId }, 'Failed to record rider reconnect event on active order');
      });
  }

  // Publish live GPS update ONLY to orders currently linked via an ACTIVE assignment.
  // Uses short-TTL Valkey cache (invalidated immediately on assign/deliver/cancel/reassign)
  // so idle riders sending 5s GPS pings generate zero PostgreSQL reads.
  void getActiveOrderIdsForFanout(riderId)
    .then(async (activeOrderIds) => {
      if (activeOrderIds.length === 0) return;
      await Promise.all(
        activeOrderIds.map((orderId) =>
          publishJson(RedisChannels.order(orderId), {
            type: 'location',
            order_id: orderId,
            rider_id: riderId,
            lat: input.lat,
            lng: input.lng,
            ts_ms: nowMs,
            is_online: true,
            is_stale: false,
          }),
        ),
      );
    })
    .catch((err) => {
      logger.warn({ err, riderId }, 'Failed to fan out rider GPS to active order channels');
    });

  return {
    ok: true,
    rider_id: riderId,
    received_at_ms: nowMs,
    is_online: true,
    reconnected,
    accepted: true,
    ignored_reason: null,
  };
}

/**
 * Race-safe eviction: removes a rider from riders:geo ONLY if its heartbeat
 * is still stale according to Valkey server TIME at execution instant.
 */
export async function evictIfStale(riderId: string, offlineSeconds?: number): Promise<boolean> {
  const env = getEnv();
  const offlineMs = (offlineSeconds ?? env.RIDER_OFFLINE_SECONDS) * 1000;
  const redis = getRedis();
  const evicted = (await redis.eval(
    EVICT_IF_STALE_LUA,
    2,
    RedisKeys.ridersGeo,
    RedisKeys.ridersHeartbeat,
    riderId,
    String(offlineMs),
  )) as number | string;
  return Number(evicted) === 1;
}

/**
 * Searches Valkey GEO for riders within radiusKm sorted ascending by distance,
 * filters out stale heartbeats (> offlineSeconds), and lazily triggers atomic
 * eviction for any stale members encountered.
 *
 * Intentionally avoids a tight COUNT cap so full or offline nearby riders
 * cannot hide eligible riders farther out in the same radius.
 */
export async function searchFreshNearbyRiders(params: {
  lat: number;
  lng: number;
  radiusKm: number;
  offlineSeconds?: number;
}): Promise<NearbyRiderCandidate[]> {
  const env = getEnv();
  const offlineMs = (params.offlineSeconds ?? env.RIDER_OFFLINE_SECONDS) * 1000;
  const redis = getRedis();

  const raw = (await redis.geosearch(
    RedisKeys.ridersGeo,
    'FROMLONLAT',
    params.lng,
    params.lat,
    'BYRADIUS',
    params.radiusKm,
    'km',
    'ASC',
    'WITHDIST',
    'WITHCOORD',
  )) as Array<[string, string, [string, string]]>;

  if (!raw || raw.length === 0) return [];

  const memberIds = raw.map((entry) => entry[0]);
  const [serverNowMs, scores] = await Promise.all([
    getRedisServerTimeMs(),
    redis.zmscore(RedisKeys.ridersHeartbeat, ...memberIds),
  ]);

  const fresh: NearbyRiderCandidate[] = [];
  const staleIds: string[] = [];

  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i]!;
    const riderId = entry[0];
    const distanceKm = Number(entry[1]);
    const lng = Number(entry[2][0]);
    const lat = Number(entry[2][1]);
    const scoreStr = scores[i];

    if (scoreStr === null || scoreStr === undefined) {
      staleIds.push(riderId);
      continue;
    }
    const ageMs = serverNowMs - Number(scoreStr);
    if (ageMs > offlineMs) {
      staleIds.push(riderId);
      continue;
    }
    fresh.push({ riderId, distanceKm, lat, lng, ageMs: Math.max(0, ageMs) });
  }

  // Lazy atomic cleanup — never races a fresh ping because Lua re-checks TIME & ZSCORE.
  if (staleIds.length > 0) {
    void Promise.allSettled(staleIds.map((id) => evictIfStale(id, params.offlineSeconds)));
  }

  return fresh;
}

export async function getRiderHeartbeatStatus(
  riderId: string,
  offlineSeconds?: number,
): Promise<RiderHeartbeatStatus> {
  const env = getEnv();
  const offlineMs = (offlineSeconds ?? env.RIDER_OFFLINE_SECONDS) * 1000;
  const redis = getRedis();

  const [serverNowMs, scoreStr, meta] = await Promise.all([
    getRedisServerTimeMs(),
    redis.zscore(RedisKeys.ridersHeartbeat, riderId),
    redis.hgetall(RedisKeys.riderMeta(riderId)),
  ]);

  const lat = meta.lat !== undefined ? Number(meta.lat) : null;
  const lng = meta.lng !== undefined ? Number(meta.lng) : null;
  const accuracyRaw = meta.accuracy_m !== undefined && meta.accuracy_m !== '' ? Number(meta.accuracy_m) : null;
  const speedRaw = meta.speed_mps !== undefined && meta.speed_mps !== '' ? Number(meta.speed_mps) : null;
  const accuracyM = accuracyRaw !== null && Number.isFinite(accuracyRaw) ? accuracyRaw : null;
  const speedMps = speedRaw !== null && Number.isFinite(speedRaw) ? speedRaw : null;
  const lastMoveMs = meta.last_move_ms !== undefined ? Number(meta.last_move_ms) : null;
  const stationarySeconds =
    lastMoveMs !== null && Number.isFinite(lastMoveMs)
      ? Math.max(0, Math.round((serverNowMs - lastMoveMs) / 1000))
      : null;

  if (scoreStr === null) {
    return {
      isOnline: false,
      isStale: true,
      gpsStatus: 'OFFLINE',
      gpsQuality: classifyGpsQuality(accuracyM),
      ageMs: null,
      lat,
      lng,
      serverNowMs,
      stationarySeconds: null,
      accuracyM,
      speedMps,
    };
  }
  const ageMs = Math.max(0, serverNowMs - Number(scoreStr));
  const freshness = classifyRiderFreshness(
    ageMs,
    env.GPS_STALE_SECONDS,
    offlineSeconds ?? env.RIDER_OFFLINE_SECONDS,
  );
  return {
    isOnline: freshness.isOnline,
    isStale: freshness.isStale,
    gpsStatus: freshness.gpsStatus,
    gpsQuality: classifyGpsQuality(accuracyM),
    ageMs,
    lat,
    lng,
    serverNowMs,
    stationarySeconds: freshness.isOnline ? stationarySeconds : null,
    accuracyM,
    speedMps,
  };
}

/**
 * Periodic sweep for riders silent past the offline cutoff.
 * Uses evictIfStale Lua so a ping arriving concurrently is never dropped.
 */
export async function sweepStaleRiders(offlineSeconds?: number): Promise<number> {
  const env = getEnv();
  const offlineMs = (offlineSeconds ?? env.RIDER_OFFLINE_SECONDS) * 1000;
  const redis = getRedis();
  const nowMs = await getRedisServerTimeMs();
  const cutoffScore = nowMs - offlineMs;

  const staleIds = await redis.zrangebyscore(
    RedisKeys.ridersHeartbeat,
    '-inf',
    `(${cutoffScore}`,
    'LIMIT',
    0,
    250,
  );
  if (staleIds.length === 0) return 0;

  let evictedCount = 0;
  for (const id of staleIds) {
    const evicted = await evictIfStale(id, offlineSeconds);
    if (evicted) evictedCount += 1;
  }
  return evictedCount;
}
