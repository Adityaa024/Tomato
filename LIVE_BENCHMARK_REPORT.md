# Tomato Live — Live Azure Benchmark Report (Commit `5c84b96`)

All benchmarks below ran exclusively against the **public HTTPS deployment** (`https://tomato-live.centralindia.cloudapp.azure.com`) using `scripts/simulate.ts` with isolated actors, monotonic client timers (`performance.now()`), and PostgreSQL timestamps scoped strictly to each run's exact order ID manifest.

## 1. Official Evaluation Stress Workload (`100` riders / `300` orders / `120 s`)
- **Report:** [`reports/sim-eval-1798043884426.json`](reports/sim-eval-1798043884426.json)
- **IDs Manifest:** [`reports/sim-run_1798043742526_4d915bf6-ids.json`](reports/sim-run_1798043742526_4d915bf6-ids.json)
- **Seed:** `20261223` · **Capacity:** `2` · **Ping interval:** `5 s` · **Offer poll:** `1,000 ms`

| Metric | Value |
| --- | ---: |
| Orders created / delivered | **`300 / 300` (`100.0%`)** |
| Pending / failed orders | **`0 / 0`** |
| Order submission elapsed | `119.6 s` (`2.51` orders/s) |
| Total drain elapsed | **`130.22 s`** (`10.62 s` post-submit) |
| Location pings (`19.35 / s`) | `2,520` |
| `orderCreate` (p50 / p95 / p99 / max) | `130 / 1,403 / 3,128 / 3,536 ms` |
| `locationPing` (p50 / p95 / p99 / max) | `105 / 1,525 / 3,135 / 3,608 ms` |
| `paymentWebhook` (p50 / p95 / p99 / max) | `109 / 793 / 1,507 / 3,534 ms` |
| `readyHttp` (p50 / p95 / p99 / max) | `113 / 518 / 1,694 / 2,221 ms` |
| `offerAccept` (p50 / p95 / p99 / max) | `105 / 378 / 845 / 2,370 ms` |
| **`dbReadyToFirstOffer` (exact 300 orders)** | **`p50: 33.0 ms` / `p95: 128.6 ms` / `p99: 220.0 ms` / `max: 284.0 ms`** |
| `riderObservedReadyToOffer` (p50 / p95) | **`916 / 1,496 ms`** |
| `readyToAssignment` (p50 / p95) | **`1,055 / 1,928 ms`** |
| SSE streams / events received | **`10 / 10`** / **`124` events** |
| Run-scoped 2-order batches | **`123 COMPLETED` / `0 ACTIVE`** |
| Errors (expected / client / server / net / unclass.) | **`1` (`409 BATCH_INCOMPATIBLE`) / `0` / `0` / `0` / `0`** |
| Safe retries succeeded | **`6 / 6`** |
| **Global SQL invariants (all 5)** | **`0 / 0 / 0 / 0 / 0`** |

## 2. G2 Mandatory Simulator (`100` moving riders / `200` orders / `20 s`)
- **Report:** [`reports/sim-g2-1798043995730.json`](reports/sim-g2-1798043995730.json)
- **IDs Manifest:** [`reports/sim-run_1798043916705_c3b8ac9b-ids.json`](reports/sim-run_1798043916705_c3b8ac9b-ids.json)
- **Seed:** `20261224`

| Metric | Value |
| --- | ---: |
| Orders created / delivered | **`200 / 200` (`100.0%`)** |
| Order submission elapsed | **`19.9 s`** (`10.05` orders/s) |
| Total drain elapsed | **`70.99 s`** |
| Location pings (`16.37 / s`) | `1,162` |
| `orderCreate` (p50 / p95) | `165 / 1,470 ms` |
| `locationPing` (p50 / p95) | `168 / 6,685 ms` |
| `paymentWebhook` (p50 / p95) | `148 / 454 ms` |
| `readyHttp` (p50 / p95) | `143 / 581 ms` |
| `offerAccept` (p50 / p95) | `159 / 805 ms` |
| `riderObservedReadyToOffer` (p50 / p95) | `1,174 / 33,768 ms` *(capacity backlog burst: 200 orders in 20s)* |
| SSE streams / events received | **`10 / 10`** / **`122` events** |
| Errors (expected / client / server / net / unclass.) | `0` / `0` / `0` / **`1`** *(client ISP NAT64 `UND_ERR_CONNECT_TIMEOUT`)* / `0` |
| Safe retries succeeded | **`7 / 7`** |

*Note:* The `G2` `33.8 s` p95 `riderObservedReadyToOffer` occurred because 200 orders arrived within `20 s` (vs `120 s`), briefly saturating the `100 × 2 = 200` simultaneous capacity slots and rider polling while also overlapping with our headless Chrome QA run; all `200/200` still delivered cleanly with zero server or invariant errors.

## 3. Run 3 — Exact `t = 120.0 s` Snapshot & Continuous Live Invariant Monitor (`0f8699b`)
- **Report:** [`reports/sim-eval-1798045245764.json`](reports/sim-eval-1798045245764.json) · **Manifest:** [`reports/sim-run_1798045106443_fc9b6eb0-ids.json`](reports/sim-run_1798045106443_fc9b6eb0-ids.json)
- At **`t = 120.0 s`**: **`300/300` created, paid, accepted, `READY`, offered**, **`298/300` assigned**, **`274/300` delivered** (`15` in transit, `2` awaiting assignment); **`300/300` delivered by `131.25 s`** (`109 COMPLETED / 0 ACTIVE` batches).
- **Continuous live DB invariants:** **`35` samples polled every ~`2 s`** through peak load (`active_assigns` `29–32`, `pending_offers` `2–4`) — **`0` transient violations**.
- **Run 3 latency note:** `db_r2o p50: 35.0 ms / p95: 307.1 ms / p99: 636.0 ms` (higher tail due to overlapping client-side external test activity; `0` unexpected app/server errors, `3 × 409 BATCH_INCOMPATIBLE` cleanly re-dispatched, `2 ×` client ISP NAT64 `UND_ERR_CONNECT_TIMEOUT`).
