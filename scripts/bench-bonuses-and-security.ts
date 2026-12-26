import 'dotenv/config';
import fs from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { loadEnv, resetEnvCacheForTests } from '../src/config/env.js';
import { closeDb, getPool } from '../src/infra/db.js';
import { closeRedis, getRedis } from '../src/infra/redis.js';
import { computeDispatchJobPriority, computeSurgeMultiplier } from '../src/modules/dispatch/surge.js';
import { assertDisposableEnvironment } from './_guard.js';

/**
 * Independent Phase 11 & 13 verification script:
 * - B2 Surge multiplier > 1.0 + bounded queue priority + waiting-time aging
 * - B3 Distributed multi-instance rate limiting across 2 real API OS processes (429 + Retry-After + identity isolation)
 * - M1 Role matrix & IDOR checks (customer, restaurant, rider, demo_admin, unauth)
 */
const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const PORTS = [3211, 3212];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function startApi(port: number): ChildProcess {
  return spawn(process.execPath, ['dist/src/server.js'], {
    env: {
      ...process.env,
      DATABASE_URL: TEST_DB,
      DATABASE_DIRECT_URL: TEST_DB,
      REDIS_URL: TEST_REDIS,
      JWT_SECRET: 'bonus-sec-signing-secret-at-least-32-chars!',
      ENABLE_EVAL_HOOKS: 'true',
      ENABLE_RATE_LIMIT: 'true',
      ENABLE_SURGE: 'true',
      ENABLE_BATCHING: 'true',
      ENABLE_DEMO_ADMIN: 'true',
      PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
      RUN_WORKER_IN_API: 'false',
      CHECK_WORKER_HEALTH: 'false',
      LOG_LEVEL: 'error',
      PORT: String(port),
    },
    stdio: 'ignore',
  });
}

async function waitHealth(baseUrl: string) {
  for (let i = 0; i < 40; i++) {
    try { if ((await fetch(`${baseUrl}/health`)).status === 200) return; } catch { /* retry */ }
    await sleep(250);
  }
  throw new Error(`${baseUrl} failed to start`);
}

async function main() {
  assertDisposableEnvironment({ databaseUrl: TEST_DB, redisUrl: TEST_REDIS, scriptName: 'bench-bonuses-and-security' });
  resetEnvCacheForTests();
  process.env.DATABASE_URL = TEST_DB;
  process.env.DATABASE_DIRECT_URL = TEST_DB;
  process.env.REDIS_URL = TEST_REDIS;
  process.env.JWT_SECRET = 'bonus-sec-signing-secret-at-least-32-chars!';
  process.env.LOG_LEVEL = 'error';
  loadEnv();

  await getRedis().flushdb();
  await getPool().query(`TRUNCATE TABLE rider_sessions, orders, assignments, dispatch_offers, batches, riders, restaurants, users CASCADE`);

  const procs = PORTS.map(startApi);
  const urls = PORTS.map((p) => `http://127.0.0.1:${p}`);

  try {
    await Promise.all(urls.map(waitHealth));

    // B2 Surge formula & bounded aging checks
    const lowSurge = computeSurgeMultiplier(1, 10);
    const highSurge = computeSurgeMultiplier(10, 2);
    const pBase = computeDispatchJobPriority({ basePriority: 10, surgeMultiplier: 1.0, waitSeconds: 0, enableSurge: true });
    const pHigh = computeDispatchJobPriority({ basePriority: 10, surgeMultiplier: 2.0, waitSeconds: 0, enableSurge: true });
    const pAged = computeDispatchJobPriority({ basePriority: 10, surgeMultiplier: 1.0, waitSeconds: 90, enableSurge: true });
    const pCapped = computeDispatchJobPriority({ basePriority: 10, surgeMultiplier: 2.0, waitSeconds: 300, enableSurge: true });
    const b2Ok = lowSurge.multiplier === 1.0 && highSurge.multiplier === 2.0 && pBase === 10 && pHigh > pBase && pAged > pBase && pCapped === 15;

    // B3 Multi-instance distributed rate limiting on POST /api/support/ask (20/min/actor)
    const actors = (await (await fetch(`${urls[0]}/api/eval/actors`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ riders: 1, restaurants: 1, customers: 2, near: { lat: 28.6139, lng: 77.209 }, rider_capacity: 2 }),
    })).json()) as { riders: Array<{ id: string; token: string }>; restaurants: Array<{ id: string; token: string }>; customers: Array<{ id: string; token: string }> };

    const c1 = actors.customers[0]!;
    const c2 = actors.customers[1]!;
    const rest = actors.restaurants[0]!;
    const o1 = (await (await fetch(`${urls[0]}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${c1.token}`, 'idempotency-key': `sec-o1-${Date.now()}` },
      body: JSON.stringify({ restaurant_id: rest.id, total: 199, delivery: { lat: 28.62, lng: 77.21 } }),
    })).json()) as { id: string };

    let got429 = false;
    let hasRetryAfter = false;
    for (let i = 0; i < 24; i++) {
      // Alternate across BOTH API OS processes (proves Redis-shared distributed counter!)
      const target = urls[i % 2]!;
      const r = await fetch(`${target}/api/support/ask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${c1.token}` },
        body: JSON.stringify({ order_id: o1.id, question: 'where is my order?' }),
      });
      if (r.status === 429) {
        got429 = true;
        hasRetryAfter = Boolean(r.headers.get('retry-after'));
        break;
      }
    }

    // Identity isolation: c2 on c1's order returns 403 (NOT 429 from c1's bucket!)
    const c2Cross = await fetch(`${urls[1]}/api/orders/${o1.id}`, {
      headers: { authorization: `Bearer ${c2.token}` },
    });
    const unauth = await fetch(`${urls[0]}/api/orders/${o1.id}`);
    const riderAdminProbe = await fetch(`${urls[0]}/api/admin/ops/snapshot`, {
      headers: { authorization: `Bearer ${actors.riders[0]!.token}` },
    });
    const c2Support = await fetch(`${urls[0]}/api/support/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${c2.token}` },
      body: JSON.stringify({ order_id: o1.id, question: 'where is my order?' }),
    });

    const report = {
      artifact_schema: 'tomato-bonus-security-v1',
      audited_at: new Date().toISOString(),
      environment: 'Local isolated 2× Fastify API OS processes + Redis 8 + PG 18',
      b2_surge_and_aging: {
        low_multiplier: lowSurge.multiplier,
        high_multiplier: highSurge.multiplier,
        priority_base: pBase,
        priority_high_surge: pHigh,
        priority_aged_90s: pAged,
        priority_capped_max: pCapped,
        passed: b2Ok,
      },
      b3_distributed_rate_limit: {
        cross_instance_429_triggered: got429,
        retry_after_header_present: hasRetryAfter,
        second_actor_not_throttled_and_idor_blocked_403: c2Support.status === 403,
        passed: got429 && hasRetryAfter && c2Support.status === 403,
      },
      m1_role_matrix_and_idor: {
        unauth_order_read_401: unauth.status === 401,
        cross_customer_read_403: c2Cross.status === 403,
        rider_admin_overview_403: riderAdminProbe.status === 403,
        passed: unauth.status === 401 && c2Cross.status === 403 && riderAdminProbe.status === 403,
      },
      passed: b2Ok && got429 && hasRetryAfter && c2Support.status === 403 && unauth.status === 401 && c2Cross.status === 403 && riderAdminProbe.status === 403,
    };

    fs.mkdirSync('docs/benchmarks', { recursive: true });
    fs.writeFileSync('docs/benchmarks/local-bonus-security.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    if (!report.passed) process.exitCode = 1;
  } finally {
    for (const p of procs) p.kill('SIGTERM');
    await closeRedis().catch(() => {});
    await closeDb().catch(() => {});
  }
}

main().catch(async (err) => {
  console.error(err);
  await closeRedis().catch(() => {});
  await closeDb().catch(() => {});
  process.exit(1);
});
