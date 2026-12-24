import { and, eq, isNull, lte, sql } from 'drizzle-orm';
import { getEnv } from '../../config/env.js';
import { riderSessions } from '../../db/schema.js';
import { getDb } from '../../infra/db.js';
import { logger } from '../../infra/logger.js';

/**
 * Durable online-session tracking backed by PostgreSQL (`rider_sessions`).
 *
 * Guarantees:
 * - Partial unique index (`uq_one_open_rider_session`) prevents overlapping open sessions.
 * - Never creates a new row on every 5s GPS ping: called only on reconnect or via the
 *   existing 15s throttled DB snapshot window.
 * - Long telemetry gaps (> RIDER_OFFLINE_SECONDS) close the prior session at its actual
 *   `last_ping_at` (never at `now`), so outages and restarts are never counted as online time.
 */
export async function recordRiderSessionHeartbeat(params: {
  riderId: string;
  pingTimeMs: number;
  offlineSeconds?: number;
}): Promise<void> {
  const env = getEnv();
  const offlineMs = (params.offlineSeconds ?? env.RIDER_OFFLINE_SECONDS) * 1000;
  const pingDate = new Date(params.pingTimeMs);
  const db = getDb();

  await db.transaction(async (tx) => {
    // Lock any currently open session row for this rider so concurrent reconnects stay serialized.
    const openRows = await tx
      .select()
      .from(riderSessions)
      .where(and(eq(riderSessions.riderId, params.riderId), isNull(riderSessions.endedAt)))
      .for('update')
      .limit(1);

    const open = openRows[0];
    if (open) {
      const gapMs = pingDate.getTime() - open.lastPingAt.getTime();
      if (gapMs > offlineMs) {
        // Close stale session at its actual last_ping_at — never include the offline gap!
        await tx
          .update(riderSessions)
          .set({
            endedAt: open.lastPingAt,
            endReason: 'STALE_TIMEOUT',
          })
          .where(eq(riderSessions.id, open.id));

        await tx
          .insert(riderSessions)
          .values({
            riderId: params.riderId,
            startedAt: pingDate,
            lastPingAt: pingDate,
          })
          .onConflictDoNothing();
      } else if (pingDate.getTime() > open.lastPingAt.getTime()) {
        await tx
          .update(riderSessions)
          .set({ lastPingAt: pingDate })
          .where(eq(riderSessions.id, open.id));
      }
      return;
    }

    await tx
      .insert(riderSessions)
      .values({
        riderId: params.riderId,
        startedAt: pingDate,
        lastPingAt: pingDate,
      })
      .onConflictDoNothing();
  });
}

/**
 * Closes open rider sessions whose telemetry has been silent past `offlineSeconds`.
 * Sets `ended_at = last_ping_at` so offline gaps and downtime are excluded from online duration.
 */
export async function closeStaleRiderSessions(
  offlineSeconds?: number,
  reason: 'STALE_TIMEOUT' | 'RESTART_RECOVERY' = 'STALE_TIMEOUT',
): Promise<number> {
  const env = getEnv();
  const cutoffSec = offlineSeconds ?? env.RIDER_OFFLINE_SECONDS;
  const db = getDb();

  try {
    const updated = await db
      .update(riderSessions)
      .set({
        endedAt: sql`${riderSessions.lastPingAt}`,
        endReason: reason,
      })
      .where(
        and(
          isNull(riderSessions.endedAt),
          lte(riderSessions.lastPingAt, sql`clock_timestamp() - make_interval(secs => ${cutoffSec})`),
        ),
      )
      .returning({ id: riderSessions.id });
    return updated.length;
  } catch (err) {
    logger.warn({ err }, 'Failed to close stale rider sessions');
    return 0;
  }
}

/**
 * Explicitly closes a rider's open session (e.g. manual Go Offline action).
 */
export async function closeRiderSessionManual(riderId: string): Promise<boolean> {
  const db = getDb();
  const updated = await db
    .update(riderSessions)
    .set({
      endedAt: sql`GREATEST(${riderSessions.lastPingAt}, ${riderSessions.startedAt})`,
      endReason: 'MANUAL_OFFLINE',
    })
    .where(and(eq(riderSessions.riderId, riderId), isNull(riderSessions.endedAt)))
    .returning({ id: riderSessions.id });
  return updated.length > 0;
}
