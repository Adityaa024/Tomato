import { randomBytes } from 'node:crypto';
import { and, desc, eq, isNull, or } from 'drizzle-orm';
import { notifications, type UserRole } from '../../db/schema.js';
import { getDb } from '../../infra/db.js';
import { logger } from '../../infra/logger.js';
import { getRedis, publishJson, RedisChannels, RedisKeys } from '../../infra/redis.js';
import type { AuthClaims } from '../auth/jwt.js';

export type NotificationSeverity = 'info' | 'warning' | 'critical';

export interface NotificationPayload {
  id: string;
  order_id: string | null;
  incident_id: string | null;
  type: string;
  title: string;
  body: string;
  severity: NotificationSeverity;
  read_at: string | null;
  created_at: string;
}

/**
 * Persists a notification and publishes it strictly to the intended recipient's SSE channel.
 */
export async function createNotification(params: {
  recipientUserId: string | null;
  recipientRole: UserRole;
  orderId?: string | null;
  incidentId?: string | null;
  type: string;
  title: string;
  body: string;
  severity?: NotificationSeverity;
}): Promise<NotificationPayload | null> {
  try {
    const db = getDb();
    const [row] = await db
      .insert(notifications)
      .values({
        recipientUserId: params.recipientUserId,
        recipientRole: params.recipientRole,
        orderId: params.orderId ?? null,
        incidentId: params.incidentId ?? null,
        type: params.type,
        title: params.title.slice(0, 140),
        body: params.body.slice(0, 500),
        severity: params.severity ?? 'info',
      })
      .returning();

    if (!row) return null;

    const payload: NotificationPayload = {
      id: row.id,
      order_id: row.orderId,
      incident_id: row.incidentId,
      type: row.type,
      title: row.title,
      body: row.body,
      severity: row.severity as NotificationSeverity,
      read_at: row.readAt?.toISOString() ?? null,
      created_at: row.createdAt.toISOString(),
    };

    if (params.recipientRole === 'admin') {
      await publishJson(RedisChannels.adminNotifications(), payload);
    } else if (params.recipientUserId) {
      await publishJson(RedisChannels.userNotifications(params.recipientUserId), payload);
    }
    return payload;
  } catch (err) {
    logger.warn({ err, type: params.type }, 'Failed to persist/publish notification');
    return null;
  }
}

export async function listNotificationsForActor(claims: AuthClaims, limit = 30) {
  const db = getDb();
  const whereClause =
    claims.role === 'admin'
      ? or(eq(notifications.recipientRole, 'admin'), eq(notifications.recipientUserId, claims.actorId))
      : eq(notifications.recipientUserId, claims.actorId);

  const rows = await db
    .select()
    .from(notifications)
    .where(whereClause)
    .orderBy(desc(notifications.createdAt))
    .limit(limit);

  const items: NotificationPayload[] = rows.map((r) => ({
    id: r.id,
    order_id: r.orderId,
    incident_id: r.incidentId,
    type: r.type,
    title: r.title,
    body: r.body,
    severity: r.severity as NotificationSeverity,
    read_at: r.readAt?.toISOString() ?? null,
    created_at: r.createdAt.toISOString(),
  }));

  const unreadCount = items.filter((n) => n.read_at === null).length;
  return { items, unread_count: unreadCount };
}

export async function markNotificationRead(claims: AuthClaims, notifId: string): Promise<boolean> {
  const db = getDb();
  const ownerClause =
    claims.role === 'admin'
      ? or(eq(notifications.recipientRole, 'admin'), eq(notifications.recipientUserId, claims.actorId))
      : eq(notifications.recipientUserId, claims.actorId);

  const updated = await db
    .update(notifications)
    .set({ readAt: new Date() })
    .where(and(eq(notifications.id, notifId), ownerClause))
    .returning({ id: notifications.id });
  return updated.length > 0;
}

export async function markAllNotificationsRead(claims: AuthClaims): Promise<number> {
  const db = getDb();
  const ownerClause =
    claims.role === 'admin'
      ? or(eq(notifications.recipientRole, 'admin'), eq(notifications.recipientUserId, claims.actorId))
      : eq(notifications.recipientUserId, claims.actorId);

  const updated = await db
    .update(notifications)
    .set({ readAt: new Date() })
    .where(and(ownerClause, isNull(notifications.readAt)))
    .returning({ id: notifications.id });
  return updated.length;
}

export async function issueNotificationTicket(claims: AuthClaims) {
  const ticket = randomBytes(24).toString('base64url');
  await getRedis().set(
    RedisKeys.notifTicket(ticket),
    JSON.stringify({
      actorId: claims.actorId,
      role: claims.role,
      riderId: claims.riderId,
      restaurantIds: claims.restaurantIds,
    }),
    'EX',
    20,
  );
  return { ticket, expires_in_seconds: 20 };
}

export async function consumeNotificationTicket(ticket: string): Promise<AuthClaims | null> {
  const redis = getRedis();
  const key = RedisKeys.notifTicket(ticket);
  const raw = await redis.getdel(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as AuthClaims;
  } catch {
    return null;
  }
}
