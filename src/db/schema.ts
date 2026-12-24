import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const USER_ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const PAYMENT_STATUSES = [
  'PENDING',
  'SUCCEEDED',
  'FAILED',
  'REFUND_PENDING',
  'REFUNDED',
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const DISPATCH_STATUSES = [
  'NOT_STARTED',
  'WAITING',
  'OFFERED',
  'ASSIGNED',
  'COMPLETED',
  'CANCELLED',
] as const;
export type DispatchStatus = (typeof DISPATCH_STATUSES)[number];

export const OFFER_STATES = ['PENDING', 'ACCEPTED', 'EXPIRED', 'DECLINED', 'CANCELLED'] as const;
export type OfferState = (typeof OFFER_STATES)[number];

export const ASSIGNMENT_STATES = ['ACTIVE', 'COMPLETED', 'CANCELLED'] as const;
export type AssignmentState = (typeof ASSIGNMENT_STATES)[number];

export const BATCH_STATES = ['ACTIVE', 'COMPLETED', 'CANCELLED'] as const;
export type BatchState = (typeof BATCH_STATES)[number];

export interface OrderItem {
  name: string;
  qty: number;
  price: number;
}

export interface RouteStop {
  type: 'PICKUP' | 'DROPOFF';
  order_id: string;
  lat: number;
  lng: number;
}

export const users = pgTable(
  'users',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    role: text('role').$type<UserRole>().notNull(),
    email: text('email').unique(),
    passwordHash: text('password_hash'),
    name: text('name').notNull(),
    defaultLat: doublePrecision('default_lat'),
    defaultLng: doublePrecision('default_lng'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [check('chk_users_role', sql`${t.role} IN ('customer','restaurant','rider','admin')`)],
);

export const restaurants = pgTable(
  'restaurants',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    lat: doublePrecision('lat').notNull(),
    lng: doublePrecision('lng').notNull(),
    zoneId: text('zone_id').notNull(),
    isActive: boolean('is_active').default(true).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_restaurants_owner').on(t.ownerUserId),
    index('idx_restaurants_zone').on(t.zoneId),
  ],
);

export const riders = pgTable(
  'riders',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .unique()
      .references(() => users.id, { onDelete: 'cascade' }),
    capacity: integer('capacity').notNull().default(2),
    activeCount: integer('active_count').notNull().default(0),
    reservedCount: integer('reserved_count').notNull().default(0),
    lastLat: doublePrecision('last_lat'),
    lastLng: doublePrecision('last_lng'),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    isOnlineHint: boolean('is_online_hint').notNull().default(false),
    acceptingOffers: boolean('accepting_offers').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check('chk_rider_capacity', sql`${t.capacity} BETWEEN 1 AND 10`),
    check('chk_rider_counts_nonneg', sql`${t.activeCount} >= 0 AND ${t.reservedCount} >= 0`),
    check('chk_rider_within_capacity', sql`${t.activeCount} + ${t.reservedCount} <= ${t.capacity}`),
    index('idx_riders_available').on(t.activeCount, t.reservedCount),
  ],
);

export const batches = pgTable(
  'batches',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    riderId: uuid('rider_id')
      .notNull()
      .references(() => riders.id, { onDelete: 'restrict' }),
    state: text('state').$type<BatchState>().notNull().default('ACTIVE'),
    routeStopsJson: jsonb('route_stops_json').$type<RouteStop[]>().notNull(),
    detourRatio: doublePrecision('detour_ratio').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check('chk_batch_state', sql`${t.state} IN ('ACTIVE','COMPLETED','CANCELLED')`),
    index('idx_batches_rider_active')
      .on(t.riderId)
      .where(sql`${t.state} = 'ACTIVE'`),
  ],
);

export const orders = pgTable(
  'orders',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'restrict' }),
    assignedRiderId: uuid('assigned_rider_id').references(() => riders.id, {
      onDelete: 'set null',
    }),
    batchId: uuid('batch_id').references(() => batches.id, { onDelete: 'set null' }),
    status: text('status').$type<OrderStatus>().notNull().default('PLACED'),
    paymentStatus: text('payment_status').$type<PaymentStatus>().notNull().default('PENDING'),
    dispatchStatus: text('dispatch_status').$type<DispatchStatus>().notNull().default('NOT_STARTED'),
    totalMinor: bigint('total_minor', { mode: 'bigint' }).notNull(),
    currency: text('currency').notNull().default('INR'),
    itemsJson: jsonb('items_json').$type<OrderItem[]>().notNull().default([]),
    deliveryLat: doublePrecision('delivery_lat').notNull(),
    deliveryLng: doublePrecision('delivery_lng').notNull(),
    deliveryAddress: text('delivery_address'),
    note: text('note'),
    dispatchRound: integer('dispatch_round').notNull().default(1),
    dispatchAttempt: integer('dispatch_attempt').notNull().default(0),
    version: integer('version').notNull().default(1),
    expectedPrepSec: integer('expected_prep_sec').notNull().default(900),
    surgeMultiplier: doublePrecision('surge_multiplier').notNull().default(1.0),
    lastDispatchReason: text('last_dispatch_reason'),
    placedAt: timestamp('placed_at', { withTimezone: true }).defaultNow().notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    readyAt: timestamp('ready_at', { withTimezone: true }),
    pickedUpAt: timestamp('picked_up_at', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check('chk_order_total_nonneg', sql`${t.totalMinor} >= 0`),
    check(
      'chk_order_status',
      sql`${t.status} IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')`,
    ),
    check(
      'chk_payment_status',
      sql`${t.paymentStatus} IN ('PENDING','SUCCEEDED','FAILED','REFUND_PENDING','REFUNDED')`,
    ),
    check(
      'chk_dispatch_status',
      sql`${t.dispatchStatus} IN ('NOT_STARTED','WAITING','OFFERED','ASSIGNED','COMPLETED','CANCELLED')`,
    ),
    index('idx_orders_ready_waiting')
      .on(t.readyAt)
      .where(sql`${t.status} = 'READY' AND ${t.dispatchStatus} = 'WAITING'`),
    index('idx_orders_customer_placed').on(t.customerId, t.placedAt),
    index('idx_orders_restaurant_status').on(t.restaurantId, t.status),
    index('idx_orders_assigned_rider').on(t.assignedRiderId),
    index('idx_orders_placed_at').on(t.placedAt),
    index('idx_orders_active_assigned')
      .on(t.status, t.dispatchStatus)
      .where(sql`${t.status} IN ('READY','PICKED_UP')`),
  ],
);

export const dispatchOffers = pgTable(
  'dispatch_offers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    riderId: uuid('rider_id')
      .notNull()
      .references(() => riders.id, { onDelete: 'cascade' }),
    batchId: uuid('batch_id').references(() => batches.id, { onDelete: 'set null' }),
    state: text('state').$type<OfferState>().notNull().default('PENDING'),
    round: integer('round').notNull().default(1),
    attempt: integer('attempt').notNull().default(1),
    distanceKm: doublePrecision('distance_km').notNull(),
    score: doublePrecision('score').notNull(),
    reason: text('reason'),
    offeredAt: timestamp('offered_at', { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    respondedAt: timestamp('responded_at', { withTimezone: true }),
  },
  (t) => [
    check(
      'chk_offer_state',
      sql`${t.state} IN ('PENDING','ACCEPTED','EXPIRED','DECLINED','CANCELLED')`,
    ),
    uniqueIndex('uq_one_pending_offer_per_order')
      .on(t.orderId)
      .where(sql`${t.state} = 'PENDING'`),
    index('idx_offers_rider_pending')
      .on(t.riderId, t.expiresAt)
      .where(sql`${t.state} = 'PENDING'`),
    index('idx_offers_pending_expiry')
      .on(t.expiresAt)
      .where(sql`${t.state} = 'PENDING'`),
    index('idx_offers_order_round').on(t.orderId, t.round),
    index('idx_offers_rider_offered').on(t.riderId, t.offeredAt),
  ],
);

export const assignments = pgTable(
  'assignments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    riderId: uuid('rider_id')
      .notNull()
      .references(() => riders.id, { onDelete: 'restrict' }),
    batchId: uuid('batch_id').references(() => batches.id, { onDelete: 'set null' }),
    state: text('state').$type<AssignmentState>().notNull().default('ACTIVE'),
    routeSequence: integer('route_sequence'),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }).defaultNow().notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (t) => [
    check('chk_assignment_state', sql`${t.state} IN ('ACTIVE','COMPLETED','CANCELLED')`),
    uniqueIndex('uq_one_active_assignment_per_order')
      .on(t.orderId)
      .where(sql`${t.state} = 'ACTIVE'`),
    index('idx_assignments_rider_active')
      .on(t.riderId)
      .where(sql`${t.state} = 'ACTIVE'`),
    index('idx_assignments_rider_accepted').on(t.riderId, t.acceptedAt),
  ],
);

export const paymentEvents = pgTable(
  'payment_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    providerEventId: text('provider_event_id').notNull().unique(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    eventType: text('event_type').notNull(),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    payloadHash: text('payload_hash').notNull(),
    status: text('status').notNull(),
    signedAt: timestamp('signed_at', { withTimezone: true }).notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_payment_events_order').on(t.orderId)],
);

export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    operation: text('operation').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    orderId: uuid('order_id').references(() => orders.id, { onDelete: 'cascade' }),
    responseStatus: integer('response_status'),
    responseBody: jsonb('response_body').$type<Record<string, unknown>>(),
    state: text('state').notNull().default('PENDING'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('uq_idempotency_scope').on(t.customerId, t.operation, t.key),
    index('idx_idempotency_expires').on(t.expiresAt),
  ],
);

export const riderSessions = pgTable(
  'rider_sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    riderId: uuid('rider_id')
      .notNull()
      .references(() => riders.id, { onDelete: 'cascade' }),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    lastPingAt: timestamp('last_ping_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endReason: text('end_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check(
      'chk_rider_session_end_reason',
      sql`${t.endReason} IS NULL OR ${t.endReason} IN ('STALE_TIMEOUT','RESTART_RECOVERY','MANUAL_OFFLINE')`,
    ),
    check('chk_rider_session_times', sql`${t.endedAt} IS NULL OR ${t.endedAt} >= ${t.startedAt}`),
    uniqueIndex('uq_one_open_rider_session')
      .on(t.riderId)
      .where(sql`${t.endedAt} IS NULL`),
    index('idx_rider_sessions_rider_started').on(t.riderId, t.startedAt),
    index('idx_rider_sessions_open_last_ping')
      .on(t.lastPingAt)
      .where(sql`${t.endedAt} IS NULL`),
  ],
);

export const orderEvents = pgTable(
  'order_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    eventType: text('event_type').notNull(),
    fromStatus: text('from_status'),
    toStatus: text('to_status'),
    actorId: uuid('actor_id'),
    actorRole: text('actor_role'),
    orderVersion: integer('order_version').notNull(),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_order_events_order_id').on(t.orderId, t.id),
    index('idx_order_events_recovery_created')
      .on(t.createdAt)
      .where(
        sql`${t.eventType} IN ('OFFER_EXPIRED','OFFER_DECLINED','OFFER_CANCELLED','OFFLINE_RIDER_REASSIGNED','IN_TRANSIT_RIDER_OFFLINE_FLAGGED','ADMIN_REASSIGNED','RIDER_RECONNECTED')`,
      ),
  ],
);

export const INCIDENT_STATES = [
  'OPEN',
  'ACKNOWLEDGED',
  'IN_PROGRESS',
  'RESOLVED',
  'CLOSED',
] as const;
export type IncidentState = (typeof INCIDENT_STATES)[number];

export const INCIDENT_SEVERITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number];

export const incidents = pgTable(
  'incidents',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    reporterUserId: uuid('reporter_user_id').references(() => users.id, { onDelete: 'set null' }),
    reporterRole: text('reporter_role').notNull(),
    category: text('category').notNull(),
    description: text('description').notNull(),
    severity: text('severity').$type<IncidentSeverity>().notNull().default('MEDIUM'),
    state: text('state').$type<IncidentState>().notNull().default('OPEN'),
    source: text('source').notNull().default('USER_REPORTED'),
    observationType: text('observation_type').notNull().default('REPORTED'),
    suspectedCause: text('suspected_cause'),
    dedupeKey: text('dedupe_key'),
    resolutionNote: text('resolution_note'),
    resolvedByUserId: uuid('resolved_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_open_incident_dedupe')
      .on(t.dedupeKey)
      .where(sql`${t.dedupeKey} IS NOT NULL AND ${t.state} IN ('OPEN','ACKNOWLEDGED','IN_PROGRESS')`),
    index('idx_incidents_order_created').on(t.orderId, t.createdAt),
    index('idx_incidents_state_severity').on(t.state, t.severity, t.createdAt),
    index('idx_incidents_reporter').on(t.reporterUserId, t.createdAt),
  ],
);

export const incidentEvents = pgTable(
  'incident_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    incidentId: uuid('incident_id')
      .notNull()
      .references(() => incidents.id, { onDelete: 'cascade' }),
    eventType: text('event_type').notNull(),
    fromState: text('from_state'),
    toState: text('to_state'),
    actorId: uuid('actor_id'),
    actorRole: text('actor_role').notNull(),
    message: text('message').notNull(),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_incident_events_incident_id').on(t.incidentId, t.id)],
);

export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    recipientUserId: uuid('recipient_user_id').references(() => users.id, { onDelete: 'cascade' }),
    recipientRole: text('recipient_role').$type<UserRole>().notNull(),
    orderId: uuid('order_id').references(() => orders.id, { onDelete: 'cascade' }),
    incidentId: uuid('incident_id').references(() => incidents.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    severity: text('severity').notNull().default('info'),
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_notifications_user_created').on(t.recipientUserId, t.createdAt),
    index('idx_notifications_role_created').on(t.recipientRole, t.createdAt),
  ],
);
