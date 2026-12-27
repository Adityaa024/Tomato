import { createHmac, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { assignments, batches, dispatchOffers, idempotencyKeys, orders, riders } from '../../src/db/schema.js';
import { closeDb, getDb, getPool } from '../../src/infra/db.js';
import { getDispatchQueue } from '../../src/infra/queue.js';
import { resolveRateLimitKey } from '../../src/infra/rateLimit.js';
import { closeRedis, getRedis } from '../../src/infra/redis.js';
import { signAccessToken } from '../../src/modules/auth/jwt.js';
import { acceptOffer, dispatchOrder } from '../../src/modules/dispatch/service.js';
import { pruneExpiredIdempotencyKeys } from '../../src/modules/orders/service.js';
import { buildDeterministicAnswer } from '../../src/modules/support/groundingGuard.js';
import { createBoundSupportTools } from '../../src/modules/support/tools.js';

const TEST_DB =
  process.env.TEST_DATABASE_URL ?? 'postgresql://audit_admin@127.0.0.1:55432/tomato_audit_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:56379';
const TEST_JWT = 'audit-regression-jwt-secret-key-at-least-32-chars!!';
const WH_SECRET = 'whsec_aiopen_r2_test';

function signWebhook(raw: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', WH_SECRET).update(`${ts}.${raw}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

describe('Audit Remediation Regression Suite (BUG-001..BUG-017)', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = TEST_DB;
    process.env.DATABASE_DIRECT_URL = TEST_DB;
    process.env.REDIS_URL = TEST_REDIS;
    process.env.JWT_SECRET = TEST_JWT;
    process.env.PAYMENT_WEBHOOK_SECRET = WH_SECRET;
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.ENABLE_BATCHING = 'true';
    process.env.ENABLE_SURGE = 'true';
    process.env.ENABLE_RATE_LIMIT = 'false';
    process.env.LLM_PROVIDER = 'none';
    process.env.GIT_SHA = 'deadbeef1234';
    process.env.LOG_LEVEL = 'silent';
    loadEnv();
    getRedis();
    await getDispatchQueue().start();
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await closeRedis();
    await closeDb();
  });

  async function spawn(ridersN: number, restsN: number, custsN: number, lat: number, lng: number, cap = 2) {
    const r = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: ridersN, restaurants: restsN, customers: custsN, near: { lat, lng }, rider_capacity: cap },
    });
    expect(r.statusCode).toBe(200);
    return r.json() as {
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
  }

  async function makeReady(custTok: string, restId: string, restTok: string, dlat: number, dlng: number, total = 200) {
    const rc = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { Authorization: `Bearer ${custTok}`, 'Idempotency-Key': randomUUID() },
      payload: { restaurant_id: restId, total, delivery_lat: dlat, delivery_lng: dlng },
    });
    expect(rc.statusCode).toBe(201);
    const oid = rc.json().id as string;
    const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: oid, amount: total } });
    const rp = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'Content-Type': 'application/json', 'X-Signature': signWebhook(raw) },
      payload: raw,
    });
    expect(rp.statusCode).toBe(200);
    await app.inject({
      method: 'POST',
      url: `/api/orders/${oid}/status`,
      headers: { Authorization: `Bearer ${restTok}` },
      payload: { status: 'ACCEPTED' },
    });
    // Place directly READY+WAITING without triggering worker auto-dispatch so we drive races deterministically
    await getDb()
      .update(orders)
      .set({ status: 'READY', dispatchStatus: 'WAITING', readyAt: new Date() })
      .where(eq(orders.id, oid));
    return oid;
  }

  it('BUG-001: concurrent dispatch to idle cap=2 rider rejects incompatible >0.5km pickups AND batches compatible reversed-order accepts', async () => {
    const lat = 24.5854;
    const lng = 73.7125;
    const a1 = await spawn(1, 1, 1, lat, lng, 2);
    const a2 = await spawn(0, 1, 1, lat + 0.022, lng, 2); // ~2.45 km north
    const r0 = a1.riders[0]!;
    await app.inject({
      method: 'POST',
      url: `/api/riders/${r0.id}/location`,
      headers: { Authorization: `Bearer ${r0.token}` },
      payload: { lat: lat + 0.011, lng },
    });

    const o1 = await makeReady(a1.customers[0]!.token, a1.restaurants[0]!.id, a1.restaurants[0]!.token, lat - 0.02, lng);
    const o2 = await makeReady(a2.customers[0]!.token, a2.restaurants[0]!.id, a2.restaurants[0]!.token, lat + 0.042, lng);

    // Fire BOTH dispatchOrder calls simultaneously against the SAME idle cap=2 rider!
    const [d1, d2] = await Promise.all([dispatchOrder(o1), dispatchOrder(o2)]);
    const offeredCount = [d1, d2].filter((d) => d.outcome === 'OFFERED').length;
    expect(offeredCount).toBe(1); // Incompatible second order MUST NOT be offered to same rider!

    const rOffers = await getDb()
      .select()
      .from(dispatchOffers)
      .where(eq(dispatchOffers.riderId, r0.id));
    expect(rOffers.filter((o) => o.state === 'PENDING')).toHaveLength(1);

    // Release the pending offer via decline and verify compatible pair + reversed-order acceptance DOES create a batch!
    const heldOffer = rOffers[0]!;
    const dec = await app.inject({
      method: 'POST',
      url: `/api/riders/${r0.id}/offers/${heldOffer.id}/decline`,
      headers: { Authorization: `Bearer ${r0.token}` },
    });
    expect(dec.statusCode).toBe(200);

    // Now test compatible pair from SAME restaurant, accepted in REVERSED order (offer #2 before offer #1!)
    const latC = 26.8467;
    const lngC = 80.9462;
    const ac = await spawn(1, 1, 2, latC, lngC, 2);
    const rc = ac.riders[0]!;
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rc.id}/location`,
      headers: { Authorization: `Bearer ${rc.token}` },
      payload: { lat: latC + 0.0002, lng: lngC },
    });
    const oc1 = await makeReady(ac.customers[0]!.token, ac.restaurants[0]!.id, ac.restaurants[0]!.token, latC + 0.012, lngC + 0.001);
    const oc2 = await makeReady(ac.customers[1]!.token, ac.restaurants[0]!.id, ac.restaurants[0]!.token, latC + 0.014, lngC + 0.002);
    const dr1 = await dispatchOrder(oc1);
    const dr2 = await dispatchOrder(oc2);
    expect(dr1.outcome).toBe('OFFERED');
    expect(dr2.outcome).toBe('OFFERED');

    if (dr1.outcome === 'OFFERED' && dr2.outcome === 'OFFERED') {
      // Accept SECOND offer FIRST (reversed order!) while FIRST offer had reason=null!
      const riderClaims = { role: 'rider' as const, actorId: rc.id, riderId: rc.id };
      const acc2 = await acceptOffer({ claims: riderClaims, riderId: rc.id, offerId: dr2.offerId });
      const acc1 = await acceptOffer({ claims: riderClaims, riderId: rc.id, offerId: dr1.offerId });
      expect(acc2.dispatch_status).toBe('ASSIGNED');
      expect(acc1.batch_id).toBeTruthy();
      const [bRow] = await getDb().select().from(batches).where(eq(batches.id, acc1.batch_id!));
      expect(bRow?.state).toBe('ACTIVE');
      const activeAssigns = await getDb()
        .select()
        .from(assignments)
        .where(eq(assignments.riderId, rc.id));
      expect(activeAssigns).toHaveLength(2);
      expect(activeAssigns.every((a) => a.batchId === acc1.batch_id)).toBe(true);
    }
  });

  it('BUG-001: capacity=1 rider never receives a second concurrent offer', async () => {
    // Use Guwahati (26.1445, 91.7362) — outside phase8-dispatch-intelligence random lat band [22.2, 23.0].
    const a = await spawn(1, 1, 2, 26.1445, 91.7362, 1);
    const r0 = a.riders[0]!;
    await app.inject({
      method: 'POST',
      url: `/api/riders/${r0.id}/location`,
      headers: { Authorization: `Bearer ${r0.token}` },
      payload: { lat: 26.1447, lng: 91.7364 },
    });
    const o1 = await makeReady(a.customers[0]!.token, a.restaurants[0]!.id, a.restaurants[0]!.token, 26.152, 91.745);
    const o2 = await makeReady(a.customers[1]!.token, a.restaurants[0]!.id, a.restaurants[0]!.token, 26.153, 91.746);
    const [d1, d2] = await Promise.all([dispatchOrder(o1), dispatchOrder(o2)]);
    expect([d1, d2].filter((d) => d.outcome === 'OFFERED')).toHaveLength(1);
  });

  it('BUG-004: rejects zero-total orders, zero-amount webhooks, and DB total_minor=0 inserts', async () => {
    const a = await spawn(0, 1, 1, 21.1458, 79.0882, 2);
    const rc = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { Authorization: `Bearer ${a.customers[0]!.token}`, 'Idempotency-Key': randomUUID() },
      payload: { restaurant_id: a.restaurants[0]!.id, total: 0, delivery_lat: 21.15, delivery_lng: 79.09 },
    });
    expect(rc.statusCode).toBe(422);

    const oid = await makeReady(a.customers[0]!.token, a.restaurants[0]!.id, a.restaurants[0]!.token, 21.15, 79.09, 150);
    const rawZero = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: oid, amount: 0 } });
    const rp = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'Content-Type': 'application/json', 'X-Signature': signWebhook(rawZero) },
      payload: rawZero,
    });
    expect(rp.statusCode).toBe(422);

    await expect(
      getPool().query(
        `INSERT INTO orders (customer_id, restaurant_id, status, payment_status, dispatch_status, total_minor, currency, delivery_lat, delivery_lng)
         VALUES ($1, $2, 'PLACED', 'PENDING', 'NOT_STARTED', 0, 'INR', 21.15, 79.09)`,
        [a.customers[0]!.id, a.restaurants[0]!.id],
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'chk_order_total_positive' });

    // Verify UPDATE semantics on both positive->zero (rejected) AND pre-existing historical 0 row status update (allowed!)
    await expect(
      getPool().query(`UPDATE orders SET total_minor = 0 WHERE id = $1`, [oid]),
    ).rejects.toMatchObject({ code: '23514', constraint: 'chk_order_total_positive' });

    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('ALTER TABLE orders DISABLE TRIGGER trg_orders_total_positive');
      const hist = await client.query<{ id: string }>(
        `INSERT INTO orders (customer_id, restaurant_id, status, payment_status, dispatch_status, total_minor, currency, delivery_lat, delivery_lng)
         VALUES ($1, $2, 'PLACED', 'PENDING', 'NOT_STARTED', 0, 'INR', 21.15, 79.09) RETURNING id`,
        [a.customers[0]!.id, a.restaurants[0]!.id],
      );
      await client.query('ALTER TABLE orders ENABLE TRIGGER trg_orders_total_positive');
      await client.query(`UPDATE orders SET status = 'CANCELLED', updated_at = NOW() WHERE id = $1`, [hist.rows[0]!.id]);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('BUG-005: AI deterministic fallback keeps full HI/Hinglish language AND multi-turn complaint context without prefix spam', async () => {
    const a = await spawn(0, 1, 1, 12.9716, 77.5946, 2);
    const oid = await makeReady(a.customers[0]!.token, a.restaurants[0]!.id, a.restaurants[0]!.token, 12.98, 77.60, 220);

    // Direct check on full Hindi (zero English status sentence leakage!)
    const facts = await createBoundSupportTools(oid).getFacts();
    const hiAns = buildDeterministicAnswer('मेरा ऑर्डर कहाँ है?', facts, 'customer');
    expect(hiAns).toContain('ऑर्डर');
    expect(hiAns).not.toMatch(/No rider is currently assigned|ETA is currently unavailable|Your order/);

    // Multi-turn Hinglish missing item -> "yes"
    const t1 = await app.inject({
      method: 'POST',
      url: `/api/support/conversations/${oid}/messages`,
      headers: { Authorization: `Bearer ${a.customers[0]!.token}` },
      payload: { message: 'Mera item missing hai' },
    });
    expect(t1.statusCode).toBe(200);
    const t1Body = t1.json();
    expect(t1Body.message.content).not.toContain('Maafi chahte hain ki item missing tha.'); // no unconditional prepend!
    expect(t1Body.message.content).toMatch(/missing item/i);

    const t2 = await app.inject({
      method: 'POST',
      url: `/api/support/conversations/${oid}/messages`,
      headers: { Authorization: `Bearer ${a.customers[0]!.token}` },
      payload: { message: 'yes' },
    });
    expect(t2.statusCode).toBe(200);
    const t2Text = t2.json().message.content as string;
    expect(t2Text).toMatch(/Aapka order|Abhi koi rider|missing item complaint/i);
    expect(t2Text).not.toMatch(/No rider is currently assigned|Your order/);
  });

  it('BUG-010: declineOffer publishes dispatch=WAITING onto Redis order channel', async () => {
    const a = await spawn(1, 1, 1, 26.1445, 91.7362, 2);
    const r0 = a.riders[0]!;
    await app.inject({
      method: 'POST',
      url: `/api/riders/${r0.id}/location`,
      headers: { Authorization: `Bearer ${r0.token}` },
      payload: { lat: 26.1447, lng: 91.7364 },
    });
    const oid = await makeReady(a.customers[0]!.token, a.restaurants[0]!.id, a.restaurants[0]!.token, 26.15, 91.74);
    const dr = await dispatchOrder(oid);
    expect(dr.outcome).toBe('OFFERED');

    const sub = getRedis().duplicate();
    const seen: string[] = [];
    await sub.subscribe(`channel:order:${oid}`);
    sub.on('message', (_ch, msg) => {
      try {
        const parsed = JSON.parse(msg) as { type?: string; dispatch_status?: string };
        if (parsed.type === 'dispatch' && parsed.dispatch_status) seen.push(parsed.dispatch_status);
      } catch {
        // ignore
      }
    });

    if (dr.outcome === 'OFFERED') {
      const dec = await app.inject({
        method: 'POST',
        url: `/api/riders/${r0.id}/offers/${dr.offerId}/decline`,
        headers: { Authorization: `Bearer ${r0.token}` },
      });
      expect(dec.statusCode).toBe(200);
    }
    await new Promise((r) => setTimeout(r, 250));
    await sub.quit();
    expect(seen).toContain('WAITING');
  });

  it('BUG-011: enforces 24h idempotency expiration atomically and prunes expired completed rows safely', async () => {
    const a = await spawn(0, 1, 1, 18.5204, 73.8567, 2);
    const key = `exp-idem-${randomUUID()}`;
    const r1 = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { Authorization: `Bearer ${a.customers[0]!.token}`, 'Idempotency-Key': key },
      payload: { restaurant_id: a.restaurants[0]!.id, total: 199, delivery_lat: 18.53, delivery_lng: 73.86 },
    });
    expect(r1.statusCode).toBe(201);
    const id1 = r1.json().id as string;

    // Force expires_at into the past (2 hours expired)
    await getDb()
      .update(idempotencyKeys)
      .set({ expiresAt: sql`clock_timestamp() - interval '2 hours'` })
      .where(eq(idempotencyKeys.key, key));

    // Reusing the expired key safely reclaims it for a NEW order!
    const r2 = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { Authorization: `Bearer ${a.customers[0]!.token}`, 'Idempotency-Key': key },
      payload: { restaurant_id: a.restaurants[0]!.id, total: 249, delivery_lat: 18.53, delivery_lng: 73.86 },
    });
    expect(r2.statusCode).toBe(201);
    expect(r2.json().id).not.toBe(id1);

    // Pruning respects 1h grace past expiry
    await getDb()
      .update(idempotencyKeys)
      .set({ expiresAt: sql`clock_timestamp() - interval '2 hours'` })
      .where(eq(idempotencyKeys.key, key));
    const pruned = await pruneExpiredIdempotencyKeys(50);
    expect(pruned).toBeGreaterThanOrEqual(1);
  });

  it('BUG-003, BUG-006, BUG-017 & /health git_sha: fail-closed metrics, batched admin/riders Redis, iss/aud RL check', async () => {
    // /health git_sha
    const h = await app.inject({ method: 'GET', url: '/health' });
    expect(h.statusCode).toBe(200);
    expect(h.json().git_sha).toBe('deadbeef1234');

    // BUG-003: fail-closed /metrics when NODE_ENV=production & METRICS_TOKEN blank & METRICS_PUBLIC=false
    process.env.NODE_ENV = 'production';
    process.env.METRICS_TOKEN = '';
    process.env.METRICS_PUBLIC = 'false';
    resetEnvCacheForTests();
    loadEnv();
    const mUnauth = await app.inject({ method: 'GET', url: '/metrics' });
    expect(mUnauth.statusCode).toBe(401);
    expect(mUnauth.json().error.code).toBe('METRICS_TOKEN_REQUIRED');
    process.env.NODE_ENV = 'test';
    resetEnvCacheForTests();
    loadEnv();

    // BUG-017: forged issuer JWT MUST NOT gain an actor:<sub_id> rate-limit bucket
    const forged = await new SignJWT({ role: 'customer' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('spoofed-actor-id')
      .setIssuer('evil-issuer')
      .setAudience('tomato-live-api')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(TEST_JWT));
    const rlKey = await resolveRateLimitKey({
      headers: { authorization: `Bearer ${forged}` },
      ip: '198.51.100.7',
    } as never);
    expect(rlKey).toBe('ip:198.51.100.7');

    // BUG-006: /api/admin/riders uses batched HMGET (NOT 3N TIME/HGETALL/ZSCORE!)
    const adminId = randomUUID();
    const adminTok = await signAccessToken({ role: 'admin', actorId: adminId });
    await spawn(25, 0, 0, 19.076, 72.8777, 2);
    const redis = getRedis();
    await redis.call('CONFIG', 'RESETSTAT');
    const ar = await app.inject({
      method: 'GET',
      url: '/api/admin/riders?limit=50',
      headers: { Authorization: `Bearer ${adminTok}` },
    });
    expect(ar.statusCode).toBe(200);
    const stats = await redis.info('commandstats');
    const hgetallCalls = Number(stats.match(/cmdstat_hgetall:calls=(\d+)/)?.[1] ?? 0);
    const timeCalls = Number(stats.match(/cmdstat_time:calls=(\d+)/)?.[1] ?? 0);
    expect(hgetallCalls).toBe(0);
    expect(timeCalls).toBeLessThanOrEqual(2);
    expect(ar.json().riders.length).toBeGreaterThanOrEqual(25);
  });
});
