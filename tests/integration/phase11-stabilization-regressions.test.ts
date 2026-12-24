import 'dotenv/config';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../../src/config/env.js';
import { closeDb, getDb } from '../../src/infra/db.js';
import { closeRedis, getRedis, RedisKeys } from '../../src/infra/redis.js';
import { signAccessToken } from '../../src/modules/auth/jwt.js';
import { checkDispatchInvariants, dispatchOrder } from '../../src/modules/dispatch/service.js';
import { startDispatchWorker, type RunningWorker } from '../../src/modules/dispatch/worker.js';
import { signWebhookPayload } from '../../src/modules/payments/signature.js';

const execFileAsync = promisify(execFile);
const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

async function payOrderHttp(baseUrl: string, orderId: string, amount: number) {
  const raw = JSON.stringify({
    id: `evt_p11_${randomUUID()}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount },
  });
  const sig = signWebhookPayload(WEBHOOK_SECRET, raw).header;
  const res = await fetch(`${baseUrl}/api/payments/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature': sig },
    body: raw,
  });
  expect(res.status).toBe(200);
}

async function waitForOfferHttp(
  baseUrl: string,
  riderId: string,
  token: string,
  orderId: string,
  timeoutMs = 7000,
) {
  const dl = Date.now() + timeoutMs;
  while (Date.now() < dl) {
    const res = await fetch(`${baseUrl}/api/riders/${riderId}/offers`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const body = (await res.json()) as { offers?: Array<Record<string, unknown>> };
    const hit = (body.offers ?? []).find((o) => o.order_id === orderId);
    if (hit) return hit as { offer_id: string; order_id: string };
    await new Promise((r) => setTimeout(r, 120));
  }
  return null;
}

describe('Phase 11 Integration — Bodyless POST Clients, Atomic GPS Anti-Stale, Freshness Unification & SSE Reconnect', () => {
  let app: FastifyInstance;
  let worker: RunningWorker;
  let baseUrl: string;
  let adminToken: string;

  beforeAll(async () => {
    resetEnvCacheForTests();
    process.env.JWT_SECRET = 'phase11-stabilization-test-secret-minimum-32-chars!';
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.ENABLE_RATE_LIMIT = 'false';
    process.env.GPS_STALE_SECONDS = '30';
    process.env.RIDER_OFFLINE_SECONDS = '60';
    process.env.PAYMENT_WEBHOOK_SECRET = WEBHOOK_SECRET;
    process.env.LLM_PROVIDER = 'none';
    process.env.DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5432/tomato_live';
    process.env.REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
    loadEnv();

    await migrate(getDb(), { migrationsFolder: path.resolve(process.cwd(), 'src/db/migrations') });
    await getRedis().ping();
    app = await buildApp();
    await app.ready();
    baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
    worker = await startDispatchWorker();
    adminToken = await signAccessToken({ actorId: randomUUID(), role: 'admin' });
  }, 30000);

  afterAll(async () => {
    await worker?.stop().catch(() => {});
    app?.server?.closeAllConnections?.();
    await app?.close().catch(() => {});
    await closeDb().catch(() => {});
    await closeRedis().catch(() => {});
  });

  it('accepts bodyless POST variants with real Python aiohttp, Python requests, curl, and Node fetch + rejects garbage', async () => {
    const zone = { lat: 26.851, lng: 80.949 };
    const actRes = await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ riders: 2, restaurants: 1, customers: 1, near: zone, rider_capacity: 2 }),
    });
    expect(actRes.status).toBe(200);
    const { riders: [r1, r2], restaurants: [rest], customers: [cust] } = (await actRes.json()) as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    // Place rider1 right next to kitchen so dispatch offers go to rider1 reliably
    await fetch(`${baseUrl}/api/riders/${r1!.id}/location`, {
      method: 'POST',
      headers: { authorization: `Bearer ${r1!.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ lat: zone.lat + 0.0002, lng: zone.lng + 0.0002, accuracy_m: 10 }),
    });
    await fetch(`${baseUrl}/api/riders/${r2!.id}/location`, {
      method: 'POST',
      headers: { authorization: `Bearer ${r2!.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ lat: zone.lat + 0.02, lng: zone.lng + 0.02, accuracy_m: 10 }),
    });

    const createReadyOrder = async () => {
      const ordRes = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${cust!.token}`,
          'idempotency-key': `p11-bodyless-${randomUUID()}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          restaurant_id: rest!.id,
          items: [{ name: 'Masala Dosa', qty: 1, price: 250 }],
          delivery: { lat: zone.lat + 0.008, lng: zone.lng + 0.008, address: 'Block A' },
        }),
      });
      expect(ordRes.status).toBe(201);
      const ord = (await ordRes.json()) as { id: string; total: number };
      await payOrderHttp(baseUrl, ord.id, ord.total);
      await fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
        method: 'POST',
        headers: { authorization: `Bearer ${rest!.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'ACCEPTED' }),
      });
      await fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
        method: 'POST',
        headers: { authorization: `Bearer ${rest!.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'READY' }),
      });
      await dispatchOrder(ord.id);
      return ord.id;
    };

    const order1Id = await createReadyOrder();
    const offer1 = await waitForOfferHttp(baseUrl, r1!.id, r1!.token, order1Id);
    expect(offer1).not.toBeNull();

    // 1. REAL Python aiohttp client sending Content-Type: application/octet-stream + Content-Length: 0
    const pyScript = `
import asyncio, json, sys, aiohttp, requests

base_url, cust_tok, order_id, rider_id, rider_tok, offer_id = sys.argv[1:7]

async def run_aiohttp():
    async with aiohttp.ClientSession() as s:
        # track-ticket with default body=None (aiohttp sends application/octet-stream, Content-Length: 0)
        async with s.post(f"{base_url}/api/orders/{order_id}/track-ticket", headers={"Authorization": f"Bearer {cust_tok}"}) as r1:
            assert r1.status == 200, f"track-ticket aiohttp failed: {r1.status} {await r1.text()}"
            t_data = await r1.json()
            assert "ticket" in t_data

        # Non-empty octet-stream MUST still fail 415
        async with s.post(
            f"{base_url}/api/orders/{order_id}/track-ticket",
            headers={"Authorization": f"Bearer {cust_tok}", "Content-Type": "application/octet-stream"},
            data=b"junk-bytes",
        ) as r_bad:
            assert r_bad.status == 415, f"expected 415 for non-empty octet-stream, got {r_bad.status}"

        # offer accept via aiohttp with default body=None -> MUST return 200 (never 415!)
        async with s.post(
            f"{base_url}/api/riders/{rider_id}/offers/{offer_id}/accept",
            headers={"Authorization": f"Bearer {rider_tok}"},
        ) as r2:
            assert r2.status == 200, f"accept aiohttp failed: {r2.status} {await r2.text()}"
            acc_data = await r2.json()
            assert acc_data["order_id"] == order_id

        # demo-admin bodyless POST via aiohttp
        async with s.post(f"{base_url}/api/auth/demo-admin") as r3:
            assert r3.status == 200, f"demo-admin aiohttp failed: {r3.status}"

asyncio.run(run_aiohttp())

# 2. REAL Python requests client (no body/content-type, json={}, empty json body)
req1 = requests.post(f"{base_url}/api/orders/{order_id}/track-ticket", headers={"Authorization": f"Bearer {cust_tok}"}, timeout=10)
assert req1.status_code == 200, f"requests empty failed: {req1.status_code} {req1.text}"

req2 = requests.post(f"{base_url}/api/orders/{order_id}/track-ticket", headers={"Authorization": f"Bearer {cust_tok}", "Content-Type": "application/json"}, data="", timeout=10)
assert req2.status_code == 200, f"requests empty-json failed: {req2.status_code} {req2.text}"

req3 = requests.post(f"{base_url}/api/orders/{order_id}/track-ticket", headers={"Authorization": f"Bearer {cust_tok}"}, json={}, timeout=10)
assert req3.status_code == 200, f"requests {{}} failed: {req3.status_code} {req3.text}"

print(json.dumps({"py_ok": True}))
`;
    const pyOut = await execFileAsync('python', [
      '-c',
      pyScript,
      baseUrl,
      cust!.token,
      order1Id,
      r1!.id,
      r1!.token,
      offer1!.offer_id,
    ]);
    expect(JSON.parse(pyOut.stdout).py_ok).toBe(true);

    // Deliver order1 cleanly
    await fetch(`${baseUrl}/api/orders/${order1Id}/status`, {
      method: 'POST',
      headers: { authorization: `Bearer ${r1!.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'PICKED_UP' }),
    });
    await fetch(`${baseUrl}/api/orders/${order1Id}/status`, {
      method: 'POST',
      headers: { authorization: `Bearer ${r1!.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'DELIVERED' }),
    });

    // 3. Test decline + Node.js fetch + real curl variants on second order
    const order2Id = await createReadyOrder();
    const offer2 = await waitForOfferHttp(baseUrl, r1!.id, r1!.token, order2Id);
    expect(offer2).not.toBeNull();

    // Node fetch decline with explicit empty application/octet-stream (Content-Length: 0)
    const decRes = await fetch(`${baseUrl}/api/riders/${r1!.id}/offers/${offer2!.offer_id}/decline`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${r1!.token}`,
        'content-type': 'application/octet-stream',
        'content-length': '0',
      },
    });
    expect(decRes.status).toBe(200);

    // Wait for re-dispatch offer to rider2 and accept via real curl with no Content-Type + no body
    const offer2r2 = await waitForOfferHttp(baseUrl, r2!.id, r2!.token, order2Id);
    expect(offer2r2).not.toBeNull();

    const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
    const curlOut = await execFileAsync(curlBin, [
      '-sS',
      '-w',
      '\nHTTP_STATUS:%{http_code}',
      '-X',
      'POST',
      '-H',
      `Authorization: Bearer ${r2!.token}`,
      `${baseUrl}/api/riders/${r2!.id}/offers/${offer2r2!.offer_id}/accept`,
    ]);
    expect(curlOut.stdout).toContain('HTTP_STATUS:200');
    expect(curlOut.stdout).toContain(order2Id);

    // Cleanly deliver order2 so rider capacity releases cleanly
    await fetch(`${baseUrl}/api/orders/${order2Id}/status`, {
      method: 'POST',
      headers: { authorization: `Bearer ${r2!.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'PICKED_UP' }),
    });
    await fetch(`${baseUrl}/api/orders/${order2Id}/status`, {
      method: 'POST',
      headers: { authorization: `Bearer ${r2!.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'DELIVERED' }),
    });

    // Swagger UI HTML endpoint reachable
    const docsRes = await fetch(`${baseUrl}/docs/`);
    expect(docsRes.status).toBe(200);
  }, 30000);

  it('prevents out-of-order, duplicate, expired, and future GPS pings atomically and preserves GEO/tracking/ETA consistency', async () => {
    const zone = { lat: 23.0225, lng: 72.5714 };
    const actRes = await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ riders: 1, restaurants: 1, customers: 1, near: zone, rider_capacity: 2 }),
    });
    const { riders: [rider], restaurants: [rest], customers: [cust] } = (await actRes.json()) as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    const ordRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${cust!.token}`,
        'idempotency-key': `p11-gps-${randomUUID()}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        restaurant_id: rest!.id,
        total: 320,
        delivery: { lat: zone.lat + 0.02, lng: zone.lng + 0.02 },
      }),
    });
    const ord = (await ordRes.json()) as { id: string; total: number };
    await payOrderHttp(baseUrl, ord.id, ord.total);
    await fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
      method: 'POST',
      headers: { authorization: `Bearer ${rest!.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });

    const ping = async (payload: Record<string, unknown>) =>
      fetch(`${baseUrl}/api/riders/${rider!.id}/location`, {
        method: 'POST',
        headers: { authorization: `Bearer ${rider!.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });

    // Sequential newer ping first -> accepted
    const tBase = Date.now();
    const pNew = await ping({ lat: zone.lat + 0.004, lng: zone.lng + 0.004, client_timestamp_ms: tBase, accuracy_m: 12 });
    expect(pNew.status).toBe(200);
    const pNewJson = (await pNew.json()) as Record<string, unknown>;
    expect(pNewJson.accepted).toBe(true);
    expect(pNewJson.is_online).toBe(true);

    // Move order READY -> assigned & picked up so tracking & SSE verify live coordinates
    await fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
      method: 'POST',
      headers: { authorization: `Bearer ${rest!.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'READY' }),
    });
    await dispatchOrder(ord.id);
    const off = await waitForOfferHttp(baseUrl, rider!.id, rider!.token, ord.id);
    expect(off).not.toBeNull();
    await fetch(`${baseUrl}/api/riders/${rider!.id}/offers/${off!.offer_id}/accept`, {
      method: 'POST',
      headers: { authorization: `Bearer ${rider!.token}` },
    });
    await fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
      method: 'POST',
      headers: { authorization: `Bearer ${rider!.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'PICKED_UP' }),
    });

    // Connect SSE stream BEFORE sending out-of-order pings -> must NOT emit location events for ignored packets!
    const sseEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
    const sseCtrl = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/orders/${ord.id}/track`, {
      headers: { authorization: `Bearer ${cust!.token}` },
      signal: sseCtrl.signal,
    });
    expect(sseRes.status).toBe(200);
    const sseReader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const pumpSse = (async () => {
      try {
        while (true) {
          const { done, value } = await sseReader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          const frames = sseBuf.split('\n\n');
          sseBuf = frames.pop() ?? '';
          for (const frame of frames) {
            const evLine = frame.split('\n').find((l) => l.startsWith('event: '));
            const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
            if (evLine && dataLine) {
              sseEvents.push({
                event: evLine.slice(7).trim(),
                data: JSON.parse(dataLine.slice(6)),
              });
            }
          }
        }
      } catch {
        // abort closes reader
      }
    })();

    await new Promise((r) => setTimeout(r, 150));

    // Backdate heartbeat slightly (15s) to prove ignored stale packets NEVER refresh heartbeat!
    const redis = getRedis();
    const oldHb = Date.now() - 15_000;
    await redis.zadd(RedisKeys.ridersHeartbeat, oldHb, rider!.id);

    // 1. Out-of-order ping 2 minutes older -> ignored!
    const pOld2m = await ping({
      lat: zone.lat + 0.05,
      lng: zone.lng + 0.05,
      client_timestamp_ms: tBase - 120_000,
    });
    expect(pOld2m.status).toBe(200);
    const old2mBody = (await pOld2m.json()) as Record<string, unknown>;
    expect(old2mBody.accepted).toBe(false);
    expect(old2mBody.ignored_reason).toBe('EXPIRED_CLIENT_TIMESTAMP');

    // 2. Slightly older out-of-order ping (-5s) -> ignored!
    const pOld5s = await ping({
      lat: zone.lat + 0.04,
      lng: zone.lng + 0.04,
      client_timestamp_ms: tBase - 5_000,
    });
    expect(((await pOld5s.json()) as Record<string, unknown>).accepted).toBe(false);

    // 3. Duplicate timestamp -> ignored!
    const pDup = await ping({
      lat: zone.lat + 0.03,
      lng: zone.lng + 0.03,
      client_timestamp_ms: tBase,
    });
    const dupBody = (await pDup.json()) as Record<string, unknown>;
    expect(dupBody.accepted).toBe(false);
    expect(dupBody.ignored_reason).toBe('DUPLICATE_TIMESTAMP');

    // 4. Future timestamp (> +60s) -> rejected 422!
    const pFuture = await ping({
      lat: zone.lat + 0.01,
      lng: zone.lng + 0.01,
      client_timestamp_ms: Date.now() + 120_000,
    });
    expect(pFuture.status).toBe(422);
    expect(((await pFuture.json()) as { error: { code: string } }).error.code).toBe('INVALID_CLIENT_TIMESTAMP');

    await new Promise((r) => setTimeout(r, 150));

    // Confirm ZERO misleading location SSE events were emitted for rejected/ignored packets,
    // heartbeat ZSET score was NOT refreshed, and GEO coordinates stayed at tBase!
    expect(sseEvents.some((e) => e.event === 'location')).toBe(false);
    const hbAfterIgnored = Number(await redis.zscore(RedisKeys.ridersHeartbeat, rider!.id));
    expect(hbAfterIgnored).toBe(oldHb);
    const geoPos = await redis.geopos(RedisKeys.ridersGeo, rider!.id);
    expect(Number(geoPos[0]![1])).toBeCloseTo(zone.lat + 0.004, 3);
    expect(Number(geoPos[0]![0])).toBeCloseTo(zone.lng + 0.004, 3);

    // 5. Concurrent pings out-of-order -> highest timestamp wins deterministically!
    const tConcMax = Date.now() - 100;
    const concResults = await Promise.all([
      ping({ lat: zone.lat + 0.006, lng: zone.lng + 0.006, client_timestamp_ms: tConcMax - 15_000 }),
      ping({ lat: zone.lat + 0.010, lng: zone.lng + 0.010, client_timestamp_ms: tConcMax }),
      ping({ lat: zone.lat + 0.008, lng: zone.lng + 0.008, client_timestamp_ms: tConcMax - 5_000 }),
    ]);
    for (const r of concResults) expect(r.status).toBe(200);
    const geoConc = await redis.geopos(RedisKeys.ridersGeo, rider!.id);
    expect(Number(geoConc[0]![1])).toBeCloseTo(zone.lat + 0.010, 3);

    // 6. Missing timestamp ping works cleanly (evaluator compatibility)
    const pMissingTs = await ping({ lat: zone.lat + 0.012, lng: zone.lng + 0.012, accuracy_m: 8 });
    expect(pMissingTs.status).toBe(200);
    expect(((await pMissingTs.json()) as Record<string, unknown>).accepted).toBe(true);

    // 7. Unified GPS freshness boundaries:
    // Force heartbeat age = 42s -> ONLINE + STALE across summary, admin, AI support, AND ETA stays LIVE!
    const stale42sMs = Date.now() - 42_000;
    await redis.zadd(RedisKeys.ridersHeartbeat, stale42sMs, rider!.id);

    const [sumRes, adminRidersRes, supportRes] = await Promise.all([
      fetch(`${baseUrl}/api/riders/${rider!.id}/summary`, {
        headers: { authorization: `Bearer ${rider!.token}` },
      }),
      fetch(`${baseUrl}/api/admin/riders?limit=500`, {
        headers: { authorization: `Bearer ${adminToken}` },
      }),
      fetch(`${baseUrl}/api/support/ask`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cust!.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ order_id: ord.id, question: 'Where is my order?' }),
      }),
    ]);

    const sumJson = (await sumRes.json()) as Record<string, unknown>;
    expect(sumJson.is_online).toBe(true);
    expect(sumJson.is_stale).toBe(true);
    expect(sumJson.gps_status).toBe('STALE');

    const adminRiderRow = ((await adminRidersRes.json()) as { riders: Array<Record<string, unknown>> }).riders.find(
      (r) => r.id === rider!.id,
    );
    expect(adminRiderRow?.is_online).toBe(true);
    expect(adminRiderRow?.is_stale).toBe(true);
    expect(adminRiderRow?.gps_status).toBe('STALE');

    const supportJson = (await supportRes.json()) as Record<string, unknown>;
    const supportLoc = ((supportJson.facts as Record<string, unknown>).rider_location ?? {}) as Record<string, unknown>;
    expect(supportLoc.is_online).toBe(true);
    expect(supportLoc.is_stale).toBe(true);
    expect(supportLoc.gps_status).toBe('STALE');
    expect((supportJson.delay_reason as Record<string, unknown>).code).not.toBe('RIDER_OFFLINE');
    expect(supportJson.eta_status).toBe('ESTIMATED');

    // Reconnect check via SSE: even at 42s stale, NO rider_offline was fired; snapshot reflects exact state!
    expect(sseEvents.some((e) => e.event === 'rider_offline')).toBe(false);

    // Confirm tracking snapshot matches accepted coordinates and LIVE/ESTIMATED ETA before going offline
    const snapCtrl = new AbortController();
    const trackSnapRes = await fetch(`${baseUrl}/api/orders/${ord.id}/track`, {
      headers: { authorization: `Bearer ${cust!.token}` },
      signal: snapCtrl.signal,
    });
    expect(trackSnapRes.status).toBe(200);
    const firstSnapText = await (async () => {
      const reader = trackSnapRes.body!.getReader();
      let buf = '';
      while (!buf.includes('\n\n')) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
      }
      snapCtrl.abort();
      await reader.cancel().catch(() => {});
      return buf;
    })();
    const snapDataLine = firstSnapText.split('\n').find((l) => l.startsWith('data: '));
    const trackSnap = JSON.parse(snapDataLine!.slice(6)) as {
      rider_location: { lat: number; lng: number; gps_status: string; is_online: boolean; is_stale: boolean };
      eta: { eta_seconds: number | null; eta_status: string };
    };
    expect(trackSnap.rider_location.lat).toBeCloseTo(zone.lat + 0.012, 3);
    expect(trackSnap.rider_location.lng).toBeCloseTo(zone.lng + 0.012, 3);
    expect(trackSnap.rider_location.gps_status).toBe('STALE');
    expect(trackSnap.rider_location.is_online).toBe(true);
    expect(trackSnap.rider_location.is_stale).toBe(true);
    expect(trackSnap.eta.eta_status).toBe('ESTIMATED');
    expect(trackSnap.eta.eta_seconds).toBeGreaterThan(0);

    // 8. Force offline (>60s) -> unified OFFLINE classification across summary, admin, AI support, tracking & ETA!
    const off75sMs = Date.now() - 75_000;
    await redis.zadd(RedisKeys.ridersHeartbeat, off75sMs, rider!.id);

    const [sumOffRes, supOffRes] = await Promise.all([
      fetch(`${baseUrl}/api/riders/${rider!.id}/summary`, {
        headers: { authorization: `Bearer ${rider!.token}` },
      }),
      fetch(`${baseUrl}/api/support/ask`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cust!.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ order_id: ord.id, question: 'Why is my order delayed?' }),
      }),
    ]);
    const sumOffJson = (await sumOffRes.json()) as Record<string, unknown>;
    expect(sumOffJson.gps_status).toBe('OFFLINE');
    expect(sumOffJson.is_online).toBe(false);
    expect(sumOffJson.is_stale).toBe(true);
    const supOffJson = (await supOffRes.json()) as Record<string, unknown>;
    expect(supOffJson.eta_seconds).toBeNull();
    expect(supOffJson.eta_status).toBe('RIDER_OFFLINE');
    expect((supOffJson.delay_reason as Record<string, unknown>).code).toBe('RIDER_OFFLINE');

    // Delayed packet (2m old) while offline MUST NOT revive offline rider!
    const delayedOfflinePing = await ping({
      lat: zone.lat + 0.001,
      lng: zone.lng + 0.001,
      client_timestamp_ms: Date.now() - 120_000,
    });
    expect(delayedOfflinePing.status).toBe(200);
    const delayedJson = (await delayedOfflinePing.json()) as Record<string, unknown>;
    expect(delayedJson.accepted).toBe(false);
    expect(delayedJson.is_online).toBe(false);
    expect(delayedJson.reconnected).toBe(false);

    // Genuine fresh reconnect ping -> revives cleanly!
    const revivePing = await ping({
      lat: zone.lat + 0.015,
      lng: zone.lng + 0.015,
      client_timestamp_ms: Date.now(),
    });
    expect(revivePing.status).toBe(200);
    const reviveJson = (await revivePing.json()) as Record<string, unknown>;
    expect(reviveJson.accepted).toBe(true);
    expect(reviveJson.is_online).toBe(true);
    expect(reviveJson.reconnected).toBe(true);

    // Post-offline clock correction reconnect (>60s offline, device previously had +30s clock skew, reconnects with corrected NTP clock)
    await redis.zadd(RedisKeys.ridersHeartbeat, Date.now() - 75_000, rider!.id);
    await redis.hset(RedisKeys.riderMeta(rider!.id), {
      last_client_ts_ms: String(Date.now() + 30_000),
      last_client_server_ms: String(Date.now() - 75_000),
    });
    const clockFixReconnect = await ping({
      lat: zone.lat + 0.016,
      lng: zone.lng + 0.016,
      client_timestamp_ms: Date.now(),
    });
    expect(clockFixReconnect.status).toBe(200);
    const clockFixJson = (await clockFixReconnect.json()) as Record<string, unknown>;
    expect(clockFixJson.accepted).toBe(true);
    expect(clockFixJson.reconnected).toBe(true);

    sseCtrl.abort();
    await pumpSse;

    // 9. Disconnect SSE, transition order to DELIVERED, reconnect -> immediate snapshot reflects DELIVERED!
    await fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
      method: 'POST',
      headers: { authorization: `Bearer ${rider!.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'DELIVERED' }),
    });

    const reconnectSse = await fetch(`${baseUrl}/api/orders/${ord.id}/track`, {
      headers: {
        authorization: `Bearer ${cust!.token}`,
        'last-event-id': '99',
      },
    });
    expect(reconnectSse.status).toBe(200);
    const reconnectText = await reconnectSse.text();
    expect(reconnectText).toContain('event: snapshot');
    expect(reconnectText).toContain('"status":"DELIVERED"');
    expect(reconnectText).toContain('event: done');

    // 10. Pre-pickup cancellation after assignment preserves historical assigned_rider_id while freeing capacity
    const ordCancelRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${cust!.token}`,
        'idempotency-key': `p11-cancel-hist-${randomUUID()}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        restaurant_id: rest!.id,
        total: 199,
        delivery: { lat: zone.lat + 0.01, lng: zone.lng + 0.01 },
      }),
    });
    const ordCancel = (await ordCancelRes.json()) as { id: string; total: number };
    await payOrderHttp(baseUrl, ordCancel.id, ordCancel.total);
    await fetch(`${baseUrl}/api/orders/${ordCancel.id}/status`, {
      method: 'POST',
      headers: { authorization: `Bearer ${rest!.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    await fetch(`${baseUrl}/api/orders/${ordCancel.id}/status`, {
      method: 'POST',
      headers: { authorization: `Bearer ${rest!.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'READY' }),
    });
    await dispatchOrder(ordCancel.id);
    const cancelOff = await waitForOfferHttp(baseUrl, rider!.id, rider!.token, ordCancel.id);
    expect(cancelOff).not.toBeNull();
    await fetch(`${baseUrl}/api/riders/${rider!.id}/offers/${cancelOff!.offer_id}/accept`, {
      method: 'POST',
      headers: { authorization: `Bearer ${rider!.token}` },
    });
    await fetch(`${baseUrl}/api/orders/${ordCancel.id}/status`, {
      method: 'POST',
      headers: { authorization: `Bearer ${rest!.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'CANCELLED', reason: 'Customer test cancel' }),
    });
    const cancelledOrdGet = (await (
      await fetch(`${baseUrl}/api/orders/${ordCancel.id}`, {
        headers: { authorization: `Bearer ${cust!.token}` },
      })
    ).json()) as Record<string, unknown>;
    expect(cancelledOrdGet.status).toBe('CANCELLED');
    expect(cancelledOrdGet.dispatch_status).toBe('CANCELLED');
    expect(cancelledOrdGet.assigned_rider_id).toBe(rider!.id);
    const riderSummaryAfterCancel = (await (
      await fetch(`${baseUrl}/api/riders/${rider!.id}/summary`, {
        headers: { authorization: `Bearer ${rider!.token}` },
      })
    ).json()) as Record<string, unknown>;
    expect(riderSummaryAfterCancel.active_count).toBe(0);

    const inv = await checkDispatchInvariants();
    expect(inv).toEqual({
      doubleAssignments: 0,
      capacityViolations: 0,
      duplicatePendingOffers: 0,
      reservedCounterDrifts: 0,
      activeCounterDrifts: 0,
    });
  }, 30000);
});
