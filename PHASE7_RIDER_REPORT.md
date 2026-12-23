# Phase 7 — Mobile-First Rider Workspace Report

**Live Deployment:** `https://tomato-live.centralindia.cloudapp.azure.com`  
**Swagger / OpenAPI:** `https://tomato-live.centralindia.cloudapp.azure.com/docs` (`OpenAPI 3.1.0`, `32` paths)  
**Backend Commit Deployed:** `bb506e8`  
**Live Frontend Bundle:** `index-BPAqg_Lt.js` (with Phase 7 mobile visual polish)

---

## 1. Feature Matrix

| Area | Implemented Behavior | Verified Live |
|---|---|---|
| **Real GPS & Demo GPS** | Explicit `Real GPS` vs `Demo GPS` toggle; amber `SIMULATED GPS` badge in demo mode; 5-second pings to `POST /api/riders/:id/location` with `accuracy_m`, `speed_mps`, and `heading`; live telemetry strip (`Accuracy ±Xm`, `Last update Xs ago`, color-coded `Freshness`: `Live` / `Aging` / `Stale`); Central Delhi default demo city picker + custom lat/lng (no silent Gurugram fallback); clear error banner for permission denial, unavailable signal, timeout, and network failures. | Yes (`38/38` API + `19/19` Chrome QA) |
| **Incoming Delivery Offers** | Rich cards showing restaurant name, pickup distance, customer drop-off address, trip distance, estimated duration, order total, `Single Order` / `Shared Route` badge, customer `note`, server-authoritative 30-second countdown bar, `Accept Delivery` / `Skip` actions, disabled acceptance after expiry, and optional Web Audio + vibration alert toggle. Exact `{ offer_id, order_id }` eval contract preserved. | Yes (`38/38` API + Chrome screenshot) |
| **Active Delivery Journey** | Guided workflow using existing authoritative transitions (`READY -> PICKED_UP -> DELIVERED`), pickup/drop-off details, customer delivery `note`, external Google Maps `Navigate` links, non-blocking `>0.5 km` proximity warnings, and live map with `Follow Partner`. | Yes (`19/19` Chrome QA) |
| **Multi-Order Batching** | Displays real capacity load (`X of Y orders`), backend-generated `route_stops` sequence with distinct `Pickup` (red) and `Drop-off` (emerald) badges and per-stop addresses + map links, detour ratio badge, and atomic stop shrinking on partial cancellation before pickup. | Yes (live 4→2 stop shrink verified) |
| **Availability & Break Mode** | Persisted `riders.accepting_offers` flag (`0001_rider_accepting_offers.sql`) via `POST /api/riders/:id/availability`; pausing stops new offers without interrupting GPS pings, SSE tracking, or active deliveries; resuming wakes nearby waiting `READY` orders; preserves 60-second offline detection and strict rider-level `403` ownership checks. | Yes (`38/38` API + Chrome QA) |
| **Delivery History** | Rider-scoped `GET /api/riders/:id/history` with summary stats (`Completed`, `Shared Routes`, `Avg Trip`), search input (ID, restaurant, address), filter chips (`All`, `Delivered`, `Shared Route`, `Cancelled`), completion timestamp, distance, duration, drop-off address, and total. Cross-rider access returns `403`. | Yes (`38/38` API + Chrome QA) |
| **Mobile-First UI** | 5-tab responsive workspace (`Go Online`, `Deliveries`, `My Deliveries`, `History`, `Profile`), plain language labels, light-first + dark mode parity, zero horizontal overflow down to `320px` width. | Yes (`scrollWidth: 320` verified) |

---

## 2. Issues Found & Fixed During Live Deployment & Visual QA

1. **Bind-mount directory inode swap on deploy (`404` on `/`):** Renaming `/opt/tomato/frontend-dist` left the running Caddy container bound to the old unlinked inode. Restarted `tomato-caddy` to rebind and switched subsequent frontend deployments to extract in-place inside `/opt/tomato/frontend-dist`.
2. **Real GPS error visibility above the fold (Mobile):** Moved the `gpsError` alert banner directly beneath the `Real GPS` / `Demo GPS` toggle and telemetry strip so permission-denied messages are immediately visible without scrolling.
3. **Telemetry `Freshness: Aging` color:** Updated color logic from `<= 60s` emerald to `<= 15s` emerald (`Live`), `16–60s` amber (`Aging`), and `> 60s` red (`Stale`).
4. **Mobile route stop label wrap & missing drop-off addresses:** Added `whitespace-nowrap shrink-0` to `Pickup`/`Drop-off` labels and displayed customer drop-off addresses for `Drop-off` stops in the shared route sequence.
5. **Delivery History row context:** Added `delivery_address` below each history item metadata line so riders can identify past drop-off locations at a glance.

---

## 3. Live Verification Summary

### A. Live Phase 7 Rider API Verification (`38/38 PASSED`)
- Telemetry ingestion (`accuracy_m: 14.5`, `speed_mps: 3.2`) reflected accurately in `GET /api/riders/:id/summary`.
- Authorization isolation: cross-rider and customer calls to `POST /api/riders/:id/availability` and `GET /api/riders/:id/history` rejected with `403`.
- Break mode: paused rider received `0` offers while `READY` order waited; resuming returned `woken_orders: 1` and immediately offered the waiting order; GPS pings, `PICKED_UP`, and `DELIVERED` continued normally while paused.
- Enriched offer contract preserved required `{ offer_id, order_id }` alongside restaurant, pickup, drop-off, distances, duration, `is_batched`, `order_total`, `currency`, and `note`.
- Concurrent acceptance race: `6` parallel accepts yielded `1x 200` and `5x 409`.
- Multi-order batching & partial cancellation: 2nd order offered with `is_batched: true`, batch created with `4` route stops (`active_count: 2`); cancelling the 2nd order before pickup atomically shrank the route to `2` stops (zero orphan stops) and released capacity to `active_count: 1`.
- History stats, `?filter=delivered`, and `?search=<prefix>` returned exact rider-scoped records.
- Authoritative 30-second offer expiry: late acceptance returned `409 OFFER_EXPIRED`.
- `GET /api/orders` returned customer `note` for rider orders.

### B. Live Mobile Chrome QA (`19/19 PASSED`)
- Viewports verified: `390x844` (2x DPR mobile, light & dark modes), `320x568` (`scrollWidth: 320`, zero horizontal overflow), and `1440x900` desktop.
- Verified screens: `Go Online` (Demo GPS + `SIMULATED GPS` badge), `Pause New Offers` (Break mode banner), `Real GPS` permission-denied banner above the fold, `My Deliveries` (4-stop sequence, `2 of 2 orders`, `Navigate` links, delivery instructions), `History` (stats, search, filters, drop-off address), `Deliveries` (incoming rich offer card with countdown bar, `Accept Delivery` / `Skip`), dark mode (`Aging` in amber), and desktop layout.
- Runtime health: `0` console errors, `0` uncaught page exceptions, `0` unexpected HTTP `>= 400` responses.

### C. Standalone External Evaluator (`24/24 PASSED`)
- `OpenAPI 3.1.0` with `32` paths (`/docs` HTTP `200`, aligned tags).
- All contract hooks (`POST /api/eval/actors`, `GET /api/riders/:id/offers`, `POST /api/payments/webhook`, order JSON `id`/`status`/`total`) passed.
- `20/20` concurrent SSE customer streams received isolated snapshots (`p50: 358 ms`, `p95: 371 ms`, `max: 371 ms`).
- English + Hinglish AI grounding suite passed (`gemini=8`, `deterministic-fallback=1`).

### D. Official `100r / 300o / 120s` Benchmark (`run_1798048754867_d656675c`)

| Metric | Prior Run (`f6999f9`) | Prior Run (`5c84b96`) | Phase 7 (`bb506e8`) |
|---|---:|---:|---:|
| Orders Created / Delivered | `300 / 300` | `300 / 300` | **`300 / 300`** |
| Submit Window / Total Elapsed | `— / 129.19s` | `— / 130.22s` | **`119.61s / 130.28s`** |
| Location Pings (`throughput`) | — | — | **`2,537` (`19.47/s`, `p50: 105 ms`)** |
| **`db_r2o` p50 / p95 / p99** | `30.0 / 55.0 / 81.1 ms` | `33.0 / 128.6 / 220.0 ms` | **`29.0 / 105.2 / 167.1 ms` (max `228.0 ms`)** |
| Client `readyHttp` p50 / p95 | — | — | **`111 ms / 319 ms`** |
| `riderObservedReadyToOffer` p50 / p95 | — | — | **`846 ms / 1,446 ms`** |
| `readyToAssignment` p50 / p95 | — | — | **`982 ms / 1,762 ms`** |
| Batches (`COMPLETED / ACTIVE`) | `121 / 0` | `123 / 0` | **`129 / 0`** |
| Unexpected / Server / Network Errors | `0` | `0` | **`0 / 0 / 0`** (`2` expected `409 BATCH_INCOMPATIBLE`) |
| Global SQL Invariants (5 checks) | `0/0/0/0/0` | `0/0/0/0/0` | **`0 / 0 / 0 / 0 / 0`** |

Zero dispatch, capacity, batching, or latency regressions were introduced by Phase 7.
