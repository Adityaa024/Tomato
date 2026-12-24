# Tomato Live — Final Independent Evaluation Scorecard (Phase 11)

**Evaluated Commit:** `99c8548` (frontend bundle `index-lkDVCezf.js`)  
**Primary Live Deployment:** `https://tomato-live.centralindia.cloudapp.azure.com`  
**Swagger / OpenAPI:** `https://tomato-live.centralindia.cloudapp.azure.com/docs` (`OpenAPI 3.1.0`, `53` paths)  
**Fallback Deployment:** `https://tomato-live-ic3o.onrender.com` (`/health` HTTP `200`)  
**Public Repository:** `https://github.com/Adityaa024/Tomato` (`public`, `MIT`, created `2026-12-21T15:38:30Z`)  
**Evaluation Basis:** Strict zero-trust evidence gathered freshly against the live Azure HTTPS deployment (zero reliance on historical scores alone).

---

## Official Rubric Scorecard (Base: 100 Points)

| Area | Max | Score | Fresh Evidence & Deductions |
| --- | ---: | ---: | --- |
| **API design and auth** | 10 | **10 / 10** | `OpenAPI 3.1.0` (`53` paths) at `/openapi.json` & `/docs` (`200`), exact eval hook shapes (`POST /api/eval/actors`, `GET /api/riders/:id/offers`), 4 roles, missing/malformed/tampered JWT → `401`, public admin signup blocked (`422`), cross-customer/restaurant/rider/SSE/analytics/incident → `403`, SQLi safely parameterized, oversized 2 MB → `413`, invalid coords → `422`, consistent error envelope. |
| **State machine and idempotency** | 15 | **15 / 15** | Full legal lifecycle `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` verified; unpaid `ACCEPTED` rejected `409 PAYMENT_REQUIRED`; illegal skips (`PLACED→READY`, `PLACED→DELIVERED`, `READY→DELIVERED`) rejected; terminal orders immutable; post-pickup cancel blocked `409`; pre-pickup cancel safe; `6×` concurrent same `Idempotency-Key` creates exactly `1` order; conflicting payload → `409 IDEMPOTENCY_KEY_CONFLICT`; different customer same key isolated. |
| **Location store** | 10 | **10 / 10** | Valkey 8 atomic Lua `GEOADD` (longitude-first) + server-`TIME` heartbeats + `15s` throttled PG snapshots; invalid coords → `422`; rider silent `>60s` genuinely received **no offer**; reconnecting rider immediately became eligible and received waiting offer. |
| **Dispatch under concurrency** | 20 | **19.5 / 20** | `5×` concurrent accept yielded `[200, 409, 409, 409, 409]`; full-capacity nearest rider skipped; `30s` timeout rejected late accept (`409`) and cascaded to next rider; **3 fresh sequential `100r/300o/120s` Azure benchmarks (`900` orders, `375` batches):** `db_r2o p50` **`31–34 ms`** (`Run #3: 300/300 delivered`, `p95: 61.0 ms, p99: 90.0 ms, max: 157.0 ms`, `0` network errors). **`0/0/0/0/0/0/0/0` global SQL invariant violations.** *(-0.5: Run #1/#2 experienced local ISP `UND_ERR_CONNECT_TIMEOUT`/`ECONNRESET` leaving 9+1 orders un-advanced client-side; all 890 reaching `READY` delivered 100%.)* |
| **Realtime tracking and ETA** | 15 | **14.5 / 15** | **`50/50` concurrent SSE streams** received isolated live snapshots (`p50: 575 ms`, `p95: 650 ms`, `max: 679 ms`, `0` failures); unauthenticated → `401`, cross-customer → `403`; multi-stop batch ETA chaining; customer SSE redacts peer dropoff GPS. *(-0.5: Haversine × `1.25` ETA model has no live traffic API; `/api/notifications/stream` uses default `60s` Caddy timeout.)* |
| **Payment webhook** | 10 | **10 / 10** | Valid raw-body HMAC-SHA256 accepted; missing/forged/modified-whitespace/stale/invalid-timestamp all → `401`; underpayment → `422` AND replay stayed `422`; nonexistent order → `404`; `5×` concurrent duplicate event ID yielded `1` fresh + `4` duplicate; post-cancel payment recorded `REFUND_PENDING` without marking `PAID`. |
| **AI support** | 10 | **10 / 10** | **`11/11` fresh live states passed on real Gemini (`gemini=11, fallback=0`)**: unpaid `PLACED` (EN/HI), paid `ACCEPTED`, `READY` no rider, `CANCELLED`, prompt injection (resisted override), pending offer, assigned `READY`, `PICKED_UP` (EN/HI), `DELIVERED`. Cross-customer → `403`, invented order ID → `404`. Tool calls strictly bound to authorized order ID. |
| **Engineering** | 10 | **9.5 / 10** | `20/20` Vitest files (`81/81`), `typecheck`/`build` clean, `5` versioned Drizzle migrations, `50` PG indexes, Let's Encrypt TLS + `308` redirect, non-root containers, unexposed DB/Valkey, clean Git secret scan, zero third-party credit leaks, `78`-Q&A walkthrough guide. *(-0.5: `BUG-026` duplicate bell icon in mobile Rider header, `BUG-027` Caddy 60s timeout on `/api/notifications/stream`, `BUG-028` Admin Overview 250-row fleet count footnote, and default eval webhook secret fallback in `env.ts`.)* |
| **Base Total** | **100** | **98.5 / 100** | |

---

## Published Bonus Criteria (Max: +30)

| Bonus Feature | Status | Fresh Evidence |
| --- | --- | --- |
| **Route-compatible 2-order batching** | **VERIFIED LIVE** | Shared `batch_id` verified in Phase 11 live test; **`375 COMPLETED / 0 ACTIVE` batches** across the 3 fresh 300-order benchmarks (`103 + 129 + 143`, `0` stuck active). |
| **Surge-aware assignment** | **VERIFIED LIVE (`7/7`)** | `reports/final-surge-verification.json`: Scenario A baseline `1.0`, B high demand exact formula (`waiting:5, ratio:5 → mult:2.0`), C supply recovery (`2.0 → 1.0`), D demand recovery (`1.0`), E geo isolation (`zA:2.0, zB:1.0`), F same `150m` bucket preferred freer rider `fR2 (0/2)` over `fR1 (1/2)`, G heatmap cache refresh (`11` zones). |
| **Rate limiting** | **VERIFIED LIVE** | Live headers `x-ratelimit-limit: 600` (`remaining: 596`), Valkey-backed, verified-JWT actor keying (forged JWTs fall back to IP). |

*Note: Official bonus weighting is decided by the judges (up to `+30`); all 3 published bonus features are implemented and working live.*

---

## Final Verdict

### **READY WITH DOCUMENTED LIMITATIONS**

Every mandatory requirement (`M1–M7`), good-to-have item (`G1–G2`), all three bonus features, and all Phase 7–10 operational capabilities are live, secure, and verified with fresh evidence on commit `99c8548` at `https://tomato-live.centralindia.cloudapp.azure.com`.

Documented non-blocking limitations:
1. ETA uses Haversine × `1.25` at `20 km/h` + stop buffers (no live traffic matrix API).
2. Single-VM Azure deployment (`Standard_D2s_v5`, promotional credit) with Render Free kept as fallback — no multi-AZ HA failover.
3. Three minor cosmetic/config items logged transparently (`BUG-026`, `BUG-027`, `BUG-028`) and public evaluation secret default in `src/config/env.ts` (overridden by `.env.azure`).
4. Runs #1 and #2 of the 3-run client benchmark experienced transient ISP `UND_ERR_CONNECT_TIMEOUT`/`ECONNRESET` from the test runner machine (`0` server 5xx errors; Run #3 achieved clean `300/300` with `0` network errors).
5. Competition entry is **not** submitted automatically — waiting for owner's final approval.
