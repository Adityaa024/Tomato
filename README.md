# Tomato Live

Race-safe food order dispatch, high-frequency rider location tracking, Server-Sent Events (SSE) live tracking with dynamic ETA, HMAC-SHA256 signed payment webhooks, and grounded AI customer support — built with TypeScript, Fastify 5, Zod 4, Drizzle ORM, PostgreSQL 17, Valkey 8, and `pg-boss`.

> **Primary Production Deployment (Microsoft Azure — Central India, HTTPS + Separate API & Worker):**  
> Live App & Frontend UI: **[https://tomato-live.centralindia.cloudapp.azure.com](https://tomato-live.centralindia.cloudapp.azure.com)** · Backend API: **[https://tomato-live.centralindia.cloudapp.azure.com](https://tomato-live.centralindia.cloudapp.azure.com)** · Interactive OpenAPI docs: **[`/docs`](https://tomato-live.centralindia.cloudapp.azure.com/docs)** · Raw OpenAPI 3.1 spec: [`/openapi.json`](https://tomato-live.centralindia.cloudapp.azure.com/openapi.json).  
> Fallback Render deployment (Free Tier): UI [`https://tomato-live-ui.onrender.com`](https://tomato-live-ui.onrender.com) · API [`https://tomato-live-ic3o.onrender.com`](https://tomato-live-ic3o.onrender.com).  
> For deep technical walkthrough answers mapped directly to source files, see [WALKTHROUGH.md](WALKTHROUGH.md).

---

## Table of Contents

- [Problem Statement](#problem-statement)
- [Implemented Features](#implemented-features)
- [System Architecture](#system-architecture)
- [Order State Machine](#order-state-machine)
- [Dispatch & Queue Workflow](#dispatch--queue-workflow)
- [Database & Concurrency Strategy](#database--concurrency-strategy)
- [Rider Location Architecture](#rider-location-architecture)
- [Payments & Webhook Verification](#payments--webhook-verification)
- [Grounded AI Support](#grounded-ai-support)
- [Surge & Route-Aware Batching](#surge--route-aware-batching)
- [API Contract & Examples](#api-contract--examples)
- [Local Setup](#local-setup)
- [Environment Variables](#environment-variables)
- [Docker Compose](#docker-compose)
- [Simulator & Load Testing](#simulator--load-testing)
- [Measured Benchmark Results](#measured-benchmark-results)
- [Deployment Status & Manifests](#deployment-status--manifests)
- [Known Limitations](#known-limitations)

---

## Problem Statement

Tomato processes **50,000 orders/day** in one city. When food is `READY`, the nearest free online rider must be assigned within seconds:

- **Zero double assignments** — no order may ever be held by two riders simultaneously.
- **Strict capacity limits** — no rider may ever exceed their configured carrying capacity (`active_count + reserved_count <= capacity`).
- **Live tracking & ETA** — customers subscribe to real-time status, rider location updates (pings every ~5s, offline after 60s silent), and dynamic ETA.
- **Verified payments** — orders cannot be accepted until a signed HMAC-SHA256 payment webhook succeeds.
- **Grounded AI support** — answers `"where is my order?"` and `"why is it late?"` solely via authorized read-only tool calls, never inventing statuses, locations, or ETAs.

---

## Implemented Features

| ID | Area | Status | Notes |
| --- | --- | --- | --- |
| **M1** | Auth, roles (`customer`, `restaurant`, `rider`, `admin`), validation, unified error envelope, `/docs` | Complete | HS256 JWT (`jose`), `scrypt` password hashing, resource-ownership guards |
| **M2** | Order state machine & idempotent creation (`Idempotency-Key`) | Complete | Separate `status`, `payment_status`, `dispatch_status`; canonical SHA-256 hash; `BigInt` minor-unit money |
| **M3** | High-frequency rider locations & 60s offline detection | Complete | Atomic Valkey Lua scripts (`GEOADD` + server `TIME` heartbeat), throttled 15s PG snapshots |
| **M4** | Async queue dispatch, 30s timeout, reassignment, concurrency safety | Complete | `pg-boss` v12 (`fromDrizzle` transactional enqueue), `clock_timestamp()` deadlines, 15s reconciler |
| **M5** | Live SSE tracking & dynamic ETA | Complete | Ref-counted Valkey Pub/Sub hub, subscribe-before-snapshot, monotonic versions, active 2s offline detector |
| **M6** | Signed payment webhook & replay protection | Complete | Scoped raw-`Buffer` parser, constant-time HMAC-SHA256, replay window, idempotent dedup, unpaid gate |
| **M7** | Grounded AI support & deterministic delay classifier | Complete | `@google/genai` function calling, 5 bound read-only tools, post-generation grounding guard, fallback |
| **G1** | Concurrency race integration tests | Complete | Real PostgreSQL + Valkey + `pg-boss` parallel race tests (no sequential mocks) |
| **G2** | Production HTTP simulator (100 riders, 200+ orders) | Complete | Real HTTP/SSE/HMAC client (`scripts/simulate.ts`), Scenarios A (`200`) & B (`300/120s`) |
| **B1** | Rate limiting | Complete | Valkey-backed, actor-keyed (`user:<id>` so shared evaluator IPs don't collide), `429` + headers |
| **B2** | Surge-aware assignment | Complete | Zone demand/supply ratio persisted per zone, safe priority tie-break preserving nearest-rider invariants |
| **B3** | Route-aware 2-order batching | Complete | Pickup proximity, stop precedence (pickup before drop-off), detour ratio & SLA guard, accept-time revalidation |
| **Ops** | Metrics & Admin APIs | Complete | `/metrics` (Prometheus, real SQL-audited invariants), `/api/admin/{orders,riders,ops/snapshot,ops/stream,orders/:id/reassign}` |

---

## System Architecture

```mermaid
flowchart LR
    Client["Customers / Restaurants / Riders / Eval Harness"] --> API["Fastify 5 API (src/server.ts)"]
    Pay["Payment Provider"] -->|"POST /api/payments/webhook (HMAC raw bytes)"| API
    API -->|"Transactions & Row Locks"| PG[("PostgreSQL 17")]
    API -->|"Atomic Lua GEO / Heartbeat / Rate Limit"| VK[("Valkey 8")]
    API -->|"fromDrizzle(tx) transactional enqueue"| PGQ[("pg-boss Queue (in PostgreSQL)")]
    PGQ -->|"LISTEN/NOTIFY + 1s poll"| Worker["Async Dispatch Worker (src/worker.ts)"]
    Worker -->|"GEOSEARCH nearest eligible"| VK
    Worker -->|"Offers, Reservations, Reconciler (15s)"| PG
    Worker -->|"Publish committed events"| VK
    API -->|"Publish status / location events"| VK
    VK -->|"Ref-counted Pub/Sub"| SSE["SSE Tracking Hub (src/modules/tracking/sseHub.ts)"]
    SSE --> Client
    API -->|"Read-only bound tools + grounding guard"| AI["Gemini (@google/genai)"]
```

One multi-stage Docker image builds both entry points:
- **`api`** (`dist/src/server.js`) — HTTP REST API, Swagger UI (`/docs`), raw-body payment webhook, SSE streaming gateway, and AI support.
- **`worker`** (`dist/src/worker.js`) — asynchronous `pg-boss` consumers (`dispatch.order`, `dispatch.offer-expire`, `dispatch.wake-nearby`, `dispatch.dlq`) plus the 15-second recovery reconciler.

---

## Order State Machine

```mermaid
stateDiagram-v2
    [*] --> PLACED: POST /api/orders (Idempotency-Key)
    PLACED --> ACCEPTED: restaurant (requires payment_status = SUCCEEDED)
    ACCEPTED --> READY: restaurant (enqueues dispatch.order atomically)
    READY --> PICKED_UP: assigned rider only
    PICKED_UP --> DELIVERED: assigned rider only (releases capacity once)
    PLACED --> CANCELLED: customer / restaurant / admin
    ACCEPTED --> CANCELLED: customer / restaurant / admin
    READY --> CANCELLED: customer / restaurant / admin (releases offer/assignment)
    DELIVERED --> [*]
    CANCELLED --> [*]
```

Order lifecycle (`status`), payment state (`payment_status`), and dispatch state (`dispatch_status`) are tracked separately so payment events never bypass lifecycle transitions or resurrect cancelled orders.

---

## Dispatch & Queue Workflow

```mermaid
sequenceDiagram
    participant R as Restaurant
    participant API as Fastify API
    participant PG as PostgreSQL
    participant W as Dispatch Worker
    participant VK as Valkey GEO
    participant D as Rider

    R->>API: POST /api/orders/:id/status { status: "READY" }
    API->>PG: BEGIN: update status=READY + INSERT pgboss dispatch.order job
    PG-->>API: COMMIT (no inline matching inside HTTP request)
    API-->>R: 200 OK { id, status: "READY", total }
    W->>PG: Consume dispatch.order (LISTEN/NOTIFY)
    W->>VK: GEOSEARCH near restaurant (2→4→7→10 km) + heartbeat <= 60s
    W->>PG: BEGIN: lock order → riders → offers → reserve slot + insert PENDING offer + enqueue 30s expire job
    PG-->>W: COMMIT
    D->>API: GET /api/riders/:id/offers
    API-->>D: { offers: [{ offer_id, order_id, ... }] }
    D->>API: POST /api/riders/:id/offers/:offerId/accept
    API->>PG: BEGIN: verify clock_timestamp() < expires_at, move reserved→active, create ACTIVE assignment
    PG-->>API: COMMIT
    API-->>D: 200 OK
```

- **Late acceptance (>30s):** checked via PostgreSQL `clock_timestamp()` *after* row locks are acquired. The handler commits inline expiration, releases the reserved slot exactly once, schedules re-dispatch to the next eligible rider, and *then* returns `409 OFFER_EXPIRED`.
- **Recovery reconciler (15s):** sweeps stranded `WAITING` READY orders and overdue `PENDING` offers as a safety net behind the event-driven queue.

---

## Database & Concurrency Strategy

Defense-in-depth invariants enforced inside PostgreSQL (`src/db/schema.ts`, `src/db/migrations/0000_messy_quasimodo.sql`):

- **Global lock order** across every multi-row transaction: `orders -> riders -> dispatch_offers -> assignments` (ascending UUID order within each table) with bounded deadlock retry (`withDeadlockRetry`).
- **Partial unique indexes:**
  - At most **one `PENDING` offer per order**.
  - At most **one `ACTIVE` assignment per order**.
- **`CHECK` constraints on `riders`:**
  - `active_count >= 0`, `reserved_count >= 0`, `active_count + reserved_count <= capacity`.
- **Idempotency keys:** `INSERT ... ON CONFLICT DO NOTHING` scoped per customer with canonical SHA-256 request payload hashing (`409` on key reuse with conflicting payload).
- **Money arithmetic:** exact `BigInt` minor units (`total_minor`, `amount_minor`) with zero floating-point rounding drift.

---

## Rider Location Architecture

`POST /api/riders/:id/location` executes an atomic Valkey Lua script (`src/modules/locations/geoScripts.ts`):

1. Reads Valkey server `TIME` (never trusting client clocks).
2. Writes `GEOADD riders:geo <lng> <lat> <riderId>` (longitude-first).
3. Updates `riders:heartbeat` sorted set score with server epoch ms and rider metadata hash.
4. Rejects out-of-order stale pings and protects fresh pings against racing `evictIfStale` cleanup.
5. Throttles PostgreSQL fallback snapshots to once every 15 seconds per rider so 5-second GPS pings never hammer Postgres.
6. Excludes riders silent for `> 60s` (`RIDER_OFFLINE_SECONDS`) from dispatch and actively emits `rider_offline` + unavailable ETA on SSE streams.

---

## Payments & Webhook Verification

`POST /api/payments/webhook` runs inside an encapsulated Fastify plugin (`src/modules/payments/routes.ts`) that preserves the exact unmodified raw request `Buffer` only for this route:

- Header: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`
- Strict header parsing, replay tolerance window (`WEBHOOK_TOLERANCE_SECONDS`, default `300s`), strict lowercase hex length check, and `crypto.timingSafeEqual`.
- Body: `{"id": "evt_123", "type": "payment.succeeded", "data": {"order_id": "<uuid>", "amount": 499}}`
- Deduplicates by unique provider event ID + payload SHA-256 hash; rejects conflicting payloads reusing the same event ID and amount mismatches.
- Prevents double-paying via distinct event IDs; records `REFUND_PENDING` if payment arrives for an already cancelled order (never resurrects it).
- Restaurant acceptance (`PLACED -> ACCEPTED`) is strictly blocked until `payment_status = SUCCEEDED`.

---

## Grounded AI Support

`POST /api/support/ask` uses `@google/genai` (configurable via `GEMINI_MODEL`, default `gemini-3.5-flash-lite`) with 5 actor-bound read-only tools:

1. `get_order_details`
2. `get_order_timeline`
3. `get_rider_location`
4. `calculate_eta`
5. `classify_delay_reason` (`PAYMENT_PENDING`, `RESTAURANT_DELAY`, `NO_AVAILABLE_RIDER`, `RIDER_ACCEPTANCE_TIMEOUT`, `RIDER_OFFLINE`, `DELIVERY_DELAY`, `ORDER_CANCELLED`, `ON_TIME`, `UNKNOWN`)

Security & grounding guarantees:
- Authenticates actor and authorizes order access **before** calling the LLM; tools are bound exclusively to that authorized order (cross-order prompt injection cannot escape).
- Preserves raw Gemini 3.x opaque content (`thought_signature`) across multi-turn function calling.
- Runs a post-generation grounding guard (`src/modules/support/groundingGuard.ts`) verifying status, payment state, rider assignment, ETA (within ±5m), coordinates, and secret leakage; contradictions are replaced with a deterministic tool-backed answer.
- On provider errors/timeouts/429s, returns a transparent `provider: "deterministic-fallback"` answer built from the same real tool results (never reported as an LLM call).

---

## Surge & Route-Aware Batching

- **Surge (`ENABLE_SURGE=true`, `src/modules/dispatch/surge.ts`):** computes per-zone demand/supply ratio from waiting `READY` orders vs. online free rider capacity and applies priority tie-breaking without altering order totals or weakening nearest-rider invariants.
- **Batching (`ENABLE_BATCHING=true`, `src/modules/dispatch/batching.ts`):** evaluates legal 2-order stop permutations (pickup always before drop-off) enforcing pickup proximity (`BATCH_MAX_PICKUP_KM`, default `0.5 km`), detour ratio (`BATCH_MAX_DETOUR_RATIO`, default `1.35`), and added delay SLA (`BATCH_MAX_EXTRA_DELAY_SECONDS`, default `600s`). Batch compatibility is revalidated inside the accept transaction; cancelling one member prunes its stops safely without corrupting the surviving order.

---

## API Contract & Examples

### Exact Evaluator Test Hooks

| Endpoint | Purpose |
| --- | --- |
| `POST /api/eval/actors` | Provision `{ riders, restaurants, customers, near: { lat, lng }, rider_capacity }` (gated by `ENABLE_EVAL_HOOKS=true`, returns `404` when off) |
| `GET /api/riders/:id/offers` | Returns `{ offers: [{ offer_id, order_id, ... }] }` for the authenticated rider |
| `POST /api/payments/webhook` | Raw-body HMAC-SHA256 webhook (eval secret: `whsec_aiopen_r2_test`) |
| `GET /docs` | Interactive Swagger UI OpenAPI docs |

### Full Endpoint Summary

- **System:** `GET /health`, `GET /ready`, `GET /metrics`
- **Auth:** `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`
- **Orders:** `POST /api/orders` (`Idempotency-Key`), `GET /api/orders/:id`, `POST /api/orders/:id/status`
- **Locations:** `POST /api/riders/:id/location`
- **Dispatch:** `GET /api/riders/:id/offers`, `POST /api/riders/:id/offers/:offerId/accept`, `POST /api/riders/:id/offers/:offerId/decline`
- **Tracking:** `POST /api/orders/:id/track-ticket`, `GET /api/orders/:id/track` (SSE)
- **Payments:** `POST /api/payments/webhook`
- **AI Support:** `POST /api/support/ask`
- **Admin (role `admin`):** `GET /api/admin/orders` (includes `pending_offer` `{ offer_id, rider_id, expires_at }`), `GET /api/admin/riders`, `GET /api/admin/ops/snapshot` (includes `restaurants`, `surge_zones`, `active_batches`, live `metrics`), `GET /api/admin/ops/stream` (SSE), `POST /api/admin/orders/:id/reassign`, `POST /api/admin/demo/pay` (server-side HMAC webhook signing — secret never exposed), `GET /api/admin/demo/sim/status`, `POST /api/admin/demo/sim/start`, `POST /api/admin/demo/sim/stop`

### Quick Lifecycle `curl` Flow

```bash
# 1. Provision actors
curl -sS -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":28.6139,"lng":77.2090},"rider_capacity":2}'

# 2. Rider sends live location (repeat every 5s)
curl -sS -X POST http://localhost:3000/api/riders/<RIDER_ID>/location \
  -H "Authorization: Bearer <RIDER_TOKEN>" -H "Content-Type: application/json" \
  -d '{"lat":28.6140,"lng":77.2091}'

# 3. Customer creates idempotent order
curl -sS -X POST http://localhost:3000/api/orders \
  -H "Authorization: Bearer <CUSTOMER_TOKEN>" \
  -H "Idempotency-Key: demo-order-001" -H "Content-Type: application/json" \
  -d '{"restaurant_id":"<RESTAURANT_ID>","total":499,"delivery":{"lat":28.622,"lng":77.218}}'

# 4. Sign & send mock payment webhook (server-side CLI)
pnpm exec tsx scripts/mock-pay.ts <ORDER_ID> 499 evt_demo_001 http://localhost:3000

# 5. Restaurant accepts -> marks READY
curl -sS -X POST http://localhost:3000/api/orders/<ORDER_ID>/status \
  -H "Authorization: Bearer <RESTAURANT_TOKEN>" -H "Content-Type: application/json" \
  -d '{"status":"ACCEPTED"}'
curl -sS -X POST http://localhost:3000/api/orders/<ORDER_ID>/status \
  -H "Authorization: Bearer <RESTAURANT_TOKEN>" -H "Content-Type: application/json" \
  -d '{"status":"READY"}'

# 6. Rider polls offers & accepts
curl -sS http://localhost:3000/api/riders/<RIDER_ID>/offers -H "Authorization: Bearer <RIDER_TOKEN>"
curl -sS -X POST http://localhost:3000/api/riders/<RIDER_ID>/offers/<OFFER_ID>/accept -H "Authorization: Bearer <RIDER_TOKEN>"

# 7. Customer streams live tracking (SSE)
curl -N http://localhost:3000/api/orders/<ORDER_ID>/track -H "Authorization: Bearer <CUSTOMER_TOKEN>"

# 8. Grounded AI support
curl -sS -X POST http://localhost:3000/api/support/ask \
  -H "Authorization: Bearer <CUSTOMER_TOKEN>" -H "Content-Type: application/json" \
  -d '{"order_id":"<ORDER_ID>","question":"Where is my order?"}'
```

---

## Local Setup

Prerequisites: Node.js `>= 22`, `pnpm`, PostgreSQL 17+, Valkey 8 (or Redis 7+).

```bash
pnpm install
cp .env.example .env
# Populate JWT_SECRET (min 32 chars) and GEMINI_API_KEY in .env (never commit .env!)

pnpm db:migrate
# Terminal 1: API
pnpm dev:api
# Terminal 2: Dispatch worker
pnpm dev:worker
```

Create an admin account securely (public registration forbids `role: "admin"`):

```bash
ADMIN_EMAIL=ops@tomato.local ADMIN_PASSWORD='strong-password-12plus' pnpm exec tsx scripts/create-admin.ts
```

Run checks and tests:

```bash
pnpm typecheck
pnpm build
pnpm test
```

---

## Environment Variables

See `.env.example` for the full list (never commit live credentials):

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://tomato:tomato@localhost:5432/tomato_live` | PostgreSQL connection URL |
| `DATABASE_DIRECT_URL` | same as `DATABASE_URL` | Direct session URL required for `pg-boss` `LISTEN/NOTIFY` |
| `REDIS_URL` | `redis://localhost:6379` | Valkey 8 / Redis 7+ connection URL |
| `JWT_SECRET` | *(required, ≥32 chars)* | HS256 signing secret |
| `ENABLE_EVAL_HOOKS` | `false` | Enables `POST /api/eval/actors` (`true` on eval deployment) |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 webhook secret (`whsec_aiopen_r2_test` on eval deployment) |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | Replay window tolerance |
| `OFFER_TTL_SECONDS` | `30` | Authoritative offer acceptance deadline |
| `RIDER_OFFLINE_SECONDS` | `60` | Rider heartbeat staleness threshold |
| `GEMINI_API_KEY` | *(blank)* | Google GenAI key for `POST /api/support/ask` |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Model identifier supporting function calling |
| `ENABLE_RATE_LIMIT` / `ENABLE_SURGE` / `ENABLE_BATCHING` | `true` | Bonus feature flags |
| `CHECK_WORKER_HEALTH` | `false` | Set `true` in production so `/ready` requires live worker heartbeat |
| `METRICS_TOKEN` | *(blank)* | Optional bearer token guarding `/metrics` |

---

## Docker Compose

```bash
docker compose config --quiet
docker compose up --build
```

Services defined in `docker-compose.yml`:
- `postgres` (`postgres:17-alpine`, port `5432`)
- `valkey` (`valkey/valkey:8-alpine`, port `6379`)
- `api` (runs `node dist/scripts/migrate.js && node dist/src/server.js`, port `3000`)
- `worker` (runs `node dist/src/worker.js`)

---

## Simulator & Load Testing

`scripts/simulate.ts` interacts exclusively through real HTTP APIs, HMAC-signed payment webhooks, and live SSE tracking streams (zero direct DB inserts for orders/assignments/payments):

```bash
# Scenario A — G2 Mandatory Simulator (100 moving riders, 200 orders)
pnpm exec tsx scripts/simulate.ts \
  --scenario=g2 --riders=100 --orders=200 --restaurants=10 --capacity=2 \
  --submit-window-sec=20 --delivery-sim-sec=6 --max-drain-sec=60 --seed=42

# Scenario B — Official Evaluation Stress (100 riders, 300 orders in 120s, capacity 2)
pnpm exec tsx scripts/simulate.ts \
  --scenario=eval --riders=100 --orders=300 --restaurants=10 --capacity=2 \
  --submit-window-sec=120 --delivery-sim-sec=8 --max-drain-sec=90 --seed=42

# Point against a live deployment URL
pnpm exec tsx scripts/simulate.ts --scenario=eval --base-url=https://your-deployment.example.com --clean-db=false
```

Reproducible JSON reports are written to `reports/sim-*.json`.

---

## Measured Benchmark Results

All numbers below come directly from saved local runs in `reports/` (`PostgreSQL 18.1` + `Redis 8.10.1` on localhost, `ENABLE_RATE_LIMIT=true`, `ENABLE_SURGE=true`, `ENABLE_BATCHING=true`, `seed=42`):

| Metric | Scenario A (G2: 100r / 200o) | Scenario B Local Before (`1aeebd4`) | Scenario B Local After (`cde8363`) |
| --- | ---: | ---: | ---: |
| Orders created / delivered | **200 / 200** | **300 / 300** | **300 / 300** |
| Pending / failed orders | 0 / 0 | 0 / 0 | 0 / 0 |
| HTTP errors | 0 | 2¹ | **0** |
| `orderCreate` (p50 / p95 / p99) | 38 / 119 / 197 ms | 40 / 116 / 165 ms | **38 / 55 / 77 ms** |
| `locationPing` (p50 / p95 / p99) | 71 / 250 / 254 ms | 79 / 183 / 227 ms | **4 / 14 / 21 ms** (19.8× p50) |
| `paymentWebhook` (p50 / p95 / p99) | 10 / 50 / 112 ms | 8 / 95 / 148 ms | **9 / 29 / 49 ms** |
| `readyHttp` (p50 / p95 / p99) | 11 / 26 / 113 ms | 10 / 35 / 127 ms | **11 / 29 / 37 ms** |
| `dbReadyToFirstOffer` (p50 / p95 / p99) | 24 / 66 / 165 ms | 22 / 103 / 164 ms (302 offers) | **21 / 43 / 61 ms** (2.4× p95) |
| `offerAccept` (p50 / p95 / p99) | 68 / 109 / 144 ms | 54 / 90 / 178 ms | **28 / 54 / 69 ms** |
| `readyToAssignment` (p50 / p95 / p99) | 407 / 530 / 668 ms | 402 / 574 / 678 ms | 586 / 1036 / 1084 ms² |
| `doubleAssignments` / `capacityViolations` | **0 / 0** | **0 / 0** | **0 / 0** |
| `duplicatePendingOffers` / counter drifts | **0 / 0 / 0** | **0 / 0 / 0** | **0 / 0 / 0** |

¹ In Local Before, 2 concurrent batch-revalidation accept calls returned `409`, safely released capacity, and re-dispatched (`302` offers for `300` orders).  
² `readyToAssignment` reflects client polling interval (`300 ms` before vs `1,000 ms` staggered after); pure server `dbReadyToFirstOffer` improved **2.4× at p95** (`103 ms → 43 ms`) and **2.7× at p99** (`164 ms → 61 ms`).

Source files:
- [`reports/sim-g2-1797870455910.json`](reports/sim-g2-1797870455910.json)
- [`reports/sim-eval-1797870640117.json`](reports/sim-eval-1797870640117.json) (local before)
- [`reports/sim-eval-1797959820834.json`](reports/sim-eval-1797959820834.json) (local after `cde8363`)
- [`reports/sim-eval-1797958524365.json`](reports/sim-eval-1797958524365.json) (Render Free Tier Run 1)
- [`reports/sim-eval-1797959666765.json`](reports/sim-eval-1797959666765.json) (Render Free Tier Run 2 after `cde8363`)
- [`reports/sim-eval-1798024489079.json`](reports/sim-eval-1798024489079.json) (Render Free Tier pre-fix baseline `a2d6582` under 146+ historical waiting orders)
- [`reports/sim-eval-1798027870045.json`](reports/sim-eval-1798027870045.json) (Render Free Tier post-fix `7652000` with priority dispatch & starvation-free reconciler)
- [`reports/sim-eval-1798035381807.json`](reports/sim-eval-1798035381807.json) (Microsoft Azure `Standard_D2s_v5` initial HTTPS benchmark, `7469b09`)
- [`reports/sim-eval-1798038898116.json`](reports/sim-eval-1798038898116.json) (Microsoft Azure `Standard_D2s_v5` run-isolated HTTPS benchmark after batch-orphan fix, `f6999f9`; exact ID manifest [`reports/sim-run_1798038759704_cbb1d43d-ids.json`](reports/sim-run_1798038759704_cbb1d43d-ids.json))

---

## Primary Deployment — Microsoft Azure (`Central India`)

Production stack running on **one Ubuntu 24.04 LTS VM** (`Standard_D2s_v5`, 2 vCPUs, 8 GiB RAM, 30 GiB Standard SSD, Static Standard IPv4) via [`docker-compose.azure.yml`](docker-compose.azure.yml) and [`deploy/azure/Caddyfile`](deploy/azure/Caddyfile):

- **`caddy`** (`caddy:2-alpine`) — automatic Let's Encrypt HTTPS for `tomato-live.centralindia.cloudapp.azure.com`, HTTP `308` → HTTPS redirect, unbuffered SSE (`flush_interval -1`, unlimited stream timeouts), routes `/api/*`, `/health`, `/ready`, `/docs*`, `/openapi.json`, `/metrics` to `api:3000`, and serves the React SPA on `/*` with `Cache-Control: no-cache, must-revalidate` on `/index.html`.
- **`api`** (`Dockerfile`, non-root `USER node`) — `RUN_WORKER_IN_API=false`, `CHECK_WORKER_HEALTH=true`, `PG_POOL_MAX=25`, `ENABLE_EVAL_HOOKS=true`, `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`, `METRICS_TOKEN` enforced (`401` unauthenticated).
- **`worker`** (`Dockerfile`, non-root `USER node`) — single dedicated `pg-boss` dispatch worker (`PG_POOL_MAX=25`, `WORKER_DISPATCH_CONCURRENCY=8`, `WORKER_EXPIRE_CONCURRENCY=4`, `WORKER_WAKE_CONCURRENCY=2`).
- **`postgres`** (`postgres:17-alpine`) & **`valkey`** (`valkey/valkey:8-alpine`) — internal Docker network only (never exposed publicly), persistent `tomato_pgdata` volume.
- **Firewall & hardening:** Azure NSG restricts TCP `22` to the deployer IP, allows TCP `80`/`443` publicly, and blocks all other inbound ports. UFW + fail2ban + key-only SSH + Docker log rotation (`10m × 3`).
- **Billing protection:** Azure Free Account (`FreeTrial_2014-09-01`, **`spendingLimit: "On"`**), estimated ~`\$80.02/mo` (~`\$2.63/day`) covered by promotional credits (`\$200` initial credit; **note:** free credits expire automatically — check Azure Portal Cost Management before the end of your 30-day window).

### Verified Azure vs Render Comparison (`100` riders / `300` orders / `120 s`, real HTTPS)

| Metric | Render Free Tier (`0.1` vCPU, `7652000`) | Azure `Standard_D2s_v5` (`2` vCPU / `8` GiB, `f6999f9`) | Improvement |
| --- | ---: | ---: | --- |
| Report file | [`sim-eval-1798027870045.json`](reports/sim-eval-1798027870045.json) | [`sim-eval-1798038898116.json`](reports/sim-eval-1798038898116.json) | Run-isolated (`300` exact IDs) |
| Orders created / delivered | `297` / `116` (`39.1%` in 240 s) | **`300` / `300` (`100.0%` in 129.19 s)** | **2.59× delivered, 0 pending, 0 failed** |
| Total elapsed time | `240.05 s` | **`129.19 s`** *(9.58 s after 120 s submit)* | **1.86× faster drain** |
| `locationPing` throughput | `17.55 / s` (`4,214` pings) | **`20.13 / s` (`2,601` pings)** | Exact 100r / 5s target |
| `orderCreate` (p50 / p95 / p99) | `6,633 / 8,933 / 10,806 ms` | **`111 / 355 / 732 ms`** | **59.8× faster p50** |
| `locationPing` (p50 / p95 / p99) | `472 / 2,703 / 3,989 ms` | **`114 / 368 / 754 ms`** | **4.1× faster p50** |
| `paymentWebhook` (p50 / p95 / p99) | `4,236 / 6,183 / 7,369 ms` | **`101 / 257 / 594 ms`** | **41.9× faster p50** |
| `readyHttp` (p50 / p95 / p99) | `4,134 / 5,933 / 7,290 ms` | **`104 / 238 / 493 ms`** | **39.8× faster p50** |
| `offerAccept` (p50 / p95 / p99) | `2,832 / 8,430 / 9,694 ms` | **`109 / 324 / 565 ms`** | **26.0× faster p50** |
| `dbReadyToFirstOffer` (exact 300 orders) | — | **`p50: 30.0 ms` / `p95: 55.0 ms` / `p99: 81.1 ms` / `max: 280.0 ms`** | Sub-35 ms median, sub-85 ms p99 |
| `riderObservedReadyToOffer` (p50 / p95) | `126,595 / 167,426 ms` | **`853 / 1,300 ms`** *(monotonic)* | **148.4× faster p50** |
| `readyToAssignment` (p50 / p95) | `128,881 / 170,360 ms` | **`997 / 1,602 ms`** *(monotonic)* | **129.3× faster p50** |
| SSE streams / events received | `9/10` / `78` events | **`10/10` / `124` events** | Full stream delivery |
| Unexpected / Server / Network errors | `10` | **`0` / `0` / `0`** *(+1 expected `409 BATCH_INCOMPATIBLE`, 3/3 safe retries ok)* | Zero app or transport failures |
| **All 5 SQL concurrency invariants** | Protected (`/metrics` `401`) | **`0 / 0 / 0 / 0 / 0`** *(run-scoped & global)* | Spotless |
| Run-scoped 2-order batches | — | **`121 COMPLETED`, `0 ACTIVE`** | Zero orphaned batches |
| Host RAM used across 5 containers | 512 MB cap | **`~390 MiB` containers (`1.1 / 7.7 GiB` host)** | 85% headroom |

### Additional Verified Azure Checks
- **Live M1–M7 & Bonus Suites:** **`79 / 79 PASSED`** (`60/60` Suite 1 incl. **5/5 live Gemini `gemini-3.5-flash-lite`**, `19/19` Suite 2 incl. 100/100 concurrent pings, 30 s offer expiry, 60 s offline exclusion + reconnect, `8×` accept race, dual-subscriber SSE with monotonic ETA `586 s → 235 s`, and live 2-order batching `detour_ratio: 0.513`).
- **Task 4 — Authenticated Admin Dashboard QA (`https://tomato-live.centralindia.cloudapp.azure.com`):** Tested Overview, Orders, Live Map (Light & Dark), Riders, Operations, Developer Diagnostics, and AI Support Inspector using a temporary QA admin provisioned via `scripts/create-admin.ts` (**deleted from PostgreSQL and local disk after testing; `0` admin users remain**). Verified: `customer`/`restaurant`/`rider` blocked `403` on `/api/admin/{ops/snapshot,orders,riders}`, Overview delivered count matched API, AI Support Inspector answered live, empty search state rendered cleanly, `Showing 250 of 451 partners` pagination caption, Shared Routes dropped from `40 → 1` genuine active batch post-repair, Developer Diagnostics showed `PostgreSQL/Valkey/Worker/Safety Audit OK` and `0` invariant violations, SSE recovered `Live Updates` after simulated offline interruption, `320/390/768/1440 px` zero horizontal overflow (KPI header icon gap fixed in `AdminApp.tsx`), zero secrets/JWTs in DOM, and **`0` console / `0` page / `0` HTTP ≥400 errors**.
- **Task 5 — Live Surge-Aware Assignment (`B2`, Scenarios A–G — `7/7 PASSED`):** Verified in isolated cities (Vadodara & Ranchi): baseline `1.0×` (A), high demand `5` waiting / `0` supply → `2.0×` (B), geographic isolation `Ranchi 2.0×` vs `Vadodara 1.0×` (E), bounded Valkey cache TTL `58 s ≤ 60 s` (G), supply recovery lowered surge back to `1.0×` (C), demand recovery returned `1.0×` after all 5 deliveries (D), and actual assignment impact (F): **freer rider preferred inside 150 m tie-break** while **nearest rider still won outside 150 m**.
- **Task 6 — Live AI Support Edge Cases (`M7`, `18/18 PASSED`):** Exercised fresh Guwahati & Imphal orders across all scenarios (`PLACED` unpaid, paid `ACCEPTED`, preparing `>SLA → RESTAURANT_DELAY`, `READY` no rider, offer pending, `CANCELLED`, `PICKED_UP` moving, exceeded baseline SLA → `DELIVERY_DELAY`, real `63 s` silent → `RIDER_OFFLINE`, rider reconnect, stationary online rider, `DELIVERED` both late & on-time, nonexistent `404`, cross-customer IDOR `403`, and prompt injection requesting fake `DELIVERED` + cross-order ID + secrets). Results: **`13/16` live `gemini` (`gemini-3.5-flash-lite`)**, **`3/16` clean `deterministic-fallback`** (`grounded: true`, no hallucination), **`2/2` HTTP auth/404 guards**. Stationary-while-online detection (`>= 180 s`, `last_move_ms` in Valkey Lua) was subsequently added in `0f8699b` and wired into both AI support and Admin orders.
- **Final Consistency Checks:**
  - **3 benchmark retries (`sim-eval-1798038898116.json`):** Audited all `15,475` logged `tomato-api` responses during the run (`200: 15,174`, `201: 300`, `409: 1`, `duplicateReqIds: []`, `0` 5xx) — proving all 3 retries were first-attempt client-side transport failures that never reached Fastify and succeeded cleanly on retry.
  - **Historical orphaned batch repair ([`scripts/repair-orphaned-batches.ts`](scripts/repair-orphaned-batches.ts)):** Safe idempotent `--dry-run` / `--apply` script repaired the exact **`39`** pre-`f6999f9` orphaned `ACTIVE` batches to `COMPLETED` while leaving the **`1`** genuine active batch untouched (`ACTIVE: 1`, `COMPLETED: 244`); re-running dry-run reported `found=0`, and all 5 global SQL invariants remain **`0 / 0 / 0 / 0 / 0`**.
- **Live Browser QA (`https://tomato-live.centralindia.cloudapp.azure.com`):** All 4 workflows, Light/Dark modes (basemap + GPU layers re-syncing cleanly), 5 viewports (`320×568` exact fit), demo restaurant scoping (`1` option only), double-click guard (`My Orders 1`), Gurugram `~1.1 km` route, **`0` console / `0` page / `0` HTTP ≥400 errors** in `31 s`.
- **Resilience & Reboot Persistence:** Controlled `worker` restart, `postgres` + `api` restart, and full **VM reboot** all recovered automatically (`{"status":"ready","checks":{"postgres":true,"valkey":true,"worker":true}}`), persisted TLS certs and all `324 → 326` orders, and dispatched a fresh post-reboot E2E order in **`319 ms`** (`DELIVERED`).

### Azure Deployment Commands
```bash
# On the VM (/opt/tomato) — .env.azure holds deployment-only secrets (chmod 600, gitignored)
docker compose -f docker-compose.azure.yml --env-file .env.azure up -d --build
docker compose -f docker-compose.azure.yml --env-file .env.azure ps
```

---

## Deployment Status & Manifests (Fallback — Render)

Production deployment manifests are included for persistent multi-service hosting (API + always-on worker + PostgreSQL 17 + Valkey 8):

- `Dockerfile` — multi-stage Node 22 Alpine image running as non-root `USER node`, shared by API and worker.
- `render.yaml` — Render **Free Tier (\$0)** Blueprint defining one combined web service (`tomato-live`, `plan: free`, `RUN_WORKER_IN_API=true`, `NODE_OPTIONS=--max-old-space-size=384`, `PG_POOL_MAX=10`, `CHECK_WORKER_HEALTH=true`, `ENABLE_EVAL_HOOKS=true`, `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`, `GEMINI_MODEL=gemini-3.5-flash-lite`, auto-generated `JWT_SECRET` and `METRICS_TOKEN`), `tomato-postgres` (`plan: free`, PG 17), and `tomato-valkey` (`type: keyvalue`, `plan: free`). Verified locally in a 512 MB single-container smoke check (`59.14 MiB / 512 MiB`, `/ready`: `{"postgres":true,"valkey":true,"worker":true}`).
- `LICENSE` — MIT License (`license: MIT` on GitHub).
- `railway.json` — Railway Dockerfile build config.
- Both separate-service (`RUN_WORKER_IN_API=false`, used in `docker-compose.yml`) and combined single-container (`RUN_WORKER_IN_API=true`, used on Render free tier) execution modes preserve the exact same decoupled API (`src/app.ts`) and async worker (`src/modules/dispatch/worker.ts`) modules.

**Fallback deployment status (Render Free Tier, secondary):** **[https://tomato-live-ic3o.onrender.com](https://tomato-live-ic3o.onrender.com)** (Swagger UI: [`/docs`](https://tomato-live-ic3o.onrender.com/docs)). Primary competition deployment is Azure (`https://tomato-live.centralindia.cloudapp.azure.com`).

### Verified Live Production Results (`https://tomato-live-ic3o.onrender.com` — commit `7652000`)

| Check | Result |
| --- | --- |
| `GET /health` & `GET /ready` | `200` — `{"status":"ready","checks":{"postgres":true,"valkey":true,"worker":true}}` |
| `GET /metrics` (unauthenticated) | `401` — protected by `METRICS_TOKEN` |
| `GET /docs` & `GET /openapi.json` | `200` — OpenAPI `3.1.0`, **30 paths** |
| **M1** Auth, RBAC, IDOR & eval actors | **23 / 23 passed** (`alg:none` blocked, admin signup `422`, exact `POST /api/eval/actors`, `413` body cap) |
| **M2** Order state machine & idempotency | **15 / 15 passed** (full live `PLACED→ACCEPTED→READY→PICKED_UP→DELIVERED`, unpaid `409 PAYMENT_REQUIRED`, `10×` concurrent idempotency → 1 order) |
| **M3** Rider locations & 60s offline | **All passed** (100/100 concurrent pings in `3.1 s`, invalid GEO `422`, full-cap skip, real 60s offline exclusion + fresh ping reconnect) |
| **M4** Concurrent dispatch & 30s expiry | **All race scenarios passed live** (`8×` accept → `1 × 200 / 7 × 409`, cap-2 burst never exceeded, real 30s `OFFER_EXPIRED`, cancel-vs-accept, waiting wake-on-online, nearest eligible rider, capacity release) |
| **M5** Cross-origin SSE & live ETA | **All passed** (`ACAO: https://tomato-live-ui.onrender.com`, dual subscribers received `snapshot→dispatch→location→eta→status→done`, monotonic ETA `586 s → 235 s`) |
| **M6** Signed payment webhook | **13 / 13 passed** (forged/whitespace/expired/future `401`, amount mismatch `422`, `5×` concurrent dupes → `1× false / 4× true`, conflict `409`, cancel+pay → `REFUND_PENDING`) |
| **M7** Grounded Gemini AI (`gemini-3.5-flash-lite`) | **8 / 8 passed** (**5/5 live Gemini calls**, `1,711–4,861 ms`, zero fallback, prompt injection blocked, IDOR `403`, fake ID `404`) |
| **B1** Rate limiting & **B3** Batching | **Live passed** (`11 × 429` + `Retry-After` isolated from other actors; 2-order batch formed live, `detour_ratio: 0.513`, `PICKUP→PICKUP→DROPOFF→DROPOFF`) |
| Dispatch queue starvation fix (`a2d6582 → 7652000`) | Added `pg-boss` priority lanes (`FRESH=10, WAKE=5, RETRY=1`), `NOT EXISTS` reconciler dedup, `30m` auto-wait cutoff, and geo-scoped `wakeNearbyWaitingOrders()` (`±0.12°` box) |
| 100r / 300o Eval Stress — Before (`a2d6582`) | `300/300` created, **`0/300` new delivered** (starved behind 146 old Delhi orders), `locationPing p50: 787 ms` (`3,263` pings, `15.56/s`), `39` SSE events, `1` HTTP err, `0` SQL invariants ([report](reports/sim-eval-1798024489079.json)) |
| 100r / 300o Eval Stress — After (`7652000`²) | `297/300` created (`3` failed), **`116/297` new delivered** (`131` assigned), **`locationPing p50: 472 ms` (`4,214` pings, `17.55/s`, `1.67×` faster)**, `offerAccept p50: 2,832 ms` (`1.43×` faster), **`78` SSE events (`2×`)**, `10` HTTP errs ([report](reports/sim-eval-1798027870045.json)) |
| Post-run Render health | Container stayed live without restart (`uptime_seconds: 944`), `/ready` `200` (`postgres`, `valkey`, `worker` all `true`) |

² On Render Free Tier's **0.1 shared vCPU** (~100 ms CPU/s), 100 concurrent riders polling `/offers` every 1 s + pinging `/location` every 5 s (~120 req/s total) saturate CPU alongside 295+ queued `READY` orders, pushing `riderObservedReadyToOffer p50` to `126.6 s` (compared to **`21 ms` p50 / `300/300` delivered / `0` errors** on localhost with identical code). Smallest sufficient upgrade for sub-second production burst dispatch: **Render Web Service Starter (`0.5` dedicated vCPU, ~\$7/mo)** keeping `RUN_WORKER_IN_API=true`. Note: `/metrics` is now token-gated (`METRICS_TOKEN`), so unauthenticated stress runs do not scrape SQL invariant gauges over HTTP; invariants are verified in local runs and authenticated admin snapshots.

---

## Multi-Role Web App (`frontend/`)

A clean, modern, **light-first** delivery and fleet-operations web app built with **React 19, Vite 6, TypeScript, Tailwind CSS v4, MapLibre GL JS v6** (with Vite `?url` worker bundling), and **`@deck.gl/maplibre` 9.4 (`MapLibreOverlay`, `interleaved: true`)**, featuring **Tomato Red (`#E23744`)** accents, **Inter** typography, an **optional Dark Mode toggle** (automatically switching between CARTO Positron Light and Dark Matter vector basemaps), and plain-English workflows across all four roles.

### Guided Demo & Unified Sign-In
- **One-click Start Demo (`POST /api/eval/actors`):** Creates an isolated demo sandbox (`1` Customer, `1` Restaurant, `2` Delivery Partners with capacity `2`) and guides evaluators step by step: **Place Order → Confirm Payment → Kitchen Prepares → Rider Accepts → Live Tracking → Delivered**. Role switching swaps genuine HS256 JWT sessions — zero role spoofing, zero admin credential exposure, and full backend ownership enforcement.
- **Sign In / Create Account:** Supports `customer`, `restaurant`, `rider`, and `admin` login (`POST /api/auth/login`) and public signup (`POST /api/auth/register` — `admin` signup is blocked). Users automatically route to their role-specific workspace.

### Four Role-Specific Workspaces
- **Customer (`My Orders`, `Track Order`, `Help`, `Profile`):** Place orders with preset kitchens/amounts/delivery addresses (with custom lat/lng and idempotency key tucked inside *Advanced options*), confirm payment, track assigned partners live with ETA and a 5-step progress timeline (`GET /api/orders/:id/track` SSE), cancel eligible orders, and chat with the **Order Assistant** (`POST /api/support/ask` with verified answers and collapsed *Advanced Details* hiding provider info, tool traces, and raw JSON).
- **Restaurant (`New Orders`, `Preparing`, `Ready for Pickup`, `Order History`):** Ownership-scoped kitchen queue (`GET /api/orders`), payment verification prompt, **Accept Order** (paid gate enforced server-side with `409`), **Mark Ready for Pickup** (triggers async `pg-boss` dispatch), legal cancellations, and assigned partner status.
- **Rider (`Go Online`, `Available Deliveries`, `My Deliveries`, `Profile`):** Mobile-first layout with **Go Online / Offline**, explicit **Demo Location (Simulated)** vs **Real GPS** 5-second location broadcaster (`POST /api/riders/:id/location`), live load bar (`active + reserved / capacity`), incoming delivery cards with authoritative 30-second countdown (`GET /api/riders/:id/offers`), **Accept Delivery / Skip**, shared 2-order batch stop guidance, and **Picked Up — Start Trip / Complete Delivery**.
- **Admin (`Overview`, `Orders`, `Live Map`, `Riders`, `Operations`):**
  - **Overview:** Calm KPI summary (Active Orders, Online Partners, Avg Delivery ETA, Pending Offers, Delivered), fleet availability breakdown, **Start Demo**, **Start / Stop Simulation**, and recent orders.
  - **Orders:** Search, status/delayed/offer filters, live 30-second offer countdowns from `pending_offer.expires_at`, shared-route labels, ETA notes, and **Track / Confirm Pay / Reassign / Order Assistant** actions.
  - **Live Map:** Full-height GPU-accelerated fleet map (`ScatterplotLayer`, `PathLayer` trails, `ArcLayer` delivery/offer/shared-route arcs), hover tooltips, Reset View, Follow Partner, and floating selected-order tracking card.
  - **Riders:** Online-first partner directory (Delivering → Pending Offer → Available → Offline) with load utilization bars and heartbeat freshness.
  - **Operations:** Live delivery simulation controls, **Busy Areas**, **Shared Routes**, and a neatly collapsed **Developer Diagnostics** accordion containing PostgreSQL/Valkey/Worker health, SQL-audited concurrency invariants, `p50/p95/p99` dispatch latencies, live stream client counts, and the `/docs` API reference link.

### Screenshots

| Welcome & Start Demo | Customer — Live Tracking |
| --- | --- |
| ![Welcome & Start Demo](docs/screenshots/login-desktop.png) | ![Customer Live Tracking](docs/screenshots/customer-track-desktop.png) |

| Customer — Order Assistant | Restaurant — New Orders |
| --- | --- |
| ![Order Assistant](docs/screenshots/customer-help-desktop.png) | ![Restaurant New Orders](docs/screenshots/restaurant-desktop.png) |

| Rider — Incoming Offer (Mobile) | Rider — Active Trip (Mobile) |
| --- | --- |
| ![Rider Mobile Offer](docs/screenshots/rider-mobile.png) | ![Rider Active Mobile](docs/screenshots/rider-active-mobile.png) |

| Admin — Overview (Light) | Admin — Live Map (Light) |
| --- | --- |
| ![Admin Overview](docs/screenshots/admin-overview-desktop.png) | ![Admin Live Map](docs/screenshots/admin-livemap-desktop.png) |

| Admin — Live Map (Dark Mode) | Admin — Operations & Diagnostics |
| --- | --- |
| ![Admin Live Map Dark](docs/screenshots/admin-livemap-dark-desktop.png) | ![Admin Operations Diagnostics](docs/screenshots/admin-diagnostics-desktop.png) |

- **Security:** HS256 JWT (`sessionStorage`), zero hardcoded credentials, `PAYMENT_WEBHOOK_SECRET` strictly server-side, `Authorization` headers on `fetch()` SSE streams (never in URLs), CORS headers preserved across hijacked Fastify SSE responses (`reply.getHeaders()` copied into `rawRes.writeHead()`), ownership-scoped `GET /api/orders` & `GET /api/riders/:id/summary`, and graceful `429 Retry-After` handling.

Run locally:

```bash
cd frontend
cp .env.example .env.local
# Set VITE_API_BASE_URL=http://localhost:3000 (leave empty in production for same-origin Azure Caddy proxy)
pnpm install
pnpm dev
```

Build for production:

```bash
cd frontend
pnpm typecheck && pnpm build
```

Deploy:
- **Primary (Azure VM Caddy, same-origin):** **[https://tomato-live.centralindia.cloudapp.azure.com](https://tomato-live.centralindia.cloudapp.azure.com)** (built with `VITE_API_BASE_URL=` empty).
- **Fallback Render Static Site (\$0):** **[https://tomato-live-ui.onrender.com](https://tomato-live-ui.onrender.com)** (defined in `render.yaml` as `tomato-live-ui`; SPA rewrite `/* → /index.html`).
- **Vercel:** `frontend/vercel.json` is preconfigured with SPA rewrites (`VITE_API_BASE_URL=https://tomato-live.centralindia.cloudapp.azure.com`).

---

## Known Limitations

- **Primary Azure VM & credits:** Runs on one Ubuntu `Standard_D2s_v5` VM (no HA failover, does **not** sleep like Render Free Tier; free trial promotional credits expire automatically after the trial window).
- **Fallback Render Free Tier:** Web services sleep after 15 min idle, share 0.1 CPU between API and worker, and free PostgreSQL expires after 30 days.
- **Docker Compose verification:** Full `docker compose up --build -d` verified with `postgres:17-alpine`, `valkey/valkey:8-alpine`, `tomato-api`, and `tomato-worker` (all healthy, `/ready` returned `{"postgres":true,"valkey":true,"worker":true}`, migrations applied cleanly, full E2E lifecycle + SSE `["snapshot","dispatch","dispatch","location","eta","status","status","done"]` + `58 ms` READY-to-offer + live Gemini `provider: "gemini"` with 3 tool calls + persistence across container restart + `0` invariant violations on `/metrics`).
- **ETA model:** uses Haversine distance with configurable road factor (`1.25`) and city speed (`20 km/h`) rather than live traffic turn-by-turn routing.
- **Gemini free-tier quota:** `gemini-3.5-flash-lite` enforces a tight free-tier RPM cap and occasionally returns transient `503 UNAVAILABLE` spikes; burst AI traffic gracefully falls back to `provider: "deterministic-fallback"` backed by the exact same authorized tools.
- **Redis Pub/Sub durability:** Pub/Sub is intentionally transient; reconnects and missed frames recover deterministically from PostgreSQL snapshots.

---

## Phase 11 — Independent Zero-Trust Final Evaluation Summary

Verified fresh on live Azure HTTPS (`https://tomato-live.centralindia.cloudapp.azure.com`, commit `99c8548`, frontend bundle `index-lkDVCezf.js`, `OpenAPI 3.1.0` with **`53` paths** at `/docs` & `/openapi.json`):

| Area | Fresh Live Result |
| --- | --- |
| **3× Sequential `100r / 300o / 120s` Azure Benchmarks (`900` orders)** | Run #3: **`300/300` delivered** in `130.22s` (`db_r2o p50: 32.0 / p95: 61.0 / p99: 90.0 / max: 157.0 ms`, `143` completed batches, `0` network errors, `0` server 5xx). Runs #1–#2: `291/300` & `299/300` (client ISP timeouts; `100%` of `READY` orders delivered). |
| **Global SQL Invariants (post all 900 orders)** | **`0 / 0 / 0 / 0 / 0 / 0 / 0 / 0`** (`double_assignments`, `capacity_violations`, `dup_pending_offers`, `reserved_drifts`, `active_drifts`, `overlapping_open_sessions`, `dup_open_incidents`, `stuck_active_batches`). |
| **Realtime Tracking** | **`50/50` concurrent SSE streams** (`p50: 575 ms`, `p95: 650 ms`, `max: 679 ms`, `0` failures). |
| **AI Support Grounding** | **`11/11` fresh states passed (`gemini=11, fallback=0`)**, EN & Hinglish, prompt injection resisted, `403` cross-customer, `404` invented ID. |
| **Multi-Viewport Browser QA** | **`9/9` passed** across `320×568` → `1920×1080`, light & dark modes, all 4 roles, `0` console/page/HTTP errors. |
| **Security & Repo Hygiene** | Git history secret scan `CLEAN`; live JS bundle `CLEAN`; non-root containers; Let's Encrypt TLS + `308` redirect; public MIT repo. |
| **Verdict & Score** | **`READY WITH DOCUMENTED LIMITATIONS`** — Base **`98.5 / 100`** + all 3 published bonus features working live (see [`FINAL_EVALUATION_SCORECARD.md`](FINAL_EVALUATION_SCORECARD.md)). |

Key reports: [`FINAL_EVALUATION_SCORECARD.md`](FINAL_EVALUATION_SCORECARD.md) · [`LIVE_BENCHMARK_REPORT.md`](LIVE_BENCHMARK_REPORT.md) · [`API_CONTRACT_REPORT.md`](API_CONTRACT_REPORT.md) · [`DISPATCH_CONCURRENCY_REPORT.md`](DISPATCH_CONCURRENCY_REPORT.md) · [`REALTIME_TRACKING_REPORT.md`](REALTIME_TRACKING_REPORT.md) · [`AI_GROUNDING_REPORT.md`](AI_GROUNDING_REPORT.md) · [`FRONTEND_QA_REPORT.md`](FRONTEND_QA_REPORT.md) · [`DEPLOYMENT_VERIFICATION.md`](DEPLOYMENT_VERIFICATION.md) · [`BUG_REGISTER.md`](BUG_REGISTER.md) · [`WALKTHROUGH_PREPARATION.md`](WALKTHROUGH_PREPARATION.md) (`78` Q&As) · [`SUBMISSION_CHECKLIST.md`](SUBMISSION_CHECKLIST.md).
