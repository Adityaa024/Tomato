# Benchmark Evidence Archive

All JSON files in this directory are sanitized, secret-free benchmark artifacts tied to their **exact tested commit SHA and run ID**. No metrics are merged across incompatible runs.

| Artifact | Tested Commit | Run ID | Environment | Headline Result |
| --- | --- | --- | --- | --- |
| [`azure-official-ecc58c1.json`](azure-official-ecc58c1.json) | `ecc58c1` | `run_1798278789195_21d0c78f` | Azure `Standard_D2s_v5` (public HTTPS) | `299/300` delivered (`129.74s`, `1` client `UND_ERR_CONNECT_TIMEOUT`), `226` batched, `db_r2o p50=31.0 / p95=58.1 / p99=91.1 ms`, `11/11` invariants = `0`, `0` `5xx` |
| [`azure-official-99c8548.json`](azure-official-99c8548.json) | `99c8548` | `run_1798096817187_0804039c` | Azure `Standard_D2s_v5` (public HTTPS) | `300/300` delivered (`130.22s`), `2,638` pings, `10` SSE / `126` events, `0` `5xx`, `1` expected `409 BATCH_INCOMPATIBLE` |
| [`azure-independent-1280abf.json`](azure-independent-1280abf.json) | `1280abf` | `indep_1798102136212_870b5cc9` | Azure `Standard_D2s_v5` (high-RTT home ISP) | `t=120s`: `270` created / `63` delivered; final drain `300/300` (`232.02s`), `0` `5xx`, `207` expected `409 OFFER_EXPIRED` |

## Reproducing Locally

```bash
pnpm db:migrate
pnpm simulate -- --base-url=http://127.0.0.1:3000 --riders=100 --orders=300 --submit-window-sec=120
pnpm exec tsx scripts/audit-invariants.ts
```

## Notes & Limitations
- Synthetic `deliverySimSec=8` compresses real-world city travel time while preserving real HTTP lifecycle transitions, ~5s GPS ping cadence, offer expiry, and concurrent SSE streams.
- `azure-independent-1280abf.json` is intentionally preserved to show behavior under degraded high-RTT client queueing rather than only ideal runs.
- Invariant auditing (`scripts/audit-invariants.ts`) covers 11 SQL checks across current counters, lifecycle consistency, payment gates, and half-open interval assignment overlaps (`tstzrange('[)')`). Transient Valkey `riders:geo` snapshots before the 15s DB flush cannot be reconstructed retrospectively.
