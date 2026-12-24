# Tomato Live — Final Pre-Submission Stabilization Report

**Target Service:** `https://tomato-live.centralindia.cloudapp.azure.com`
**Baseline Commit (Before):** `bd2dc0a` (`bd2dc0a0366700c8f305cdb994c0f5a073a10bc0`)
**Deployed Stabilization Revision:** `c1857a6` (`c1857a6a1aec1e61ee8752d77d5eda76eefec4e7`)
**Report Date:** `2026-12-24`

---

## 1. Confirmed Root Causes

1. **Bodyless POST `415 Unsupported Media Type` (`aiohttp` / Empty Body Clients):**
   - Python `aiohttp.ClientSession.post(url, headers=...)` with no payload sends `Content-Type: application/octet-stream` and `Content-Length: 0`.
   - Fastify 5 registers only a strict JSON parser globally (`application/json`), which also rejects zero-length JSON bodies (`""`), while rejecting any `application/octet-stream` request with `415`. This broke bodyless action calls (`/accept`, `/decline`, `/track-ticket`, `/demo-admin`, `/notifications/*`, etc.).
2. **Out-of-Order / Stale GPS Coordinate Overwrites:**
   - `riderLocationBodySchema` accepted optional `client_timestamp_ms`, but `recordRiderLocation` and `RECORD_PING_LUA` ignored it when calling `GEOADD`, `ZADD riders:heartbeat`, `HSET riders:meta`, and Redis Pub/Sub events. A delayed packet with a 2-minute-old `client_timestamp_ms` overwrote newer rider coordinates and refreshed heartbeat scores.
3. **OpenAPI 3.1 Contract & Swagger Documentation Gaps:**
   - `POST /api/orders` read `Idempotency-Key` imperatively at runtime (preserving `400 MISSING_IDEMPOTENCY_KEY`) without declaring it in OpenAPI `parameters`.
   - `createOrderRequestSchema` marked `items`, `total`, and `delivery` fields individually optional without expressing `items OR total` runtime semantics, examples, or `delivery.lat`/`delivery.lng` rules.
   - `GET /api/orders/:id/track` omitted `text/event-stream` media-type definition and reconnect snapshot documentation, and `/openapi.json` lacked registered shared error schemas/responses (`400, 401, 403, 404, 409, 415, 422, 429`) and accepted content types for bodyless POST routes.
4. **GPS Freshness Semantic Divergence (`30s` Stale vs `60s` Offline):**
   - `getRiderHeartbeatStatus` already classified `ONLINE` (`<=30s`), `STALE` (`31..60s`), and `OFFLINE` (`>60s`), while `tracking/service.ts` and `support/tools.ts` derived `is_stale` as `!hb.isOnline` (reporting `is_stale: false` between 31s and 60s), and `groundingGuard.ts` claimed a "fresh location update" whenever `is_online` was `true`.
   - Additionally, `tracking/routes.ts` tracked `lastOfflineNotified = snap.rider_location.is_stale`, which required correction to `!snap.rider_location.is_online` so setting `is_stale: true` at 31s would never prematurely suppress or trigger `rider_offline` before 60s.
5. **Schema Validation Running Before Auth (`422` vs `401`) & Unordered Admin Riders Query:**
   - Route auth hooks (`authenticateRequest` / `requireRoles`) ran in Fastify `preHandler` (post-schema validation), leaking `422 VALIDATION_ERROR` (e.g., invalid UUID on `GET /api/orders/not-a-uuid`) to unauthenticated callers before `401`.
   - `GET /api/admin/riders` queried without `ORDER BY last_seen_at DESC NULLS LAST` (and `GET /api/demo-admin/riders` omitted `NULLS LAST`), letting inactive riders push active riders off limited pages.

---

## 2. Minimal Code Changes Implemented

| Area | Files Modified / Added | Summary |
| --- | --- | --- |
| Bodyless POST Compatibility | `src/infra/bodylessPost.ts`, `src/app.ts`, `src/modules/dispatch/routes.ts`, `src/modules/tracking/routes.ts`, `src/modules/eval/routes.ts`, `src/modules/admin/demoAdminRoutes.ts`, `src/modules/admin/demoRoutes.ts`, `src/modules/admin/routes.ts`, `src/modules/incidents/routes.ts` | Added encapsulated `registerEmptyBodyParsers()` only inside child scopes for bodyless/optional-body POST endpoints: accepts omitted body, `application/json` (`{}` or empty), and 0-byte `application/octet-stream`; rejects non-empty `octet-stream` with `415 UNSUPPORTED_MEDIA_TYPE`. JSON-required endpoints (`/api/orders`, `/location`, `/support/ask`, etc.) and raw-body HMAC webhook parsing (`/api/payments/webhook`) remain untouched and strict. Normalized Fastify `415` error code to `UNSUPPORTED_MEDIA_TYPE`. |
| Atomic GPS Anti-Stale Protection | `src/modules/locations/geoScripts.ts`, `src/modules/locations/schemas.ts`, `src/modules/locations/service.ts` | Updated `RECORD_PING_LUA` to atomically validate `client_timestamp_ms` against Valkey `TIME`: rejects future skew (`> nowMs + 60s`) with `422 INVALID_CLIENT_TIMESTAMP`; ignores delayed packets (`< nowMs - 60s`, `EXPIRED_CLIENT_TIMESTAMP`), exact duplicates (`DUPLICATE_TIMESTAMP`), and out-of-order timestamps (`OUT_OF_ORDER`) while allowing safe NTP/clock reset after genuine `>60s` offline lapse; prevents ignored packets from touching `GEOADD`, `riders:heartbeat`, DB flush, reconnect wake-up, or order SSE events. |
| Unified GPS Freshness | `src/modules/locations/service.ts`, `src/modules/tracking/service.ts`, `src/modules/tracking/routes.ts`, `src/modules/support/tools.ts`, `src/modules/support/delayClassifier.ts`, `src/modules/support/groundingGuard.ts`, `src/modules/dispatch/routes.ts`, `src/modules/admin/routes.ts`, `src/modules/admin/demoAdminRoutes.ts` | Added `classifyRiderFreshness()` distinguishing `ONLINE` (`<=30s`, `is_online=true, is_stale=false`), `STALE` (`31..60s`, `is_online=true, is_stale=true`), and `OFFLINE` (`>60s`, `is_online=false, is_stale=true`) consistently across summary, tracking, admin, AI tools, grounding text, and delay classification. Fixed `lastOfflineNotified = !snap.rider_location.is_online`. Preserved mandatory 60s offline threshold and Haversine ETA behavior. |
| OpenAPI 3.1 Contract | `src/infra/openapi.ts`, `src/app.ts`, `src/modules/orders/routes.ts`, `src/modules/orders/schemas.ts`, `src/modules/tracking/routes.ts` | Added `enhanceOpenApiDocument()` via `@fastify/swagger` `transformObject`: documents required `Idempotency-Key` header, `items OR total`, `delivery` requirements, and examples on `POST /api/orders`; registers `ErrorResponse` and shared `400/401/403/404/409/415/422/429` responses; documents `text/event-stream`, event types, ticket auth, and snapshot-on-reconnect on SSE endpoints; documents bodyless accepted content types and historical `assigned_rider_id` retention on cancelled orders. |
| Auth Order & SSE Client Hydration | Protected route modules (`onRequest`), `src/modules/tracking/routes.ts`, `src/modules/incidents/routes.ts`, `frontend/src/hooks/useOpsStream.ts`, `frontend/src/types/api.ts` | Moved route auth checks from `preHandler` to `onRequest` so unauthenticated calls return `401` before `422` parameter validation. Triggered immediate full ops snapshot refresh on SSE reconnect in `useOpsStream.ts`. Ordered `/api/admin/riders` and `/api/demo-admin/riders` by `last_seen_at DESC NULLS LAST`. |
| Regression Tests | `tests/unit/stabilization-unit.test.ts`, `tests/integration/phase11-stabilization-regressions.test.ts`, `tests/integration/phase1.test.ts`, `tests/integration/phase8-dispatch-intelligence.test.ts` | Added unit + multi-client (`aiohttp`, `requests`, `curl`, `fetch`) HTTP + Valkey/Postgres regressions; cleaned synthetic raw-SQL constraint rows in `phase1.test.ts` and aligned `phase8` ancient timestamp assertion with `EXPIRED_CLIENT_TIMESTAMP`. |

---

## 3. Live Before / After HTTP Evidence (`tomato-live.centralindia.cloudapp.azure.com`)

| Check | Before (`bd2dc0a`) | After (`c1857a6`) |
| --- | --- | --- |
| Python `aiohttp` bodyless POST `/api/orders/:id/track-ticket` (`Content-Type: application/octet-stream`, `Content-Length: 0`) | `415` `{"error":{"code":"REQUEST_ERROR","message":"Unsupported Media Type",...}}` | `200` `{"ticket":"...","expires_in_seconds":20}` |
| Python `aiohttp` bodyless POST `/api/riders/:id/offers/:offerId/accept` (`Content-Type: application/octet-stream`, `Content-Length: 0`) | `415` `Unsupported Media Type` (failed on all `aiohttp` offers) | `200` `{"offer_id":"...","order_id":"...","dispatch_status":"ASSIGNED",...}` |
| Non-empty `application/octet-stream` on `/accept` and 0-byte `application/octet-stream` on strict `POST /api/orders` | — | Both rejected `415 UNSUPPORTED_MEDIA_TYPE` |
| Out-of-order GPS ping (`client_timestamp_ms` 2 min older after recent ping) | `200` accepted; `/summary` overwritten to `(28.699, 77.299)` | `200` `{"accepted":false,"ignored_reason":"EXPIRED_CLIENT_TIMESTAMP",...}`; `/summary` stayed at newer `(27.1772, 78.0086)` |
| Duplicate `client_timestamp_ms` / Future `client_timestamp_ms` (`+120s`) | Duplicate accepted; future poisoned/accepted | Duplicate `200` (`accepted:false, ignored_reason:"DUPLICATE_TIMESTAMP"`); Future `422 INVALID_CLIENT_TIMESTAMP` |
| Unauthenticated `GET /api/orders/not-a-uuid` | `422 VALIDATION_ERROR` (`"Invalid UUID"`) | `401 MISSING_TOKEN` |
| OpenAPI `/openapi.json` & `/docs/json` | Missing `Idempotency-Key` header parameter; empty `content: {}` on `/track` 200; no `400..429` component responses | `Idempotency-Key` header `required: true`; `text/event-stream` on `/track` `200`; `400,401,403,404,409,415,422,429` in `components.responses` |
| SSE reconnect with `Last-Event-ID` after `DELIVERED` | Snapshot emitted | `200` `text/event-stream`, immediate `event: snapshot` with `"status":"DELIVERED"` + `event: done` |

---

## 4. Exact Verification & Regression Test Counts

All local checks passed cleanly with zero failures and zero skipped tests on the final stabilization commit `c1857a6`:

- **Typecheck & Build:**
  - `pnpm typecheck` (`tsc --noEmit -p tsconfig.json`): **Passed** (exit `0`)
  - `pnpm build` (`tsc -p tsconfig.json`): **Passed** (exit `0`)
  - `cd frontend && pnpm typecheck && pnpm build`: **Passed** (`index-vKLC1L62.js` built cleanly)
- **Full Automated Test Suite (`vitest run`):** **24 test files passed (24), 97 tests passed (97), 0 failed, 0 skipped**
  - **Unit tests (10 files, 42 tests):** `auth.test.ts` (5), `zero-trust-regressions.test.ts` (4), `batching.test.ts` (4), `eta.test.ts` (3), `delayClassifier.test.ts` (5), `stateMachine.test.ts` (5), `signature.test.ts` (4), `money.test.ts` (4), `groundingGuard.test.ts` (3), `stabilization-unit.test.ts` (5).
  - **Contract tests (1 file, 6 tests):** `tests/contract/api.test.ts` (6).
  - **Integration tests against real PostgreSQL + Valkey + worker (13 files, 49 tests):** `phase1.test.ts` (9), `phase2.test.ts` (9), `phase3-payments.test.ts` (4), `phase3-tracking-e2e.test.ts` (1), `phase4.test.ts` (6), `phase5-reliability.test.ts` (3), `phase7-rider.test.ts` (1), `phase8-dispatch-intelligence.test.ts` (2), `phase9-analytics.test.ts` (2), `phase10-incidents.test.ts` (1), `phase11-stabilization-regressions.test.ts` (2 — includes real Python `aiohttp`, Python `requests`, `curl.exe`, and Node `fetch` bodyless POST clients + atomic GPS + unified freshness + SSE reconnect), `nearest-rider-dispatch.test.ts` (8), `demo-admin.test.ts` (1).

---

## 5. Official-Scale Live Azure Validation

### A. 100-Rider / 300-Order / 120-Second Concurrent Simulation (`scripts/simulate.ts`)

Executed against live HTTPS `https://tomato-live.centralindia.cloudapp.azure.com` (`runId`: `run_1798134505302_765e179a`, `seed`: `42`, `riderCapacity`: `2`, `pingIntervalSec`: `5`, `deliverySimSec`: `8`, `--clean-db=false`):

- **Setup Phase:** `100` riders, `10` restaurants, and `300` customers provisioned cleanly via `POST /api/eval/actors` (`0` setup failures).
- **Exact 30s / 60s / 90s / 120s Milestone Counters (from live `/api/demo-admin/snapshot`, baseline `DELIVERED = 5106`):**
  - `t = 0s`: `DELIVERED: 5106 (+0)`, `ridersOnline: 0`
  - `t = 30s`: `DELIVERED: 5120 (+14)`, `PICKED_UP: 16`, `activeAssignments: 25`, `pendingOffers: 2`, `ridersOnline: 100`, all `5` invariants `0`
  - `t = 60s`: `DELIVERED: 5196 (+90)`, `PICKED_UP: 15`, `activeAssignments: 23`, `pendingOffers: 3`, `ridersOnline: 100`, all `5` invariants `0`
  - `t = 90s`: `DELIVERED: 5269 (+163)`, `PICKED_UP: 18`, `activeAssignments: 26`, `pendingOffers: 2`, `ridersOnline: 100`, all `5` invariants `0`
  - `t = 120s`: `DELIVERED: 5346 (+240)`, `PICKED_UP: 16`, `activeAssignments: 25`, `pendingOffers: 1`, `ridersOnline: 100`, all `5` invariants `0`
  - `Post-drain (129.71s total)`: `DELIVERED: 5406 (+300)`, `activeAssignments: 3` (pre-existing background orders), `pendingOffers: 0`, all `5` invariants `0`
- **Final Simulator Outcomes & Latency:**
  - Orders created, paid (HMAC-signed), accepted, marked ready, assigned, picked up, and delivered: **`300 / 300`** (`ordersPendingOrInProgress: 0`, `ordersFailed: 0`).
  - GPS telemetry cadence: **`2,634` pings** over `129.71s` (`20.31 req/s` across `100` riders = `~4.92s` per-rider cadence).
  - HTTP errors: **`0` `415` errors**, `0` unexpected `4xx`, `0` `5xx`, `0` network errors, `0` retries (`2` expected `409 BATCH_INCOMPATIBLE` conflicts cleanly re-dispatched and delivered).
  - Sample SSE tracking streams connected during load: `10` streams, `124` live events received.
  - Client latencies (`performance.now()`): Order create p50 `101ms` / p95 `332ms`; Location ping p50 `93ms` / p95 `322ms`; Offer accept p50 `103ms` / p95 `235ms`; Ready-to-offer p50 `781ms` / p95 `1310ms`; Ready-to-assign p50 `888ms` / p95 `1485ms`; Full delivery p50 `9597ms` / p95 `10606ms`.

### B. Dedicated Python `aiohttp` Concurrent Offer-Acceptance Verification

- `10` test riders / `10` paid READY orders accepted with genuine `aiohttp.ClientSession.post()` (`Content-Type: application/octet-stream`, `Content-Length: 0`): **`10 / 10` HTTP `200`**, **`0` `415` errors**.

### C. Direct Live Azure PostgreSQL Invariant Verification (`tomato-postgres`)

Executed directly on `tomato-postgres` (`5,932` orders, `2,765` riders) after all benchmarks and tests completed:

- `double_assignments`: **`0`**
- `capacity_violations`: **`0`**
- `duplicate_pending_offers`: **`0`**
- `reserved_counter_drifts`: **`0`**
- `active_counter_drifts`: **`0`**

---

## 6. Deployment State & Commit

- **Deployed Azure Commit:** `c1857a6a1aec1e61ee8752d77d5eda76eefec4e7` (`c1857a6`)
- **Live Azure Containers:** `tomato-api` (healthy), `tomato-worker` (Up), `tomato-caddy` (Up, serving updated Vite bundle `index-vKLC1L62.js`), `tomato-postgres` (healthy), `tomato-valkey` (healthy).
- **Live Health/Ready:** `GET /health` -> `200 ok`; `GET /ready` -> `200 {"status":"ready","checks":{"postgres":true,"valkey":true,"worker":true}}`.

---

## 7. Remaining Honest Limitations

1. **ETA Calculation Method:** Intentionally uses Haversine straight-line distance multiplied by configurable road factor (`ETA_ROAD_FACTOR = 1.4`) at constant nominal speed (`ETA_SPEED_KMH = 22`) plus dropoff buffer rather than live road-network OSRM or traffic telemetry. Reported consistently as `method: "haversine_road_factor"` with disclaimer.
2. **SSE Reconnect Semantics:** Reconnecting to `GET /api/orders/:id/track` (or `/api/notifications/stream` / `/api/admin/ops/stream`) immediately delivers an authoritative `snapshot` event hydrated from PostgreSQL + Valkey rather than replaying missed intermediate deltas from a durable event log.
3. **Notification Stream Caddy Timeouts:** `deploy/azure/Caddyfile` configures zero-timeout SSE streaming on `/api/orders/*/track` and `/api/admin/ops/stream`; `/api/notifications/stream` inherits the default 60s backend upstream timeouts (mitigated cleanly by client snapshot-on-reconnect).
4. **Historical `assigned_rider_id` Retention:** Cancelled orders intentionally retain any prior `assigned_rider_id` for operational audit history while setting `dispatch_status = 'CANCELLED'`, releasing `riders.active_count` / `riders.reserved_count`, and returning `rider_location: null` / `eta_status: 'TERMINAL'` on tracking and support APIs.
5. **Pre-existing Demo/Eval Rows in Azure DB:** Evaluation runs intentionally used `--clean-db=false` on the live Azure instance (`5,932` cumulative historical orders including benchmark/eval records); global invariants remained `0/0/0/0/0` across all rows.
