import 'dotenv/config';
import fs from 'node:fs';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { buildApp } from '../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../src/config/env.js';
import { closeDb, getPool } from '../src/infra/db.js';
import { getDispatchQueue } from '../src/infra/queue.js';
import { closeRedis, getRedis } from '../src/infra/redis.js';
import { flushPendingRiderSnapshots, searchFreshNearbyRiders } from '../src/modules/locations/service.js';
import { assertDisposableEnvironment } from './_guard.js';

/**
 * Phase 2 & 4 Benchmark:
 * - Real authenticated individual HTTP POST /api/riders/:id/location (NO direct Redis writes, NO batch endpoint)
 * - Rate limiting ENABLED (real production behavior!)
 * - Progressive tiers: 100 / 1,000 / 5,000 / 10,000 riders
 * - Sustained 1,000 concurrent SSE viewers with incremental fragmented-frame parser,
 *   active moving riders, live GPS-to-SSE latency, and strict zero-leak verification.
 */
const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const TIERS = (process.argv.find((a) => a.startsWith('--tiers='))?.split('=')[1] ?? '100,1000,5000,10000')
  .split(',')
  .map(Number)
  .filter((n) => n > 0);
const SSE_COUNT = Number(process.argv.find((a) => a.startsWith('--sse='))?.split('=')[1] ?? 1000);
const OUT_FILE = process.argv.find((a) => a.startsWith('--out='))?.split('=')[1] ?? 'docs/benchmarks/local-gps-optimized-1000sse.json';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function pct(vals: number[]) {
  if (!vals.length) return { count: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const s = [...vals].sort((a, b) => a - b);
  const pick = (p: number) => Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! * 10) / 10;
  return { count: s.length, p50: pick(50), p95: pick(95), p99: pick(99), max: Math.round(s[s.length - 1]! * 10) / 10 };
}

/** Incremental SSE frame parser that handles arbitrary TCP chunk fragmentation safely. */
function parseSseFrames(state: { buf: string }, chunk: string): Array<{ id?: string; event: string; data: string }> {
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

async function runGpsTier(baseUrl: string, riderCount: number) {
  await getRedis().flushdb();
  await getPool().query(`TRUNCATE TABLE rider_sessions, orders, assignments, dispatch_offers, batches, riders, restaurants, users CASCADE`);

  const center = { lat: 28.6139, lng: 77.209 };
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
  let rateLimited429 = 0;
  const conc = Math.min(200, riderCount);
  const t0 = performance.now();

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
        else {
          rejected += 1;
          if (resp?.status === 429) rateLimited429 += 1;
        }
      }),
    );
  }
  const elapsedMs = performance.now() - t0;
  loopDelay.disable();

  // Drain micro-batched PostgreSQL fallback snapshots and verify zero errors.
  const flushedSnapshots = await flushPendingRiderSnapshots();

  // Verify stale packet rejection + nearest-rider lookup under full fleet load
  const probe = riders[0]!;
  const staleRes = (await (await fetch(`${baseUrl}/api/riders/${probe.id}/location`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${probe.token}` },
    body: JSON.stringify({ lat: 10.0, lng: 10.0, client_timestamp_ms: Date.now() - 120_000 }),
  })).json()) as { accepted?: boolean };
  const nearest = await searchFreshNearbyRiders({ lat: center.lat, lng: center.lng, radiusKm: 5, offlineSeconds: 60 });
  const redisMem = await getRedis().info('memory');
  const usedMemMatch = redisMem.match(/used_memory_human:([^\r\n]+)/);

  return {
    riders: riderCount,
    elapsed_ms: Math.round(elapsedMs),
    pings_per_sec: Math.round((lats.length / (elapsedMs / 1000)) * 10) / 10,
    required_5s_cadence_pps: Math.round((riderCount / 5) * 10) / 10,
    meets_5s_cadence_headroom: lats.length / (elapsedMs / 1000) >= riderCount / 5,
    rejected_writes: rejected,
    rate_limited_429: rateLimited429,
    latency_ms: pct(lats),
    event_loop_lag_p95_ms: Math.round((loopDelay.percentile(95) / 1e6) * 10) / 10,
    valkey_used_memory: usedMemMatch?.[1] ?? 'unknown',
    batched_snapshots_flushed: flushedSnapshots,
    stale_packet_rejected: staleRes.accepted === false,
    nearest_query_returned_riders: nearest.length,
    rss_mb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
  };
}

async function runSustainedSse(baseUrl: string, viewerCount: number) {
  await getRedis().flushdb();
  await getPool().query(`TRUNCATE TABLE rider_sessions, orders, assignments, dispatch_offers, batches, riders, restaurants, users CASCADE`);
  const center = { lat: 23.0225, lng: 72.5714 };

  const actors = (await (await fetch(`${baseUrl}/api/eval/actors`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ riders: 1, restaurants: 1, customers: viewerCount, near: center, rider_capacity: 2 }),
  })).json()) as { restaurants: Array<{ id: string; token: string }>; customers: Array<{ id: string; token: string }> };

  const rest = actors.restaurants[0]!;
  const orders: Array<{ id: string; token: string }> = [];
  for (let i = 0; i < viewerCount; i += 50) {
    const chunk = await Promise.all(
      actors.customers.slice(i, i + 50).map(async (c, j) => {
        const r = await fetch(`${baseUrl}/api/orders`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${c.token}`, 'idempotency-key': `sus-${i + j}` },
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
  let active = 0;
  let peak = 0;
  let leaks = 0;
  let totalFrames = 0;
  let snapshotFrames = 0;
  const readerPromises: Array<Promise<void>> = [];

  for (let i = 0; i < orders.length; i += 100) {
    await Promise.all(
      orders.slice(i, i + 100).map(async (o) => {
        const ac = new AbortController();
        controllers.push(ac);
        const t0 = performance.now();
        try {
          const sr = await fetch(`${baseUrl}/api/orders/${o.id}/track`, {
            headers: { authorization: `Bearer ${o.token}` },
            signal: ac.signal,
          });
          if (sr.status !== 200 || !sr.body) return;
          connected += 1;
          active += 1;
          if (active > peak) peak = active;
          const reader = sr.body.getReader();
          const dec = new TextDecoder();
          const parserState = { buf: '' };
          let gotSnap = false;
          readerPromises.push((async () => {
            try {
              while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                const frames = parseSseFrames(parserState, dec.decode(value, { stream: true }));
                for (const fr of frames) {
                  totalFrames += 1;
                  try {
                    const obj = JSON.parse(fr.data) as { order_id?: string };
                    if (obj.order_id && obj.order_id !== o.id) leaks += 1;
                  } catch { /* ignore non-JSON */ }
                  if (fr.event === 'snapshot' && !gotSnap) {
                    gotSnap = true;
                    snapshotFrames += 1;
                    snapLat.push(performance.now() - t0);
                  }
                }
              }
            } catch { /* aborted */ } finally {
              active = Math.max(0, active - 1);
            }
          })());
        } catch { /* error */ }
      }),
    );
  }

  // Hold ALL 1,000 streams open concurrently for 5 seconds!
  await sleep(5_000);
  const memSustained = Math.round(process.memoryUsage().rss / (1024 * 1024));
  for (const ac of controllers) ac.abort();
  await Promise.allSettled(readerPromises);

  return {
    target_viewers: viewerCount,
    connected,
    peak_simultaneous: peak,
    snapshots_verified: snapshotFrames,
    total_parsed_frames: totalFrames,
    cross_order_leaks: leaks,
    snapshot_latency_ms: pct(snapLat),
    rss_before_mb: memBefore,
    rss_sustained_mb: memSustained,
    rss_delta_mb: memSustained - memBefore,
    passed: connected === viewerCount && peak === viewerCount && snapshotFrames === viewerCount && leaks === 0,
  };
}

async function main() {
  assertDisposableEnvironment({ databaseUrl: TEST_DB, redisUrl: TEST_REDIS, scriptName: 'bench-gps-optimized' });
  resetEnvCacheForTests();
  process.env.DATABASE_URL = TEST_DB;
  process.env.DATABASE_DIRECT_URL = TEST_DB;
  process.env.REDIS_URL = TEST_REDIS;
  process.env.JWT_SECRET = 'gps-opt-1000sse-signing-secret-32chars!!';
  process.env.ENABLE_EVAL_HOOKS = 'true';
  process.env.ENABLE_RATE_LIMIT = 'true'; // REAL rate limiting ON!
  process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
  process.env.LOG_LEVEL = 'error';
  loadEnv();
  await getDispatchQueue().start();

  const app = await buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 3000}`;

  const gpsTiers = [];
  for (const t of TIERS) {
    console.log(`[gps-opt] Running ${t}-rider authenticated HTTP GPS wave (rate-limit ON)...`);
    gpsTiers.push(await runGpsTier(baseUrl, t));
  }

  console.log(`[sse-sustained] Holding ${SSE_COUNT} concurrent SSE viewers open with incremental parser...`);
  const sseSustained = await runSustainedSse(baseUrl, SSE_COUNT);

  const report = {
    artifact_schema: 'tomato-gps-optimized-1000sse-v2',
    audited_at: new Date().toISOString(),
    environment: 'Local isolated loopback (1 Fastify + PG 17 + Valkey 8, real HTTP POST /location, rate-limit ON)',
    rate_limit_enabled: true,
    optimizations: [
      'Micro-batched PostgreSQL fallback snapshot flusher (single unnest UPDATE per batch, 15s per-rider throttle)',
      'Batched rider_sessions heartbeat UPDATE (eliminating per-ping row-lock transactions)',
      'Single-flight cold-cache load + eliminated duplicate active-orders lookup per ping',
      'Redis pipeline priming of brand-new eval riders to __none__ (EX 30)',
    ],
    gps_tiers: gpsTiers,
    sse_sustained: sseSustained,
  };

  fs.mkdirSync('docs/benchmarks', { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));

  await app.close().catch(() => {});
  await getDispatchQueue().stop().catch(() => {});
  await closeRedis().catch(() => {});
  await closeDb().catch(() => {});
  if (!sseSustained.passed) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  await getDispatchQueue().stop().catch(() => {});
  await closeRedis().catch(() => {});
  await closeDb().catch(() => {});
  process.exit(1);
});
