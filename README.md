<div align="center">

# 🍅 Tomato Live

**A concurrency-safe, real-time food delivery and intelligent dispatch platform.**

*India AI Open Round 2 — Software Engineer (Backend) · Solo Build*

[![Live App](https://img.shields.io/badge/Live-Azure_Central_India-E23744?style=flat-square)](https://tomato-live.centralindia.cloudapp.azure.com)
[![OpenAPI 3.1](https://img.shields.io/badge/OpenAPI_3.1-82_Paths_%2Fdocs-059669?style=flat-square)](https://tomato-live.centralindia.cloudapp.azure.com/docs)
[![App Revision](https://img.shields.io/badge/Deployed_Revision-Live_%2Fhealth-2563EB?style=flat-square)](https://tomato-live.centralindia.cloudapp.azure.com/health)
[![Vitest](https://img.shields.io/badge/Vitest-42%2B_Files_%7C_274%2B_Tests-16A34A?style=flat-square)](#performance-and-test-evidence)
[![CI](https://img.shields.io/badge/CI-GitHub_Actions-2088FF?style=flat-square&logo=githubactions&logoColor=white)](.github/workflows/ci.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17-4169E1?style=flat-square&logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Valkey 8](https://img.shields.io/badge/Valkey-8-FF4438?style=flat-square)](https://valkey.io/)
[![License: MIT](https://img.shields.io/badge/License-MIT-gray?style=flat-square)](LICENSE)

[**Live Application**](https://tomato-live.centralindia.cloudapp.azure.com) · [**Swagger UI (`/docs`)**](https://tomato-live.centralindia.cloudapp.azure.com/docs) · [**OpenAPI JSON**](https://tomato-live.centralindia.cloudapp.azure.com/openapi.json) · [**Readiness (`/ready`)**](https://tomato-live.centralindia.cloudapp.azure.com/ready) · [**Architecture**](ARCHITECTURE.md) · [**Walkthrough Prep**](docs/WALKTHROUGH_PREP.md)

<br />

<img src="docs/screenshots/v2-landing.png" alt="Tomato Live — Landing page with Start Demo and Read-Only Admin Demo" width="880" />

</div>

---

## 60-Second Proof Strip

> **Live Azure deployment:** Check the exact live deployed commit anytime via [`GET /health`](https://tomato-live.centralindia.cloudapp.azure.com/health) (green CI tracked dynamically via GitHub Actions). Includes `GEMINI_API_KEY_BACKUP` failover with `Retry-After` cooldown fast-fail, `415 UNSUPPORTED_MEDIA_TYPE` JSON media-type enforcement, documented cancellation cutoff rules, status-aware EN/HI/Hinglish AI refund grounding & role-aware fallback, monotonic frontend SSE durable `Last-Event-ID` cursor, and `BUG-001`–`BUG-020` / `FE-NEW-01`–`04` fixes. Historical benchmark baselines (`c048048`, `63d2924`, `67dbf78`, `f6f7b36`, `2939140`) remain preserved verbatim below, each tied strictly to its exact tested commit and environment — never merged across runs.

| Proof Point | Verified Result | Exact Attribution |
| --- | ---: | --- |
| **Live Production Health & Contract** | `HTTP 200` on `/`, `/health`, `/ready`, `/docs`, `/openapi.json` (`82` paths, `Demo Admin` tag, `replay` docs) · **`19 / 19`** external evaluator checks (`11.75s`) · `demo_admin` `/notifications/stream` `403` | `c048048` (live Azure HTTPS) |
| **Clean Automated Suite & Supply Chain** | **`35 / 35` files · `234 / 234` tests** passed in CI (`60.23s`, incl. Python `aiohttp`, `perJobResults`, `SseHub` reconnect, GPS retry, `109/109` AI grounding) · **`pnpm audit --prod`: `0` vulnerabilities** | `c048048` · CI [`51967995049`](https://github.com/Adityaa024/Tomato/actions/runs/51967995049) |
| **Live Azure Independent Burst (`d1fab2b`)** | **`300 / 300` `DELIVERED` in `69.79s`** (`5,934` reqs, `85.0 req/s`, `1,000` GPS pings, `r2o p50: 2.04s / p95: 5.10s`, **`0` `5xx`/timeouts**, `6` expected `409 BATCH_INCOMPATIBLE`, **`0` double-assign/capacity violations**, `max_active=2`) | `d1fab2b` · [`azure-official-d1fab2b-69s.json`](docs/benchmarks/azure-official-d1fab2b-69s.json) |
| **Live Azure Official-Scale (`c048048`)** | **`300 / 300` `DELIVERED`** (`156.50s`, client & PG match), **`db_r2o p50: 31.5 / p95: 97.2 / p99: 175.1 / max: 291.0 ms`**, **`166` batched (`55.3%`)**, **`10/10` SSE (`128` events)**, **`0` `5xx`/network/unexp `4xx`**, `1` expected `409 BATCH_INCOMPATIBLE`, **`16/17` live invariants = `0`** | `c048048` · [`azure-official-c048048-300of300.json`](docs/benchmarks/azure-official-c048048-300of300.json) |
| **50,000 Full HTTP Order Lifecycles** | **`50,000/50,000` delivered** (`1,191.43s`, `51.75 crt/s`, **`41.97 del/s`**, `0 ms` hold, `4 vCPU` `synchronous_commit=on`), `47,107` `5s` GPS pings, **`200/200` SSE `done`**, peak `q_created=10,336` drained (`q_retry=0`), **`0` fatal errors**, **`17/17` = `0` in `422 ms`** | `63d2924` · CI [`51958913819`](https://github.com/Adityaa024/Tomato/actions/runs/51958913819) · [`linux-http-50k.json`](docs/benchmarks/linux-http-50k.json) |
| **30-Min Sustained GPS (`2,000 pps`)** | **`3,600,000/3,600,000` real HTTP pings** (`1,800s`, **`2,000.0 pps`**, `p50: 6.7 / p95: 141.1 / p99: 238.6 ms`, `win30 p50: 6.4 ms`), **`0` errors/`429`s**, stale dropped, `10k/10k` fresh, **`9.14 MB` Redis** | `67dbf78` · CI [`51954999333`](https://github.com/Adityaa024/Tomato/actions/runs/51954999333) · [`linux-gps-sustained-2000pps-30m.json`](docs/benchmarks/linux-gps-sustained-2000pps-30m.json) |
| **1.5M-Row Historical DB Endurance** | **`1,500,100` orders (`1.17 GB` total)**: `dispatchOrder p50: 6.8 / p95: 7.8 / p99: 8.2 ms`, PK lookup `0.3 ms`, `waiting` plan `0.038 ms`, **`17/17` audit in `2,917 ms` = `0`** | `67dbf78` · CI [`51954994420`](https://github.com/Adityaa024/Tomato/actions/runs/51954994420) · [`linux-historical-1500k.json`](docs/benchmarks/linux-historical-1500k.json) |
| **Real-PG Concurrency Verifier** | **`10,750/10,750`** concurrent race schedules (`2,598` unique signatures, `15` families + `1,000` chaos, **`0` violations**, `16/16` invariants = `0`) | `f6f7b36` · [`concurrency-verification.json`](docs/benchmarks/concurrency-verification.json) |
| **OS-Process Fault Recovery (300o)** | **`300/300` delivered** (`59.15s`) across Worker 1 `SIGKILL` (`100/300`) + Valkey `FLUSHDB` (`200/300`), **`0` lost**, `16/16` invariants = `0` | `f6f7b36` · [`local-fault-recovery-300.json`](docs/benchmarks/local-fault-recovery-300.json) |
| **Live Azure 300/300 + 300 SSE** | **`300/300` delivered** (`138.63s`), **`300/300` SSE streams**, **`300/300` `event: done`**, `3,581` events, `0` leaks, `gps_to_sse p50: 182 / p95: 767 ms`, `0` errors | `2939140` · [`azure-official-2939140-300sse.json`](docs/benchmarks/azure-official-2939140-300sse.json) |
| **Linux A/B Profile Matrix (`11` runs)** | `SW2` (`2` API, `1w×4×b5`, `0 ms` hold): **`64.93 crt/s` · `52.84 del/s` · `r2o p50: 126.0 / p95: 247.0 ms` (`122×` faster than `BEFORE_C` `15,407 ms`)**, `0` errors | `962c620`→`63d2924` · [`linux-multiprocess-profile-summary.json`](docs/benchmarks/linux-multiprocess-profile-summary.json) |
| **B1/B2/B3 Bonus Evidence** | **B1:** **`44.6%` km saved** (`13.764 → 7.622 km` determ.; live `detour_ratio=0.592` / `40.8%` saved) · **B2:** live `surge_multiplier=1.75` (`ratio=4`), nearest-rider invariant held · **B3:** `60/min` `429` + `Retry-After`, same-IP actor isolation | [`azure-failover-and-bonus-verification.json`](docs/benchmarks/azure-failover-and-bonus-verification.json) · [`bonus-b1-b2-deterministic.json`](docs/benchmarks/bonus-b1-b2-deterministic.json) · [`local-bonus-security.json`](docs/benchmarks/local-bonus-security.json) |
| **Live 5× 30s Timeout Failover** | **`5/5`** offered A (`0.2km`) → expired (`+9–20ms` lag) → re-offered B (`0.999km`, `+32–56ms`), `0/5` dual-visible, `5/5` late accept `409 OFFER_EXPIRED`, `active=0 / reserved=0` | `3d35860` · [`azure-failover-and-bonus-verification.json`](docs/benchmarks/azure-failover-and-bonus-verification.json) |

<details>
<summary><strong>Additional Historical & Local Scale Runs (Click to expand)</strong></summary>

| Proof Point | Verified Result | Exact Attribution |
| --- | ---: | --- |
| **Live Azure HTTPS `2939140`** | `300/300` delivered (`131.72s`), `2,627` pings, `db_r2o p50: 32.0 / p95: 61.1 / max: 110.0 ms`, `244` batched (`81.3%`), `16/17` invariants = `0` | [`azure-official-2939140-300of300.json`](docs/benchmarks/azure-official-2939140-300of300.json) |
| **Real HTTP GPS Optimization (`RL ON`)** | `1k`: `963.6 pps` (`+68%`) · `5k`: `1,348.7 pps` (`+59%`) · `10k`: `1,340.5 pps` (`+96%`, RSS `816→483 MB`, lag p95 `96.6→42.7 ms`) · `2×` API `10k`: `1,467.3 pps` | [`local-gps-optimized-1000sse.json`](docs/benchmarks/local-gps-optimized-1000sse.json) |
| **500,100-Row Historical DB Endurance** | `500,100` orders (`201 MB`): `waiting` plan `0.035 ms`; `17/17` audit in `2,517 ms` = `0` (O(N) fix: cost `7.09B → 37.6K`, `>2,773s` lower bound → `852.7 ms`) | [`local-historical-scale.json`](docs/benchmarks/local-historical-scale.json) |
| **Full 8-Stage HTTP Lifecycle (3k laptop)** | `3,000/3,000` delivered (`196.46s`, `15.27 del/s`, `0 ms` hold), `5,646` pings, `0` errors, `17/17` = `0` in `20 ms` | [`local-http-3k.json`](docs/benchmarks/local-http-3k.json) |
| **Double-Scale `200r/600o/120s` + Profiles A/B** | A: `200/200` slots capped, `300/300` drained · B: real `30s` expiry, `4/4` late `409` · C: `600/600` (`db_r2o p50: 29.0 / p95: 85.1 ms`) | [`local-profiles-abc.json`](docs/benchmarks/local-profiles-abc.json) |
| **SSE Scalability Stress** | `50/50`, `100/100`, `300/300` (`+58 MB` RSS, `22–28 ms` live) · `1,000/1,000` sustained SSE (`+7–24 MB` RSS, `0` leaks) | [`local-sse-stress.json`](docs/benchmarks/local-sse-stress.json) |
| **CI Official-Scale `100r/300o/120s`** | `300/300` delivered (`128.60s`), `2,672` pings (`p50: 2 ms`), `0` errors, `16/16` invariants = `0` | `f6f7b36` · CI [`51936967225`](https://github.com/Adityaa024/Tomato/actions/runs/51936967225) |
| **Live Azure HTTPS `f6f7b36` (Final)** | `300/300` delivered (`129.19s`), `db_r2o p50: 31.0 / p95: 52.0 / p99: 85.0 ms`, `216` batched, `0` `5xx`/retries | [`azure-official-f6f7b36-300of300.json`](docs/benchmarks/azure-official-f6f7b36-300of300.json) |
| **Earlier Azure HTTPS Runs & `aiohttp`** | `c1857a6`: `300/300` (`129.71s`) · `99c8548`: `300/300` (`130.22s`) · `1280abf` high-RTT: `300/300` (`232.02s`) · `10/10` Python `aiohttp` `200` (`0` `415`) | [`docs/benchmarks/`](docs/benchmarks/) |

</details>

---

## Table of Contents

1. [Evaluator Quickstart & Test Logins](#evaluator-quickstart--test-logins)
2. [Architecture & Technical Walkthrough Answers](#architecture--technical-walkthrough-answers)
3. [Bonus Features (B1–B3)](#bonus-features-b1b3)
4. [Performance and Test Evidence](#performance-and-test-evidence)
5. [Exact API Contract Reference](#exact-api-contract-reference)
6. [Feature Status Matrix](#feature-status-matrix)
7. [Product Showcase](#product-showcase)
8. [Local Setup, Docker & `.env.example`](#local-setup-docker--envexample)
9. [Honest AI Usage Log](#honest-ai-usage-log)
10. [Known Limitations & Supporting Docs](#known-limitations--supporting-docs)

---

## Evaluator Quickstart & Test Logins

| Surface | URL | Purpose |
| --- | --- | --- |
| **Live Deployment (Azure Central India)** | [`https://tomato-live.centralindia.cloudapp.azure.com`](https://tomato-live.centralindia.cloudapp.azure.com) | Caddy 2 HTTPS + separate `api` & `worker` containers |
| **Swagger UI (`/docs`)** | [`/docs`](https://tomato-live.centralindia.cloudapp.azure.com/docs) | OpenAPI `3.1.0`, `82` paths, required `Idempotency-Key`, `400..429` schemas |
| **OpenAPI Spec** | [`/openapi.json`](https://tomato-live.centralindia.cloudapp.azure.com/openapi.json) | Machine-readable schema |
| **Readiness Check** | [`/ready`](https://tomato-live.centralindia.cloudapp.azure.com/ready) | Verifies `postgres`, `valkey`, and live `worker` heartbeat |
| **One-Click Live Demo** | **Start Demo** / **Explore Admin Demo** on homepage | Isolated sandbox ordering flow & read-only zero-PII operations view |

### All 4 JWT Roles & Safe Test Access (`M1`)

No owner intervention or private personal passwords are needed to evaluate Tomato Live:

| Role | How to Obtain a Token on Live Deployment | Scope & Restrictions |
| --- | --- | --- |
| **`customer`** | `POST /api/eval/actors` · **Start Demo** · `POST /api/auth/register` | Own orders, cart/checkout, SSE tracking, addresses, AI support, private evidence, mock refunds |
| **`restaurant`** | `POST /api/eval/actors` · **Start Demo** · `POST /api/auth/register` *(requires `lat`/`lng`)* | Own menu/settings, owner-scoped live order SSE, `ACCEPTED` / `READY` / pre-pickup `CANCELLED` |
| **`rider`** | `POST /api/eval/actors` · **Start Demo** · `POST /api/auth/register` | Own GPS pings, pending offers, accept/decline, assigned `PICKED_UP` / `DELIVERED` |
| **`demo_admin`** *(public read-only)* | Click **Explore Admin Demo** or `POST /api/auth/demo-admin` | 15-min token serving zero-PII metrics, coarse (~100m) fleet map, orders, riders & alerts. **Every privileged/mutating admin endpoint returns `403`.** |
| **`admin`** *(privileged)* | Private CLI only: `scripts/create-admin.ts` | Full operations, reassignment, incident resolution, refund review. **Public signup rejects `role: "admin"` (`422`), and `/api/eval/actors` never returns admin tokens.** |

> **Why no unrestricted `admin` credentials are published:** Genuine `admin` access operates across shared live records without tenant isolation. Publishing privileged credentials would expose live records and mutating operations. Automated evaluation requires **zero** admin access, and privileged admin RBAC/mutations are covered by `tests/integration/phase4.test.ts` and `tests/integration/demo-admin.test.ts`.

### Exact Automated Evaluator Actor Hook

`POST /api/eval/actors` is gated by `ENABLE_EVAL_HOOKS` (`false` by default in `.env.example` and deployment templates; explicitly `true` on the live competition deployment). It requires **no** extra auth header, API key, or tenant ID:

```json
// Request
{
  "riders": 2,
  "restaurants": 1,
  "customers": 1,
  "near": { "lat": 28.6139, "lng": 77.2090 },
  "rider_capacity": 2
}

// Response (200 OK)
{
  "riders": [{ "id": "<uuid>", "token": "<jwt>", "capacity": 2 }],
  "restaurants": [{ "id": "<uuid>", "token": "<jwt>" }],
  "customers": [{ "id": "<uuid>", "token": "<jwt>" }]
}
```

<details>
<summary><strong>Complete 12-Step Evaluator API Walkthrough (<code>curl</code>) — Click to expand</strong></summary>

> The webhook secret `whsec_aiopen_r2_test` below is the **public designated evaluation test fixture** specified in [`PROBLEM_STATEMENT.md`](PROBLEM_STATEMENT.md), not a private credential.

```bash
BASE="https://tomato-live.centralindia.cloudapp.azure.com"

# 1. Provision isolated evaluation actors
curl -sS -X POST "$BASE/api/eval/actors" \
  -H "Content-Type: application/json" \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":28.6139,"lng":77.2090},"rider_capacity":2}'
# -> Export CUSTOMER_TOKEN, RESTAURANT_ID, RESTAURANT_TOKEN, RIDER_ID, RIDER_TOKEN

# 2. Create idempotent order (legacy total-only contract preserved)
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

# 4. Restaurant accepts (strictly gated on payment_status = SUCCEEDED)
curl -sS -X POST "$BASE/api/orders/$ORDER_ID/status" \
  -H "Authorization: Bearer $RESTAURANT_TOKEN" -H "Content-Type: application/json" \
  -d '{"status":"ACCEPTED"}'

# 5. Restaurant marks READY (atomically enqueues pg-boss dispatch job)
curl -sS -X POST "$BASE/api/orders/$ORDER_ID/status" \
  -H "Authorization: Bearer $RESTAURANT_TOKEN" -H "Content-Type: application/json" \
  -d '{"status":"READY"}'

# 6. Rider sends GPS ping (atomic Valkey Lua GEOADD + server-time heartbeat)
curl -sS -X POST "$BASE/api/riders/$RIDER_ID/location" \
  -H "Authorization: Bearer $RIDER_TOKEN" -H "Content-Type: application/json" \
  -d '{"lat":28.6150,"lng":77.2100}'

# 7. Rider polls pending offers
curl -sS "$BASE/api/riders/$RIDER_ID/offers" \
  -H "Authorization: Bearer $RIDER_TOKEN"
# -> Export OFFER_ID

# 8. Rider accepts offer (bodyless POST works with aiohttp, requests, curl, fetch)
curl -sS -X POST "$BASE/api/riders/$RIDER_ID/offers/$OFFER_ID/accept" \
  -H "Authorization: Bearer $RIDER_TOKEN"

# 9. Rider picks up order
curl -sS -X POST "$BASE/api/orders/$ORDER_ID/status" \
  -H "Authorization: Bearer $RIDER_TOKEN" -H "Content-Type: application/json" \
  -d '{"status":"PICKED_UP"}'

# 10. Customer subscribes to live SSE tracking stream (Bearer or 20s single-use ?ticket=)
curl -N "$BASE/api/orders/$ORDER_ID/track" \
  -H "Authorization: Bearer $CUSTOMER_TOKEN"

# 11. Rider delivers order (releases active capacity once)
curl -sS -X POST "$BASE/api/orders/$ORDER_ID/status" \
  -H "Authorization: Bearer $RIDER_TOKEN" -H "Content-Type: application/json" \
  -d '{"status":"DELIVERED"}'

# 12. Customer asks grounded AI support assistant
curl -sS -X POST "$BASE/api/support/ask" \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" -H "Content-Type: application/json" \
  -d "{\"order_id\":\"$ORDER_ID\",\"question\":\"Where is my order?\"}"
```

</details>

> **Compatibility guarantee:** The original total-based evaluator flow (`POST /api/orders` with `total` + `Idempotency-Key`) and the newer menu-based marketplace (`menu_items` with server-resolved pricing and per-restaurant `service_radius_km`) coexist without adding mandatory cart IDs, city IDs, or tenant headers.

---

## Architecture & Technical Walkthrough Answers

Full schema ER diagram (`23` PostgreSQL tables, 10 Mermaid diagrams), Valkey key design, partial unique indexes, and trade-off analysis live in [`ARCHITECTURE.md`](ARCHITECTURE.md).

### System Overview

```mermaid
flowchart LR
    Users["Customer / Restaurant / Rider / Admin / Eval"] --> Caddy["Caddy 2 (HTTPS & Unbuffered SSE)"]
    Caddy --> Web["React 19 SPA (frontend-dist)"]
    Caddy --> API["Fastify 5 API (dist/src/server.js)"]
    Pay["Payment Provider"] -->|"POST /api/payments/webhook (raw HMAC)"| API
    API -->|"ACID Tx & Row Locks"| PG[("PostgreSQL 17")]
    API -->|"Atomic Lua GEO / Anti-Stale / Rate Limit"| VK[("Valkey 8")]
    API -->|"fromDrizzle(tx) enqueue"| Q[("pg-boss Queue")]
    Q -->|"LISTEN/NOTIFY + 0.5s poll (perJobResults)"| W["Async Dispatch Worker (dist/src/worker.js)"]
    W -->|"GEOSEARCH nearest eligible"| VK
    W -->|"Offers, Reservations, 15s Reconciler"| PG
    W -->|"Publish committed events"| VK
    API -->|"Order, Location & Restaurant events"| VK
    VK -->|"Ref-counted Pub/Sub"| SSE["SSE Tracking Gateway"]
    SSE --> Users
    API -->|"13 bound read-only tools + Vision"| AI["Gemini (gemini-3.5-flash-lite)"]
    API -->|"EXIF-stripped JPEG (private)"| Vol[("Docker Volume /app/data/evidence")]
```

### Order Ready → Async Worker Dispatch Sequence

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
    PG-->>API: COMMIT (zero inline matching in HTTP)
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

### Rider GPS Anti-Stale Pipeline (`RECORD_PING_LUA`)

```mermaid
flowchart TD
    Ping["POST /api/riders/:id/location"] --> Auth["onRequest JWT + Rider Ownership Check"]
    Auth --> Lua["Valkey RECORD_PING_LUA (atomic with server TIME)"]
    Lua -->|"> now + 60s"| Reject["422 INVALID_CLIENT_TIMESTAMP"]
    Lua -->|"stale / dup / out-of-order"| Ignore["200 accepted:false (no GEO/heartbeat write, no SSE)"]
    Lua -->|"fresh & newer"| Update["GEOADD + ZADD riders:heartbeat + HSET meta"]
    Update --> Publish["Publish location + ETA event (Pub/Sub)"]
    Update --> Flush["Throttled PG snapshot (<= 1 per 15s/rider)"]
    Fresh["Unified Freshness: <=30s ONLINE · 31-60s STALE · >60s OFFLINE"] -.-> Update
```

### Payment Webhook Verification & Mock Refund Guard

```mermaid
flowchart LR
    WH["POST /api/payments/webhook"] --> Raw["Scoped raw-Buffer parser"]
    Raw --> Fresh{"|now - t| <= 300s?"}
    Fresh -->|No| E401["401 EXPIRED_WEBHOOK_TIMESTAMP"]
    Fresh -->|Yes| HMAC["timingSafeEqual(HMAC-SHA256(secret, t.raw), v1)"]
    HMAC -->|Mismatch| E401b["401 INVALID_WEBHOOK_SIGNATURE"]
    HMAC -->|Valid| Dedup{"event_id seen?"}
    Dedup -->|"Same hash"| Idem["200 duplicate:true"]
    Dedup -->|"Different hash"| E409["409 WEBHOOK_PAYLOAD_CONFLICT"]
    Dedup -->|"New"| Match{"Amount == total_minor & valid state?"}
    Match -->|No| E422["422 / 409 Rejected (no mutation)"]
    Match -->|Yes| Paid["Commit payment_status = SUCCEEDED"]
```

### 3 Official Technical Walkthrough Questions

1. **How do you prevent double assignment and capacity violations?**  
   Three independent layers enforce invariants inside PostgreSQL (`src/modules/dispatch/service.ts`, `src/db/schema.ts`): (a) a single global row-lock order (`orders → riders → dispatch_offers → assignments`, sorted by ascending UUID) to eliminate deadlocks; (b) partial unique indexes allowing at most one `PENDING` offer (`uq_one_pending_offer_per_order`) and one `ACTIVE` assignment (`uq_one_active_assignment_per_order`) per order; and (c) `CHECK (active_count >= 0 AND reserved_count >= 0 AND active_count + reserved_count <= capacity)`. `PENDING` offers hold `reserved_count`; accepts atomically transfer `reserved → active`.

2. **What happens when a rider accepts after the 30-second timeout?**  
   After acquiring row locks in the accept transaction, PostgreSQL checks `clock_timestamp() < expires_at` (actual wall-clock time post-lock-wait, not transaction-start `NOW()`). If expired, the transaction **commits** inline expiry (`state = 'EXPIRED'`), releases `reserved_count` once, atomically enqueues re-dispatch to the next eligible rider, and only then returns `409 OFFER_EXPIRED`. Any delayed `dispatch.offer-expire` job becomes an idempotent no-op.

3. **How do 5-second location writes scale?**  
   Every `POST /api/riders/:id/location` executes an atomic **Valkey Lua script** (`RECORD_PING_LUA`) in memory against Valkey's `TIME` (`GEOADD`, `ZADD riders:heartbeat`, `HSET riders:meta`, plus anti-stale `client_timestamp_ms` ordering checks). PostgreSQL is never touched on the hot path; fallback snapshots buffer in memory (`15s`/rider throttle) and flush in bulk via **`UPDATE ... FROM unnest(...)`** (re-queued on SQL error, drained on graceful shutdown), with single-flight active-order fanout loading and Redis pipeline priming for eval riders.

---

## Bonus Features (B1–B3)

All three bonus features are implemented, flag-gated, and verified live without breaking any mandatory requirement:

### B1 — Route-Aware 2-Order Batching (`src/modules/dispatch/batching.ts`)
When `ENABLE_BATCHING=true` and an eligible rider (`capacity >= 2`) already holds one `ACTIVE` order `A`, a `READY` order `B` is eligible only if:
- Pickup distance between `A` and `B` is `<= BATCH_MAX_PICKUP_KM` (**`0.5 km`**).
- Strict pickup-before-dropoff precedence holds across legal stop permutations (**`3` permutations** when `A` is already `PICKED_UP`, **`6` permutations** when both pickups are pending).
- Combined batched route detour ratio vs. separate solo trips is `<= BATCH_MAX_DETOUR_RATIO` (**`1.35`**).
- Extra ETA delay added to existing order `A` is `<= BATCH_MAX_EXTRA_DELAY_SECONDS` (**`600s`**).

Incompatible candidates return `BATCH_INCOMPATIBLE` and dispatch continues to the next nearest eligible rider. **Deterministic route-savings evidence** ([`docs/benchmarks/bonus-b1-b2-deterministic.json`](docs/benchmarks/bonus-b1-b2-deterministic.json)): across 3 compatible corridor scenarios, batching reduced total route distance from **`13.764 km` solo → `7.622 km` batched (`6.142 km` / `44.6%` saved)** while deterministically rejecting too-far pickup and opposite-direction detour pairs (`PICKUPS_TOO_FAR`, `DETOUR_TOO_HIGH`). Completed `PICKUP` stops are pruned immediately on `PICKED_UP` so ETA stays accurate.

### B2 — Surge-Aware Assignment (`src/modules/dispatch/surge.ts`, `src/modules/dispatch/service.ts`)
- Live zone surge metrics (`waiting_orders`, `online_riders`, `free_capacity_slots`, `demand_supply_ratio`, `surge_multiplier`) are computed from PostgreSQL demand and fresh Valkey rider supply and cached with a **`60s` TTL**.
- Formula (never mutates customer order totals or payment amounts): `multiplier = clamp(1.0, 2.0, 1.0 + max(0, ratio - 1.0) * 0.25)`.
- **Exact current ranking behavior (`rankEligibleCandidates`):** Eligible riders are **always** sorted strictly by ascending `distanceKm` (Valkey `GEOSEARCH WITHDIST` precision). Surge `freeSlots` load-balancing tie-breaking applies **only when `a.distanceKm === b.distanceKm`**, followed by deterministic `riderId` ordering — a strictly farther rider is never promoted ahead of a nearer eligible rider.
- **Bounded surge priority & waiting-time aging (`computeDispatchJobPriority`):** Initial `READY` transitions read the cached zone surge multiplier *outside* the DB transaction (`src/modules/orders/service.ts`, safe fallback `1.0`), and worker-driven `pg-boss` jobs (`EXPANDED_RADIUS`, `WAITING_BACKOFF`, `wakeNearby`, and `reconciler.ts`) apply the same helper: `0..4` surge priority points plus `0..4` waiting-time aging points (`+1` per `15s` waiting since `READY`), capped at `+5` and max priority `15`. *(Note: a capped priority function improves fairness under normal bursts; it does not mathematically guarantee zero starvation under unbounded continuous high-surge arrivals.)*

### B3 — Distributed Valkey Rate Limiting (`src/infra/rateLimit.ts`)
Enabled by default (`ENABLE_RATE_LIMIT=true`), backed by shared Valkey counters with `x-ratelimit-limit`, `x-ratelimit-remaining`, `x-ratelimit-reset`, and `retry-after` headers (`HTTP 429 RATE_LIMIT_EXCEEDED`). To avoid penalizing evaluators running hundreds of actors from one IP, `resolveRateLimitKey` verifies HS256 JWT signatures with `jwtVerify` before keying by `actor:<sub>`, falling back to `ip:<req.ip>` for unauthenticated or forged tokens:

| Scope / Endpoint | Limit | Window | Notes |
| --- | ---: | ---: | --- |
| **Global default** | `600` | `1 min` | Per verified `actor:<sub>` (or IP); exempts `/health`, `/ready`, `/docs`, `/openapi.json`, `/metrics`, `/api/payments/webhook` |
| `POST /api/orders` | `300` | `1 min` | Safe headroom for official 300-order burst |
| `POST /api/eval/actors` | `60` | `1 min` | Unauthenticated evaluator provisioning preserved |
| `POST /api/riders/:id/location` | `60` | `1 min` | `5x` headroom over 5s ping cadence (12/min) |
| `POST /api/auth/login` · `/api/auth/register` | `30` | `1 min` | Brute-force & signup abuse guard |
| `POST /api/support/ask` · `/conversations/:orderId/messages` | `20` | `1 min` | Protects Gemini quota & AI latency |
| `POST /api/support/orders/:orderId/evidence` | `15` | `1 min` | Bounds `sharp` + Vision upload volume |
| `POST /api/auth/demo-admin` | `20` | `1 min` | Public read-only demo token issuance |

---

## Performance and Test Evidence

### A. Official-Scale `100` Riders / `300` Orders / `120s` Live Azure Benchmarks

*Snapshot metrics at `t = 120s` are explicitly separated from final drain totals. Earlier runs are never attributed to newer commits.*

| Run Type & Attribution | Commit / Run ID | `t = 120s` Snapshot | Final Drain | GPS Pings | `db_r2o` p50 / p95 / p99 | Batches | Errors (`415` / `5xx` / Expected `409`) |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| **Live Azure Independent Burst (`d1fab2b`)** | `d1fab2b` · `phase_a_benchmark.py` (`85.0 req/s` burst) | `300` created / `300` delivered | **`300 / 300`** (`69.79s`) | **`1,000`** (`p50: 217 / p95: 561 ms`) | `r2o` client `2,042 / 5,101 ms` | Auto-redispatched | **`0 / 0 / 6`** *(0 timeouts, 0 dbl/cap)* |
| **Live Azure HTTPS `2939140` (Latest)** | `2939140` · `run_1798290199945_36a31df4` | Submit `119.61s` | **`300 / 300`** (`131.72s`) | **`2,627`** (`p50: 170 / p95: 602 ms`) | **`32.0 / 61.1 / 71.1 ms`** (`max: 110`) | **`244` batched** | **`0 / 0 / 2`** *(0 retries)* |
| **Live Azure HTTPS `f6f7b36` (Final)** | `f6f7b36` · `run_1798283497818_e2e2e2ac` | Submit `119.61s` | **`300 / 300`** (`129.19s`) | **`2,624`** (`p50: 76 / p95: 152 ms`) | **`31.0 / 52.0 / 85.0 ms`** | **`216` batched** | **`0 / 0 / 2`** *(0 retries)* |
| **GitHub Actions CI `benchmark.yml`** | `f6f7b36` · [`51936967225`](https://github.com/Adityaa024/Tomato/actions/runs/51936967225) (`run_1798282207371_ba0f280a`) | Submit `119.60s` | **`300 / 300`** (`128.60s`) | **`2,672`** (`p50: 2 / p95: 3 ms`) | `r2o` client `556 / 973 ms` | Active | **`0 / 0 / 1`** *(16/16 inv = 0)* |
| **Live Azure HTTPS `f6f7b36` (Earlier)** | `f6f7b36` · `run_1798282177803_b97d9191` | Submit `119.60s` | **`299 / 300`** (`139.24s`) | `2,554` | **`33.0 / 146.4 / 295.5 ms`** | `179` batched | **`0 / 0 / 1`** *(1 order stuck `ACCEPTED`)* |
| **Live Azure HTTPS `ecc58c1`** | `ecc58c1` · `run_1798278789195_21d0c78f` | Submit `119.61s` | **`299 / 300`** (`129.74s`) | `2,633` | **`31.0 / 58.1 / 91.1 ms`** | `226` batched | **`0 / 0 / 1`** *(1 client TCP timeout)* |
| **Post-stabilization `simulate.ts`** | `c1857a6` · `run_1798134505302_765e179a` | `DELIVERED +240` | **`300 / 300`** (`129.71s`) | **`2,634`** (`~4.92s`) | Sub-60 ms verified | Active | **`0 / 0 / 2`** |
| **Phase 11 Run #3 `simulate.ts`** | `99c8548` · `run_1798096817187_0804039c` | Submit `119.61s` | **`300 / 300`** (`130.22s`) | `2,638` | **`32.0 / 61.0 / 90.0 ms`** | `143` completed / `0` active | **`0 / 0 / 1`** |
| **Independent Harness** *(high-RTT home ISP)* | `1280abf` · `indep_1798102136212_870b5cc9` | `created: 270`, `paid: 244`, `ready: 198`, `offered: 152`, `assigned: 86`, `pickedUp: 64`, `delivered: 63`, `failed: 0`, `pendingOrInProgress: 207` | **`300 / 300`** (`232.02s`) | `2,100` | **`27.0 / 57.0 ms`** | `8` completed | **`0 / 0 / 207`** *(client-queued `OFFER_EXPIRED`)* |

- **SSE during load (`c1857a6` / `f6f7b36`):** `10` concurrent SSE tracking streams connected (`118–124` live events delivered), `0` HTTP `415` / `5xx`.
- **Bodyless POST compatibility (`c1857a6` / `f6f7b36`):** `10 / 10` Python `aiohttp` accepts with `Content-Type: application/octet-stream` and `Content-Length: 0` returned `HTTP 200`; live external evaluator verified `200`.
- **Raw benchmark JSON archive:** Sanitized, reproducible artifacts live in [`docs/benchmarks/`](docs/benchmarks/) ([`azure-official-f6f7b36-300of300.json`](docs/benchmarks/azure-official-f6f7b36-300of300.json), [`ci-official-f6f7b36.json`](docs/benchmarks/ci-official-f6f7b36.json), [`ci-invariants-f6f7b36.json`](docs/benchmarks/ci-invariants-f6f7b36.json), [`azure-official-f6f7b36.json`](docs/benchmarks/azure-official-f6f7b36.json), [`azure-official-ecc58c1.json`](docs/benchmarks/azure-official-ecc58c1.json), [`azure-official-99c8548.json`](docs/benchmarks/azure-official-99c8548.json), [`azure-independent-1280abf.json`](docs/benchmarks/azure-independent-1280abf.json)).
- **17-check SQL invariant auditor:** Run `pnpm exec tsx scripts/audit-invariants.ts` to verify all 5 live counter invariants plus `orphanActiveBatches`, `terminalOrdersWithActiveReservations`, `expiredOffersIncorrectlyAccepted`, `assignmentLifecycleInconsistencies`, `paymentGateViolations`, `historicalDoubleActiveOverlap` (`tstzrange('[)')`), `invalidBatchMembership`, `invalidRefundLifecycle`, `missingRequiredOrderEvents`, `queueDispatchStateInconsistencies`, `invalidReassignmentAfterPickup`, and `historicalCapacityIntervalViolations` (sweep-line window function over `assignments`).
  - **Preserved historical live DB anomaly (transparent disclosure):** On the live Azure database (`2939140` / `63d2924`), **`16 / 17` checks return `0`**. Check #16 (`invalidReassignmentAfterPickup`) reports **`1`** historical Dec 23 manual delay-test order (`7f608c2d-49af-4191-90e5-1381914867a2`), proven read-only from immutable `order_events` to have **`assign_count = 1`** (zero actual reassignment): `OFFER_ACCEPTED` at `2026-12-23 15:57:06.442Z`, `STATUS_PICKED_UP` at `15:57:06.540Z`, `STATUS_DELIVERED` at `15:58:57.691Z`, while `orders.picked_up_at` was manually backdated 40 min earlier to `15:17:17.412Z` (`< placed_at 15:57:05.747Z`). This historical row is preserved untouched, and the SQL check is intentionally **not** weakened.
- **Additional stress, saturation & scaling harnesses** (all destructive scripts guarded by fail-closed `scripts/_guard.ts`; isolated local runs archived in [`docs/benchmarks/`](docs/benchmarks/)):
  - `scripts/bench-full-tracking.ts` ([`local-official-300sse.json`](docs/benchmarks/local-official-300sse.json)) — `100r / 300o / 120s` + **100% per-order authenticated SSE**: **`300/300` delivered** (`132.62s`), **`300/300` SSE streams**, **`300/300` `event: done`**, `3,560` events, `0` leaks, **`gps_to_sse p50: 13 / p95: 48 / p99: 81 ms`**, **`17/17` invariants = `0`**.
  - `scripts/bench-profiles-abc.ts` ([`local-profiles-abc.json`](docs/benchmarks/local-profiles-abc.json)) — **Profile A** (capacity saturation `200/200` slots, `100` waiting, `300/300` drained) · **Profile B** (real 30s expiry: `4` ignored → `4` expired → `4/4` late `409` → `40/40` delivered) · **Profile C** (double-scale **`200r / 600o / 120s` → `600/600` delivered**, `db_r2o p50: 29.0 / p95: 85.1 ms`) · **`17/17` invariants = `0`**.
  - `scripts/bench-gps-and-1000sse.ts` ([`local-gps-scale-1000sse.json`](docs/benchmarks/local-gps-scale-1000sse.json)) — pre-optimization baseline real HTTP `POST /location` waves (`1k`: `573.4`, `5k`: `848.7`, `10k`: `684.3 pps`, `7.81 MB`) + `1,000/1,000` SSE (`+7 MB` RSS).
  - `scripts/bench-gps-optimized.ts` ([`local-gps-optimized-1000sse.json`](docs/benchmarks/local-gps-optimized-1000sse.json)) — post-optimization (`unnest` bulk snapshots + single-flight fanout + eval rider priming, **rate-limit ON**): **`1k`: `963.6 pps` (`+68%`)**, **`5k`: `1,348.7 pps` (`+59%`, beats `1,000 pps`)**, **`10k`: `1,340.5 pps` (`+96%`, RSS `816→483 MB`, lag p95 `96.6→42.7 ms`, `0` `429`/rejected)** + sustained `1,000/1,000` SSE (`5s` hold, incremental parser, `0` leaks, `+24 MB` RSS).
  - `scripts/bench-gps-horizontal.ts` ([`local-gps-horizontal-10k.json`](docs/benchmarks/local-gps-horizontal-10k.json)) — `2×` API hit **`1,467.3 pps`** (`p95: 153 ms`); `4×` API + `4×` generators accepted `10,000/10,000` (`0` rejected/`429`, cross-instance stale dropped) at `716.6 pps` due to 2 GB free RAM thrashing on the local laptop.
  - `scripts/bench-historical-scale.ts` ([`local-historical-scale.json`](docs/benchmarks/local-historical-scale.json)) — **`500,100` orders / `500k` assignments / `500.6k` events** (`201 MB` / `90 MB` / `97 MB`): `waiting` query `0.035 ms`, **`17/17` full-DB audit in `2,517 ms` = `0`** after fixing 3 `OR`-of-SubPlan queries (`cost 7.09B → 37.6K`, `>2,773s` cancelled lower bound → `852.7 ms`).
  - `scripts/bench-http-50k.ts` ([`local-http-1k.json`](docs/benchmarks/local-http-1k.json), [`local-http-1k-tuned.json`](docs/benchmarks/local-http-1k-tuned.json), [`local-http-3k.json`](docs/benchmarks/local-http-3k.json)) — full 8-stage accelerated HTTP lifecycles (`0 ms` synthetic hold, 5s moving GPS): `1k` baseline (`10.48 del/s`) → `1k` tuned `CONC=24/POOL=40` (`17.74 del/s`, `+69%`) → **`3,000/3,000` delivered** (`15.27 del/s`, `5,646` pings, `0` errors/`409`s, `469 MB` RSS, **`17/17` = `0` in `20 ms`**).
  - `scripts/bench-bonuses-and-security.ts` ([`local-bonus-security.json`](docs/benchmarks/local-bonus-security.json)) — dual-instance verification of B2 surge+aging (`1.0→2.0`, priority `10→14→15`), B3 cross-instance Redis `429` + `Retry-After` + actor isolation, and M1 RBAC/IDOR (`401`/`403`/`403`).
- **Standalone verification harnesses** (isolated local runs archived in [`docs/benchmarks/`](docs/benchmarks/)):
  - `scripts/verify-concurrency.ts` ([`concurrency-verification.json`](docs/benchmarks/concurrency-verification.json)) — **`10,750 / 10,750`** real-PostgreSQL concurrent race schedules (`2,598` unique parameterized signatures) across `15` distinct families + `1,000` randomized multi-actor chaos rounds (`205.67s`, seed `20261226`, **`0` violations**, **`16/16` invariants = `0`**).
  - `scripts/bench-faults-300.ts` ([`local-fault-recovery-300.json`](docs/benchmarks/local-fault-recovery-300.json)) — dual OS worker processes (`1` API + `2` workers, `60` riders, `300` orders): hard `SIGKILL` of Worker 1 at order `100/300` + Valkey `FLUSHDB` + rider reconnect at order `200/300` → **`300 / 300` delivered** (`0` lost, `59.15s`, **`16/16` invariants = `0`**).
  - `scripts/bench-endurance-50k.ts` ([`local-endurance-50k.json`](docs/benchmarks/local-endurance-50k.json)) — accelerated synthetic 1-city-day historical DB (`50,100` orders, `50,000` assignments, `50,600` events, `ANALYZE`d): `dispatchOrder` latency **`p50: 8.6 ms / p95: 12.7 ms / p99: 14.8 ms`** (vs `9.9 / 18.0 / 32.8 ms` at `1,050` rows), **`16/16` audit in `191 ms` = `0`**.
  - `scripts/bench-sse.ts` ([`local-sse-stress.json`](docs/benchmarks/local-sse-stress.json)) — `50/50`, `100/100`, `300/300` simultaneous SSE streams (`0` cross-order leaks, `22–28 ms` live event propagation, `+58 MB` RSS at `300`; also uncovered and fixed an `ioredis` subscriber cold-start `enableReadyCheck` race in `src/infra/redis.ts`).
  - `scripts/bench-faults.ts` ([`local-fault-recovery.json`](docs/benchmarks/local-fault-recovery.json)) — initial `40`-order dual-worker `SIGKILL` + `FLUSHDB` smoke test (`40/40`, `0` lost, `16/16` invariants = `0`).
- `scripts/blackbox-evaluator.ts` — zero-import external HTTP evaluator (**`19 / 19` passed live on Azure `63d2924` in `13.8s`**).
- **GitHub Actions CI & Benchmark workflows:** [`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs backend/frontend typechecks, builds, migrations, full Vitest suite (with Python `aiohttp`/`requests`), and the **17-check** SQL invariant audit on every push. [`.github/workflows/benchmark.yml`](.github/workflows/benchmark.yml) executes `100r/300o/120s` (verified **`300/300`** in run [`51936967225`](https://github.com/Adityaa024/Tomato/actions/runs/51936967225)). [`.github/workflows/scale-profile.yml`](.github/workflows/scale-profile.yml) executes separate-process Linux profiling (`10/25/50/100 rps`), **`50,000` full HTTP lifecycles**, **`30-min` `2,000 pps` GPS**, and **`1.5M` historical DB** runs.

### B. Automated Regression Suite & Supply Chain

- **CI run (`c048048`, [`51967995049`](https://github.com/Adityaa024/Tomato/actions/runs/51967995049)):** **`35 / 35` test files · `234 / 234` tests passed (`60.23s`)** across unit (`14`), contract (`1`), and integration (`20`, incl. Python `aiohttp`/`requests` bodyless POST compat, `perJobResults`, `SseHub` cold-start reconnect, GPS snapshot retry, `nearest-rider-dispatch`, `surge-priority-scheduling`, `final-p2-upgrades`, `audit-fixes-integration`, `demo-admin`, marketplace isolation, multimodal Vision + refunds, and `qa-regressions`).
- **Dependency security (`pnpm audit --prod --audit-level=moderate`):** **`No known vulnerabilities found`**.
- **Environment parity:** `.env.example` covers **`66 / 66`** configuration keys in `src/config/env.ts` (`missing = 0`, `AI_TIMEOUT_MS=12000`, `WORKER_DISPATCH_BATCH_SIZE=1`).

---

## Exact API Contract Reference

| Method | Required Endpoint | Behavior & Key Rules |
| --- | --- | --- |
| `POST` | `/api/eval/actors` | Env-flag gated (`ENABLE_EVAL_HOOKS`); returns `riders`, `restaurants`, `customers` JWTs |
| `POST` | `/api/orders` | Requires `Idempotency-Key` (`400 MISSING_IDEMPOTENCY_KEY`, `409 IDEMPOTENCY_KEY_CONFLICT`); accepts `total` or server-priced `items`/`menu_items` |
| `GET` | `/api/orders/:id` | Returns `id`, `status`, `total`, `payment_status`, `dispatch_status`, `assigned_rider_id`, timestamps |
| `POST` | `/api/orders/:id/status` | Enforces state machine, payment gate (`409`), and role/assignment ownership (`403`) |
| `POST` | `/api/riders/:id/location` | Atomic Valkey Lua `GEOADD` + heartbeat + anti-stale `client_timestamp_ms` guard |
| `GET` | `/api/riders/:id/offers` | Returns `{"offers":[{"offer_id","order_id",...}]}` scoped to owning rider |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | Bodyless-POST compatible (`none`, `application/json`, zero-byte `octet-stream`); `clock_timestamp()` expiry guard |
| `GET` | `/api/orders/:id/track` | `text/event-stream` SSE (Bearer header or single-use `20s` `?ticket=`; bounded `Last-Event-ID` durable replay up to 50 events strictly scoped to `order_id` + authoritative `snapshot`) |
| `POST` | `/api/payments/webhook` | Raw-`Buffer` HMAC-SHA256 (`X-Signature: t=<ts>,v1=<hex>`), `±300s` tolerance, idempotent ledger |
| `POST` | `/api/support/ask` | Grounded AI support with read-only tools & delay classification (`20/min`) |
| `GET` | `/docs` · `/openapi.json` | OpenAPI `3.1.0` documentation (`82` paths) |

<details>
<summary><strong>Exact 13 AI Tool Names, 9 Delay Codes & 9 SSE Event Types — Click to expand</strong></summary>

#### 13 Ownership-Bound Read-Only AI Support Tools (`src/modules/support/tools.ts`)
1. `get_order_details`
2. `get_order_items`
3. `get_payment_status`
4. `get_delivery_status`
5. `get_order_timeline`
6. `get_rider_location`
7. `calculate_eta`
8. `classify_delay_reason`
9. `get_order_incidents`
10. `get_existing_complaints`
11. `get_refund_status`
12. `check_refund_eligibility`
13. `get_evidence_analysis`

#### 9 Deterministic Delay Classification Codes (`src/modules/support/delayClassifier.ts`)
`PAYMENT_PENDING` · `RESTAURANT_DELAY` · `NO_AVAILABLE_RIDER` · `RIDER_ACCEPTANCE_TIMEOUT` · `RIDER_OFFLINE` · `DELIVERY_DELAY` · `ORDER_CANCELLED` · `ON_TIME` · `UNKNOWN`

#### 9 SSE Tracking Event Types (`src/modules/tracking/routes.ts`)
`replay` · `snapshot` · `status` · `dispatch` · `location` · `eta` · `rider_offline` · `auth_expired` · `done`

*Reconnect semantics:* Valid numeric `Last-Event-ID` headers scoped strictly to the same `order_id` replay up to **`50` missed durable `order_events`** as `event: replay` before emitting an authoritative `snapshot` hydrated from PostgreSQL + Valkey. Invalid or cross-order cursors silently fall back to `snapshot` to prevent ID probing.

</details>

---

## Feature Status Matrix

| Req | Requirement Summary | Evidence | Status |
| --- | --- | --- | :---: |
| **M1** | JWT auth, 4 roles (+ read-only `demo_admin`), `onRequest` auth-before-validation, Zod 4, unified errors, `/docs` | [`src/modules/auth/`](src/modules/auth/), [`src/infra/openapi.ts`](src/infra/openapi.ts), live `/docs` (`200`) | **VERIFIED** |
| **M2** | Legal state machine (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, `CANCELLED`), `Idempotency-Key` | [`src/modules/orders/stateMachine.ts`](src/modules/orders/stateMachine.ts), `phase1.test.ts` | **VERIFIED** |
| **M3** | Valkey `GEO` location store, `5s` cadence, atomic anti-stale Lua, `ONLINE (≤30s)` / `STALE (31–60s)` / `OFFLINE (>60s)` | [`src/modules/locations/geoScripts.ts`](src/modules/locations/geoScripts.ts), `phase11-stabilization-regressions.test.ts` | **VERIFIED** |
| **M4** | Async `pg-boss` dispatch, `2→4→7→10 km` nearest eligible rider, `30s` expiry & cascade, zero double-assign/capacity overflow | [`src/modules/dispatch/service.ts`](src/modules/dispatch/service.ts), `nearest-rider-dispatch.test.ts` (`8/8`), `c1857a6` (`300/300`) | **VERIFIED** |
| **M5** | Real SSE tracking, Bearer/ticket auth, live rider movement, Haversine ETA (`1.25`, `20 km/h`), reconnect snapshot | [`src/modules/tracking/routes.ts`](src/modules/tracking/routes.ts), `phase3-tracking-e2e.test.ts`, `c1857a6` (`10` streams) | **VERIFIED** |
| **M6** | Raw-body HMAC-SHA256 webhook, replay/tamper/amount protection, payment gate before `ACCEPTED` | [`src/modules/payments/signature.ts`](src/modules/payments/signature.ts), `phase3-payments.test.ts` | **VERIFIED** |
| **M7** | Grounded AI support (`POST /api/support/ask`), `13` read-only tools, `9` delay codes, grounding guard, fallback | [`src/modules/support/tools.ts`](src/modules/support/tools.ts), `phase4.test.ts` | **VERIFIED** |
| **G1** | Dispatch race integration tests (`20×` concurrent dispatch, final-slot races, forced rollback, worker restart) | `tests/integration/phase2.test.ts`, `nearest-rider-dispatch.test.ts` | **VERIFIED** |
| **G2** | Concurrent simulator (`200+` orders, `100` moving riders) | [`scripts/simulate.ts`](scripts/simulate.ts), `run_1798134505302_765e179a` | **VERIFIED** |
| **B1** | Route-aware 2-order batching (`0.5 km`, `1.35×` detour, `600s` SLA slack) | [`src/modules/dispatch/batching.ts`](src/modules/dispatch/batching.ts), `tests/unit/batching.test.ts` | **VERIFIED** |
| **B2** | Surge-aware assignment (`1.0–2.0×` multiplier; equal-distance `freeSlots` tie-break only) | [`src/modules/dispatch/surge.ts`](src/modules/dispatch/surge.ts), `nearest-rider-dispatch.test.ts` | **VERIFIED** |
| **B3** | Shared Valkey rate limiting (verified-JWT `actor:<sub>` + route-specific caps) | [`src/infra/rateLimit.ts`](src/infra/rateLimit.ts), live `x-ratelimit-limit` check (`119fada`) | **VERIFIED** |
| **Extra** | 8 demo kitchens (`81` dishes), cart/checkout, saved addresses, restaurant SSE isolation, multimodal Vision + mock refunds, Demand heatmap & proactive incidents | `phase-ad-marketplace-isolation.test.ts`, `phase-ej-multimodal-refunds.test.ts`, `qa-regressions.test.ts` | **VERIFIED** |

---

## Frontend Feature Matrix (React 19 SPA)

All five role workspaces and shared UI controls connect directly to live backend APIs (`0` mocked data):

| Workspace | Key Implemented Features |
| --- | --- |
| **Landing & Guided Demo** (`AuthGate.tsx`, `DemoGuideBar.tsx`) | Sign In / Create Account (`customer`, `restaurant` with map pin, `rider`), **Start Demo** (picks 1 of **12 isolated Indian demo cities**, auto-stocks your own **`Demo Kitchen`** with **6 starter dishes**, top **`Customer / Restaurant / Rider 1 / Rider 2`** switcher + `Guided Demo` stepper, **`Place Quick Order (₹499)`** with real combo item, toggle to **8 Catalog Kitchens**), **Explore Admin Demo** (15-min read-only session), live `/ready` status pill, Light/Dark toggle |
| **Customer** (`CustomerApp.tsx`, `CustomerOrderModals.tsx`) | 7 tabs (`Explore`, `Cart`, `My Orders`, `Track Order`, `Addresses`, `Help`, `Profile`) · Restaurant & dish search, cuisine chips, **`Veg Only`**, **`Open Now`**, **`Favourites`**, **`Under ₹250`**, **`Show out-of-range`**, single-tap `Explore` reset · Add-ons modal, qty controls, cooking/delivery notes, single-restaurant cart & server-verified pricing · Saved `HOME`/`WORK`/`OTHER` addresses via **`AddressPicker`** (search, drag pin, `Use GPS`) · Order **Receipt modal**, **1-click Reorder**, **Star Ratings / Review modal**, **Report Issue**, payment-gated cancel · Live SSE **MapLibre** tracking & dynamic ETA · **Help & Support**: multi-turn **6-message AI context** (EN/HI/Hinglish), EXIF-stripped photo evidence upload + Gemini Vision analysis, simulated refund requests & **Appeal** flow |
| **Restaurant** (`RestaurantApp.tsx`) | 6 tabs (`New Orders`, `Preparing`, `Ready for Pickup`, `Order History`, `Menu`, `Store Settings`) · Owner-scoped live order SSE (`order_created`, `order_updated`) · Payment-gated `Accept Order`, `Mark Ready`, pre-pickup cancel, `Report Issue` · Full **Menu Management** (add/edit/toggle availability/archive dishes with labeled forms) · **Store Settings** (open/close toggle, description, service radius, delivery fee, pickup map pin via `AddressPicker`) |
| **Rider** (`RiderApp.tsx`) | 5 tabs (`Go Online`, `Deliveries`, `My Deliveries`, `Activity`, `Profile`) · **Real GPS vs. Simulated GPS** toggle (city presets + custom lat/lng) · **Pause / Resume New Offers** (break mode) · **Busy Areas / Demand Hotspots** · 30s offer countdown (`Accept Delivery` / `Skip`), single & 2-order batch stop cards, `Confirm Pickup — Start Trip` & `Confirm Delivery`, Google Maps deep-link, **`Report Issue`** · **Activity Dashboard** (Performance charts, Delivery History search/filter/pagination, IST date presets, **CSV Export**) · Sound/vibration offer alert toggle (`Volume2`/`VolumeX`) |
| **Demo Admin (Read-Only)** (`DemoAdminApp.tsx`) | 5 tabs (`Overview`, `Live Map`, `Orders`, `Riders`, `Alerts`) · Live KPIs, Fleet Availability, Dispatch Invariants (`0` drift), Surge Zones, Active Batches (`1 stop` / `2 stops`) · Coarse (~100m) **Live Map** with heatmap control & clean active kitchen filtering · Search + status filter chips on **`Orders`** (`All`/`Active`/`Delivered`/`Cancelled`) and **`Riders`** (`All`/`Online`/`Offline`) with consistent `Kitchen #<short>` / `Partner #<short>` anonymization · Sanitized **`Alerts`** summary (`Open`, `Critical`, `Needs Attention`, `Resolved`) · Zero PII & **`403`** enforced server-side on all privileged/mutating routes |
| **Admin Ops (Privileged)** (`AdminApp.tsx`) | Protected behind private CLI-created `admin` JWT: Orders table + dispatch explanation + manual reassign, Fleet map + demand heatmap toggle, Rider analytics + **CSV Export**, **`IncidentPanel`** (AI analyze & resolve), **`RefundReviewPanel`** (approve/reject/escalate), bounded live simulator controls |
| **Shared UI** (`AppShell.tsx`, `NotificationBell.tsx`, `DeliveryMap.tsx`) | Responsive sidebar (`lg+`) + bottom nav (`390px` mobile) with slide-up **`More`** drawer when role has `>5` tabs (keeps Customer `Help`/`Profile` and Restaurant `Store Settings` reachable on mobile) · Ticketed SSE **`NotificationBell`** (mark read / mark all read) · Accessible `htmlFor`/`id` form labels, Light/Dark theme persistence, `MapLibre` + `deck.gl` maps |

---

## Product Showcase

*All `19` screenshots are genuine browser captures using synthetic demonstration data — zero personal emails, tokens, or real addresses.*

### 1. API Contract, Dispatch Isolation & Multimodal AI Evidence *(New Highlights)*

| Live Swagger UI (`/docs`) — `POST /api/orders` & `Idempotency-Key` | Clean Read-Only Admin Demo Fleet Map (Non-Overlapping Controls) |
| :---: | :---: |
| ![Live Swagger UI OpenAPI 3.1](docs/screenshots/swagger-docs-openapi.png) | ![Demo Admin Live Fleet Map](docs/screenshots/demo-admin-map-clean.png) |

| Active 2-Order Rider Batch (`My Deliveries`) | Restaurant Preparing View (Items, Notes & Isolation) |
| :---: | :---: |
| ![Rider 2-Order Batch](docs/screenshots/batch-multi-stop-route.png) | ![Restaurant Preparing View](docs/screenshots/restaurant-orders-isolation.png) |

| Grounded AI Support, EXIF-Stripped Vision Analysis & Simulated Refund |
| :---: |
| <img src="docs/screenshots/ai-support-evidence-refund.png" alt="AI Support with Vision Evidence and Simulated Refund" width="840" /> |

### 2. Customer Marketplace, Ordering & Mobile

| Isolated Start Demo Entry | Marketplace (8 Demo Kitchens) |
| :---: | :---: |
| ![Start Demo Entry](docs/screenshots/v3-start-demo.png) | ![Customer Marketplace](docs/screenshots/v2-customer-marketplace.png) |

| Menu & Add-Ons | Cart & Server-Verified Checkout |
| :---: | :---: |
| ![Restaurant Menu](docs/screenshots/v2-customer-menu.png) | ![Cart and Checkout](docs/screenshots/v2-customer-cart.png) |

| Restaurant Signup Map Pin | Mobile Marketplace (`390×844`) |
| :---: | :---: |
| ![Restaurant Signup Map](docs/screenshots/v2-signup-restaurant-map.png) | <img src="docs/screenshots/v2-customer-mobile.png" alt="Mobile Marketplace" width="240" /> |

### 3. Live Tracking, Rider & Support

| Delivered Tracking Timeline | Active Live Tracking & ETA |
| :---: | :---: |
| ![Live Tracking Delivered](docs/screenshots/v3-tracking-delivered.png) | ![Customer Live Tracking](docs/screenshots/customer-track-desktop.png) |

| Multilingual Support Assistant (EN / HI / Hinglish) | Rider 30s Offer Card (Mobile) |
| :---: | :---: |
| ![Support Assistant](docs/screenshots/v2-customer-support.png) | <img src="docs/screenshots/rider-mobile.png" alt="Rider Mobile Offer" width="240" /> |

### 4. Operations & Fleet Maps (Light / Dark)

| Read-Only Admin Demo Overview | Admin Fleet Map (Light) | Admin Fleet Map (Dark) |
| :---: | :---: | :---: |
| ![Admin Demo Overview](docs/screenshots/v2-admin-demo-overview.png) | ![Admin Fleet Map Light](docs/screenshots/admin-livemap-desktop.png) | ![Admin Fleet Map Dark](docs/screenshots/admin-livemap-dark-desktop.png) |

---

## Local Setup, Docker & `.env.example`

### Local Development
- Requires **Node.js `>= 22`**, **`pnpm`**, **PostgreSQL 17+**, and **Valkey 8** (or Redis 7+).

```bash
git clone https://github.com/Adityaa024/Tomato.git
cd Tomato

pnpm install
cp .env.example .env            # set JWT_SECRET (>=32 chars); GEMINI_API_KEY optional
pnpm db:migrate
pnpm db:seed                    # idempotent: 8 demo kitchens + 81 dishes

pnpm dev:api                    # terminal 1: http://localhost:3000
pnpm dev:worker                 # terminal 2: dedicated pg-boss dispatch worker

cd frontend
cp .env.example .env.local      # VITE_API_BASE_URL=http://localhost:3000
pnpm install
pnpm dev                        # terminal 3: http://localhost:5173
```

### Tests, Admin Provisioning & Concurrent Simulator
```bash
# Provision a real admin (public signup blocks role="admin")
ADMIN_EMAIL=ops@tomato.local ADMIN_PASSWORD='strong-password-12plus' pnpm exec tsx scripts/create-admin.ts

# Typechecks, builds, and isolated sequential test suite
pnpm typecheck && pnpm build
pnpm -C frontend exec tsc --noEmit && pnpm -C frontend build
pnpm exec vitest run --fileParallelism=false

# Concurrent simulator (exact CLI flags: --base-url, --submit-window-sec)
pnpm simulate -- --base-url=http://localhost:3000 --riders=100 --orders=300 --submit-window-sec=120
```

### Docker Compose
```bash
# Local full stack
docker compose up --build

# Production Azure stack (Caddy + API + Worker + Postgres 17 + Valkey 8 + Evidence volume)
docker compose -f docker-compose.azure.yml --env-file .env.azure up -d --build
docker exec tomato-api node dist/scripts/seed-marketplace.js
```

### Key Configuration Variables ([`.env.example`](.env.example) — `66 / 66` keys)

| Variable | Template Default | Notes |
| --- | --- | --- |
| `DATABASE_URL` / `DATABASE_DIRECT_URL` | `postgres://tomato:tomato@localhost:5432/tomato_live` | Pool & direct `pg-boss` `LISTEN/NOTIFY` URL |
| `REDIS_URL` | `redis://localhost:6379` | Valkey 8 / Redis 7+ |
| `JWT_SECRET` | *(required, ≥32 chars)* | HS256 signing key |
| `ENABLE_EVAL_HOOKS` | `false` | Defaults `false` in `.env.example`, `render.yaml`, and Compose templates; explicitly `true` only on the evaluation deployment |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Public evaluation webhook test fixture |
| `OFFER_TTL_SECONDS` / `RIDER_OFFLINE_SECONDS` / `GPS_STALE_SECONDS` | `30` / `60` / `30` | Dispatch offer timeout, mandatory offline threshold, stale warning |
| `WORKER_DISPATCH_CONCURRENCY` / `WORKER_DISPATCH_BATCH_SIZE` | `4` / `1` | Worker slot concurrency & `pg-boss` v12 `perJobResults` batch size |
| `AI_TIMEOUT_MS` / `GEMINI_MODEL` | `12000` / `gemini-3.5-flash-lite` | LLM timeout & Gemini model |
| `ETA_ROAD_FACTOR` / `ETA_SPEED_KMH` | `1.25` / `20` | Haversine road factor & city speed (`180s` pickup / `60s` dropoff buffer) |
| `BATCH_MAX_PICKUP_KM` / `BATCH_MAX_DETOUR_RATIO` / `BATCH_MAX_EXTRA_DELAY_SECONDS` | `0.5` / `1.35` / `600` | Route-aware 2-order batching thresholds |
| `ENABLE_RATE_LIMIT` / `ENABLE_SURGE` / `ENABLE_BATCHING` | `true` | Bonus feature flags |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | *(blank)* / `gemini-3.5-flash-lite` | Text + Vision AI support (`LLM_PROVIDER=gemini`) |
| `METRICS_TOKEN` / `METRICS_PUBLIC` | *(blank)* / `false` | `/metrics` fails closed (`401`) in production unless `METRICS_TOKEN` is set or `METRICS_PUBLIC=true` |
| `GIT_SHA` | *(blank)* | Optional non-sensitive commit SHA returned on `GET /health` |
| `EVIDENCE_STORAGE_DIR` / `EVIDENCE_MAX_BYTES` | `data/evidence` / `5242880` | Private EXIF-stripped image directory & 5 MB limit |
| `REFUND_AUTO_APPROVE_MAX_MINOR` / `REFUND_COMPLAINT_WINDOW_HOURS` | `40000` / `48` | Simulated auto-refund cap (₹400) & complaint window |

---

## Honest AI Usage Log

Over this solo build (**December 21–27, 2026**, `104` commits), I used **Google Antigravity (Gemini)** across three main workflows — primary full-stack building (`1b3b4e0a`), independent adversarial judging (`30d9d09c`), and stabilization, product QA, scale profiling, and zero-trust auditing (`c9c12d89`) — while retaining ownership of product scope, architecture decisions, safety rules, and verification acceptance criteria.

### How I Split Responsibility
- **My decisions & direction:** Setting the exact problem statement contract and non-negotiable eval hooks; requiring an original implementation with zero copied code; choosing PostgreSQL 17 + `pg-boss` transactional queueing, Valkey GEO + Lua on the GPS hot path, strict global lock ordering, and Haversine ETA (`1.25`, `20 km/h`); rejecting "AI-generated" UI styling and demanding all 4 roles; catching the cross-city delivery bug and customer-rider disconnect manually; deciding to migrate to Azure VM + Caddy HTTPS; requiring read-only `demo_admin` instead of publishing privileged admin credentials; insisting on separate-process Linux profiling instead of trusting laptop numbers; preserving rollback tags and historical anomalies honestly rather than weakening checks.
- **What AI helped execute:** Fastify 5 + Zod 4 + Drizzle implementation, Lua script drafting, React 19 + Tailwind dashboard layouts, Playwright E2E scripts, Vitest concurrency/unit tests, GitHub Actions CI & Linux profiling workflows, and documentation formatting.
- **Development AI vs. Runtime AI:** Development AI assisted building and auditing. The **runtime** AI inside Tomato Live (`@google/genai`, `gemini-3.5-flash-lite`) is sandboxed to `13` closure-bound read-only tools, a post-generation grounding guard, EXIF stripping, prompt-injection defense, and a deterministic fallback when quota, timeout, or grounding fails.

### Engineering Chronology (Dec 21–27, 2026)
- **Dec 21:** Stored exact PS & eval hooks → approved blueprint & phased build → enforced originality rule → Phases 1–5 (`bdf4a7b` → `1aeebd4`) → Docker + Render setup.
- **Dec 22:** Debugged Render deploy (`EROFS`/startup quotes) → N+1 dispatch optimization (`cde8363`) → demanded all 4 roles in UI and clean human-centric redesign (`d9346b4`, `a2d6582`).
- **Dec 23:** Caught unrealistic cross-city delivery manually (`3c02e64`) → migrated to Azure VM + Caddy HTTPS (`30e4eb3`) → fixed superseded orphan batches (`f6999f9`) → 25-defect zero-trust audit fixes (`5c84b96`) → built realistic mobile Rider workspace after manual test (`bb506e8`).
- **Dec 24:** Phases 8–11 (demand heatmap, analytics, proactive incidents, zero-trust eval) → fixed P1 nearest-rider ordering (`8d2b0a6`) → added fail-closed read-only `demo_admin` (`ba2e405`) → Python `aiohttp` `415`, out-of-order GPS Lua, OpenAPI & unified freshness stabilization (`c1857a6`).
- **Dec 25:** Independent adversarial judge audit (`30d9d09c`) → 8-kitchen marketplace, multimodal Vision support & simulated refunds (`0054024`) → real Playwright E2E QA catching `BigInt 500` & empty `Eval Kitchen` filtering (`337715d`) → route rate limits & env parity (`119fada`).
- **Dec 26:** Real-PG `10,750` concurrency verifier, `300o` `SIGKILL`+`FLUSHDB` recovery, `17`th sweep-line SQL invariant & `Last-Event-ID` replay (`d0771b0`) → GPS `unnest` (`+96%`) & O(N) `500k` SQL audit rewrite (`2939140`) → separate-process Linux `wait_event` profiling uncovering `12` redundant `FOR UPDATE` re-SELECTs (`63d2924`) → **`50k` HTTP lifecycles**, **`30m` `2,000 pps` GPS (`3.6M`)**, **`1.5M` historical DB**, and final zero-trust code audit fixes.
- **Dec 27 (`60937f9` → `d1fab2b` → `efbed66` → `2397137`, deployed live to Azure):** Resolved audit findings `BUG-001`–`BUG-013`, `BUG-015`, `BUG-017`–`BUG-020`, `FE-NEW-01`–`04` (transactional batching guard + reversed-order accept, post-pickup detour + symmetric delay + `>90°` check, `NOT VALID` positive-total migration `0007`, full HI/Hinglish AI fallback + complaint continuity, batched `admin/riders` & cached surge snapshots, `declineOffer` `WAITING` event, atomic idempotency expiry/pruning, queue adapter encapsulation, fail-closed `/metrics`, required Compose `JWT_SECRET`, Caddy SSE blocks, `iss`/`aud` RL check, `pnpm@11.24.0`, untracked `tsbuildinfo`, `git_sha` in `/health`, frontend `/docs` links & minor UI fixes), plus **`GEMINI_API_KEY_BACKUP` failover with `Retry-After` cooldown fast-fail**, **`415 UNSUPPORTED_MEDIA_TYPE` media-type guard**, **documented cancellation policy matrix**, and **live `/health` revision badge**. Deployed to Azure and verified green in GitHub Actions CI.

<details>
<summary><strong>8 Key Debugging & Optimization Case Studies — Click to expand</strong></summary>

1. **Python `aiohttp` bodyless POST `415` (`c1857a6`):** *Problem:* Evaluator sent `Content-Type: application/octet-stream` + `Content-Length: 0` on offer accepts, causing `415` at scale. *My direction:* Fix strictly per-route without weakening JSON or raw-body HMAC parsing. *Outcome:* Scoped `registerEmptyBodyParsers`; `10/10` Python `aiohttp` HTTP `200` (`0` `415`).
2. **Out-of-order GPS overwrite (`c1857a6`):** *Problem:* Older `client_timestamp_ms` overwrote newer rider coordinates. *My direction:* Atomic Valkey protection keeping server time authoritative for `60s` offline threshold. *Outcome:* `RECORD_PING_LUA` rejects `>+60s` (`422`), drops stale/dup (`200 accepted:false`).
3. **Nearest-rider vs. surge tie-breaking (`8d2b0a6`):** *Problem:* Surge bucket sort could promote a slightly farther rider. *My direction:* Strict ascending `distanceKm`, breaking only exact ties by `freeSlots`. *Outcome:* Fixed in `rankEligibleCandidates` + `8/8` tests in `nearest-rider-dispatch.test.ts`.
4. **`BigInt` JSON `500` in real Playwright QA (`337715d`):** *Problem:* `raw_reserved_minor` leaked into refund/support GET JSON. *My direction:* Run real multi-role browser QA in isolated cities, not just API smoke checks. *Outcome:* Fixed serialization while keeping `BigInt` math strictly internal (`qa-regressions.test.ts`).
5. **`500k`-row SQL invariant timeout (`2939140`):** *Problem:* `assignmentLifecycleInconsistencies` hit planner cost `7.09B` (`>2,773s` cancelled lower bound). *My direction:* Optimize SQL plan without weakening correctness. *Outcome:* O(N) `UNION`/`LEFT JOIN` rewrite dropped cost to `37.6K` (`852.7 ms`, full `17`-check audit `2.52s` on `500k` / `2.92s` on `1.5M`).
6. **GPS `unnest` bulk snapshots + single-flight fanout (`2939140`):** *Problem:* Burst reconnect waves saturated PG. *My direction:* Remove per-ping PG writes and profile at `1k–10k` riders with rate limiting ON. *Outcome:* **`10k` pps `+96%`** (`684→1,341 pps`), RSS `816→483 MB`, lag p95 `96.6→42.7 ms`.
7. **Cold-start `ioredis` subscriber race & AI guard gaps (`f6f7b36`):** *Problem:* `bench-sse` exposed `enableReadyCheck` startup race; adversarial AI suite found 2 wording gaps. *My direction:* Expand grounding tests to 100+ EN/Hinglish cases. *Outcome:* `enableReadyCheck: name !== 'sub'` + `109/109` AI grounding pass.
8. **Linux `wait_event` profiling & `FOR UPDATE` cleanup (`63d2924`):** *Problem:* Single-process laptop `3k` run showed `15.27 del/s` and `db_r2o p50: 61.62s`. *My direction:* Profile separate OS processes on free GitHub Actions Linux instead of overloading my laptop. *Outcome:* Exposed `Client:ClientRead` pool saturation + `12` redundant `FOR UPDATE` re-SELECTs/order; fix cut `qC: 944→16`, `r2o: 15,407→397 ms` (`SW2`: `52.84 del/s`, `126 ms`), and completed **`50,000/50,000` full HTTP lifecycles** (`0` errors, `17/17` = `0`).

</details>

---

## Known Limitations & Supporting Docs

### Known Limitations
- **ETA model:** Uses Haversine straight-line distance × road factor (`1.25`) ÷ nominal city speed (`20 km/h`) rather than live road-network routing or traffic feeds (`method: "haversine_road_factor"`).
- **SSE reconnect semantics:** Valid numeric `Last-Event-ID` cursors replay up to `50` missed durable `order_events` scoped strictly to `order_id`; older gaps, invalid cursors, or cross-order cursors fall back cleanly to an authoritative `snapshot`.
- **50k HTTP overload & durability disclosure:** In [`linux-http-50k.json`](docs/benchmarks/linux-http-50k.json) (`4 vCPU`, `synchronous_commit=on`, `0 ms` hold), sustained create (`51.75 rps`) outran delivery (`41.97 rps`), hitting `LWLock:WALWrite=65` peaks and a `10,336`-job `pg-boss` backlog (`db_r2o p50: 23.17s / p95: 505.31s`) before draining **all `50,000/50,000`** with `0` errors and `0/17` violations.
- **GPS 30-min artifact note:** In [`linux-gps-sustained-2000pps-30m.json`](docs/benchmarks/linux-gps-sustained-2000pps-30m.json), API processes `P1`/`P2` explicitly ran `ENABLE_RATE_LIMIT=true`; the generator process inherited an unset job-level env and logged `"false"`.
- **Live Azure `63d2924` client Wi-Fi drops:** [`azure-official-63d2924-300of300db.json`](docs/benchmarks/azure-official-63d2924-300of300db.json) recorded `299/300` client-side due to `113` transient local Wi-Fi drops (`0` server errors), while authoritative Azure PostgreSQL confirmed **`300/300 DELIVERED`**.
- **Simulated payments & refunds:** All payments and refunds are mock demonstration records — no real money is charged or moved.
- **AI vision & provider limits:** Photographs cannot establish bacterial contamination, allergens, or food poisoning; uncertain or food-safety complaints always require manual review. Provider rate limits fall back cleanly to deterministic tool-based replies.
- **Repeated-run evaluator isolation:** Because automated evaluators may provision riders, restaurants, and customers either in one `POST /api/eval/actors` call or in separate calls without custom headers, actors share the live dispatch pool; abandoned pre-pickup fixtures are retired safely through authorized cancellation APIs.
- **Single-VM deployment:** Production runs on one `Standard_D2s_v5` Azure VM without multi-region HA failover; browser background GPS depends on OS/tab suspension rules.

### Supporting Documentation & License
- [`ARCHITECTURE.md`](ARCHITECTURE.md) — system architecture, PostgreSQL/Valkey data model, concurrency invariants, authorization model, and trade-offs
- [`PROBLEM_STATEMENT.md`](PROBLEM_STATEMENT.md) — original competition brief
- [`WALKTHROUGH.md`](WALKTHROUGH.md) — code-linked technical walkthrough
- [`FINAL_STABILIZATION_REPORT.md`](FINAL_STABILIZATION_REPORT.md) — bodyless POST, anti-stale GPS, OpenAPI 3.1, unified freshness, `100r/300o` evidence
- [`MARKETPLACE_SUPPORT_NOTES.md`](MARKETPLACE_SUPPORT_NOTES.md) — catalog seed, serviceability, and refund policy notes
- [`DISPATCH_CONCURRENCY_REPORT.md`](DISPATCH_CONCURRENCY_REPORT.md) · [`REALTIME_TRACKING_REPORT.md`](REALTIME_TRACKING_REPORT.md) · [`AI_GROUNDING_REPORT.md`](AI_GROUNDING_REPORT.md) · [`API_CONTRACT_REPORT.md`](API_CONTRACT_REPORT.md) · [`LIVE_BENCHMARK_REPORT.md`](LIVE_BENCHMARK_REPORT.md)

Released under the [MIT License](LICENSE). Third-party library licenses remain governed by `package.json` and `frontend/package.json`.
