import 'dotenv/config';
import fs from 'node:fs';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { buildApp } from '../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../src/config/env.js';
import { closeDb, getPool } from '../src/infra/db.js';
import { getDispatchQueue } from '../src/infra/queue.js';
import { closeRedis, getRedis } from '../src/infra/redis.js';
import { searchFreshNearbyRiders } from '../src/modules/locations/service.js';
import { assertDisposableEnvironment } from './_guard.js';

/**
 * P2 Large Fleet HTTP GPS Scaling (1,000 / 5,000 / 10,000 riders) & 1,000 Concurrent SSE Viewers.
 * Uses REAL authenticated HTTP POST /api/riders/:id/location (never direct Redis writes!).
 */
const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const TIERS = (process.argv.find((a) => a.startsWith('--tiers='))?.split('=')[1] ?? '1000,5000,10000')
  .split(',')
  .map(Number)
  .filter((n) => n > 0);
const SSE_COUNT = Number(process.argv.find((a) => a.startsWith('--sse='))?.split('=')[1] ?? 1000);

function pct(vals: number[]) {
  if (!vals.length) return { count: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const s = [...vals].sort((a, b) => a - b);
  const pick = (p: number) => Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! * 10) / 10;
  return { count: s.length, p50: pick(50), p95: pick(95), p99: pick(99), max: Math.round(s[s.length - 1]! * 10) / 10 };
}

async function runGpsTier(baseUrl: string, riderCount: number) {
  await getRedis().flushdb();
  await getPool().query(`TRUNCATE TABLE orders, assignments, dispatch_offers, batches, riders, restaurants, users CASCADE`);

  const center = { lat: 28.6139, lng: 77.209 };
  // Provision in chunks of 500 to keep eval payload reasonable
  const riders: Array<{ id: string; token: string }> = [];
  for (let done = 0; done < riderCount; done += 500) {
    const n = Math.min(500, riderCount - done);
    const res = (await (await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ riders: n, restaurants: 1, customers: 1, near: center, rider_capacity: 2 }),
    })).json()) as { riders: Array<{ id: string; token: string }> };
    riders.push(...res.riders);
  }

  const loopDelay = monitorEventLoopDelay({ resolution: 10 });
  loopDelay.enable();
  const lats: number[] = [];
  let rejected = 0;
  const t0 = performance.now();
  const conc = 100;

  // Send 1 staggered wave of real authenticated HTTP GPS pings for ALL `riderCount` riders
  for (let i = 0; i < riders.length; i += conc) {
    const slice = riders.slice(i, i + conc);
    await Promise.all(
      slice.map(async (r, j) => {
        const idx = i + j;
        const p0 = performance.now();
        const resp = await fetch(`${baseUrl}/api/riders/${r.id}/location`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
          body: JSON.stringify({
            lat: center.lat + ((idx % 100) - 50) * 0.0005,
            lng: center.lng + (Math.floor(idx / 100) - 50) * 0.0005,
            client_timestamp_ms: Date.now(),
          }),
        }).catch(() => null);
        if (resp?.ok) lats.push(performance.now() - p0);
        else rejected += 1;
      }),
    );
  }
  const elapsedMs = performance.now() - t0;
  loopDelay.disable();

  // Verify stale out-of-order GPS packet rejection & nearest-rider lookup under full fleet load
  const probe = riders[0]!;
  const staleRes = (await (await fetch(`${baseUrl}/api/riders/${probe.id}/location`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${probe.token}` },
    body: JSON.stringify({ lat: 10.0, lng: 10.0, client_timestamp_ms: Date.now() - 120_000 }),
  })).json()) as { accepted?: boolean; ignored?: boolean };
  const nearest = await searchFreshNearbyRiders({ lat: center.lat, lng: center.lng, radiusKm: 5, offlineSeconds: 60 });
  const redisMem = await getRedis().info('memory');
  const usedMemMatch = redisMem.match(/used_memory_human:([^\r\n]+)/);

  return {
    riders: riderCount,
    elapsed_ms: Math.round(elapsedMs),
    pings_per_sec: Math.round((lats.length / (elapsedMs / 1000)) * 10) / 10,
    projected_5s_cadence_required_pps: Math.round((riderCount / 5) * 10) / 10,
    meets_5s_cadence_headroom: lats.length / (elapsedMs / 1000) >= riderCount / 5,
    rejected_writes: rejected,
    latency_ms: pct(lats),
    event_loop_lag_p95_ms: Math.round(loopDelay.percentile(95) / 1e6 * 10) / 10,
    valkey_used_memory: usedMemMatch?.[1] ?? 'unknown',
    stale_packet_rejected: staleRes.ignored === true || staleRes.accepted === false,
    nearest_query_returned_riders: nearest.length,
    rss_mb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
  };
}

async function runSse1000(baseUrl: string, count: number) {
  await getRedis().flushdb();
  await getPool().query(`TRUNCATE TABLE orders, assignments, dispatch_offers, batches, riders, restaurants, users CASCADE`);
  const center = { lat: 23.0225, lng: 72.5714 };

  const actors = (await (await fetch(`${baseUrl}/api/eval/actors`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ riders: 1, restaurants: 1, customers: count, near: center, rider_capacity: 2 }),
  })).json()) as { restaurants: Array<{ id: string; token: string }>; customers: Array<{ id: string; token: string }> };

  const rest = actors.restaurants[0]!;
  // Create 1000 orders (or 1 shared order with admin viewers? No — distinct authenticated customers owning distinct orders!)
  const orders: Array<{ id: string; token: string }> = [];
  for (let i = 0; i < count; i += 50) {
    const chunk = await Promise.all(
      actors.customers.slice(i, i + 50).map(async (c, j) => {
        const r = await fetch(`${baseUrl}/api/orders`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${c.token}`, 'idempotency-key': `sse1k-${i + j}` },
          body: JSON.stringify({ restaurant_id: rest.id, total: 200, delivery: { lat: center.lat + 0.01, lng: center.lng + 0.01 } }),
        });
        const jsn = (await r.json()) as { id: string };
        return { id: jsn.id, token: c.token };
      }),
    );
    orders.push(...chunk);
  }

  const memBefore = Math.round(process.memoryUsage().rss / (1024 * 1024));
  const controllers: AbortController[] = [];
  const snapLat: number[] = [];
  let connected = 0;
  let leaks = 0;
  const openBatch = 100;
  for (let i = 0; i < orders.length; i += openBatch) {
    await Promise.all(
      orders.slice(i, i + openBatch).map(async (o) => {
        const ac = new AbortController();
        controllers.push(ac);
        const t0 = performance.now();
        try {
          const sr = await fetch(`${baseUrl}/api/orders/${o.id}/track`, {
            headers: { authorization: `Bearer ${o.token}` },
            signal: ac.signal,
          });
          if (sr.status !== 200 || !sr.body) return;
          const reader = sr.body.getReader();
          const txt = new TextDecoder().decode((await reader.read()).value);
          if (txt.includes('event: snapshot')) {
            connected += 1;
            snapLat.push(performance.now() - t0);
            if (!txt.includes(o.id)) leaks += 1;
          }
        } catch { /* aborted */ }
      }),
    );
  }

  const memPeak = Math.round(process.memoryUsage().rss / (1024 * 1024));
  for (const ac of controllers) ac.abort();
  return {
    target_viewers: count,
    connected,
    connection_success_rate: Number((connected / count).toFixed(4)),
    cross_order_leaks: leaks,
    snapshot_latency_ms: pct(snapLat),
    rss_before_mb: memBefore,
    rss_peak_mb: memPeak,
    rss_delta_mb: memPeak - memBefore,
    passed: connected === count && leaks === 0,
  };
}

async function main() {
  assertDisposableEnvironment({ databaseUrl: TEST_DB, redisUrl: TEST_REDIS, scriptName: 'bench-gps-and-1000sse' });
  resetEnvCacheForTests();
  process.env.DATABASE_URL = TEST_DB;
  process.env.DATABASE_DIRECT_URL = TEST_DB;
  process.env.REDIS_URL = TEST_REDIS;
  process.env.JWT_SECRET = 'gps-scale-1000sse-signing-secret-32chars!!';
  process.env.ENABLE_EVAL_HOOKS = 'true';
  process.env.ENABLE_RATE_LIMIT = 'false';
  process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
  process.env.LOG_LEVEL = 'silent';
  loadEnv();
  await getDispatchQueue().start();

  const app = await buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 3000}`;

  const gpsTiers = [];
  for (const t of TIERS) {
    console.log(`[gps-scale] Running ${t}-rider authenticated HTTP GPS wave...`);
    gpsTiers.push(await runGpsTier(baseUrl, t));
  }

  console.log(`[sse-1000] Opening ${SSE_COUNT} concurrent authenticated SSE viewers...`);
  const sse1000 = await runSse1000(baseUrl, SSE_COUNT);

  const report = {
    artifact_schema: 'tomato-gps-scale-1000sse-v1',
    audited_at: new Date().toISOString(),
    environment: 'Local isolated loopback (1 Fastify + PG 17 + Valkey 8, real HTTP POST /location)',
    rate_limit_enabled_for_bench: false,
    gps_tiers: gpsTiers,
    sse_1000_viewers: sse1000,
    methodology_notes: [
      'Every rider GPS ping executes a real authenticated HTTP POST /api/riders/:id/location (no direct Redis writes).',
      'Projected 5s cadence headroom compares measured burst throughput (pings/s) against riderCount/5.',
      'All 1,000 SSE viewers hold separate authenticated orders simultaneously against a single shared Valkey Pub/Sub subscriber socket.',
    ],
  };

  fs.mkdirSync('docs/benchmarks', { recursive: true });
  fs.writeFileSync('docs/benchmarks/local-gps-scale-1000sse.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));

  await app.close().catch(() => {});
  await getDispatchQueue().stop().catch(() => {});
  await closeRedis().catch(() => {});
  await closeDb().catch(() => {});
  if (!sse1000.passed) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  await closeRedis().catch(() => {});
  await closeDb().catch(() => {});
  process.exit(1);
});
