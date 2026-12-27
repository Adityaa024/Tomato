import { and, eq } from 'drizzle-orm';
import { getEnv } from '../../config/env.js';
import { assignments, orderEvents, orders, riders } from '../../db/schema.js';
import { getDb, getPool } from '../../infra/db.js';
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

const SNAPSHOT_FLUSH_INTERVAL_MS = 500;
const SNAPSHOT_FLUSH_BATCH_SIZE = 250;
const SNAPSHOT_THROTTLE_MS = 15_000;
const MAX_PENDING_SNAPSHOTS = 20_000;

interface PendingSnapshot {
  lat: number;
  lng: number;
  nowMs: number;
  reconnected: boolean;
}

const pendingSnapshots = new Map<string, PendingSnapshot>();
const lastSnapshotQueuedMs = new Map<string, number>();
const activeOrdersInFlight = new Map<string, Promise<string[]>>();
let snapshotTimer: NodeJS.Timeout | null = null;
let snapshotFlushing = false;

function scheduleSnapshotFlush(immediate = false): void {
  if (immediate && !snapshotFlushing) {
    if (snapshotTimer) {
      clearTimeout(snapshotTimer);
      snapshotTimer = null;
    }
    void flushPendingRiderSnapshots();
    return;
  }
  if (snapshotTimer) return;
  snapshotTimer = setTimeout(() => {
    snapshotTimer = null;
    void flushPendingRiderSnapshots();
  }, SNAPSHOT_FLUSH_INTERVAL_MS);
  snapshotTimer.unref?.();
}

/**
 * Drains queued rider GPS fallback snapshots in a single bulk PostgreSQL UPDATE
 * (`unnest`) plus a batched rider_sessions heartbeat upsert, eliminating per-ping
 * connection-pool saturation during synchronized fleet reconnect waves.
 */
export async function flushPendingRiderSnapshots(): Promise<number> {
  if (snapshotFlushing || pendingSnapshots.size === 0) return 0;
  snapshotFlushing = true;
  const entries = Array.from(pendingSnapshots.entries()).slice(0, SNAPSHOT_FLUSH_BATCH_SIZE);
  for (const [id] of entries) pendingSnapshots.delete(id);

  try {
    const ids: string[] = [];
    const lats: number[] = [];
    const lngs: number[] = [];
    const timestamps: string[] = [];
    const reconnectEntries: Array<{ riderId: string; pingTimeMs: number }> = [];

    for (const [id, snap] of entries) {
      ids.push(id);
      lats.push(snap.lat);
      lngs.push(snap.lng);
      timestamps.push(new Date(snap.nowMs).toISOString());
      if (snap.reconnected) {
        reconnectEntries.push({ riderId: id, pingTimeMs: snap.nowMs });
      }
    }

    const pool = getPool();
    await pool.query(
      `
      UPDATE riders AS r
      SET
        last_lat = v.lat,
        last_lng = v.lng,
        last_seen_at = v.ts,
        is_online_hint = true
      FROM unnest($1::uuid[], $2::double precision[], $3::double precision[], $4::timestamptz[])
        AS v(id, lat, lng, ts)
      WHERE r.id = v.id
      `,
      [ids, lats, lngs, timestamps],
    );

    // Batched session heartbeat update for existing open sessions (single SQL statement, zero row-lock storms).
    const env = getEnv();
    await pool.query(
      `
      UPDATE rider_sessions AS s
      SET last_ping_at = v.ts
      FROM unnest($1::uuid[], $2::timestamptz[]) AS v(rider_id, ts)
      WHERE s.rider_id = v.rider_id
        AND s.ended_at IS NULL
        AND v.ts > s.last_ping_at
        AND (EXTRACT(EPOCH FROM (v.ts - s.last_ping_at)) * 1000) <= $3
      `,
      [ids, timestamps, env.RIDER_OFFLINE_SECONDS * 1000],
    );

    // Single bulk INSERT for reconnected riders with no open session (zero per-rider row-lock tx storms).
    if (reconnectEntries.length > 0) {
      const rIds = reconnectEntries.map((r) => r.riderId);
      const rTs = reconnectEntries.map((r) => new Date(r.pingTimeMs).toISOString());
      await pool.query(
        `
        INSERT INTO rider_sessions (rider_id, started_at, last_ping_at)
        SELECT v.id, v.ts, v.ts
        FROM unnest($1::uuid[], $2::timestamptz[]) AS v(id, ts)
        WHERE EXISTS (SELECT 1 FROM riders r WHERE r.id = v.id)
          AND NOT EXISTS (
            SELECT 1 FROM rider_sessions s
            WHERE s.rider_id = v.id AND s.ended_at IS NULL
          )
        ON CONFLICT DO NOTHING
        `,
        [rIds, rTs],
      );
    }
    return entries.length;
  } catch (err) {
    // Re-queue failed snapshot entries (unless superseded by a newer ping) to prevent silent loss.
    for (const [id, snap] of entries) {
      if (!pendingSnapshots.has(id) && pendingSnapshots.size < MAX_PENDING_SNAPSHOTS) {
        pendingSnapshots.set(id, snap);
      }
    }
    logger.warn({ err, batchSize: entries.length }, 'Batched rider DB snapshot flush failed; entries re-queued');
    return 0;
  } finally {
    snapshotFlushing = false;
    if (pendingSnapshots.size > 0) {
      scheduleSnapshotFlush(pendingSnapshots.size >= SNAPSHOT_FLUSH_BATCH_SIZE);
    }
  }
}

function enqueueRiderSnapshot(riderId: string, lat: number, lng: number, nowMs: number, reconnected: boolean): void {
  const prevQueued = lastSnapshotQueuedMs.get(riderId);
  if (!reconnected && prevQueued !== undefined && nowMs - prevQueued < SNAPSHOT_THROTTLE_MS) {
    return;
  }
  if (lastSnapshotQueuedMs.size >= MAX_PENDING_SNAPSHOTS && !lastSnapshotQueuedMs.has(riderId)) {
    const oldestKey = lastSnapshotQueuedMs.keys().next().value;
    if (oldestKey) lastSnapshotQueuedMs.delete(oldestKey);
  }
  lastSnapshotQueuedMs.set(riderId, nowMs);
  if (pendingSnapshots.size >= MAX_PENDING_SNAPSHOTS && !pendingSnapshots.has(riderId)) {
    const oldest = pendingSnapshots.keys().next().value;
    if (oldest) pendingSnapshots.delete(oldest);
  }
  pendingSnapshots.set(riderId, { lat, lng, nowMs, reconnected });
  scheduleSnapshotFlush(pendingSnapshots.size >= SNAPSHOT_FLUSH_BATCH_SIZE);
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

  // Single-flight cold-cache load so burst pings from the same rider never duplicate DB reads.
  const inFlight = activeOrdersInFlight.get(riderId);
  if (inFlight) return inFlight;

  const load = (async () => {
    try {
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
    } finally {
      activeOrdersInFlight.delete(riderId);
    }
  })();

  activeOrdersInFlight.set(riderId, load);
  return load;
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

  // Micro-batched PostgreSQL fallback snapshot + session heartbeat (single bulk UPDATE, zero per-ping pool bomb).
  const reconnected = !wasOnline;
  enqueueRiderSnapshot(riderId, input.lat, input.lng, nowMs, reconnected);

  // Event-driven wake-up when a previously offline rider comes online.
  if (reconnected) {
    const zoneId = `z_${input.lat.toFixed(2)}_${input.lng.toFixed(2)}`;
    void getDispatchQueue()
      .enqueueWakeNearby(
        { zoneId, riderId },
        { singletonKey: `wake:rider:${zoneId}` },
      )
      .catch((err) => {
        logger.warn({ err, riderId }, 'Failed to enqueue wake-nearby job on rider reconnect');
      });
  }

  // Single deduplicated lookup for active orders (shared by reconnect audit + live SSE GPS fanout).
  // During fresh reconnect bursts, cache miss is single-flighted so idle riders stay fast.
  void getActiveOrderIdsForFanout(riderId)
    .then(async (activeOrderIds) => {
      if (activeOrderIds.length === 0) return;
      if (reconnected) {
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
      }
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

function parseHeartbeatMeta(
  serverNowMs: number,
  scoreStr: string | null | undefined,
  meta: Record<string, string>,
  staleSeconds: number,
  offlineSeconds: number,
): RiderHeartbeatStatus {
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

  if (scoreStr === null || scoreStr === undefined) {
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
  const freshness = classifyRiderFreshness(ageMs, staleSeconds, offlineSeconds);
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
 * Fetches heartbeat freshness and last coordinates for many riders in 3 Valkey
 * round-trips (`TIME`, `ZMSCORE`, and a single pipelined `HMGET` batch).
 */
export async function getRiderHeartbeatsBatch(
  riderIds: string[],
  offlineSeconds?: number,
): Promise<Map<string, RiderHeartbeatStatus>> {
  const result = new Map<string, RiderHeartbeatStatus>();
  if (riderIds.length === 0) return result;

  const env = getEnv();
  const offSec = offlineSeconds ?? env.RIDER_OFFLINE_SECONDS;
  const redis = getRedis();

  const [serverNowMs, scores] = await Promise.all([
    getRedisServerTimeMs(),
    redis.zmscore(RedisKeys.ridersHeartbeat, ...riderIds),
  ]);

  const pipe = redis.pipeline();
  for (const id of riderIds) {
    pipe.hmget(RedisKeys.riderMeta(id), 'lat', 'lng', 'accuracy_m', 'speed_mps', 'last_move_ms');
  }
  const replies = await pipe.exec();

  for (let i = 0; i < riderIds.length; i++) {
    const id = riderIds[i]!;
    const reply = replies?.[i];
    const values = reply && !reply[0] ? (reply[1] as Array<string | null> | null) : null;
    const meta: Record<string, string> = {};
    if (values) {
      if (values[0] !== null && values[0] !== undefined) meta.lat = values[0];
      if (values[1] !== null && values[1] !== undefined) meta.lng = values[1];
      if (values[2] !== null && values[2] !== undefined) meta.accuracy_m = values[2];
      if (values[3] !== null && values[3] !== undefined) meta.speed_mps = values[3];
      if (values[4] !== null && values[4] !== undefined) meta.last_move_ms = values[4];
    }
    result.set(id, parseHeartbeatMeta(serverNowMs, scores[i], meta, env.GPS_STALE_SECONDS, offSec));
  }

  return result;
}

export async function getRiderHeartbeatStatus(
  riderId: string,
  offlineSeconds?: number,
): Promise<RiderHeartbeatStatus> {
  const env = getEnv();
  const offSec = offlineSeconds ?? env.RIDER_OFFLINE_SECONDS;
  const redis = getRedis();

  const [serverNowMs, scoreStr, meta] = await Promise.all([
    getRedisServerTimeMs(),
    redis.zscore(RedisKeys.ridersHeartbeat, riderId),
    redis.hgetall(RedisKeys.riderMeta(riderId)),
  ]);

  return parseHeartbeatMeta(serverNowMs, scoreStr, meta, env.GPS_STALE_SECONDS, offSec);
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
    1000,
  );
  if (staleIds.length === 0) return 0;

  // Bounded concurrent atomic Lua eviction (BUG-007): 4x larger batch + 25-wide
  // parallelism without losing race safety against arriving pings.
  let evictedCount = 0;
  const CHUNK_SIZE = 25;
  for (let i = 0; i < staleIds.length; i += CHUNK_SIZE) {
    const chunk = staleIds.slice(i, i + CHUNK_SIZE);
    const results = await Promise.allSettled(chunk.map((id) => evictIfStale(id, offlineSeconds)));
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) evictedCount += 1;
    }
  }
  return evictedCount;
}
