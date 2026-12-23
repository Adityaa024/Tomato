# Tomato Live — Deployment Verification (`Microsoft Azure`)

Verified live at `2026-12-23T16:35Z` against `https://tomato-live.centralindia.cloudapp.azure.com`.

## Infrastructure & Hosting
| Component | Specification | Status |
| --- | --- | --- |
| Cloud / Region | Microsoft Azure, `Central India` (`tomato-live-rg`) | Active |
| VM | `tomato-live` (`Standard_D2s_v5`, 2 vCPUs, 8 GiB RAM, 30 GiB Standard SSD, Ubuntu 24.04 LTS) | Active |
| Billing Protection | `FreeTrial_2014-09-01`, `spendingLimit: "On"` | Active |
| Static Public IP / DNS | `tomato-live.centralindia.cloudapp.azure.com` | Active |
| Exposed Host Ports | TCP `22` (deployer IP allowlisted in NSG), TCP `80` (`308 → HTTPS`), TCP `443` (HTTPS) | Verified (`ss -tlnp`) |
| Internal-only Services | `postgres:17-alpine` (`5432`), `valkey/valkey:8-alpine` (`6379`), `api:3000` | Verified not publicly exposed |

## Running Containers & Commits
- GitHub `origin/main` backend commit: **`5c84b96`** (`433d1a5` changed only `frontend/src/components/auth/AuthGate.tsx`)
- VM `/opt/tomato` git HEAD: **`5c84b96`** (fast-forwarded cleanly)
- Frontend static bundle served by Caddy: **`/opt/tomato/frontend-dist/assets/index-DC5bpOTv.js`** (built with `VITE_API_BASE_URL=` empty for same-origin; verified `HAS_RENDER=False`, `HAS_LOCALHOST=False`)
- Containers:
  - `tomato-caddy` (`caddy:2-alpine`) — Up, Let's Encrypt TLS, `flush_interval -1` unbuffered SSE, HTTP `308 → HTTPS`
  - `tomato-api` (`tomato-api`, `RUN_WORKER_IN_API=false`, `CHECK_WORKER_HEALTH=true`) — Up (`healthy`), `~67 MiB` RAM
  - `tomato-worker` (`tomato-worker`, single `pg-boss` worker) — Up, `~43 MiB` RAM
  - `tomato-postgres` (`postgres:17-alpine`, persistent `tomato_pgdata`) — Up (`healthy`), `~141 MiB` RAM
  - `tomato-valkey` (`valkey/valkey:8-alpine`) — Up (`healthy`), `~18 MiB` RAM
- Disk usage: `6.1G / 29G` (`22%`)

## Required Deployment Environment Flags (Keys Only — Zero Values Logged)
`CORS_ORIGINS`, `ENABLE_EVAL_HOOKS=true`, `GEMINI_API_KEY` (set, redacted), `GEMINI_MODEL=gemini-3.5-flash-lite`, `JWT_SECRET` (set, redacted), `METRICS_TOKEN` (set, redacted — `/metrics` returns `401` unauthenticated), `PAYMENT_WEBHOOK_SECRET` (set to `whsec_aiopen_r2_test` for eval deployment), `POSTGRES_DB`, `POSTGRES_PASSWORD`, `POSTGRES_USER`.

## Public Endpoint Checks
- `GET http://tomato-live.centralindia.cloudapp.azure.com/health` → `308 Permanent Redirect` → HTTPS
- `GET /health` → `200` `{"status":"ok","service":"tomato-live",...}`
- `GET /ready` → `200` `{"status":"ready","checks":{"postgres":true,"valkey":true,"worker":true}}`
- `GET /docs` → `200` (Swagger UI)
- `GET /openapi.json` → `200` (`OpenAPI 3.1.0`, `30` paths)
- `GET /metrics` (no token) → `401` (`INVALID_METRICS_TOKEN`)
- Temporary QA admin accounts in PostgreSQL: **`0`** (`DELETE 1` verified previously)

## GitHub Repository Compliance
- URL: `https://github.com/Adityaa024/Tomato`
- Visibility: **`public`** (`private: false`)
- Created: **`2026-12-21T15:38:30Z`** (post-unlock)
- Default branch: `main` (`433d1a5`)
- License: MIT (`LICENSE`)
