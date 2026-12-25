# Tomato Live — Architecture & Technical Design

This document describes the production architecture, PostgreSQL & Valkey data model, concurrency invariants, authorization model, and key engineering trade-offs of **Tomato Live** (`https://tomato-live.centralindia.cloudapp.azure.com`).

For setup instructions, the evaluator `curl` quickstart, requirement coverage, screenshots, and benchmark evidence, see [`README.md`](README.md).

---

## 1. System Architecture

One multi-stage `node:22-alpine` Docker image (`USER node`) executes two independent runtime processes — the HTTP/SSE API server (`dist/src/server.js`) and the dedicated asynchronous dispatch worker (`dist/src/worker.js`) — behind Caddy 2 with automatic HTTPS and unbuffered Server-Sent Events (SSE).

```mermaid
flowchart LR
    Clients["Customers / Restaurants / Riders / Admin / Evaluator"] --> Caddy["Caddy 2 (HTTPS, zstd/gzip, flush_interval -1)"]
    Caddy --> SPA["React 19 + MapLibre SPA (frontend-dist)"]
    Caddy --> API["Fastify 5 API (dist/src/server.js)"]
    PSP["Mock Payment Provider"] -->|"POST /api/payments/webhook (raw HMAC-SHA256)"| API

    API -->|"ACID Transactions & Row Locks"| PG[("PostgreSQL 17")]
    API -->|"Atomic Lua GEO / Anti-Stale / Rate Limit"| VK[("Valkey 8")]
    API -->|"fromDrizzle(tx) transactional enqueue"| Q[("pg-boss v12 Queue")]

    Q -->|"LISTEN/NOTIFY + 1s poll"| Worker["Async Dispatch Worker (dist/src/worker.js)"]
    Worker -->|"GEOSEARCH nearest eligible"| VK
    Worker -->|"Offers, Reservations, 15s Reconciler"| PG
    Worker -->|"Publish committed events"| VK

    API -->|"Order, Location & Restaurant events"| VK
    VK -->|"Ref-counted Pub/Sub"| Hub["SSE Hub (sseHub.ts)"]
    Hub --> Clients

    API -->|"13 bound read-only tools + Vision"| Gemini["Gemini (gemini-3.5-flash-lite)"]
    API -->|"EXIF-stripped JPEG (private)"| Vol[("Docker Volume /app/data/evidence")]
```

### Runtime Separation
- **API Process (`src/server.ts`):** Handles auth, validation, idempotent order creation, raw-body payment webhooks, rider GPS ingestion (hot path via Valkey Lua), offer accept/decline, SSE tracking & notifications, marketplace APIs, multimodal support, and mock refunds. **Dispatch matching never executes inline inside an HTTP request.**
- **Worker Process (`src/worker.ts`):** Consumes `pg-boss` queues (`dispatch.order`, `dispatch.offer-expire`, `dispatch.wake-nearby`, `dispatch.dlq`) and runs the 15-second reconciler for expired offers, stranded `READY + WAITING` orders, stale rider eviction (`>60s`), and pre-pickup offline recovery.
- **Reverse Proxy (`deploy/azure/Caddyfile`):** Terminates TLS, serves immutable hashed `/assets/*` and `no-cache, must-revalidate` `index.html`, and disables response buffering (`flush_interval -1`, zero read/write timeout) on SSE endpoints.

---

## 2. Data Model

### PostgreSQL 17 Schema (`src/db/schema.ts` — 20 tables)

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
    incidents ||--o{ incident_events : audits
    refunds ||--o{ refund_events : audits
    support_conversations ||--o{ support_messages : contains
```

### Core Tables & Enforced Database Invariants

| Table | Purpose | Key Constraints & Partial Unique Indexes |
| --- | --- | --- |
| `users` | Auth principals (`customer`, `restaurant`, `rider`, `admin`) | `email` unique; `CHECK role IN (...)` |
| `restaurants` | Kitchen locations, zone IDs, open state, service radius | `idx_restaurants_owner`, `idx_restaurants_zone` |
| `riders` | Fleet capacity counters & 15s-throttled location snapshot | `CHECK capacity BETWEEN 1 AND 10`, `CHECK active_count >= 0 AND reserved_count >= 0`, `CHECK active_count + reserved_count <= capacity` |
| `orders` | Order lifecycle, separate `payment_status` & `dispatch_status`, `BigInt` minor units, immutable `items_json` | `CHECK total_minor >= 0`; partial index `idx_orders_ready_waiting` |
| `dispatch_offers` | Rider offer records with `expires_at` deadline | **Partial unique index** `uq_one_pending_offer_per_order` (`WHERE state = 'PENDING'`) |
| `assignments` | Active/historical rider assignments | **Partial unique index** `uq_one_active_assignment_per_order` (`WHERE state = 'ACTIVE'`) |
| `batches` | Route-aware 2-order batches & detour ratio | `idx_batches_rider_active` (`WHERE state = 'ACTIVE'`) |
| `payment_events` | Signed webhook ledger & payload hashes | `provider_event_id` unique |
| `idempotency_keys` | Persistent order creation idempotency | Unique `(customer_id, operation, key)` |
| `rider_sessions` | Online/offline rider session analytics | **Partial unique index** `uq_one_open_rider_session` (`WHERE ended_at IS NULL`) |
| `order_events` | Monotonic audit log for order/recovery events | `bigserial` PK, `(order_id, id)` index |
| `incidents` / `incident_events` | User & proactive operational incidents | `uq_open_incident_dedupe` on active deduplication keys |
| `notifications` | User/role-scoped realtime notifications | Indexed by `(recipient_user_id, created_at)` |
| `menu_items` | Marketplace catalog with `BigInt` prices & add-ons | `CHECK price_minor >= 0`; soft-archive via `is_archived` |
| `customer_addresses` / `favourite_restaurants` / `order_reviews` | Saved addresses, favourites, verified completed-order reviews | Unique `(user_id, restaurant_id)`; unique `order_id` on reviews (`1..5`) |
| `support_conversations` / `support_messages` / `complaint_evidence` | Persisted multimodal chat & EXIF-stripped image evidence metadata | Unique `(order_id, customer_id)` conversation |
| `refunds` / `refund_events` | Deterministic simulated mock refund lifecycle & audit trail | `CHECK amount_minor > 0`, `CHECK amount_minor <= payment_amount_minor`, unique `(order_id, idempotency_key)` |

### Valkey 8 Hot-Path Keys (`src/infra/redis.ts` & `src/modules/locations/geoScripts.ts`)
- **`riders:geo`** (`GEO`): Longitude-first live coordinates queried via `GEOSEARCH` (`2 → 4 → 7 → 10 km` expanding radius).
- **`riders:heartbeat`** (`ZSET`): Server-time epoch scores driving `≤30s ONLINE`, `31–60s STALE`, `>60s OFFLINE` detection.
- **`riders:meta:<id>`** (`HASH`): Last accepted `client_timestamp_ms`, speed, heading, and snapshot metadata (prevents out-of-order overwrites atomically inside `RECORD_PING_LUA`).
- **Rate-limit keys:** Atomic per-actor sliding/window counters shared across requests (`600/min` global + route-specific caps: `30/min` `/api/auth/login` & `/api/auth/register`, `60/min` `/api/eval/actors`, `20/min` `/api/support/ask` & `/messages`, `15/min` `/evidence`; returns `429` without penalizing other actors on the same IP).
- **Pub/Sub channels:** Ref-counted per-order tracking, per-restaurant live orders, notifications, and admin operations streams.

---

## 3. Transaction & Concurrency Design

### A. Global Row-Lock Ordering (Zero Deadlocks)
Every multi-row dispatch, accept, decline, expire, cancel, and reassign transaction acquires locks in one fixed order:
1. `orders`
2. `riders` (sorted by ascending UUID)
3. `dispatch_offers` (sorted by ascending UUID)
4. `assignments` (sorted by ascending UUID)

### B. Double-Assignment & Capacity Prevention
1. **Transactional enqueue:** When a restaurant marks an order `READY`, `orders.status = 'READY'`, `dispatch_status = 'WAITING'`, and the `pg-boss` `dispatch.order` job are inserted inside the **same PostgreSQL transaction** (`fromDrizzle(tx)`). A crash or rollback cannot leave an order silently orphaned.
2. **Atomic reservation:** Selecting the nearest eligible rider increments `riders.reserved_count` and inserts a `PENDING` offer guarded by `uq_one_pending_offer_per_order` and `CHECK (active_count + reserved_count <= capacity)`.
3. **Late-accept timeout safety:** On `POST /api/riders/:id/offers/:offerId/accept`, **after** acquiring row locks, PostgreSQL evaluates `clock_timestamp() < expires_at` (actual wall clock post-lock-wait, not transaction-start `NOW()`). If expired, the transaction **commits** inline expiry (`state = 'EXPIRED'`), decrements `reserved_count` once, enqueues re-dispatch, and then returns `409 OFFER_EXPIRED`.
4. **Reconciler safety net (`15s`):** Recovers any expired offers, stranded `READY + WAITING` orders, stale Valkey riders (`>60s`), and pre-pickup offline riders idempotently.

### C. Idempotency & Webhook Replay Protection
- **Order creation (`Idempotency-Key`):** Canonical SHA-256 hash stored in `idempotency_keys` scoped to `(customer_id, operation, key)`. Exact replay returns the original order with `Idempotency-Replayed: true`; changed payload returns `409 IDEMPOTENCY_KEY_CONFLICT`.
- **Payment webhooks (`POST /api/payments/webhook`):** Scoped raw-`Buffer` parser reads unmodified bytes; checks `|now - t| <= 300s`; compares HMAC-SHA256 via `crypto.timingSafeEqual`; inserts `payment_events` keyed by unique `provider_event_id` + `payload_hash` (`duplicate: true` on identical replay, `409 WEBHOOK_EVENT_CONFLICT` on altered payload); validates exact `BigInt` amount match before setting `payment_status = SUCCEEDED`.

### D. Concurrent Mock Refund Protection
`requestMockRefund` locks the parent `orders` row `FOR UPDATE`, sums all active/completed `refunds.amount_minor` in exact `BigInt` arithmetic, checks `supplied <= remaining` and `reservedMinor + amountMinor <= order.totalMinor`, and enforces unique `(order_id, idempotency_key)`.

### E. High-Frequency Location Ingestion
`POST /api/riders/:id/location` executes `RECORD_PING_LUA` atomically in Valkey using Redis `TIME`:
- Rejects future skew (`> +60s`) with `422 INVALID_CLIENT_TIMESTAMP`.
- Ignores stale (`< -60s`), duplicate, and out-of-order `client_timestamp_ms` packets (`200 accepted: false`) **without** touching `GEOADD`, heartbeat, DB snapshots, or SSE events.
- Throttles durable PostgreSQL fallback snapshots to `<= 1` write per `15s` per rider.

### F. Route-Aware 2-Order Batching Eligibility (`src/modules/dispatch/batching.ts`)
When `ENABLE_BATCHING=true` and a rider (`capacity >= 2`) already holds one `ACTIVE` order `A`, a `READY` candidate order `B` is eligible only if:
1. Pickup proximity between `A` and `B` is `<= BATCH_MAX_PICKUP_KM` (default `0.5 km`).
2. Strict pickup-before-dropoff precedence holds across legal stop permutations (`3` permutations when `A` is already `PICKED_UP`, `6` permutations when both pickups are pending).
3. Combined route detour ratio vs. separate solo trips is `<= BATCH_MAX_DETOUR_RATIO` (default `1.35`).
4. Extra ETA delay added to existing order `A` is `<= BATCH_MAX_EXTRA_DELAY_SECONDS` (default `600s`).

Incompatible candidates are rejected (`BATCH_INCOMPATIBLE`) and dispatch proceeds to the next nearest eligible rider. Existing batching and dispatch selection algorithms are strictly preserved.

### G. Realtime SSE Delivery
- Subscribe-before-snapshot eliminates race windows between initial HTTP snapshot and live updates.
- Ref-counted Valkey Pub/Sub keeps one upstream subscription per active order channel across multiple listeners.
- Reconnects emit an authoritative current snapshot hydrated from PostgreSQL + Valkey rather than replaying historical events.

---

## 4. Authorization & Role Model (`M1`)

| Role | Token Source | Privileges & Isolation |
| --- | --- | --- |
| `customer` | `POST /api/eval/actors` · `POST /api/auth/register` · **Start Demo** | Own orders, tracking SSE, addresses, favourites, AI support, private evidence, mock refunds |
| `restaurant` | `POST /api/eval/actors` · `POST /api/auth/register` · **Start Demo** | Own restaurant menu/settings/SSE stream, own order lifecycle (`ACCEPTED`, `READY`, `CANCELLED` pre-pickup) |
| `rider` | `POST /api/eval/actors` · `POST /api/auth/register` · **Start Demo** | Own GPS pings, own offers/accept/decline, assigned deliveries (`PICKED_UP`, `DELIVERED`) |
| `demo_admin` | Public `POST /api/auth/demo-admin` · **Explore Admin Demo** | Short-lived (15 min) **read-only, zero-PII** operations snapshot, coarse (~100m) fleet map, alerts. **Every privileged/mutating admin endpoint returns `403`.** |
| `admin` | Private CLI `scripts/create-admin.ts` only | Full operations, incident resolution, refund review, reassignment, `/api/admin/*`. **Public signup blocks `role: "admin"` (`422`), and `/api/eval/actors` never returns admin tokens.** |

Authentication runs in Fastify **`onRequest`** before schema validation so unauthenticated callers receive `401` rather than leaking `422` parameter errors.

---

## 5. Key Technical Trade-Offs

| Choice | Alternative Considered | Rationale & Honest Trade-Off |
| --- | --- | --- |
| **PostgreSQL 17 + `pg-boss` v12** | Kafka / RabbitMQ / SQS | Single ACID transaction atomically persists state changes *and* dispatch jobs (`fromDrizzle(tx)`) without dual-write failure modes or extra broker ops. Trade-off: lower ceiling than Kafka at millions of events/sec, more than sufficient for 50k orders/day. |
| **Valkey GEO + Lua** | PostGIS on every GPS ping | Sub-millisecond in-memory `GEOADD` / `GEOSEARCH` + atomic anti-stale Lua avoids hot-row PostgreSQL bloat at `5s` ping cadence. Trade-off: requires 15s-throttled DB snapshots and reconciler rebuild on Valkey flush. |
| **Server-Sent Events (SSE)** | WebSockets | Unidirectional server→client updates fit order tracking natively over HTTPS/HTTP2 with standard Bearer/ticket auth and Caddy `flush_interval -1`. Trade-off: snapshot-on-reconnect instead of durable historical event replay. |
| **Haversine × Road Factor ETA** | OSRM / Google Directions API | Zero external paid dependencies, deterministic, fast, and updated live on every rider ping (`ETA_ROAD_FACTOR=1.25`, `ETA_SPEED_KMH=20`, `method: "haversine_road_factor"`). Trade-off: not live turn-by-turn road traffic prediction. |
| **Single-Region Azure VM (`Standard_D2s_v5`)** | Managed Kubernetes / Multi-region HA | Low-cost, predictable Docker Compose footprint running separate `api`/`worker` containers that delivered `300/300` orders cleanly in `129.71s`. Trade-off: single point of failure without multi-VM HA. |
| **Simulated Payments & Refunds** | Live PSP (Razorpay/Stripe) | Safe, auditable competition demo using HMAC-SHA256 webhook verification (`whsec_aiopen_r2_test`) and `FOR UPDATE` mock refunds. Trade-off: no real money settlement. |
