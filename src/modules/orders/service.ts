import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { getEnv } from '../../config/env.js';
import {
  assignments,
  batches,
  customerAddresses,
  dispatchOffers,
  idempotencyKeys,
  menuItems,
  orderEvents,
  orders,
  restaurants,
  riders,
  users,
  type MenuAddon,
  type OrderItem,
  type OrderItemAddonSnapshot,
  type OrderStatus,
} from '../../db/schema.js';
import { getDb, getSqlState, withDeadlockRetry, type DbTransaction } from '../../infra/db.js';
import { Errors } from '../../infra/errors.js';
import { DISPATCH_PRIORITY, getDispatchQueue } from '../../infra/queue.js';
import { publishJson, RedisChannels } from '../../infra/redis.js';
import type { AuthClaims } from '../auth/jwt.js';
import { invalidateRiderActiveOrdersCache } from '../locations/service.js';
import { haversineKm } from '../tracking/eta.js';
import { computeDispatchJobPriority } from '../dispatch/surge.js';
import { getRedis, RedisKeys } from '../../infra/redis.js';
import { majorToMinor, minorToMajor } from './money.js';
import type { CreateOrderRequest, OrderResponse, UpdateOrderStatusRequest } from './schemas.js';
import { assertValidTransition } from './stateMachine.js';

const IDEMPOTENCY_OPERATION = 'POST:/api/orders';
const IDEMPOTENCY_TTL_HOURS = 24;

type OrderRow = typeof orders.$inferSelect;

export function serializeOrder(row: OrderRow): OrderResponse {
  return {
    id: row.id,
    status: row.status,
    total: minorToMajor(row.totalMinor),
    total_minor: row.totalMinor.toString(),
    subtotal: row.subtotalMinor !== null && row.subtotalMinor !== undefined ? minorToMajor(row.subtotalMinor) : null,
    subtotal_minor: row.subtotalMinor !== null && row.subtotalMinor !== undefined ? row.subtotalMinor.toString() : null,
    delivery_fee: minorToMajor(row.deliveryFeeMinor ?? 0n),
    delivery_fee_minor: (row.deliveryFeeMinor ?? 0n).toString(),
    is_marketplace_order: Boolean(row.isMarketplaceOrder),
    currency: row.currency,
    payment_status: row.paymentStatus,
    dispatch_status: row.dispatchStatus,
    customer_id: row.customerId,
    restaurant_id: row.restaurantId,
    assigned_rider_id: row.assignedRiderId ?? null,
    batch_id: row.batchId ?? null,
    items: (row.itemsJson ?? []) as OrderItem[],
    delivery: {
      lat: row.deliveryLat,
      lng: row.deliveryLng,
      address: row.deliveryAddress ?? null,
    },
    delivery_instructions: row.deliveryInstructions ?? null,
    cooking_instructions: row.cookingInstructions ?? null,
    note: row.note ?? null,
    version: row.version,
    dispatch_round: row.dispatchRound,
    dispatch_attempt: row.dispatchAttempt,
    last_dispatch_reason: row.lastDispatchReason ?? null,
    placed_at: row.placedAt.toISOString(),
    accepted_at: row.acceptedAt?.toISOString() ?? null,
    ready_at: row.readyAt?.toISOString() ?? null,
    picked_up_at: row.pickedUpAt?.toISOString() ?? null,
    delivered_at: row.deliveredAt?.toISOString() ?? null,
    cancelled_at: row.cancelledAt?.toISOString() ?? null,
    updated_at: row.updatedAt.toISOString(),
  };
}

export function formatDeliveryAddress(addr: {
  houseFlat?: string | null;
  formattedAddress?: string | null;
  landmark?: string | null;
}): string | null {
  const formatted = addr.formattedAddress?.trim() ?? '';
  const formattedLower = formatted.toLowerCase();
  const parts: string[] = [];

  const house = addr.houseFlat?.trim();
  if (house && !formattedLower.includes(house.toLowerCase())) {
    parts.push(house);
  }
  if (formatted) {
    parts.push(formatted);
  }
  const landmark = addr.landmark?.trim();
  if (landmark && !formattedLower.includes(landmark.toLowerCase())) {
    parts.push(`Near ${landmark}`);
  }
  return parts.length > 0 ? parts.join(', ') : null;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

function computeRequestHash(canonicalPayload: Record<string, unknown>): string {
  return createHash('sha256').update(stableStringify(canonicalPayload)).digest('hex');
}

function resolveTotalMinor(input: CreateOrderRequest): {
  totalMinor: bigint;
  normalizedItems: OrderItem[];
} {
  const items: OrderItem[] = (input.items ?? []).map((item) => ({
    name: item.name.trim(),
    qty: item.qty,
    price: item.price,
  }));

  if (items.length > 0) {
    const computedMinor = items.reduce(
      (sum, item) => sum + majorToMinor(item.price) * BigInt(item.qty),
      0n,
    );
    if (input.total !== undefined) {
      const suppliedMinor = majorToMinor(input.total);
      if (suppliedMinor !== computedMinor) {
        throw Errors.unprocessable(
          'ORDER_TOTAL_MISMATCH',
          'Supplied total does not match sum of item prices',
          {
            computed_total: minorToMajor(computedMinor),
            supplied_total: minorToMajor(suppliedMinor),
          },
        );
      }
    }
    if (computedMinor <= 0n) {
      throw Errors.unprocessable(
        'INVALID_ORDER_TOTAL',
        'Order total must be greater than 0',
        { computed_total: minorToMajor(computedMinor) },
      );
    }
    return { totalMinor: computedMinor, normalizedItems: items };
  }

  if (input.total !== undefined) {
    const totalMinor = majorToMinor(input.total);
    if (totalMinor <= 0n) {
      throw Errors.unprocessable(
        'INVALID_ORDER_TOTAL',
        'Order total must be greater than 0',
        { total: input.total },
      );
    }
    return { totalMinor, normalizedItems: [] };
  }

  throw Errors.unprocessable(
    'ORDER_AMOUNT_REQUIRED',
    'Either items (with price and qty) or total must be provided',
  );
}

async function lockOrderForUpdate(tx: DbTransaction, orderId: string): Promise<OrderRow | undefined> {
  const [order] = await tx
    .select()
    .from(orders)
    .where(eq(orders.id, orderId))
    .for('update');
  return order;
}

export async function pruneExpiredIdempotencyKeys(limit = 500): Promise<number> {
  const db = getDb();
  const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
  const res = await db.execute(sql`
    WITH doomed AS (
      SELECT id FROM idempotency_keys
      WHERE state = 'COMPLETED'
        AND expires_at <= clock_timestamp() - interval '1 hour'
      ORDER BY expires_at ASC
      LIMIT ${safeLimit}
    )
    DELETE FROM idempotency_keys
    WHERE id IN (SELECT id FROM doomed)
  `);
  return res.rowCount ?? 0;
}

export async function createOrder(params: {
  claims: AuthClaims;
  idempotencyKey: string;
  input: CreateOrderRequest;
}): Promise<{ order: OrderResponse; replayed: boolean; statusCode: number }> {
  const { claims, idempotencyKey, input } = params;
  const env = getEnv();
  const db = getDb();

  if (claims.role !== 'customer' && claims.role !== 'admin') {
    throw Errors.forbidden('FORBIDDEN_ROLE', 'Only customers or admins can place orders');
  }

  const key = idempotencyKey.trim();
  if (key.length === 0 || key.length > 128) {
    throw Errors.unprocessable(
      'INVALID_IDEMPOTENCY_KEY',
      'Idempotency-Key header must be 1 to 128 characters',
    );
  }

  const isMarketplaceOrder = Boolean(input.menu_items && input.menu_items.length > 0);
  const currency = (input.currency ?? env.DEFAULT_CURRENCY).toUpperCase();

  // Fetch restaurant, customer default coordinates, and optional saved address in parallel.
  const [[restaurant], [customer], savedAddressRow] = await Promise.all([
    db.select().from(restaurants).where(eq(restaurants.id, input.restaurant_id)).limit(1),
    db
      .select({
        id: users.id,
        defaultLat: users.defaultLat,
        defaultLng: users.defaultLng,
      })
      .from(users)
      .where(eq(users.id, claims.actorId))
      .limit(1),
    input.address_id
      ? db
          .select()
          .from(customerAddresses)
          .where(
            and(
              eq(customerAddresses.id, input.address_id),
              eq(customerAddresses.userId, claims.actorId),
            ),
          )
          .limit(1)
      : Promise.resolve([]),
  ]);

  if (!restaurant || !restaurant.isActive) {
    throw Errors.notFound('RESTAURANT_NOT_FOUND', 'Restaurant not found or inactive');
  }
  if (!customer) {
    throw Errors.unauthorized('USER_NOT_FOUND', 'Authenticated user does not exist');
  }
  if (input.address_id && !savedAddressRow[0]) {
    throw Errors.notFound('ADDRESS_NOT_FOUND', 'Saved delivery address not found');
  }

  if (isMarketplaceOrder && !restaurant.isOpen) {
    throw Errors.conflict('RESTAURANT_CLOSED', `${restaurant.name} is currently closed and not accepting orders`);
  }

  if (
    !input.address_id &&
    input.delivery === undefined &&
    (input.delivery_lat === undefined) !== (input.delivery_lng === undefined)
  ) {
    throw Errors.unprocessable(
      'INVALID_DELIVERY_COORDS',
      'Both delivery_lat and delivery_lng must be provided together',
    );
  }

  const addr = savedAddressRow[0];
  const deliveryLat =
    addr?.lat ?? input.delivery?.lat ?? input.delivery_lat ?? customer.defaultLat ?? restaurant.lat;
  const deliveryLng =
    addr?.lng ?? input.delivery?.lng ?? input.delivery_lng ?? customer.defaultLng ?? restaurant.lng;
  const deliveryAddress =
    (addr ? formatDeliveryAddress(addr) : null) ??
    input.delivery?.address ??
    input.delivery_address ??
    null;

  const deliveryDistanceKm = haversineKm(
    restaurant.lat,
    restaurant.lng,
    deliveryLat,
    deliveryLng,
  );

  // Enforce strict configurable restaurant service radius for marketplace orders BEFORE payment.
  // Preserve MAX_DELIVERY_DISTANCE_KM (default 50 km) for legacy evaluator total-only requests.
  const effectiveMaxKm = isMarketplaceOrder
    ? Math.max(1, restaurant.serviceRadiusKm || env.DEFAULT_SERVICE_RADIUS_KM)
    : env.MAX_DELIVERY_DISTANCE_KM;

  if (deliveryDistanceKm > effectiveMaxKm) {
    throw Errors.unprocessable(
      'DELIVERY_OUT_OF_RANGE',
      isMarketplaceOrder
        ? `This restaurant delivers within ${effectiveMaxKm} km. Your selected location is ${deliveryDistanceKm.toFixed(1)} km away.`
        : `Delivery location is ${deliveryDistanceKm.toFixed(1)} km from the restaurant (maximum allowed is ${effectiveMaxKm} km)`,
      {
        distance_km: Number(deliveryDistanceKm.toFixed(2)),
        max_distance_km: effectiveMaxKm,
        service_radius_km: restaurant.serviceRadiusKm,
      },
    );
  }

  let totalMinor: bigint;
  let subtotalMinor: bigint | null = null;
  let deliveryFeeMinor = 0n;
  let normalizedItems: OrderItem[];

  if (isMarketplaceOrder) {
    const requestedMenuIds = Array.from(new Set(input.menu_items!.map((i) => i.menu_item_id)));
    const dbItems = await db
      .select()
      .from(menuItems)
      .where(inArray(menuItems.id, requestedMenuIds));
    const dbItemMap = new Map(dbItems.map((m) => [m.id, m]));

    let computedSubtotal = 0n;
    const snapshots: OrderItem[] = [];

    for (const reqItem of input.menu_items!) {
      const dbItem = dbItemMap.get(reqItem.menu_item_id);
      if (!dbItem || dbItem.restaurantId !== restaurant.id || dbItem.isArchived) {
        throw Errors.unprocessable(
          'INVALID_MENU_ITEM',
          'One or more selected menu items do not belong to this restaurant or are no longer listed',
          { menu_item_id: reqItem.menu_item_id },
        );
      }
      if (!dbItem.isAvailable) {
        throw Errors.conflict(
          'MENU_ITEM_UNAVAILABLE',
          `"${dbItem.name}" is currently unavailable`,
          { menu_item_id: dbItem.id, item_name: dbItem.name },
        );
      }

      const availableAddons = new Map<string, MenuAddon>(
        (dbItem.addonsJson ?? []).map((a) => [a.id, a]),
      );
      const uniqueAddonIds = Array.from(new Set(reqItem.addon_ids ?? []));
      let addonsUnitMinor = 0n;
      const addonSnapshots: OrderItemAddonSnapshot[] = [];

      for (const addonId of uniqueAddonIds) {
        const addon = availableAddons.get(addonId);
        if (!addon || !addon.is_available) {
          throw Errors.unprocessable(
            'INVALID_MENU_ADDON',
            `Selected add-on "${addonId}" is not available for "${dbItem.name}"`,
            { menu_item_id: dbItem.id, addon_id: addonId },
          );
        }
        const addonMinor = BigInt(addon.price_minor);
        addonsUnitMinor += addonMinor;
        addonSnapshots.push({
          id: addon.id,
          name: addon.name,
          price_minor: addon.price_minor,
          price: minorToMajor(addonMinor),
        });
      }

      const unitTotalMinor = dbItem.priceMinor + addonsUnitMinor;
      const lineTotalMinor = unitTotalMinor * BigInt(reqItem.qty);
      computedSubtotal += lineTotalMinor;

      snapshots.push({
        menu_item_id: dbItem.id,
        name: dbItem.name,
        qty: reqItem.qty,
        price: minorToMajor(unitTotalMinor),
        price_minor: dbItem.priceMinor.toString(),
        line_total_minor: lineTotalMinor.toString(),
        is_veg: dbItem.isVeg,
        addons: addonSnapshots,
        cooking_instructions: reqItem.cooking_instructions?.trim() || null,
      });
    }

    subtotalMinor = computedSubtotal;
    deliveryFeeMinor = restaurant.deliveryFeeMinor ?? BigInt(env.DEFAULT_DELIVERY_FEE_MINOR);
    totalMinor = subtotalMinor + deliveryFeeMinor;
    normalizedItems = snapshots;

    if (input.total !== undefined) {
      const suppliedMinor = majorToMinor(input.total);
      if (suppliedMinor !== totalMinor) {
        throw Errors.unprocessable(
          'ORDER_TOTAL_MISMATCH',
          'Supplied total does not match server-calculated menu total',
          {
            computed_total: minorToMajor(totalMinor),
            supplied_total: minorToMajor(suppliedMinor),
          },
        );
      }
    }
  } else {
    const resolved = resolveTotalMinor(input);
    totalMinor = resolved.totalMinor;
    normalizedItems = resolved.normalizedItems;
  }

  const requestHash = computeRequestHash({
    restaurant_id: input.restaurant_id,
    is_marketplace_order: isMarketplaceOrder,
    menu_items: isMarketplaceOrder ? input.menu_items : undefined,
    items: normalizedItems,
    total_minor: totalMinor.toString(),
    currency,
    delivery_lat: deliveryLat,
    delivery_lng: deliveryLng,
    delivery_address: deliveryAddress,
    delivery_instructions: input.delivery_instructions ?? null,
    cooking_instructions: input.cooking_instructions ?? null,
    note: input.note ?? null,
  });

  const expiresAt = new Date(Date.now() + IDEMPOTENCY_TTL_HOURS * 3600 * 1000);

  const txResult = await db.transaction(async (tx) => {
    // In READ COMMITTED, ON CONFLICT DO NOTHING blocks until an uncommitted duplicate INSERT finishes.
    const claimed = await tx
      .insert(idempotencyKeys)
      .values({
        customerId: claims.actorId,
        operation: IDEMPOTENCY_OPERATION,
        key,
        requestHash,
        state: 'PENDING',
        expiresAt,
      })
      .onConflictDoNothing({
        target: [idempotencyKeys.customerId, idempotencyKeys.operation, idempotencyKeys.key],
      })
      .returning({ id: idempotencyKeys.id });

    let claimedKeyId: string | undefined = claimed[0]?.id;
    if (!claimedKeyId) {
      const [existing] = await tx
        .select()
        .from(idempotencyKeys)
        .where(
          and(
            eq(idempotencyKeys.customerId, claims.actorId),
            eq(idempotencyKeys.operation, IDEMPOTENCY_OPERATION),
            eq(idempotencyKeys.key, key),
          ),
        )
        .limit(1);

      if (!existing) {
        throw Errors.conflict('IDEMPOTENCY_RACE', 'Please retry order creation');
      }
      // BUG-011: Enforce documented 24h idempotency expiration atomically without invalidating
      // active/unexpired retries within the guaranteed retry window.
      if (existing.expiresAt.getTime() <= Date.now()) {
        const reclaimed = await tx
          .update(idempotencyKeys)
          .set({
            requestHash,
            state: 'PENDING',
            orderId: null,
            responseStatus: null,
            responseBody: null,
            expiresAt,
          })
          .where(
            and(
              eq(idempotencyKeys.id, existing.id),
              sql`${idempotencyKeys.expiresAt} <= clock_timestamp()`,
            ),
          )
          .returning({ id: idempotencyKeys.id });
        if (reclaimed.length > 0) {
          claimedKeyId = reclaimed[0]!.id;
        }
      }
      if (!claimedKeyId) {
        if (existing.requestHash !== requestHash) {
          throw Errors.conflict(
            'IDEMPOTENCY_KEY_CONFLICT',
            'Idempotency-Key was already used with a different request payload',
          );
        }
        if (existing.responseBody && existing.responseStatus) {
          return {
            order: existing.responseBody as unknown as OrderResponse,
            replayed: true,
            statusCode: existing.responseStatus,
          };
        }
        throw Errors.conflict('IDEMPOTENCY_IN_PROGRESS', 'Order creation with this key is still in progress');
      }
    }

    const [createdOrder] = await tx
      .insert(orders)
      .values({
        customerId: claims.actorId,
        restaurantId: restaurant.id,
        status: 'PLACED',
        paymentStatus: 'PENDING',
        dispatchStatus: 'NOT_STARTED',
        totalMinor,
        subtotalMinor,
        deliveryFeeMinor,
        isMarketplaceOrder,
        currency,
        itemsJson: normalizedItems,
        deliveryLat,
        deliveryLng,
        deliveryAddress,
        deliveryInstructions: input.delivery_instructions?.trim() || null,
        cookingInstructions: input.cooking_instructions?.trim() || null,
        note: input.note ?? null,
        version: 1,
      })
      .returning();

    if (!createdOrder) {
      throw new Error('Failed to insert order row');
    }

    await tx.insert(orderEvents).values({
      orderId: createdOrder.id,
      eventType: 'ORDER_PLACED',
      fromStatus: null,
      toStatus: 'PLACED',
      actorId: claims.actorId,
      actorRole: claims.role,
      orderVersion: 1,
      metadataJson: {
        total_minor: totalMinor.toString(),
        currency,
        restaurant_id: restaurant.id,
      },
    });

    const serialized = serializeOrder(createdOrder);

    await tx
      .update(idempotencyKeys)
      .set({
        orderId: createdOrder.id,
        responseStatus: 201,
        responseBody: serialized as unknown as Record<string, unknown>,
        state: 'COMPLETED',
      })
      .where(eq(idempotencyKeys.id, claimedKeyId));

    return { order: serialized, replayed: false, statusCode: 201 };
  });

  if (!txResult.replayed) {
    const evt = {
      type: 'status',
      order_id: txResult.order.id,
      restaurant_id: txResult.order.restaurant_id,
      status: txResult.order.status,
      payment_status: txResult.order.payment_status,
      dispatch_status: txResult.order.dispatch_status,
      version: txResult.order.version,
      timestamp: txResult.order.updated_at,
    };
    await Promise.all([
      publishJson(RedisChannels.order(txResult.order.id), evt),
      publishJson(RedisChannels.restaurantOrders(txResult.order.restaurant_id), {
        ...evt,
        type: 'order_created',
      }),
    ]);
  }

  return txResult;
}

export async function assertCanReadOrder(claims: AuthClaims, order: OrderRow): Promise<void> {
  if (claims.role === 'admin') return;
  if (claims.role === 'customer' && order.customerId === claims.actorId) return;
  if (claims.role === 'restaurant' && claims.restaurantIds?.includes(order.restaurantId)) return;
  if (claims.role === 'rider' && claims.riderId && order.assignedRiderId === claims.riderId) return;

  // Fallback DB check in case a restaurant owner created a restaurant after token issuance
  if (claims.role === 'restaurant') {
    const db = getDb();
    const [rest] = await db
      .select({ ownerUserId: restaurants.ownerUserId })
      .from(restaurants)
      .where(eq(restaurants.id, order.restaurantId))
      .limit(1);
    if (rest?.ownerUserId === claims.actorId) return;
  }

  throw Errors.forbidden('FORBIDDEN_ORDER_ACCESS', 'You do not have permission to access this order');
}

export async function getOrderById(claims: AuthClaims, orderId: string): Promise<OrderResponse> {
  const db = getDb();
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order) {
    throw Errors.notFound('ORDER_NOT_FOUND', `Order ${orderId} not found`);
  }
  await assertCanReadOrder(claims, order);
  return serializeOrder(order);
}

async function assertCanMutateOrder(
  tx: DbTransaction,
  claims: AuthClaims,
  order: OrderRow,
  targetStatus: OrderStatus,
): Promise<void> {
  if (claims.role === 'admin') return;

  if (claims.role === 'customer') {
    if (order.customerId !== claims.actorId) {
      throw Errors.forbidden('FORBIDDEN_ORDER_ACCESS', 'Customers may only modify their own orders');
    }
    return;
  }

  if (claims.role === 'restaurant') {
    if (claims.restaurantIds?.includes(order.restaurantId)) return;
    const [rest] = await tx
      .select({ ownerUserId: restaurants.ownerUserId })
      .from(restaurants)
      .where(eq(restaurants.id, order.restaurantId))
      .limit(1);
    if (rest?.ownerUserId === claims.actorId) return;
    throw Errors.forbidden(
      'FORBIDDEN_RESTAURANT_ACCESS',
      'Restaurant may only transition orders belonging to its own store',
    );
  }

  if (claims.role === 'rider') {
    if (!claims.riderId) {
      throw Errors.forbidden('FORBIDDEN_RIDER_ACCESS', 'Rider profile missing from token');
    }
    if (order.assignedRiderId !== claims.riderId) {
      const canRiderPerformTarget = targetStatus === 'PICKED_UP' || targetStatus === 'DELIVERED';
      throw Errors.forbidden(
        'FORBIDDEN_RIDER_ACCESS',
        canRiderPerformTarget
          ? `Only the assigned rider may transition this order to ${targetStatus}`
          : `Role 'rider' is not authorized to transition this order to ${targetStatus}`,
      );
    }
  }
}

export async function updateOrderStatus(params: {
  claims: AuthClaims;
  orderId: string;
  input: UpdateOrderStatusRequest;
}): Promise<OrderResponse> {
  const { claims, orderId, input } = params;
  const db = getDb();
  const queue = getDispatchQueue();

  // Read cached zone surge multiplier OUTSIDE the DB transaction (zero lock contention; safe fallback to 1.0).
  let readyJobPriority: number = DISPATCH_PRIORITY.FRESH;
  if (input.status === 'READY') {
    const env = getEnv();
    if (env.ENABLE_SURGE) {
      try {
        const [meta] = await db
          .select({ zoneId: restaurants.zoneId })
          .from(orders)
          .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
          .where(eq(orders.id, orderId))
          .limit(1);
        if (meta?.zoneId) {
          const cached = await getRedis().hget(RedisKeys.surgeZone(meta.zoneId), 'surge_multiplier');
          const mult = cached ? Number(cached) : 1.0;
          if (Number.isFinite(mult) && mult >= 1.0) {
            readyJobPriority = computeDispatchJobPriority({
              basePriority: DISPATCH_PRIORITY.FRESH,
              surgeMultiplier: mult,
              waitSeconds: 0,
              enableSurge: true,
            });
          }
        }
      } catch {
        readyJobPriority = DISPATCH_PRIORITY.FRESH;
      }
    }
  }

  const updated = await withDeadlockRetry(() =>
    db.transaction(async (tx) => {
      // Strict global lock order step 1: lock orders row first
      const order = await lockOrderForUpdate(tx, orderId);
      if (!order) {
        throw Errors.notFound('ORDER_NOT_FOUND', `Order ${orderId} not found`);
      }

      // Check ownership first so wrong actors get 403 even if attempting an arbitrary transition
      if (claims.role === 'demo_admin') {
        throw Errors.forbidden('DEMO_READ_ONLY', 'Read-only demo sessions cannot modify orders');
      }
      await assertCanMutateOrder(tx, claims, order, input.status);

      // Validate state machine transition, role permission, and payment gate
      assertValidTransition({
        from: order.status,
        to: input.status,
        role: claims.role,
        paymentStatus: order.paymentStatus,
      });

      const nextVersion = order.version + 1;
      const nowRes = await tx.execute(sql`SELECT clock_timestamp() AS ts`);
      const now = new Date(String((nowRes.rows[0] as { ts: unknown }).ts));

      let nextDispatchStatus = order.dispatchStatus;
      let nextPaymentStatus = order.paymentStatus;
      const eventMetadata: Record<string, unknown> = {
        ...(input.reason ? { reason: input.reason } : {}),
      };

      if (input.status === 'READY') {
        nextDispatchStatus = 'WAITING';
        // Transactional dispatch enqueue — committed atomically with READY transition (Phase 2 worker consumes).
        await queue.enqueueDispatchOrder(
          { orderId: order.id, round: order.dispatchRound },
          { tx, priority: readyJobPriority, singletonKey: `dispatch:${order.id}:r${order.dispatchRound}` },
        );
        eventMetadata.dispatch_enqueued = true;
        eventMetadata.dispatch_priority = readyJobPriority;
      }

      if (input.status === 'PICKED_UP') {
        // Verify active assignment exists (and matches rider unless admin)
        const [activeAssignment] = await tx
          .select()
          .from(assignments)
          .where(and(eq(assignments.orderId, order.id), eq(assignments.state, 'ACTIVE')))
          .limit(1);

        if (!activeAssignment) {
          throw Errors.conflict(
            'NO_ACTIVE_ASSIGNMENT',
            'Order cannot be marked PICKED_UP without an active rider assignment',
          );
        }
        if (claims.role === 'rider' && activeAssignment.riderId !== claims.riderId) {
          throw Errors.forbidden(
            'FORBIDDEN_RIDER_ACCESS',
            'Only the assigned rider may mark this order PICKED_UP',
          );
        }

        // B1: Prune completed PICKUP stop so batched ETA stops chaining the finished leg + pickup buffer.
        if (order.batchId) {
          await tx.execute(sql`SELECT id FROM batches WHERE id = ${order.batchId} FOR UPDATE`);
          const [batch] = await tx
            .select()
            .from(batches)
            .where(eq(batches.id, order.batchId))
            .limit(1);
          if (batch && batch.state === 'ACTIVE') {
            const remainingStops = batch.routeStopsJson.filter(
              (s) => !(s.order_id === order.id && s.type.toUpperCase() === 'PICKUP'),
            );
            if (remainingStops.length !== batch.routeStopsJson.length) {
              await tx
                .update(batches)
                .set({ routeStopsJson: remainingStops, updatedAt: now })
                .where(eq(batches.id, batch.id));
            }
          }
        }
      }

      if (input.status === 'DELIVERED') {
        // Fetch active assignment rider IDs so we lock riders BEFORE assignments (strict lock order!)
        const activeRows = await tx
          .select({ id: assignments.id, riderId: assignments.riderId })
          .from(assignments)
          .where(and(eq(assignments.orderId, order.id), eq(assignments.state, 'ACTIVE')))
          .orderBy(asc(assignments.riderId));

        if (activeRows.length === 0) {
          throw Errors.conflict(
            'NO_ACTIVE_ASSIGNMENT',
            'Order cannot be marked DELIVERED without an active rider assignment',
          );
        }
        const assignment = activeRows[0]!;
        if (claims.role === 'rider' && assignment.riderId !== claims.riderId) {
          throw Errors.forbidden(
            'FORBIDDEN_RIDER_ACCESS',
            'Only the assigned rider may mark this order DELIVERED',
          );
        }

        // Strict lock order step 2: lock rider
        await tx.execute(sql`SELECT id FROM riders WHERE id = ${assignment.riderId} FOR UPDATE`);
        // Strict lock order step 4: lock assignment
        await tx.execute(sql`SELECT id FROM assignments WHERE id = ${assignment.id} FOR UPDATE`);

        await tx
          .update(assignments)
          .set({ state: 'COMPLETED', endedAt: now })
          .where(eq(assignments.id, assignment.id));

        await tx
          .update(riders)
          .set({ activeCount: sql`${riders.activeCount} - 1` })
          .where(and(eq(riders.id, assignment.riderId), sql`${riders.activeCount} >= 1`));

        nextDispatchStatus = 'COMPLETED';
        eventMetadata.released_rider_id = assignment.riderId;

        // B3: Prune delivered order's stops from batch and complete batch if no active assignments remain.
        if (order.batchId) {
          await tx.execute(sql`SELECT id FROM batches WHERE id = ${order.batchId} FOR UPDATE`);
          const [batch] = await tx
            .select()
            .from(batches)
            .where(eq(batches.id, order.batchId))
            .limit(1);
          if (batch) {
            const remainingStops = batch.routeStopsJson.filter((s) => s.order_id !== order.id);
            const remainingActive = await tx
              .select({ id: assignments.id })
              .from(assignments)
              .where(and(eq(assignments.batchId, batch.id), eq(assignments.state, 'ACTIVE')))
              .limit(1);
            await tx
              .update(batches)
              .set({
                routeStopsJson: remainingStops,
                state: remainingActive.length === 0 ? 'COMPLETED' : 'ACTIVE',
                updatedAt: now,
              })
              .where(eq(batches.id, batch.id));
          }
        }

        const [rest] = await tx
          .select({ zoneId: restaurants.zoneId })
          .from(restaurants)
          .where(eq(restaurants.id, order.restaurantId))
          .limit(1);

        if (rest) {
          await queue.enqueueWakeNearby(
            { zoneId: rest.zoneId, riderId: assignment.riderId },
            { tx, singletonKey: `wake:${rest.zoneId}` },
          );
        }
      }

      if (input.status === 'CANCELLED') {
        nextDispatchStatus = 'CANCELLED';
        if (order.paymentStatus === 'SUCCEEDED') {
          nextPaymentStatus = 'REFUND_PENDING';
          eventMetadata.refund_marked = true;
        }

        // Find related pending offers & active assignments before locking riders in sorted ID order.
        const pendingOffers = await tx
          .select({ id: dispatchOffers.id, riderId: dispatchOffers.riderId })
          .from(dispatchOffers)
          .where(and(eq(dispatchOffers.orderId, order.id), eq(dispatchOffers.state, 'PENDING')));

        const activeAssignments = await tx
          .select({ id: assignments.id, riderId: assignments.riderId })
          .from(assignments)
          .where(and(eq(assignments.orderId, order.id), eq(assignments.state, 'ACTIVE')));

        const riderIdsToLock = Array.from(
          new Set([
            ...pendingOffers.map((o) => o.riderId),
            ...activeAssignments.map((a) => a.riderId),
          ]),
        ).sort();

        if (riderIdsToLock.length > 0) {
          // Strict lock order step 2: lock riders in deterministic ascending order
          await tx
            .select({ id: riders.id })
            .from(riders)
            .where(inArray(riders.id, riderIdsToLock))
            .orderBy(asc(riders.id))
            .for('update');
        }

        if (pendingOffers.length > 0) {
          const offerIds = pendingOffers.map((o) => o.id).sort();
          await tx
            .select({ id: dispatchOffers.id })
            .from(dispatchOffers)
            .where(inArray(dispatchOffers.id, offerIds))
            .orderBy(asc(dispatchOffers.id))
            .for('update');
          await tx
            .update(dispatchOffers)
            .set({ state: 'CANCELLED', respondedAt: now, reason: input.reason ?? 'ORDER_CANCELLED' })
            .where(inArray(dispatchOffers.id, offerIds));

          for (const offer of pendingOffers) {
            await tx
              .update(riders)
              .set({ reservedCount: sql`${riders.reservedCount} - 1` })
              .where(and(eq(riders.id, offer.riderId), sql`${riders.reservedCount} >= 1`));
          }
          eventMetadata.cancelled_offers = offerIds.length;
        }

        if (activeAssignments.length > 0) {
          const assignmentIds = activeAssignments.map((a) => a.id).sort();
          await tx
            .select({ id: assignments.id })
            .from(assignments)
            .where(inArray(assignments.id, assignmentIds))
            .orderBy(asc(assignments.id))
            .for('update');
          await tx
            .update(assignments)
            .set({ state: 'CANCELLED', endedAt: now })
            .where(inArray(assignments.id, assignmentIds));

          for (const assignment of activeAssignments) {
            await tx
              .update(riders)
              .set({ activeCount: sql`${riders.activeCount} - 1` })
              .where(and(eq(riders.id, assignment.riderId), sql`${riders.activeCount} >= 1`));
          }
          eventMetadata.cancelled_assignments = assignmentIds.length;
        }

        // B3: Prune cancelled order's stops from batch and complete batch when no active assignments remain.
        if (order.batchId) {
          await tx.execute(sql`SELECT id FROM batches WHERE id = ${order.batchId} FOR UPDATE`);
          const [batch] = await tx
            .select()
            .from(batches)
            .where(eq(batches.id, order.batchId))
            .limit(1);
          if (batch) {
            const remainingStops = batch.routeStopsJson.filter((s) => s.order_id !== order.id);
            const remainingActive = await tx
              .select({ id: assignments.id })
              .from(assignments)
              .where(and(eq(assignments.batchId, batch.id), eq(assignments.state, 'ACTIVE')))
              .limit(1);
            await tx
              .update(batches)
              .set({
                routeStopsJson: remainingStops,
                state: remainingActive.length === 0 ? 'COMPLETED' : 'ACTIVE',
                updatedAt: now,
              })
              .where(eq(batches.id, batch.id));
          }
        }
      }

      const [saved] = await tx
        .update(orders)
        .set({
          status: input.status,
          paymentStatus: nextPaymentStatus,
          dispatchStatus: nextDispatchStatus,
          version: nextVersion,
          updatedAt: now,
          ...(input.status === 'ACCEPTED' ? { acceptedAt: now } : {}),
          ...(input.status === 'READY' ? { readyAt: now } : {}),
          ...(input.status === 'PICKED_UP' ? { pickedUpAt: now } : {}),
          ...(input.status === 'DELIVERED' ? { deliveredAt: now } : {}),
          ...(input.status === 'CANCELLED' ? { cancelledAt: now } : {}),
        })
        .where(eq(orders.id, order.id))
        .returning();

      if (!saved) {
        throw new Error('Failed to persist updated order state');
      }

      await tx.insert(orderEvents).values({
        orderId: order.id,
        eventType: `STATUS_${input.status}`,
        fromStatus: order.status,
        toStatus: input.status,
        actorId: claims.actorId,
        actorRole: claims.role,
        orderVersion: nextVersion,
        metadataJson: eventMetadata,
      });

      return serializeOrder(saved);
    }),
  );

  if (
    updated.assigned_rider_id &&
    (updated.status === 'DELIVERED' || updated.status === 'CANCELLED')
  ) {
    await invalidateRiderActiveOrdersCache(updated.assigned_rider_id);
  }

  const statusEvt = {
    type: 'status',
    order_id: updated.id,
    restaurant_id: updated.restaurant_id,
    status: updated.status,
    payment_status: updated.payment_status,
    dispatch_status: updated.dispatch_status,
    version: updated.version,
    timestamp: updated.updated_at,
  };
  await Promise.all([
    publishJson(RedisChannels.order(updated.id), statusEvt),
    publishJson(RedisChannels.restaurantOrders(updated.restaurant_id), {
      ...statusEvt,
      type: 'order_updated',
    }),
  ]);

  return updated;
}

export { getSqlState };
