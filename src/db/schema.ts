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

export interface MenuAddon {
  id: string;
  name: string;
  price_minor: string;
  is_veg: boolean;
  is_available: boolean;
}

export interface OrderItemAddonSnapshot {
  id: string;
  name: string;
  price_minor: string;
  price: number;
}

export interface OrderItem {
  name: string;
  qty: number;
  price: number;
  menu_item_id?: string;
  price_minor?: string;
  line_total_minor?: string;
  is_veg?: boolean;
  addons?: OrderItemAddonSnapshot[];
  cooking_instructions?: string | null;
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
    description: text('description'),
    cuisinesJson: jsonb('cuisines_json').$type<string[]>().notNull().default([]),
    address: text('address'),
    city: text('city'),
    lat: doublePrecision('lat').notNull(),
    lng: doublePrecision('lng').notNull(),
    zoneId: text('zone_id').notNull(),
    isActive: boolean('is_active').default(true).notNull(),
    isOpen: boolean('is_open').default(true).notNull(),
    isDemo: boolean('is_demo').default(false).notNull(),
    imageUrl: text('image_url'),
    avgPrepMinutes: integer('avg_prep_minutes').default(20).notNull(),
    deliveryFeeMinor: bigint('delivery_fee_minor', { mode: 'bigint' }).default(3000n).notNull(),
    serviceRadiusKm: doublePrecision('service_radius_km').default(8).notNull(),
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
    subtotalMinor: bigint('subtotal_minor', { mode: 'bigint' }),
    deliveryFeeMinor: bigint('delivery_fee_minor', { mode: 'bigint' }).notNull().default(0n),
    isMarketplaceOrder: boolean('is_marketplace_order').notNull().default(false),
    currency: text('currency').notNull().default('INR'),
    itemsJson: jsonb('items_json').$type<OrderItem[]>().notNull().default([]),
    deliveryLat: doublePrecision('delivery_lat').notNull(),
    deliveryLng: doublePrecision('delivery_lng').notNull(),
    deliveryAddress: text('delivery_address'),
    deliveryInstructions: text('delivery_instructions'),
    cookingInstructions: text('cooking_instructions'),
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
    check('chk_order_total_positive', sql`${t.totalMinor} > 0`),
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

export const menuItems = pgTable(
  'menu_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    category: text('category').notNull(),
    priceMinor: bigint('price_minor', { mode: 'bigint' }).notNull(),
    imageUrl: text('image_url'),
    isVeg: boolean('is_veg').notNull().default(true),
    isAvailable: boolean('is_available').notNull().default(true),
    isArchived: boolean('is_archived').notNull().default(false),
    prepMinutes: integer('prep_minutes').notNull().default(15),
    addonsJson: jsonb('addons_json').$type<MenuAddon[]>().notNull().default([]),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check('chk_menu_item_price_nonneg', sql`${t.priceMinor} >= 0`),
    index('idx_menu_items_restaurant').on(t.restaurantId, t.isArchived, t.category),
  ],
);

export const customerAddresses = pgTable(
  'customer_addresses',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    label: text('label').notNull(),
    customLabel: text('custom_label'),
    houseFlat: text('house_flat'),
    landmark: text('landmark'),
    formattedAddress: text('formatted_address').notNull(),
    lat: doublePrecision('lat').notNull(),
    lng: doublePrecision('lng').notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check('chk_customer_address_label', sql`${t.label} IN ('HOME','WORK','OTHER')`),
    index('idx_customer_addresses_user').on(t.userId, t.createdAt),
  ],
);

export const favouriteRestaurants = pgTable(
  'favourite_restaurants',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_favourite_user_restaurant').on(t.userId, t.restaurantId),
    index('idx_favourite_user').on(t.userId),
  ],
);

export const orderReviews = pgTable(
  'order_reviews',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    orderId: uuid('order_id')
      .notNull()
      .unique()
      .references(() => orders.id, { onDelete: 'cascade' }),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    riderId: uuid('rider_id').references(() => riders.id, { onDelete: 'set null' }),
    restaurantRating: integer('restaurant_rating').notNull(),
    deliveryRating: integer('delivery_rating'),
    comment: text('comment'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check('chk_review_rest_rating', sql`${t.restaurantRating} BETWEEN 1 AND 5`),
    check('chk_review_delivery_rating', sql`${t.deliveryRating} IS NULL OR ${t.deliveryRating} BETWEEN 1 AND 5`),
    index('idx_order_reviews_restaurant').on(t.restaurantId, t.createdAt),
  ],
);

export const COMPLAINT_CATEGORIES = [
  'SPOILED_FOOD',
  'FOREIGN_OBJECT',
  'WRONG_ITEM',
  'MISSING_ITEM',
  'FOOD_SPILLAGE',
  'DAMAGED_PACKAGING',
  'COLD_FOOD',
  'VEG_NONVEG_MISMATCH',
  'ALLERGY_CONCERN',
  'ORDER_NOT_DELIVERED',
  'DELIVERY_DELAY',
  'RIDER_UNREACHABLE',
  'PAYMENT_FAILURE',
  'DUPLICATE_PAYMENT',
  'REFUND_NOT_RECEIVED',
  'RESTAURANT_CANCELLATION',
  'INCORRECT_DELIVERY_ADDRESS',
  'OTHER',
] as const;
export type ComplaintCategory = (typeof COMPLAINT_CATEGORIES)[number];

export const REFUND_STATUSES = [
  'REQUESTED',
  'UNDER_REVIEW',
  'APPROVED',
  'PROCESSING',
  'REFUNDED',
  'REJECTED',
] as const;
export type RefundStatus = (typeof REFUND_STATUSES)[number];

export const REFUND_TYPES = ['FULL', 'PARTIAL_ITEM', 'CANCELLATION'] as const;
export type RefundType = (typeof REFUND_TYPES)[number];

export interface EvidenceAnalysis {
  complaint_type: string;
  visible_findings: string[];
  evidence_assessment:
    | 'SUPPORTS_COMPLAINT'
    | 'NO_CLEAR_VISIBLE_EVIDENCE'
    | 'INCONCLUSIVE'
    | 'ELEVATED_FOOD_SAFETY_CONCERN';
  requires_manual_review: boolean;
  safety_disclaimer: string;
  provider?: string;
}

export const supportConversations = pgTable(
  'support_conversations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_support_conv_order_customer').on(t.orderId, t.customerId),
    index('idx_support_conv_customer').on(t.customerId, t.updatedAt),
  ],
);

export const complaintEvidence = pgTable(
  'complaint_evidence',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    incidentId: uuid('incident_id').references(() => incidents.id, { onDelete: 'set null' }),
    uploaderUserId: uuid('uploader_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    complaintCategory: text('complaint_category').notNull(),
    affectedItemName: text('affected_item_name'),
    affectedMenuItemId: uuid('affected_menu_item_id'),
    storagePath: text('storage_path').notNull(),
    mimeType: text('mime_type').notNull(),
    byteSize: integer('byte_size').notNull(),
    width: integer('width').notNull(),
    height: integer('height').notNull(),
    sha256: text('sha256').notNull(),
    exifStripped: boolean('exif_stripped').notNull().default(true),
    aiStatus: text('ai_status').notNull().default('PENDING'),
    aiAnalysisJson: jsonb('ai_analysis_json').$type<EvidenceAnalysis | null>(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_evidence_order').on(t.orderId, t.createdAt),
    index('idx_evidence_incident').on(t.incidentId),
  ],
);

export const supportMessages = pgTable(
  'support_messages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => supportConversations.id, { onDelete: 'cascade' }),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    content: text('content').notNull(),
    evidenceId: uuid('evidence_id').references(() => complaintEvidence.id, { onDelete: 'set null' }),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_support_msgs_conv').on(t.conversationId, t.createdAt)],
);

export const refunds = pgTable(
  'refunds',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    incidentId: uuid('incident_id').references(() => incidents.id, { onDelete: 'set null' }),
    evidenceId: uuid('evidence_id').references(() => complaintEvidence.id, { onDelete: 'set null' }),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    paymentAmountMinor: bigint('payment_amount_minor', { mode: 'bigint' }).notNull(),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    refundType: text('refund_type').$type<RefundType>().notNull().default('PARTIAL_ITEM'),
    affectedItemsJson: jsonb('affected_items_json').$type<Array<{ name: string; qty: number; amount_minor: string }>>().notNull().default([]),
    complaintCategory: text('complaint_category').notNull(),
    status: text('status').$type<RefundStatus>().notNull().default('REQUESTED'),
    policyDecision: text('policy_decision').notNull(),
    reason: text('reason').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    reviewNote: text('review_note'),
    reviewedByUserId: uuid('reviewed_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    isSimulated: boolean('is_simulated').notNull().default(true),
    escalated: boolean('escalated').notNull().default(false),
    appealNote: text('appeal_note'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [
    check('chk_refund_amount_pos', sql`${t.amountMinor} > 0`),
    check('chk_refund_within_payment', sql`${t.amountMinor} <= ${t.paymentAmountMinor}`),
    check(
      'chk_refund_status',
      sql`${t.status} IN ('REQUESTED','UNDER_REVIEW','APPROVED','PROCESSING','REFUNDED','REJECTED')`,
    ),
    check('chk_refund_type', sql`${t.refundType} IN ('FULL','PARTIAL_ITEM','CANCELLATION')`),
    uniqueIndex('uq_refund_order_idempotency').on(t.orderId, t.idempotencyKey),
    index('idx_refunds_order').on(t.orderId, t.createdAt),
    index('idx_refunds_status').on(t.status, t.createdAt),
    index('idx_refunds_customer').on(t.customerId, t.createdAt),
  ],
);

export const refundEvents = pgTable(
  'refund_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    refundId: uuid('refund_id')
      .notNull()
      .references(() => refunds.id, { onDelete: 'cascade' }),
    fromStatus: text('from_status'),
    toStatus: text('to_status').notNull(),
    actorId: uuid('actor_id'),
    actorRole: text('actor_role').notNull(),
    message: text('message').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_refund_events_refund').on(t.refundId, t.id)],
);
