import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { jwtVerify } from 'jose';
import { z } from 'zod/v4';
import { getEnv } from '../../config/env.js';
import type { UserRole } from '../../db/schema.js';
import { Errors } from '../../infra/errors.js';
import { registerEmptyBodyParsers } from '../../infra/bodylessPost.js';
import { logger } from '../../infra/logger.js';
import { RedisChannels } from '../../infra/redis.js';
import { authenticateRequest, extractBearerToken } from '../auth/guard.js';
import { verifyAccessToken, type AuthClaims } from '../auth/jwt.js';
import { getRiderHeartbeatStatus } from '../locations/service.js';
import { orderIdParamSchema } from '../orders/schemas.js';
import { TERMINAL_STATUSES } from '../orders/stateMachine.js';
import { calculateEta } from './eta.js';
import {
  authorizeTrackingOrder,
  buildTrackingSnapshot,
  getActiveBatchStopsForEta,
  getLatestOrderEventId,
  getReplayableOrderEvents,
} from './service.js';
import { consumeSseTicket, issueSseTicket, sseHub } from './sseHub.js';

const MAX_GLOBAL_SSE_CLIENTS = 2000;
const SOFT_BACKPRESSURE_BYTES = 64 * 1024;
const HARD_BACKPRESSURE_BYTES = 256 * 1024;
const KEEPALIVE_MS = 15_000;
const OFFLINE_CHECK_MS = 2_000; // Lightweight heartbeat check so offline fires promptly after 60s

const VALID_ROLES = new Set<UserRole>(['customer', 'restaurant', 'rider', 'admin']);

interface StreamAuthResult {
  claims: AuthClaims;
  expEpochSec: number | null;
}

async function authenticateStreamRequest(params: {
  bearerToken: string | null;
  ticket: string | undefined;
  orderId: string;
}): Promise<StreamAuthResult> {
  const env = getEnv();

  if (params.bearerToken) {
    try {
      const { payload } = await jwtVerify(
        params.bearerToken,
        new TextEncoder().encode(env.JWT_SECRET),
        {
          algorithms: ['HS256'],
          issuer: env.JWT_ISSUER,
          audience: env.JWT_AUDIENCE,
        },
      );
      const sub = payload.sub;
      const role = payload.role;
      if (typeof sub !== 'string' || typeof role !== 'string' || !VALID_ROLES.has(role as UserRole)) {
        throw Errors.unauthorized('INVALID_TOKEN', 'Authentication token is invalid');
      }
      const claims: AuthClaims = {
        actorId: sub,
        role: role as UserRole,
        riderId: typeof payload.rider_id === 'string' ? payload.rider_id : undefined,
        restaurantIds: Array.isArray(payload.restaurant_ids)
          ? payload.restaurant_ids.filter((x): x is string => typeof x === 'string')
          : undefined,
      };
      return {
        claims,
        expEpochSec: typeof payload.exp === 'number' ? payload.exp : null,
      };
    } catch (err) {
      if (err instanceof Error && err.name === 'AppError') throw err;
      throw Errors.unauthorized('INVALID_TOKEN', 'Authentication token is invalid or expired');
    }
  }

  if (params.ticket) {
    const consumed = await consumeSseTicket(params.ticket);
    if (!consumed || consumed.orderId !== params.orderId) {
      throw Errors.unauthorized('INVALID_SSE_TICKET', 'SSE tracking ticket is invalid, expired, or already used');
    }
    return {
      claims: {
        actorId: consumed.actorId,
        role: consumed.role as UserRole,
        riderId: consumed.riderId,
        restaurantIds: consumed.restaurantIds,
      },
      expEpochSec: null, // Ticket itself already consumed single-use
    };
  }

  throw Errors.unauthorized('MISSING_TOKEN', 'Authorization: Bearer <token> header or single-use ticket is required');
}

export function formatSseFrame(id: number | undefined, event: string, data: unknown): string {
  const idLine = id && Number.isSafeInteger(id) && id > 0 ? `id: ${id}\n` : '';
  return `${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export const trackingRoutes: FastifyPluginAsyncZod = async (app) => {
  await app.register(async (scoped) => {
    const bodyless = registerEmptyBodyParsers(scoped);

    bodyless.post(
      '/api/orders/:id/track-ticket',
      {
        onRequest: authenticateRequest,
        schema: {
          tags: ['Tracking'],
          summary: 'Exchange a Bearer JWT for a single-use 20-second SSE ticket (for browser EventSource)',
          security: [{ bearerAuth: [] }],
          params: orderIdParamSchema,
          response: {
            200: z.object({
              ticket: z.string(),
              expires_in_seconds: z.number().int(),
            }),
          },
        },
      },
      async (req) => {
        const claims = req.auth!;
        await authorizeTrackingOrder(claims, req.params.id);
        return issueSseTicket({
          orderId: req.params.id,
          actorId: claims.actorId,
          role: claims.role,
          riderId: claims.riderId,
          restaurantIds: claims.restaurantIds,
        });
      },
    );
  });

  app.get(
    '/api/orders/:id/track',
    {
      onRequest: async (req) => {
        const bearer = extractBearerToken(req);
        if (bearer) {
          await verifyAccessToken(bearer);
          return;
        }
        const qIndex = req.url.indexOf('?');
        const ticket =
          qIndex >= 0 ? new URLSearchParams(req.url.slice(qIndex + 1)).get('ticket') : null;
        if (!ticket) {
          throw Errors.unauthorized(
            'MISSING_TOKEN',
            'Valid Bearer token or tracking SSE ticket required',
          );
        }
      },
      schema: {
        tags: ['Tracking'],
        summary: 'Subscribe to live order status, assigned rider GPS, and dynamic ETA via Server-Sent Events',
        description:
          'Server-Sent Events (`text/event-stream`) stream emitting `snapshot`, `replay`, `status`, `dispatch`, `location`, `eta`, `rider_offline`, `auth_expired`, and terminal `done` events. Authenticate via `Authorization: Bearer <jwt>` or a single-use 20-second `?ticket=` from `POST /api/orders/:id/track-ticket`. Reconnect semantics: if a valid `Last-Event-ID` header matching an event on this exact order is provided, up to 50 missed durable lifecycle events are replayed as `event: replay` before sending the authoritative `snapshot` event (hydrated from PostgreSQL + Valkey with `id:` set to the latest durable order event ID). Invalid or cross-order cursors fall back cleanly to `snapshot`.',
        security: [{ bearerAuth: [] }],
        params: orderIdParamSchema,
        querystring: z.object({
          ticket: z.string().min(16).max(128).optional(),
        }),
      },
    },
    async (req, reply) => {
      const orderId = req.params.id;
      const env = getEnv();

      // 1. Authenticate & authorize BEFORE hijacking the HTTP response so errors return normal 401/403 JSON.
      const streamAuth = await authenticateStreamRequest({
        bearerToken: extractBearerToken(req),
        ticket: req.query.ticket,
        orderId,
      });
      await authorizeTrackingOrder(streamAuth.claims, orderId);

      if (sseHub.getActiveListenerCount() >= MAX_GLOBAL_SSE_CLIENTS) {
        throw Errors.serviceUnavailable(
          'SSE_CAPACITY_REACHED',
          'Tracking gateway is temporarily at stream capacity; please retry',
        );
      }

      // 2. Hijack raw response and write SSE headers (preserving @fastify/cors headers).
      reply.hijack();
      const rawRes = reply.raw;
      const corsHeaders: Record<string, string | string[] | number> = {};
      for (const [k, v] of Object.entries(reply.getHeaders())) {
        if (v !== undefined) corsHeaders[k] = v;
      }
      rawRes.writeHead(200, {
        ...corsHeaders,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      rawRes.flushHeaders();

      let closed = false;
      let lastVersion = 0;
      let currentStatus = '';
      let currentRiderId: string | null = null;
      let lastKnownLocation: { lat: number; lng: number; updatedAt: string | null } | null = null;
      let lastOfflineNotified = false;
      let restaurantCoords: { lat: number; lng: number } | null = null;
      let dropoffCoords: { lat: number; lng: number } | null = null;
      let internalBatchStops: Array<{ type: string; order_id: string; lat: number; lng: number }> | null = null;
      let bootstrapping = true;
      const preSnapshotBuffer: Array<Record<string, unknown>> = [];

      let subHandle: { unsubscribe(): Promise<void> } | null = null;
      let keepaliveTimer: NodeJS.Timeout | null = null;
      let offlineTimer: NodeJS.Timeout | null = null;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (keepaliveTimer) clearInterval(keepaliveTimer);
        if (offlineTimer) clearInterval(offlineTimer);
        if (subHandle) {
          const handle = subHandle;
          subHandle = null;
          void handle.unsubscribe();
        }
        try {
          if (!rawRes.writableEnded) rawRes.end();
        } catch {
          // ignore socket close races
        }
      };

      const safeWrite = (event: string, data: unknown, droppable = false, explicitId?: number): boolean => {
        if (closed || rawRes.writableEnded || rawRes.destroyed) return false;
        if (rawRes.writableLength > HARD_BACKPRESSURE_BYTES) {
          logger.warn({ orderId }, 'Closing slow SSE consumer exceeding hard buffer cap');
          cleanup();
          return false;
        }
        if (droppable && rawRes.writableLength > SOFT_BACKPRESSURE_BYTES) {
          return false; // Shed stale GPS frames rather than growing unbounded RAM
        }
        const frameId = explicitId && Number.isSafeInteger(explicitId) && explicitId > 0 ? explicitId : undefined;
        try {
          rawRes.write(formatSseFrame(frameId, event, data));
          return true;
        } catch {
          cleanup();
          return false;
        }
      };

      const rawLastEventIdHeader = req.headers['last-event-id'];
      const parsedLastEventId =
        typeof rawLastEventIdHeader === 'string' && /^\d+$/.test(rawLastEventIdHeader.trim())
          ? Number(rawLastEventIdHeader.trim())
          : 0;

      const emitSnapshot = async (withReplay = false) => {
        const snap = await buildTrackingSnapshot(orderId, streamAuth.claims.role);
        if (!snap || closed) return;
        const replay = await getReplayableOrderEvents(
          orderId,
          withReplay ? parsedLastEventId : 0,
          50,
          snap.version,
        );
        if (closed) return;

        if (withReplay && replay.events.length > 0) {
          for (const ev of replay.events) {
            if (closed) return;
            safeWrite('replay', ev, false, ev.id);
          }
        }

        lastVersion = Math.max(lastVersion, snap.version);
        currentStatus = snap.status;
        currentRiderId = snap.assigned_rider_id;
        restaurantCoords = { lat: snap.restaurant.lat, lng: snap.restaurant.lng };
        dropoffCoords = { lat: snap.dropoff.lat, lng: snap.dropoff.lng };
        internalBatchStops = await getActiveBatchStopsForEta(snap.batch_id);
        if (snap.rider_location) {
          lastKnownLocation = {
            lat: snap.rider_location.lat,
            lng: snap.rider_location.lng,
            updatedAt: snap.rider_location.updated_at,
          };
          lastOfflineNotified = !snap.rider_location.is_online;
        } else {
          lastKnownLocation = null;
          lastOfflineNotified = false;
        }

        safeWrite('snapshot', snap, false, replay.latestEventId ?? undefined);

        if (TERMINAL_STATUSES.has(snap.status as 'DELIVERED' | 'CANCELLED')) {
          safeWrite('done', { order_id: orderId, status: snap.status, version: snap.version });
          cleanup();
        }
      };

      const handleEvent = async (evt: Record<string, unknown>) => {
        if (closed) return;
        const type = typeof evt.type === 'string' ? evt.type : 'message';

        // Enforce JWT expiration on long-lived connections.
        if (streamAuth.expEpochSec !== null && Math.floor(Date.now() / 1000) >= streamAuth.expEpochSec) {
          safeWrite('auth_expired', { order_id: orderId, message: 'JWT expired; reconnect with fresh token' });
          cleanup();
          return;
        }

        if (type === 'location') {
          const eventRiderId = typeof evt.rider_id === 'string' ? evt.rider_id : null;
          // Defense-in-depth: never leak GPS from a rider no longer assigned to this order!
          if (!currentRiderId || eventRiderId !== currentRiderId) return;
          if (currentStatus === 'DELIVERED' || currentStatus === 'CANCELLED') return;

          const lat = Number(evt.lat);
          const lng = Number(evt.lng);
          const tsMs = Number(evt.ts_ms);
          if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;

          const updatedAt = Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : new Date().toISOString();
          lastKnownLocation = { lat, lng, updatedAt };
          lastOfflineNotified = false;

          safeWrite(
            'location',
            {
              order_id: orderId,
              rider_id: eventRiderId,
              lat,
              lng,
              is_online: true,
              is_stale: false,
              gps_status: 'ONLINE',
              updated_at: updatedAt,
            },
            true,
          );

          if (restaurantCoords && dropoffCoords) {
            const eta = calculateEta({
              status: currentStatus as 'READY' | 'PICKED_UP',
              restaurant: restaurantCoords,
              dropoff: dropoffCoords,
              riderLocation: { lat, lng, isOnline: true },
              batchStops: internalBatchStops,
              targetOrderId: orderId,
            });
            safeWrite('eta', { order_id: orderId, ...eta, updated_at: updatedAt }, true);
          }
          return;
        }

        if (type === 'status' || type === 'dispatch') {
          const evtVersion = typeof evt.version === 'number' ? evt.version : null;
          // Suppress strictly older events so state never rewinds.
          if (evtVersion !== null && evtVersion < lastVersion) return;

          // Reconcile full authoritative state, then cap latestEventId to snap.version so frame ID never runs ahead.
          const snap = await buildTrackingSnapshot(orderId, streamAuth.claims.role);
          if (!snap || closed) return;
          if (snap.version < lastVersion) return;
          const latestEventId = await getLatestOrderEventId(orderId, snap.version);
          if (closed) return;

          lastVersion = snap.version;
          const prevStatus = currentStatus;
          currentStatus = snap.status;
          currentRiderId = snap.assigned_rider_id;
          restaurantCoords = { lat: snap.restaurant.lat, lng: snap.restaurant.lng };
          dropoffCoords = { lat: snap.dropoff.lat, lng: snap.dropoff.lng };
          internalBatchStops = await getActiveBatchStopsForEta(snap.batch_id);
          if (snap.rider_location) {
            lastKnownLocation = {
              lat: snap.rider_location.lat,
              lng: snap.rider_location.lng,
              updatedAt: snap.rider_location.updated_at,
            };
            lastOfflineNotified = !snap.rider_location.is_online;
          } else {
            lastKnownLocation = null;
            lastOfflineNotified = false;
          }

          safeWrite(
            type === 'dispatch' ? 'dispatch' : 'status',
            {
              order_id: orderId,
              status: snap.status,
              payment_status: snap.payment_status,
              dispatch_status: snap.dispatch_status,
              assigned_rider_id: snap.assigned_rider_id,
              version: snap.version,
              eta: snap.eta,
              rider_location: snap.rider_location,
              changed_status: prevStatus !== snap.status,
              timestamp: snap.snapshot_at,
            },
            false,
            latestEventId ?? undefined,
          );

          if (TERMINAL_STATUSES.has(snap.status as 'DELIVERED' | 'CANCELLED')) {
            safeWrite('done', { order_id: orderId, status: snap.status, version: snap.version });
            cleanup();
          }
        }
      };

      req.raw.on('close', cleanup);
      rawRes.on('error', cleanup);

      // 3. Subscribe BEFORE taking the snapshot so no event commits in the gap without being buffered!
      try {
        subHandle = await sseHub.subscribe(
          RedisChannels.order(orderId),
          (msg) => {
            if (bootstrapping) {
              if (preSnapshotBuffer.length < 50) preSnapshotBuffer.push(msg);
              return;
            }
            void handleEvent(msg);
          },
          () => {
            // Valkey Pub/Sub reconnected -> emit fresh authoritative snapshot!
            void emitSnapshot();
          },
        );
      } catch (err) {
        logger.warn({ err, orderId }, 'SSE Valkey subscription failed; serving snapshot only');
      }

      // 4. Replay bounded missed durable events (if valid Last-Event-ID belongs to this order) + send authoritative snapshot.
      await emitSnapshot(true);
      bootstrapping = false;

      if (closed) return;

      // 5. Flush buffered events that arrived during snapshot read.
      while (preSnapshotBuffer.length > 0 && !closed) {
        const queued = preSnapshotBuffer.shift()!;
        await handleEvent(queued);
      }

      if (closed) return;

      // 6. Periodic SSE heartbeat comment + JWT expiry check.
      keepaliveTimer = setInterval(() => {
        if (closed || rawRes.writableEnded) {
          cleanup();
          return;
        }
        if (streamAuth.expEpochSec !== null && Math.floor(Date.now() / 1000) >= streamAuth.expEpochSec) {
          safeWrite('auth_expired', { order_id: orderId, message: 'JWT expired; reconnect with fresh token' });
          cleanup();
          return;
        }
        try {
          rawRes.write(': keepalive\n\n');
        } catch {
          cleanup();
        }
      }, KEEPALIVE_MS);
      keepaliveTimer.unref();

      // 7. Active offline detector (fires even if the rider never sends another ping!).
      offlineTimer = setInterval(() => {
        if (closed || !currentRiderId || currentStatus === 'DELIVERED' || currentStatus === 'CANCELLED') {
          return;
        }
        void getRiderHeartbeatStatus(currentRiderId, env.RIDER_OFFLINE_SECONDS)
          .then((hb) => {
            if (closed || !currentRiderId) return;
            if (!hb.isOnline && !lastOfflineNotified) {
              lastOfflineNotified = true;
              const ageSeconds = hb.ageMs !== null ? Math.round(hb.ageMs / 1000) : null;
              safeWrite('rider_offline', {
                order_id: orderId,
                rider_id: currentRiderId,
                is_online: false,
                is_stale: true,
                gps_status: 'OFFLINE',
                age_seconds: ageSeconds,
                last_known_location: lastKnownLocation,
              });
              safeWrite('eta', {
                order_id: orderId,
                eta_seconds: null,
                eta_status: 'RIDER_OFFLINE',
                distance_km: null,
                method: null,
                road_factor: null,
                speed_kmh: null,
              });
            }
          })
          .catch(() => {
            // Non-fatal check
          });
      }, OFFLINE_CHECK_MS);
      offlineTimer.unref();
    },
  );
};
