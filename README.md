<div align="center">

# 🍅 Tomato Live

**Race-safe order dispatch, live SSE tracking, food delivery marketplace, and multimodal AI customer support.**

Built with TypeScript, Fastify 5, Zod 4, Drizzle ORM, PostgreSQL 17, Valkey 8, `pg-boss`, React 19, MapLibre GL, and Gemini Vision.

[![Live App](https://img.shields.io/badge/Live-tomato--live.azure-E23744?style=flat-square)](https://tomato-live.centralindia.cloudapp.azure.com)
[![OpenAPI](https://img.shields.io/badge/OpenAPI_3.1-%2Fdocs-059669?style=flat-square)](https://tomato-live.centralindia.cloudapp.azure.com/docs)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-17-4169E1?style=flat-square&logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Valkey](https://img.shields.io/badge/Valkey-8-FF4438?style=flat-square)](https://valkey.io/)
[![License: MIT](https://img.shields.io/badge/License-MIT-gray?style=flat-square)](LICENSE)

[**Live App**](https://tomato-live.centralindia.cloudapp.azure.com) · [**API Docs (`/docs`)**](https://tomato-live.centralindia.cloudapp.azure.com/docs) · [**OpenAPI JSON**](https://tomato-live.centralindia.cloudapp.azure.com/openapi.json) · [**Walkthrough**](WALKTHROUGH.md) · [**Stabilization Report**](FINAL_STABILIZATION_REPORT.md) · [**Marketplace & Support Notes**](MARKETPLACE_SUPPORT_NOTES.md)

</div>

---

## Live Deployment

| Surface | URL | Notes |
| --- | --- | --- |
| **Primary (Azure — Central India)** | [`tomato-live.centralindia.cloudapp.azure.com`](https://tomato-live.centralindia.cloudapp.azure.com) | Ubuntu `Standard_D2s_v5` (2 vCPU / 8 GiB), Caddy HTTPS, separate `api` & `worker` |
| **Interactive Swagger UI** | [`/docs`](https://tomato-live.centralindia.cloudapp.azure.com/docs) | OpenAPI 3.1 contract, error schemas, SSE documentation, `Idempotency-Key` |
| **Fallback (Render Free Tier)** | [`tomato-live-ui.onrender.com`](https://tomato-live-ui.onrender.com) | Secondary UI · API [`tomato-live-ic3o.onrender.com`](https://tomato-live-ic3o.onrender.com) |

> **One-click evaluation:** Open the live app and click **Start Demo** to provision an isolated Customer / Restaurant / 2-Rider sandbox via `POST /api/eval/actors`, or click **Explore Admin Demo** for a read-only, zero-PII live operations view (`5,419+` delivered orders, `0` dispatch invariant violations).

---

## Screenshots

### Marketplace, Ordering & Address Selection *(Fresh Live Captures)*

| Welcome, Start Demo & Admin Preview | Restaurant Signup with Interactive Map Pin |
| :---: | :---: |
| ![Welcome and Start Demo](docs/screenshots/v2-landing.png) | ![Restaurant Signup with AddressPicker](docs/screenshots/v2-signup-restaurant-map.png) |

| Customer Marketplace (8 Seeded Demo Kitchens) | Restaurant Menu & Add-on Customization |
| :---: | :---: |
| ![Customer Marketplace](docs/screenshots/v2-customer-marketplace.png) | ![Tandoor Courtyard Menu](docs/screenshots/v2-customer-menu.png) |

| Cart & Server-Verified Checkout | Multimodal Support Assistant (EN / HI / Hinglish) |
| :---: | :---: |
| ![Cart and Checkout](docs/screenshots/v2-customer-cart.png) | ![Support Assistant](docs/screenshots/v2-customer-support.png) |

### Operations, Live Tracking & Mobile Experience

| Read-Only Admin Demo Overview (Live Azure) | Mobile Marketplace (`390×844`) |
| :---: | :---: |
| ![Admin Demo Overview](docs/screenshots/v2-admin-demo-overview.png) | <img src="docs/screenshots/v2-customer-mobile.png" alt="Mobile Marketplace" width="260" /> |

| Customer — Live Order Tracking & ETA | Admin — Fleet Map (Light) |
| :---: | :---: |
| ![Customer Live Tracking](docs/screenshots/customer-track-desktop.png) | ![Admin Live Map Light](docs/screenshots/admin-livemap-desktop.png) |

| Admin — Fleet Map (Dark Mode) | Rider — Incoming 30s Offer (Mobile) |
| :---: | :---: |
| ![Admin Live Map Dark](docs/screenshots/admin-livemap-dark-desktop.png) | <img src="docs/screenshots/rider-mobile.png" alt="Rider Mobile Offer" width="260" /> |

---

## Table of Contents

- [Capabilities at a Glance](#capabilities-at-a-glance)
- [System Architecture](#system-architecture)
- [Order State Machine & Dispatch Flow](#order-state-machine--dispatch-flow)
- [Core Engineering Guarantees](#core-engineering-guarantees)
- [Marketplace, Serviceability & Multimodal Support](#marketplace-serviceability--multimodal-support)
- [API Contract & Quick-Start `curl`](#api-contract--quick-start-curl)
- [Measured Benchmark Results](#measured-benchmark-results)
- [Local Setup & Docker Compose](#local-setup--docker-compose)
- [Environment Variables](#environment-variables)
- [Documentation & Reports](#documentation--reports)
- [Known Limitations](#known-limitations)

---

## Capabilities at a Glance

| Area | Status | Highlights |
| --- | :---: | --- |
| **M1** Auth, RBAC, Validation & `/docs` | Complete | HS256 JWT (`jose`), `scrypt` passwords, `onRequest` auth-before-validation (`401` before `422`), unified error envelope |
| **M2** Idempotent Orders & State Machine | Complete | `Idempotency-Key` + SHA-256 request hash, `BigInt` minor-unit money, separate `status` / `payment_status` / `dispatch_status` |
| **M3** Rider GPS & 60s Offline Detection | Complete | Atomic Valkey Lua scripts (`GEOADD` + server `TIME`), anti-stale `client_timestamp_ms` guard, unified `ONLINE` / `STALE` / `OFFLINE` |
| **M4** Async Dispatch & Race Safety | Complete | `pg-boss` v12 transactional enqueue, nearest rider (`2→4→7→10 km`), `30s` deadline via `clock_timestamp()`, `15s` reconciler |
| **M5** Live SSE Tracking & ETA | Complete | Ref-counted Valkey Pub/Sub hub, subscribe-before-snapshot, monotonic versions, active `2s` offline detector, bodyless POST compat |
| **M6** Signed Payment Webhooks | Complete | Scoped raw-`Buffer` HMAC-SHA256 verification, replay window, event dedup, conflict & amount mismatch rejection, unpaid gate |
| **M7** Grounded AI Support | Complete | `@google/genai` function calling, 13 ownership-bound read-only tools, grounding guard, transparent deterministic fallback |
| **Phases A–D** Food Marketplace | Complete | 8 clearly labeled demo kitchens (`81` dishes), search/filters, favourites, single-restaurant cart, server-side pricing, saved addresses, receipts, reviews, reorder |
| **Phases E–J** Multimodal Support & Refunds | Complete | 18 complaint categories, EN/HI/Hinglish chat, `sharp` EXIF-stripped private photos, Gemini Vision, deterministic simulated refund engine, admin review queue |
| **Bonuses B1–B3** | Complete | Valkey actor-keyed rate limiting, zone surge scoring, route-aware 2-order batching with detour & SLA guards |
| **Ops & Demo Admin** | Complete | `/metrics` (Prometheus + SQL invariants), read-only `demo_admin` session (no PII, no mutations), restaurant-scoped live SSE |

---

## System Architecture

```mermaid
flowchart LR
    Client["Customers / Restaurants / Riders / Eval Harness"] --> Caddy["Caddy 2 (HTTPS & Unbuffered SSE)"]
    Caddy --> API["Fastify 5 API (dist/src/server.js)"]
    Pay["Payment Provider"] -->|"POST /api/payments/webhook (HMAC raw bytes)"| API
    API -->|"Transactions & Row Locks"| PG[("PostgreSQL 17")]
    API -->|"Atomic Lua GEO / Anti-Stale / Rate Limit"| VK[("Valkey 8")]
    API -->|"fromDrizzle(tx) transactional enqueue"| PGQ[("pg-boss Queue")]
    PGQ -->|"LISTEN/NOTIFY + 1s poll"| Worker["Async Dispatch Worker (dist/src/worker.js)"]
    Worker -->|"GEOSEARCH nearest eligible"| VK
    Worker -->|"Offers, Reservations, Reconciler (15s)"| PG
    Worker -->|"Publish committed events"| VK
    API -->|"Publish status / location / restaurant events"| VK
    VK -->|"Ref-counted Pub/Sub"| SSE["SSE Tracking Hub"]
    SSE --> Client
    API -->|"Bound read-only tools + Vision"| AI["Gemini (gemini-3.5-flash-lite)"]
    API -->|"EXIF-stripped JPEG (private)"| Vol[("Private Volume /app/data/evidence")]
```

One multi-stage `node:22-alpine` Docker image (`USER node`) runs both entry points:
- **`tomato-api`** — REST API, Swagger UI (`/docs`), raw-body webhook, SSE streaming gateway, private evidence API, and AI support.
- **`tomato-worker`** — dedicated asynchronous `pg-boss` worker (`dispatch.order`, `dispatch.offer-expire`, `dispatch.wake-nearby`, `dispatch.dlq`) plus the 15-second reconciler.

---

## Order State Machine & Dispatch Flow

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

```mermaid
sequenceDiagram
    participant R as Restaurant
    participant API as Fastify API
    participant PG as PostgreSQL
    participant W as Dispatch Worker
    participant VK as Valkey GEO
    participant D as Rider

    R->>API: POST /api/orders/:id/status { status: "READY" }
    API->>PG: BEGIN: status=READY + INSERT pgboss dispatch.order
    PG-->>API: COMMIT (returns immediately, no inline matching)
    API-->>R: 200 OK { id, status: "READY", total }
    W->>PG: Consume dispatch.order (LISTEN/NOTIFY)
    W->>VK: GEOSEARCH near restaurant (2→4→7→10 km) + heartbeat <= 60s
    W->>PG: BEGIN: lock order → riders → offers → reserve slot + PENDING offer + 30s expire job
    PG-->>W: COMMIT
    D->>API: GET /api/riders/:id/offers
    D->>API: POST /api/riders/:id/offers/:offerId/accept
    API->>PG: BEGIN: verify clock_timestamp() < expires_at, reserved→active, ACTIVE assignment
    PG-->>API: COMMIT
    API-->>D: 200 OK
```

---

## Core Engineering Guarantees

### Database & Concurrency Safety
- **Global lock order** on every multi-row transaction: `orders → riders → dispatch_offers → assignments` (ascending UUID order within each table) with bounded deadlock retry.
- **Partial unique indexes:** at most one `PENDING` offer per order and at most one `ACTIVE` assignment per order.
- **`CHECK` constraints:** `active_count >= 0`, `reserved_count >= 0`, `active_count + reserved_count <= capacity`.
- **Late accept (>30s):** checked via PostgreSQL `clock_timestamp()` *after* row locks; commits inline expiry, releases reserved slot once, schedules re-dispatch, then returns `409 OFFER_EXPIRED`.
- **Monetary precision:** exact `BigInt` minor units (`total_minor`, `subtotal_minor`, `delivery_fee_minor`, `amount_minor`).

### Atomic Rider Location & Freshness
- Valkey Lua script (`RECORD_PING_LUA`) reads server `TIME`, writes `GEOADD` (longitude-first) and `riders:heartbeat`, rejects future skew (`> +60s`, `422`), and ignores stale/duplicate/out-of-order `client_timestamp_ms` packets without refreshing heartbeat or emitting misleading SSE events.
- Unified freshness classification (`classifyRiderFreshness`): `ONLINE` (`<= 30s`), `STALE` (`31–60s`), `OFFLINE` (`> 60s` — excluded from dispatch and triggers `rider_offline`).
- PostgreSQL fallback snapshots throttled to once every `15s` per rider.

### Payment Webhook Security
- Scoped raw-`Buffer` parser only on `POST /api/payments/webhook`.
- Header format: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
- Replay tolerance window (`300s`), constant-time comparison (`crypto.timingSafeEqual`), event ID + payload hash dedup, amount mismatch rejection (`422`), and strict unpaid acceptance gate (`409 PAYMENT_REQUIRED`).

### Bodyless POST Compatibility
- Scoped empty-body parsers on action endpoints (`/accept`, `/decline`, `/track-ticket`, `/demo-admin`, `/notifications/*`) support omitted bodies, `application/json` (`{}` or empty), and `0`-byte `application/octet-stream` (fixing Python `aiohttp` compatibility without weakening JSON validation).

---

## Marketplace, Serviceability & Multimodal Support

### Restaurant Catalog & Geographical Serviceability
- **8 clearly labeled fictional demo restaurants (`81` dishes)** seeded idempotently via `pnpm db:seed` around Connaught Place, New Delhi (North Indian, South Indian, Chinese, Biryani, Pizza, Burgers, Desserts, Healthy Meals) with original inline SVG artwork and **zero fake ratings/reviews** (ratings appear only after verified `DELIVERED` order reviews).
- **Verified restaurant locations:** `POST /api/auth/register` requires explicit `lat`/`lng` when `role === 'restaurant'` (`422 RESTAURANT_LOCATION_REQUIRED`) — no silent default city assignment.
- **AddressPicker:** Photon/Nominatim autocomplete search with graceful fallback, browser GPS, draggable MapLibre pin + reverse geocode, saved `HOME`/`WORK`/`OTHER` addresses, and raw coordinates tucked inside optional Developer Tools.
- **Per-restaurant service radius:** marketplace checkout (`menu_items`) enforces `service_radius_km` (default `8 km`, `422 DELIVERY_OUT_OF_RANGE`) **before payment**, resolves all dish & add-on prices server-side from PostgreSQL, and saves immutable `items_json` snapshots.
- **Strict isolation:** legacy total-only evaluator `POST /api/orders` stays 100% compatible (`MAX_DELIVERY_DISTANCE_KM = 50`). Restaurant dashboards subscribe to owner/admin-scoped SSE (`GET /api/restaurants/:id/orders/stream`).

### Multimodal AI Support & Deterministic Mock Refunds
- **18 complaint categories** integrated with the existing `incidents` table (`SPOILED_FOOD`, `FOREIGN_OBJECT`, `WRONG_ITEM`, `MISSING_ITEM`, `FOOD_SPILLAGE`, `DAMAGED_PACKAGING`, `COLD_FOOD`, `VEG_NONVEG_MISMATCH`, `ALLERGY_CONCERN`, etc.) in English, Hindi, and Hinglish.
- **Private image evidence:** `@fastify/multipart` + `sharp` magic-byte & real-decode validation (rejects spoofed HTML/SVG/XSS and `>5 MB` with `422 IMAGE_TOO_LARGE`), strips all EXIF/GPS metadata on JPEG re-encode, stores privately under `data/evidence/` (persistent Docker volume in Azure), and serves strictly to the owning customer or genuine `admin` (`demo_admin` receives `403`).
- **Gemini Vision prompt-injection defense:** verified live on `gemini-3.5-flash-lite` — treats image content, OCR text, and notes as untrusted data; forces `requires_manual_review: true` on food-safety concerns; never claims a photo proves food safety/bacteria/allergens; gracefully falls back when unavailable.
- **Deterministic simulated refund engine (`GET /api/refunds/policy`):** `SELECT ... FOR UPDATE` on `orders` ensures `reserved + refunded <= payment_amount_minor`; food-safety cases always go to manual review; missing photos never auto-invalidate non-visual complaints; food refunds never mutate `DELIVERED` → `CANCELLED`. All refunds are clearly labeled **simulated**.
- **13 ownership-bound read-only support tools:** `get_order_details`, `get_order_items`, `get_payment_status`, `get_delivery_status`, `get_order_timeline`, `get_rider_location`, `calculate_eta`, `classify_delay_reason`, `get_order_incidents`, `get_existing_complaints`, `get_refund_status`, `check_refund_eligibility`, `get_evidence_analysis`.

---

## API Contract & Quick-Start `curl`

### Core Evaluator & Public Endpoints
- **System:** `GET /health`, `GET /ready`, `GET /metrics` *(token-gated)*, `GET /docs`, `GET /openapi.json`
- **Auth:** `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`, `POST /api/auth/demo-admin`
- **Eval Hooks (`ENABLE_EVAL_HOOKS=true`):** `POST /api/eval/actors`, `POST /api/eval/orders/:id/pay`
- **Orders:** `POST /api/orders` (`Idempotency-Key`), `GET /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/status`, `GET /api/orders/:id/receipt`, `POST /api/orders/:id/reorder`, `POST /api/orders/:id/review`
- **Marketplace & Menu:** `GET /api/marketplace/restaurants`, `GET /api/marketplace/restaurants/:id`, `GET/POST/PATCH/DELETE /api/restaurants/:id/menu`, `PATCH /api/restaurants/:id/settings`, `POST /api/restaurants/:id/orders/ticket`, `GET /api/restaurants/:id/orders/stream` *(SSE)*
- **Addresses & Favourites:** `GET/POST/DELETE /api/customer/addresses`, `POST/DELETE /api/customer/favourites/:id`
- **Locations & Dispatch:** `POST /api/riders/:id/location`, `GET /api/riders/:id/offers`, `POST /api/riders/:id/offers/:offerId/{accept,decline}`
- **Tracking:** `POST /api/orders/:id/track-ticket`, `GET /api/orders/:id/track` *(SSE)*
- **Payments:** `POST /api/payments/webhook`
- **AI Support & Refunds:** `POST /api/support/ask`, `GET/POST /api/support/conversations/:orderId(/messages)`, `POST /api/support/orders/:orderId/evidence`, `GET /api/support/evidence/:id`, `GET /api/refunds/policy`, `GET/POST /api/refunds/orders/:orderId`, `POST /api/refunds/:refundId/appeal`
- **Admin (`admin` only):** `GET /api/admin/{orders,riders,ops/snapshot,ops/stream,refunds}`, `POST /api/admin/refunds/:refundId/transition`, `POST /api/admin/orders/:id/reassign`, `POST /api/admin/incidents/:id/analyze`

```bash
# 1. Provision isolated eval actors
curl -sS -X POST https://tomato-live.centralindia.cloudapp.azure.com/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":28.6139,"lng":77.2090},"rider_capacity":2}'

# 2. Create idempotent order (legacy total-only format stays 100% supported)
curl -sS -X POST https://tomato-live.centralindia.cloudapp.azure.com/api/orders \
  -H "Authorization: Bearer <CUSTOMER_TOKEN>" \
  -H "Idempotency-Key: demo-order-001" -H "Content-Type: application/json" \
  -d '{"restaurant_id":"<RESTAURANT_ID>","total":499,"delivery":{"lat":28.622,"lng":77.218}}'

# 3. Grounded AI support
curl -sS -X POST https://tomato-live.centralindia.cloudapp.azure.com/api/support/ask \
  -H "Authorization: Bearer <CUSTOMER_TOKEN>" -H "Content-Type: application/json" \
  -d '{"order_id":"<ORDER_ID>","question":"Where is my order?"}'
```

---

## Measured Benchmark Results

Official-scale **100 riders / 300 orders / 120 s** real HTTPS benchmark (`scripts/simulate.ts`):

| Metric | Render Free Tier (`0.1` vCPU) | Azure `Standard_D2s_v5` (`2` vCPU / `8` GiB) | Azure Post-Stabilization (`c1857a6`) |
| --- | ---: | ---: | ---: |
| Orders created / delivered | `297` / `116` (`39.1%`) | **`300` / `300` (`100%`)** | **`300` / `300` (`100%`)** |
| Total elapsed time | `240.05 s` | `129.19 s` | **`129.71 s`** (`+240` at 120 s) |
| GPS pings (5s cadence) | `4,214` (`17.55/s`) | `2,601` (`20.13/s`) | **`2,634`** (`~4.92s` avg) |
| `415` / `5xx` / network errors | `10` | `0 / 0 / 0` | **`0 / 0 / 0`** (`10/10` Python `aiohttp` accepts `200`) |
| `dbReadyToFirstOffer` (p50 / p95) | — | **`30 ms` / `55 ms`** | Verified sub-60 ms |
| **All 5 SQL invariants** | Protected | **`0 / 0 / 0 / 0 / 0`** | **`0 / 0 / 0 / 0 / 0`** |

Local verification on **`feat/marketplace-multimodal-support` (`0054024`)**:
- **Tests:** **`26 / 26` test files (`102 / 102` tests) passed** (unit, contract, concurrency races, nearest-rider, HMAC webhooks, SSE tracking, GPS anti-stale, Patna/Delhi/Mumbai isolation, price tampering, menu immutability, EXIF strip, spoofed upload rejection, concurrent refund race, `demo_admin` lockdown).
- **Live Gemini Vision:** Verified against synthetic spilled-sauce JPEG with embedded EXIF (`had_exif_before: true → has_exif_after: false`) and adversarial prompt-injection text (`INCONCLUSIVE`, `requires_manual_review: true`).

---

## Local Setup & Docker Compose

### Local Development
Prerequisites: Node.js `>= 22`, `pnpm`, PostgreSQL 17+, Valkey 8 (or Redis 7+).

```bash
# Backend
pnpm install
cp .env.example .env            # set JWT_SECRET (>=32 chars) and optional GEMINI_API_KEY
pnpm db:migrate
pnpm db:seed                    # idempotent: 8 fictional demo restaurants + 81 dishes
pnpm dev:api                    # terminal 1
pnpm dev:worker                 # terminal 2

# Frontend
cd frontend
cp .env.example .env.local      # VITE_API_BASE_URL=http://localhost:3000
pnpm install
pnpm dev
```

Create an admin account (public signup blocks `role: "admin"`):
```bash
ADMIN_EMAIL=ops@tomato.local ADMIN_PASSWORD='strong-password-12plus' pnpm exec tsx scripts/create-admin.ts
```

Run checks & full test suite:
```bash
pnpm typecheck && pnpm build && pnpm test
```

### Docker Compose (Local or Azure)
```bash
# Local full stack
docker compose up --build

# Production Azure stack (Caddy + API + Worker + Postgres 17 + Valkey 8 + Evidence volume)
docker compose -f docker-compose.azure.yml --env-file .env.azure up -d --build
docker exec tomato-api node dist/scripts/seed-marketplace.js
```

---

## Environment Variables

See [`.env.example`](.env.example) for the complete annotated template (never commit secrets):

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` / `DATABASE_DIRECT_URL` | `postgres://tomato:tomato@localhost:5432/tomato_live` | PostgreSQL & direct `pg-boss` `LISTEN/NOTIFY` URL |
| `REDIS_URL` | `redis://localhost:6379` | Valkey 8 / Redis 7+ connection |
| `JWT_SECRET` | *(required, ≥32 chars)* | HS256 signing secret |
| `ENABLE_EVAL_HOOKS` | `false` | Enables `POST /api/eval/actors` (`true` on eval deployment) |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 webhook secret |
| `OFFER_TTL_SECONDS` / `RIDER_OFFLINE_SECONDS` | `30` / `60` | Offer acceptance deadline & offline threshold |
| `DEFAULT_SERVICE_RADIUS_KM` / `DEFAULT_DELIVERY_FEE_MINOR` | `8` / `3000` | Marketplace radius & default ₹30 delivery fee |
| `EVIDENCE_STORAGE_DIR` / `EVIDENCE_MAX_BYTES` | `data/evidence` / `5242880` | Private EXIF-stripped photo storage & 5 MB cap |
| `REFUND_AUTO_APPROVE_MAX_MINOR` / `REFUND_COMPLAINT_WINDOW_HOURS` | `40000` / `48` | Bounded simulated auto-refund cap (₹400) & window |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | *(blank)* / `gemini-3.5-flash-lite` | Text + Vision AI support (`LLM_PROVIDER=gemini`) |
| `ENABLE_RATE_LIMIT` / `ENABLE_SURGE` / `ENABLE_BATCHING` | `true` | Bonus feature flags |
| `CHECK_WORKER_HEALTH` / `METRICS_TOKEN` | `false` / *(blank)* | Require live worker on `/ready` & protect `/metrics` |

---

## Documentation & Reports

- [WALKTHROUGH.md](WALKTHROUGH.md) — deep technical walkthrough mapped to source files
- [FINAL_STABILIZATION_REPORT.md](FINAL_STABILIZATION_REPORT.md) — bodyless POST, anti-stale GPS, OpenAPI 3.1, unified freshness, 100r/300o evidence
- [MARKETPLACE_SUPPORT_NOTES.md](MARKETPLACE_SUPPORT_NOTES.md) — migrations `0005`/`0006`, seed, serviceability & refund policy summary
- [DISPATCH_CONCURRENCY_REPORT.md](DISPATCH_CONCURRENCY_REPORT.md) · [REALTIME_TRACKING_REPORT.md](REALTIME_TRACKING_REPORT.md) · [AI_GROUNDING_REPORT.md](AI_GROUNDING_REPORT.md) · [API_CONTRACT_REPORT.md](API_CONTRACT_REPORT.md) · [LIVE_BENCHMARK_REPORT.md](LIVE_BENCHMARK_REPORT.md)

---

## Known Limitations

- **Simulated payments & refunds:** Payments and refunds are strictly mock/simulated demonstration records — no real money is charged or returned.
- **ETA model:** Uses Haversine distance × configured road factor (`1.25`) ÷ average city speed (`20 km/h`), not live turn-by-turn road routing.
- **SSE reconnect semantics:** Reconnects immediately emit an authoritative snapshot hydrated from PostgreSQL + Valkey rather than replaying a historical event log.
- **AI vision & free-tier quota:** Photographs cannot establish bacterial contamination, allergens, or food poisoning; food-safety complaints always escalate to human review. Transient Gemini free-tier rate limits fall back transparently to `deterministic-fallback`.
- **Single-VM topology:** Azure runs one `Standard_D2s_v5` VM (no HA failover). Free trial credits expire automatically — monitor Azure Cost Management.
