# Tomato Live — Technical Walkthrough Guide

This guide maps the core architecture invariants and evaluator walkthrough questions directly to the real implementation files and tests in this repository.

---

## 1. How Double Assignment Is Prevented
**Invariant:** At most **one** live `PENDING` offer and **one** `ACTIVE` assignment may ever exist for an order — even when many workers dispatch concurrently or multiple accept requests race simultaneously.

**Double-layer enforcement:**
1. **Strict Global Row-Lock Ordering** across every mutation path (`orders (id ASC) → riders (id ASC) → dispatch_offers (id ASC) → assignments (id ASC)`):
   - Dispatch reservation: `src/modules/dispatch/service.ts` (`dispatchOrder`)
   - Acceptance: `src/modules/dispatch/service.ts` (`acceptOffer`)
   - Expiration & Decline: `src/modules/dispatch/service.ts` (`expireOffer`, `declineOffer`)
   - Cancellation & Delivery: `src/modules/orders/service.ts` (`updateOrderStatus`)
   - Admin Reassign: `src/modules/admin/routes.ts` (`POST /api/admin/orders/:id/reassign`)
   - Because every path locks `orders` first, competing workers serialize on the order row; losers re-read `dispatch_status !== 'WAITING'` and exit cleanly as `NOOP`.
2. **Database-Level Partial Unique Indexes** (`src/db/schema.ts`):
   - `uq_one_pending_offer_per_order`: `UNIQUE (order_id) WHERE state = 'PENDING'`
   - `uq_one_active_assignment_per_order`: `UNIQUE (order_id) WHERE state = 'ACTIVE'`
3. **Proof Test:** `tests/integration/phase2.test.ts` launches 20 concurrent `dispatchOrder()` calls for one order (exactly 1 pending offer) and 10 parallel `acceptOffer()` calls for one offer (exactly 1 active assignment).

---

## 2. How Rider Capacity Remains Correct Under Concurrency
**Invariant:** `active_count >= 0`, `reserved_count >= 0`, and `active_count + reserved_count <= capacity` at all times, with zero counter drift relative to actual `PENDING` offers and `ACTIVE` assignments.

**Implementation:**
- PostgreSQL `CHECK` constraints (`chk_rider_capacity`, `chk_rider_counts_nonneg`, `chk_rider_within_capacity`) in `src/db/schema.ts`.
- Reserve-at-offer, convert-at-accept, release-exactly-once-at-expiry/decline/cancel/deliver inside short ACID transactions.
- Conditional SQL guards (`WHERE active_count + reserved_count < capacity` with `.returning()` check on reserve; `WHERE reserved_count >= 1` / `active_count >= 1` on release).
- Live SQL drift auditor: `checkDispatchInvariants()` in `src/modules/dispatch/service.ts` (surfaced continuously in `reconciler.ts`, `/metrics`, and `/api/admin/ops/snapshot`).
- **Proof Test:** `tests/integration/phase2.test.ts` races 10 orders simultaneously for a single rider's last slot (exactly 1 reservation created; 0 overruns).

---

## 3. What Happens When a Rider Accepts After the 30-Second Timeout
**Invariant:** An expired offer can **never** be resurrected, and its reserved capacity slot is released exactly once.

**Why we never trust timers or `NOW()`:**
- `pg-boss` delayed expiry jobs are *scheduling hints* that can run late under load.
- PostgreSQL `NOW()` freezes at transaction start time (stale after waiting on row locks).
- `acceptOffer()` (`src/modules/dispatch/service.ts`) checks **`SELECT clock_timestamp()` *after* acquiring locks** (`orders → riders → dispatch_offers`).

**Exact inline-expiry sequence:**
1. Detects `now >= offer.expiresAt` while `offer.state === 'PENDING'`.
2. Marks offer `EXPIRED`, decrements `riders.reserved_count`, restores order to `WAITING` (if still `READY`), and enqueues the next `dispatch.order` job inside the **same transaction**.
3. **Commits** the transaction (never rolls back intended expiration side effects!), *then* throws `409 OFFER_EXPIRED`.
4. When the delayed `dispatch.offer-expire` job runs later, it sees `state !== 'PENDING'` and exits as a safe `NOOP`.
5. `GET /api/riders/:id/offers` also filters `expires_at > clock_timestamp()`.
- **Proof Test:** `tests/integration/phase2.test.ts` (late accept after deadline + duplicate `expireOffer()` + next rider auto-offer).

---

## 4. How High-Frequency Location Writes Scale
- **Decoupled from PostgreSQL write path:** `POST /api/riders/:id/location` (`src/modules/locations/service.ts`) executes **one atomic Valkey/Redis Lua round-trip** (`RECORD_PING_LUA` in `src/modules/locations/geoScripts.ts`):
  - Reads authoritative server `TIME` (no cross-container clock skew).
  - Writes longitude-first `GEOADD riders:geo lng lat riderId` (`O(log N)`).
  - Updates `ZADD riders:heartbeat nowMs riderId` and `HSET riders:meta:{id}` (TTL 3600s).
  - Publishes compact update to `channel:ops:dispatch`.
- **Throttled PostgreSQL snapshot:** Uses `SET riders:last_db_flush:{id} 1 EX 15 NX` so each rider hits PostgreSQL at most once every 15 seconds (fallback only).
- **Race-safe offline eviction:** `EVICT_IF_STALE_LUA` re-checks `TIME` and `ZSCORE` atomically before deleting from `riders:geo` — so a periodic sweep can never delete a rider who just submitted a fresh ping.
- **Coordinate validation:** Strictly enforces EPSG:3857 `[-85.05112878, +85.05112878]` latitude bounds so bad pings return `422`, never a `500` from Valkey.

---

## 5. Why Dispatch Runs Outside the HTTP Request
- Marking an order `READY` (`POST /api/orders/:id/status` in `src/modules/orders/service.ts`) updates the order row and enqueues `dispatch.order` via **`pg-boss` `fromDrizzle(tx, sql)` inside the exact same ACID transaction**.
- Eliminates the classic dual-write bug (DB commits, process crashes before broker publish → stranded order).
- Avoids holding HTTP threads open during geo-queries, candidate loops, or retry backoff.
- `LISTEN/NOTIFY` wakes workers immediately (`<10ms`), with `notifyPollingIntervalSeconds: 1` and `burstWhenBatchFull: true` (`src/modules/dispatch/worker.ts`), plus the 15s safety-net reconciler (`src/modules/dispatch/reconciler.ts`).
- **Proof Test:** `tests/integration/phase2.test.ts` verifies forced rollback removes both the `READY` status and the `pgboss.job` row, and worker stop/restart recovers queued orders cleanly.

---

## 6. How Signed Payment Webhook Replay & Forgery Are Handled
Implemented in `src/modules/payments/routes.ts`, `signature.ts`, and `service.ts`:
- **Encapsulated raw-body parser:** `addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 64 * 1024 })` scoped exclusively to the webhook plugin (zero memory overhead on other routes).
- **Verify BEFORE parsing JSON:** Strictly parses `t=<digits>,v1=<64-hex>` (blocks `Buffer.from` silent hex truncation), checks `|now - t| <= 300s` (blocks stale/future replays with `401`), compares `HMAC-SHA256(secret, "<t>.<rawBodyBytes>")` via `crypto.timingSafeEqual`.
- **Exact monetary match:** Converts amounts via `BigInt` minor units (`src/modules/orders/money.ts`) — zero floating-point drift. Rejects under/overpayment (`422`) and preserves forensic audit rows (`REJECTED_AMOUNT`).
- **Idempotency vs conflict:** `payment_events.provider_event_id UNIQUE` + raw SHA-256 `payload_hash`. Identical redelivery → `200 { duplicate: true }` (zero double effects); reused `id` with modified payload → `409 WEBHOOK_EVENT_CONFLICT`. Distinct event IDs for already-paid orders → safely ignored (`already_paid: true`). Cancelled orders are never resurrected (`REFUND_PENDING`).
- **Unpaid acceptance gate:** `payment.succeeded` updates `payment_status = 'SUCCEEDED'` only; restaurant must still explicitly call `ACCEPTED`.

---

## 7. How SSE Reconnects & Recovers After Failures
Implemented in `src/modules/tracking/sseHub.ts` and `src/modules/tracking/routes.ts`:
- **Single shared Valkey Pub/Sub socket** with ref-counted `SUBSCRIBE`/`UNSUBSCRIBE` (hundreds/thousands of SSE clients share 1 Redis TCP connection).
- **Subscribe-before-snapshot bootstrap:** Subscribes and buffers events *before* querying the authoritative PostgreSQL+Valkey snapshot, then replays only buffered events with `version >= snapshot.version`.
- **Pub/Sub disconnect recovery:** On subscriber `'ready'` reconnect, `sseHub` re-subscribes all active channels and triggers a fresh authoritative `snapshot` emit on every client (verified by fault-injection test in `tests/integration/phase5-reliability.test.ts`).
- **Active offline detection:** A 2s heartbeat check detects riders silent `> 60s` *without* waiting for another GPS ping, emitting `rider_offline` (marking last known coords `is_stale: true`) and `eta_seconds: null`.
- **Auth safety:** Supports `Authorization: Bearer <jwt>` (`fetch` streaming) or single-use 20s Valkey ticket (`POST /api/orders/:id/track-ticket`, consumed atomically via `GETDEL`). Mid-stream JWT expiry emits `auth_expired` and closes cleanly.
- **No location leakage:** `locations/service.ts` publishes only to currently `ACTIVE` assignments, and `tracking/routes.ts` re-checks `event.rider_id === currentRiderId`.

---

## 8. How AI Answers Are Grounded (and Never Invent Status)
Implemented in `src/modules/support/`:
1. **Pre-LLM authorization:** Ownership check executes *before* any LLM call (`403` blocks IDOR).
2. **Closure-bound read-only tools** (`tools.ts`): 5 executors (`get_order_details`, `get_order_timeline`, `get_rider_location`, `calculate_eta`, `classify_delay_reason`) locked to `authorizedOrderId` inside closure memory — injected cross-order `order_id` args are rejected.
3. **Gemini 3.x multi-turn safety** (`llm.ts`): Uses `@google/genai`, preserves exact `response.candidates[0].content` (`thoughtSignature` + `call.id`) across tool turns, enforces `AI_TIMEOUT_MS` and `AI_MAX_TOOL_ITERATIONS`.
4. **Post-generation grounding guard** (`groundingGuard.ts`): Validates final text against authoritative facts (contradictory status/payment/rider claims, fabricated ETA/coordinates, secret leakage). On violation, timeout, quota `429`, or API error, transparently returns `provider: "deterministic-fallback"` built from the same 5 verified tools.
5. **Structured fields (`order_status`, `payment_status`, `eta_seconds`, `delay_reason`)** always come from PostgreSQL/Valkey, never LLM prose.

---

## 9. How Route-Aware Two-Order Batching Works
Implemented in `src/modules/dispatch/batching.ts` and integrated in `dispatch/service.ts` (`ENABLE_BATCHING=true`):
- Evaluates pairing a `READY` order `B` with a rider's existing `ACTIVE` order `A` (`capacity >= 2`):
  1. Pickup proximity `<= 0.5 km`.
  2. Enumerates all legal pickup-before-dropoff permutations (`6` when `A` is `READY`, `3` when `A` is `PICKED_UP`).
  3. Detour ratio `<= 1.35×` vs sum of solo routes.
  4. Added ETA delay on `A <= 600s`.
- **Revalidated at acceptance** under sorted multi-order lock order (`orders (id ASC) → riders → dispatch_offers → assignments`).
- Creates a `batches` record (`route_stops_json`, `detour_ratio`) only upon acceptance. Delivering or cancelling one member prunes its stops; when zero active assignments remain, the batch marks `COMPLETED`.

---

## 10. How the System Handles the Official Evaluation Workload (100 Riders / 300 Orders in 120s)
- **Workload math:** `2.5 orders/s` creation, `20 pings/s` GPS ingestion, `200` concurrent capacity slots (`100 riders × 2`).
- **Actor isolation under single IP:** `src/infra/rateLimit.ts` keys Valkey rate-limit buckets by `jwt.sub` (falling back to IP), so 400+ actors from one evaluator IP never exhaust each other's quotas.
- **Burst throughput:** `pg-boss` `burstWhenBatchFull: true` + `localConcurrency: 8` + `LISTEN/NOTIFY` handles bursts with sub-second `READY`-to-offer latency.
- **Reproducible proof:** Run `pnpm exec tsx scripts/simulate.ts --scenario=eval` (results saved under `reports/`). See `README.md` for actual measured tables.
