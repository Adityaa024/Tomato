# Tomato Live — Marketplace, Serviceability & Multimodal Support Notes

Implemented on feature branch `feat/marketplace-multimodal-support` (preserving `main` and production at `f774768` until approved for rollout).

## Additive Database Migrations
1. `src/db/migrations/0005_marketplace_catalog.sql`
   - Extends `restaurants` (`description`, `cuisines_json`, `address`, `city`, `is_open`, `is_demo`, `image_url`, `avg_prep_minutes`, `delivery_fee_minor`, `service_radius_km`) and `orders` (`subtotal_minor`, `delivery_fee_minor`, `is_marketplace_order`, `delivery_instructions`, `cooking_instructions`).
   - Adds `menu_items`, `customer_addresses`, `favourite_restaurants`, and `order_reviews`.
2. `src/db/migrations/0006_multimodal_support_refunds.sql`
   - Adds `support_conversations`, `support_messages`, `complaint_evidence`, `refunds` (with `CHECK` constraints and unique `(order_id, idempotency_key)`), and `refund_events`.

## Demo Catalog Seed
Run idempotently with:
```bash
pnpm db:seed
```
Seeds **8 clearly labeled fictional demonstration restaurants** and **81 dishes** around Central Delhi (North Indian, South Indian, Chinese, Biryani, Pizza, Burgers, Desserts, Healthy Meals) with original inline SVG artwork and zero synthetic ratings/reviews.

## Geographical Serviceability & Restaurant Order Isolation
- `POST /api/auth/register` now requires explicit `lat`/`lng` when `role === 'restaurant'` (`422 RESTAURANT_LOCATION_REQUIRED`) — no silent Central Delhi default.
- Marketplace checkout (`menu_items` provided) enforces server-side `BigInt` pricing, ownership, availability, add-on validation, and per-restaurant `service_radius_km` (default `8 km`, `422 DELIVERY_OUT_OF_RANGE`) **before payment**.
- Legacy evaluator total-only `POST /api/orders` remains 100% backward-compatible (`MAX_DELIVERY_DISTANCE_KM = 50`).
- Restaurant dashboards subscribe to scoped SSE channel `GET /api/restaurants/:id/orders/stream` with owner/admin ticket authorization.

## Tomato Live Demonstration Refund Policy (`GET /api/refunds/policy`)
All payments and refunds are **simulated** (no real money is charged or returned).
- Food-safety complaints (`SPOILED_FOOD`, `FOREIGN_OBJECT`, `VEG_NONVEG_MISMATCH`, `ALLERGY_CONCERN`) always require manual human review and advise customers not to consume affected food.
- Clearly supported low-risk visual complaints (`FOOD_SPILLAGE`, `DAMAGED_PACKAGING`, `WRONG_ITEM`) up to `₹400` within `48h` (first claim, no abuse flags) may auto-approve as a simulated refund.
- Missing photos never automatically invalidate non-visual complaints (`MISSING_ITEM`, `COLD_FOOD`, delays, etc.).
- Concurrent safety: `SELECT ... FOR UPDATE` on `orders` ensures reserved + completed refunds never exceed captured payment amount.
- Food-quality refunds never mutate a `DELIVERED` order to `CANCELLED`.
- Uploaded complaint photos are validated by magic bytes + decoded via `sharp`, stripped of EXIF/GPS metadata, stored privately outside public static roots (`data/evidence/`, mounted via `tomato_evidence` volume in Azure), and served only to the owning customer or genuine `admin` (`demo_admin` receives `403`).
