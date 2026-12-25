import { createHmac } from 'node:crypto';
import { eq } from 'drizzle-orm';
import fs from 'node:fs/promises';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { complaintEvidence, orders, users } from '../../src/db/schema.js';
import { closeDb, getDb, getPool } from '../../src/infra/db.js';
import { getDispatchQueue } from '../../src/infra/queue.js';
import { closeRedis, getRedis } from '../../src/infra/redis.js';
import { signAccessToken } from '../../src/modules/auth/jwt.js';

function signWebhookHeader(secret: string, rawBody: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

const TEST_DB =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const TEST_JWT_SECRET = 'integration-test-jwt-secret-must-be-at-least-32-bytes';
const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

function buildMultipart(params: {
  filename: string;
  contentType: string;
  content: Buffer;
  fields: Record<string, string>;
}) {
  const boundary = `----TomatoTest${Date.now()}`;
  const chunks: Buffer[] = [];
  for (const [k, v] of Object.entries(params.fields)) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
      ),
    );
  }
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${params.filename}"\r\nContent-Type: ${params.contentType}\r\n\r\n`,
    ),
  );
  chunks.push(params.content);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    payload: Buffer.concat(chunks),
  };
}

describe('Phases E-J: Multimodal AI Support, Evidence Security & Deterministic Mock Refunds', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let adminToken: string;
  let adminUserId: string;
  let demoAdminToken: string;
  const createdEvidencePaths: string[] = [];

  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.DATABASE_URL = TEST_DB;
    process.env.DATABASE_DIRECT_URL = TEST_DB;
    process.env.REDIS_URL = TEST_REDIS;
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.PAYMENT_WEBHOOK_SECRET = WEBHOOK_SECRET;
    process.env.LLM_PROVIDER = 'none'; // Deterministic offline test mode
    process.env.LOG_LEVEL = 'silent';
    loadEnv();

    await getDispatchQueue().start();
    getRedis();
    app = await buildApp();
    await app.ready();

    const [adminRow] = await getDb()
      .insert(users)
      .values({
        role: 'admin',
        email: `refund-admin-${Date.now()}@t.test`,
        name: 'Refund Test Admin',
      })
      .returning({ id: users.id });
    adminUserId = adminRow!.id;
    adminToken = await signAccessToken({ actorId: adminUserId, role: 'admin' });
    demoAdminToken = await signAccessToken({
      actorId: '00000000-0000-4000-8000-0000000000da',
      role: 'demo_admin',
    });
  });

  afterAll(async () => {
    for (const p of createdEvidencePaths) {
      await fs.rm(p, { force: true }).catch(() => {});
    }
    if (adminUserId) {
      await getPool().query('DELETE FROM users WHERE id = $1', [adminUserId]).catch(() => {});
    }
    await app.close();
    await getDispatchQueue().stop();
    await closeRedis();
    await closeDb();
  });

  async function createPaidOrder(total = 500) {
    const spawn = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 1, restaurants: 1, customers: 2, near: { lat: 28.6139, lng: 77.209 }, rider_capacity: 2 },
    });
    const { customers, restaurants } = spawn.json();
    const cust = customers[0]!;
    const otherCust = customers[1]!;

    const ordRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': `m-${Date.now()}-${Math.random()}` },
      payload: {
        restaurant_id: restaurants[0].id,
        items: [
          { name: 'Butter Chicken', qty: 1, price: 300 },
          { name: 'Garlic Naan', qty: 2, price: 100 },
        ],
        total,
      },
    });
    const orderId = ordRes.json().id as string;

    const rawBody = JSON.stringify({
      id: `evt_${Date.now()}_${Math.random().toString(16).slice(2)}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: total, currency: 'INR' },
    });
    const sig = signWebhookHeader(WEBHOOK_SECRET, rawBody);
    await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': sig },
      payload: rawBody,
    });

    // Move order straight to DELIVERED for post-delivery food-quality refund testing
    await getPool().query(
      `UPDATE orders SET status = 'DELIVERED', dispatch_status = 'COMPLETED', delivered_at = NOW() WHERE id = $1`,
      [orderId],
    );

    return { orderId, cust, otherCust };
  }

  it('supports Hinglish conversation, preserves /api/support/ask, and blocks spoofed image uploads', async () => {
    const { orderId, cust, otherCust } = await createPaidOrder(500);

    // 1. Existing /api/support/ask remains backward compatible
    const askRes = await app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${cust.token}` },
      payload: { order_id: orderId, question: 'Where is my order?' },
    });
    expect(askRes.statusCode).toBe(200);
    expect(askRes.json().grounded).toBe(true);
    expect(askRes.json().order_status).toBe('DELIVERED');

    // 2. Conversational Hinglish spoiled-food message detects SPOILED_FOOD and guides photo upload
    const convRes = await app.inject({
      method: 'POST',
      url: `/api/support/conversations/${orderId}/messages`,
      headers: { authorization: `Bearer ${cust.token}` },
      payload: { message: 'Mera khana sada aur kharab hai, bad smell aa rahi hai' },
    });
    expect(convRes.statusCode).toBe(200);
    expect(convRes.json().detected_complaint).toBe('SPOILED_FOOD');
    expect(convRes.json().is_food_safety).toBe(true);
    expect(convRes.json().requires_photo_hint).toBe(true);

    // 3. Spoofed image upload (HTML masquerading as JPEG) is REJECTED
    const spoofed = buildMultipart({
      filename: 'evil.jpg',
      contentType: 'image/jpeg',
      content: Buffer.from('<script>alert("xss")</script>'),
      fields: { complaint_category: 'SPOILED_FOOD' },
    });
    const spoofRes = await app.inject({
      method: 'POST',
      url: `/api/support/orders/${orderId}/evidence`,
      headers: { authorization: `Bearer ${cust.token}`, 'content-type': spoofed.contentType },
      payload: spoofed.payload,
    });
    expect(spoofRes.statusCode).toBe(422);
    expect(spoofRes.json().error.code).toBe('UNSUPPORTED_IMAGE_TYPE');

    // 4. Real JPEG with embedded metadata is decoded, stripped of EXIF, stored privately, and access-controlled
    const validPng = await sharp({
      create: { width: 120, height: 120, channels: 3, background: { r: 226, g: 55, b: 68 } },
    })
      .jpeg()
      .toBuffer();

    const upload = buildMultipart({
      filename: 'evidence.jpg',
      contentType: 'image/jpeg',
      content: validPng,
      fields: { complaint_category: 'SPOILED_FOOD', affected_item_name: 'Butter Chicken' },
    });
    const upRes = await app.inject({
      method: 'POST',
      url: `/api/support/orders/${orderId}/evidence`,
      headers: { authorization: `Bearer ${cust.token}`, 'content-type': upload.contentType },
      payload: upload.payload,
    });
    expect(upRes.statusCode).toBe(201);
    const evId = upRes.json().evidence.id as string;
    expect(upRes.json().evidence.exif_stripped).toBe(true);
    expect(upRes.json().evidence.ai_analysis.evidence_assessment).toBe('ELEVATED_FOOD_SAFETY_CONCERN');
    expect(upRes.json().evidence.ai_analysis.requires_manual_review).toBe(true);

    const [evRow] = await getDb().select().from(complaintEvidence).where(eq(complaintEvidence.id, evId)).limit(1);
    if (evRow) createdEvidencePaths.push(evRow.storagePath);

    // Other customer and demo_admin CANNOT access private evidence photo!
    const [otherGet, demoGet, ownerGet, adminGet] = await Promise.all([
      app.inject({ method: 'GET', url: `/api/support/evidence/${evId}`, headers: { authorization: `Bearer ${otherCust.token}` } }),
      app.inject({ method: 'GET', url: `/api/support/evidence/${evId}`, headers: { authorization: `Bearer ${demoAdminToken}` } }),
      app.inject({ method: 'GET', url: `/api/support/evidence/${evId}`, headers: { authorization: `Bearer ${cust.token}` } }),
      app.inject({ method: 'GET', url: `/api/support/evidence/${evId}`, headers: { authorization: `Bearer ${adminToken}` } }),
    ]);
    expect(otherGet.statusCode).toBe(403);
    expect(demoGet.statusCode).toBe(403);
    expect(ownerGet.statusCode).toBe(200);
    expect(ownerGet.headers['content-type']).toBe('image/jpeg');
    expect(adminGet.statusCode).toBe(200);
  });

  it('enforces deterministic mock refunds, concurrency cap, non-visual missing item policy, and DELIVERED immutability', async () => {
    const { orderId, cust, otherCust } = await createPaidOrder(500);

    // Missing item WITHOUT photo -> eligible & auto-refunded partially (₹200), order stays DELIVERED!
    const missRef = await app.inject({
      method: 'POST',
      url: `/api/refunds/orders/${orderId}`,
      headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': `miss-${orderId}` },
      payload: { complaint_category: 'MISSING_ITEM', affected_item_name: 'Garlic Naan' },
    });
    expect(missRef.statusCode).toBe(201);
    expect(missRef.json().refund.status).toBe('REFUNDED');
    expect(missRef.json().refund.amount).toBe(200);
    expect(missRef.json().refund.is_simulated).toBe(true);

    // Idempotent replay returns exact same refund (200 replayed: true)
    const replay = await app.inject({
      method: 'POST',
      url: `/api/refunds/orders/${orderId}`,
      headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': `miss-${orderId}` },
      payload: { complaint_category: 'MISSING_ITEM', affected_item_name: 'Garlic Naan' },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().replayed).toBe(true);

    // Concurrent over-balance race: 5 requests for ₹200 each when only ₹300 remains!
    const races = await Promise.all(
      [1, 2, 3, 4, 5].map((i) =>
        app.inject({
          method: 'POST',
          url: `/api/refunds/orders/${orderId}`,
          headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': `race-${orderId}-${i}` },
          payload: { complaint_category: 'SPOILED_FOOD', requested_amount: 200 },
        }),
      ),
    );
    const succeeded = races.filter((r) => r.statusCode === 201);
    const blocked = races.filter((r) => r.statusCode === 409);
    expect(succeeded.length).toBe(1); // ONLY 1 can reserve ₹200 (200 + 200 = 400 <= 500)!
    expect(blocked.length).toBe(4);

    const reviewRefundId = succeeded[0]!.json().refund.id as string;
    expect(succeeded[0]!.json().refund.status).toBe('UNDER_REVIEW');

    // Other customer & demo_admin blocked from refund actions
    const [otherReq, demoList, demoApprove] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/refunds/orders/${orderId}`,
        headers: { authorization: `Bearer ${otherCust.token}`, 'idempotency-key': `hack-${orderId}` },
        payload: { complaint_category: 'OTHER', requested_amount: 50 },
      }),
      app.inject({ method: 'GET', url: '/api/admin/refunds', headers: { authorization: `Bearer ${demoAdminToken}` } }),
      app.inject({
        method: 'POST',
        url: `/api/admin/refunds/${reviewRefundId}/transition`,
        headers: { authorization: `Bearer ${demoAdminToken}` },
        payload: { status: 'APPROVED' },
      }),
    ]);
    expect(otherReq.statusCode).toBe(403);
    expect(demoList.statusCode).toBe(403);
    expect(demoApprove.statusCode).toBe(403);

    // Genuine admin approves -> completes simulated refund
    const approve = await app.inject({
      method: 'POST',
      url: `/api/admin/refunds/${reviewRefundId}/transition`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { status: 'APPROVED', review_note: 'Verified complaint' },
    });
    expect(approve.statusCode).toBe(200);
    const complete = await app.inject({
      method: 'POST',
      url: `/api/admin/refunds/${reviewRefundId}/transition`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { status: 'REFUNDED', review_note: 'Simulated refund settled' },
    });
    expect(complete.statusCode).toBe(200);
    expect(complete.json().refund.status).toBe('REFUNDED');

    // Order status MUST remain DELIVERED (never mutated to CANCELLED!)
    const [ordRow] = await getDb().select().from(orders).where(eq(orders.id, orderId)).limit(1);
    expect(ordRow?.status).toBe('DELIVERED');
  });
});
