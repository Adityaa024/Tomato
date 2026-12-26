import 'dotenv/config';
import fs from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { loadEnv, resetEnvCacheForTests } from '../src/config/env.js';
import { closeDb, getPool } from '../src/infra/db.js';
import { closeRedis, getRedis } from '../src/infra/redis.js';
import { searchFreshNearbyRiders } from '../src/modules/locations/service.js';
import { assertDisposableEnvironment } from './_guard.js';

/**
 * Multi-generator, multi-instance authenticated HTTP GPS benchmark:
 * 2 independent client generator OS processes -> 2 Fastify API OS processes
 * sharing PostgreSQL 18 + Redis 8, with RATE LIMITING ENABLED.
 * Removes single-Node-client undici bottleneck so real server throughput is measured.
 */
const WORKER_MODE = process.argv.includes('--worker');

if (WORKER_MODE) {
  (async () => {
    const file = process.argv.find((a) => a.startsWith('--data='))!.split('=')[1]!;
    const target = process.argv.find((a) => a.startsWith('--target='))!.split('=')[1]!;
    const items = JSON.parse(fs.readFileSync(file, 'utf8')) as Array<{ id: string; token: string; lat: number; lng: number }>;
    const lats: number[] = [];
    let rejected = 0;
    let rateLimited = 0;
    let nextIdx = 0;
    const conc = 100;
    const t0 = performance.now();
    await Promise.all(
      Array.from({ length: conc }, async () => {
        while (true) {
          const idx = nextIdx++;
          if (idx >= items.length) return;
          const r = items[idx]!;
          const p0 = performance.now();
          const resp = await fetch(`${target}/api/riders/${r.id}/location`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${r.token}` },
            body: JSON.stringify({ lat: r.lat, lng: r.lng, client_timestamp_ms: Date.now() }),
          }).catch(() => null);
          if (resp?.ok) lats.push(performance.now() - p0);
          else { rejected += 1; if (resp?.status === 429) rateLimited += 1; }
        }
      }),
    );
    const elapsedMs = performance.now() - t0;
    console.log(JSON.stringify({ accepted: lats.length, rejected, rateLimited, elapsedMs, lats }));
  })();
} else {
  const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
  const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
  const RIDERS = Number(process.argv.find((a) => a.startsWith('--riders='))?.split('=')[1] ?? 10000);
  const PORTS = [3201, 3202, 3203, 3204];
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const pct = (vals: number[]) => {
    const s = [...vals].sort((a, b) => a - b);
    const pick = (p: number) => Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! * 10) / 10;
    return { count: s.length, p50: pick(50), p95: pick(95), p99: pick(99), max: Math.round(s[s.length - 1]! * 10) / 10 };
  };

  const startApi = (port: number): ChildProcess =>
    spawn(process.execPath, ['dist/src/server.js'], {
      env: {
        ...process.env,
        DATABASE_URL: TEST_DB,
        DATABASE_DIRECT_URL: TEST_DB,
        REDIS_URL: TEST_REDIS,
        JWT_SECRET: 'horiz-gps-signing-secret-at-least-32-chars!',
        ENABLE_EVAL_HOOKS: 'true',
        ENABLE_RATE_LIMIT: 'true',
        PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
        RUN_WORKER_IN_API: 'false',
        CHECK_WORKER_HEALTH: 'false',
        LOG_LEVEL: 'error',
        PORT: String(port),
      },
      stdio: 'ignore',
    });

  (async () => {
    assertDisposableEnvironment({ databaseUrl: TEST_DB, redisUrl: TEST_REDIS, scriptName: 'bench-gps-horizontal' });
    resetEnvCacheForTests();
    process.env.DATABASE_URL = TEST_DB;
    process.env.DATABASE_DIRECT_URL = TEST_DB;
    process.env.REDIS_URL = TEST_REDIS;
    process.env.JWT_SECRET = 'horiz-gps-signing-secret-at-least-32-chars!';
    process.env.LOG_LEVEL = 'error';
    loadEnv();

    await getRedis().flushdb();
    await getPool().query(`TRUNCATE TABLE rider_sessions, orders, assignments, dispatch_offers, batches, riders, restaurants, users CASCADE`);

    const procs = PORTS.map(startApi);
    const urls = PORTS.map((p) => `http://127.0.0.1:${p}`);
    const tmpFiles: string[] = [];

    try {
      for (const u of urls) {
        for (let i = 0; i < 40; i++) {
          try { if ((await fetch(`${u}/health`)).status === 200) break; } catch { /* retry */ }
          await sleep(250);
        }
      }
      const center = { lat: 28.6139, lng: 77.209 };
      const all: Array<{ id: string; token: string; lat: number; lng: number }> = [];
      for (let done = 0; done < RIDERS; done += 500) {
        const n = Math.min(500, RIDERS - done);
        const res = (await (await fetch(`${urls[0]}/api/eval/actors`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ riders: n, restaurants: 1, customers: 1, near: center, rider_capacity: 2 }),
        })).json()) as { riders: Array<{ id: string; token: string }> };
        res.riders.forEach((r, j) => {
          const idx = done + j;
          all.push({ id: r.id, token: r.token, lat: center.lat + ((idx % 100) - 50) * 0.0005, lng: center.lng + (Math.floor(idx / 100) - 50) * 0.0005 });
        });
      }

      // Split riders across 4 independent client generator OS processes -> 4 API OS processes
      const chunkSize = Math.ceil(all.length / PORTS.length);
      const t0 = performance.now();
      const workerOutputs = await Promise.all(
        PORTS.map((port, i) => {
          const slice = all.slice(i * chunkSize, (i + 1) * chunkSize);
          const f = `reports/.tmp-gps-w${i}.json`;
          fs.mkdirSync('reports', { recursive: true });
          fs.writeFileSync(f, JSON.stringify(slice));
          tmpFiles.push(f);
          return new Promise<{ accepted: number; rejected: number; rateLimited: number; lats: number[] }>((resolve, reject) => {
            const c = spawn(process.execPath, ['--import', 'tsx', 'scripts/bench-gps-horizontal.ts', '--worker', `--data=${f}`, `--target=http://127.0.0.1:${port}`], { stdio: ['ignore', 'pipe', 'inherit'] });
            let out = '';
            c.stdout.on('data', (d) => (out += String(d)));
            c.on('exit', (code) => {
              if (code !== 0) reject(new Error(`worker ${i} exited ${code}`));
              else resolve(JSON.parse(out.trim().split('\n').pop()!));
            });
          });
        }),
      );
      const wallMs = performance.now() - t0;
      const allLats = workerOutputs.flatMap((w) => w.lats);
      const accepted = workerOutputs.reduce((s, w) => s + w.accepted, 0);
      const rejected = workerOutputs.reduce((s, w) => s + w.rejected, 0);
      const rateLimited = workerOutputs.reduce((s, w) => s + w.rateLimited, 0);
      const pps = Math.round((accepted / (wallMs / 1000)) * 10) / 10;

      // Cross-instance stale packet check (sent to instance #4 after fresh ping on instance #1)
      const probe = all[0]!;
      const staleResp = (await (await fetch(`${urls[3]}/api/riders/${probe.id}/location`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${probe.token}` },
        body: JSON.stringify({ lat: 12.0, lng: 12.0, client_timestamp_ms: Date.now() - 120_000 }),
      })).json()) as { accepted?: boolean };

      const fresh = await searchFreshNearbyRiders({ lat: center.lat, lng: center.lng, radiusKm: 5, offlineSeconds: 60 });
      const mem = (await getRedis().info('memory')).match(/used_memory_human:([^\r\n]+)/)?.[1] ?? 'unknown';

      const report = {
        artifact_schema: 'tomato-gps-horizontal-4x-v2',
        audited_at: new Date().toISOString(),
        environment: 'Local isolated 4× Fastify API OS processes + 4× client generator OS processes + shared PG 18 + shared Redis 8 (rate-limit ON)',
        api_instances: PORTS.length,
        client_generators: PORTS.length,
        rate_limit_enabled: true,
        riders: RIDERS,
        accepted_pings: accepted,
        rejected_writes: rejected,
        rate_limited_429: rateLimited,
        wall_elapsed_ms: Math.round(wallMs),
        pings_per_sec: pps,
        required_5s_cadence_pps: RIDERS / 5,
        meets_5s_cadence_target: pps >= RIDERS / 5,
        latency_ms: pct(allLats),
        cross_instance_stale_packet_rejected: staleResp.accepted === false,
        fresh_riders_in_geo: fresh.length,
        redis_used_memory: mem,
      };
      fs.mkdirSync('docs/benchmarks', { recursive: true });
      fs.writeFileSync('docs/benchmarks/local-gps-horizontal-10k.json', JSON.stringify(report, null, 2));
      console.log(JSON.stringify(report, null, 2));
    } finally {
      for (const f of tmpFiles) fs.rmSync(f, { force: true });
      for (const p of procs) p.kill('SIGTERM');
      await closeRedis().catch(() => {});
      await closeDb().catch(() => {});
    }
  })().catch(async (err) => {
    console.error(err);
    await closeRedis().catch(() => {});
    await closeDb().catch(() => {});
    process.exit(1);
  });
}
