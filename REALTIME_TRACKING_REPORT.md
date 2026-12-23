# Tomato Live — Realtime Tracking & ETA Report

## Architecture
- **Protocol:** Authenticated Server-Sent Events (`GET /api/orders/:id/track`) using `Authorization: Bearer <jwt>` or single-use Valkey `GETDEL` ticket (`POST /api/orders/:id/track-ticket`).
- **Reverse Proxy:** Caddy (`deploy/azure/Caddyfile`) configured with `flush_interval -1` and unlimited streaming timeouts so frames arrive unbuffered over HTTPS.
- **Pub/Sub & Snapshot Recovery:** `src/modules/tracking/sseHub.ts` subscribes to Valkey channels, buffers events during initial snapshot read, triggers snapshot resync *after* `sub.subscribe()` resolves on reconnect (`5c84b96`), and closes cleanly on JWT `exp` (`auth_expired`).
- **Frontend Reconnect Fix (`5c84b96`):** `frontend/src/lib/sse.ts` resets `lastSeenId` per connection and never skips `event === 'snapshot'`, fixing the dropped `id: 1` snapshot bug on reconnect.
- **Batch Privacy Protection (`5c84b96`):** `buildTrackingSnapshot(orderId, viewerRole)` strips other customers' `order_id` and dropoff coordinates for `customer`/`restaurant` viewers, exposing only `other_stops_ahead`. Riders/admins still see all stops.
- **Dynamic Multi-Stop ETA (`5c84b96`):** `calculateEta()` chains road legs (`haversineKm * ETA_ROAD_FACTOR`) and service buffers through active batch stops ahead of the target dropoff.

## Live Verification Evidence
- **Lifecycle Event Sequence (Public HTTPS):** `["snapshot","location","eta","status","location","eta","status","done"]` — ETA updated dynamically **`652 s → 163 s`** as rider moved.
- **Batched Privacy Probe (Nagpur):** Customer B received `leakedOrderA=false`, `ownStops=2`, `other_stops_ahead=2`; Rider received all `4` stops.
- **High-Concurrency SSE Fan-Out (`scripts/external-eval.mjs --sse-count=50`):**
  - **`50 / 50`** simultaneous customer SSE subscriptions succeeded over live Azure HTTPS.
  - Snapshot delivery latency: **`p50: 872 ms` · `p95: 949 ms` · `max: 971 ms`**.
  - **100% order-specific isolation** (`data.order_id === expectedOrderId` for every stream).
- **Load Benchmark Streams:** `10/10` streams (`124` events in `100r/300o`, `122` events in `G2`).
- **Reliability Tests (`tests/integration/phase5-reliability.test.ts`):** Valkey Pub/Sub hard disconnect + reconnect snapshot resync, mid-stream JWT expiration emitting `auth_expired`, and dual-subscriber isolation all pass locally.
- **Admin Stream Reconnect:** Headless Chrome offline/online toggle (`3 s` drop) recovered `Live Updates` automatically.

## Known Limits
- Highest tested concurrent SSE fan-out on Azure VM: **`50`** simultaneous streams (do not claim higher without re-testing).
- ETA uses Haversine × road factor (`1.25`) at `20 km/h` rather than live traffic routing.
