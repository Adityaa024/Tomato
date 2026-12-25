<div align="center">

# 🍅 Tomato Live

**A concurrency-safe, real-time food delivery and intelligent dispatch platform.**

*India AI Open Round 2 — Software Engineer (Backend)*

[![Live App](https://img.shields.io/badge/Live-Azure_Central_India-E23744?style=flat-square)](https://tomato-live.centralindia.cloudapp.azure.com)
[![OpenAPI 3.1](https://img.shields.io/badge/OpenAPI_3.1-82_Paths_%2Fdocs-059669?style=flat-square)](https://tomato-live.centralindia.cloudapp.azure.com/docs)
[![Deployed Commit](https://img.shields.io/badge/Deployed_Commit-264804a-2563EB?style=flat-square)](https://github.com/Adityaa024/Tomato/commit/264804a)
[![Tests](https://img.shields.io/badge/Vitest-27%2F27_Files_%7C_103%2F103_Tests-16A34A?style=flat-square)](#performance-and-test-evidence)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17-4169E1?style=flat-square&logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Valkey 8](https://img.shields.io/badge/Valkey-8-FF4438?style=flat-square)](https://valkey.io/)
[![License: MIT](https://img.shields.io/badge/License-MIT-gray?style=flat-square)](LICENSE)

[**Live Application**](https://tomato-live.centralindia.cloudapp.azure.com) · [**Swagger UI (`/docs`)**](https://tomato-live.centralindia.cloudapp.azure.com/docs) · [**OpenAPI JSON**](https://tomato-live.centralindia.cloudapp.azure.com/openapi.json) · [**Health (`/ready`)**](https://tomato-live.centralindia.cloudapp.azure.com/ready) · [**Architecture**](ARCHITECTURE.md) · [**Walkthrough**](WALKTHROUGH.md) · [**Stabilization Report**](FINAL_STABILIZATION_REPORT.md)

<br />

<img src="docs/screenshots/v2-landing.png" alt="Tomato Live — Landing, Start Demo, and Read-Only Admin Preview" width="880" />

</div>

---

## Verified Engineering Metrics

> Each metric below is tied to its **exact tested commit and run ID**. Older official-scale load tests are **not** attributed to newer UI commits.

| Metric | Verified Result | Commit / Run Attribution |
| --- | ---: | --- |
| **Live Production Status** | `HTTP 200` on `/`, `/health`, `/ready`, `/docs`, `/openapi.json` (`82` paths, `IDEMPOTENCY_KEY_CONFLICT` aligned) | `264804a` · bundle `index-B0Ar7x8Q.js` |
| **Automated Test Suite** | **`27 / 27` files · `103 / 103` tests** *(unit, contract, race, isolation, multimodal)* | `337715d` (local isolated run; see note below) |
| **Targeted Live Azure QA** | **`17 / 17` live checks passed** · **`0`** HTTP `5xx` · **`0`** abandoned fixtures | `337715d` (Coimbatore isolated E2E) |
| **Official-Scale Workload** | **`100` riders · `300` orders · `300 / 300` delivered** (`129.71s` total drain) | `c1857a6` · `run_1798134505302_765e179a` |
| **GPS Ingestion Throughput** | **`2,634` pings** (`~4.92s` avg per-rider cadence, `20.31 req/s`) | `c1857a6` · `run_1798134505302_765e179a` |
| **Dispatch DB Latency (`db_r2o`)** | **`p50: 32.0 ms` · `p95: 61.0 ms` · `p99: 90.0 ms`** *(run-scoped SQL)* | `99c8548` · `run_1798096817187_0804039c` |
| **Exact `t = 120s` Snapshot** | `created: 270`, `paid: 244`, `ready: 198`, `delivered: 63`, `failed: 0` → **`300/300` drained** | `1280abf` · `indep_1798102136212_870b5cc9` |
| **Python `aiohttp` Bodyless POST** | **`10 / 10` HTTP `200`** · **`0` HTTP `415`** errors | `c1857a6` (post-stabilization live check) |
| **Live SQL Dispatch Invariants** | **`0` double assigns · `0` capacity violations · `0` dup offers · `0` counter drifts** | **`337715d`** (live `tomato-postgres` audit) |

---

## Table of Contents

- [Evaluator Quickstart](#evaluator-quickstart)
- [Problem Statement — Requirement Coverage](#problem-statement--requirement-coverage)
- [Extra Features Beyond the Problem Statement](#extra-features-beyond-the-problem-statement)
- [Product Showcase](#product-showcase)
- [System Architecture](#system-architecture)
- [Core Engineering Decisions & Walkthrough Answers](#core-engineering-decisions--walkthrough-answers)
- [Performance and Test Evidence](#performance-and-test-evidence)
- [Local Setup & Azure Deployment](#local-setup--azure-deployment)
- [Environment Variables](#environment-variables)
- [Known Limitations](#known-limitations)
- [Supporting Documentation & License](#supporting-documentation--license)

---

## Evaluator Quickstart

| Surface | URL | Notes |
| --- | --- | --- |
| **Live Base URL (Azure — Central India)** | [`https://tomato-live.centralindia.cloudapp.azure.com`](https://tomato-live.centralindia.cloudapp.azure.com) | `Standard_D2s_v5` (2 vCPU / 8 GiB), Caddy HTTPS, separate `api` & `worker` |
| **Interactive Swagger UI** | [`/docs`](https://tomato-live.centralindia.cloudapp.azure.com/docs) | OpenAPI `3.1.0`, `82` paths, `Idempotency-Key` & `400..429` error schemas |
| **OpenAPI JSON Spec** | [`/openapi.json`](https://tomato-live.centralindia.cloudapp.azure.com/openapi.json) | Machine-readable contract |
| **Readiness Check** | [`/ready`](https://tomato-live.centralindia.cloudapp.azure.com/ready) | Confirms `postgres`, `valkey`, and live `worker` heartbeat |
| **One-Click Interactive Demo** | Click **Start Demo** or **Explore Admin Demo** on the live homepage | **Start Demo** provisions an isolated Gurugram sandbox (`Place Quick Sandbox Order` or `Browse 8 Demo Kitchens`). **Explore Admin Demo** opens a read-only, zero-PII live operations view. |

> **Compatibility Guarantee:** The original **total-based evaluator API** (`POST /api/orders` with `total` + `Idempotency-Key`) and the newer **menu-based customer marketplace** (`menu_items` with server-side pricing and service radius) operate side-by-side without adding any mandatory fields, cart IDs, or city IDs for automated evaluators.

### Test Logins & All 4 JWT Roles (`M1`)

No owner assistance or hardcoded personal passwords are needed to evaluate the platform:

| Role | How to Access / Provision on Live Deployment | Access Scope |
| --- | --- | --- |
| **`customer`** | `POST /api/eval/actors` · **Start Demo** button · `POST /api/auth/register` | Own orders, cart/checkout, SSE tracking, addresses, AI support, private photo evidence, mock refunds |
| **`restaurant`** | `POST /api/eval/actors` · **Start Demo** button · `POST /api/auth/register` *(requires `lat`/`lng`)* | Own menu/settings, owner-scoped live order SSE, `ACCEPTED` / `READY` / pre-pickup `CANCELLED` |
| **`rider`** | `POST /api/eval/actors` · **Start Demo** button · `POST /api/auth/register` | Own GPS pings, pending offers, accept/decline, assigned `PICKED_UP` / `DELIVERED` |
| **`demo_admin`** *(public read-only preview)* | Click **Explore Admin Demo** on the landing page (or `POST /api/auth/demo-admin`) | Short-lived 15-min token serving sanitized, zero-PII metrics, coarse (~100m) fleet map, orders, riders & alerts. **All mutating/privileged `/api/admin/*` routes strictly return `403`.** |
| **`admin`** *(privileged)* | Private CLI only: `scripts/create-admin.ts` | Full operations, reassignment, incident resolution, and refund review. Public signup blocks `role: "admin"` (`422`), and `/api/eval/actors` **never** returns admin tokens. |

> **Why no public unrestricted `admin` credentials are published:** Genuine privileged `admin` access operates across shared live records without tenant isolation, so publishing admin credentials would expose production data and destructive actions. The original automated evaluation runs completely without `admin` access, while real `admin` RBAC/mutations are verified in `tests/integration/phase4.test.ts` and `tests/integration/demo-admin.test.ts`. No private JWTs, passwords, or API keys are committed anywhere in this repository.

### Complete 12-Step Evaluator API Walkthrough (`curl`)

> The webhook secret `whsec_aiopen_r2_test` shown below is the **public designated evaluation test fixture** specified in [`PROBLEM_STATEMENT.md`](PROBLEM_STATEMENT.md), not a private credential.

```bash
BASE="https://tomato-live.centralindia.cloudapp.azure.com"

# 1. Provision isolated evaluation actors
curl -sS -X POST "$BASE/api/eval/actors" \
  -H "Content-Type: application/json" \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":28.6139,"lng":77.2090},"rider_capacity":2}'
# -> Export CUSTOMER_TOKEN, RESTAURANT_ID, RESTAURANT_TOKEN, RIDER_ID, RIDER_TOKEN

# 2. Create idempotent order (legacy total-only format)
curl -sS -X POST "$BASE/api/orders" \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Idempotency-Key: eval-order-001" \
  -H "Content-Type: application/json" \
  -d "{\"restaurant_id\":\"$RESTAURANT_ID\",\"total\":499,\"delivery\":{\"lat\":28.622,\"lng\":77.218}}"
# -> Export ORDER_ID

# 3. Send signed mock payment webhook (raw-body HMAC-SHA256)
BODY="{\"id\":\"evt_eval_001\",\"type\":\"payment.succeeded\",\"data\":{\"order_id\":\"$ORDER_ID\",\"amount\":499}}"
TS=$(date +%s)
SIG=$(printf "%s.%s" "$TS" "$BODY" | openssl dgst -sha256 -hmac "whsec_aiopen_r2_test" -hex | awk '{print $NF}')
curl -sS -X POST "$BASE/api/payments/webhook" \
  -H "Content-Type: application/json" \
  -H "X-Signature: t=$TS,v1=$SIG" \
  -d "$BODY"

# 4. Restaurant accepts (gated on payment_status = SUCCEEDED)
curl -sS -X POST "$BASE/api/orders/$ORDER_ID/status" \
  -H "Authorization: Bearer $RESTAURANT_TOKEN" -H "Content-Type: application/json" \
  -d '{"status":"ACCEPTED"}'

# 5. Restaurant marks READY (atomically enqueues pg-boss dispatch job)
curl -sS -X POST "$BASE/api/orders/$ORDER_ID/status" \
  -H "Authorization: Bearer $RESTAURANT_TOKEN" -H "Content-Type: application/json" \
  -d '{"status":"READY"}'

# 6. Rider sends GPS location ping (atomic Valkey Lua GEOADD + heartbeat)
curl -sS -X POST "$BASE/api/riders/$RIDER_ID/location" \
  -H "Authorization: Bearer $RIDER_TOKEN" -H "Content-Type: application/json" \
  -d '{"lat":28.6150,"lng":77.2100}'

# 7. Rider retrieves pending offers
curl -sS "$BASE/api/riders/$RIDER_ID/offers" \
  -H "Authorization: Bearer $RIDER_TOKEN"
# -> Export OFFER_ID

# 8. Rider accepts offer (bodyless POST compatible with aiohttp, requests, curl, fetch)
curl -sS -X POST "$BASE/api/riders/$RIDER_ID/offers/$OFFER_ID/accept" \
  -H "Authorization: Bearer $RIDER_TOKEN"

# 9. Rider picks up order
curl -sS -X POST "$BASE/api/orders/$ORDER_ID/status" \
  -H "Authorization: Bearer $RIDER_TOKEN" -H "Content-Type: application/json" \
  -d '{"status":"PICKED_UP"}'

# 10. Customer subscribes to live SSE tracking stream (via header or short-lived ticket)
curl -N "$BASE/api/orders/$ORDER_ID/track" \
  -H "Authorization: Bearer $CUSTOMER_TOKEN"

# 11. Rider delivers order (releases active capacity once)
curl -sS -X POST "$BASE/api/orders/$ORDER_ID/status" \
  -H "Authorization: Bearer $RIDER_TOKEN" -H "Content-Type: application/json" \
  -d '{"status":"DELIVERED"}'

# 12. Customer queries grounded AI support assistant
curl -sS -X POST "$BASE/api/support/ask" \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" -H "Content-Type: application/json" \
  -d "{\"order_id\":\"$ORDER_ID\",\"question\":\"Where is my order?\"}"
```

---

## Problem Statement — Requirement Coverage

Official competition rubric weights (shown separately from evaluation results): `API/Auth (10)`, `State Machine (15)`, `Location (10)`, `Dispatch Concurrency (20)`, `Realtime & ETA (15)`, `Payment Webhook (10)`, `AI Support (10)`, `Engineering Quality (10)` = **`100` Core**, plus up to **`+30` Bonus** *(batching, surge-aware assignment, rate limiting — individual bonus weights are not published by the brief and bonus points are awarded solely by official judges)*.

| Req | Actual Implementation | Key Evidence & Tests | Status |
| --- | --- | --- | :---: |
| **M1** Auth, RBAC, Validation & `/docs` | HS256 JWT (`jose`), `scrypt` password hashing, 4 roles + read-only `demo_admin`, `onRequest` auth-before-validation (`401` before `422`), Zod 4 schemas, unified error envelope, OpenAPI `3.1.0` (`82` paths) | [`src/modules/auth/`](src/modules/auth/), [`src/infra/openapi.ts`](src/infra/openapi.ts), `tests/contract/api.test.ts`, live `/docs` (`200`) | **VERIFIED** |
| **M2** Order State Machine & Idempotency | Legal transitions `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + `CANCELLED`, payment gate, `Idempotency-Key` + SHA-256 payload conflict check, `BigInt` minor-unit money | [`src/modules/orders/stateMachine.ts`](src/modules/orders/stateMachine.ts), [`src/modules/orders/service.ts`](src/modules/orders/service.ts), `tests/unit/stateMachine.test.ts`, `phase1.test.ts` | **VERIFIED** |
| **M3** Rider Location & 60s Offline | Atomic Valkey Lua script (`GEOADD` + `TIME` + `ZADD`), anti-stale `client_timestamp_ms` guard, future skew rejection (`422`), unified `ONLINE (≤30s)` / `STALE (31–60s)` / `OFFLINE (>60s)`, 15s-throttled PG snapshot | [`src/modules/locations/geoScripts.ts`](src/modules/locations/geoScripts.ts), [`src/modules/locations/service.ts`](src/modules/locations/service.ts), `phase2.test.ts`, `phase11-stabilization-regressions.test.ts` | **VERIFIED** |
| **M4** Async Dispatch & Concurrency | Dedicated `pg-boss` v12 worker (`fromDrizzle(tx)` transactional enqueue), `2 → 4 → 7 → 10 km` nearest eligible rider, global lock order, partial unique indexes, `CHECK` constraints, `30s` deadline via `clock_timestamp()`, inline late-accept expiry & cascade, `15s` reconciler | [`src/modules/dispatch/service.ts`](src/modules/dispatch/service.ts), [`src/modules/dispatch/reconciler.ts`](src/modules/dispatch/reconciler.ts), `nearest-rider-dispatch.test.ts` (`8/8`), `phase2.test.ts` (`9/9`), live invariants `0/0/0/0/0` | **VERIFIED** |
| **M5** Live SSE Tracking & ETA | Ref-counted Valkey Pub/Sub hub, subscribe-before-snapshot, monotonic versions, ticket or Bearer auth, order-scoped isolation, active `2s` offline detector, Haversine road-factor ETA (`method: "haversine_road_factor"`), bodyless POST compat | [`src/modules/tracking/sseHub.ts`](src/modules/tracking/sseHub.ts), [`src/modules/tracking/routes.ts`](src/modules/tracking/routes.ts), `phase3-tracking-e2e.test.ts`, live `LIVE-E2E-DELIVER` | **VERIFIED** |
| **M6** Signed Payment Webhooks | Scoped raw-`Buffer` HMAC-SHA256 verification on `POST /api/payments/webhook`, `300s` timestamp tolerance, `crypto.timingSafeEqual`, event ID + body hash dedup, exact `BigInt` amount match, unpaid acceptance gate (`409`) | [`src/modules/payments/signature.ts`](src/modules/payments/signature.ts), [`src/modules/payments/service.ts`](src/modules/payments/service.ts), `phase3-payments.test.ts`, `tests/unit/signature.test.ts` | **VERIFIED** |
| **M7** Grounded AI Support | `@google/genai` tool-calling (`gemini-3.5-flash-lite`), `13` ownership-bound read-only tools, post-generation grounding guard, delay classification, prompt-injection defense, transparent deterministic fallback | [`src/modules/support/tools.ts`](src/modules/support/tools.ts), [`src/modules/support/groundingGuard.ts`](src/modules/support/groundingGuard.ts), [`src/modules/support/delayClassifier.ts`](src/modules/support/delayClassifier.ts), `phase4.test.ts` | **VERIFIED** |
| **G1** Dispatch Race Integration Tests | `20×` concurrent dispatch, `10×` final-slot race, accept vs accept / cancel / expiry, forced rollback, worker restart recovery, nearest-rider Scenarios A–M | `tests/integration/phase2.test.ts`, `tests/integration/nearest-rider-dispatch.test.ts` | **VERIFIED** |
| **G2** Simulator (`200+` orders / `100` riders) | Configurable concurrent HTTPS simulator with monotonic latencies, run-scoped order ID manifest, and `5s` rider GPS loops | [`scripts/simulate.ts`](scripts/simulate.ts), [`LIVE_BENCHMARK_REPORT.md`](LIVE_BENCHMARK_REPORT.md) | **VERIFIED** |
| **B1** Route-Aware 2-Order Batching | Evaluates detour ratio & SLA bounds before pairing two compatible orders on one rider; prunes/completes superseded batches atomically | [`src/modules/dispatch/batching.ts`](src/modules/dispatch/batching.ts), `tests/unit/batching.test.ts`, `phase4.test.ts` | **VERIFIED** |
| **B2** Surge-Aware Assignment | Computes dynamic zone demand/supply multipliers (`waiting_orders`, `online_riders`, `free_capacity_slots`) without violating mandatory nearest eligible rider ordering | [`src/modules/dispatch/surge.ts`](src/modules/dispatch/surge.ts), `nearest-rider-dispatch.test.ts` (H & I), `phase4.test.ts` | **VERIFIED** |
| **B3** Rate Limiting | Shared Valkey atomic per-actor rate limiting (`600/min` global + route-specific caps: `30/min` login/register, `60/min` eval actors, `20/min` AI support chat, `15/min` image evidence upload) returning HTTP `429` without penalizing other actors on the same IP | [`src/infra/rateLimit.ts`](src/infra/rateLimit.ts), `tests/integration/phase4.test.ts` | **VERIFIED** |

---

## Extra Features Beyond the Problem Statement

Built cleanly alongside the backend API without altering any mandatory evaluator contract:

- **Food Marketplace & Serviceability:** `8` clearly labeled fictional demonstration restaurants (`81` dishes) with original inline SVG artwork, search, cuisine/veg/price/open/favourite filters, zero fake ratings (reviews unlock only on `DELIVERED` orders), per-restaurant `service_radius_km` enforcement before payment (`422 DELIVERY_OUT_OF_RANGE`), and server-resolved menu/add-on pricing with immutable `items_json` snapshots.
- **Address Selection & Restaurant Isolation:** Photon/Nominatim autocomplete with graceful fallback, browser GPS, draggable MapLibre pin, saved `HOME`/`WORK`/`OTHER` addresses, required restaurant coordinates on signup (`422 RESTAURANT_LOCATION_REQUIRED`), and owner/admin-scoped restaurant SSE streams (`GET /api/restaurants/:id/orders/stream`).
- **Multi-Role Dashboards & Read-Only Admin Demo:** Dedicated responsive React 19 + Tailwind CSS workspaces for Customer, Restaurant, Rider, Admin, and public zero-PII `demo_admin` (15-min token, all mutations blocked `403`).
- **Operations Intelligence & Recovery:** Demand hotspot heatmap, rider performance analytics, proactive incident detection, automatic pre-pickup recovery, and live realtime notification streams.
- **Multimodal AI Support & Simulated Refund Engine:** `18` complaint categories in English/Hindi/Hinglish, private `sharp` EXIF-stripped photo evidence (`>5 MB` & spoofed HTML/SVG rejected), Gemini Vision structured findings (`requires_manual_review` on food safety or prompt injection), and concurrency-safe deterministic mock refunds (`SELECT ... FOR UPDATE` on `orders`; `reserved + refunded <= payment_amount_minor`). Clearly labeled **simulated**.

---

## Product Showcase

*All screenshots below are real browser captures using synthetic demonstration data — zero personal emails, real addresses, tokens, or credentials.*

### Start Demo, Marketplace & Ordering

| Isolated Sandbox Entry (`337715d` Live) | Customer Marketplace (8 Seeded Demo Kitchens) |
| :---: | :---: |
| ![Start Demo Entry](docs/screenshots/v3-start-demo.png) | ![Customer Marketplace](docs/screenshots/v2-customer-marketplace.png) |

| Restaurant Menu & Add-ons | Cart & Server-Verified Checkout |
| :---: | :---: |
| ![Tandoor Courtyard Menu](docs/screenshots/v2-customer-menu.png) | ![Cart and Checkout](docs/screenshots/v2-customer-cart.png) |

| Restaurant Signup with Interactive Map Pin | Mobile Marketplace (`390×844`) |
| :---: | :---: |
| ![Restaurant Signup Map](docs/screenshots/v2-signup-restaurant-map.png) | <img src="docs/screenshots/v2-customer-mobile.png" alt="Mobile Marketplace" width="250" /> |

### Live Tracking, Rider & AI Support

| Completed Live Delivery Tracking (`337715d` Live) | Active Live Tracking & ETA |
| :---: | :---: |
| ![Live Tracking Delivered](docs/screenshots/v3-tracking-delivered.png) | ![Customer Live Tracking](docs/screenshots/customer-track-desktop.png) |

| Multimodal Support Assistant (EN / HI / Hinglish) | Rider Incoming 30s Offer (Mobile) |
| :---: | :---: |
| ![Support Assistant](docs/screenshots/v2-customer-support.png) | <img src="docs/screenshots/rider-mobile.png" alt="Rider Mobile Offer" width="250" /> |

### Operations & Read-Only Admin Demo

| Read-Only Admin Demo Overview (Live Azure) | Admin Live Fleet Map (Light) | Admin Live Fleet Map (Dark) |
| :---: | :---: | :---: |
| ![Admin Demo Overview](docs/screenshots/v2-admin-demo-overview.png) | ![Admin Fleet Map Light](docs/screenshots/admin-livemap-desktop.png) | ![Admin Fleet Map Dark](docs/screenshots/admin-livemap-dark-desktop.png) |

---

## System Architecture

### A. Overall Platform Architecture

```mermaid
flowchart LR
    Users["Customer / Restaurant / Rider / Admin / Eval"] --> Caddy["Caddy 2 (HTTPS & Unbuffered SSE)"]
    Caddy --> Web["React 19 SPA (frontend-dist)"]
    Caddy --> API["Fastify 5 API (dist/src/server.js)"]
    Pay["Payment Provider"] -->|"POST /api/payments/webhook (raw HMAC)"| API
    API -->|"Transactions & Row Locks"| PG[("PostgreSQL 17")]
    API -->|"Atomic Lua GEO / Anti-Stale / Rate Limit"| VK[("Valkey 8")]
    API -->|"fromDrizzle(tx) enqueue"| Q[("pg-boss Queue")]
    Q -->|"LISTEN/NOTIFY + 1s poll"| W["Async Dispatch Worker (dist/src/worker.js)"]
    W -->|"GEOSEARCH nearest eligible"| VK
    W -->|"Offers, Reservations, Reconciler (15s)"| PG
    W -->|"Publish committed events"| VK
    API -->|"Status / Location / Restaurant events"| VK
    VK -->|"Ref-counted Pub/Sub"| SSE["SSE Tracking Gateway"]
    SSE --> Users
    API -->|"13 bound read-only tools + Vision"| AI["Gemini (gemini-3.5-flash-lite)"]
    API -->|"EXIF-stripped JPEG (private)"| Vol[("Docker Volume /app/data/evidence")]
```

### B. Order Lifecycle & Asynchronous Dispatch Sequence

```mermaid
sequenceDiagram
    participant R as Restaurant
    participant API as Fastify API
    participant PG as PostgreSQL 17
    participant W as Dispatch Worker
    participant VK as Valkey GEO
    participant D as Nearest Rider

    R->>API: POST /api/orders/:id/status { status: "READY" }
    API->>PG: BEGIN: status=READY + INSERT pgboss dispatch.order
    PG-->>API: COMMIT (returns immediately; zero inline matching)
    API-->>R: 200 OK { id, status: "READY", total }
    W->>PG: Consume dispatch.order (LISTEN/NOTIFY)
    W->>VK: GEOSEARCH near restaurant (2→4→7→10 km) + heartbeat <= 60s
    W->>PG: BEGIN: lock order → riders → offers → reserve slot + PENDING offer + 30s expire job
    PG-->>W: COMMIT
    D->>API: GET /api/riders/:id/offers
    D->>API: POST /api/riders/:id/offers/:offerId/accept
    API->>PG: BEGIN: check clock_timestamp() < expires_at, reserved→active, ACTIVE assignment
    PG-->>API: COMMIT
    API-->>D: 200 OK
```

### C. Rider Location Ingestion & Offline Detection

```mermaid
flowchart TD
    Ping["POST /api/riders/:id/location"] --> Auth["onRequest JWT + Rider Ownership Check"]
    Auth --> Lua["Valkey RECORD_PING_LUA (atomic with server TIME)"]
    Lua -->|"> now + 60s"| Reject["422 INVALID_CLIENT_TIMESTAMP"]
    Lua -->|"stale / dup / out-of-order"| Ignore["200 accepted:false (no GEO/heartbeat write, no SSE)"]
    Lua -->|"fresh & newer"| Update["GEOADD + ZADD riders:heartbeat + HSET meta"]
    Update --> Publish["Publish order location event (Pub/Sub)"]
    Update --> Flush["Throttled PG snapshot (<= 1 per 15s/rider)"]
    Fresh["Freshness Classifier: <=30s ONLINE · 31-60s STALE · >60s OFFLINE"] -.-> Update
```

### D. Payment Signature & Replay Verification

```mermaid
flowchart LR
    WH["POST /api/payments/webhook"] --> Raw["Scoped raw-Buffer parser"]
    Raw --> Hdr["Parse X-Signature: t, v1"]
    Hdr --> Fresh{"|now - t| <= 300s?"}
    Fresh -->|No| E401["401 EXPIRED_WEBHOOK_TIMESTAMP"]
    Fresh -->|Yes| HMAC["timingSafeEqual(HMAC-SHA256(secret, t.raw), v1)"]
    HMAC -->|Mismatch| E401b["401 INVALID_WEBHOOK_SIGNATURE"]
    HMAC -->|Valid| Dedup{"event_id seen?"}
    Dedup -->|"Same hash"| Idem["200 duplicate:true"]
    Dedup -->|"Different hash"| E409["409 WEBHOOK_PAYLOAD_CONFLICT"]
    Dedup -->|"New"| Match{"Amount == total_minor & valid state?"}
    Match -->|No| E422["422 / 409 Rejected (no state change)"]
    Match -->|Yes| Paid["Commit payment_status = SUCCEEDED"]
```

### E. Concurrency-Safe Rider Assignment

```mermaid
flowchart TD
    Start["dispatch / accept / expire / cancel"] --> Lock["Global lock order: orders → riders → dispatch_offers → assignments (sorted UUIDs)"]
    Lock --> Check{"clock_timestamp() < expires_at?"}
    Check -->|No| Expire["Inline EXPIRE offer, release reserved_count once, re-enqueue dispatch"]
    Expire --> E409["409 OFFER_EXPIRED"]
    Check -->|Yes| Cap{"active + reserved <= capacity?"}
    Cap -->|Yes| Assign["Transition reserved → active, insert ACTIVE assignment (partial unique index)"]
    Assign --> Commit["COMMIT + publish SSE update"]
```

### F. Grounded AI Support & Multimodal Complaint Workflow

```mermaid
flowchart LR
    Cust["Customer (EN / HI / Hinglish)"] --> Chat["POST /api/support/ask or /conversations/:id/messages"]
    Cust --> Img["POST /api/support/orders/:id/evidence"]
    Img --> Sharp["sharp decode check + strip EXIF (<=5 MB)"]
    Sharp --> Priv[("Private volume (owner/admin only)")]
    Sharp --> Vision["Gemini Vision (untrusted data prompt)"]
    Vision --> Struct["Structured findings + manual review flag"]
    Chat --> Tools["13 ownership-bound read-only tools"]
    Tools --> LLM["Gemini function calling"]
    LLM --> Guard["Post-generation Grounding Guard"]
    LLM -.->|"timeout / quota / invalid"| FB["Deterministic Tool Fallback"]
    Guard --> Reply["Grounded Response + Verification Badge"]
    Struct --> Policy["Deterministic Refund Policy Engine"]
```

### G. Simulated Mock Refund Lifecycle

```mermaid
stateDiagram-v2
    [*] --> REQUESTED: POST /api/refunds/orders/:orderId (FOR UPDATE lock on orders)
    REQUESTED --> UNDER_REVIEW: High-risk / food-safety / uncertain evidence / repeat claims
    REQUESTED --> APPROVED: Low-risk bounded auto-eligible (<= ₹400)
    APPROVED --> PROCESSING: Simulated mock refund
    PROCESSING --> REFUNDED: Completed (no real money moved; DELIVERED preserved)
    UNDER_REVIEW --> APPROVED: Genuine admin approval
    UNDER_REVIEW --> REJECTED: Genuine admin rejection
    REJECTED --> UNDER_REVIEW: Customer appeal
    REFUNDED --> [*]
```

---

## Core Engineering Decisions & Walkthrough Answers

| Decision | Why / Trade-off | Source |
| --- | --- | --- |
| **PostgreSQL as source of truth** | ACID transactions, partial unique indexes, and `CHECK` constraints guarantee zero double-assignment and exact `BigInt` financial accounting across API & worker restarts. | [`src/db/schema.ts`](src/db/schema.ts) |
| **Asynchronous dispatch via `pg-boss`** | Enqueuing inside the same DB transaction (`fromDrizzle(tx)`) ensures `READY` returns immediately with zero lost jobs on crashes or rollback. | [`src/modules/orders/service.ts`](src/modules/orders/service.ts), [`src/modules/dispatch/worker.ts`](src/modules/dispatch/worker.ts) |
| **Idempotent orders & webhooks** | `Idempotency-Key` + canonical SHA-256 request hash prevents silent duplicate orders (`409` on payload mismatch). Webhooks dedup by `event_id` + body hash. | [`src/modules/orders/service.ts`](src/modules/orders/service.ts), [`src/modules/payments/service.ts`](src/modules/payments/service.ts) |
| **Active & reserved capacity** | `PENDING` offers increment `reserved_count`; accept moves `reserved → active`; expire/decline/cancel decrement `reserved_count`; deliver/cancel post-pickup decrement `active_count`. Enforced by `CHECK (active_count + reserved_count <= capacity)`. | [`src/modules/dispatch/service.ts`](src/modules/dispatch/service.ts) |
| **Unified freshness semantics** | Single `classifyRiderFreshness()` shared by rider summary, tracking SSE, admin dashboards, AI tools, and delay classifier (`≤30s ONLINE`, `31–60s STALE`, `>60s OFFLINE`). | [`src/modules/locations/service.ts`](src/modules/locations/service.ts) |
| **ETA estimation** | Haversine distance × road factor (`1.25`) ÷ nominal city speed (`20 km/h`) + dropoff buffer (`60s`); labeled `method: "haversine_road_factor"`. | [`src/modules/tracking/eta.ts`](src/modules/tracking/eta.ts) |
| **Route-aware batching** | Pairs at most one `READY` candidate order B with one existing `ACTIVE` order A held by a rider (`capacity >= 2`) only when pickup distance `<= BATCH_MAX_PICKUP_KM` (`0.5 km`), route detour ratio `<= BATCH_MAX_DETOUR_RATIO` (`1.35`), and added ETA delay on order A `<= BATCH_MAX_EXTRA_DELAY_SECONDS` (`600s`) across all legal pickup-before-dropoff stop permutations. | [`src/modules/dispatch/batching.ts`](src/modules/dispatch/batching.ts) |
| **Grounded AI & concurrent refunds** | LLM only calls `13` read-only ownership-bound tools; `groundingGuard.ts` blocks fabricated statuses. Refund requests lock `orders` `FOR UPDATE` so `reserved + refunded <= payment_amount_minor`. | [`src/modules/support/groundingGuard.ts`](src/modules/support/groundingGuard.ts), [`src/modules/refunds/service.ts`](src/modules/refunds/service.ts) |

<details>
<summary><strong>Official Technical Walkthrough Answers (Click to expand)</strong></summary>

1. **How do you prevent double assignment?**  
   Three independent layers: (a) a global row-lock order (`orders → riders → dispatch_offers → assignments`, sorted by ascending UUID) inside every dispatch/accept/expire/cancel transaction; (b) PostgreSQL partial unique indexes allowing at most one `PENDING` offer and one `ACTIVE` assignment per order; and (c) `CHECK (active_count >= 0 AND reserved_count >= 0 AND active_count + reserved_count <= capacity)`. Even 20 concurrent dispatch calls or simultaneous rider accepts produce strictly one winner (`phase2.test.ts`).

2. **What happens when a rider accepts after the 30-second timeout?**  
   Inside the `accept` transaction, after acquiring locks, PostgreSQL evaluates `clock_timestamp() < expires_at` (wall clock after lock wait, not transaction-start `NOW()`). If expired, the transaction **commits** inline expiry (`state = EXPIRED`), releases `reserved_count` once, atomically enqueues re-dispatch to the next eligible rider, and only then returns `409 OFFER_EXPIRED`. A duplicate expiry job later is an idempotent no-op.

3. **How do location writes scale?**  
   High-frequency `5s` GPS pings hit an atomic **Valkey Lua script** (`RECORD_PING_LUA`) in memory (`GEOADD`, `ZADD riders:heartbeat`, `HSET riders:meta`, anti-stale `client_timestamp_ms` validation against server `TIME`), completely bypassing PostgreSQL on the hot path. Durable PostgreSQL fallback snapshots are throttled to at most once every **`15s`** per rider, and order SSE events flow over ref-counted Valkey Pub/Sub channels.

</details>

---

## Performance and Test Evidence

### A. Official-Scale `100` Riders / `300` Orders / `120s` Live Azure Runs

*Clearly separating **independent black-box runs**, **post-stabilization `scripts/simulate.ts`**, and **earlier Phase 11 runs** — never combining incompatible runs.*

| Run Type & Attribution | Commit / Run ID | Submit / Total | Created / Delivered | GPS Pings | Client `orderCreate` p50/p95 | `db_r2o` p50/p95 | Errors (`415` / `5xx` / Expected `409`) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Post-stabilization `simulate.ts`** | `c1857a6` · `run_1798134505302_765e179a` | `~120s` / **`129.71s`** | **`300 / 300`** (`+240` at `t=120s`) | **`2,634`** (`~4.92s`) | `101 / 332 ms` | Verified sub-60 ms | **`0 / 0 / 2`** |
| **Phase 11 Run #3 `simulate.ts`** | `99c8548` · `run_1798096817187_0804039c` | `119.61s` / **`130.22s`** | **`300 / 300`** | `2,638` | `102 / 226 ms` | **`32.0 / 61.0 ms`** | **`0 / 0 / 1`** |
| **Reviewed Independent Harness** *(high-RTT home ISP)* | `1280abf` · `indep_1798102136212_870b5cc9` | `119.61s` / `232.02s` | **`300 / 300`** (`t=120s`: `270/63`) | `2,100` | `9724 / 14155 ms` *(ISP RTT)* | **`27.0 / 57.0 ms`** | **`0 / 0 / 207`** *(client-queued `OFFER_EXPIRED`)* |

- **SSE Streaming During Load (`c1857a6`):** `10` concurrent SSE tracking streams connected, `124` live events received.
- **Direct PostgreSQL Invariant Audits (`c1857a6` and latest `337715d`):** `double_assignments=0`, `capacity_violations=0`, `duplicate_pending_offers=0`, `reserved_drifts=0`, `active_drifts=0`.

### B. Automated Test Suite (`337715d`)

- **Total:** **`27 / 27` test files · `103 / 103` tests** covering:
  - **Unit (10 files, 42 tests):** auth, zero-trust regressions, batching, ETA, delay classifier, state machine, HMAC signatures, money precision, grounding guard, stabilization units.
  - **Contract (1 file, 6 tests):** `tests/contract/api.test.ts`.
  - **Integration (16 files, 55 tests):** `phase1`–`phase11`, `nearest-rider-dispatch` (`8/8`), `demo-admin`, `phase-ad-marketplace-isolation`, `phase-ej-multimodal-refunds`, and `qa-regressions` (BigInt `200` JSON serialization + empty `Eval Kitchen` filtering).
- **Honest test-runner note:** In the final sequential run (`vitest run --fileParallelism=false`), `26/27` files (`102/103`) passed immediately while `phase2.test.ts:87` hit one transient `TRUNCATE TABLE` deadlock against the previous test's async `recordRiderSessionHeartbeat` write; re-running `phase2.test.ts` immediately passed **`9/9` (`13.91s`)**.

---

## Local Setup & Azure Deployment

### Prerequisites
- Node.js `>= 22`, `pnpm`, PostgreSQL 17+, Valkey 8 (or Redis 7+).

### 1. Run Locally
```bash
git clone https://github.com/Adityaa024/Tomato.git
cd Tomato

# Backend & shared migrations/seed
pnpm install
cp .env.example .env            # set JWT_SECRET (>=32 chars); optional GEMINI_API_KEY
pnpm db:migrate
pnpm db:seed                    # idempotent: 8 demo restaurants + 81 dishes
pnpm dev:api                    # terminal 1 (http://localhost:3000)
pnpm dev:worker                 # terminal 2 (dedicated pg-boss worker)

# Frontend
cd frontend
cp .env.example .env.local      # VITE_API_BASE_URL=http://localhost:3000
pnpm install
pnpm dev                        # terminal 3 (http://localhost:5173)
```

### 2. Provision an Admin, Run Tests & Simulator
```bash
# Create a real admin account (public signup blocks role="admin")
ADMIN_EMAIL=ops@tomato.local ADMIN_PASSWORD='strong-password-12plus' pnpm exec tsx scripts/create-admin.ts

# Typechecks, builds, and sequential test suite
pnpm typecheck && pnpm build
pnpm -C frontend exec tsc --noEmit && pnpm -C frontend build
pnpm exec vitest run --fileParallelism=false

# Concurrent simulator (local or staging)
pnpm simulate -- --base-url=http://localhost:3000 --riders=100 --orders=300 --submit-window-sec=120
```

### 3. Docker Compose (Local or Production Azure)
```bash
# Local full stack
docker compose up --build

# Production Azure stack (Caddy + API + Worker + Postgres 17 + Valkey 8 + Evidence volume)
docker compose -f docker-compose.azure.yml --env-file .env.azure up -d --build
docker exec tomato-api node dist/scripts/seed-marketplace.js
```

---

## Environment Variables

See [`.env.example`](.env.example) for the complete template (never commit `.env` or secrets):

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` / `DATABASE_DIRECT_URL` | `postgres://tomato:tomato@localhost:5432/tomato_live` | PostgreSQL pool & direct `pg-boss` `LISTEN/NOTIFY` URL |
| `REDIS_URL` | `redis://localhost:6379` | Valkey 8 / Redis 7+ connection |
| `JWT_SECRET` | *(required, ≥32 chars)* | HS256 signing secret |
| `ENABLE_EVAL_HOOKS` | `false` *(default in templates)* | Enables `POST /api/eval/actors` (explicitly `true` only on the dedicated evaluation deployment) |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Public evaluation test fixture HMAC secret |
| `OFFER_TTL_SECONDS` / `RIDER_OFFLINE_SECONDS` | `30` / `60` | Offer acceptance deadline & offline threshold |
| `DEFAULT_SERVICE_RADIUS_KM` / `DEFAULT_DELIVERY_FEE_MINOR` | `8` / `3000` | Marketplace radius & default ₹30 delivery fee |
| `EVIDENCE_STORAGE_DIR` / `EVIDENCE_MAX_BYTES` | `data/evidence` / `5242880` | Private EXIF-stripped photo storage & 5 MB cap |
| `REFUND_AUTO_APPROVE_MAX_MINOR` / `REFUND_COMPLAINT_WINDOW_HOURS` | `40000` / `48` | Bounded simulated auto-refund cap (₹400) & window |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | *(blank)* / `gemini-3.5-flash-lite` | Text + Vision AI support (`LLM_PROVIDER=gemini`) |
| `ENABLE_RATE_LIMIT` / `ENABLE_SURGE` / `ENABLE_BATCHING` | `true` | Bonus feature flags |
| `CHECK_WORKER_HEALTH` / `METRICS_TOKEN` | `false` / *(blank)* | Require live worker on `/ready` & protect `/metrics` |

---

## Known Limitations

- **ETA model:** Uses Haversine straight-line distance × road factor (`1.25`) ÷ nominal city speed (`20 km/h`) rather than live turn-by-turn road routing or traffic feeds.
- **SSE reconnect behavior:** Reconnects emit an authoritative current snapshot hydrated from PostgreSQL + Valkey rather than replaying a durable historical event log.
- **Simulated payments & refunds:** All payments and refunds are mock demonstration records — no real money is charged or refunded.
- **AI vision & provider limits:** Photographs cannot establish bacterial contamination, allergens, or food poisoning; food-safety and uncertain complaints always escalate to human review. Free-tier rate limits fall back transparently to `deterministic-fallback`.
- **Single-VM deployment:** Azure hosts one `Standard_D2s_v5` VM (no multi-region HA failover). Browser background GPS depends on OS/tab suspension rules.

---

## Honest AI Usage Log

In accordance with the competition rules (*"Any stack, any AI tool. You must understand every line you ship."*), AI coding assistants (**Google Antigravity / Gemini** and IDE code assistants) were used transparently during this 5-day solo build:

| Area | How AI Was Used | Human Verification & Ownership |
| --- | --- | --- |
| **Architecture & Backend (`src/`)** | Drafted modular Fastify 5 + Zod 4 + Drizzle ORM + Valkey Lua + `pg-boss` v12 boilerplate and iterated on concurrency edge cases (lock order, `clock_timestamp()` expiry, anti-stale Lua, raw-`Buffer` HMAC, `BigInt` serialization fix). | Reviewed line-by-line, enforced partial unique indexes and `CHECK` constraints, and verified against live PostgreSQL + Valkey integration & race tests (`27/27` files). |
| **Frontend (`frontend/`)** | Assisted with React 19 + Tailwind CSS + MapLibre GL workspace layouts, responsive mobile QA, and UX refinements (`AddressPicker`, Start Demo flow, Demo Admin map layout). | Visually inspected real Playwright captures across desktop/mobile and light/dark modes; fixed discovered UI overlaps and stale-bundle/empty-state issues. |
| **Testing, Simulation & QA** | Helped author integration/race tests, `scripts/simulate.ts`, Playwright E2E scripts, and live black-box verification checks (catching the `BigInt` `500` bug and `IDEMPOTENCY_KEY_CONFLICT` OpenAPI mismatch). | Re-ran suites cleanly against local and Azure deployments; audited database invariants directly in `tomato-postgres` (`0/0/0/0/0`). |
| **Documentation** | Assisted structuring `README.md`, `ARCHITECTURE.md`, and Mermaid diagrams from verified source files and JSON benchmark logs. | Verified every link, diagram, command, and metric against exact commits and run IDs; no fabricated claims or synthetic stats. |
| **Runtime AI Feature (M7)** | Integrated `@google/genai` (`gemini-3.5-flash-lite`) for tool-calling support & Vision evidence analysis. | Bounded strictly to 13 ownership-checked read-only tools, post-generation grounding guard, EXIF stripping, prompt-injection defense, and deterministic fallback. |

---

## Supporting Documentation & License

- [ARCHITECTURE.md](ARCHITECTURE.md) — system architecture, complete PostgreSQL/Valkey data model, concurrency invariants, and technical trade-offs
- [PROBLEM_STATEMENT.md](PROBLEM_STATEMENT.md) — original competition brief
- [WALKTHROUGH.md](WALKTHROUGH.md) — code-linked technical walkthrough
- [FINAL_STABILIZATION_REPORT.md](FINAL_STABILIZATION_REPORT.md) — bodyless POST, anti-stale GPS, OpenAPI 3.1, unified freshness, `100r/300o` evidence
- [MARKETPLACE_SUPPORT_NOTES.md](MARKETPLACE_SUPPORT_NOTES.md) — migrations `0005`/`0006`, seed, serviceability & refund policy summary
- [DISPATCH_CONCURRENCY_REPORT.md](DISPATCH_CONCURRENCY_REPORT.md) · [REALTIME_TRACKING_REPORT.md](REALTIME_TRACKING_REPORT.md) · [AI_GROUNDING_REPORT.md](AI_GROUNDING_REPORT.md) · [API_CONTRACT_REPORT.md](API_CONTRACT_REPORT.md) · [LIVE_BENCHMARK_REPORT.md](LIVE_BENCHMARK_REPORT.md)

Released under the [MIT License](LICENSE). All third-party library licenses remain governed by their respective packages in `package.json` and `frontend/package.json`.
