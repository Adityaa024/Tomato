# Tomato Live — Technical Walkthrough Preparation

Grounded strictly in the actual repository source files.

1. **How do you prevent double assignment?**  
   Every offer acceptance (`src/modules/dispatch/service.ts`) executes inside a PostgreSQL transaction using strict global lock ordering (`orders` sorted ASC → `riders` → `dispatch_offers` → `assignments` → `batches`) with `SELECT ... FOR UPDATE`, guarded by partial unique indexes (`assignments` `WHERE state = 'ACTIVE'`, `dispatch_offers` `WHERE state = 'PENDING'` in `src/db/schema.ts`). Concurrent `accept` requests serialize on the row locks: only the first succeeds (`200`), subsequent calls see non-`PENDING` state and return `409`.

2. **What happens when a rider accepts after the 30-second timeout?**  
   Inside the `accept` transaction, expiry is checked against PostgreSQL's **`clock_timestamp()`** (`now >= offer.expiresAt`) *after* acquiring row locks (never Node's `Date.now()`). If expired, the handler inline-expires the offer, decrements `riders.reserved_count`, enqueues immediate re-dispatch for the next nearest eligible rider, commits the release, and returns **`409 OFFER_EXPIRED`** (`src/modules/dispatch/service.ts`).

3. **How do rider location writes scale?**  
   Pings (`POST /api/riders/:id/location`) **do not** hit PostgreSQL directly on every 5 s ping. They execute a single atomic Valkey Lua script (`RECORD_PING_LUA` in `src/modules/locations/geoScripts.ts`) updating `riders:geo` (`GEOADD` longitude-first), `riders:heartbeat` (`ZADD` using Valkey server `TIME`), `last_move_ms` (stationary detection), and Pub/Sub fan-out. PostgreSQL `riders.last_lat/last_lng/last_seen_at` snapshots are throttled every `15 s` (`src/modules/locations/service.ts`).

4. **Why is asynchronous dispatch necessary?**  
   Marking an order `READY` (`POST /api/orders/:id/status`) commits the status change and enqueues a `dispatch.order` job inside the **same PostgreSQL transaction** via `pg-boss` (`fromDrizzle(tx, sql)`). The HTTP request returns in `~100–164 ms` without blocking on `GEOSEARCH` or locking competing rider rows.

5. **How is rider capacity enforced?**  
   Atomic PostgreSQL counters `riders.active_count` and `riders.reserved_count` are guarded by database **`CHECK (active_count >= 0 AND reserved_count >= 0 AND active_count + reserved_count <= capacity)`** constraints (`src/db/schema.ts`). Creating a `PENDING` offer increments `reserved_count`; accepting atomically moves `reserved → active`; declining/expiring decrements `reserved`; delivering/cancelling decrements `active`.

6. **How does payment idempotency work?**  
   `POST /api/payments/webhook` verifies raw-body HMAC-SHA256 (`X-Signature: t=<unix>,v1=<hex>`, `timingSafeEqual`, ±`300 s` replay window) before parsing JSON (`src/modules/payments/signature.ts`, `service.ts`). Each `provider_event_id` is claimed atomically via `ON CONFLICT DO NOTHING` and bound to its raw SHA-256 payload hash: exact duplicates return `duplicate: true` (or `422` if originally `REJECTED_AMOUNT`), modified payloads return `409 WEBHOOK_EVENT_CONFLICT`, and distinct event IDs serialize on the locked order row without double effects or auto-accepting.

7. **How are duplicate queue messages handled?**  
   `pg-boss` jobs use bucketed `singletonKey` deduplication (`src/infra/queue.ts`), and both `dispatchOrder()` and `expireOffer()` are strictly idempotent inside transactions — re-running against an already-`OFFERED`, `ASSIGNED`, `EXPIRED`, or `CANCELLED` order is a safe `NOOP`.

8. **How is the nearest available rider selected?**  
   `searchFreshNearbyRiders()` queries Valkey `GEOSEARCH ... BYRADIUS ... ASC`, excludes stale heartbeats (`> 60 s`) lazily evicting via `EVICT_IF_STALE_LUA`, filters PostgreSQL rows with `active_count + reserved_count < capacity`, excludes previously attempted riders, and reserves atomically inside a locked transaction (falling through to the next candidate on contention).

9. **How does offline rider detection work?**  
   Valkey stores heartbeat scores in `riders:heartbeat` using **server `TIME`** (zero Node clock skew). Riders silent `> 60 s` are excluded from `GEOSEARCH`, removed race-safely via `EVICT_IF_STALE_LUA` (re-checks `TIME` & `ZSCORE` atomically so fresh pings are never dropped), and surfaced as `RIDER_OFFLINE` on tracking SSE and AI support. A fresh ping immediately restores online eligibility and wakes nearby waiting orders.

10. **How does ETA update?**  
    `calculateEta()` (`src/modules/tracking/eta.ts`) calculates straight-line Haversine legs multiplied by `ETA_ROAD_FACTOR` (`1.25`) at `ETA_SPEED_KMH` (`20`) plus pickup/dropoff buffers. On batched orders, it chains intermediate active batch stops ahead of the target dropoff (`5c84b96`). Every live rider GPS ping recomputes and pushes an `eta` SSE frame.

11. **How does realtime tracking recover after disconnection?**  
    Backend `sseHub.ts` re-subscribes active Valkey channels on reconnect and triggers snapshot resyncs **after** `sub.subscribe()` resolves. Frontend `src/lib/sse.ts` reconnects with exponential backoff + jitter, resets per-connection `lastSeenId`, and always applies fresh authoritative `snapshot` frames from PostgreSQL.

12. **How does AI avoid inventing order status?**  
    `askOrderSupport()` (`src/modules/support/service.ts`) authorizes the order first, hard-binds the authorized `orderId` inside read-only tool closures (`tools.ts`), forces tool execution even if the LLM omits tool calls, validates every draft response through `verifyGroundedAnswer()` (`groundingGuard.ts`) against DB/Valkey facts, and falls back to deterministic tool-grounded text on timeout/error/hallucination.

13. **How does batching work?**  
    `evaluateTwoOrderBatch()` (`src/modules/dispatch/batching.ts`) checks legal 2-order stop permutations (pickup strictly before dropoff) enforcing pickup proximity (`<= 0.5 km`), detour ratio (`<= 1.35×`), and added delay (`<= 600 s`). Batch compatibility is revalidated on accept; cancelling, delivering, or admin-reassigning one order atomically locks `batches FOR UPDATE`, prunes its stops, and marks empty batches `COMPLETED`. Customer SSE redacts the other customer's ID and dropoff GPS (`5c84b96`).

14. **How does surge-aware dispatch work?**  
    `src/modules/dispatch/surge.ts` computes per-zone demand/supply ratio (waiting `READY` orders vs free online slots) cached in Valkey with a `60 s` TTL, capping multiplier at `[1.0, 2.0]` without altering order totals. Dispatch applies a **strictly transitive `150 m` proximity-bucket tie-break** preferring riders with more free slots inside the same bucket (`5c84b96`).

15. **What happens when Redis or a worker becomes unavailable?**  
    If Valkey drops during `acceptOffer`, it returns retryable **`503 LOCATION_STORE_UNAVAILABLE`** without cancelling the valid offer (`5c84b96`); tracking falls back honestly to throttled PostgreSQL snapshots labeled `postgres_fallback`. If the worker restarts, durable `pg-boss` jobs and the `15 s` reconciler automatically resume stranded `READY` orders and expired offers.

16. **How would the system scale beyond 50,000 daily orders?**  
    Horizontal stateless API pods behind a load balancer, Valkey Cluster / sharded GEO keys per city cell, read replicas for admin/history queries, multiple `pg-boss` worker replicas (safe due to row locks & `SKIP LOCKED`), and partitioned `order_events` tables.

17. **What are the current architectural limitations?**  
    Haversine ETA (no live traffic routing), single-VM Azure deployment (no HA failover), free-tier Gemini RPM cap occasionally triggering deterministic fallback, optional menu/cart UI omitted, and standalone non-demo `RiderApp` defaulting `demoPos` to Gurugram until initial profile load finishes.

18. **What did the live concurrency benchmark actually prove?**  
    See [`LIVE_BENCHMARK_REPORT.md`](LIVE_BENCHMARK_REPORT.md) and [`DISPATCH_CONCURRENCY_REPORT.md`](DISPATCH_CONCURRENCY_REPORT.md): on public Azure HTTPS, `300/300` orders delivered in `130.22 s`, `dbReadyToFirstOffer` **`p50: 33 ms / p95: 128.6 ms / p99: 220 ms`**, `123 COMPLETED / 0 ACTIVE` batches, **`0` transient and `0` final invariant violations**, and `50/50` isolated concurrent SSE subscriptions.
