# Tomato Live — API Contract Report

Evaluated exclusively via public HTTPS (`https://tomato-live.centralindia.cloudapp.azure.com`) using both `zero_trust_api_audit.mjs` (`43/43 PASSED`) and standalone zero-import [`scripts/external-eval.mjs`](scripts/external-eval.mjs) (`24/24 PASSED`).

| Contract Item | Expected | Live Observed Result | Status |
| --- | --- | --- | --- |
| `GET /docs` | Swagger UI | `200`, interactive Swagger UI | Pass |
| `GET /openapi.json` | OpenAPI 3.x spec | `200`, OpenAPI `3.1.0`, `30` paths, aligned `System` tag on `/metrics` (`metricsTagBad: false`) | Pass |
| `POST /api/eval/actors` | `{riders, restaurants, customers, near, rider_capacity}` → `{riders:[{id,token,capacity}], restaurants:[{id,token}], customers:[{id,token}]}` | Exact shape for `3/2/3` and `100/10/300` (`216 ms`) | Pass |
| `GET /api/riders/:id/offers` | `{offers:[{offer_id, order_id}]}` | Exact shape (+ `expires_at`, `distance_km`, `round`, `attempt`); cross-rider `403` | Pass |
| `POST /api/orders` | Requires `Idempotency-Key`; returns `{id, status, total}` | Missing key `400`; `8×` concurrent same key → 1 order; conflict `409`; cross-customer isolated; cross-city `422` | Pass |
| `GET /api/orders/:id` | Returns `{id, status, total}` | Exact fields; cross-customer `403`; malformed UUID `422` | Pass |
| `POST /api/orders/:id/status` | Legal transitions only | Unpaid `ACCEPTED` `409 PAYMENT_REQUIRED`; illegal jumps `409`; cancel post-pickup `409`; `READY` async (`164 ms`, no inline rider) | Pass |
| `POST /api/riders/:id/location` | Validates coords & updates GEO | `lat=95` & `lat=89` rejected `422`; cross-rider `403`; admin unknown UUID `404` | Pass |
| `POST /api/riders/:id/offers/:offerId/accept` | Atomic accept, rejects expired/cross-rider | `6×` concurrent accept → `1 × 200 / 5 × 409`; cross-rider `403` | Pass |
| `GET /api/orders/:id/track` | SSE stream | `snapshot`, `location`, `eta`, `status`, `done`; batch privacy redacted for customer; **`50/50` concurrent streams ok** | Pass |
| `POST /api/payments/webhook` | Raw HMAC `X-Signature: t=...,v1=...` (`whsec_aiopen_r2_test`) | `6/6` negative sig vectors `401`; underpay `422`; **replay of underpay stays `422`** (`0f8699b`); `5×` dup `200`; conflict `409`; cancel+pay → `REFUND_PENDING` | Pass |
| `POST /api/support/ask` | Grounded tool-calling AI | `8/9` live Gemini (`gemini-3.5-flash-lite`) + `1/9` clean fallback; `9/9` non-empty `tool_calls`; `404`/`403` enforced | Pass |
| Error format | Consistent envelope | `{ error: { code, message, request_id, details? } }` across auth, validation, `429`, conflict, and not-found | Pass |
