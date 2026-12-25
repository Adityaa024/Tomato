import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { closeDb, getPool } from '../../src/infra/db.js';
import { getDispatchQueue } from '../../src/infra/queue.js';
import { closeRedis, getRedis } from '../../src/infra/redis.js';
import { seedDemoMarketplace } from '../../src/modules/marketplace/seed.js';

const TEST_DB =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const TEST_JWT_SECRET = 'integration-test-jwt-secret-must-be-at-least-32-bytes';

describe('Phases A-D: Marketplace, Serviceability, Price Integrity & Restaurant Isolation', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const createdEmails: string[] = [];

  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.DATABASE_URL = TEST_DB;
    process.env.DATABASE_DIRECT_URL = TEST_DB;
    process.env.REDIS_URL = TEST_REDIS;
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.LOG_LEVEL = 'silent';
    loadEnv();

    await seedDemoMarketplace();
    await getDispatchQueue().start();
    getRedis();
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    if (createdEmails.length > 0) {
      await getPool()
        .query('DELETE FROM users WHERE email = ANY($1::text[])', [createdEmails])
        .catch(() => {});
    }
    await app.close();
    await getDispatchQueue().stop();
    await closeRedis();
    await closeDb();
  });

  it('rejects restaurant registration without verified lat/lng coordinates', async () => {
    const email = `rest-noloc-${Date.now()}@t.test`;
    createdEmails.push(email);
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email,
        password: 'StrongPassword#1',
        name: 'No Location Owner',
        role: 'restaurant',
        restaurant_name: 'Missing Coords Kitchen',
      },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('RESTAURANT_LOCATION_REQUIRED');
  });

  it('enforces Patna/Delhi/Mumbai serviceability discovery and strict restaurant order isolation', async () => {
    const tag = Date.now();
    const emails = {
      a: `patna-a-${tag}@t.test`,
      b: `delhi-b-${tag}@t.test`,
      c: `mumbai-c-${tag}@t.test`,
      cust: `patna-cust-${tag}@t.test`,
    };
    createdEmails.push(...Object.values(emails));

    const [regA, regB, regC, regCust] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: emails.a,
          password: 'Password123!',
          name: 'Owner A',
          role: 'restaurant',
          restaurant_name: `Patna Spice ${tag}`,
          restaurant_address: 'Boring Road, Patna',
          cuisines: ['North Indian'],
          service_radius_km: 8,
          lat: 25.5941,
          lng: 85.1376,
        },
      }),
      app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: emails.b,
          password: 'Password123!',
          name: 'Owner B',
          role: 'restaurant',
          restaurant_name: `Delhi Spice ${tag}`,
          restaurant_address: 'CP, New Delhi',
          cuisines: ['North Indian'],
          service_radius_km: 8,
          lat: 28.6139,
          lng: 77.209,
        },
      }),
      app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: emails.c,
          password: 'Password123!',
          name: 'Owner C',
          role: 'restaurant',
          restaurant_name: `Mumbai Spice ${tag}`,
          restaurant_address: 'Bandra, Mumbai',
          cuisines: ['North Indian'],
          service_radius_km: 8,
          lat: 19.076,
          lng: 72.8777,
        },
      }),
      app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: emails.cust,
          password: 'Password123!',
          name: 'Customer Patna',
          role: 'customer',
          lat: 25.598,
          lng: 85.14,
        },
      }),
    ]);

    expect(regA.statusCode).toBe(201);
    expect(regB.statusCode).toBe(201);
    expect(regC.statusCode).toBe(201);
    expect(regCust.statusCode).toBe(201);

    const idA = regA.json().user.restaurant_ids[0] as string;
    const idB = regB.json().user.restaurant_ids[0] as string;
    const idC = regC.json().user.restaurant_ids[0] as string;
    const tokA = regA.json().token as string;
    const tokB = regB.json().token as string;
    const tokC = regC.json().token as string;
    const tokCust = regCust.json().token as string;

    // Add menu items to Patna A and Delhi B
    const [itemARes, itemBRes] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/restaurants/${idA}/menu`,
        headers: { authorization: `Bearer ${tokA}` },
        payload: {
          name: 'Litti Chokha Platter',
          description: 'Traditional roasted dough balls with spiced chokha',
          category: 'Specials',
          price: 220,
          is_veg: true,
          addons: [{ name: 'Extra Desi Ghee', price: 40, is_veg: true }],
        },
      }),
      app.inject({
        method: 'POST',
        url: `/api/restaurants/${idB}/menu`,
        headers: { authorization: `Bearer ${tokB}` },
        payload: { name: 'Delhi Chole Bhature', category: 'Mains', price: 180, is_veg: true },
      }),
    ]);
    expect(itemARes.statusCode).toBe(201);
    expect(itemBRes.statusCode).toBe(201);
    const dishA = itemARes.json().item;
    const dishB = itemBRes.json().item;

    // Discovery near Patna returns A, NOT B or C
    const discover = await app.inject({
      method: 'GET',
      url: '/api/marketplace/restaurants?near_lat=25.598&near_lng=85.140',
      headers: { authorization: `Bearer ${tokCust}` },
    });
    expect(discover.statusCode).toBe(200);
    const discIds = (discover.json().restaurants as Array<{ id: string }>).map((r) => r.id);
    expect(discIds).toContain(idA);
    expect(discIds).not.toContain(idB);
    expect(discIds).not.toContain(idC);

    // Distant marketplace order (Patna customer -> Delhi B) MUST be rejected before payment
    const distant = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${tokCust}`, 'idempotency-key': `dist-${tag}` },
      payload: {
        restaurant_id: idB,
        menu_items: [{ menu_item_id: dishB.id, qty: 1 }],
        delivery: { lat: 25.598, lng: 85.14, address: 'Patna Home' },
      },
    });
    expect(distant.statusCode).toBe(422);
    expect(distant.json().error.code).toBe('DELIVERY_OUT_OF_RANGE');

    // Tampered client total on marketplace order MUST be rejected
    const tampered = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${tokCust}`, 'idempotency-key': `tamp-${tag}` },
      payload: {
        restaurant_id: idA,
        menu_items: [{ menu_item_id: dishA.id, qty: 2, addon_ids: [dishA.addons[0].id] }],
        total: 10, // Server expects (220 + 40)*2 + 30 = 550
        delivery: { lat: 25.598, lng: 85.14, address: 'Patna Home' },
      },
    });
    expect(tampered.statusCode).toBe(422);
    expect(tampered.json().error.code).toBe('ORDER_TOTAL_MISMATCH');

    // Valid local marketplace order computes server-side price snapshot (550)
    const okOrder = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${tokCust}`, 'idempotency-key': `ok-${tag}` },
      payload: {
        restaurant_id: idA,
        menu_items: [
          {
            menu_item_id: dishA.id,
            qty: 2,
            addon_ids: [dishA.addons[0].id],
            cooking_instructions: 'Extra crisp please',
          },
        ],
        delivery: { lat: 25.598, lng: 85.14, address: 'Boring Road Flat 3B' },
        delivery_instructions: 'Ring bell once',
      },
    });
    expect(okOrder.statusCode).toBe(201);
    const createdOrder = okOrder.json();
    expect(createdOrder.total).toBe(550);
    expect(createdOrder.subtotal).toBe(520);
    expect(createdOrder.delivery_fee).toBe(30);
    expect(createdOrder.is_marketplace_order).toBe(true);
    expect(createdOrder.items[0].cooking_instructions).toBe('Extra crisp please');

    // Editing menu item price later MUST NOT mutate historical order snapshot!
    await app.inject({
      method: 'PATCH',
      url: `/api/restaurants/${idA}/menu/${dishA.id}`,
      headers: { authorization: `Bearer ${tokA}` },
      payload: { price: 399 },
    });
    const receiptRes = await app.inject({
      method: 'GET',
      url: `/api/orders/${createdOrder.id}/receipt`,
      headers: { authorization: `Bearer ${tokCust}` },
    });
    expect(receiptRes.statusCode).toBe(200);
    expect(receiptRes.json().receipt.total).toBe(550);

    // Reorder flags current updated price (399 vs 220)
    const reorder = await app.inject({
      method: 'POST',
      url: `/api/orders/${createdOrder.id}/reorder`,
      headers: { authorization: `Bearer ${tokCust}` },
    });
    expect(reorder.statusCode).toBe(200);
    expect(reorder.json().available_items[0].price_changed).toBe(true);
    expect(reorder.json().available_items[0].current_price).toBe(399);
    expect(reorder.json().available_items[0].previous_price).toBe(220);

    // Cross-restaurant ownership & isolation checks
    const [listA, listB, listC, getB, statusB, sseTicketB, menuEditB] = await Promise.all([
      app.inject({ method: 'GET', url: '/api/orders', headers: { authorization: `Bearer ${tokA}` } }),
      app.inject({ method: 'GET', url: '/api/orders', headers: { authorization: `Bearer ${tokB}` } }),
      app.inject({ method: 'GET', url: '/api/orders', headers: { authorization: `Bearer ${tokC}` } }),
      app.inject({ method: 'GET', url: `/api/orders/${createdOrder.id}`, headers: { authorization: `Bearer ${tokB}` } }),
      app.inject({
        method: 'POST',
        url: `/api/orders/${createdOrder.id}/status`,
        headers: { authorization: `Bearer ${tokB}` },
        payload: { status: 'CANCELLED' },
      }),
      app.inject({
        method: 'POST',
        url: `/api/restaurants/${idA}/orders/ticket`,
        headers: { authorization: `Bearer ${tokB}` },
      }),
      app.inject({
        method: 'PATCH',
        url: `/api/restaurants/${idA}/menu/${dishA.id}`,
        headers: { authorization: `Bearer ${tokB}` },
        payload: { price: 1 },
      }),
    ]);

    expect((listA.json().orders as Array<{ id: string }>).some((o) => o.id === createdOrder.id)).toBe(true);
    expect((listB.json().orders as Array<{ id: string }>).some((o) => o.id === createdOrder.id)).toBe(false);
    expect((listC.json().orders as Array<{ id: string }>).some((o) => o.id === createdOrder.id)).toBe(false);
    expect(getB.statusCode).toBe(403);
    expect(statusB.statusCode).toBe(403);
    expect(sseTicketB.statusCode).toBe(403);
    expect(menuEditB.statusCode).toBe(403);

    // Non-delivered order cannot be reviewed
    const earlyReview = await app.inject({
      method: 'POST',
      url: `/api/orders/${createdOrder.id}/review`,
      headers: { authorization: `Bearer ${tokCust}` },
      payload: { restaurant_rating: 5 },
    });
    expect(earlyReview.statusCode).toBe(409);

    // Unavailable item cannot be ordered
    await app.inject({
      method: 'PATCH',
      url: `/api/restaurants/${idA}/menu/${dishA.id}`,
      headers: { authorization: `Bearer ${tokA}` },
      payload: { is_available: false },
    });
    const unavail = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${tokCust}`, 'idempotency-key': `unav-${tag}` },
      payload: {
        restaurant_id: idA,
        menu_items: [{ menu_item_id: dishA.id, qty: 1 }],
        delivery: { lat: 25.598, lng: 85.14 },
      },
    });
    expect(unavail.statusCode).toBe(409);
    expect(unavail.json().error.code).toBe('MENU_ITEM_UNAVAILABLE');
  });

  it('preserves 100% backward compatibility with legacy total-only evaluator orders', async () => {
    const spawn = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 1, restaurants: 1, customers: 1, near: { lat: 28.6139, lng: 77.209 }, rider_capacity: 2 },
    });
    expect(spawn.statusCode).toBe(200);
    const { customers, restaurants } = spawn.json();

    const ord = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customers[0].token}`,
        'idempotency-key': `eval-legacy-${Date.now()}`,
      },
      payload: {
        restaurant_id: restaurants[0].id,
        total: 499,
      },
    });
    expect(ord.statusCode).toBe(201);
    expect(ord.json().total).toBe(499);
    expect(ord.json().is_marketplace_order).toBe(false);
  });
});
