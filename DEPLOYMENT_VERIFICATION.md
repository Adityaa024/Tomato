# Tomato Live — Deployment & Resilience Verification (Phase 11)

**Verified At:** `2026-12-24` against commit **`99c8548`**

## Endpoints & Availability

| Endpoint | Status | Evidence |
| --- | --- | --- |
| Primary App & API (`https://tomato-live.centralindia.cloudapp.azure.com`) | **Healthy** | Same-origin Caddy TLS + static bundle `index-lkDVCezf.js` |
| HTTP → HTTPS Redirect (`http://tomato-live.centralindia.cloudapp.azure.com/health`) | **308 Permanent Redirect** | Redirects to `https://tomato-live.centralindia.cloudapp.azure.com/health` |
| `/health` | **200 OK** | `{"status":"ok","service":"tomato-live","uptime_seconds":3257}` |
| `/ready` | **200 OK** | `{"status":"ready","checks":{"postgres":true,"valkey":true,"worker":true}}` |
| `/docs` | **200 OK** | Swagger UI (`text/html`) |
| `/openapi.json` & `/docs/json` | **200 OK** | `OpenAPI 3.1.0`, `53` paths (`56,750` bytes) |
| Render Fallback (`https://tomato-live-ic3o.onrender.com/health`) | **200 OK** | Fallback live & preserved untouched |

## TLS, Network Security & Containers

- **TLS Certificate:** Valid Let's Encrypt (`YE2`), `CN=tomato-live.centralindia.cloudapp.azure.com`, valid **`Dec 23 2026 – Mar 23 2027 GMT`**.
- **Azure NSG (`tomato-live-nsg`):**
  - TCP `22` (`AllowSSHFromMe`): restricted to single admin IP (`152.58.187.255/32`)
  - TCP `80` (`AllowHTTP`): Internet (HTTP→HTTPS redirect / ACME)
  - TCP `443` (`AllowHTTPS`): Internet
- **UFW Firewall:** Active (`22`, `80`, `443` only).
- **Unexposed Internal Ports:** PostgreSQL `5432`, Valkey `6379`, and API `3000` are **not** published on `0.0.0.0` (internal Docker network only).
- **Containers & Hardening:**
  - `tomato-api`: `Up`, `healthy`, `restart=unless-stopped`, **non-root `user=node`**, `~61 MiB` RAM
  - `tomato-worker`: `Up`, `restart=unless-stopped`, **non-root `user=node`**, `~66 MiB` RAM
  - `tomato-postgres`: `Up`, `healthy`, `restart=unless-stopped`, `~165 MiB` RAM, **`5` Drizzle migrations**, **`50` public indexes**
  - `tomato-valkey`: `Up`, `healthy`, `restart=unless-stopped`, `PONG`, `1.67M` used, `maxmemory_policy: volatile-lru`
  - `tomato-caddy`: `Up`, `restart=unless-stopped`, `~20 MiB` RAM
- **Host Headroom:** `29G` disk (`6.6G` used, **`22G` free / `24%`**), `7.7 GiB` RAM (`1.1 GiB` used, **`6.6 GiB` available**), `0B` swap used.
- **SSE Proxy Configuration (`deploy/azure/Caddyfile`):**
  - `/api/orders/*/track` & `/api/admin/ops/stream`: `flush_interval -1`, `read_timeout 0`, `write_timeout 0`.
  - `/api/notifications/stream`: inherits `@backend` (`flush_interval -1`, `read_timeout 60s`, `write_timeout 60s`) — logged as `BUG-027` in `BUG_REGISTER.md`.

## Secret & Supply-Chain Audit

- **Git History Secret Scan (`AIza...`, `sk-...`, `ghp_...`, `PRIVATE KEY-----`):** **`CLEAN`** across all commits.
- **Tracked `.env` Files:** Only `.env.example`, `frontend/.env.example`, and `frontend/.env.production` (empty `VITE_API_BASE_URL=`). Zero real `.env` files committed.
- **Live Frontend JS Bundle (`index-lkDVCezf.js`):** Confirmed **zero** occurrences of `whsec_aiopen_r2_test`, `AIza`, `GEMINI_API_KEY`, `JWT_SECRET`, or `METRICS_TOKEN`.
- **Public Evaluation Secret Note:** `src/config/env.ts` line 41 defaults `PAYMENT_WEBHOOK_SECRET` to `whsec_aiopen_r2_test` (required public test secret per `PROBLEM_STATEMENT.md`); `.env.azure` sets it explicitly and non-evaluation deployments should override it.
- **Reference Repos & Local Paths Check:** `CLEAN` across `src/`, `frontend/src/`, `README.md`, and `*.md`.
- **Azure Subscription:** `Azure subscription 1` (`Enabled`, promotional credit VM — zero Pay-As-You-Go upgrade or paid extras provisioned).
- **Resilience:** No destructive VM reboot was performed during final evaluation. Worker recovery relies on durable `pg-boss` jobs, `restart=unless-stopped`, `RESTART_RECOVERY` session cleanup, and the `15s` reconciler.
