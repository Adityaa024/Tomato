# Phase 8 — Intelligent Dispatch, Demand Hotspots & Automated Recovery Report

**Live Deployment:** `https://tomato-live.centralindia.cloudapp.azure.com`  
**Swagger / OpenAPI:** `https://tomato-live.centralindia.cloudapp.azure.com/docs` (`OpenAPI 3.1.0`, `36` paths)  
**Deployed Commit (Backend + Frontend):** `3550231`  
**Live Frontend Bundle:** `index-BtmnptC6.js`

---

## 1. Implemented Features

| Feature | Implementation | Status |
|---|---|---|
| **Real-Time Demand Heatmap** | `src/modules/dispatch/demand.ts` aggregates waiting orders, recent orders, READY orders, active deliveries, online riders, and free capacity across active zones using a bounded 2-hour window (never scans full history). Cached in Valkey (`DEMAND_CACHE_SECONDS=10`). Exposes `LOW`, `MEDIUM`, `HIGH`, and `CRITICAL` (rider-shortage) severities, demand-to-supply ratio, surge multiplier, freshness, and summary metrics. | Live & Verified |
| **Rider "Busy Areas" Recommendations** | Privacy-safe, advisory-only `GET /api/riders/:id/hotspots` backed by cached heatmap data. Ranks nearby zones by severity, waiting demand, surge index, and distance. Exposes only `zone_id`, `area_label`, `center`, `approx_distance_km`, `demand_level`, `surge_multiplier`, `explanation`, and `updated_at` — never customer info, order IDs, or other riders' identities. Rendered in the Rider `Go Online` tab. | Live & Verified |
| **Automated Dispatch Recovery** | `src/modules/dispatch/recovery.ts` hooked into the existing 15s reconciler (`src/modules/dispatch/reconciler.ts`) behind `ENABLE_AUTO_RECOVERY`. Pre-pickup (`READY` + `ASSIGNED`) offline riders (>60s) are atomically cancelled/released inside a strict lock-ordered transaction (`orders -> riders -> assignments -> batches`), batch stops shrunk/completed cleanly, audit-logged (`OFFLINE_RIDER_REASSIGNED`), and re-queued with `singletonKey`. In-transit (`PICKED_UP`) offline riders are **never** auto-reassigned; they are flagged once (5-min Valkey dedupe) as `IN_TRANSIT_RIDER_OFFLINE_FLAGGED` for admin review. Rider reconnect clears the flag and logs `RIDER_RECONNECTED`. | Live & Verified |
| **GPS Quality & Freshness** | Extended rider heartbeat status with `gps_status` (`ONLINE`/`STALE`/`OFFLINE`, `GPS_STALE_SECONDS=30`, official `60s` offline threshold preserved) and `gps_quality` (`HIGH` ≤25 m, `GOOD` ≤100 m, `POOR` >100 m, `UNKNOWN`). Added optional non-authoritative `client_timestamp_ms` (Valkey server `TIME` always authoritative). Malformed coordinates and negative/`>5000` `accuracy_m` rejected with `422`. | Live & Verified |
| **Dispatch Decision Explanations** | `dispatchOrder()` records concise structured metadata (`reason_code`, `candidates_checked`, `skipped_capacity`, `skipped_paused`, `skipped_batch_incompatible`) on `OFFER_CREATED` events and wait reasons (`ALL_RIDERS_CAPACITY_EXHAUSTED`, `ALL_RIDERS_PAUSED`, `BATCH_ROUTE_INCOMPATIBLE`, `NO_AVAILABLE_RIDER`, `RIDER_OFFLINE_REASSIGNED`, `IN_TRANSIT_RIDER_OFFLINE`). Admin-only `GET /api/admin/orders/:id/dispatch-explanation` exposes summary, rider GPS quality, offer attempts, and chronological decision timeline. | Live & Verified |
| **Admin Operations Dashboard** | Extended `AdminApp.tsx` and `DeliveryMap.tsx` (using existing MapLibre GL + deck.gl `ScatterplotLayer` — no new dependencies): Live Map `Heatmap On/Off` toggle + severity legend, Operations **Zone Demand Overview & Rider Shortages**, **Recovery Activity** feed, and slide-over **`Why?`** Order Dispatch Explanation Drawer. | Live & Verified |

---

## 2. Architecture, Env Flags & Database Migration

### New Environment Flags (`src/config/env.ts`)
- `ENABLE_DEMAND_HEATMAP` (default `true`)
- `ENABLE_AUTO_RECOVERY` (default `true`)
- `DEMAND_WINDOW_MINUTES` (default `30`, bounded 5–120)
- `DEMAND_CACHE_SECONDS` (default `10`, bounded 5–60)
- `GPS_STALE_SECONDS` (default `30`, bounded 5–300)

### New / Extended API Endpoints
- `GET /api/admin/demand/heatmap?refresh=true|false` (admin-only)
- `GET /api/admin/recovery/events?limit=1..100` (admin-only)
- `GET /api/admin/orders/:id/dispatch-explanation` (admin-only)
- `GET /api/riders/:id/hotspots?lat=&lng=&max_radius_km=&limit=` (rider own-only or admin)
- Extended `GET /api/admin/riders` with `gps_status`, `gps_quality`, `accuracy_m`, `accepting_offers`
- Extended `GET /api/riders/:id/summary` with `gps_status`, `gps_quality`
- Extended `POST /api/riders/:id/location` schema with optional non-authoritative `client_timestamp_ms`

### Database Migration (`src/db/migrations/0002_phase8_indexes.sql`)
Additive non-breaking indexes (`IF NOT EXISTS`), verified applied on both local and Azure PostgreSQL 17:
- `idx_orders_placed_at` on `orders (placed_at DESC)` — accelerates bounded heatmap queries.
- `idx_orders_active_assigned` on `orders (status, dispatch_status) WHERE status IN ('READY','PICKED_UP')` — accelerates active delivery aggregation and offline-assigned recovery scans.
- `idx_order_events_recovery_created` on `order_events (created_at DESC)` partial index on recovery event types — accelerates `GET /api/admin/recovery/events`.

---

## 3. Test Results

### Local Test & Build Verification
- Backend `pnpm db:migrate && pnpm typecheck && pnpm build`: **Passed** (`0` errors)
- Frontend `pnpm typecheck && pnpm build` (`VITE_API_BASE_URL=""`): **Passed** (`index-BtmnptC6.js`)
- Regression Suite: **18/18 test files, 78/78 tests passed** (17 pre-existing files + new `tests/integration/phase8-dispatch-intelligence.test.ts` covering real hotspots, idle/historical exclusion, GPS validation & server time authority, hotspot privacy, cross-role `403`, capacity exhaustion explanation, concurrent pre-pickup offline recovery releasing capacity once, old offer `409` rejection, cancellation during recovery, in-transit offline deduped flagging without reassignment, rider reconnect flag clearing, recovery events feed, and global SQL invariants).

### Live Azure Verification (`19/19 PASSED`)
- All 3 migration records and 3 Phase 8 indexes confirmed in Azure PostgreSQL.
- Temporary QA admin provisioned and deleted (`DELETE 1`) immediately after verification.
- Live API checks: heatmap detects isolated `CRITICAL` shortage zone, negative `accuracy_m` rejected `422`, `client_timestamp_ms` overridden by server `TIME`, summary returns `gps_status=ONLINE` & `gps_quality=HIGH`, rider hotspots advisory & privacy-safe, cross-role `403` enforced on hotspots/heatmap/explanation, explanation drawer and recovery events returned `200`.
- Live browser checks: mobile Rider `Busy Areas` section (`390x844`), desktop Admin `Live Map` (`Heatmap On` + legend), Admin `Operations` (`Zone Demand Overview` + `Recovery Activity`, which also automatically recovered 3 stale pre-pickup orders from prior interrupted test runs), and slide-over `Dispatch Explanation` drawer.
- Runtime health: `0` console errors, `0` page errors, `0` unexpected HTTP `>= 400` responses.

### Standalone External Evaluator (`24/24 PASSED`)
- `OpenAPI 3.1.0` with `36` paths (`/docs` HTTP `200`, aligned tags), all eval hooks intact (`POST /api/eval/actors`, `GET /api/riders/:id/offers`, `POST /api/payments/webhook`).
- `20/20` concurrent SSE customer tracking streams received isolated snapshots (`p50: 411 ms`, `p95: 469 ms`, `max: 469 ms`).
- English + Hinglish AI grounding suite passed (`gemini=8`, `deterministic-fallback=1`).

### Live Screenshots
Captured during live Azure browser verification (mobile `390x844` and desktop `1440x900`):
- `01_mobile_rider_busy_areas.png` — Rider `Busy Areas` advisory card (`Area 26.47, 80.47`, `Rider Shortage`, `~2.9 km`, updated timestamp, disclaimer)
- `02_admin_live_map_heatmap.png` — Admin Live Map with `Heatmap On` toggle and `Low / Med / High / Shortage` legend
- `03_admin_operations_phase8.png` — Admin Operations `Zone Demand Overview` and live `Recovery Activity` feed (`OFFER EXPIRED`, `OFFLINE RIDER REASSIGNED`)
- `04_admin_dispatch_explanation.png` — Admin slide-over `Dispatch Explanation` drawer showing summary, offer attempts, and `CLOSEST_ELIGIBLE_RIDER` timeline

---

## 4. Official `100r / 300o / 120s` Benchmark Comparison

| Metric | Phase 7 (`bb506e8`) | **Phase 8 (`3550231`)** |
|---|---:|---:|
| Run ID | `run_1798048754867_d656675c` | **`run_1798056594272_66c68075`** |
| Orders Created / Delivered | `300 / 300` | **`300 / 300`** |
| Submit Window / Total Elapsed | `119.61s / 130.28s` | **`119.60s / 129.24s`** |
| Location Pings (`p50 / p95 / p99`) | `2,537` (`105 / 1,329 / 4,043 ms`) | **`2,640` (`74 / 151 / 321 ms`)** |
| `readyHttp` p50 / p95 / p99 | `111 / 319 / 830 ms` | **`82 / 133 / 237 ms`** |
| **`db_r2o` p50 / p95 / p99 / max** | `29.0 / 105.2 / 167.1 / 228.0 ms` | **`29.0 / 58.0 / 73.0 / 95.0 ms`** |
| `riderObservedReadyToOffer` p50 / p95 | `846 / 1,446 ms` | **`736 / 1,198 ms`** |
| `readyToAssignment` p50 / p95 | `982 / 1,762 ms` | **`835 / 1,306 ms`** |
| Batches (`COMPLETED / ACTIVE`) | `129 / 0` | **`132 / 0`** |
| HTTP Errors / Retries | `2` expected `409` / `14` retries | **`0` errors / `0` retries** |
| 5 Global SQL Invariants | `0 / 0 / 0 / 0 / 0` | **`0 / 0 / 0 / 0 / 0`** |

Phase 8 delivered the **fastest and cleanest** live Azure benchmark recorded on the project: `db_r2o` max stayed **under 100 ms** (`95.0 ms`) with **zero errors, zero retries, and zero invariant violations**.

---

## 5. Known Limitations

- Zone labels use rounded lat/lng grid areas (`Area 26.47, 80.47`) rather than reverse-geocoded neighborhood names to avoid paid external geocoding APIs.
- Demand heatmap renders circle overlays via deck.gl `ScatterplotLayer` centered on each zone's active restaurant average rather than polygon boundaries.
- Historical test orders created during prior runs remain visible in the Admin `Orders` list; live heatmap calculations intentionally exclude orders outside the bounded time window.
