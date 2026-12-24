# Tomato Live — Realtime Tracking & ETA Report (Phase 11)

**Target:** `https://tomato-live.centralindia.cloudapp.azure.com` (`99c8548`)

## Live SSE Concurrency Test

| Test | Result | Latency | Status |
| --- | --- | --- | --- |
| **50 concurrent SSE customer tracking streams** | **`50/50` received live snapshot** (`0` failures) | `p50: 575 ms`, `p95: 650 ms`, `max: 679 ms` | **PASS** |
| Unauthenticated SSE stream | Rejected `401` | — | **PASS** |
| Cross-customer SSE stream | Rejected `403` | — | **PASS** |
| Batched order peer privacy | Customer SSE redacts other customer's order ID & dropoff GPS (`other_stops_ahead` count only) | — | **PASS** |
| External evaluator `20×` concurrent SSE | `20/20 ok` | `p50: 372 ms`, `p95: 412 ms`, `max: 412 ms` | **PASS** |
| Simulator sample SSE during `300`-order burst (Run #3) | `10/10` connected, `126` events received | — | **PASS** |

## ETA Model & Documented Limitations

- **Formula (`src/modules/tracking/eta.ts`):** Haversine distance × `ETA_ROAD_FACTOR` (`1.25`) ÷ `ETA_SPEED_KMH` (`20 km/h`) + pickup (`180s`) and dropoff (`60s`) buffers.
- **Batched deliveries:** Chains intermediate active route stops ahead of target dropoff so ETA accounts for multi-stop travel.
- **Limitations:** No external live traffic/turn-by-turn routing API; `/api/notifications/stream` currently uses Caddy's default `60s` read/write timeout (`BUG-027`, whereas `/api/orders/*/track` and `/api/admin/ops/stream` explicitly set `read_timeout 0 / write_timeout 0`).
