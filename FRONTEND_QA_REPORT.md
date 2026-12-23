# Tomato Live — Frontend QA Report

## Execution Passes
1. **Static Zero-Trust Code Audit** (`26` files under `frontend/src/`): uncovered **2 P0** and **13 P1** bugs (all fixed in `5c84b96`, `433d1a5`, `0f8699b`).
2. **Post-Fix Live Chrome E2E Sweep** (`index-DC5bpOTv.js` → `index-Dc_MGF8p.js`):
   - Same-origin API calls only (`https://tomato-live.centralindia.cloudapp.azure.com` — zero Render or localhost calls).
   - Register validation displays exact field-level Zod messages (`"Email: Invalid email address · Password: Too small: expected string to have >=8 characters"`).
   - Empty `Rider 1` `DemoGuideBar` displays zero fake checkmarks.
   - `Customer` places real order via form submit; `F5` reload preserves session & order.
   - `Customer` Cancel button shown on `PLACED`, **hidden on `ACCEPTED`** (eliminating `403`).
   - Switching `Rider 1 → Rider 2` cleanly resets `isBroadcasting`, `demoPos`, and offers (`key={user.id}`).
   - `Rider 1` sees live incoming offer with authoritative `30s` countdown bar.
   - `Customer` `Track Order` renders `Live Updates`, `On the Way`, `5 min`, and live Gurugram map route (`~1.1 km`).
   - `Order Assistant` returns live grounded `PICKED_UP` answer with collapsed `Advanced Details`.
   - **`My Deliveries` load pill (`X of 2 orders`) verified live** (`0f8699b`, `task-2582` `1 of 2 orders`, `task-2588` `0 of 2 orders`) — resolving the earlier 19th browser assertion honestly!
   - All `9` viewports (`320×568` → `1920×1080`) passed with **zero horizontal overflow**.
   - **`0` console errors, `0` page exceptions, `0` unexpected HTTP ≥400 errors.**
3. **Simultaneous 6-Context Isolated Browser QA** (`Customer A`, `Customer B`, `Restaurant A`, `Restaurant B`, `Rider A`, `Rider B`):
   - All `6` isolated incognito contexts booted into exact roles (`[true,true,true,true,true,true]`).
   - Simultaneous Order A & B placed & paid (`payA: true, payB: true`).
   - **Zero cross-restaurant leakage** (`Rest A: ["Order #A7C3EE"]`, `Rest B: ["Order #9E601F"]`).
   - **Zero cross-customer leakage.**
   - **Zero console errors across all 6 simultaneous browsers.**
   - Online `Rider A` received offers while offline `Rider B` received none (`task-2582`).
   - *Subtle race discovered:* non-demo standalone `RiderApp` defaults `demoPos` to Gurugram (`28.4598, 77.0268`) until `getRiderSummary` finishes — if a user clicks `Go Online` immediately on a fresh city actor before `loadAll()` resolves, the first ping lands in Gurugram (`task-2588`). `Start Demo` sandbox is unaffected (`evalSandbox.near` sets city immediately).
4. **Authenticated Admin Dashboard QA** (temp QA admin created via `scripts/create-admin.ts` and deleted after testing — `0` admin users remain):
   - Verified Overview, Orders, Live Map (Light & Dark), Riders (`Showing 250 of 451 partners` + empty search state), Operations (`Shared Routes` cleaned `40 → 1`), Developer Diagnostics (`PostgreSQL/Valkey/Worker/Safety Audit OK`, `0` invariants), AI Support Inspector, SSE reconnect after offline toggle, RBAC `403` rejections for Customer/Restaurant/Rider, and zero secret/JWT leakage in DOM.
