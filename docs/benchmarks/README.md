# Benchmark Evidence Archive

All JSON files in this directory are sanitized, secret-free benchmark artifacts tied to their **exact tested commit SHA and run ID**. No metrics are merged across incompatible runs.

| Artifact | Tested Commit | Run ID | Environment | Headline Result |
| --- | --- | --- | --- | --- |
| [`azure-official-ecc58c1.json`](azure-official-ecc58c1.json) | `ecc58c1` | `run_1798278789195_21d0c78f` | Azure `Standard_D2s_v5` (public HTTPS) | `299/300` delivered (`129.74s`, `1` client `UND_ERR_CONNECT_TIMEOUT`), `226` batched, `db_r2o p50=31.0 / p95=58.1 / p99=91.1 ms`, `11/11` invariants = `0`, `0` `5xx` |
| [`azure-official-99c8548.json`](azure-official-99c8548.json) | `99c8548` | `run_1798096817187_0804039c` | Azure `Standard_D2s_v5` (public HTTPS) | `300/300` delivered (`130.22s`), `2,638` pings, `10` SSE / `126` events, `0` `5xx`, `1` expected `409 BATCH_INCOMPATIBLE` |
| [`azure-independent-1280abf.json`](azure-independent-1280abf.json) | `1280abf` | `indep_1798102136212_870b5cc9` | Azure `Standard_D2s_v5` (high-RTT home ISP) | `t=120s`: `270` created / `63` delivered; final drain `300/300` (`232.02s`), `0` `5xx`, `207` expected `409 OFFER_EXPIRED` |
| [`concurrency-verification.json`](concurrency-verification.json) | working tree (pre-push) | seed `20261226` | Local isolated PostgreSQL 17 + Valkey 8 | `200/200` real concurrent race schedules across 8 families (`5.67s`), `0` violations, `16/16` SQL invariants = `0` |
| [`local-sse-stress.json`](local-sse-stress.json) | working tree (pre-push) | — | Local isolated loopback (single Fastify + Valkey 8) | `50/50`, `100/100`, `300/300` SSE connected (`0` leaks, `22–28 ms` live event propagation, `+58 MB` RSS at `300`) |
| [`local-fault-recovery.json`](local-fault-recovery.json) | working tree (pre-push) | — | Local isolated OS processes (`1` API + `2` workers) | `40/40` offered/assigned across Worker 1 `SIGKILL` + Valkey `FLUSHDB`, `0` lost orders, `16/16` SQL invariants = `0` |

## Reproducing Locally

```bash
pnpm db:migrate
pnpm simulate -- --base-url=http://127.0.0.1:3000 --riders=100 --orders=300 --submit-window-sec=120
pnpm exec tsx scripts/audit-invariants.ts
pnpm exec tsx scripts/verify-concurrency.ts --rounds=25 --seed=20261226
pnpm exec tsx scripts/bench-sse.ts
pnpm build && pnpm exec tsx scripts/bench-faults.ts
pnpm exec tsx scripts/blackbox-evaluator.ts --base-url=https://tomato-live.centralindia.cloudapp.azure.com
```

## Notes & Limitations
- Synthetic `deliverySimSec=8` compresses real-world city travel time while preserving real HTTP lifecycle transitions, ~5s GPS ping cadence, offer expiry, and concurrent SSE streams.
- `azure-independent-1280abf.json` is intentionally preserved to show behavior under degraded high-RTT client queueing rather than only ideal runs.
- Invariant auditing (`scripts/audit-invariants.ts`) covers **16 SQL checks** across current counters, lifecycle consistency, payment/refund gates, batch membership, required order events, queue/dispatch state, post-pickup reassignment, and half-open interval assignment overlaps (`tstzrange('[)')`). Transient Valkey `riders:geo` snapshots before the 15s DB flush cannot be reconstructed retrospectively.
- Local loopback artifacts (`concurrency-verification.json`, `local-sse-stress.json`, `local-fault-recovery.json`) test isolated local infrastructure and are explicitly separated from public HTTPS Azure benchmark artifacts.
