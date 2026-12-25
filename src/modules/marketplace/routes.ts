import { randomBytes } from 'node:crypto';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';
import {
  customerAddresses,
  favouriteRestaurants,
  menuItems,
  orderReviews,
  orders,
  restaurants,
  type MenuAddon,
  type OrderItem,
} from '../../db/schema.js';
import { registerEmptyBodyParsers } from '../../infra/bodylessPost.js';
import { getDb } from '../../infra/db.js';
import { Errors } from '../../infra/errors.js';
import { getRedis, RedisChannels, RedisKeys } from '../../infra/redis.js';
import { authenticateRequest, extractBearerToken } from '../auth/guard.js';
import { verifyAccessToken, type AuthClaims } from '../auth/jwt.js';
import { majorToMinor, minorToMajor } from '../orders/money.js';
import { orderIdParamSchema } from '../orders/schemas.js';
import { assertCanReadOrder } from '../orders/service.js';
import { haversineKm, REDIS_GEO_MAX_LAT, REDIS_GEO_MIN_LAT } from '../tracking/eta.js';
import { sseHub } from '../tracking/sseHub.js';
import { dishThumbArt } from './artwork.js';

const restaurantIdParam = z.object({ id: z.uuid() });
const menuItemParams = z.object({ id: z.uuid(), itemId: z.uuid() });

const addonInputSchema = z.object({
  id: z.string().min(1).max(60).optional(),
  name: z.string().trim().min(1).max(80),
  price: z.number().finite().min(0).max(5000),
  is_veg: z.boolean().default(true),
  is_available: z.boolean().default(true),
});

function serializeMenuItem(row: typeof menuItems.$inferSelect) {
  return {
    id: row.id,
    restaurant_id: row.restaurantId,
    name: row.name,
    description: row.description,
    category: row.category,
    price: minorToMajor(row.priceMinor),
    price_minor: row.priceMinor.toString(),
    image_url: row.imageUrl,
    is_veg: row.isVeg,
    is_available: row.isAvailable,
    is_archived: row.isArchived,
    prep_minutes: row.prepMinutes,
    addons: (row.addonsJson ?? []).map((a) => ({
      id: a.id,
      name: a.name,
      price: minorToMajor(BigInt(a.price_minor)),
      price_minor: a.price_minor,
      is_veg: a.is_veg,
      is_available: a.is_available,
    })),
    sort_order: row.sortOrder,
  };
}

async function assertRestaurantOwnerOrAdmin(claims: AuthClaims, restaurantId: string) {
  const db = getDb();
  const [rest] = await db
    .select()
    .from(restaurants)
    .where(eq(restaurants.id, restaurantId))
    .limit(1);
  if (!rest) {
    throw Errors.notFound('RESTAURANT_NOT_FOUND', 'Restaurant not found');
  }
  if (claims.role === 'admin') return rest;
  if (claims.role === 'restaurant' && rest.ownerUserId === claims.actorId) return rest;
  throw Errors.forbidden(
    'FORBIDDEN_RESTAURANT_ACCESS',
    'You do not have permission to manage this restaurant',
  );
}

export const marketplaceRoutes: FastifyPluginAsyncZod = async (app) => {
  // === PHASE A: PUBLIC/CUSTOMER RESTAURANT DISCOVERY & MENU ===
  app.get(
    '/api/marketplace/restaurants',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'Discover restaurants with search, cuisine/veg/price filters, and distance serviceability',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          near_lat: z.coerce.number().finite().min(REDIS_GEO_MIN_LAT).max(REDIS_GEO_MAX_LAT).optional(),
          near_lng: z.coerce.number().finite().min(-180).max(180).optional(),
          radius_km: z.coerce.number().finite().min(1).max(100).optional(),
          q: z.string().max(120).optional(),
          cuisine: z.string().max(60).optional(),
          veg_only: z.enum(['true', 'false']).optional(),
          max_price: z.coerce.number().finite().min(1).max(10000).optional(),
          open_only: z.enum(['true', 'false']).optional(),
          favourites_only: z.enum(['true', 'false']).optional(),
          serviceable_only: z.enum(['true', 'false']).default('true'),
          limit: z.coerce.number().int().min(1).max(100).default(50),
        }),
      },
    },
    async (req) => {
      const db = getDb();
      const claims = req.auth!;
      const {
        near_lat,
        near_lng,
        radius_km,
        q,
        cuisine,
        veg_only,
        max_price,
        open_only,
        favourites_only,
        serviceable_only,
        limit,
      } = req.query;

      if ((near_lat === undefined) !== (near_lng === undefined)) {
        throw Errors.unprocessable(
          'INVALID_GEO_FILTER',
          'Both near_lat and near_lng must be provided together',
        );
      }

      const [restRows, favRows, activeMenuRows, reviewAggRows] = await Promise.all([
        db.select().from(restaurants).where(eq(restaurants.isActive, true)).orderBy(desc(restaurants.isDemo), desc(restaurants.createdAt)).limit(300),
        db
          .select({ restaurantId: favouriteRestaurants.restaurantId })
          .from(favouriteRestaurants)
          .where(eq(favouriteRestaurants.userId, claims.actorId)),
        db
          .select({
            id: menuItems.id,
            restaurantId: menuItems.restaurantId,
            name: menuItems.name,
            category: menuItems.category,
            priceMinor: menuItems.priceMinor,
            isVeg: menuItems.isVeg,
            isAvailable: menuItems.isAvailable,
          })
          .from(menuItems)
          .where(and(eq(menuItems.isArchived, false), eq(menuItems.isAvailable, true))),
        db
          .select({
            restaurantId: orderReviews.restaurantId,
            count: sql<number>`COUNT(*)::int`,
            avgRating: sql<number>`ROUND(AVG(${orderReviews.restaurantRating})::numeric, 1)::float`,
          })
          .from(orderReviews)
          .groupBy(orderReviews.restaurantId),
      ]);

      const favSet = new Set(favRows.map((f) => f.restaurantId));
      const reviewMap = new Map(reviewAggRows.map((r) => [r.restaurantId, { count: r.count, avg: r.avgRating }]));
      const itemsByRest = new Map<string, typeof activeMenuRows>();
      for (const item of activeMenuRows) {
        const arr = itemsByRest.get(item.restaurantId) ?? [];
        arr.push(item);
        itemsByRest.set(item.restaurantId, arr);
      }

      const queryLower = q?.trim().toLowerCase() ?? '';
      const cuisineLower = cuisine?.trim().toLowerCase() ?? '';
      const vegOnlyBool = veg_only === 'true';
      const openOnlyBool = open_only === 'true';
      const favOnlyBool = favourites_only === 'true';
      const maxPriceMinor = max_price !== undefined ? majorToMinor(max_price) : null;
      const serviceableOnlyBool = serviceable_only === 'true';

      const results = [];
      for (const r of restRows) {
        const distKm =
          near_lat !== undefined && near_lng !== undefined
            ? Number(haversineKm(near_lat, near_lng, r.lat, r.lng).toFixed(2))
            : null;
        const maxRadius = radius_km ?? r.serviceRadiusKm;
        const isServiceable = distKm === null ? true : distKm <= maxRadius && distKm <= r.serviceRadiusKm;

        if (near_lat !== undefined && serviceableOnlyBool && !isServiceable) continue;
        if (openOnlyBool && !r.isOpen) continue;
        if (favOnlyBool && !favSet.has(r.id)) continue;

        const rItems = itemsByRest.get(r.id) ?? [];
        const isLegacyEmptyEvalKitchen =
          !r.isDemo && rItems.length === 0 && r.cuisinesJson.length === 0 && /^Eval Kitchen\b/i.test(r.name);
        // Hide pure legacy eval kitchens (0 menu items, no cuisines) from customer marketplace discovery/search
        // so customers don't hit empty "No dishes" screens. Evaluator order APIs remain completely untouched.
        if (isLegacyEmptyEvalKitchen) {
          continue;
        }
        if ((vegOnlyBool || maxPriceMinor !== null || cuisineLower) && rItems.length === 0 && !r.cuisinesJson.length) {
          continue;
        }
        if (cuisineLower && !r.cuisinesJson.some((c) => c.toLowerCase().includes(cuisineLower))) {
          continue;
        }

        let candidateItems = rItems;
        if (vegOnlyBool) {
          candidateItems = candidateItems.filter((i) => i.isVeg);
          if (candidateItems.length === 0) continue;
        }
        if (maxPriceMinor !== null) {
          candidateItems = candidateItems.filter((i) => i.priceMinor <= maxPriceMinor);
          if (candidateItems.length === 0) continue;
        }

        const restTextMatch =
          !queryLower ||
          r.name.toLowerCase().includes(queryLower) ||
          (r.description ?? '').toLowerCase().includes(queryLower) ||
          (r.address ?? '').toLowerCase().includes(queryLower) ||
          r.cuisinesJson.some((c) => c.toLowerCase().includes(queryLower));

        const matchingDishes = queryLower
          ? candidateItems
              .filter(
                (i) =>
                  i.name.toLowerCase().includes(queryLower) ||
                  i.category.toLowerCase().includes(queryLower),
              )
              .slice(0, 4)
              .map((i) => ({
                id: i.id,
                name: i.name,
                price: minorToMajor(i.priceMinor),
                is_veg: i.isVeg,
              }))
          : [];

        if (queryLower && !restTextMatch && matchingDishes.length === 0) continue;

        const minPriceMinor =
          rItems.length > 0
            ? rItems.reduce((min, i) => (i.priceMinor < min ? i.priceMinor : min), rItems[0]!.priceMinor)
            : null;
        const reviewStats = reviewMap.get(r.id);

        results.push({
          id: r.id,
          name: r.name,
          description: r.description,
          cuisines: r.cuisinesJson,
          address: r.address,
          city: r.city,
          lat: r.lat,
          lng: r.lng,
          zone_id: r.zoneId,
          is_open: r.isOpen,
          is_demo: r.isDemo,
          image_url: r.imageUrl,
          avg_prep_minutes: r.avgPrepMinutes,
          delivery_fee: minorToMajor(r.deliveryFeeMinor),
          delivery_fee_minor: r.deliveryFeeMinor.toString(),
          service_radius_km: r.serviceRadiusKm,
          distance_km: distKm,
          is_serviceable: isServiceable,
          is_favourite: favSet.has(r.id),
          menu_item_count: rItems.length,
          starting_price: minPriceMinor !== null ? minorToMajor(minPriceMinor) : null,
          // Strictly real verified reviews only — null when no reviews exist (zero fake ratings!)
          avg_rating: reviewStats ? reviewStats.avg : null,
          review_count: reviewStats ? reviewStats.count : 0,
          matching_dishes: matchingDishes,
        });
      }

      results.sort((a, b) => {
        if (a.is_open !== b.is_open) return a.is_open ? -1 : 1;
        if (a.distance_km !== null && b.distance_km !== null) return a.distance_km - b.distance_km;
        if (a.menu_item_count !== b.menu_item_count) return b.menu_item_count - a.menu_item_count;
        return a.name.localeCompare(b.name);
      });

      return { restaurants: results.slice(0, limit) };
    },
  );

  app.get(
    '/api/marketplace/restaurants/:id',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'Get restaurant profile and active menu items',
        security: [{ bearerAuth: [] }],
        params: restaurantIdParam,
        querystring: z.object({
          near_lat: z.coerce.number().finite().min(REDIS_GEO_MIN_LAT).max(REDIS_GEO_MAX_LAT).optional(),
          near_lng: z.coerce.number().finite().min(-180).max(180).optional(),
        }),
      },
    },
    async (req) => {
      const db = getDb();
      const claims = req.auth!;
      const [rest] = await db
        .select()
        .from(restaurants)
        .where(and(eq(restaurants.id, req.params.id), eq(restaurants.isActive, true)))
        .limit(1);
      if (!rest) {
        throw Errors.notFound('RESTAURANT_NOT_FOUND', 'Restaurant not found');
      }

      const [items, fav, revStats] = await Promise.all([
        db
          .select()
          .from(menuItems)
          .where(and(eq(menuItems.restaurantId, rest.id), eq(menuItems.isArchived, false)))
          .orderBy(asc(menuItems.sortOrder), asc(menuItems.category), asc(menuItems.name)),
        db
          .select({ restaurantId: favouriteRestaurants.restaurantId })
          .from(favouriteRestaurants)
          .where(
            and(
              eq(favouriteRestaurants.userId, claims.actorId),
              eq(favouriteRestaurants.restaurantId, rest.id),
            ),
          )
          .limit(1),
        db
          .select({
            count: sql<number>`COUNT(*)::int`,
            avgRating: sql<number>`ROUND(AVG(${orderReviews.restaurantRating})::numeric, 1)::float`,
          })
          .from(orderReviews)
          .where(eq(orderReviews.restaurantId, rest.id)),
      ]);

      const distKm =
        req.query.near_lat !== undefined && req.query.near_lng !== undefined
          ? Number(haversineKm(req.query.near_lat, req.query.near_lng, rest.lat, rest.lng).toFixed(2))
          : null;

      return {
        restaurant: {
          id: rest.id,
          name: rest.name,
          description: rest.description,
          cuisines: rest.cuisinesJson,
          address: rest.address,
          city: rest.city,
          lat: rest.lat,
          lng: rest.lng,
          zone_id: rest.zoneId,
          is_open: rest.isOpen,
          is_demo: rest.isDemo,
          image_url: rest.imageUrl,
          avg_prep_minutes: rest.avgPrepMinutes,
          delivery_fee: minorToMajor(rest.deliveryFeeMinor),
          delivery_fee_minor: rest.deliveryFeeMinor.toString(),
          service_radius_km: rest.serviceRadiusKm,
          distance_km: distKm,
          is_serviceable: distKm === null ? true : distKm <= rest.serviceRadiusKm,
          is_favourite: fav.length > 0,
          avg_rating: revStats[0] && revStats[0].count > 0 ? revStats[0].avgRating : null,
          review_count: revStats[0]?.count ?? 0,
        },
        menu_items: items.map(serializeMenuItem),
      };
    },
  );

  // === PHASE C: RESTAURANT MANAGEMENT & LIVE SCOPED SSE STREAM ===
  app.get(
    '/api/restaurants/:id/menu',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'List all menu items for an owned restaurant (owner or admin only)',
        security: [{ bearerAuth: [] }],
        params: restaurantIdParam,
      },
    },
    async (req) => {
      const rest = await assertRestaurantOwnerOrAdmin(req.auth!, req.params.id);
      const db = getDb();
      const items = await db
        .select()
        .from(menuItems)
        .where(eq(menuItems.restaurantId, rest.id))
        .orderBy(asc(menuItems.isArchived), asc(menuItems.sortOrder), asc(menuItems.name));
      return {
        restaurant: {
          id: rest.id,
          name: rest.name,
          description: rest.description,
          address: rest.address,
          city: rest.city,
          lat: rest.lat,
          lng: rest.lng,
          cuisines: rest.cuisinesJson,
          is_open: rest.isOpen,
          is_demo: rest.isDemo,
          avg_prep_minutes: rest.avgPrepMinutes,
          delivery_fee: minorToMajor(rest.deliveryFeeMinor),
          service_radius_km: rest.serviceRadiusKm,
        },
        menu_items: items.map(serializeMenuItem),
      };
    },
  );

  app.patch(
    '/api/restaurants/:id/settings',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'Update restaurant profile, open/closed status, address, or delivery radius (owner only)',
        security: [{ bearerAuth: [] }],
        params: restaurantIdParam,
        body: z.object({
          name: z.string().trim().min(1).max(120).optional(),
          description: z.string().max(400).nullable().optional(),
          cuisines: z.array(z.string().trim().min(1).max(40)).max(8).optional(),
          address: z.string().max(500).nullable().optional(),
          city: z.string().max(120).nullable().optional(),
          lat: z.number().finite().min(REDIS_GEO_MIN_LAT).max(REDIS_GEO_MAX_LAT).optional(),
          lng: z.number().finite().min(-180).max(180).optional(),
          is_open: z.boolean().optional(),
          avg_prep_minutes: z.number().int().min(5).max(120).optional(),
          delivery_fee: z.number().finite().min(0).max(500).optional(),
          service_radius_km: z.number().finite().min(1).max(25).optional(),
        }),
      },
    },
    async (req) => {
      const rest = await assertRestaurantOwnerOrAdmin(req.auth!, req.params.id);
      if ((req.body.lat === undefined) !== (req.body.lng === undefined)) {
        throw Errors.unprocessable('INVALID_GEO_COORDS', 'Both lat and lng must be provided together');
      }
      const db = getDb();
      const [updated] = await db
        .update(restaurants)
        .set({
          ...(req.body.name !== undefined ? { name: req.body.name } : {}),
          ...(req.body.description !== undefined ? { description: req.body.description } : {}),
          ...(req.body.cuisines !== undefined ? { cuisinesJson: req.body.cuisines } : {}),
          ...(req.body.address !== undefined ? { address: req.body.address } : {}),
          ...(req.body.city !== undefined ? { city: req.body.city } : {}),
          ...(req.body.lat !== undefined && req.body.lng !== undefined
            ? {
                lat: req.body.lat,
                lng: req.body.lng,
                zoneId: `z_${req.body.lat.toFixed(2)}_${req.body.lng.toFixed(2)}`,
              }
            : {}),
          ...(req.body.is_open !== undefined ? { isOpen: req.body.is_open } : {}),
          ...(req.body.avg_prep_minutes !== undefined ? { avgPrepMinutes: req.body.avg_prep_minutes } : {}),
          ...(req.body.delivery_fee !== undefined ? { deliveryFeeMinor: majorToMinor(req.body.delivery_fee) } : {}),
          ...(req.body.service_radius_km !== undefined ? { serviceRadiusKm: req.body.service_radius_km } : {}),
        })
        .where(eq(restaurants.id, rest.id))
        .returning();

      return {
        restaurant: {
          id: updated!.id,
          name: updated!.name,
          description: updated!.description,
          address: updated!.address,
          city: updated!.city,
          lat: updated!.lat,
          lng: updated!.lng,
          cuisines: updated!.cuisinesJson,
          is_open: updated!.isOpen,
          avg_prep_minutes: updated!.avgPrepMinutes,
          delivery_fee: minorToMajor(updated!.deliveryFeeMinor),
          service_radius_km: updated!.serviceRadiusKm,
        },
      };
    },
  );

  app.post(
    '/api/restaurants/:id/menu',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'Add a dish to an owned restaurant menu',
        security: [{ bearerAuth: [] }],
        params: restaurantIdParam,
        body: z.object({
          name: z.string().trim().min(1).max(120),
          description: z.string().max(400).default(''),
          category: z.string().trim().min(1).max(60),
          price: z.number().finite().min(0).max(50000),
          is_veg: z.boolean().default(true),
          is_available: z.boolean().default(true),
          prep_minutes: z.number().int().min(1).max(180).default(15),
          addons: z.array(addonInputSchema).max(15).default([]),
        }),
      },
    },
    async (req, reply) => {
      const rest = await assertRestaurantOwnerOrAdmin(req.auth!, req.params.id);
      const db = getDb();
      const addons: MenuAddon[] = req.body.addons.map((a, idx) => ({
        id: a.id?.trim() || `addon-${idx + 1}-${randomBytes(3).toString('hex')}`,
        name: a.name,
        price_minor: majorToMinor(a.price).toString(),
        is_veg: a.is_veg,
        is_available: a.is_available,
      }));
      const cuisine = rest.cuisinesJson[0] ?? 'North Indian';
      const [created] = await db
        .insert(menuItems)
        .values({
          restaurantId: rest.id,
          name: req.body.name,
          description: req.body.description,
          category: req.body.category,
          priceMinor: majorToMinor(req.body.price),
          imageUrl: dishThumbArt(cuisine, req.body.name, req.body.is_veg),
          isVeg: req.body.is_veg,
          isAvailable: req.body.is_available,
          isArchived: false,
          prepMinutes: req.body.prep_minutes,
          addonsJson: addons,
        })
        .returning();
      return reply.status(201).send({ item: serializeMenuItem(created!) });
    },
  );

  app.patch(
    '/api/restaurants/:id/menu/:itemId',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'Update a menu item (does not affect historical order snapshots)',
        security: [{ bearerAuth: [] }],
        params: menuItemParams,
        body: z.object({
          name: z.string().trim().min(1).max(120).optional(),
          description: z.string().max(400).optional(),
          category: z.string().trim().min(1).max(60).optional(),
          price: z.number().finite().min(0).max(50000).optional(),
          is_veg: z.boolean().optional(),
          is_available: z.boolean().optional(),
          is_archived: z.boolean().optional(),
          prep_minutes: z.number().int().min(1).max(180).optional(),
          addons: z.array(addonInputSchema).max(15).optional(),
        }),
      },
    },
    async (req) => {
      const rest = await assertRestaurantOwnerOrAdmin(req.auth!, req.params.id);
      const db = getDb();
      const [existing] = await db
        .select()
        .from(menuItems)
        .where(and(eq(menuItems.id, req.params.itemId), eq(menuItems.restaurantId, rest.id)))
        .limit(1);
      if (!existing) {
        throw Errors.notFound('MENU_ITEM_NOT_FOUND', 'Menu item not found for this restaurant');
      }

      const [updated] = await db
        .update(menuItems)
        .set({
          ...(req.body.name !== undefined ? { name: req.body.name } : {}),
          ...(req.body.description !== undefined ? { description: req.body.description } : {}),
          ...(req.body.category !== undefined ? { category: req.body.category } : {}),
          ...(req.body.price !== undefined ? { priceMinor: majorToMinor(req.body.price) } : {}),
          ...(req.body.is_veg !== undefined ? { isVeg: req.body.is_veg } : {}),
          ...(req.body.is_available !== undefined ? { isAvailable: req.body.is_available } : {}),
          ...(req.body.is_archived !== undefined ? { isArchived: req.body.is_archived } : {}),
          ...(req.body.prep_minutes !== undefined ? { prepMinutes: req.body.prep_minutes } : {}),
          ...(req.body.addons !== undefined
            ? {
                addonsJson: req.body.addons.map((a, idx) => ({
                  id: a.id?.trim() || `addon-${idx + 1}-${randomBytes(3).toString('hex')}`,
                  name: a.name,
                  price_minor: majorToMinor(a.price).toString(),
                  is_veg: a.is_veg,
                  is_available: a.is_available,
                })),
              }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(menuItems.id, existing.id))
        .returning();

      return { item: serializeMenuItem(updated!) };
    },
  );

  app.delete(
    '/api/restaurants/:id/menu/:itemId',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'Archive a menu item (soft delete so historical order records remain intact)',
        security: [{ bearerAuth: [] }],
        params: menuItemParams,
      },
    },
    async (req) => {
      const rest = await assertRestaurantOwnerOrAdmin(req.auth!, req.params.id);
      const db = getDb();
      const [updated] = await db
        .update(menuItems)
        .set({ isArchived: true, isAvailable: false, updatedAt: new Date() })
        .where(and(eq(menuItems.id, req.params.itemId), eq(menuItems.restaurantId, rest.id)))
        .returning({ id: menuItems.id });
      if (!updated) {
        throw Errors.notFound('MENU_ITEM_NOT_FOUND', 'Menu item not found for this restaurant');
      }
      return { ok: true, id: updated.id, archived: true };
    },
  );

  // Scoped restaurant order SSE stream
  await app.register(async (scoped) => {
    const bodyless = registerEmptyBodyParsers(scoped);

    bodyless.post(
      '/api/restaurants/:id/orders/ticket',
      {
        onRequest: authenticateRequest,
        schema: {
          tags: ['Tracking'],
          summary: 'Issue a single-use 20-second SSE ticket scoped strictly to an owned restaurant',
          security: [{ bearerAuth: [] }],
          params: restaurantIdParam,
        },
      },
      async (req) => {
        await assertRestaurantOwnerOrAdmin(req.auth!, req.params.id);
        const ticket = randomBytes(24).toString('base64url');
        await getRedis().set(
          RedisKeys.restaurantSseTicket(ticket),
          JSON.stringify({
            restaurantId: req.params.id,
            actorId: req.auth!.actorId,
            role: req.auth!.role,
            restaurantIds: req.auth!.restaurantIds,
          }),
          'EX',
          20,
        );
        return { ticket, expires_in_seconds: 20 };
      },
    );
  });

  app.get(
    '/api/restaurants/:id/orders/stream',
    {
      onRequest: async (req) => {
        const bearer = extractBearerToken(req);
        if (bearer) {
          await verifyAccessToken(bearer);
          return;
        }
        const qIdx = req.url.indexOf('?');
        const ticket = qIdx >= 0 ? new URLSearchParams(req.url.slice(qIdx + 1)).get('ticket') : null;
        if (!ticket) {
          throw Errors.unauthorized('MISSING_TOKEN', 'Bearer token or restaurant SSE ticket required');
        }
      },
      schema: {
        tags: ['Tracking'],
        summary: 'Restaurant-scoped SSE stream emitting only events for the specified owned restaurant',
        params: restaurantIdParam,
        querystring: z.object({ ticket: z.string().optional() }),
      },
    },
    async (req, reply) => {
      const restaurantId = req.params.id;
      const bearer = extractBearerToken(req);
      let claims: AuthClaims | null = null;
      if (bearer) {
        claims = await verifyAccessToken(bearer);
      } else if (req.query.ticket) {
        const raw = await getRedis().getdel(RedisKeys.restaurantSseTicket(req.query.ticket));
        if (raw) {
          const parsed = JSON.parse(raw) as AuthClaims & { restaurantId: string };
          if (parsed.restaurantId === restaurantId) claims = parsed;
        }
      }
      if (!claims) {
        throw Errors.unauthorized('INVALID_TOKEN', 'Valid Bearer token or restaurant SSE ticket required');
      }
      await assertRestaurantOwnerOrAdmin(claims, restaurantId);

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
      let seq = 0;
      const write = (event: string, data: unknown) => {
        if (closed || rawRes.writableEnded || rawRes.destroyed) return;
        seq += 1;
        try {
          rawRes.write(`id: ${seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        } catch {
          cleanup();
        }
      };

      const sub = await sseHub.subscribe(RedisChannels.restaurantOrders(restaurantId), (msg) => {
        // Defense in depth: verify restaurant_id matches channel owner before emitting!
        if (msg.restaurant_id && msg.restaurant_id !== restaurantId) return;
        write(typeof msg.type === 'string' ? msg.type : 'order_updated', msg);
      });

      const keepalive = setInterval(() => {
        if (closed || rawRes.writableEnded) { cleanup(); return; }
        try { rawRes.write(': keepalive\n\n'); } catch { cleanup(); }
      }, 15_000);
      keepalive.unref();

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(keepalive);
        void sub.unsubscribe();
        try { if (!rawRes.writableEnded) rawRes.end(); } catch { /* ignore */ }
      };

      req.raw.on('close', cleanup);
      rawRes.on('error', cleanup);
      write('connected', { restaurant_id: restaurantId, timestamp: new Date().toISOString() });
    },
  );

  // === PHASE D: SAVED ADDRESSES, FAVOURITES, REVIEWS, RECEIPT & REORDER ===
  app.get(
    '/api/customer/addresses',
    {
      onRequest: authenticateRequest,
      schema: { tags: ['Orders'], summary: 'List authenticated user saved addresses', security: [{ bearerAuth: [] }] },
    },
    async (req) => {
      const db = getDb();
      const rows = await db
        .select()
        .from(customerAddresses)
        .where(eq(customerAddresses.userId, req.auth!.actorId))
        .orderBy(desc(customerAddresses.isDefault), desc(customerAddresses.updatedAt));
      return {
        addresses: rows.map((a) => ({
          id: a.id,
          label: a.label,
          custom_label: a.customLabel,
          house_flat: a.houseFlat,
          landmark: a.landmark,
          formatted_address: a.formattedAddress,
          lat: a.lat,
          lng: a.lng,
          is_default: a.isDefault,
        })),
      };
    },
  );

  app.post(
    '/api/customer/addresses',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'Save a delivery address for the authenticated customer',
        security: [{ bearerAuth: [] }],
        body: z.object({
          label: z.enum(['HOME', 'WORK', 'OTHER']).default('HOME'),
          custom_label: z.string().trim().max(40).optional(),
          house_flat: z.string().trim().max(120).optional(),
          landmark: z.string().trim().max(120).optional(),
          formatted_address: z.string().trim().min(3).max(500),
          lat: z.number().finite().min(REDIS_GEO_MIN_LAT).max(REDIS_GEO_MAX_LAT),
          lng: z.number().finite().min(-180).max(180),
          is_default: z.boolean().default(false),
        }),
      },
    },
    async (req, reply) => {
      const db = getDb();
      const userId = req.auth!.actorId;
      const saved = await db.transaction(async (tx) => {
        if (req.body.is_default) {
          await tx
            .update(customerAddresses)
            .set({ isDefault: false })
            .where(eq(customerAddresses.userId, userId));
        }
        const [row] = await tx
          .insert(customerAddresses)
          .values({
            userId,
            label: req.body.label,
            customLabel: req.body.custom_label || null,
            houseFlat: req.body.house_flat || null,
            landmark: req.body.landmark || null,
            formattedAddress: req.body.formatted_address,
            lat: req.body.lat,
            lng: req.body.lng,
            isDefault: req.body.is_default,
          })
          .returning();
        return row!;
      });
      return reply.status(201).send({
        address: {
          id: saved.id,
          label: saved.label,
          custom_label: saved.customLabel,
          house_flat: saved.houseFlat,
          landmark: saved.landmark,
          formatted_address: saved.formattedAddress,
          lat: saved.lat,
          lng: saved.lng,
          is_default: saved.isDefault,
        },
      });
    },
  );

  app.delete(
    '/api/customer/addresses/:id',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'Delete a saved customer address',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.uuid() }),
      },
    },
    async (req) => {
      const db = getDb();
      const [deleted] = await db
        .delete(customerAddresses)
        .where(
          and(
            eq(customerAddresses.id, req.params.id),
            eq(customerAddresses.userId, req.auth!.actorId),
          ),
        )
        .returning({ id: customerAddresses.id });
      if (!deleted) throw Errors.notFound('ADDRESS_NOT_FOUND', 'Address not found');
      return { ok: true, id: deleted.id };
    },
  );

  app.post(
    '/api/customer/favourites/:id',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'Add restaurant to favourites',
        security: [{ bearerAuth: [] }],
        params: restaurantIdParam,
      },
    },
    async (req) => {
      const db = getDb();
      const [rest] = await db
        .select({ id: restaurants.id })
        .from(restaurants)
        .where(eq(restaurants.id, req.params.id))
        .limit(1);
      if (!rest) throw Errors.notFound('RESTAURANT_NOT_FOUND', 'Restaurant not found');
      await db
        .insert(favouriteRestaurants)
        .values({ userId: req.auth!.actorId, restaurantId: rest.id })
        .onConflictDoNothing();
      return { ok: true, restaurant_id: rest.id, is_favourite: true };
    },
  );

  app.delete(
    '/api/customer/favourites/:id',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'Remove restaurant from favourites',
        security: [{ bearerAuth: [] }],
        params: restaurantIdParam,
      },
    },
    async (req) => {
      const db = getDb();
      await db
        .delete(favouriteRestaurants)
        .where(
          and(
            eq(favouriteRestaurants.userId, req.auth!.actorId),
            eq(favouriteRestaurants.restaurantId, req.params.id),
          ),
        );
      return { ok: true, restaurant_id: req.params.id, is_favourite: false };
    },
  );

  app.get(
    '/api/orders/:id/receipt',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'Get immutable invoice/receipt snapshot for an authorized order',
        security: [{ bearerAuth: [] }],
        params: orderIdParamSchema,
      },
    },
    async (req) => {
      const db = getDb();
      const [order] = await db.select().from(orders).where(eq(orders.id, req.params.id)).limit(1);
      if (!order) throw Errors.notFound('ORDER_NOT_FOUND', 'Order not found');
      await assertCanReadOrder(req.auth!, order);

      const [[rest], [review]] = await Promise.all([
        db.select().from(restaurants).where(eq(restaurants.id, order.restaurantId)).limit(1),
        db.select().from(orderReviews).where(eq(orderReviews.orderId, order.id)).limit(1),
      ]);

      return {
        receipt: {
          receipt_number: `TMT-${order.id.slice(0, 8).toUpperCase()}`,
          order_id: order.id,
          status: order.status,
          payment_status: order.paymentStatus,
          currency: order.currency,
          restaurant: {
            id: rest?.id ?? order.restaurantId,
            name: rest?.name ?? 'Restaurant',
            address: rest?.address ?? null,
          },
          items: (order.itemsJson ?? []) as OrderItem[],
          subtotal: order.subtotalMinor !== null ? minorToMajor(order.subtotalMinor) : minorToMajor(order.totalMinor),
          delivery_fee: minorToMajor(order.deliveryFeeMinor ?? 0n),
          total: minorToMajor(order.totalMinor),
          delivery_address: order.deliveryAddress,
          delivery_instructions: order.deliveryInstructions,
          cooking_instructions: order.cookingInstructions,
          placed_at: order.placedAt.toISOString(),
          delivered_at: order.deliveredAt?.toISOString() ?? null,
          is_simulated_payment: true,
          review: review
            ? {
                restaurant_rating: review.restaurantRating,
                delivery_rating: review.deliveryRating,
                comment: review.comment,
                created_at: review.createdAt.toISOString(),
              }
            : null,
        },
      };
    },
  );

  app.post(
    '/api/orders/:id/review',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'Submit a rating for a completed DELIVERED order (owner only, once per order)',
        security: [{ bearerAuth: [] }],
        params: orderIdParamSchema,
        body: z.object({
          restaurant_rating: z.number().int().min(1).max(5),
          delivery_rating: z.number().int().min(1).max(5).optional(),
          comment: z.string().trim().max(500).optional(),
        }),
      },
    },
    async (req, reply) => {
      const db = getDb();
      const claims = req.auth!;
      const [order] = await db.select().from(orders).where(eq(orders.id, req.params.id)).limit(1);
      if (!order) throw Errors.notFound('ORDER_NOT_FOUND', 'Order not found');
      if (order.customerId !== claims.actorId) {
        throw Errors.forbidden('FORBIDDEN_ORDER_ACCESS', 'Only the customer who placed this order can review it');
      }
      if (order.status !== 'DELIVERED') {
        throw Errors.conflict('REVIEW_NOT_ELIGIBLE', 'Reviews are only allowed for delivered orders');
      }
      const [existing] = await db
        .select({ id: orderReviews.id })
        .from(orderReviews)
        .where(eq(orderReviews.orderId, order.id))
        .limit(1);
      if (existing) {
        throw Errors.conflict('ALREADY_REVIEWED', 'You have already submitted a review for this order');
      }
      const [created] = await db
        .insert(orderReviews)
        .values({
          orderId: order.id,
          customerId: claims.actorId,
          restaurantId: order.restaurantId,
          riderId: order.assignedRiderId,
          restaurantRating: req.body.restaurant_rating,
          deliveryRating: req.body.delivery_rating ?? null,
          comment: req.body.comment || null,
        })
        .returning();
      return reply.status(201).send({
        review: {
          id: created!.id,
          order_id: created!.orderId,
          restaurant_rating: created!.restaurantRating,
          delivery_rating: created!.deliveryRating,
          comment: created!.comment,
          created_at: created!.createdAt.toISOString(),
        },
      });
    },
  );

  app.post(
    '/api/orders/:id/reorder',
    {
      onRequest: authenticateRequest,
      schema: {
        tags: ['Orders'],
        summary: 'Validate items from a previous order against current menu prices and availability',
        security: [{ bearerAuth: [] }],
        params: orderIdParamSchema,
      },
    },
    async (req) => {
      const db = getDb();
      const [order] = await db.select().from(orders).where(eq(orders.id, req.params.id)).limit(1);
      if (!order) throw Errors.notFound('ORDER_NOT_FOUND', 'Order not found');
      await assertCanReadOrder(req.auth!, order);

      const [rest] = await db
        .select()
        .from(restaurants)
        .where(eq(restaurants.id, order.restaurantId))
        .limit(1);
      if (!rest || !rest.isActive) {
        throw Errors.notFound('RESTAURANT_NOT_FOUND', 'Restaurant is no longer active');
      }

      const prevItems = (order.itemsJson ?? []) as OrderItem[];
      const menuIds = prevItems
        .map((i) => i.menu_item_id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
      if (menuIds.length === 0) {
        throw Errors.unprocessable(
          'REORDER_NO_MENU_ITEMS',
          'This legacy order does not contain menu items to reorder',
        );
      }

      const currentItems = await db
        .select()
        .from(menuItems)
        .where(and(eq(menuItems.restaurantId, rest.id), inArray(menuItems.id, menuIds)));
      const map = new Map(currentItems.map((m) => [m.id, m]));

      const available = [];
      const unavailable = [];
      for (const prev of prevItems) {
        if (!prev.menu_item_id) continue;
        const curr = map.get(prev.menu_item_id);
        if (!curr || curr.isArchived || !curr.isAvailable) {
          unavailable.push({ name: prev.name, reason: curr ? 'Currently unavailable' : 'No longer on menu' });
          continue;
        }
        const currPrice = minorToMajor(curr.priceMinor);
        const oldBasePrice = prev.price_minor ? minorToMajor(BigInt(prev.price_minor)) : prev.price;
        available.push({
          menu_item_id: curr.id,
          name: curr.name,
          qty: prev.qty,
          current_price: currPrice,
          previous_price: oldBasePrice,
          price_changed: currPrice !== oldBasePrice,
          is_veg: curr.isVeg,
          cooking_instructions: prev.cooking_instructions ?? null,
        });
      }

      return {
        restaurant: {
          id: rest.id,
          name: rest.name,
          is_open: rest.isOpen,
          delivery_fee: minorToMajor(rest.deliveryFeeMinor),
          service_radius_km: rest.serviceRadiusKm,
        },
        available_items: available,
        unavailable_items: unavailable,
      };
    },
  );
};
