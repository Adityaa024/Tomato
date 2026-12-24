# Tomato Live — API Contract & Security Audit Report (Phase 11)

**Target:** `https://tomato-live.centralindia.cloudapp.azure.com` (`99c8548`)  
**OpenAPI Spec:** `OpenAPI 3.1.0`, **`53` paths** at `/openapi.json` & `/docs/json`, Swagger UI at `/docs` (`200 text/html`)

## Mandatory Contract Checks

| Endpoint | Verified Behavior | Status |
| --- | --- | --- |
| `POST /api/eval/actors` | Accepts `{"riders":n,"restaurants":n,"customers":n,"near":{"lat","lng"},"rider_capacity":2}`, returns exact `riders[{id,token,capacity}]`, `restaurants[{id,token}]`, `customers[{id,token}]`. `ENABLE_EVAL_HOOKS=true` verified live. | **PASS** |
| `POST /api/orders` | Idempotent via `Idempotency-Key` (per-customer scoped). Returns `id`, `status`, `total`. `6×` concurrent same key → `1` order. Conflicting payload → `409 IDEMPOTENCY_KEY_CONFLICT`. | **PASS** |
| `GET /api/orders/:id` | Returns `id`, `status`, `total`, `payment_status`, `dispatch_status`, `batch_id`. Cross-customer → `403`. | **PASS** |
| `POST /api/orders/:id/status` | Enforces full state machine + role rules. Unpaid `ACCEPTED` → `409 PAYMENT_REQUIRED`. `READY` returns async (`76 ms`, no inline rider). Post-`PICKED_UP` cancel → `409`. Repeat `READY`/`DELIVERED`/`CANCELLED` → `409`. | **PASS** |
| `POST /api/riders/:id/location` | Longitude-first Valkey Lua GEO. Invalid coords `(95, 190)` → `422`. | **PASS** |
| `GET /api/riders/:id/offers` | Returns `{"offers":[{"offer_id","order_id",...}]}`. Cross-rider → `403`. | **PASS** |
| `POST /api/riders/:id/offers/:offerId/accept` | Row-locked transactional accept. `5×` concurrent accept → `[200, 409, 409, 409, 409]`. Late accept past `30s` → `409`. | **PASS** |
| `GET /api/orders/:id/track` | Unbuffered SSE stream. Unauth → `401`, cross-customer → `403`, **`50/50`** concurrent snapshots delivered (`p50: 575 ms`). | **PASS** |
| `POST /api/payments/webhook` | Raw-body HMAC-SHA256 (`X-Signature: t=<unix>,v1=<hex>`). Missing/forged/whitespace-modified/stale/invalid-ts → `401`; underpayment & replay → `422`; nonexistent order → `404`; `5×` concurrent dup → `1` fresh / `4` dup; post-cancel → `REFUND_PENDING`. | **PASS** |
| `POST /api/support/ask` | Grounded Gemini tool calling (`11/11` passed live, `gemini=11, fallback=0`). Cross-customer → `403`, invented order ID → `404`. | **PASS** |

## Security Probes Summary

| Probe | Result | Status |
| --- | --- | --- |
| Missing / malformed / tampered JWT (`role: admin`) | `401` consistent error envelope (`MISSING_TOKEN` etc.) | **PASS** |
| Public `admin` registration | Blocked (`422`) | **PASS** |
| Cross-customer order/SSE/incident/AI, cross-restaurant mutation, cross-rider offers, customer admin analytics | All **`403`** | **PASS** |
| SQLi in order ID & admin analytics search | `422` / safely parameterized `200` (zero `password_hash` leak) | **PASS** |
| XSS payload in incident description | Stored as plain text, JSON content-type, React escaped | **PASS** |
| CSV export formula neutralization | Authorized `200 text/csv`, `=+-@\t\r` prefixed `'` | **PASS** |
| Oversized 2 MB request body | Rejected **`413`** | **PASS** |
| Rate-limit headers | `x-ratelimit-limit: 600` (`remaining: 596`) | **PASS** |
