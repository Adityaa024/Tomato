# Benchmark Evidence Archive

All JSON files in this directory are sanitized, secret-free benchmark artifacts tied to their **exact tested commit SHA and run ID**. No metrics are merged across incompatible runs.

| Artifact | Tested Commit | Run ID | Environment | Headline Result |
| --- | --- | --- | --- | --- |
| [`local-official-300sse.json`](local-official-300sse.json) | current (`Last-Event-ID` + `17` checks) | — | Local isolated HTTP (`1` Fastify + worker + PG 17 + Valkey 8, bonuses ON) | **`300/300` delivered** (`132.62s`), **`300/300` SSE streams established**, **`300/300` `event: done`**, `3,560` events, `0` leaks, ownership `403` verified, **`gps_to_sse p50=13 / p95=48 / p99=81 ms`**, **`17/17` invariants = `0`** |
| [`local-profiles-abc.json`](local-profiles-abc.json) | current (`Last-Event-ID` + `17` checks) | — | Local isolated HTTP (`1` Fastify + worker + PG 17 + Valkey 8, bonuses ON) | **A (Saturation):** `200/200` slots capped, `100` waiting, `300/300` drained · **B (Real 30s expiry):** `4` ignored → `4` expired → `4/4` late `409` → `40/40` delivered · **C (Double-scale `200r/600o/120s`):** **`600/600` delivered** (`127.81s`, `db_r2o p50=29.0 / p95=85.1 ms`) · **`17/17` = `0`** |
| [`local-gps-scale-1000sse.json`](local-gps-scale-1000sse.json) | current (`Last-Event-ID` + `17` checks) | — | Local isolated HTTP (`1` Fastify + PG 17 + Valkey 8, real `POST /location`) | **GPS:** `1k`: `573.4 pps` (2.87× headroom, `2.10 MB`), `5k`: `848.7 pps` (`4.74 MB`), `10k`: `684.3 pps` (`7.81 MB`, `0` rejected, stale dropped) · **1,000 SSE:** **`1,000/1,000` connected** (`0` leaks, `p50=214.4 / p95=273.0 ms`, `+7 MB` RSS) |
| [`azure-official-f6f7b36-300of300.json`](azure-official-f6f7b36-300of300.json) | `f6f7b36` | `run_1798283497818_e2e2e2ac` | Azure `Standard_D2s_v5` (public HTTPS) | **`300/300` delivered** (`129.19s`), `2,624` pings (`p50: 76 / p95: 152 ms`), **`db_r2o p50=31.0 / p95=52.0 / p99=85.0 / max=159.0 ms`**, **`216` batched**, `0` `5xx`/network/retries, `2` expected `409 BATCH_INCOMPATIBLE`, **`15/16` live invariants = `0`** (`1` preserved Dec 23 backdate test) |
| [`ci-official-f6f7b36.json`](ci-official-f6f7b36.json) | `f6f7b36` | `run_1798282207371_ba0f280a` (`CI 51936967225`) | GitHub Actions `ubuntu-latest` (`127.0.0.1`) | **`300/300` delivered** (`128.60s`), `2,672` pings (`p50: 2 / p95: 3 ms`), `0` errors/retries, `1` expected `409 BATCH_INCOMPATIBLE`, **`16/16` invariants = `0`** ([`ci-invariants-f6f7b36.json`](ci-invariants-f6f7b36.json)) |
| [`azure-official-f6f7b36.json`](azure-official-f6f7b36.json) | `f6f7b36` | `run_1798282177803_b97d9191` | Azure `Standard_D2s_v5` (public HTTPS, jittery ISP) | `299/300` delivered (`139.24s`), `db_r2o p50=33.0 / p95=146.4 / p99=295.5 ms`, `179` batched, `0` `5xx`/network errors (`1` order left `ACCEPTED` due to simulator `maxAttempts` bug, since fixed) |
| [`azure-official-ecc58c1.json`](azure-official-ecc58c1.json) | `ecc58c1` | `run_1798278789195_21d0c78f` | Azure `Standard_D2s_v5` (public HTTPS) | `299/300` delivered (`129.74s`, `1` client `UND_ERR_CONNECT_TIMEOUT`), `226` batched, `db_r2o p50=31.0 / p95=58.1 / p99=91.1 ms`, `11/11` invariants = `0`, `0` `5xx` |
| [`azure-official-99c8548.json`](azure-official-99c8548.json) | `99c8548` | `run_1798096817187_0804039c` | Azure `Standard_D2s_v5` (public HTTPS) | `300/300` delivered (`130.22s`), `2,638` pings, `10` SSE / `126` events, `0` `5xx`, `1` expected `409 BATCH_INCOMPATIBLE` |
| [`azure-independent-1280abf.json`](azure-independent-1280abf.json) | `1280abf` | `indep_1798102136212_870b5cc9` | Azure `Standard_D2s_v5` (high-RTT home ISP) | `t=120s`: `270` created / `63` delivered; final drain `300/300` (`232.02s`), `0` `5xx`, `207` expected `409 OFFER_EXPIRED` |
| [`concurrency-verification.json`](concurrency-verification.json) | `f6f7b36` | seed `20261226` | Local isolated PostgreSQL 17 + Valkey 8 | **`10,750/10,750`** real concurrent race schedules (`2,598` unique signatures, `15` families + `1,000` chaos, `205.67s`), `0` violations, `16/16` SQL invariants = `0` |
| [`local-fault-recovery-300.json`](local-fault-recovery-300.json) | `f6f7b36` | — | Local isolated OS processes (`1` API + `2` workers, `60` riders) | **`300/300` delivered** (`59.15s`) across Worker 1 `SIGKILL` (`100/300`) + Valkey `FLUSHDB` (`200/300`), `0` lost orders, `16/16` SQL invariants = `0` |
| [`local-endurance-50k.json`](local-endurance-50k.json) | `f6f7b36` | — | Local isolated PG 17 + Valkey 8 (accelerated synthetic) | `50,100` orders (`20 MB`): `dispatchOrder p50=8.6 / p95=12.7 / p99=14.8 ms` (vs `9.9 / 18.0 / 32.8 ms` at `1,050`), `16/16` audit in `191 ms` = `0` |
| [`local-sse-stress.json`](local-sse-stress.json) | `f6f7b36` | — | Local isolated loopback (single Fastify + Valkey 8) | `50/50`, `100/100`, `300/300` SSE connected (`0` leaks, `22–28 ms` live event propagation, `+58 MB` RSS at `300`) |
| [`local-fault-recovery.json`](local-fault-recovery.json) | `f6f7b36` | — | Local isolated OS processes (`1` API + `2` workers) | Initial `40/40` offered/assigned smoke test across `SIGKILL` + `FLUSHDB`, `0` lost, `16/16` invariants = `0` |

## Reproducing Locally

```bash
pnpm db:migrate
pnpm simulate -- --base-url=http://127.0.0.1:3000 --riders=100 --orders=300 --submit-window-sec=120
pnpm exec tsx scripts/audit-invariants.ts
pnpm exec tsx scripts/verify-concurrency.ts --rounds=650 --chaos=1000 --workers=6 --seed=20261226
pnpm exec tsx scripts/bench-sse.ts
pnpm build && pnpm exec tsx scripts/bench-faults-300.ts --orders=300 --riders=60
pnpm exec tsx scripts/bench-endurance-50k.ts --rows=50000
pnpm exec tsx scripts/blackbox-evaluator.ts --base-url=https://tomato-live.centralindia.cloudapp.azure.com
```

## Notes & Limitations
- Synthetic `deliverySimSec=8` compresses real-world city travel time while preserving real HTTP lifecycle transitions, ~5s GPS ping cadence, offer expiry, and concurrent SSE streams.
- `azure-independent-1280abf.json`, `azure-official-ecc58c1.json`, and `azure-official-f6f7b36.json` are intentionally preserved with their exact non-ideal outcomes (`207` client-queued `OFFER_EXPIRED`, `1` TCP connect timeout, `1` order stuck `ACCEPTED`) rather than only ideal runs.
- Invariant auditing (`scripts/audit-invariants.ts`) covers **16 SQL checks** across current counters, lifecycle consistency, payment/refund gates, batch membership, required order events, queue/dispatch state, post-pickup reassignment, and half-open interval assignment overlaps (`tstzrange('[)')`). Transient Valkey `riders:geo` snapshots before the 15s DB flush cannot be reconstructed retrospectively.
- On the live Azure DB (`f6f7b36`), `15/16` checks return `0`. Check #16 (`invalidReassignmentAfterPickup`) reports `1` historical Dec 23 manual delay-test order (`7f608c2d-49af-4191-90e5-1381914867a2`, `assign_count=1`, zero reassignment) where `orders.picked_up_at` was manually backdated 40 min prior to `placed_at`. Preserved untouched without weakening the auditor.
- Local loopback and GitHub Actions runner artifacts are explicitly separated from public HTTPS Azure benchmark artifacts.
