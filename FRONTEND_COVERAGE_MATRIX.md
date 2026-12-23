# Tomato Live — Frontend Coverage Matrix

Audited live on `https://tomato-live.centralindia.cloudapp.azure.com` (bundle `index-Dc_MGF8p.js`, commits `5c84b96` / `433d1a5` / `0f8699b`).

## Reachable Views / Routes (SPA with role-based routing)
| Role | Views / Tabs | Controls Tested Live | Working | Broken / Missing | Evidence |
| --- | --- | --- | --- | --- | --- |
| **Unauthenticated** | Welcome / Sign In, Create Account, Theme Toggle, Service Status Pill, Start Demo | Sign In, Create Account (role picker Customer/Restaurant/Rider — admin excluded), invalid email/password validation, Dark/Light toggle, Start Demo | **All working** | None (`auth` field-level Zod details fixed in `433d1a5`) | `01-register-field-errors.png` |
| **Customer** | My Orders, Track Order, Help, Profile | Restaurant `<select>`, Amount presets (`₹249/499/799`), Delivery spot presets, Advanced options, Place Order (double-click locked), Confirm Payment, Cancel (only on `PLACED` + confirm), Track Order, Follow Partner, Reset View, Need Help, Order Assistant (quick prompts, custom input, Advanced Details), Demo role switcher, F5 Reload, Sign Out | **All core working** | Missing full menu/cart/free-text address/note UI (intentionally kept focused on dispatch brief) | `03-customer-accepted-no-cancel.png`, `05-customer-live-on-the-way.png`, `06-customer-help-live.png`, `multi_context` (`zero cross-customer leakage`) |
| **Restaurant** | New Orders, Preparing, Ready for Pickup, Order History | Accept Order (blocked when unpaid), Mark Ready for Pickup, Cancel (with confirm), Tab switching, Refresh, Order History | **All working** | `Ready for Pickup` also includes `PICKED_UP` orders; no Restaurant Profile tab; no SSE (6s poll) | `task-2493` (`Delivered` reflected in History), `multi_context` (`zero cross-restaurant leakage`) |
| **Rider** | Go Online, Available Deliveries, My Deliveries, Profile | Go Online / Offline toggle, Demo Location / Real GPS mode switch, Update Location Now, Incoming Offer countdown (`30s` bar), Accept Delivery, Skip/Decline, Live Load pill (`X of 2 orders` on **both** Go Online & My Deliveries!), Shared Batch banner, Picked Up, Complete Delivery, Map Reset/Follow, Role switch isolation (`key={user.id}`) | **All working** | Standalone non-demo rider defaults `Demo Location` to Gurugram until `getRiderSummary` responds (`BUG-026`, noted honestly) | `02-rider1-no-fake-checks.png`, `04-rider1-live-offer.png`, `task-2582` (`1 of 2 orders`), `task-2588` (`0 of 2 orders`) |
| **Admin** | Overview, Orders, Live Map, Riders, Operations (+ Developer Diagnostics), AI Assistant Drawer | KPI cards, Start Demo, Start/Stop Sim, Orders search (incl. friendly kitchen names), status/delayed/offers filters, Reassign, Confirm Pay, AI Support Inspector, Live Map (Light & Dark, top-left floating card clear of zoom buttons), Riders search/filter/empty state/`Showing 250 of N`, Busy Areas, Shared Routes, Developer Diagnostics accordion, `/docs` link, SSE reconnect after offline toggle, RBAC `403` block for non-admin | **All working** | Orders table capped at latest `150` rows (no pagination controls); sim config params fixed (`15r/12o`); no Restaurants tab | `azure-admin-*.png`, `azure-admin-ops-repaired-1440.png`, `azure-admin-overview-320-fixed.png` |

## Responsive Viewports Verified (Zero Horizontal Overflow)
`320×568`, `360×800`, `390×844`, `412×915`, `768×1024`, `1024×768`, `1366×768`, `1440×900`, `1920×1080` — **`9 / 9 PASSED`** (`overflow: false`).

## Summary Counts
- **Accessible role workspaces:** `4` (`Customer`, `Restaurant`, `Rider`, `Admin`) + Auth Gate
- **Reachable views/tabs:** `17` across all roles (`1` auth + `4` customer + `4` restaurant + `4` rider + `5` admin minus shared drawer)
- **Live console / page / unexpected HTTP errors:** **`0 / 0 / 0`**
- **Previously hidden bugs found & fixed in audit:** `15` frontend defects (see [`BUG_REGISTER.md`](BUG_REGISTER.md))
- **Remaining minor UI limitations:** `1` (`RiderApp` standalone non-demo initial `demoPos` race before `loadAll()` returns).
