import 'dotenv/config';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { buildApp } from '../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../src/config/env.js';
import { closeDb, getPool } from '../src/infra/db.js';
import { closeRedis, getRedis, RedisKeys } from '../src/infra/redis.js';
import { checkExtendedDispatchInvariants } from '../src/modules/dispatch/service.js';
import { startDispatchWorker, type RunningWorker } from '../src/modules/dispatch/worker.js';
import { signWebhookPayload } from '../src/modules/payments/signature.js';
import { assertDisposableEnvironment } from './_guard.js';

/**
 * P1 Official Workload with 100% Authenticated Per-Order SSE Tracking (300/300 streams).
 * Supports both isolated local execution (default) and bounded remote HTTPS (--base-url=...).
 * Never touches TRUNCATE/FLUSHDB when --base-url is provided!
 */
const baseUrlArg = process.argv.find((a) => a.startsWith('--base-url='))?.split('=')[1];
const RIDERS = Number(process.argv.find((a) => a.startsWith('--riders='))?.split('=')[1] ?? 100);
const ORDERS = Number(process.argv.find((a) => a.startsWith('--orders='))?.split('=')[1] ?? 300);
const SUBMIT_WINDOW_SEC = Number(process.argv.find((a) => a.startsWith('--submit-window-sec='))?.split('=')[1] ?? 120);
const OUT_FILE = process.argv.find((a) => a.startsWith('--out='))?.split('=')[1] ?? 'docs/benchmarks/local-official-300sse.json';
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function pct(vals: number[]) {
  if (!vals.length) return { count: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const s = [...vals].sort((a, b) => a - b);
  const pick = (p: number) => Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!);
  return { count: s.length, p50: pick(50), p95: pick(95), p99: pick(99), max: Math.round(s[s.length - 1]!) };
}

async function main() {
  const isLocal = !baseUrlArg;
  let baseUrl = (baseUrlArg ?? '').replace(/\/$/, '');
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;
  let worker: RunningWorker | null = null;

  if (isLocal) {
    assertDisposableEnvironment({ databaseUrl: TEST_DB, redisUrl: TEST_REDIS, scriptName: 'bench-full-tracking' });
    resetEnvCacheForTests();
    process.env.DATABASE_URL = TEST_DB;
    process.env.DATABASE_DIRECT_URL = TEST_DB;
    process.env.REDIS_URL = TEST_REDIS;
    process.env.JWT_SECRET = 'full-tracking-300sse-signing-secret-32chars!';
    process.env.ENABLE_EVAL_HOOKS = 'true';
    process.env.ENABLE_SURGE = 'true';
    process.env.ENABLE_BATCHING = 'true';
    process.env.ENABLE_RATE_LIMIT = 'true';
    process.env.PAYMENT_WEBHOOK_SECRET = WEBHOOK_SECRET;
    process.env.LOG_LEVEL = 'silent';
    loadEnv();

    await getRedis().flushdb();
    await getPool().query(`
      TRUNCATE TABLE refund_events, refunds, complaint_evidence, support_messages, support_conversations,
        incident_events, incidents, notifications, order_reviews, favourite_restaurants, customer_addresses,
        menu_items, rider_sessions, payment_events, idempotency_keys, order_events, assignments,
        dispatch_offers, orders, batches, riders, restaurants, users CASCADE;
    `);
    await getPool().query(`DELETE FROM pgboss.job WHERE name IN ('dispatch.order', 'dispatch.offer-expire', 'dispatch.wake-nearby')`);
    await getRedis().del(RedisKeys.ridersGeo, RedisKeys.ridersHeartbeat);

    app = await buildApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 3000}`;
    worker = await startDispatchWorker();
  }

  const center = { lat: 26.8467, lng: 80.9462 }; // Lucknow synthetic test zone
  const actors = (await (await fetch(`${baseUrl}/api/eval/actors`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ riders: RIDERS, restaurants: 10, customers: ORDERS, near: center, rider_capacity: 2 }),
  })).json()) as {
    riders: Array<{ id: string; token: string }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  };

  // Track metrics
  let streamsEstablished = 0;
  let activeStreams = 0;
  let peakStreams = 0;
  let terminalDoneObserved = 0;
  let totalSseEvents = 0;
  let crossOrderLeaks = 0;
  let ownershipProbeBlocked = false;
  let deliveredCount = 0;
  let httpErrors = 0;
  let serverErrors = 0;
  let expectedConflicts = 0;
  let maxObservedRiderLoad = 0;
  const gpsSentAt = new Map<string, number>();
  const gpsToSseMs: number[] = [];
  const sseDoneIds = new Set<string>();
  const controllers: AbortController[] = [];
  const t0 = Date.now();
  let running = true;

  const ridersState = actors.riders.map((r, i) => ({
    ...r,
    lat: center.lat + ((i % 10) - 5) * 0.002,
    lng: center.lng + (Math.floor(i / 10) - 5) * 0.002,
    active: [] as Array<{ orderId: string; pickedUp: boolean; pickAt: number; delAt: number }>,
  }));

  // Initial online pings
  await Promise.all(
    ridersState.map((r) =>
      fetch(`${baseUrl}/api/riders/${r.id}/location`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
        body: JSON.stringify({ lat: r.lat, lng: r.lng }),
      }),
    ),
  );

  // Moving 5s GPS loop + delivery loop
  const pingLoop = Promise.all(
    ridersState.map(async (r, i) => {
      await sleep((i % 20) * 150);
      while (running) {
        r.lat += (Math.sin(Date.now() / 10_000 + i) * 0.0002);
        r.lng += (Math.cos(Date.now() / 10_000 + i) * 0.0002);
        const tsSent = performance.now();
        gpsSentAt.set(r.id, tsSent);
        await fetch(`${baseUrl}/api/riders/${r.id}/location`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
          body: JSON.stringify({ lat: r.lat, lng: r.lng }),
        }).catch(() => {});
        await sleep(5000);
      }
    }),
  );

  const riderLoop = Promise.all(
    ridersState.map(async (r) => {
      while (running) {
        const now = Date.now();
        for (const a of [...r.active]) {
          if (!a.pickedUp && now >= a.pickAt) {
            const pr = await fetch(`${baseUrl}/api/orders/${a.orderId}/status`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
              body: JSON.stringify({ status: 'PICKED_UP' }),
            }).catch(() => null);
            if (pr?.ok) a.pickedUp = true;
          } else if (a.pickedUp && now >= a.delAt) {
            const dr = await fetch(`${baseUrl}/api/orders/${a.orderId}/status`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
              body: JSON.stringify({ status: 'DELIVERED' }),
            }).catch(() => null);
            if (dr?.ok) {
              deliveredCount += 1;
              r.active = r.active.filter((x) => x.orderId !== a.orderId);
            }
          }
        }
        if (r.active.length < 2) {
          const or = await fetch(`${baseUrl}/api/riders/${r.id}/offers`, {
            headers: { authorization: `Bearer ${r.token}` },
          }).catch(() => null);
          if (or?.ok) {
            const { offers } = (await or.json()) as { offers: Array<{ offer_id: string; order_id: string }> };
            for (const f of offers) {
              const ar = await fetch(`${baseUrl}/api/riders/${r.id}/offers/${f.offer_id}/accept`, {
                method: 'POST',
                headers: { authorization: `Bearer ${r.token}` },
              }).catch(() => null);
              if (ar?.ok) {
                r.active.push({ orderId: f.order_id, pickedUp: false, pickAt: Date.now() + 2000, delAt: Date.now() + 7000 });
                if (r.active.length > maxObservedRiderLoad) maxObservedRiderLoad = r.active.length;
              } else if (ar?.status === 409) {
                expectedConflicts += 1;
              } else if (ar) {
                httpErrors += 1;
                if (ar.status >= 500) serverErrors += 1;
              }
            }
          }
        }
        await sleep(900);
      }
    }),
  );

  // Submit 300 orders over 120s, EACH opening its OWN authenticated SSE tracking stream!
  let snapshotAt120s: Record<string, number> | null = null;
  const orderTasks: Array<Promise<void>> = [];
  const intervalMs = (SUBMIT_WINDOW_SEC * 1000) / ORDERS;
  const ssePromises: Array<Promise<void>> = [];

  for (let i = 0; i < ORDERS; i++) {
    const waitMs = t0 + i * intervalMs - Date.now();
    if (waitMs > 0) await sleep(waitMs);
    if (!snapshotAt120s && Date.now() - t0 >= 120_000) {
      snapshotAt120s = { elapsed_sec: Math.round((Date.now() - t0) / 1000), delivered: deliveredCount, streams_established: streamsEstablished, active_streams: activeStreams, terminal_done: terminalDoneObserved };
    }

    const cust = actors.customers[i]!;
    const rest = actors.restaurants[i % actors.restaurants.length]!;
    orderTasks.push((async () => {
      const cr = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${cust.token}`, 'idempotency-key': `ft-${Date.now()}-${i}` },
        body: JSON.stringify({ restaurant_id: rest.id, total: 350, delivery: { lat: center.lat + 0.008, lng: center.lng + 0.008 } }),
      });
      if (!cr.ok) { httpErrors += 1; return; }
      const ord = (await cr.json()) as { id: string };

      // Cross-customer ownership isolation probe on order 0
      if (i === 0 && actors.customers[1]) {
        const probe = await fetch(`${baseUrl}/api/orders/${ord.id}/track`, {
          headers: { authorization: `Bearer ${actors.customers[1].token}` },
        });
        ownershipProbeBlocked = probe.status === 403;
      }

      // Open dedicated SSE stream for THIS order BEFORE payment/dispatch!
      const ac = new AbortController();
      controllers.push(ac);
      ssePromises.push((async () => {
        try {
          const sr = await fetch(`${baseUrl}/api/orders/${ord.id}/track`, {
            headers: { authorization: `Bearer ${cust.token}`, accept: 'text/event-stream' },
            signal: ac.signal,
          });
          if (!sr.ok || !sr.body) return;
          streamsEstablished += 1;
          activeStreams += 1;
          if (activeStreams > peakStreams) peakStreams = activeStreams;
          const reader = sr.body.getReader();
          const dec = new TextDecoder();
          let buf = '';
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const frames = buf.split('\n\n');
            buf = frames.pop() ?? '';
            for (const f of frames) {
              if (!f.includes('data:')) continue;
              totalSseEvents += 1;
              if (f.includes('"order_id":"') && !f.includes(`"order_id":"${ord.id}"`)) {
                crossOrderLeaks += 1;
              }
              if (f.includes('event: location')) {
                const m = f.match(/"rider_id":"([^"]+)"/);
                if (m?.[1]) {
                  const sent = gpsSentAt.get(m[1]);
                  if (sent !== undefined) {
                    const diff = performance.now() - sent;
                    if (diff >= 0 && diff < 10_000) gpsToSseMs.push(diff);
                  }
                }
              }
              if (f.includes('event: done') && !sseDoneIds.has(ord.id)) {
                sseDoneIds.add(ord.id);
                terminalDoneObserved += 1;
              }
            }
          }
        } catch { /* aborted on shutdown */ } finally {
          activeStreams = Math.max(0, activeStreams - 1);
        }
      })());

      // Signed payment webhook + ACCEPTED + READY
      const raw = Buffer.from(JSON.stringify({ id: `evt_ft_${Date.now()}_${i}`, type: 'payment.succeeded', data: { order_id: ord.id, amount: 350 } }));
      await fetch(`${baseUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-signature': signWebhookPayload(WEBHOOK_SECRET, raw.toString('utf8')).header },
        body: raw,
      });
      await fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
        body: JSON.stringify({ status: 'ACCEPTED' }),
      });
      await fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
        body: JSON.stringify({ status: 'READY' }),
      });
    })());
  }

  await Promise.allSettled(orderTasks);
  if (!snapshotAt120s) {
    snapshotAt120s = { elapsed_sec: Math.round((Date.now() - t0) / 1000), delivered: deliveredCount, streams_established: streamsEstablished, active_streams: activeStreams, terminal_done: terminalDoneObserved };
  }

  // Drain until all 300 orders delivered & terminal SSE done received
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (deliveredCount >= ORDERS && terminalDoneObserved >= ORDERS) break;
    await sleep(500);
  }

  running = false;
  for (const ac of controllers) ac.abort();
  await Promise.allSettled([pingLoop, riderLoop, ...ssePromises]);

  const inv = isLocal ? await checkExtendedDispatchInvariants() : null;
  const invViol = inv ? Object.values(inv).reduce((a, b) => a + b, 0) : null;

  const report = {
    artifact_schema: 'tomato-full-tracking-300sse-v1',
    audited_at: new Date().toISOString(),
    environment: isLocal ? 'Local isolated HTTP (1 Fastify + worker + PG 17 + Valkey 8)' : `Public HTTPS (${baseUrl})`,
    config: { riders: RIDERS, orders: ORDERS, submit_window_sec: SUBMIT_WINDOW_SEC, bonuses_enabled: true },
    t120_snapshot: snapshotAt120s,
    outcomes: {
      orders_delivered: deliveredCount,
      tracking_streams_established: streamsEstablished,
      peak_simultaneous_streams: peakStreams,
      terminal_done_observed: terminalDoneObserved,
      total_sse_events: totalSseEvents,
      cross_order_leaks: crossOrderLeaks,
      ownership_probe_blocked_403: ownershipProbeBlocked,
      max_observed_rider_load: maxObservedRiderLoad,
      expected_conflicts: expectedConflicts,
      http_errors: httpErrors,
      server_errors: serverErrors,
    },
    gps_to_sse_propagation_ms: pct(gpsToSseMs),
    elapsed_sec: Number(((Date.now() - t0) / 1000).toFixed(2)),
    sql_invariants_17_checks: inv,
    sql_invariant_violations: invViol,
    passed: deliveredCount === ORDERS && streamsEstablished === ORDERS && terminalDoneObserved === ORDERS && crossOrderLeaks === 0 && ownershipProbeBlocked && (invViol === null || invViol === 0),
  };

  fs.mkdirSync('docs/benchmarks', { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));

  if (worker) await worker.stop().catch(() => {});
  if (app) await app.close().catch(() => {});
  if (isLocal) {
    await closeRedis().catch(() => {});
    await closeDb().catch(() => {});
  }
  if (!report.passed) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  await closeRedis().catch(() => {});
  await closeDb().catch(() => {});
  process.exit(1);
});
