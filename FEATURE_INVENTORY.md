# Tomato Live — Feature Inventory

| Category | Feature | Backend | Frontend | Live Status |
| --- | --- | --- | --- | --- |
| Auth (M1) | JWT HS256 login/register/me, 4 roles, RBAC, IDOR | `src/modules/auth/*` | `AuthGate.tsx`, `App.tsx` | Live (`admin` signup blocked `422`) |
| Eval Hooks | `POST /api/eval/actors`, `GET /api/riders/:id/offers`, `POST /api/eval/orders/:id/pay` | `src/modules/eval/*` | `Start Demo` + `Confirm Payment` | Live (`ENABLE_EVAL_HOOKS=true`) |
| Orders (M2) | Idempotent creation (`Idempotency-Key`), legal state machine, cancel rules, `GET /api/orders/:id`, `GET /api/orders` | `src/modules/orders/*` | `CustomerApp`, `RestaurantApp`, `AdminApp` | Live (`8×` concurrent idempotency → 1 order) |
| Restaurants | `GET /api/restaurants` (`?ids=`, `?near_lat=&near_lng=&radius_km=`) | `src/modules/orders/routes.ts` | `CustomerApp` selector | Live (strict `50 km` delivery range) |
| Menu / Cart | Optional `items: [{ name, qty, price }]` & `note` on `POST /api/orders` | Supported by backend schema | **Not exposed** (presets `₹249/499/799` only) | Intentionally minimal for dispatch brief |
| Locations (M3) | Valkey GEO lon-first Lua, 60s offline detection, `last_move_ms` stationary tracking, 15s PG flush | `src/modules/locations/*` | `RiderApp` (Demo / Real GPS 5s broadcast) | Live (`2,520` pings in eval run) |
| Dispatch (M4) | Async `pg-boss` worker, nearest eligible rider, 30s offer TTL, atomic reservation, deadlock retry, reconciler | `src/modules/dispatch/*` | `RiderApp` offers & countdown, `AdminApp` reassign | Live (`300/300` delivered, `0` violations) |
| Tracking (M5) | Authenticated SSE (`snapshot`, `location`, `eta`, `status`, `rider_offline`, `done`), single-use ticket, multi-stop batch ETA, batch privacy redaction | `src/modules/tracking/*` | `DeliveryMap` (MapLibre GL + deck.gl), `useOrderTracking` | Live (`50/50` concurrent SSE streams) |
| Payments (M6) | Raw-body HMAC-SHA256 webhook (`whsec_aiopen_r2_test`), replay window, BigInt exact amount, idempotency, `422` rejected replay | `src/modules/payments/*` | `Confirm Payment` (server-side signing proxy) | Live (`6/6` forged vectors `401`) |
| AI Support (M7) | `POST /api/support/ask` (`@google/genai`), 5 bound read-only tools, mandatory tool execution, grounding guard, delay classifier (incl. stationary rider) | `src/modules/support/*` | `OrderAssistantPanel` | Live (`8/9` live Gemini incl. Hinglish) |
| Ops / Admin | `GET /api/admin/{orders,riders,ops/snapshot,ops/stream}`, `reassign`, `demo/*`, `/metrics` (`METRICS_TOKEN`) | `src/modules/admin/*` | `AdminApp` + `Developer Diagnostics` | Live (temp QA admin removed) |
| Bonus B1 | Valkey-backed rate limiting (JWT-verified actor key, `600/min` global, `300/min` orders, `60/min` pings) | `src/infra/rateLimit.ts` | Graceful `429 Retry-After` handling | Live |
| Bonus B2 | Surge-aware assignment (per-zone demand/supply, `60s` Valkey TTL, transitive 150m tie-break) | `src/modules/dispatch/surge.ts` | `Busy Areas` in Admin Operations | Live (`7/7` Scenarios A–G) |
| Bonus B3 | Route-aware 2-order batching (pickup-before-dropoff, detour ratio, atomic cancel/deliver/reassign cleanup) | `src/modules/dispatch/batching.ts` | `Shared Routes` + Rider banner | Live (`123` completed / `0` active in eval) |
