# Tomato Live — 20-Minute Technical Walkthrough Guide

Concise, source-backed answers to the core backend engineering questions for the Round 2 walkthrough.

## 1. How do you prevent double assignment?
- **Async single-writer path:** Orders are marked `READY` inside a DB transaction that enqueues a `pg-boss` job (`dispatch.order`) via a transactional outbox — dispatch **never** runs inside the HTTP request.
- **Database uniqueness + row locking:**
  - Partial unique index `uq_one_active_assignment_per_order` on `assignments(order_id) WHERE state = 'ACTIVE'`.
  - Partial unique index `uq_one_pending_offer_per_order` on `dispatch_offers(order_id) WHERE state = 'PENDING'`.
  - Fixed global lock ordering (`orders` → `riders` → `dispatch_offers` → `assignments`) inside `withDeadlockRetry()` (bounded retry on `40P01`/`40001`).
- **Evidence:** `10,750 / 10,750` real PostgreSQL concurrent race schedules (`docs/benchmarks/concurrency-verification.json`) and `0` double assignments across all live Azure & CI `300`-order runs.

## 2. How is concurrent last-slot contention resolved?
- Before creating an offer, the dispatcher locks the candidate `riders` row (`FOR UPDATE`) and checks `active_count + reserved_count < capacity`.
- Capacity is **reserved atomically** (`reserved_count + 1`) at offer time — not merely at accept time — and backed by PostgreSQL `CHECK` constraints (`0 <= active_count`, `0 <= reserved_count`, `active_count + reserved_count <= capacity`).
- When two orders race for a rider's last slot, the winner commits `reserved_count = capacity`, and the loser immediately moves to the next nearest eligible rider.
- **Evidence:** Profile A saturation (`docs/benchmarks/local-profiles-abc.json`) held `300 READY` orders against `100` capacity-`2` riders: exact **`200` slots occupied**, **`100` orders waiting safely**, then drained to **`300/300` delivered** with `0` capacity violations and `0` historical sweep-line overlaps (`historicalCapacityIntervalViolations = 0`).

## 3. What happens when a rider accepts after the 30-second timeout?
- `acceptOffer()` evaluates the deadline using **PostgreSQL `clock_timestamp()`** (never Node's `Date.now()`).
- If `clock_timestamp() >= expires_at`, the transaction **commits** the expiry transition (`PENDING → EXPIRED`), decrements `reserved_count`, enqueues the next `dispatch.order` job (inline cascade), **and only then** returns `HTTP 409 OFFER_EXPIRED`.
- Because expiry is committed before throwing, a late accept can never leave an offer stuck `PENDING`.
- **Evidence:** Profile B (`docs/benchmarks/local-profiles-abc.json`) intentionally ignored `4` offers past the real 30s TTL → all `4` expired, all `4` late accepts returned `409`, and all `40/40` orders delivered.

## 4. How does five-second GPS ingestion scale?
- **Valkey/Redis GEO hot path:** `POST /api/riders/:id/location` executes a single atomic Lua script (`RECORD_PING_LUA` in `src/modules/locations/geoScripts.ts`) using **Valkey server `TIME`**:
  - Validates optional `client_timestamp_ms` (rejects future skew `> 60s`, drops duplicate/out-of-order/expired packets without reviving offline riders).
  - Writes `GEOADD riders:geo` (longitude first), updates `riders:heartbeat` ZSET, updates rider metadata hash, and publishes telemetry.
- **Zero per-ping PostgreSQL writes:**
  - Fallback snapshots are queued in a bounded in-memory map (`pendingSnapshots`) and flushed in bulk via a single `UPDATE ... FROM unnest(...)` SQL statement (15s per-rider throttle), plus bulk `rider_sessions` heartbeats.
  - Brand-new eval riders are primed to `riders:active_orders:<id> = '__none__'` in a single Redis pipeline so idle riders trigger zero PG queries.
  - Cold-cache misses on active-order fanout are single-flighted so burst pings never stampede PG.
- **Offline detection:** Riders silent for `> 60s` (`RIDER_OFFLINE_SECONDS=60`) are excluded on search and evicted atomically by `EVICT_IF_STALE_LUA`.

## 5. How do Redis/Valkey and PostgreSQL stay consistent?
- **PostgreSQL is always the source of truth** for orders, payments, offers, assignments, capacity counters, and durable `order_events`.
- **Valkey is derived, reconstructable live state** (GEO, heartbeat ZSET, pub/sub channels, short-TTL caches, rate-limit counters).
- If Valkey is flushed (`FLUSHDB`) or restarts:
  - Active assignments/orders are unaffected in PG.
  - The next GPS ping from each rider re-populates `riders:geo` and `riders:heartbeat` automatically (`bench-faults-300.ts`: `300/300` delivered across `SIGKILL` + `FLUSHDB` with `0` lost orders and `17/17` invariants = `0`).
  - SSE streams automatically re-subscribe and emit an authoritative PG-hydrated `snapshot` on reconnect.

## 6. How is payment webhook security & replay handled?
- Fastify captures exact **raw request bytes (`Buffer`)** before JSON parsing on `POST /api/payments/webhook`.
- Verifies `X-Signature: t=<unix_seconds>,v1=<hex>` using `crypto.timingSafeEqual` against `HMAC-SHA256(secret, "<t>.<rawBody>")` within `±300s` tolerance.
- Uses `BigInt` minor-unit monetary equality against authoritative `orders.total_minor`.
- Idempotency ledger (`payment_events.provider_event_id`) returns `HTTP 200 { duplicate: true }` on exact same-payload replay and `HTTP 409` on conflicting payload reuse with the same event ID.
- Restaurant `ACCEPTED` transition is strictly gated by `payment_status = 'SUCCEEDED'` (never auto-skipped inside the webhook).

## 7. How do AI support answers remain grounded?
- `POST /api/support/ask` enforces strict customer/order ownership (`403` on IDOR).
- Gathers authoritative facts through **13 read-only, ownership-bound tools** (order, items, payment, delivery, timeline, rider location, ETA, delay classifier, incidents, complaints, refund status/eligibility).
- Every model response passes a **post-generation grounding guard** (`src/modules/support/groundingGuard.ts`, verified by `109/109` EN+Hinglish adversarial unit tests) that blocks contradictory lifecycle statuses, payment lies, invented ETAs (`ETA is <n> min`, `<n> min me`, `aadha ghanta`), invented coordinates, refund promises without approved/refunded records, and secret patterns.
- If the provider times out, fails, or is rejected by the guard, the API transparently falls back to a deterministic tool-authored answer.

## 8. How does the system recover from failures?
- **Worker crash (`SIGKILL`):** Uncommitted PG transactions roll back cleanly; `pg-boss` leases expire and another worker picks up the job.
- **Safety-net reconciler (`src/modules/dispatch/reconciler.ts`):** Every `15s`, recovers overdue `PENDING` offers, requeues stranded `READY + WAITING` orders (skipping already-queued jobs), evicts stale GEO members, handles offline assigned riders (auto-reassign pre-pickup; flag for review post-pickup), refreshes zone surge, and runs the **17-check SQL invariant audit**.
- **SSE reconnect:** Supports bounded `Last-Event-ID` durable replay (up to `50` missed `order_events`, strictly verified to belong to `order_id` to block cross-order cursor probing) followed by an authoritative `snapshot`.

## 9. How do the three bonus features work?
- **B1 Route-aware batching:** Pairs at most `2` compatible orders per rider (collinear pickup/drop-off radii, detour caps, optimal legal stop sequence), **revalidates compatibility under lock at accept time** (returning `409 BATCH_INCOMPATIBLE` and re-dispatching cleanly if the rider moved), and completes/prunes batches automatically when the last active order finishes (`216/300` batched live on Azure `f6f7b36`).
- **B2 Surge-aware assignment:** Computes zone demand/supply ratio (`1.0–2.0×`) stored in Valkey (`60s` TTL) without mutating customer order totals; boosts queue dispatch priority (`0..4` surge + `0..4` waiting-time aging per `15s`, capped `+5` / max `15`) across initial `READY`, retries, `wakeNearby` (`asc(readyAt)`), and `reconciler` — **preserving strict nearest-eligible-rider (`distanceKm`) selection**.
- **B3 Rate limiting:** Distributed Valkey-backed limits per actor/IP (`x-ratelimit-*` headers, `429` + `Retry-After`) tuned so `100r/300o` official benchmarks experience zero throttling while protecting login, register, eval provisioning, and AI support.

## 10. Key trade-offs made and why
- **PostgreSQL-backed `pg-boss` over Kafka/RabbitMQ:** Keeps order state transition and dispatch job enqueue inside **one ACID transaction** (eliminates dual-write bugs and extra broker ops on a single-city 50k/day footprint).
- **Single-socket ref-counted Valkey Pub/Sub over per-client Redis connections:** `1,000` concurrent SSE viewers share `1` Redis TCP socket (`+7–26 MB` RSS delta).
- **Haversine × road factor (`1.25`) ÷ speed (`20 km/h`) over external maps APIs:** Deterministic, zero rate limits, zero external outages during live judging; transparently disclosed in every tracking snapshot.
- **No single-call `eval_scope` isolation:** Separate-call `/api/eval/actors` provisioning must allow independently created actors to interact without undocumented tenant headers. Instead, abandoned pre-pickup fixtures are retired via authorized cancellation APIs.
