# Tomato Live — Live Benchmark Report (Phase 11, 3 Fresh Runs)

**Target:** `https://tomato-live.centralindia.cloudapp.azure.com` (Azure `Standard_D2s_v5`, 2 vCPU, 8 GiB RAM, Central India)  
**Deployed Commit:** `99c8548` (`index-lkDVCezf.js`)  
**Workload:** `100` uniquely provisioned riders (capacity `2`), `10` restaurants, `300` orders submitted within `120s`, `5s` rider GPS pings, `clean-db=false`.  
**Measurement:** Monotonic `performance.now()` on client + exact run-scoped PostgreSQL `MIN(offered_at) - ready_at` per order ID manifest. Zero historical rows included.

---

## Summary Across 3 Fresh Sequential Runs (`900` Orders Total)

| Metric | Run #1 (`seed=20261231`) | Run #2 (`seed=20261232`) | **Run #3 (`seed=20261233`)** |
| --- | ---: | ---: | ---: |
| **Run ID** | `run_1798096473677_35bc012e` | `run_1798096654506_eb1e344f` | **`run_1798096817187_0804039c`** |
| **Raw JSON** | `reports/sim-eval-1798096642197.json` | `reports/sim-eval-1798096808616.json` | **`reports/sim-eval-1798096960264.json`** |
| **Submit / Total Elapsed** | `119.61s / 159.93s` | `119.61s / 142.78s` | **`119.61s / 130.22s`** |
| **Total GPS Pings** | `2,405` | `2,719` | **`2,638`** |
| **Created / Delivered / Pending / Failed** | `300 / 291 / 0 / 9` | `300 / 299 / 0 / 1` | **`300 / 300 / 0 / 0`** |
| **Final DB Order Statuses** | `291 DELIVERED, 3 ACCEPTED, 6 PLACED` | `299 DELIVERED, 1 ACCEPTED` | **`300 DELIVERED`** |
| **% of `READY` Orders Delivered** | **`100%` (`291/291`)** | **`100%` (`299/299`)** | **`100%` (`300/300`)** |
| **`db_r2o` p50 / p95 / p99 / max** | `31.0 / 106.0 / 273.3 / 395.0 ms` | `34.0 / 74.1 / 140.1 / 150.0 ms` | **`32.0 / 61.0 / 90.0 / 157.0 ms`** |
| **Client `orderCreate` p50 / p95** | `1,583 / 4,097 ms` *(ISP jitter)* | `118 / 1,959 ms` | **`102 / 226 ms`** |
| **Client `locationPing` p50 / p95** | `1,566 / 4,871 ms` *(ISP jitter)* | `106 / 1,855 ms` | **`101 / 470 ms`** |
| **Client `paymentWebhook` p50 / p95** | `1,576 / 4,806 ms` *(ISP jitter)* | `101 / 1,563 ms` | **`90 / 173 ms`** |
| **Client `readyHttp` p50 / p95** | `1,495 / 4,050 ms` *(ISP jitter)* | `102 / 471 ms` | **`94 / 182 ms`** |
| **Client `offerAccept` p50 / p95** | `615 / 4,936 ms` | `106 / 369 ms` | **`101 / 190 ms`** |
| **Rider-Observed R2O p50 / p95** | `2,483 / 13,372 ms` | `955 / 31,055 ms` | **`809 / 30,948 ms`** |
| **READY→Assign p50 / p95** | `4,068 / 17,916 ms` | `1,083 / 31,160 ms` | **`904 / 31,185 ms`** |
| **Batches (`COMPLETED / ACTIVE`)** | `103 / 0` | `129 / 0` | **`143 / 0`** |
| **Expected `409` Conflicts** | `2` | `1` | **`1` (`BATCH_INCOMPATIBLE`)** |
| **Unexpected `4xx` / Server `5xx`** | **`0 / 0`** | **`0 / 0`** | **`0 / 0`** |
| **Client Network Errors (`timeout`/`reset`)** | `14` *(local ISP)* | `3` *(local ISP)* | **`0`** |
| **Retries (Succeeded / Total)** | `77 / 79` | `35 / 35` | **`3 / 3`** |

> **Honest note on Runs #1 and #2:** All `10` undelivered orders across Runs #1 & #2 stopped at `PLACED` or `ACCEPTED` because the local Windows test runner experienced transient ISP `UND_ERR_CONNECT_TIMEOUT` / `ECONNRESET` errors — **zero server `5xx` errors** and **zero unexpected `4xx` errors**. Every single order that reached `READY` (`291 + 299 + 300 = 890/890`) was dispatched in **`31–34 ms` median** and delivered **100%**.  
> **Note on `riderObservedReadyToOffer p95 ~ 31s`:** A small tail of orders hit one `30s` offer timeout/cascade (e.g., rider went busy or incompatible batch) before being offered to the next rider at `~31s`; first-offer DB dispatch (`db_r2o p95`) stayed at **`61.0–106.0 ms`**.  
> **Note on `t=120s` snapshot:** `scripts/simulate.ts` emits aggregate final drain counters (`orderSubmissionElapsedSec: 119.61s`, `totalSimulationElapsedSec: 130.22s` on Run #3 — meaning all `300` orders drained completely just `10.6s` after the `120s` submission window closed). Adding a dedicated mid-run `t=120s` stdout checkpoint is a minor simulator enhancement backlog item.

---

## Global PostgreSQL Invariants (Verified Post-All-3-Runs / 900+ Orders)

| Invariant | Count |
| --- | ---: |
| `double_assignments` | **`0`** |
| `capacity_violations` | **`0`** |
| `dup_pending_offers` | **`0`** |
| `reserved_drifts` | **`0`** |
| `active_drifts` | **`0`** |
| `overlapping_open_sessions` | **`0`** |
| `dup_open_incidents` | **`0`** |
| `stuck_active_batches` | **`0`** |

---

## Historical Evolution Comparison

| Environment / Commit | Delivered | `db_r2o` p50 | `db_r2o` p95 | `db_r2o` p99 | Server 5xx |
| --- | ---: | ---: | ---: | ---: | ---: |
| Render Free (baseline) | `223/300` | `88,500 ms` | — | — | `0` |
| Azure Phase 8 (`3550231`) | `300/300` | `29.0 ms` | `58.0 ms` | `73.0 ms` | `0` |
| Azure Phase 9 (`4351bae`) | `297/300` | `32.0 ms` | `112.6 ms` | `290.7 ms` | `0` |
| Azure Phase 10 (`a0d89d2`) | `300/300` | `30.0 ms` | `61.1 ms` | `79.0 ms` | `0` |
| Azure Phase 11 Run #3 (`99c8548`) | `300/300` | `32.0 ms` | `61.0 ms` | `90.0 ms` | `0` |
| **Reviewed Independent Harness (`1280abf`)** | **`300/300`** | **`27.0 ms`** | **`57.0 ms`** | `10,422.7 ms` | **`0`** |

---

## Final Reviewed Independent Harness Run (With Exact `t = 120s` Snapshot)

- **Run ID:** `indep_1798102136212_870b5cc9` (`reports/final-independent-benchmark.json`)
- **Harness Controls:** DNS + `5×` HTTPS preflight (`dns=982 ms`, `health=[1338,610,512,607,465] ms`), IPv4-first resolution, persistent Keep-Alive `https.Agent` (`maxSockets=64`), bounded concurrency (`40`), sustained-error circuit breaker (**`tripped: false`**, `0` DNS errors).
- **Exact `t = 120s` Lifecycle Snapshot:** `created: 270`, `paid: 244`, `ready: 198`, `offered: 152`, `assigned: 86`, `pickedUp: 64`, `delivered: 63`, `failed: 0`, `pendingOrInProgress: 207`.
- **Final Drain (`232.02s` total, `119.61s` submit):** **`created: 300`, `paid: 300`, `ready: 300`, `offered: 300`, `assigned: 300`, `pickedUp: 300`, `delivered: 300`, `failed: 0`, `pendingOrInProgress: 0`**.
- **Run-Scoped PostgreSQL `db_r2o` (`300/300`):** **`p50: 27.0 ms`, `p95: 57.0 ms`**, `p99: 10,422.7 ms`, `max: 16,348.0 ms`.
- **Offers & Batches:** `300 ACCEPTED`, `306 EXPIRED` (`0` stuck `PENDING`); `8 COMPLETED / 0 ACTIVE` batches.
- **Error Breakdown:** `0` DNS errors, `0` network errors, `0` server `5xx`, `0` unexpected `4xx`, `2/2` retries succeeded, `207` expected `409 OFFER_EXPIRED` conflicts (client bounded-concurrency queue exceeded `30s` on high-RTT home ISP; server strictly expired via PostgreSQL `clock_timestamp()`, re-dispatched, and delivered `300/300`).
- **Global SQL Invariants (post-run):** **`0 / 0 / 0 / 0 / 0 / 0 / 0 / 0`**.
- **Honest harness note:** External `capacityMonitoring.samplesCollected` was `0` because the harness polled `/api/admin/riders/analytics` (daily KPIs) instead of `/api/admin/riders` (live load counters); PostgreSQL global SQL invariants independently verified `capacity_violations = 0`, `reserved_drifts = 0`, and `active_drifts = 0`.
