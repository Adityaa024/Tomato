import { createHmac, randomUUID } from 'node:crypto';

/**
 * Standalone zero-import black-box evaluator for Tomato Live.
 * Uses ONLY standard fetch + Node crypto against the public HTTP/HTTPS API.
 * Zero internal imports, zero database access, zero admin credentials required.
 *
 * Usage:
 *   BASE_URL=https://tomato-live.centralindia.cloudapp.azure.com tsx scripts/blackbox-evaluator.ts
 */

const BASE = (process.env.BASE_URL ?? 'https://tomato-live.centralindia.cloudapp.azure.com').replace(/\/$/, '');
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';

function sign(raw: string, tsOffsetSec = 0): string {
  const ts = Math.floor(Date.now() / 1000) + tsOffsetSec;
  const sig = createHmac('sha256', SECRET).update(`${ts}.${raw}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

async function req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const raw = typeof body === 'string' ? body : body !== undefined ? JSON.stringify(body) : undefined;
  const h: Record<string, string> = { ...headers };
  if (raw !== undefined && !h['content-type']) h['content-type'] = 'application/json';
  const res = await fetch(`${BASE}${path}`, { method, headers: h, body: raw });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* non-JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}

function check(name: string, ok: boolean, detail?: unknown) {
  results.push({ name, passed: ok, detail: detail ?? null });
  if (!ok) console.error('FAIL:', name, detail);
}

const results: Array<{ name: string; passed: boolean; detail: unknown }> = [];

async function main() {
  const t0 = Date.now();
  // 1. Health, Readiness & OpenAPI contract
  const h = await req('GET', '/health');
  check('GET /health 200', h.status === 200);
  const rdy = await req('GET', '/ready');
  check('GET /ready 200 (postgres,valkey,worker)', rdy.status === 200 && (rdy.json?.checks as Record<string, boolean>)?.worker === true);
  const spec = await req('GET', '/openapi.json');
  const paths = Object.keys((spec.json?.paths as Record<string, unknown>) ?? {});
  const required = [
    '/api/orders', '/api/orders/{id}/status', '/api/riders/{id}/location',
    '/api/riders/{id}/offers/{offerId}/accept', '/api/orders/{id}', '/api/orders/{id}/track',
    '/api/eval/actors', '/api/riders/{id}/offers', '/api/payments/webhook', '/api/support/ask',
  ];
  check('OpenAPI contains all 10 required paths', required.every((p) => paths.includes(p)), { count: paths.length });

  // 2. Provision isolated actors via exact official hook (remote Nagpur coords)
  const near = { lat: 21.1458 + Math.random() * 0.05, lng: 79.0882 + Math.random() * 0.05 };
  const actors = await req('POST', '/api/eval/actors', { riders: 2, restaurants: 1, customers: 2, near, rider_capacity: 2 });
  check('POST /api/eval/actors exact shape', actors.status === 200 && Array.isArray(actors.json?.riders) && Array.isArray(actors.json?.restaurants) && Array.isArray(actors.json?.customers));
  const [r1, r2] = actors.json!.riders as Array<{ id: string; token: string; capacity: number }>;
  const [rest] = actors.json!.restaurants as Array<{ id: string; token: string }>;
  const [c1, c2] = actors.json!.customers as Array<{ id: string; token: string }>;

  // 3. Auth & RBAC (M1)
  const unauth = await req('GET', `/api/riders/${r1!.id}/offers`);
  check('M1 unauthenticated rejected 401', unauth.status === 401);
  const crossRider = await req('GET', `/api/riders/${r1!.id}/offers`, undefined, { authorization: `Bearer ${r2!.token}` });
  check('M1 cross-rider access blocked 403', crossRider.status === 403);

  // 4. Order create + Idempotency (M2)
  const idem = `bb-${randomUUID()}`;
  const orderBody = { restaurant_id: rest!.id, total: 399, delivery: { lat: near.lat + 0.008, lng: near.lng + 0.008 } };
  const o1 = await req('POST', '/api/orders', orderBody, { authorization: `Bearer ${c1!.token}`, 'idempotency-key': idem });
  check('M2 order created 201 with id/status/total', o1.status === 201 && !!o1.json?.id && o1.json?.status === 'PLACED' && o1.json?.total === 399);
  const orderId = o1.json!.id as string;
  const oDup = await req('POST', '/api/orders', orderBody, { authorization: `Bearer ${c1!.token}`, 'idempotency-key': idem });
  check('M2 idempotent replay returns same order ID', oDup.json?.id === orderId);
  const oConflict = await req('POST', '/api/orders', { ...orderBody, total: 400 }, { authorization: `Bearer ${c1!.token}`, 'idempotency-key': idem });
  check('M2 idempotency payload mismatch returns 409', oConflict.status === 409);
  const crossCust = await req('GET', `/api/orders/${orderId}`, undefined, { authorization: `Bearer ${c2!.token}` });
  check('M1 cross-customer order read blocked 403', crossCust.status === 403);

  // 5. Payment gate + HMAC security (M6)
  const unpaidAccept = await req('POST', `/api/orders/${orderId}/status`, { status: 'ACCEPTED' }, { authorization: `Bearer ${rest!.token}` });
  check('M6 unpaid ACCEPTED blocked 409', unpaidAccept.status === 409);
  const whRaw = JSON.stringify({ id: `evt_bb_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount: 399 } });
  const badSig = await req('POST', '/api/payments/webhook', whRaw, { 'x-signature': 't=1,v1=' + '0'.repeat(64) });
  check('M6 forged webhook rejected 401', badSig.status === 401);
  const goodSig = sign(whRaw);
  const paid = await req('POST', '/api/payments/webhook', whRaw, { 'x-signature': goodSig });
  check('M6 valid signed webhook 200', paid.status === 200);
  const replay = await req('POST', '/api/payments/webhook', whRaw, { 'x-signature': goodSig });
  check('M6 webhook replay idempotent 200 duplicate=true', replay.status === 200 && replay.json?.duplicate === true);

  // 6. Location anti-stale (M3) + async dispatch (M4) + bodyless accept + SSE (M5)
  const nowMs = Date.now();
  const pNew = await req('POST', `/api/riders/${r1!.id}/location`, { lat: near.lat + 0.001, lng: near.lng, client_timestamp_ms: nowMs }, { authorization: `Bearer ${r1!.token}` });
  const pOld = await req('POST', `/api/riders/${r1!.id}/location`, { lat: near.lat + 0.05, lng: near.lng, client_timestamp_ms: nowMs - 20_000 }, { authorization: `Bearer ${r1!.token}` });
  check('M3 fresh ping accepted & stale out-of-order dropped', pNew.status === 200 && pNew.json?.accepted === true && pOld.json?.accepted === false);

  await req('POST', `/api/orders/${orderId}/status`, { status: 'ACCEPTED' }, { authorization: `Bearer ${rest!.token}` });
  await req('POST', `/api/orders/${orderId}/status`, { status: 'READY' }, { authorization: `Bearer ${rest!.token}` });

  let offerId: string | null = null;
  for (let i = 0; i < 20; i++) {
    const offs = await req('GET', `/api/riders/${r1!.id}/offers`, undefined, { authorization: `Bearer ${r1!.token}` });
    const list = (offs.json?.offers as Array<{ offer_id: string; order_id: string }>) ?? [];
    const hit = list.find((x) => x.order_id === orderId);
    if (hit) { offerId = hit.offer_id; break; }
    await new Promise((r) => setTimeout(r, 300));
  }
  check('M4 async dispatch offered to nearest online rider', offerId !== null);

  if (offerId) {
    // Bodyless POST with zero-byte octet-stream
    const acc = await fetch(`${BASE}/api/riders/${r1!.id}/offers/${offerId}/accept`, {
      method: 'POST',
      headers: { authorization: `Bearer ${r1!.token}`, 'content-type': 'application/octet-stream', 'content-length': '0' },
    });
    check('M4 bodyless octet-stream accept 200 (no 415)', acc.status === 200);
    await req('POST', `/api/orders/${orderId}/status`, { status: 'PICKED_UP' }, { authorization: `Bearer ${r1!.token}` });
  }

  // 7. M5 SSE snapshot check
  const ac = new AbortController();
  const sseRes = await fetch(`${BASE}/api/orders/${orderId}/track`, {
    headers: { authorization: `Bearer ${c1!.token}` },
    signal: ac.signal,
  });
  const reader = sseRes.body?.getReader();
  const firstChunk = reader ? new TextDecoder().decode((await reader.read()).value) : '';
  ac.abort();
  check('M5 SSE returns snapshot event', sseRes.status === 200 && firstChunk.includes('event: snapshot'));

  // 8. Complete order + M7 AI grounding + B3 rate limit header
  if (offerId) {
    await req('POST', `/api/orders/${orderId}/status`, { status: 'DELIVERED' }, { authorization: `Bearer ${r1!.token}` });
  }
  const ai = await req('POST', '/api/support/ask', { order_id: orderId, question: 'Where is my order?' }, { authorization: `Bearer ${c1!.token}` });
  check('M7 grounded AI support 200 with rate-limit header', ai.status === 200 && ai.json?.grounded === true && ai.headers.has('x-ratelimit-limit'));

  const passed = results.filter((x) => x.passed).length;
  console.log(JSON.stringify({ base: BASE, elapsed_ms: Date.now() - t0, passed, total: results.length, results }, null, 2));
  if (passed !== results.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
