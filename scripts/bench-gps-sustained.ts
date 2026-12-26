import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { loadEnv, resetEnvCacheForTests } from '../src/config/env.js';
import { closeDb, getPool } from '../src/infra/db.js';
import { closeRedis, getRedis } from '../src/infra/redis.js';
import { searchFreshNearbyRiders } from '../src/modules/locations/service.js';
import { assertDisposableEnvironment } from './_guard.js';

/**
 * Sustained multi-API authenticated HTTP GPS benchmark (e.g. 2,000 pings/sec).
 * Connects strictly to externally running API process URLs (--targets=u1,u2,...).
 * Zero batch endpoints, zero direct Redis writes, real JWT auth & rate limiting.
 */

function arg(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

const TARGETS = arg('targets', 'http://127.0.0.1:3001,http://127.0.0.1:3002')
  .split(',')
  .map((s) => s.trim().replace(/\/$/, ''))
  .filter(Boolean);
const RIDERS = Number(arg('riders', '10000'));
const TARGET_PPS = Number(arg('pps', '2000'));
const DURATION_SEC = Number(arg('duration-sec', '180'));
const OUT_FILE = arg('out', `reports/gps-sustained-${TARGET_PPS}pps-${DURATION_SEC}s.json`);
const CLEAN_DB = arg('clean', 'true') === 'true';
const DB_URL = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL ?? '';
const REDIS_URL = process.env.REDIS_URL ?? process.env.TEST_REDIS_URL ?? '';

class Reservoir {
  private readonly samples: number[] = [];
  public count = 0;
  private maxVal = 0;
  constructor(private readonly cap = 15_000) {}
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

async function main() {
  if (!DB_URL || !REDIS_URL) throw new Error('DATABASE_URL and REDIS_URL are required');
  if (CLEAN_DB) {
    assertDisposableEnvironment({ databaseUrl: DB_URL, redisUrl: REDIS_URL, scriptName: 'bench-gps-sustained' });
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

  if (CLEAN_DB) {
    await redis.flushdb();
    await pool.query(
      `TRUNCATE TABLE rider_sessions, orders, assignments, dispatch_offers, batches, riders, restaurants, users CASCADE`,
    );
  }

  for (const t of TARGETS) {
    const h = await fetch(`${t}/health`);
    if (!h.ok) throw new Error(`Target ${t}/health returned HTTP ${h.status}`);
  }

  const center = { lat: 28.6139, lng: 77.209 };
  const riders: Array<{ id: string; token: string; lat: number; lng: number }> = [];
  for (let done = 0; done < RIDERS; done += 500) {
    const n = Math.min(500, RIDERS - done);
    const target = TARGETS[Math.floor(done / 500) % TARGETS.length]!;
    const resp = await fetch(`${target}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ riders: n, restaurants: 0, customers: 0, near: center, rider_capacity: 2 }),
    });
    if (!resp.ok) throw new Error(`provision failed: HTTP ${resp.status} ${await resp.text()}`);
    const body = (await resp.json()) as { riders: Array<{ id: string; token: string }> };
    body.riders.forEach((r, j) => {
      const idx = done + j;
      riders.push({
        id: r.id,
        token: r.token,
        lat: center.lat + ((idx % 100) - 50) * 0.0005,
        lng: center.lng + (Math.floor(idx / 100) - 50) * 0.0005,
      });
    });
  }

  const totalTargetPings = TARGET_PPS * DURATION_SEC;
  const maxInFlight = Math.min(600, Math.max(200, Math.round(TARGET_PPS * 0.25)));
  const inFlight = new Set<Promise<void>>();
  const allLat = new Reservoir();
  let okCount = 0;
  let errCount = 0;
  let r429Count = 0;
  let winOk = 0;
  let winErr = 0;
  let winLat = new Reservoir(4000);
  const windows: Array<{
    minute: number;
    elapsed_sec: number;
    ok: number;
    err: number;
    achieved_pps: number;
    latency_ms: ReturnType<Reservoir['stats']>;
  }> = [];

  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();
  const tStart = performance.now();
  let lastWinAt = tStart;
  let windowIdx = 0;

  const timer = setInterval(() => {
    const now = performance.now();
    const winSec = (now - lastWinAt) / 1000;
    windowIdx += 1;
    const entry = {
      minute: windowIdx,
      elapsed_sec: Number(((now - tStart) / 1000).toFixed(1)),
      ok: winOk,
      err: winErr,
      achieved_pps: Number((winOk / Math.max(0.1, winSec)).toFixed(1)),
      latency_ms: winLat.stats(),
    };
    windows.push(entry);
    console.log(
      `[gps-sustained] win=${windowIdx} t=${entry.elapsed_sec}s ok=${winOk} err=${winErr} ` +
        `pps=${entry.achieved_pps} p50=${entry.latency_ms.p50}ms p95=${entry.latency_ms.p95}ms`,
    );
    winOk = 0;
    winErr = 0;
    winLat = new Reservoir(4000);
    lastWinAt = now;
  }, 60_000);

  const sendPing = async (idx: number) => {
    const r = riders[idx % riders.length]!;
    const target = TARGETS[idx % TARGETS.length]!;
    const p0 = performance.now();
    const drift = ((idx % 10) - 5) * 0.00001;
    const resp = await fetch(`${target}/api/riders/${r.id}/location`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
      body: JSON.stringify({
        lat: r.lat + drift,
        lng: r.lng + drift,
        client_timestamp_ms: Date.now(),
      }),
    }).catch(() => null);
    if (resp?.ok) {
      const dt = performance.now() - p0;
      okCount += 1;
      winOk += 1;
      allLat.add(dt);
      winLat.add(dt);
    } else {
      errCount += 1;
      winErr += 1;
      if (resp?.status === 429) r429Count += 1;
    }
  };

  // Emit pings in smooth 10ms slices to avoid per-request setTimeout jitter.
  const sliceMs = 10;
  const pingsPerSlice = TARGET_PPS / (1000 / sliceMs);
  let sent = 0;
  while (sent < totalTargetPings) {
    const elapsedMs = performance.now() - tStart;
    const expected = Math.min(totalTargetPings, Math.floor((elapsedMs / 1000) * TARGET_PPS) + Math.ceil(pingsPerSlice));
    while (sent < expected && inFlight.size < maxInFlight) {
      const idx = sent++;
      const p = sendPing(idx).finally(() => inFlight.delete(p));
      inFlight.add(p);
    }
    if (sent >= totalTargetPings) break;
    await new Promise((r) => setTimeout(r, sliceMs));
  }
  await Promise.allSettled(inFlight);
  clearInterval(timer);
  loopDelay.disable();
  const elapsedSec = (performance.now() - tStart) / 1000;

  // Final partial window if >5s remaining
  const tailSec = (performance.now() - lastWinAt) / 1000;
  if (tailSec > 5 && (winOk > 0 || winErr > 0)) {
    windows.push({
      minute: windowIdx + 1,
      elapsed_sec: Number(elapsedSec.toFixed(1)),
      ok: winOk,
      err: winErr,
      achieved_pps: Number((winOk / Math.max(0.1, tailSec)).toFixed(1)),
      latency_ms: winLat.stats(),
    });
  }

  // Verify stale packet rejection + nearest-rider Valkey GEO correctness under load.
  const probe = riders[0]!;
  const staleRes = (await (
    await fetch(`${TARGETS[0]}/api/riders/${probe.id}/location`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${probe.token}` },
      body: JSON.stringify({ lat: 10.0, lng: 10.0, client_timestamp_ms: Date.now() - 120_000 }),
    })
  ).json()) as { accepted?: boolean };

  const nearest = await searchFreshNearbyRiders({ lat: center.lat, lng: center.lng, radiusKm: 5, offlineSeconds: 60 });
  const redisMem = (await redis.info('memory')).match(/used_memory_human:([^\r\n]+)/)?.[1]?.trim() ?? 'unknown';

  const report = {
    artifact_schema: 'tomato-gps-sustained-v1',
    audited_at: new Date().toISOString(),
    environment: {
      mode: 'separate_os_processes',
      api_targets: TARGETS,
      api_process_count: TARGETS.length,
      rate_limit_enabled: process.env.ENABLE_RATE_LIMIT ?? 'server_default',
      redis_used_memory: redisMem,
    },
    config: {
      riders: RIDERS,
      target_pps: TARGET_PPS,
      target_duration_sec: DURATION_SEC,
      target_total_pings: totalTargetPings,
      effective_per_rider_cadence_sec: Number((RIDERS / TARGET_PPS).toFixed(2)),
    },
    outcomes: {
      elapsed_sec: Number(elapsedSec.toFixed(2)),
      pings_ok: okCount,
      pings_err: errCount,
      rate_limited_429: r429Count,
      achieved_pps: Number((okCount / Math.max(0.1, elapsedSec)).toFixed(1)),
      error_rate_pct: Number(((errCount / Math.max(1, okCount + errCount)) * 100).toFixed(4)),
      stale_packet_rejected: staleRes.accepted === false,
      fresh_nearby_riders_found: nearest.length,
    },
    latency_ms: allLat.stats(),
    generator_event_loop_lag_ms: {
      p50: Number((loopDelay.percentile(50) / 1e6).toFixed(2)),
      p95: Number((loopDelay.percentile(95) / 1e6).toFixed(2)),
      p99: Number((loopDelay.percentile(99) / 1e6).toFixed(2)),
      max: Number((loopDelay.max / 1e6).toFixed(2)),
    },
    minute_windows: windows,
    passed:
      errCount === 0 &&
      staleRes.accepted === false &&
      nearest.length > 0 &&
      okCount / Math.max(0.1, elapsedSec) >= TARGET_PPS * 0.9,
  };

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, outcomes: report.outcomes, latency_ms: report.latency_ms, redisMem }, null, 2));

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
