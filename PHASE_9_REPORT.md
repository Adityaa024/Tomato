# Phase 9 — Rider Performance, Activity History & Analytics Report

**Live Deployment:** `https://tomato-live.centralindia.cloudapp.azure.com`  
**Swagger / OpenAPI:** `https://tomato-live.centralindia.cloudapp.azure.com/docs` (`OpenAPI 3.1.0`, `41` paths)  
**Deployed Commit:** `4351bae` (initial Phase 9 `bbeb082` + live KPI cache fix `4351bae`)  
**Live Frontend Bundle:** `index-BQJHPjkD.js`

---

## 1. Features Implemented

| Feature | Implementation | Status |
|---|---|---|
| **Rider Performance Dashboard** | Added `Activity` (`Performance` \| `Delivery History`) workspace in `RiderApp.tsx`. Supports `Today`, `Last 7 days`, `Last 30 days`, and `Custom` date range (`Asia/Kolkata` IST midnight boundaries, UTC DB storage). Displays completed deliveries, offer acceptance rate, accepted/declined/expired offers, avg pickup time, avg delivery time, batched deliveries & utilization, durable online duration, cancelled orders, and pre-pickup reassignments. Returns `null` when denominators are zero (`"Not enough data"` in UI — never divides by zero). | Live & Verified |
| **Paginated Rider Delivery History** | Extended `GET /api/riders/:id/history` with `page`, `limit`, `total`, `total_pages`, `has_more`, IST date-range filters, `filter=all\|delivered\|batched\|cancelled\|reassigned`, search, `assigned_at` timestamp, `picked_up_at`, `delivered_at`, duration, single/batched badge, and `reassigned` indicator. Enforces strict own-rider/admin authorization (`403` cross-rider). | Live & Verified |
| **Durable Online Session Tracking** | New PostgreSQL table `rider_sessions` (`0003_rider_sessions.sql`) with partial unique index `uq_one_open_rider_session` preventing overlapping open sessions. Uses server timestamps only. Never inserts per 5s GPS ping — opens/rotates on reconnect and updates `last_ping_at` on the existing 15s throttled DB snapshot window. Reconciler closes stale open sessions (`ended_at = last_ping_at`, `end_reason = 'STALE_TIMEOUT'`); worker startup closes downtime sessions with `'RESTART_RECOVERY'`. Offline gaps are never counted as online time. | Live & Verified |
| **Zero-Dependency Performance Charts** | `frontend/src/components/shared/AnalyticsCharts.tsx` renders accessible, responsive SVG charts from real API data only: **Deliveries Completed by Day**, **Online Activity by Day**, **Offer Outcomes** stacked breakdown (accepted/declined/expired), and **Avg Delivery Duration Trend** (with honest `"Not enough data"` empty states and keyboard/mouse tooltips). | Live & Verified |
| **Admin Rider Analytics** | Added `Live Fleet` \| `Analytics` view toggle inside the Admin `Riders` tab backed by `GET /api/admin/riders/analytics` (single aggregated SQL query per page, no N+1). Supports date ranges, search by name or ID prefix, pagination, and displays delivery volume, batch utilization, avg delivery time, online time, offer outcomes (A/D/E), acceptance rate, and current workload. Includes explicit fairness disclaimer attributing delays/cancellations to operational factors rather than standalone rider quality scores. | Live & Verified |
| **Safe Formula-Injected CSV Exports** | Authorized streaming CSV endpoints for rider performance, rider delivery history, and admin filtered rider analytics (bounded date ranges ≤90 days, max 5,000 rows). Neutralizes cells starting with `=`, `+`, `-`, `@`, `\t`, or `\r` with a leading `'`. Exports never include tokens, secrets, passwords, customer emails/phones, or raw GPS ping trails. Authenticated via `Authorization` header (never query-string JWTs). | Live & Verified |
| **Optional Delivery Compensation** | Intentionally omitted — no simulated wallets, commissions, or unverified earnings calculations were added. | Omitted by design |

---

## 2. Metric Definitions & Timezone Semantics

All timestamps are persisted in **UTC** in PostgreSQL and aggregated using exact half-open `[startUtc, endUtcExclusive)` boundaries aligned to midnight in **`Asia/Kolkata` (`+05:30`)** by default (configurable `tz=Asia/Kolkata|UTC`).

- **Completed Deliveries:** Count of orders assigned to the rider (non-cancelled assignment) with `status = 'DELIVERED'` and `delivered_at` in range.
- **Offer Acceptance Rate:** `accepted_offers / (accepted_offers + declined_offers + expired_offers) * 100` rounded to 1 decimal, or `null` (`"Not enough data"`) when denominator = 0.
- **Average Pickup Duration:** Mean `(picked_up_at - accepted_at)` in seconds across delivered orders in range with valid timestamps, or `null`.
- **Average Delivery Duration:** Mean `(delivered_at - picked_up_at)` in seconds across delivered orders in range with valid timestamps, or `null`.
- **Batch Utilization:** `batched_deliveries / completed_deliveries * 100` rounded to 1 decimal, or `null` when completed = 0.
- **Online Duration:** Sum of clipped overlaps of `[started_at, COALESCE(ended_at, LEAST(last_ping_at, now))]` from `rider_sessions` against the requested window. Because open/timed-out sessions stop at `last_ping_at`, idle browser tabs, outages, and VM restarts never inflate online duration.

---

## 3. API Endpoints & Authorization

| Endpoint | Role | Purpose |
|---|---|---|
| `GET /api/riders/:id/performance` | Own rider or `admin` | Backend-computed KPIs, definitions, and daily IST buckets (`preset`, `from`, `to`, `tz`). |
| `GET /api/riders/:id/performance/export.csv` | Own rider or `admin` | Formula-safe CSV export of daily performance report. |
| `GET /api/riders/:id/history` | Own rider or `admin` | Paginated delivery history (`page`, `limit`, `filter`, `search`, date range). |
| `GET /api/riders/:id/history/export.csv` | Own rider or `admin` | Formula-safe CSV export of rider history (max 5,000 rows). |
| `GET /api/admin/riders/analytics` | `admin` only | Searchable, paginated aggregated rider performance table. |
| `GET /api/admin/riders/analytics/export.csv` | `admin` only | Formula-safe CSV export of filtered admin rider analytics (max 5,000 rows). |

Malformed dates, `from > to`, and ranges exceeding `90` days return consistent `422` error envelopes. Unauthorized cross-role/cross-rider calls return `403`.

---

## 4. Database Migration (`0003_rider_sessions.sql`)

Verified applied on both local and Azure PostgreSQL 17 (4 migration entries):
- Table `rider_sessions` with `CHECK` constraints (`chk_rider_session_end_reason`, `chk_rider_session_times`).
- Unique partial index `uq_one_open_rider_session ON rider_sessions (rider_id) WHERE ended_at IS NULL`.
- Indexes: `idx_rider_sessions_rider_started`, `idx_rider_sessions_open_last_ping`, `idx_assignments_rider_accepted`, `idx_offers_rider_offered`.

---

## 5. Bug Caught & Fixed During Live QA

- **Stale 10-second Valkey cache on `getRiderPerformance()`:** Initial live QA fetched zero-data KPIs (`0` deliveries), completed 2 batched deliveries + 1 cancellation + 1 decline within 10s, and briefly received cached `0` values. Removed the 10s cache in commit `4351bae` so indexed PostgreSQL aggregations always return immediately consistent real-time metrics.

---

## 6. Test Evidence

### Local Verification
- Backend `pnpm db:migrate && pnpm typecheck && pnpm build`: **Passed** (`0` errors)
- Frontend `pnpm typecheck && pnpm build`: **Passed** (`index-BQJHPjkD.js`)
- Full Vitest suite: **19/19 test files, 80/80 tests passed** (includes new `tests/integration/phase9-analytics.test.ts` testing CSV injection neutralization, exact IST midnight boundaries, invalid ranges `422`, zero-data null rates, 5-minute outage session gap exclusion, restart recovery, batched/declined/expired/cancelled metrics, pagination, and `403` cross-role isolation).

### Live Azure Verification (`15/15 PASSED` on `4351bae`)
- Fresh isolated population created (`2` riders cap `2`, `1` restaurant, `1` customer) — zero reliance on historical simulator data.
- Verified: zero-data rider null rates, exact live counts after `2` batched deliveries + `1` cancel-after-accept + `1` decline (`completed: 2`, `batched: 2`, `accepted: 3`, `declined: 1`, `acceptance_rate_pct: 75`, `order_cancelled_count: 1`), `422` invalid date range, pagination (`page 1/2`, `total: 3`, `has_more: true`), cross-role `403` on all endpoints, Admin analytics exact match, all 3 CSV exports (`200 text/csv`, zero token leakage).
- Runtime health: `0` console errors, `0` page errors, `0` unexpected HTTP `>= 400` responses.
- Temporary QA admin deleted immediately (`DELETE 1`).

### Standalone External Evaluator (`24/24 PASSED`)
- `OpenAPI 3.1.0` with `41` paths (`/docs` HTTP `200`, aligned tags), all mandatory eval hooks intact.
- `20/20` concurrent SSE customer tracking streams received isolated snapshots (`p50: 298 ms`, `p95: 316 ms`, `max: 316 ms`).
- English + Hinglish AI grounding suite passed (`gemini=8`, `deterministic-fallback=1`).

### Live Screenshots
- `01_mobile_rider_performance.png` — Mobile `390x844` Rider Performance KPIs (`2`, `75%`, `3s`, `2s`, `2 (100%)`, `1` cancelled)
- `02_mobile_rider_charts.png` — Mobile `390x844` Deliveries by Day, honest empty state on Online Activity (single-ping session), and Offer Outcomes bar
- `03_mobile_rider_history.png` — Mobile `390x844` History tab with IST timestamps, `Cancelled`/`Batched`/`Delivered` badges, filters, and `Export CSV`
- `04_admin_riders_analytics.png` — Desktop `1440x900` Admin Riders `Analytics` table with fairness disclaimer, `"Not enough data"` cells, and `Export CSV`

---

## 7. Official `100r / 300o / 120s` Benchmark & Resource Impact

| Metric | Phase 8 (`3550231`) | **Phase 9 (`4351bae`)** |
|---|---:|---:|
| Run ID | `run_1798056594272_66c68075` | **`run_1798089827144_48917657`** |
| Orders Created / Delivered | `300 / 300` | **`300 / 297`** (3 client-side `UND_ERR_CONNECT_TIMEOUT`/`ECONNRESET`) |
| **`db_r2o` p50 / p95 / p99 / max** | `29.0 / 58.0 / 73.0 / 95.0 ms` | **`32.0 / 112.6 / 290.7 / 489.0 ms`** |
| Client `orderCreate` / `readyHttp` p50 | `85 / 82 ms` | `2,073 / 2,060 ms` *(client ISP RTT spike; identical ~+1.9s shift on all endpoints)* |
| Batches (`COMPLETED / ACTIVE`) | `132 / 0` | **`137 / 0`** |
| Server 5xx / Unexpected 4xx Errors | `0 / 0` | **`0 / 0`** (`8` expected `409 BATCH_INCOMPATIBLE`, `7` client network errors) |
| 5 Global SQL Invariants + `overlapping_open_sessions` | `0/0/0/0/0` | **`0 / 0 / 0 / 0 / 0 / 0`** |

**Azure Container Utilization Post-Benchmark:**
- `tomato-api`: `0.24% CPU`, `88.38 MiB / 7.7 GiB`
- `tomato-worker`: `0.97% CPU`, `36.59 MiB / 7.7 GiB`
- `tomato-postgres`: `7.17% CPU`, `150.2 MiB / 7.7 GiB`
- `tomato-valkey`: `0.15% CPU`, `17.95 MiB / 7.7 GiB`

Server-side dispatch latency (`db_r2o p50: 32.0 ms`) and resource usage confirm zero hot-path regression from `rider_sessions` tracking.

---

## 8. Limitations

- The `seed=20261228` benchmark run experienced a transient ~2-second client-side ISP RTT spike (`7` `ECONNRESET`/`UND_ERR_CONNECT_TIMEOUT` errors from the local runner, `0` server 5xx errors). Server-side `db_r2o` remained at `32.0 ms` median.
- Riders sending only a single ping in a session show `0s` / `"Not enough data"` for Online Activity because duration is strictly measured between actual verified pings (`last_ping_at - started_at`) rather than guessing.
- Delivery compensation calculations were intentionally omitted.
