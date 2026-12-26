import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { loadEnv, resetEnvCacheForTests } from '../src/config/env.js';
import { closeDb, getPool } from '../src/infra/db.js';
import { closeRedis, getRedis, RedisKeys } from '../src/infra/redis.js';
import { checkExtendedDispatchInvariants } from '../src/modules/dispatch/service.js';
import { signWebhookPayload } from '../src/modules/payments/signature.js';
import { assertDisposableEnvironment } from './_guard.js';

/**
 * Separate-process Linux HTTP lifecycle profiler & endurance benchmark.
 *
 * Unlike scripts/bench-http-50k.ts (which embeds API + worker + generator in one
 * Node.js process), this harness ONLY acts as the external HTTP load generator
 * against separately running API and worker OS processes via --base-url=.
 *
 * Every order executes real individual HTTP calls through ALL 8 lifecycle stages:
 *   POST /api/orders -> signed POST /api/payments/webhook -> ACCEPTED -> READY
 *   -> async pg-boss dispatch -> GET /api/riders/:id/offers -> accept
 *   -> PICKED_UP -> DELIVERED
 * Plus real 5-second rider GPS pings and optional concurrent SSE tracking streams.
 */

function arg(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

const BASE_URLS = arg('base-url', 'http://127.0.0.1:3000')
  .split(',')
  .map((s) => s.trim().replace(/\/$/, ''))
  .filter(Boolean);
const BASE_URL = BASE_URLS[0]!;
let rrIdx = 0;
const pickBase = () => BASE_URLS[(rrIdx++) % BASE_URLS.length]!;
const DB_URL = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL ?? '';
const REDIS_URL = process.env.REDIS_URL ?? process.env.TEST_REDIS_URL ?? '';
const ORDERS = Number(arg('orders', '1000'));
const TARGET_RPS = Number(arg('rate', '50'));
const RIDERS = Number(arg('riders', '200'));
const RESTAURANTS = Number(arg('restaurants', '50'));
const CUSTOMERS = Number(arg('customers', '200'));
const CAPACITY = Number(arg('capacity', '4'));
const DELIVERY_HOLD_MS = Number(arg('delivery-hold-ms', '0'));
const POLL_MS = Number(arg('poll-ms', '120'));
const PING_INTERVAL_MS = Number(arg('ping-interval-ms', '5000'));
const DRAIN_TIMEOUT_SEC = Number(arg('drain-timeout-sec', '180'));
const CLEAN_DB = arg('clean', 'true') === 'true';
const WITH_SSE = arg('with-sse', 'false') === 'true';
const SSE_MAX = Number(arg('sse-max', '200'));
const LABEL = arg('label', `linux-${TARGET_RPS}rps-${ORDERS}`);
const OUT_FILE = arg('out', `reports/scale-${LABEL}.json`);
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Bounded reservoir sampler for constant-memory percentile estimation on 50k+ runs. */
class Reservoir {
  private readonly samples: number[] = [];
  public count = 0;
  private maxVal = 0;
  constructor(private readonly cap = 10_000) {}
  add(v: number) {
    this.count += 1;
    if (v > this.maxVal) this.maxVal = v;
    if (this.samples.length < this.cap) {
      this.samples.push(v);
    } else {
      const idx = Math.floor(Math.random() * this.count);
      if (idx < this.cap) this.samples[idx] = v;
    }
  }
  stats() {
    if (!this.samples.length) return { count: 0, p50: 0, p95: 0, p99: 0, max: 0 };
    const s = [...this.samples].sort((a, b) => a - b);
    const pick = (p: number) =>
      Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! * 10) / 10;
    return {
      count: this.count,
      p50: pick(50),
      p95: pick(95),
      p99: pick(99),
      max: Math.round(this.maxVal * 10) / 10,
    };
  }
}

/** Incremental SSE frame parser that handles arbitrary chunk fragmentation safely. */
function parseSseFrames(
  state: { buf: string },
  chunk: string,
): Array<{ id?: string; event: string; data: string }> {
  state.buf += chunk;
  const out: Array<{ id?: string; event: string; data: string }> = [];
  let idx: number;
  while ((idx = state.buf.indexOf('\n\n')) !== -1) {
    const raw = state.buf.slice(0, idx);
    state.buf = state.buf.slice(idx + 2);
    let event = 'message';
    let id: string | undefined;
    const dataLines: string[] = [];
    for (const line of raw.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) out.push({ id, event, data: dataLines.join('\n') });
  }
  return out;
}

interface HttpErrCounts {
  network: number;
  s409: number;
  s429: number;
  s4xx: number;
  s5xx: number;
}

function recordStatus(errCounts: HttpErrCounts, status: number | null) {
  if (status === null) errCounts.network += 1;
  else if (status === 409) errCounts.s409 += 1;
  else if (status === 429) errCounts.s429 += 1;
  else if (status >= 500) errCounts.s5xx += 1;
  else if (status >= 400) errCounts.s4xx += 1;
}

async function provisionInBatches(center: { lat: number; lng: number }) {
  const riders: Array<{ id: string; token: string }> = [];
  const restaurants: Array<{ id: string; token: string }> = [];
  const customers: Array<{ id: string; token: string }> = [];

  for (let done = 0; done < RIDERS; done += 500) {
    const n = Math.min(500, RIDERS - done);
    const resp = await fetch(`${BASE_URL}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ riders: n, restaurants: 0, customers: 0, near: center, rider_capacity: CAPACITY }),
    });
    if (!resp.ok) throw new Error(`provision riders failed: HTTP ${resp.status} ${await resp.text()}`);
    const body = (await resp.json()) as { riders: Array<{ id: string; token: string }> };
    riders.push(...body.riders);
  }
  for (let done = 0; done < RESTAURANTS; done += 100) {
    const n = Math.min(100, RESTAURANTS - done);
    const resp = await fetch(`${BASE_URL}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ riders: 0, restaurants: n, customers: 0, near: center, rider_capacity: CAPACITY }),
    });
    if (!resp.ok) throw new Error(`provision restaurants failed: HTTP ${resp.status} ${await resp.text()}`);
    const body = (await resp.json()) as { restaurants: Array<{ id: string; token: string }> };
    restaurants.push(...body.restaurants);
  }
  for (let done = 0; done < CUSTOMERS; done += 500) {
    const n = Math.min(500, CUSTOMERS - done);
    const resp = await fetch(`${BASE_URL}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ riders: 0, restaurants: 0, customers: n, near: center, rider_capacity: CAPACITY }),
    });
    if (!resp.ok) throw new Error(`provision customers failed: HTTP ${resp.status} ${await resp.text()}`);
    const body = (await resp.json()) as { customers: Array<{ id: string; token: string }> };
    customers.push(...body.customers);
  }
  return { riders, restaurants, customers };
}

async function main() {
  if (!DB_URL || !REDIS_URL) {
    throw new Error('DATABASE_URL and REDIS_URL must be set for queue profiling and 17-check SQL audit');
  }
  if (CLEAN_DB) {
    assertDisposableEnvironment({ databaseUrl: DB_URL, redisUrl: REDIS_URL, scriptName: 'bench-scale-linux' });
  }
  resetEnvCacheForTests();
  process.env.DATABASE_URL = DB_URL;
  process.env.DATABASE_DIRECT_URL = DB_URL;
  process.env.REDIS_URL = REDIS_URL;
  process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'linux-scale-bench-secret-min-32-chars!!';
  process.env.LOG_LEVEL = 'error';
  loadEnv();

  const pool = getPool();
  const redis = getRedis();

  // Verify target server is alive before resetting disposable state.
  const readyResp = await fetch(`${BASE_URL}/ready`);
  if (!readyResp.ok) {
    throw new Error(`Target ${BASE_URL}/ready returned HTTP ${readyResp.status}`);
  }
  const readyBody = await readyResp.json();

  if (CLEAN_DB) {
    // Preserve workerHeartbeat so /ready stays true across consecutive stages.
    const savedBeat = await redis.get(RedisKeys.workerHeartbeat);
    await redis.flushdb();
    if (savedBeat) {
      await redis.set(RedisKeys.workerHeartbeat, savedBeat, 'EX', 30);
    }
    await pool.query(`
      TRUNCATE TABLE refund_events, refunds, complaint_evidence, support_messages, support_conversations,
        incident_events, incidents, notifications, order_reviews, favourite_restaurants, customer_addresses,
        menu_items, rider_sessions, payment_events, idempotency_keys, order_events, assignments,
        dispatch_offers, orders, batches, riders, restaurants, users CASCADE;
    `);
    await pool.query(`DELETE FROM pgboss.job WHERE name IN ('dispatch.order', 'dispatch.offer-expire', 'dispatch.wake-nearby', 'dispatch.dlq')`);
    await redis.del(RedisKeys.ridersGeo, RedisKeys.ridersHeartbeat);
  }

  const center = { lat: 12.9716, lng: 77.5946 };
  const actors = await provisionInBatches(center);

  // Seed all riders online immediately (spread within ~2 km so radii match tightly).
  const seedConc = Math.min(100, actors.riders.length);
  for (let i = 0; i < actors.riders.length; i += seedConc) {
    await Promise.all(
      actors.riders.slice(i, i + seedConc).map((r, j) => {
        const idx = i + j;
        return fetch(`${BASE_URL}/api/riders/${r.id}/location`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
          body: JSON.stringify({
            lat: center.lat + ((idx % 20) - 10) * 0.0008,
            lng: center.lng + (Math.floor(idx / 20) - 5) * 0.0008,
          }),
        });
      }),
    );
  }

  const latCreate = new Reservoir();
  const latWebhook = new Reservoir();
  const latAcceptOrd = new Reservoir();
  const latReady = new Reservoir();
  const latOfferPoll = new Reservoir();
  const latAcceptOffer = new Reservoir();
  const latPickup = new Reservoir();
  const latDeliver = new Reservoir();
  const latPing = new Reservoir();
  const latTrackTicket = new Reservoir();
  const latGpsToSse = new Reservoir();

  const errCreate: HttpErrCounts = { network: 0, s409: 0, s429: 0, s4xx: 0, s5xx: 0 };
  const errWebhook: HttpErrCounts = { network: 0, s409: 0, s429: 0, s4xx: 0, s5xx: 0 };
  const errAcceptOrd: HttpErrCounts = { network: 0, s409: 0, s429: 0, s4xx: 0, s5xx: 0 };
  const errReady: HttpErrCounts = { network: 0, s409: 0, s429: 0, s4xx: 0, s5xx: 0 };
  const errOfferPoll: HttpErrCounts = { network: 0, s409: 0, s429: 0, s4xx: 0, s5xx: 0 };
  const errAcceptOffer: HttpErrCounts = { network: 0, s409: 0, s429: 0, s4xx: 0, s5xx: 0 };
  const errPickup: HttpErrCounts = { network: 0, s409: 0, s429: 0, s4xx: 0, s5xx: 0 };
  const errDeliver: HttpErrCounts = { network: 0, s409: 0, s429: 0, s4xx: 0, s5xx: 0 };
  const errPing: HttpErrCounts = { network: 0, s409: 0, s429: 0, s4xx: 0, s5xx: 0 };

  let running = true;
  let created = 0;
  let readyOk = 0;
  let acceptedOffers = 0;
  let delivered = 0;
  let pingsOk = 0;
  let peakQueueCreated = 0;
  let peakQueueActive = 0;
  let peakPgActive = 0;
  let peakPgIdleInTx = 0;
  let peakPgTotal = 0;
  let peakGenRssMb = 0;

  // SSE tracking metrics
  let sseOpened = 0;
  let sseActive = 0;
  let ssePeak = 0;
  let sseDone = 0;
  let sseEvents = 0;
  let sseCrossOrderLeaks = 0;
  let sseErrors = 0;
  const sseControllers: AbortController[] = [];
  const sseTasks: Promise<void>[] = [];
  const riderLastPingAt = new Map<string, number>();

  const queueSnapshots: Array<{
    t_sec: number;
    created_orders: number;
    delivered_orders: number;
    q_created: number;
    q_active: number;
    q_retry: number;
    pg_active: number;
    pg_idle_tx: number;
    pg_total: number;
    waits?: string;
  }> = [];

  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();
  const tStart = performance.now();

  const sampleTelemetry = async () => {
    const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
    if (rssMb > peakGenRssMb) peakGenRssMb = rssMb;
    try {
      const qRows = (
        await pool.query(
          `SELECT state, COUNT(*)::int AS cnt FROM pgboss.job WHERE name = 'dispatch.order' GROUP BY state`,
        )
      ).rows as Array<{ state: string; cnt: number }>;
      const qMap = new Map(qRows.map((r) => [r.state, r.cnt]));
      const qCreated = qMap.get('created') ?? 0;
      const qActive = qMap.get('active') ?? 0;
      const qRetry = qMap.get('retry') ?? 0;
      if (qCreated > peakQueueCreated) peakQueueCreated = qCreated;
      if (qActive > peakQueueActive) peakQueueActive = qActive;

      const pgRows = (
        await pool.query(`
          SELECT
            COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE state = 'active')::int AS active,
            COUNT(*) FILTER (WHERE state = 'idle in transaction')::int AS idle_tx
          FROM pg_stat_activity
          WHERE datname = current_database()
        `)
      ).rows[0] as { total: number; active: number; idle_tx: number };
      const waitRows = (
        await pool.query(`
          SELECT COALESCE(wait_event_type || ':' || wait_event, 'CPU') AS ev, COUNT(*)::int AS cnt
          FROM pg_stat_activity
          WHERE datname = current_database() AND state IN ('active', 'idle in transaction')
          GROUP BY 1 ORDER BY 2 DESC LIMIT 5
        `)
      ).rows as Array<{ ev: string; cnt: number }>;
      if (pgRows.active > peakPgActive) peakPgActive = pgRows.active;
      if (pgRows.idle_tx > peakPgIdleInTx) peakPgIdleInTx = pgRows.idle_tx;
      if (pgRows.total > peakPgTotal) peakPgTotal = pgRows.total;

      queueSnapshots.push({
        t_sec: Number(((performance.now() - tStart) / 1000).toFixed(1)),
        created_orders: created,
        delivered_orders: delivered,
        q_created: qCreated,
        q_active: qActive,
        q_retry: qRetry,
        pg_active: pgRows.active,
        pg_idle_tx: pgRows.idle_tx,
        pg_total: pgRows.total,
        waits: waitRows.map((w) => `${w.ev}=${w.cnt}`).join(','),
      });
    } catch {
      // Non-fatal telemetry probe failure
    }
  };

  const telemetryTimer = setInterval(() => void sampleTelemetry(), 2000);
  const progressTimer = setInterval(() => {
    const sec = ((performance.now() - tStart) / 1000).toFixed(1);
    const last = queueSnapshots[queueSnapshots.length - 1];
    console.log(
      `[${LABEL}] t=${sec}s created=${created}/${ORDERS} ready=${readyOk} delivered=${delivered}/${ORDERS} ` +
        `qCreated=${last?.q_created ?? 0} qActive=${last?.q_active ?? 0} pgActive=${last?.pg_active ?? 0} ` +
        `pings=${pingsOk} sse=${sseActive}/${sseOpened}(done=${sseDone}) genRss=${peakGenRssMb}MB`,
    );
  }, 10_000);

  const openSseForOrder = (orderId: string, customerToken: string) => {
    if (!WITH_SSE || sseOpened >= SSE_MAX) return;
    sseOpened += 1;
    const ac = new AbortController();
    sseControllers.push(ac);
    const task = (async () => {
      try {
        const t0 = performance.now();
        const targetBase = pickBase();
        const tr = await fetch(`${targetBase}/api/orders/${orderId}/track-ticket`, {
          method: 'POST',
          headers: { authorization: `Bearer ${customerToken}` },
          signal: ac.signal,
        });
        if (!tr.ok) {
          sseErrors += 1;
          return;
        }
        latTrackTicket.add(performance.now() - t0);
        const { ticket } = (await tr.json()) as { ticket: string };

        const sr = await fetch(
          `${targetBase}/api/orders/${orderId}/track?ticket=${encodeURIComponent(ticket)}`,
          { signal: ac.signal },
        );
        if (!sr.ok || !sr.body) {
          sseErrors += 1;
          return;
        }
        sseActive += 1;
        if (sseActive > ssePeak) ssePeak = sseActive;

        const reader = sr.body.getReader();
        const decoder = new TextDecoder();
        const parseState = { buf: '' };
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const frames = parseSseFrames(parseState, decoder.decode(value, { stream: true }));
          for (const frame of frames) {
            sseEvents += 1;
            let parsed: Record<string, unknown> | null = null;
            try {
              parsed = JSON.parse(frame.data) as Record<string, unknown>;
            } catch {
              parsed = null;
            }
            if (parsed && typeof parsed.order_id === 'string' && parsed.order_id !== orderId) {
              sseCrossOrderLeaks += 1;
            }
            if (frame.event === 'location' && parsed && typeof parsed.rider_id === 'string') {
              const sentAt = riderLastPingAt.get(parsed.rider_id);
              if (sentAt !== undefined) {
                const delta = performance.now() - sentAt;
                if (delta >= 0 && delta < 30_000) latGpsToSse.add(delta);
              }
            }
            if (frame.event === 'done') {
              sseDone += 1;
              return;
            }
          }
        }
      } catch (err) {
        if ((err as { name?: string })?.name !== 'AbortError') {
          sseErrors += 1;
        }
      } finally {
        if (sseActive > 0) sseActive -= 1;
      }
    })();
    sseTasks.push(task);
  };

  // Real 5-second rider GPS keepalive loop
  const pingLoop = Promise.all(
    actors.riders.map(async (r, i) => {
      await sleep((i % 25) * Math.min(200, Math.floor(PING_INTERVAL_MS / 25)));
      while (running) {
        const sentAt = performance.now();
        riderLastPingAt.set(r.id, sentAt);
        const pr = await fetch(`${pickBase()}/api/riders/${r.id}/location`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
          body: JSON.stringify({
            lat: center.lat + ((i % 20) - 10) * 0.0008 + Math.sin(Date.now() / 15000 + i) * 0.0002,
            lng: center.lng + (Math.floor(i / 20) - 5) * 0.0008 + Math.cos(Date.now() / 15000 + i) * 0.0002,
            client_timestamp_ms: Date.now(),
          }),
        }).catch(() => null);
        if (pr?.ok) {
          pingsOk += 1;
          latPing.add(performance.now() - sentAt);
        } else {
          recordStatus(errPing, pr?.status ?? null);
        }
        await sleep(PING_INTERVAL_MS);
      }
    }),
  );

  // Rider offer poll -> accept -> optional synthetic delivery hold -> PICKED_UP -> DELIVERED
  const deliverOrder = async (riderToken: string, orderId: string) => {
    if (DELIVERY_HOLD_MS > 0) {
      await sleep(Math.floor(DELIVERY_HOLD_MS / 2));
    }
    const p0 = performance.now();
    const p1 = await fetch(`${pickBase()}/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${riderToken}` },
      body: JSON.stringify({ status: 'PICKED_UP' }),
    }).catch(() => null);
    if (!p1?.ok) {
      recordStatus(errPickup, p1?.status ?? null);
      return;
    }
    latPickup.add(performance.now() - p0);

    if (DELIVERY_HOLD_MS > 0) {
      await sleep(Math.ceil(DELIVERY_HOLD_MS / 2));
    }
    const d0 = performance.now();
    const d1 = await fetch(`${pickBase()}/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${riderToken}` },
      body: JSON.stringify({ status: 'DELIVERED' }),
    }).catch(() => null);
    if (d1?.ok) {
      delivered += 1;
      latDeliver.add(performance.now() - d0);
    } else {
      recordStatus(errDeliver, d1?.status ?? null);
    }
  };

  const activeDeliveries = new Set<Promise<void>>();
  const riderLoop = Promise.all(
    actors.riders.map(async (r, i) => {
      await sleep(i % POLL_MS);
      while (running) {
        const poll0 = performance.now();
        const or = await fetch(`${pickBase()}/api/riders/${r.id}/offers`, {
          headers: { authorization: `Bearer ${r.token}` },
        }).catch(() => null);
        if (!or?.ok) {
          recordStatus(errOfferPoll, or?.status ?? null);
          await sleep(POLL_MS);
          continue;
        }
        latOfferPoll.add(performance.now() - poll0);
        const { offers } = (await or.json()) as { offers: Array<{ offer_id: string; order_id: string }> };
        for (const f of offers) {
          const a0 = performance.now();
          const ar = await fetch(`${pickBase()}/api/riders/${r.id}/offers/${f.offer_id}/accept`, {
            method: 'POST',
            headers: { authorization: `Bearer ${r.token}` },
          }).catch(() => null);
          if (!ar?.ok) {
            recordStatus(errAcceptOffer, ar?.status ?? null);
            continue;
          }
          acceptedOffers += 1;
          latAcceptOffer.add(performance.now() - a0);
          // Run delivery transition asynchronously so rider does not block polling other slots.
          const dp = deliverOrder(r.token, f.order_id).finally(() => activeDeliveries.delete(dp));
          activeDeliveries.add(dp);
        }
        await sleep(POLL_MS);
      }
    }),
  );

  // Paced producer loop
  const maxInFlight = Math.min(400, Math.max(80, Math.round(TARGET_RPS * 2.5)));
  const inFlight = new Set<Promise<void>>();
  const intervalMs = 1000 / TARGET_RPS;
  const runId = `${LABEL}-${Date.now()}`;
  let timingShortfallMs = 0;

  const submitOne = async (i: number) => {
    const cust = actors.customers[i % actors.customers.length]!;
    const rest = actors.restaurants[i % actors.restaurants.length]!;
    const t0 = performance.now();
    const cr = await fetch(`${pickBase()}/api/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': `sl-${runId}-${i}`,
      },
      body: JSON.stringify({
        restaurant_id: rest.id,
        total: 299,
        delivery: {
          lat: center.lat + ((i % 15) - 7) * 0.001,
          lng: center.lng + ((Math.floor(i / 15) % 15) - 7) * 0.001,
        },
      }),
    }).catch(() => null);
    if (!cr?.ok) {
      recordStatus(errCreate, cr?.status ?? null);
      return;
    }
    const ord = (await cr.json()) as { id: string };
    created += 1;
    latCreate.add(performance.now() - t0);

    // Optionally open SSE right after order creation so every lifecycle transition is observed.
    if (WITH_SSE && sseOpened < SSE_MAX) {
      openSseForOrder(ord.id, cust.token);
    }

    const w0 = performance.now();
    const raw = JSON.stringify({
      id: `evt_sl_${runId}_${i}`,
      type: 'payment.succeeded',
      data: { order_id: ord.id, amount: 299 },
    });
    const wr = await fetch(`${pickBase()}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhookPayload(WEBHOOK_SECRET, raw).header,
      },
      body: raw,
    }).catch(() => null);
    if (!wr?.ok) {
      recordStatus(errWebhook, wr?.status ?? null);
      return;
    }
    latWebhook.add(performance.now() - w0);

    const ac0 = performance.now();
    const ar = await fetch(`${pickBase()}/api/orders/${ord.id}/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    }).catch(() => null);
    if (!ar?.ok) {
      recordStatus(errAcceptOrd, ar?.status ?? null);
      return;
    }
    latAcceptOrd.add(performance.now() - ac0);

    const r0 = performance.now();
    const rr = await fetch(`${pickBase()}/api/orders/${ord.id}/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
      body: JSON.stringify({ status: 'READY' }),
    }).catch(() => null);
    if (!rr?.ok) {
      recordStatus(errReady, rr?.status ?? null);
      return;
    }
    readyOk += 1;
    latReady.add(performance.now() - r0);
  };

  const tSubmitStart = performance.now();
  for (let i = 0; i < ORDERS; i++) {
    const due = tSubmitStart + i * intervalMs;
    const wait = due - performance.now();
    if (wait > 1) {
      await sleep(wait);
    } else if (wait < -100) {
      timingShortfallMs = Math.max(timingShortfallMs, -wait);
    }

    while (inFlight.size >= maxInFlight) {
      await sleep(10);
    }
    const p = submitOne(i).finally(() => inFlight.delete(p));
    inFlight.add(p);
  }
  await Promise.allSettled(inFlight);
  const submitSec = (performance.now() - tSubmitStart) / 1000;

  // Bounded drain wait for all remaining orders to reach DELIVERED.
  const drainDeadline = Date.now() + DRAIN_TIMEOUT_SEC * 1000;
  while (Date.now() < drainDeadline && delivered < readyOk) {
    await sleep(300);
  }
  await Promise.allSettled(activeDeliveries);

  // Brief grace window for SSE `event: done` frames to flush before aborting.
  if (WITH_SSE && sseDone < sseOpened) {
    const sseGrace = Date.now() + 3000;
    while (Date.now() < sseGrace && sseDone < sseOpened) {
      await sleep(100);
    }
  }
  running = false;
  clearInterval(telemetryTimer);
  clearInterval(progressTimer);
  for (const ac of sseControllers) ac.abort();
  await Promise.allSettled([pingLoop, riderLoop, ...sseTasks]);
  loopDelay.disable();
  const totalSec = (performance.now() - tStart) / 1000;

  // Authoritative DB status & latency stats + queue state
  const statusRows = (
    await pool.query(`SELECT status, COUNT(*)::int AS cnt FROM orders GROUP BY status ORDER BY status`)
  ).rows as Array<{ status: string; cnt: number }>;
  const dbDelivered = statusRows.find((r) => r.status === 'DELIVERED')?.cnt ?? 0;

  const finalQueueRows = (
    await pool.query(
      `SELECT state, COUNT(*)::int AS cnt FROM pgboss.job WHERE name = 'dispatch.order' GROUP BY state ORDER BY state`,
    )
  ).rows;

  const dbTimings = (
    await pool.query(`
      SELECT
        COUNT(*)::int AS cnt,
        ROUND((PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY r2o_ms))::numeric, 1) AS r2o_p50,
        ROUND((PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY r2o_ms))::numeric, 1) AS r2o_p95,
        ROUND((PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY r2o_ms))::numeric, 1) AS r2o_p99,
        ROUND((MAX(r2o_ms))::numeric, 1) AS r2o_max,
        ROUND((PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY o2a_ms))::numeric, 1) AS o2a_p50,
        ROUND((PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY o2a_ms))::numeric, 1) AS o2a_p95,
        ROUND((PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY r2d_ms))::numeric, 1) AS r2d_p50,
        ROUND((PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY r2d_ms))::numeric, 1) AS r2d_p95
      FROM (
        SELECT
          o.id,
          EXTRACT(EPOCH FROM (MIN(f.offered_at) - o.ready_at)) * 1000 AS r2o_ms,
          EXTRACT(EPOCH FROM (MIN(a.accepted_at) - MIN(f.offered_at))) * 1000 AS o2a_ms,
          EXTRACT(EPOCH FROM (o.delivered_at - o.ready_at)) * 1000 AS r2d_ms
        FROM orders o
        JOIN dispatch_offers f ON f.order_id = o.id
        LEFT JOIN assignments a ON a.order_id = o.id
        WHERE o.ready_at IS NOT NULL
        GROUP BY o.id, o.ready_at, o.delivered_at
      ) s
    `)
  ).rows[0];

  const auditT0 = Date.now();
  const inv = await checkExtendedDispatchInvariants();
  const auditMs = Date.now() - auditT0;
  const invViol = Object.values(inv).reduce((a, b) => a + b, 0);

  const redisMemMatch = (await redis.info('memory')).match(/used_memory_human:([^\r\n]+)/);

  const sumNon409 = (e: HttpErrCounts) => e.network + e.s429 + e.s4xx + e.s5xx;
  const totalFatalErrors =
    sumNon409(errCreate) +
    sumNon409(errWebhook) +
    sumNon409(errAcceptOrd) +
    sumNon409(errReady) +
    sumNon409(errOfferPoll) +
    sumNon409(errAcceptOffer) +
    sumNon409(errPickup) +
    sumNon409(errDeliver) +
    sumNon409(errPing);

  const report = {
    artifact_schema: 'tomato-linux-multiprocess-scale-v1',
    label: LABEL,
    audited_at: new Date().toISOString(),
    environment: {
      mode: 'separate_os_processes',
      base_url: BASE_URL,
      base_urls: BASE_URLS,
      api_process_count: BASE_URLS.length,
      ready_snapshot: readyBody,
      node_version: process.version,
      redis_used_memory: redisMemMatch ? redisMemMatch[1]?.trim() : 'unknown',
    },
    profile:
      DELIVERY_HOLD_MS > 0
        ? `accelerated_synthetic_http_lifecycle_${DELIVERY_HOLD_MS}ms_delivery_hold`
        : 'accelerated_synthetic_http_lifecycle_0ms_delivery_hold',
    config: {
      orders: ORDERS,
      target_rps: TARGET_RPS,
      riders: RIDERS,
      restaurants: RESTAURANTS,
      customers: CUSTOMERS,
      rider_capacity: CAPACITY,
      delivery_hold_ms: DELIVERY_HOLD_MS,
      rider_poll_ms: POLL_MS,
      ping_interval_ms: PING_INTERVAL_MS,
      with_sse: WITH_SSE,
      sse_max: WITH_SSE ? SSE_MAX : 0,
      worker_dispatch_concurrency: process.env.WORKER_DISPATCH_CONCURRENCY ?? 'server_default',
      worker_dispatch_batch_size: process.env.WORKER_DISPATCH_BATCH_SIZE ?? 'server_default',
      worker_count: process.env.WORKER_COUNT ?? 'unknown',
      pg_pool_max: process.env.PG_POOL_MAX ?? 'server_default',
      rate_limit_enabled: process.env.ENABLE_RATE_LIMIT ?? 'server_default',
    },
    timing: {
      submit_elapsed_sec: Number(submitSec.toFixed(2)),
      total_elapsed_sec: Number(totalSec.toFixed(2)),
      achieved_create_rps: Number((created / Math.max(0.1, submitSec)).toFixed(2)),
      achieved_ready_rps: Number((readyOk / Math.max(0.1, submitSec)).toFixed(2)),
      achieved_delivered_rps: Number((dbDelivered / Math.max(0.1, totalSec)).toFixed(2)),
      max_producer_schedule_shortfall_ms: Math.round(timingShortfallMs),
      audit_17_checks_ms: auditMs,
    },
    outcomes: {
      orders_created: created,
      orders_ready: readyOk,
      offers_accepted: acceptedOffers,
      orders_delivered_client: delivered,
      orders_delivered_db: dbDelivered,
      status_breakdown: statusRows,
      location_pings_ok: pingsOk,
      total_fatal_http_errors: totalFatalErrors,
      errors_by_stage: {
        create: errCreate,
        webhook: errWebhook,
        accept_order: errAcceptOrd,
        ready: errReady,
        offer_poll: errOfferPoll,
        accept_offer: errAcceptOffer,
        pickup: errPickup,
        deliver: errDeliver,
        location_ping: errPing,
      },
    },
    sse: WITH_SSE
      ? {
          streams_opened: sseOpened,
          peak_concurrent_streams: ssePeak,
          terminal_done_received: sseDone,
          total_events: sseEvents,
          cross_order_leaks: sseCrossOrderLeaks,
          stream_errors: sseErrors,
          track_ticket_ms: latTrackTicket.stats(),
          gps_to_sse_ms: latGpsToSse.stats(),
        }
      : null,
    resources_and_queue: {
      generator_peak_rss_mb: peakGenRssMb,
      generator_event_loop_lag_ms: {
        p50: Number((loopDelay.percentile(50) / 1e6).toFixed(2)),
        p95: Number((loopDelay.percentile(95) / 1e6).toFixed(2)),
        p99: Number((loopDelay.percentile(99) / 1e6).toFixed(2)),
        max: Number((loopDelay.max / 1e6).toFixed(2)),
      },
      peak_queue_created: peakQueueCreated,
      peak_queue_active: peakQueueActive,
      final_queue_states: finalQueueRows,
      peak_pg_active: peakPgActive,
      peak_pg_idle_in_tx: peakPgIdleInTx,
      peak_pg_connections: peakPgTotal,
      queue_timeline: queueSnapshots.filter((_, idx) => idx % 2 === 0 || idx === queueSnapshots.length - 1).slice(0, 60),
    },
    latency_ms: {
      order_create: latCreate.stats(),
      payment_webhook: latWebhook.stats(),
      accept_order: latAcceptOrd.stats(),
      ready_http: latReady.stats(),
      offer_poll: latOfferPoll.stats(),
      offer_accept: latAcceptOffer.stats(),
      pickup_http: latPickup.stats(),
      deliver_http: latDeliver.stats(),
      location_ping: latPing.stats(),
      db_authoritative: dbTimings,
    },
    sql_invariants_17_checks: inv,
    sql_invariant_violations: invViol,
    passed:
      dbDelivered === ORDERS &&
      totalFatalErrors === 0 &&
      invViol === 0 &&
      (!WITH_SSE || (sseCrossOrderLeaks === 0 && sseDone === sseOpened && sseErrors === 0)),
  };

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ summary: LABEL, passed: report.passed, timing: report.timing, db: dbTimings, invViol, totalFatalErrors, peakQueueCreated, peakQueueActive, sse: report.sse }, null, 2));

  await closeRedis().catch(() => {});
  await closeDb().catch(() => {});
  if (!report.passed) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  await closeRedis().catch(() => {});
  await closeDb().catch(() => {});
  process.exit(1);
});
