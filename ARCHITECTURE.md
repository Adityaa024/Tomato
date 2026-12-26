# Tomato Live — Architecture & Technical Design

This document describes the production architecture, PostgreSQL & Valkey data model (`23` tables), concurrency invariants (`17` SQL checks), authorization boundaries, failure recovery, scalability trade-offs, and source-backed walkthrough answers of **Tomato Live** (`https://tomato-live.centralindia.cloudapp.azure.com`).

For setup instructions, evaluator `curl` quickstart, requirement coverage, screenshots, benchmark evidence, and the full AI usage log, see [`README.md`](README.md).

---

## 1. System Architecture

One multi-stage `node:22-alpine` Docker image (`USER node`) executes two independent runtime processes — the HTTP/SSE API server (`dist/src/server.js`) and the dedicated asynchronous dispatch worker (`dist/src/worker.js`) — behind Caddy 2 with automatic HTTPS and unbuffered Server-Sent Events (SSE).

```mermaid
flowchart LR
    Clients["Customers / Restaurants / Riders / Admin / Evaluator"] --> Caddy["Caddy 2 (HTTPS, zstd/gzip, flush_interval -1)"]
    Caddy --> SPA["React 19 + MapLibre SPA (frontend-dist)"]
    Caddy --> API["Fastify 5 API (dist/src/server.js)"]
    PSP["Mock Payment Provider"] -->|"POST /api/payments/webhook (raw HMAC-SHA256)"| API

    API -->|"ACID Transactions & Single-Query FOR UPDATE"| PG[("PostgreSQL 17 (23 Tables)")]
    API -->|"Atomic Lua GEO / Anti-Stale / Rate Limit"| VK[("Valkey 8")]
    API -->|"fromDrizzle(tx) transactional enqueue"| Q[("pg-boss v12 Queue")]

    Q -->|"LISTEN/NOTIFY + 0.5s poll (perJobResults)"| Worker["Async Dispatch Worker (dist/src/worker.js)"]
    Worker -->|"GEOSEARCH nearest eligible"| VK
    Worker -->|"Offers, Reservations, 15s Reconciler, 17 Invariants"| PG
    Worker -->|"Publish committed events"| VK

    API -->|"Order, Location & Restaurant events"| VK
    VK -->|"Ref-counted single-socket Pub/Sub (sseHub.ts)"| Hub["SSE Tracking & Replay Gateway"]
    Hub -->|"replay + snapshot + live"| Clients

    API -->|"13 closure-bound read-only tools + Vision"| Gemini["Gemini (gemini-3.5-flash-lite)"]
    API -->|"EXIF-stripped JPEG (0o600 private)"| Vol[("Docker Volume /app/data/evidence")]
```

### Runtime Separation
- **API Process (`src/server.ts`):** Handles auth (`onRequest` before Zod validation), idempotent order creation, raw-`Buffer` payment webhooks, rider GPS ingestion (`RECORD_PING_LUA` + bulk `unnest` snapshot flusher drained on graceful shutdown), offer accept/decline, SSE tracking & bounded `Last-Event-ID` replay, marketplace APIs, multimodal AI support, and simulated mock refunds. **Dispatch matching never executes inline inside an HTTP request.**
- **Worker Process (`src/worker.ts`, `src/modules/dispatch/worker.ts`):** Consumes `pg-boss` v12 queues (`dispatch.order` with `0.5s` poll/notify backstop, `WORKER_DISPATCH_BATCH_SIZE`, and **`perJobResults: true`** so batch retries affect only failed jobs; `dispatch.offer-expire`; `dispatch.wake-nearby`; `dispatch.dlq`) and executes the `15s` reconciler for overdue offers, stranded `READY + WAITING` orders, stale rider eviction (`>60s`), pre-pickup offline recovery, proactive incidents, zone surge refreshes, and the `17`-check SQL invariant audit.
- **Reverse Proxy (`deploy/azure/Caddyfile`):** Terminates TLS, serves immutable hashed `/assets/*` and `no-cache, must-revalidate` `index.html`, and disables response buffering (`flush_interval -1`, zero read/write timeout) on SSE endpoints.
- **Multi-Instance Horizontal Scaling:** Multiple stateless `api` processes share PostgreSQL 17, Valkey 8 (shared rate limits, GEO/heartbeat, Pub/Sub fanout, surge hashes), and `pg-boss` (`FOR UPDATE SKIP LOCKED`), verified across 2 API processes + 1–2 workers in GitHub Actions Linux profiling (`docs/benchmarks/linux-multiprocess-profile-summary.json`) and sustained `2,000` GPS pings/sec over 30 minutes (`docs/benchmarks/linux-gps-sustained-2000pps-30m.json`).

---

## 2. Data Model (`src/db/schema.ts` — 23 PostgreSQL Tables)

```mermaid
erDiagram
    users ||--o{ restaurants : owns
    users ||--o| riders : profile
    users ||--o{ orders : places
    users ||--o{ customer_addresses : saves
    users ||--o{ favourite_restaurants : stars
    users ||--o{ idempotency_keys : scopes
    users ||--o{ support_conversations : opens
    users ||--o{ notifications : receives

    restaurants ||--o{ menu_items : serves
    restaurants ||--o{ orders : fulfills
    restaurants ||--o{ order_reviews : receives

    riders ||--o{ assignments : executes
    riders ||--o{ dispatch_offers : receives
    riders ||--o{ batches : carries
    riders ||--o{ rider_sessions : logs

    orders ||--o{ dispatch_offers : generates
    orders ||--o{ assignments : bound_to
    orders ||--o{ payment_events : paid_by
    orders ||--o{ order_events : audits
    orders ||--o{ incidents : triggers
    orders ||--o| order_reviews : reviewed_by
    orders ||--o{ support_conversations : discussed_in
    orders ||--o{ complaint_evidence : attaches
    orders ||--o{ refunds : refunded_by

    batches ||--o{ orders : groups
    batches ||--o{ assignments : tracks
    incidents ||--o{ incident_events : audits
    refunds ||--o{ refund_events : audits
    support_conversations ||--o{ support_messages : contains
```

| # | Table | Purpose | Key Constraints & Partial Unique Indexes |
| --- | --- | --- | --- |
| 1 | `users` | Auth principals (`customer`, `restaurant`, `rider`, `admin`) | `email` unique; `CHECK role IN (...)` |
| 2 | `restaurants` | Kitchen locations, zone IDs, open state, service radius, delivery fee | `idx_restaurants_owner`, `idx_restaurants_zone` |
| 3 | `riders` | Fleet capacity counters & 15s-throttled location snapshot | `CHECK capacity BETWEEN 1 AND 10`, `CHECK active_count >= 0 AND reserved_count >= 0`, `CHECK active_count + reserved_count <= capacity` |
| 4 | `batches` | Route-aware 2-order batches, `route_stops_json`, detour ratio | `idx_batches_rider_active` (`WHERE state = 'ACTIVE'`) |
| 5 | `orders` | Lifecycle, separate `payment_status` & `dispatch_status`, `BigInt` minor units, `items_json` | `CHECK total_minor >= 0`; partial index `idx_orders_ready_waiting` |
| 6 | `dispatch_offers` | Rider offer records with `expires_at` deadline | **Partial unique index** `uq_one_pending_offer_per_order` (`WHERE state = 'PENDING'`); `idx_offers_rider_pending` |
| 7 | `assignments` | Active/historical rider assignments | **Partial unique index** `uq_one_active_assignment_per_order` (`WHERE state = 'ACTIVE'`) |
| 8 | `payment_events` | Signed webhook ledger & SHA-256 payload hashes | `provider_event_id` unique |
| 9 | `idempotency_keys` | Persistent order creation idempotency | Unique `(customer_id, operation, key)` |
| 10 | `rider_sessions` | Online/offline rider session analytics | **Partial unique index** `uq_one_open_rider_session` (`WHERE ended_at IS NULL`) |
| 11 | `order_events` | Monotonic audit log for lifecycle, recovery & bounded SSE replay | `bigserial` PK, `(order_id, id)` index |
| 12 | `incidents` | User & proactive operational incidents | `uq_open_incident_dedupe` on active dedupe keys |
| 13 | `incident_events` | Incident state & reassignment audit trail | FK `incident_id` |
| 14 | `notifications` | User/role-scoped realtime notifications | Indexed by `(recipient_user_id, created_at)` |
| 15 | `menu_items` | Marketplace catalog with `BigInt` prices & add-ons | `CHECK price_minor >= 0`; soft-archive `is_archived` |
| 16 | `customer_addresses` | Saved delivery pins & labels | Scoped to `user_id` |
| 17 | `favourite_restaurants` | Customer favourite kitchens | Unique `(user_id, restaurant_id)` |
| 18 | `order_reviews` | Verified completed-order ratings (`1..5`) | Unique `order_id` |
| 19 | `support_conversations` | Persisted customer complaint threads | Unique `(order_id, customer_id)` |
| 20 | `complaint_evidence` | Private EXIF-stripped image evidence metadata & Vision JSON | FK `order_id` |
| 21 | `support_messages` | Persisted conversation turns & metadata | FK `conversation_id` |
| 22 | `refunds` | Deterministic simulated mock refund lifecycle | `CHECK amount_minor > 0`, `CHECK amount_minor <= payment_amount_minor`, unique `(order_id, idempotency_key)` |
| 23 | `refund_events` | Immutable refund state & appeal audit trail | FK `refund_id` |

### Valkey 8 Responsibilities & Keyspace (`src/infra/redis.ts`, `src/modules/locations/geoScripts.ts`)
- **`riders:geo`** (`GEO`): Longitude-first live coordinates queried via `GEOSEARCH ... ASC WITHDIST WITHCOORD` without a tight `COUNT` cap so offline/full nearby riders never mask eligible riders farther out.
- **`riders:heartbeat`** (`ZSET`): Server-time epoch scores driving `≤30s ONLINE`, `31–60s STALE`, `>60s OFFLINE` detection.
- **`riders:meta:<id>`** (`HASH`): Last accepted `client_timestamp_ms`, speed, heading, accuracy (`EX 3600`).
- **`riders:active_orders:<id>`**: Cached active order fanout IDs (new eval riders primed to `'__none__'` via pipeline; cold-cache loads single-flighted via `activeOrdersInFlight`).
- **`surge:zone:<zoneId>`** (`HASH`, `EX 60`): Cached `waiting_orders`, `online_riders`, `free_capacity_slots`, `demand_supply_ratio`, and `surge_multiplier` (`1.0–2.0×`).
- **`worker:heartbeat`** (`STRING`, `EX 30`): Written every `10s` by the dispatch worker; checked by `/ready` when `CHECK_WORKER_HEALTH=true`.
- **`rl:tomato:*`**: Distributed atomic rate-limit counters keyed by verified HS256 `actor:<sub>` or fallback `ip:<req.ip>`.
- **Pub/Sub channels:** Single-socket ref-counted channels for orders (`order:<id>`), restaurants (`restaurant:<id>:orders`), riders (`rider:<id>`), notifications, and admin ops.

---

## 3. Core Lifecycle & Pipeline Diagrams

### Order State Machine (`src/modules/orders/stateMachine.ts`)

```mermaid
stateDiagram-v2
    [*] --> PLACED: POST /api/orders (Idempotency-Key)
    PLACED --> ACCEPTED: Restaurant (requires payment_status = SUCCEEDED)
    ACCEPTED --> READY: Restaurant (tx enqueue dispatch.order)
    READY --> PICKED_UP: Assigned Rider (prunes completed PICKUP stop)
    PICKED_UP --> DELIVERED: Assigned Rider (releases active_count once)
    PLACED --> CANCELLED: Customer / Restaurant / Admin
    ACCEPTED --> CANCELLED: Customer / Restaurant / Admin
    READY --> CANCELLED: Restaurant / Admin (releases offer/assignment)
    DELIVERED --> [*]
    CANCELLED --> [*]
```

### Dispatch & Offer Acceptance Sequence (`src/modules/dispatch/service.ts`)

```mermaid
sequenceDiagram
    participant R as Restaurant
    participant API as Fastify API
    participant PG as PostgreSQL 17
    participant W as Dispatch Worker
    participant VK as Valkey GEO
    participant D as Nearest Rider

    R->>API: POST /api/orders/:id/status { status: "READY" }
    API->>PG: BEGIN: lock order (.for('update')) -> READY + INSERT pgboss dispatch.order
    PG-->>API: COMMIT (zero inline matching)
    API-->>R: 200 OK { id, status: "READY", total }
    W->>PG: Consume dispatch.order (0.5s poll / LISTEN/NOTIFY, perJobResults: true)
    W->>VK: HGET surge:zone + GEOSEARCH (2→4→7→10 km) + server-TIME heartbeat <= 60s
    W->>PG: BEGIN: lock order -> EXISTS conflict check -> lock rider -> reserve slot + PENDING offer + 30s expire job
    PG-->>W: COMMIT
    D->>API: GET /api/riders/:id/offers
    D->>API: POST /api/riders/:id/offers/:offerId/accept (bodyless compat)
    API->>PG: BEGIN: lock orders ASC -> rider -> offer -> clock_timestamp() < expires_at
    alt Expired during lock wait
        PG-->>API: COMMIT inline EXPIRED + release reserved_count + re-enqueue next
        API-->>D: 409 OFFER_EXPIRED
    else Fresh & compatible
        PG-->>API: COMMIT reserved→active + ACTIVE assignment (+ batch if paired)
        API-->>D: 200 OK
    end
```

### Payment Webhook Processing (`src/modules/payments/{routes,signature,service}.ts`)

```mermaid
flowchart LR
    WH["POST /api/payments/webhook"] --> Raw["Scoped raw-Buffer parser (64 KiB cap)"]
    Raw --> Fresh{"|now - t| <= 300s?"}
    Fresh -->|No| E401["401 EXPIRED_WEBHOOK_TIMESTAMP"]
    Fresh -->|Yes| HMAC["timingSafeEqual(HMAC-SHA256(secret, t.raw), v1)"]
    HMAC -->|Mismatch| E401b["401 INVALID_WEBHOOK_SIGNATURE"]
    HMAC -->|Valid| Dedup{"provider_event_id seen?"}
    Dedup -->|"Same SHA-256"| Idem["200 duplicate:true + authoritative order payment_status"]
    Dedup -->|"Different hash"| E409["409 WEBHOOK_PAYLOAD_CONFLICT"]
    Dedup -->|"New"| Match{"BigInt amount == total_minor?"}
    Match -->|No| E422["422 Rejected (no mutation)"]
    Match -->|Yes| Cancel{"order.status == CANCELLED?"}
    Cancel -->|Yes| RefPend["Mark REFUND_PENDING (never resurrect)"]
    Cancel -->|No| Paid["Commit payment_status = SUCCEEDED"]
```

> **Authoritative replay semantics (`src/modules/payments/service.ts`):** Duplicate webhook replays (`handleExistingEvent`) always return the authoritative `orders.payment_status` (e.g., `SUCCEEDED` for a delayed `payment.failed` replay), while `payment_events.status` preserves internal audit classification (`IGNORED_STATE`, `DUPLICATE_ORDER_PAYMENT`, `REJECTED_AMOUNT`). Replaying a previously rejected `REJECTED_AMOUNT` event continues to return `422 PAYMENT_AMOUNT_MISMATCH`.

### GPS Ingestion & Micro-Batched Snapshot Pipeline (`src/modules/locations/`)

```mermaid
flowchart TD
    Ping["POST /api/riders/:id/location"] --> Auth["onRequest JWT + Rider Ownership"]
    Auth --> Lua["Valkey RECORD_PING_LUA (atomic with server TIME)"]
    Lua -->|"> now + 60s"| Reject["422 INVALID_CLIENT_TIMESTAMP"]
    Lua -->|"stale / dup / out-of-order"| Drop["200 accepted:false (no GEO/heartbeat/SSE write)"]
    Lua -->|"fresh & newer"| Write["GEOADD (lon,lat) + ZADD heartbeat + HSET meta"]
    Write --> Fanout["Single-flight active orders cache -> publish location + ETA"]
    Write --> Throttle["15s/rider throttle -> pendingSnapshots Map (cap 20k)"]
    Throttle -->|"500ms / batch 250 / graceful shutdown"| Bulk["Single SQL unnest() UPDATE riders + rider_sessions"]
    Bulk -->|"on SQL error"| Requeue["Re-queue failed entries (no silent loss)"]
```

### SSE Subscription, Cold-Start Buffering & Bounded `Last-Event-ID` Replay (`src/modules/tracking/`)

```mermaid
flowchart TD
    Conn["GET /api/orders/:id/track (Bearer or single-use 20s ?ticket=)"] --> Auth["Verify JWT/GETDEL ticket + order ownership"]
    Auth --> Sub["sseHub.subscribe(order:id) (shared subscribePromise)"]
    Sub --> Buf["Buffer live events (preSnapshotBuffer, cap 50)"]
    Buf --> Cursor{"Valid numeric Last-Event-ID for THIS order_id?"}
    Cursor -->|Yes| Replay["Emit up to 50 event: replay rows (ORDER BY id ASC)"]
    Cursor -->|"No / cross-order"| Snap["Skip replay (silent fallback prevents ID probing)"]
    Replay --> Snap["Emit authoritative event: snapshot (id: latestEventId)"]
    Snap --> Flush["Flush buffered live events -> stream live updates (64KB soft / 256KB hard cap)"]
```

### Grounded AI Support & Multimodal Vision Pipeline (`src/modules/support/`)

```mermaid
flowchart LR
    Ask["POST /api/support/ask"] --> Own["authorizeTrackingOrder (403 IDOR guard)"]
    Own --> Bind["createBoundSupportTools(authorizedOrderId) (13 closure-locked tools)"]
    Bind --> LLM["Gemini / OpenAI-compat loop (tool call budget paired 1:1)"]
    LLM --> ToolCheck{"Tools actually called?"}
    ToolCheck -->|No| Det["Deterministic grounded fallback (LLM_SKIPPED_TOOLS)"]
    ToolCheck -->|Yes| Guard["verifyGroundedAnswer (status, payment, ETA, coords, refunds_summary, secrets)"]
    Guard -->|Rejected| Det
    Guard -->|Grounded| Reply["200 OK grounded reply + tool trace"]
    Img["POST .../evidence"] --> Sharp["Magic bytes + sharp EXIF strip + 0o600 private store"]
    Sharp --> Vision["Vision analysis (food safety -> mandatory manual review)"]
```

### Route-Aware 2-Order Batching (`src/modules/dispatch/batching.ts`)

```mermaid
flowchart TD
    Cand["Eligible rider (active_count = 1, capacity >= 2)"] --> Prox{"pickupDist(A, B) <= 0.5 km?"}
    Prox -->|No| Skip["Skip rider (PICKUPS_TOO_FAR)"]
    Prox -->|Yes| Perms["Generate legal permutations (6 if A=READY, 3 if A=PICKED_UP)"]
    Perms --> Delay["Include pickup + dropoff buffers; prefer shortest route meeting extraDelay <= 600s"]
    Delay --> Detour{"detourRatio <= 1.35 AND extraDelay <= 600s?"}
    Detour -->|No| Skip2["Skip rider (DETOUR/EXTRA_DELAY_TOO_HIGH)"]
    Detour -->|Yes| Accept["Revalidate under lock at accept -> create batch (or 409 BATCH_INCOMPATIBLE)"]
```

### Failure Recovery & Reconciler (`src/modules/dispatch/{reconciler,recovery}.ts`)

```mermaid
flowchart LR
    Crash["Worker SIGKILL"] --> Lease["pg-boss lease expires -> peer worker retries"]
    Flush["Valkey FLUSHDB / Restart"] --> Re["Next rider GPS ping repopulates GEO & heartbeat; sseHub resubscribes on ready"]
    Timer["15s Reconciler"] --> Exp["Expire overdue PENDING offers (<=100)"]
    Timer --> Str["Requeue stranded READY+WAITING (live Valkey surge + aging)"]
    Timer --> Evict["EVICT_IF_STALE_LUA (>60s) + close stale rider_sessions"]
    Timer --> Off["Offline assigned: auto-reassign pre-pickup; flag post-pickup (EX 300 NX)"]
    Timer --> Inv["Run 17-check O(N) SQL invariant audit"]
```

---

## 4. Concurrency, Queue Priorities & 17 SQL Invariants

### Global Row-Lock Ordering (Zero Deadlocks)
Every multi-row mutation locks in one fixed order (`withDeadlockRetry` handles transient `40P01`/`40001`):
1. `orders` (sorted by ascending UUID when batching)
2. `riders` (sorted by ascending UUID)
3. `dispatch_offers` (sorted by ascending UUID)
4. `assignments` (sorted by ascending UUID)
5. `batches`

In `63d2924`, hot-path double-`SELECT`s (`SELECT id ... FOR UPDATE` followed by `SELECT *`) were collapsed to single `.for('update')` queries across `orders`, `payments`, and `dispatch`, cutting **12 redundant round-trips per order** inside row-locking transactions.

### Queue Priorities, Batching & Bounded Aging (`src/infra/queue.ts`, `src/modules/dispatch/surge.ts`)
- **`DISPATCH_PRIORITY`**: `FRESH = 10`, `WAKE = 5`, `RETRY = 1`.
- **Bounded surge + aging (`computeDispatchJobPriority`)**: `surgeBoost = min(4, round((multiplier - 1.0) * 4))`, `agingBoost = min(4, floor(waitSec / 15))`, `priority = min(15, basePriority + min(5, surgeBoost + agingBoost))`. Applied identically across initial `READY`, retries, `wakeNearbyWaitingOrders`, and `reconciler` (all reading cached Valkey `surge:zone:<zoneId>` hashes, falling back safely to `orders.surgeMultiplier`).
- **`computeZoneSurge`**: excludes paused riders (`acceptingOffers = false`) so break-mode riders cannot understate surge.
- **`pg-boss` v12 `perJobResults: true`**: when `WORKER_DISPATCH_BATCH_SIZE > 1`, concurrent `Promise.all` returns `{ id, status: 'completed' | 'failed', output }` per job so only failed jobs retry — zero swallowed errors or retry amplification.

### 17-Check SQL Invariant Auditor (`scripts/audit-invariants.ts`, `dispatch/service.ts`)
1. `doubleAssignments` · 2. `capacityViolations` · 3. `duplicatePendingOffers` · 4. `reservedCounterDrifts` · 5. `activeCounterDrifts` · 6. `orphanActiveBatches` *(strict check: `0` or `>2` active orders, OR single-order active batch that never originated from a `>=2`-order batch or has mismatched/missing remaining dropoff stop)* · 7. `terminalOrdersWithActiveReservations` · 8. `expiredOffersIncorrectlyAccepted` · 9. `assignmentLifecycleInconsistencies` *(O(N) `UNION`/`LEFT JOIN` rewrite: cost `7.09B → 37.6K`)* · 10. `paymentGateViolations` · 11. `historicalDoubleActiveOverlap` (`tstzrange('[)')`) · 12. `invalidBatchMembership` · 13. `invalidRefundLifecycle` · 14. `missingRequiredOrderEvents` · 15. `queueDispatchStateInconsistencies` · 16. `invalidReassignmentAfterPickup` · 17. `historicalCapacityIntervalViolations` *(sweep-line window function over `assignments`)*.

Audits **`1,500,100` orders (`1.17 GB`) in `2,917 ms`** (`0` violations) in CI `51954994420`. Latest frozen production release **`c048048`** passed CI [`51967995049`](https://github.com/Adityaa024/Tomato/actions/runs/51967995049) (**`35/35` files · `234/234` tests · `17/17` invariants = `0`**) and live Azure `300/300` ([`docs/benchmarks/azure-official-c048048-300of300.json`](docs/benchmarks/azure-official-c048048-300of300.json), **`16/17` live invariants = `0`**, `orphanActiveBatches = 0`, `1` preserved Dec 23 backdate fixture).

---

## 5. Authorization & Security Boundaries (`M1`)

| Role | Source | Isolation & Guardrails |
| --- | --- | --- |
| `customer` | `POST /api/eval/actors` · `POST /api/auth/register` · **Start Demo** | Own orders, SSE tracking, addresses, favourites, **private support conversations/messages/evidence/mock refunds** |
| `restaurant` | `POST /api/eval/actors` · `POST /api/auth/register` · **Start Demo** | Own kitchen/menu/order SSE stream, `ACCEPTED` / `READY` / pre-pickup `CANCELLED`. **Blocked (`403`) from private customer support chat, evidence & refunds.** |
| `rider` | `POST /api/eval/actors` · `POST /api/auth/register` · **Start Demo** | Own GPS pings, offers, accept/decline, assigned `PICKED_UP` / `DELIVERED`. **Blocked (`403`) from private customer support chat, evidence & refunds.** |
| `demo_admin` | Public `POST /api/auth/demo-admin` | 15-min read-only, zero-PII ops snapshot & coarse map. **Blocked (`403 DEMO_READ_ONLY`) on every mutating/admin route, refund appeals, and `/api/notifications/stream`.** |
| `admin` | Private CLI `scripts/create-admin.ts` | Full operations & review. Public signup blocks `role: "admin"` (`422`); `/api/eval/actors` never mints admin tokens. |

- **Rate limiting (`B3`, `src/infra/rateLimit.ts`):** Valkey-backed `600/min` global + route-specific caps (`30/min` auth, `60/min` eval actors & location, `20/min` AI support, `15/min` evidence, `300/min` order create). Uses `jwtVerify` HS256 before trusting `sub` as bucket key; `skipOnError: true` trades strict limiting for availability during Valkey outages.
- **Observability & health:** `/health` (liveness), `/ready` (PG + Valkey + optional `worker:heartbeat`), `/metrics` (Prometheus text, `timingSafeEqual` `METRICS_TOKEN` check when configured), Pino log redaction for tokens/signatures/secrets.

---

## 6. Official Walkthrough Questions (Source-Backed)

1. **How do you prevent double assignment and rider over-capacity?**  
   Transactional outbox enqueue (`fromDrizzle(tx)`), single global lock order (`orders → riders → dispatch_offers → assignments → batches`) with single-query `.for('update')`, partial unique indexes `uq_one_pending_offer_per_order` and `uq_one_active_assignment_per_order`, atomic `reserved_count` reservation at offer time, and `CHECK (active_count + reserved_count <= capacity)`. Proven across **`10,750/10,750`** real-PG race schedules and **`50,000/50,000`** full HTTP lifecycles (`0/17` violations).
2. **What happens when a rider accepts after the 30-second timeout?**  
   `acceptOffer` evaluates `clock_timestamp() >= expires_at` **after** acquiring row locks (never Node's `Date.now()` or transaction-start `NOW()`). If expired, it **commits** inline `EXPIRED`, releases `reserved_count` once, enqueues next-rider dispatch, and only then returns `HTTP 409 OFFER_EXPIRED`. Delayed `dispatch.offer-expire` jobs become safe no-ops.
3. **How do 5-second location writes scale?**  
   Every `POST /api/riders/:id/location` runs one atomic Valkey Lua script (`RECORD_PING_LUA`) against Valkey server `TIME` (`GEOADD` + `ZADD` heartbeat + anti-stale `client_timestamp_ms` ordering). Zero per-ping PostgreSQL writes: snapshots buffer in memory (`15s`/rider throttle) and flush in bulk via `UPDATE ... FROM unnest(...)` (re-queued on error, drained on graceful shutdown), with single-flight fanout cache loading. Sustained **`3,600,000 / 3,600,000`** pings at **`2,000.0 pps`** over 30 minutes (`p50: 6.7 ms`, `0` errors, `9.14 MB` Redis).

---

## 7. Engineering Trade-Offs & Future Scaling Strategy

| Choice | Alternative | Rationale & Honest Trade-Off |
| --- | --- | --- |
| **PostgreSQL 17 + `pg-boss` v12** | Kafka / RabbitMQ | Single ACID transaction atomically writes state + dispatch jobs (`fromDrizzle(tx)`) with zero dual-write risk. Trade-off: WAL commit throughput caps a single `4 vCPU` `synchronous_commit=on` instance at `~42–53` full 8-stage HTTP `del/s` (`LWLock:WALWrite=65` peaks in `50k` run). |
| **Valkey GEO + Lua** | PostGIS per ping | Sub-millisecond in-memory `GEOADD`/`GEOSEARCH` + anti-stale ordering avoids hot-row PG bloat. Trade-off: requires `15s`-throttled DB snapshots and rebuild-on-ping after `FLUSHDB`. |
| **SSE + bounded `Last-Event-ID` replay** | WebSockets | Native HTTPS/HTTP2 unidirectional stream over Caddy `flush_interval -1`, single-socket ref-counted fanout (`+7–26 MB` RSS for `1,000` viewers). Trade-off: durable replay is capped at `50` events per reconnect, falling back to authoritative `snapshot`. |
| **Haversine × `1.25` ÷ `20 km/h` ETA** | Paid routing API | Deterministic, zero quota failures, updated on every GPS ping (`method: "haversine_road_factor"`). Trade-off: no live traffic turn-by-turn routing. |
| **Valkey rate-limit `skipOnError: true`** | Fail-closed `503` | Keeps ordering/dispatch alive during transient Valkey issues. Trade-off: rate limiting pauses until Valkey recovers. |
| **Single-region Azure VM (`Standard_D2s_v5`)** | Managed K8s / multi-AZ | Simple, reproducible Docker Compose stack (`api`/`worker`/`postgres`/`valkey`/`caddy`). Future path beyond 100s rps: PgBouncer transaction pool, dedicated NVMe PG primary + read replica for analytics/polls, externalized migrations job, and multi-replica API behind L7 LB. |
| **Simulated payments & refunds** | Live PSP | Safe HMAC-SHA256 verification (`whsec_aiopen_r2_test`) and `FOR UPDATE` `BigInt` mock refunds. Trade-off: no real money settlement. |
