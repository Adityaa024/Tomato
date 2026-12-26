import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { buildApp } from '../src/app.js';

dns.setDefaultResultOrder('ipv4first');
import { loadEnv, resetEnvCacheForTests } from '../src/config/env.js';
import { closeDb, getPool } from '../src/infra/db.js';
import { closeRedis, getRedis, RedisKeys } from '../src/infra/redis.js';
import { checkDispatchInvariants } from '../src/modules/dispatch/service.js';
import { startDispatchWorker, type RunningWorker } from '../src/modules/dispatch/worker.js';
import { signWebhookPayload } from '../src/modules/payments/signature.js';

interface SimArgs {
  scenario: 'g2' | 'eval';
  baseUrl?: string;
  riders: number;
  orders: number;
  restaurants: number;
  capacity: number;
  submitWindowSec: number;
  deliverySimSec: number;
  pingIntervalSec: number;
  offerPollMs: number;
  maxDrainSec: number;
  seed: number;
  cleanLocalDb: boolean;
  webhookSecret: string;
}

function parseArgs(): SimArgs {
  const map = new Map<string, string>();
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--')) {
      const [k, v = 'true'] = arg.slice(2).split('=');
      if (k) map.set(k, v);
    }
  }
  const scenario = map.get('scenario') === 'eval' ? 'eval' : 'g2';
  const isEval = scenario === 'eval';

  return {
    scenario,
    baseUrl: map.get('base-url'),
    riders: Number(map.get('riders') ?? 100),
    orders: Number(map.get('orders') ?? (isEval ? 300 : 200)),
    restaurants: Number(map.get('restaurants') ?? 10),
    capacity: Number(map.get('capacity') ?? 2),
    submitWindowSec: Number(map.get('submit-window-sec') ?? (isEval ? 120 : 20)),
    deliverySimSec: Number(map.get('delivery-sim-sec') ?? 8),
    pingIntervalSec: Number(map.get('ping-interval-sec') ?? 5),
    offerPollMs: Number(map.get('offer-poll-ms') ?? 1000),
    maxDrainSec: Number(map.get('max-drain-sec') ?? 90),
    seed: Number(map.get('seed') ?? 42),
    cleanLocalDb: map.get('clean-db') !== 'false',
    webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  };
}

/** Deterministic PRNG (Mulberry32) */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function stats(values: number[]) {
  if (values.length === 0) return { count: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const s = [...values].sort((a, b) => a - b);
  const pick = (p: number) => Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!);
  return {
    count: s.length,
    p50: pick(50),
    p95: pick(95),
    p99: pick(99),
    max: Math.round(s[s.length - 1]!),
  };
}

interface RiderActor {
  id: string;
  token: string;
  capacity: number;
  lat: number;
  lng: number;
  targetLat: number;
  targetLng: number;
  activeOrders: Array<{
    orderId: string;
    pickedUp: boolean;
    pickupAt: number;
    deliverAt: number;
    assignedAt: number;
    readyAt: number;
  }>;
}

interface OrderState {
  id: string;
  total: number;
  readyAt: number;
  offeredAt?: number;
  assignedAt?: number;
  deliveredAt?: number;
  status: 'CREATED' | 'PAID' | 'ACCEPTED' | 'READY' | 'ASSIGNED' | 'PICKED_UP' | 'DELIVERED' | 'FAILED';
}

interface SimErrorEvent {
  timestamp: string;
  reqId: string;
  serverRequestId: string | null;
  method: string;
  path: string;
  statusCode: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  causeCode: string | null;
  causeMessage: string | null;
  classification:
    | 'EXPECTED_CONFLICT'
    | 'UNEXPECTED_CLIENT_ERROR'
    | 'SERVER_ERROR'
    | 'NETWORK_ERROR'
    | 'UNCLASSIFIED';
  attempts: number;
  retried: boolean;
  eventuallySucceeded: boolean;
}

const EXPECTED_CONFLICT_CODES = new Set([
  'BATCH_INCOMPATIBLE',
  'OFFER_EXPIRED',
  'OFFER_ALREADY_HANDLED',
  'ORDER_ALREADY_ASSIGNED',
]);

function extractCause(err: unknown): { code: string | null; message: string | null } {
  if (!err || typeof err !== 'object') return { code: null, message: String(err) };
  const e = err as { code?: unknown; message?: unknown; cause?: { code?: unknown; message?: unknown } };
  return {
    code: typeof e.cause?.code === 'string' ? e.cause.code : typeof e.code === 'string' ? e.code : null,
    message:
      typeof e.cause?.message === 'string'
        ? e.cause.message
        : typeof e.message === 'string'
          ? e.message
          : null,
  };
}

/**
 * Production-grade Tomato Live simulator (G2 & Official Eval Stress Scenarios).
 * Communicates EXCLUSIVELY over real HTTP APIs (never injects orders/payments/assignments into DB).
 */
async function main() {
  const args = parseArgs();
  const rng = createRng(args.seed);
  const isLocal = !args.baseUrl;
  const runId = `run_${Date.now()}_${randomBytes(4).toString('hex')}`;

  let localApp: Awaited<ReturnType<typeof buildApp>> | null = null;
  let localWorker: RunningWorker | null = null;
  let baseUrl = (args.baseUrl ?? '').replace(/\/$/, '');

  if (isLocal) {
    resetEnvCacheForTests();
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.LOG_LEVEL = 'error';
    loadEnv();

    if (args.cleanLocalDb) {
      await getPool().query(`
        TRUNCATE TABLE
          order_events, payment_events, idempotency_keys, dispatch_offers,
          assignments, orders, batches, riders, restaurants, users
        CASCADE
      `);
      await getPool().query(
        `DELETE FROM pgboss.job WHERE name IN ('dispatch.order', 'dispatch.offer-expire', 'dispatch.wake-nearby')`,
      );
      await getRedis().del(RedisKeys.ridersGeo, RedisKeys.ridersHeartbeat);
    }

    localApp = await buildApp();
    await localApp.listen({ port: 0, host: '127.0.0.1' });
    const addr = localApp.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    localWorker = await startDispatchWorker();
  }

  console.log(
    `[sim] scenario=${args.scenario} riders=${args.riders} orders=${args.orders} cap=${args.capacity} submitWindow=${args.submitWindowSec}s baseUrl=${baseUrl}`,
  );

  // Metrics buckets (monotonic performance.now() durations for client-observed latencies)
  const latOrderCreate: number[] = [];
  const latPing: number[] = [];
  const latWebhook: number[] = [];
  const latReadyHttp: number[] = [];
  const latOfferAccept: number[] = [];
  const latReadyToOffer: number[] = [];
  const latReadyToAssign: number[] = [];
  const latFullDelivery: number[] = [];
  const errorEvents: SimErrorEvent[] = [];
  let reqSeq = 0;
  let totalRetries = 0;
  let retriesSucceeded = 0;
  let reconciliationChecks = 0;
  let reconciliationRecovered = 0;
  let pingCount = 0;
  let sseEventsReceived = 0;
  let sseConnectedCount = 0;

  async function timedFetch(
    url: string,
    init: RequestInit,
    bucket?: number[],
    opts?: { idempotent?: boolean; maxRetries?: number },
  ): Promise<Response | null> {
    const idempotent = opts?.idempotent ?? false;
    const maxRetries = idempotent ? (opts?.maxRetries ?? 2) : 0;
    let maxAttempts = 1 + maxRetries;
    const method = (init.method ?? 'GET').toUpperCase();
    const urlPath = url.replace(baseUrl, '');
    const reqId = `sim-${runId}-${++reqSeq}`;
    let attempt = 0;

    while (attempt < maxAttempts) {
      attempt += 1;
      const t0 = performance.now();
      const headers = new Headers(init.headers ?? {});
      headers.set('x-request-id', reqId);

      try {
        const res = await fetch(url, { ...init, headers });
        const elapsed = performance.now() - t0;

        if (res.ok) {
          if (bucket) bucket.push(elapsed);
          if (attempt > 1) retriesSucceeded += 1;
          return res;
        }

        // Non-2xx response: inspect error envelope for exact classification
        const cloneText = await res.clone().text().catch(() => '');
        let errorCode: string | null = null;
        let errorMessage: string | null = null;
        try {
          const parsed = JSON.parse(cloneText) as { error?: { code?: string; message?: string } };
          errorCode = parsed?.error?.code ?? null;
          errorMessage = parsed?.error?.message ?? null;
        } catch {
          errorMessage = cloneText ? cloneText.slice(0, 200) : res.statusText || null;
        }

        const isExpectedConflict =
          res.status === 409 && errorCode !== null && EXPECTED_CONFLICT_CODES.has(errorCode);
        const isTransientServer = res.status === 502 || res.status === 503 || res.status === 504;

        if (isTransientServer && attempt < maxAttempts) {
          totalRetries += 1;
          const backoffMs = Math.round(150 * 2 ** (attempt - 1) + rng() * 120);
          await sleep(backoffMs);
          continue;
        }

        if (bucket && isExpectedConflict) bucket.push(elapsed);
        errorEvents.push({
          timestamp: new Date().toISOString(),
          reqId,
          serverRequestId: res.headers.get('x-request-id'),
          method,
          path: urlPath,
          statusCode: res.status,
          errorCode,
          errorMessage,
          causeCode: null,
          causeMessage: null,
          classification: isExpectedConflict
            ? 'EXPECTED_CONFLICT'
            : res.status >= 500
              ? 'SERVER_ERROR'
              : res.status >= 400
                ? 'UNEXPECTED_CLIENT_ERROR'
                : 'UNCLASSIFIED',
          attempts: attempt,
          retried: attempt > 1,
          eventuallySucceeded: false,
        });
        return res;
      } catch (err) {
        const cause = extractCause(err);
        // Safe to retry TCP connect timeouts because the HTTP request never reached the server.
        // Update maxAttempts directly so the while loop NEVER exits silently without logging.
        if (cause.code === 'UND_ERR_CONNECT_TIMEOUT') {
          maxAttempts = Math.max(maxAttempts, 3);
        }
        if (attempt < maxAttempts) {
          totalRetries += 1;
          const backoffMs = Math.round(150 * 2 ** (attempt - 1) + rng() * 120);
          await sleep(backoffMs);
          continue;
        }
        errorEvents.push({
          timestamp: new Date().toISOString(),
          reqId,
          serverRequestId: null,
          method,
          path: urlPath,
          statusCode: null,
          errorCode: null,
          errorMessage: err instanceof Error ? err.message : String(err),
          causeCode: cause.code,
          causeMessage: cause.message,
          classification: 'NETWORK_ERROR',
          attempts: attempt,
          retried: attempt > 1,
          eventuallySucceeded: false,
        });
        return null;
      }
    }
    return null;
  }

  // Read authoritative server state after an ambiguous mutation response (never blindly retry non-idempotent transitions).
  async function readOrderStatus(orderId: string, token: string): Promise<string | null> {
    reconciliationChecks += 1;
    const res = await timedFetch(
      `${baseUrl}/api/orders/${orderId}`,
      { method: 'GET', headers: { authorization: `Bearer ${token}` } },
      undefined,
      { idempotent: true, maxRetries: 2 },
    );
    if (!res?.ok) return null;
    try {
      const body = (await res.json()) as { status?: string };
      return typeof body.status === 'string' ? body.status : null;
    } catch {
      return null;
    }
  }

  // 1. Provision actors via official evaluator hook
  const center = { lat: 28.6139, lng: 77.209 };
  const actorsRes = await fetch(`${baseUrl}/api/eval/actors`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      riders: args.riders,
      restaurants: args.restaurants,
      customers: args.orders,
      near: center,
      rider_capacity: args.capacity,
    }),
  });
  if (!actorsRes.ok) {
    throw new Error(`POST /api/eval/actors failed: HTTP ${actorsRes.status} ${await actorsRes.text()}`);
  }
  const provisioned = (await actorsRes.json()) as {
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  };

  const riders: RiderActor[] = provisioned.riders.map((r) => {
    const lat = center.lat + (rng() - 0.5) * 0.025;
    const lng = center.lng + (rng() - 0.5) * 0.025;
    return {
      ...r,
      lat,
      lng,
      targetLat: lat,
      targetLng: lng,
      activeOrders: [],
    };
  });

  const orderStates = new Map<string, OrderState>();
  let simRunning = true;

  // 2. Start continuous rider GPS movement pings (every pingIntervalSec)
  async function pingRider(r: RiderActor) {
    // Move slightly toward target (or jitter around city center)
    r.lat += (r.targetLat - r.lat) * 0.25 + (rng() - 0.5) * 0.0004;
    r.lng += (r.targetLng - r.lng) * 0.25 + (rng() - 0.5) * 0.0004;
    const res = await timedFetch(
      `${baseUrl}/api/riders/${r.id}/location`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${r.token}`,
        },
        body: JSON.stringify({ lat: Number(r.lat.toFixed(6)), lng: Number(r.lng.toFixed(6)) }),
      },
      latPing,
      { idempotent: true, maxRetries: 2 },
    );
    if (res?.ok) pingCount += 1;
  }

  // Initial staggered online ping so 100 riders establish heartbeats smoothly without a 100-way cliff.
  await Promise.all(
    riders.map(async (r, idx) => {
      await sleep((idx * Math.min(2000, args.pingIntervalSec * 1000)) / Math.max(1, riders.length));
      await pingRider(r);
    }),
  );

  // Each rider runs its own staggered 5-second GPS loop (steady 20 pings/sec instead of a 100-req spike).
  const pingLoop = Promise.all(
    riders.map(async (r, idx) => {
      const initialOffset = (idx * args.pingIntervalSec * 1000) / Math.max(1, riders.length);
      await sleep(initialOffset);
      while (simRunning) {
        await pingRider(r);
        await sleep(args.pingIntervalSec * 1000);
      }
    }),
  );

  // 3. Per-rider offer polling, acceptance, pickup & delivery loop (staggered to avoid 333 req/s polling storm).
  const riderLoop = Promise.all(
    riders.map(async (r, idx) => {
      await sleep((idx * args.offerPollMs) / Math.max(1, riders.length));
      while (simRunning) {
        // Process active deliveries first to free capacity slots!
        const now = Date.now();
        for (const active of [...r.activeOrders]) {
          if (!active.pickedUp && now >= active.pickupAt) {
            const pRes = await timedFetch(`${baseUrl}/api/orders/${active.orderId}/status`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${r.token}`,
              },
              body: JSON.stringify({ status: 'PICKED_UP' }),
            });
            if (pRes?.ok) {
              active.pickedUp = true;
              const st = orderStates.get(active.orderId);
              if (st) st.status = 'PICKED_UP';
            }
          } else if (active.pickedUp && now >= active.deliverAt) {
            const dRes = await timedFetch(`${baseUrl}/api/orders/${active.orderId}/status`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${r.token}`,
              },
              body: JSON.stringify({ status: 'DELIVERED' }),
            });
            if (dRes?.ok) {
              const st = orderStates.get(active.orderId);
              if (st) {
                st.deliveredAt = performance.now();
                st.status = 'DELIVERED';
                latFullDelivery.push(st.deliveredAt - st.readyAt);
              }
              r.activeOrders = r.activeOrders.filter((x) => x.orderId !== active.orderId);
            }
          }
        }

        if (r.activeOrders.length < r.capacity) {
          const offersRes = await timedFetch(
            `${baseUrl}/api/riders/${r.id}/offers`,
            {
              headers: { authorization: `Bearer ${r.token}` },
            },
            undefined,
            { idempotent: true, maxRetries: 2 },
          );
          if (offersRes?.ok) {
            const body = (await offersRes.json()) as {
              offers: Array<{ offer_id: string; order_id: string }>;
            };

            for (const offer of body.offers) {
              const st = orderStates.get(offer.order_id);
              const nowOfferMono = performance.now();
              if (st && !st.offeredAt) {
                st.offeredAt = nowOfferMono;
                latReadyToOffer.push(nowOfferMono - st.readyAt);
              }

              // Never blindly retry accept — 409 conflicts are handled atomically server-side
              const accRes = await timedFetch(
                `${baseUrl}/api/riders/${r.id}/offers/${offer.offer_id}/accept`,
                {
                  method: 'POST',
                  headers: { authorization: `Bearer ${r.token}` },
                },
                latOfferAccept,
              );
              if (accRes?.ok) {
                const assignedMono = performance.now();
                const assignedWall = Date.now();
                if (st) {
                  st.assignedAt = assignedMono;
                  st.status = 'ASSIGNED';
                  latReadyToAssign.push(assignedMono - st.readyAt);
                }
                r.targetLat = center.lat + (rng() - 0.5) * 0.02;
                r.targetLng = center.lng + (rng() - 0.5) * 0.02;
                const pickupDelayMs = Math.max(800, Math.round(args.deliverySimSec * 300));
                const deliverDelayMs = Math.max(1500, Math.round(args.deliverySimSec * 1000));
                r.activeOrders.push({
                  orderId: offer.order_id,
                  pickedUp: false,
                  pickupAt: assignedWall + pickupDelayMs,
                  deliverAt: assignedWall + deliverDelayMs,
                  assignedAt: assignedWall,
                  readyAt: st?.readyAt ?? assignedMono,
                });
              }
            }
          }
        }

        await sleep(args.offerPollMs);
      }
    }),
  );

  // 4. Submit orders over submitWindowSec with real HMAC payments + ACCEPTED + READY
  const simStart = Date.now();
  const submitIntervalMs = (args.submitWindowSec * 1000) / Math.max(1, args.orders);
  const sseControllers: AbortController[] = [];

  let submitted = 0;
  for (let i = 0; i < args.orders; i++) {
    const cust = provisioned.customers[i]!;
    const rest = provisioned.restaurants[Math.floor(rng() * provisioned.restaurants.length)]!;
    const total = Math.round((150 + rng() * 600) * 100) / 100;

    // Schedule each order smoothly across submitWindowSec
    const targetTime = simStart + i * submitIntervalMs;
    const waitMs = targetTime - Date.now();
    if (waitMs > 0) await sleep(waitMs);

    void (async () => {
      const createRes = await timedFetch(
        `${baseUrl}/api/orders`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${cust.token}`,
            'idempotency-key': `sim-${runId}-${i}`,
          },
          body: JSON.stringify({
            restaurant_id: rest.id,
            total,
            delivery: {
              lat: Number((center.lat + (rng() - 0.5) * 0.025).toFixed(6)),
              lng: Number((center.lng + (rng() - 0.5) * 0.025).toFixed(6)),
            },
          }),
        },
        latOrderCreate,
        { idempotent: true, maxRetries: 2 },
      );
      if (!createRes?.ok) return;
      const ord = (await createRes.json()) as { id: string; total: number };
      const st: OrderState = { id: ord.id, total: ord.total, readyAt: 0, status: 'CREATED' };
      orderStates.set(ord.id, st);

      // Attach SSE tracking listener for 10 sampled orders
      if (i % Math.max(1, Math.floor(args.orders / 10)) === 0 && sseControllers.length < 10) {
        const ctrl = new AbortController();
        sseControllers.push(ctrl);
        void fetch(`${baseUrl}/api/orders/${ord.id}/track`, {
          headers: { authorization: `Bearer ${cust.token}`, accept: 'text/event-stream' },
          signal: ctrl.signal,
        })
          .then(async (res) => {
            if (!res.ok || !res.body) return;
            sseConnectedCount += 1;
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              const chunk = decoder.decode(value, { stream: true });
              sseEventsReceived += chunk.split('\n\n').filter((f) => f.includes('data:')).length;
            }
          })
          .catch(() => {});
      }

      // Signed mock payment webhook (idempotent via unique event id)
      const whRaw = JSON.stringify({
        id: `evt_sim_${runId}_${i}`,
        type: 'payment.succeeded',
        data: { order_id: ord.id, amount: ord.total },
      });
      const signed = signWebhookPayload(args.webhookSecret, whRaw);
      const whRes = await timedFetch(
        `${baseUrl}/api/payments/webhook`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-signature': signed.header },
          body: whRaw,
        },
        latWebhook,
        { idempotent: true, maxRetries: 2 },
      );
      if (!whRes?.ok) {
        st.status = 'FAILED';
        return;
      }
      st.status = 'PAID';

      // Restaurant accepts (reconcile authoritative state on ambiguous response; never blindly retry)
      let accRes = await timedFetch(`${baseUrl}/api/orders/${ord.id}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
        body: JSON.stringify({ status: 'ACCEPTED' }),
      });
      if (!accRes?.ok) {
        const authStatus = await readOrderStatus(ord.id, rest.token);
        if (authStatus === 'PLACED') {
          accRes = await timedFetch(`${baseUrl}/api/orders/${ord.id}/status`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
            body: JSON.stringify({ status: 'ACCEPTED' }),
          });
          if (accRes?.ok) reconciliationRecovered += 1;
        } else if (authStatus === 'ACCEPTED') {
          reconciliationRecovered += 1;
          st.status = 'ACCEPTED';
        } else if (authStatus === 'READY' || authStatus === 'PICKED_UP' || authStatus === 'DELIVERED') {
          reconciliationRecovered += 1;
          st.status = authStatus;
          return;
        } else {
          st.status = 'FAILED';
          return;
        }
        if (!accRes?.ok && st.status !== 'ACCEPTED') {
          st.status = 'FAILED';
          return;
        }
      }
      st.status = 'ACCEPTED';

      // Restaurant marks READY (reconcile authoritative state on ambiguous response; never blindly retry)
      st.readyAt = performance.now();
      let readyRes = await timedFetch(
        `${baseUrl}/api/orders/${ord.id}/status`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
          body: JSON.stringify({ status: 'READY' }),
        },
        latReadyHttp,
      );
      if (!readyRes?.ok) {
        const authStatus = await readOrderStatus(ord.id, rest.token);
        if (authStatus === 'ACCEPTED') {
          readyRes = await timedFetch(
            `${baseUrl}/api/orders/${ord.id}/status`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
              body: JSON.stringify({ status: 'READY' }),
            },
            latReadyHttp,
          );
          if (readyRes?.ok) reconciliationRecovered += 1;
        } else if (authStatus === 'READY' || authStatus === 'PICKED_UP' || authStatus === 'DELIVERED') {
          reconciliationRecovered += 1;
          st.status = authStatus;
          return;
        } else {
          st.status = 'FAILED';
          return;
        }
        if (!readyRes?.ok) {
          st.status = 'FAILED';
          return;
        }
      }
      st.status = 'READY';
    })();

    submitted += 1;
  }

  const submitElapsedSec = (Date.now() - simStart) / 1000;

  // 5. Drain until all orders reach DELIVERED/FAILED or maxDrainSec expires
  const drainDeadline = Date.now() + args.maxDrainSec * 1000;
  while (Date.now() < drainDeadline) {
    const done = Array.from(orderStates.values()).filter(
      (o) => o.status === 'DELIVERED' || o.status === 'FAILED',
    ).length;
    if (submitted === args.orders && orderStates.size === args.orders && done >= args.orders) {
      break;
    }
    await sleep(500);
  }

  const totalElapsedSec = (Date.now() - simStart) / 1000;
  simRunning = false;
  for (const c of sseControllers) c.abort();
  await Promise.allSettled([pingLoop, riderLoop]);

  const all = Array.from(orderStates.values());
  const delivered = all.filter((o) => o.status === 'DELIVERED').length;
  const failed = all.filter((o) => o.status === 'FAILED').length;
  const pendingOrInProgress = all.length - delivered - failed;

  const invariants = isLocal ? await checkDispatchInvariants() : null;

  const expectedBusinessConflicts = errorEvents.filter((e) => e.classification === 'EXPECTED_CONFLICT').length;
  const unexpectedClientErrors = errorEvents.filter((e) => e.classification === 'UNEXPECTED_CLIENT_ERROR').length;
  const serverErrors = errorEvents.filter((e) => e.classification === 'SERVER_ERROR').length;
  const networkErrors = errorEvents.filter((e) => e.classification === 'NETWORK_ERROR').length;
  const unclassifiedErrors = errorEvents.filter((e) => e.classification === 'UNCLASSIFIED').length;
  const orderIds = Array.from(orderStates.keys());

  let dbReadyToOffer: ReturnType<typeof stats> | null = null;
  if (isLocal && orderIds.length > 0) {
    const res = await getPool().query<{ ms: number }>(
      `
      SELECT GREATEST(0, EXTRACT(EPOCH FROM (MIN(d.offered_at) - o.ready_at)) * 1000)::float AS ms
      FROM orders o
      JOIN dispatch_offers d ON d.order_id = o.id
      WHERE o.ready_at IS NOT NULL AND o.id = ANY($1::uuid[])
      GROUP BY o.id, o.ready_at
      `,
      [orderIds],
    );
    dbReadyToOffer = stats(res.rows.map((r) => Number(r.ms)));
  }

  const reportsDir = path.resolve(process.cwd(), 'reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  const idsFileName = `sim-${runId}-ids.json`;
  fs.writeFileSync(
    path.join(reportsDir, idsFileName),
    JSON.stringify(
      {
        runId,
        riderIds: provisioned.riders.map((r) => r.id),
        restaurantIds: provisioned.restaurants.map((r) => r.id),
        customerIds: provisioned.customers.map((c) => c.id),
        orderIds,
      },
      null,
      2,
    ),
    'utf8',
  );

  const report = {
    runId,
    idsManifest: `reports/${idsFileName}`,
    scenario: args.scenario,
    clockSource: {
      clientLatencies: 'performance.now() (monotonic)',
      dbLatencies: 'PostgreSQL offered_at - ready_at scoped to run orderIds',
    },
    config: {
      riders: args.riders,
      orders: args.orders,
      restaurants: args.restaurants,
      riderCapacity: args.capacity,
      submitWindowSec: args.submitWindowSec,
      deliverySimSec: args.deliverySimSec,
      pingIntervalSec: args.pingIntervalSec,
      seed: args.seed,
      target: isLocal ? 'local_ephemeral_http' : baseUrl,
    },
    timing: {
      orderSubmissionElapsedSec: Number(submitElapsedSec.toFixed(2)),
      totalSimulationElapsedSec: Number(totalElapsedSec.toFixed(2)),
      orderCreationThroughputPerSec: Number((args.orders / Math.max(0.1, submitElapsedSec)).toFixed(2)),
      locationPingThroughputPerSec: Number((pingCount / Math.max(0.1, totalElapsedSec)).toFixed(2)),
      totalLocationPings: pingCount,
    },
    outcomes: {
      ordersCreated: orderStates.size,
      ordersDelivered: delivered,
      ordersPendingOrInProgress: pendingOrInProgress,
      ordersFailed: failed,
      httpErrors: errorEvents.length,
      expectedBusinessConflicts,
      unexpectedClientErrors,
      serverErrors,
      networkErrors,
      unclassifiedErrors,
      totalRetries,
      retriesSucceeded,
      reconciliationChecks,
      reconciliationRecovered,
      sseSampleStreamsConnected: sseConnectedCount,
      sseEventsReceived,
    },
    latencyMs: {
      orderCreate: stats(latOrderCreate),
      locationPing: stats(latPing),
      paymentWebhook: stats(latWebhook),
      readyHttp: stats(latReadyHttp),
      dbReadyToFirstOffer: dbReadyToOffer,
      riderObservedReadyToOffer: stats(latReadyToOffer),
      offerAccept: stats(latOfferAccept),
      readyToAssignment: stats(latReadyToAssign),
      fullDeliveryFromReady: stats(latFullDelivery),
    },
    errors: errorEvents,
    invariants,
    timestamp: new Date().toISOString(),
  };

  const filePath = path.join(reportsDir, `sim-${args.scenario}-${Date.now()}.json`);
  fs.writeFileSync(filePath, JSON.stringify(report, null, 2), 'utf8');

  console.log(JSON.stringify(report, null, 2));
  console.log(`[sim] Report saved to reports/${path.basename(filePath)}`);
  console.log(`[sim] Exact IDs manifest saved to reports/${idsFileName}`);

  if (localWorker) await localWorker.stop();
  if (localApp) await localApp.close();
  await closeRedis();
  await closeDb();

  if (
    invariants &&
    (invariants.doubleAssignments > 0 ||
      invariants.capacityViolations > 0 ||
      invariants.duplicatePendingOffers > 0 ||
      invariants.reservedCounterDrifts > 0 ||
      invariants.activeCounterDrifts > 0)
  ) {
    process.exit(1);
  }
}

main().catch(async (err) => {
  console.error(err);
  await closeRedis().catch(() => {});
  await closeDb().catch(() => {});
  process.exit(1);
});
