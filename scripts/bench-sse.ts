import 'dotenv/config';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { buildApp } from '../src/app.js';
import { loadEnv, resetEnvCacheForTests } from '../src/config/env.js';
import { closeDb, getPool } from '../src/infra/db.js';
import { closeRedis, getRedis } from '../src/infra/redis.js';
import { signWebhookPayload } from '../src/modules/payments/signature.js';
import { assertDisposableEnvironment } from './_guard.js';

/**
 * Real concurrent SSE scalability & isolation benchmark (50 / 100 / 300 subscribers).
 * Measures connection success, snapshot latency, cross-order isolation, and RSS memory.
 */
const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_live_test';
const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const TIERS = [50, 100, 300];

function pct(vals: number[]) {
  if (!vals.length) return { count: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const s = [...vals].sort((a, b) => a - b);
  const pick = (p: number) => Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!);
  return { count: s.length, p50: pick(50), p95: pick(95), p99: pick(99), max: Math.round(s[s.length - 1]!) };
}

async function runTier(baseUrl: string, count: number) {
  const memBeforeMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  const res = await fetch(`${baseUrl}/api/eval/actors`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ riders: 1, restaurants: 1, customers: count, near: { lat: 23.0225, lng: 72.5714 }, rider_capacity: 2 }),
  });
  const actors = (await res.json()) as {
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  };
  const rest = actors.restaurants[0]!;

  // Create `count` distinct orders (batched 25 at a time)
  const orders: Array<{ id: string; token: string }> = [];
  for (let i = 0; i < count; i += 25) {
    const slice = actors.customers.slice(i, i + 25);
    const created = await Promise.all(
      slice.map(async (c, idx) => {
        const r = await fetch(`${baseUrl}/api/orders`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${c.token}`, 'idempotency-key': `sse-${count}-${i + idx}-${Date.now()}` },
          body: JSON.stringify({ restaurant_id: rest.id, total: 200, delivery: { lat: 23.03, lng: 72.58 } }),
        });
        const j = (await r.json()) as { id: string };
        return { id: j.id, token: c.token };
      }),
    );
    orders.push(...created);
  }

  // Open `count` simultaneous SSE streams & measure snapshot latency + cross-order isolation
  const controllers: AbortController[] = [];
  const snapLatencies: number[] = [];
  let connected = 0;
  let crossLeaks = 0;

  await Promise.all(
    orders.map(async (o) => {
      const ac = new AbortController();
      controllers.push(ac);
      const t0 = performance.now();
      const s = await fetch(`${baseUrl}/api/orders/${o.id}/track`, {
        headers: { authorization: `Bearer ${o.token}` },
        signal: ac.signal,
      });
      if (s.status !== 200 || !s.body) return;
      const reader = s.body.getReader();
      const { value } = await reader.read();
      const txt = new TextDecoder().decode(value);
      if (txt.includes('event: snapshot')) {
        connected += 1;
        snapLatencies.push(performance.now() - t0);
        if (!txt.includes(o.id)) crossLeaks += 1;
      }
      void reader.cancel().catch(() => {});
    }),
  );

  // Trigger a live payment event on order 0 and verify SSE delivers it cleanly
  const o0 = orders[0]!;
  const liveAc = new AbortController();
  const liveStream = await fetch(`${baseUrl}/api/orders/${o0.id}/track`, {
    headers: { authorization: `Bearer ${o0.token}` },
    signal: liveAc.signal,
  });
  const liveReader = liveStream.body!.getReader();
  await liveReader.read(); // initial snapshot
  const tEv = performance.now();
  const rawWh = Buffer.from(JSON.stringify({ id: `evt_sse_${count}_${Date.now()}`, type: 'payment.succeeded', data: { order_id: o0.id, amount: 200 } }));
  await fetch(`${baseUrl}/api/payments/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature': signWebhookPayload('whsec_aiopen_r2_test', rawWh.toString('utf8')).header },
    body: rawWh,
  });
  const evChunk = await liveReader.read();
  const evLatencyMs = Math.round(performance.now() - tEv);
  const evText = new TextDecoder().decode(evChunk.value);
  liveAc.abort();
  for (const ac of controllers) ac.abort();

  const memAfterMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  return {
    subscribers: count,
    connected,
    connection_success_rate: Number((connected / count).toFixed(4)),
    cross_order_leaks: crossLeaks,
    snapshot_latency_ms: pct(snapLatencies),
    sample_event_propagation_ms: evText.includes(o0.id) ? evLatencyMs : null,
    rss_before_mb: memBeforeMb,
    rss_after_mb: memAfterMb,
    rss_delta_mb: memAfterMb - memBeforeMb,
  };
}

async function main() {
  resetEnvCacheForTests();
  assertDisposableEnvironment({ databaseUrl: TEST_DB, redisUrl: TEST_REDIS, scriptName: 'bench-sse' });
  process.env.DATABASE_URL = TEST_DB;
  process.env.DATABASE_DIRECT_URL = TEST_DB;
  process.env.REDIS_URL = TEST_REDIS;
  process.env.JWT_SECRET = 'sse-stress-benchmark-signing-secret-32chars!!';
  process.env.ENABLE_EVAL_HOOKS = 'true';
  process.env.ENABLE_RATE_LIMIT = 'false';
  process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
  process.env.LOG_LEVEL = 'silent';
  loadEnv();

  await getRedis().flushdb();
  await getPool().query(`
    TRUNCATE TABLE refund_events, refunds, complaint_evidence, support_messages, support_conversations,
      incident_events, incidents, notifications, order_reviews, favourite_restaurants, customer_addresses,
      menu_items, rider_sessions, payment_events, idempotency_keys, order_events, assignments,
      dispatch_offers, orders, batches, riders, restaurants, users CASCADE;
  `);

  const app = await buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 3000}`;

  const tiers = [];
  for (const t of TIERS) {
    tiers.push(await runTier(baseUrl, t));
  }

  const report = {
    artifact_schema: 'tomato-sse-stress-v1',
    audited_at: new Date().toISOString(),
    environment: 'Local isolated loopback (single Node.js 22 Fastify process + Valkey 8 Pub/Sub + PostgreSQL 17)',
    rate_limit_enabled_for_bench: false,
    tiers,
    reproduction_command: 'pnpm exec tsx scripts/bench-sse.ts',
  };
  fs.mkdirSync('docs/benchmarks', { recursive: true });
  fs.writeFileSync('docs/benchmarks/local-sse-stress.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));

  await app.close();
  await closeRedis();
  await closeDb();
}

main().catch(async (err) => {
  console.error(err);
  await closeRedis().catch(() => {});
  await closeDb().catch(() => {});
  process.exit(1);
});
