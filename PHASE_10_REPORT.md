# Phase 10 — Incident Management, Proactive Alerts & Grounded AI Operations Report

**Live Deployment:** `https://tomato-live.centralindia.cloudapp.azure.com`  
**Swagger / OpenAPI:** `https://tomato-live.centralindia.cloudapp.azure.com/docs` (`OpenAPI 3.1.0`, `53` paths)  
**Deployed Commit:** `a0d89d2` (Phase 10 core `7c91469` + privacy scoping & UI polish `a0d89d2`)  
**Live Frontend Bundle:** `index-lkDVCezf.js`

---

## 1. Features Implemented

| Feature | Implementation | Status |
|---|---|---|
| **Persistent Incident Reporting** | PostgreSQL tables `incidents` and `incident_events` (`0004_incidents.sql`) with role-specific category validation (`customer`, `restaurant`, `rider`, `admin`), validated text lengths, safe plain-text rendering, ownership enforcement, and independent lifecycle. Never mutates the original order state machine. | Live & Verified |
| **Independent Incident State Machine** | `src/modules/incidents/stateMachine.ts`: `OPEN -> ACKNOWLEDGED -> IN_PROGRESS -> RESOLVED -> CLOSED` (`CLOSED` terminal; legal transitions only, row-locked `FOR UPDATE` against parallel transitions). Durable audit log in `incident_events`. | Live & Verified |
| **Proactive Incident Detection** | `src/modules/incidents/detector.ts` hooked into the 15s dispatch reconciler. Reuses `classifyDelayReason()` and Valkey heartbeat status. Detects excessive prep time, READY orders waiting too long, no eligible riders, repeated offer expirations, offline assigned riders (critical escalation post-`PICKED_UP`), and stationary riders. Uses `120s` Valkey cooldown + partial unique index `uq_open_incident_dedupe`, auto-recovers cleared `PROACTIVE_SYSTEM` alerts, and distinguishes `OBSERVED` vs `REPORTED` (`suspected_cause`). | Live & Verified |
| **Admin Incidents Tab & Detail Drawer** | Dedicated `Incidents` tab in `AdminApp.tsx` with KPI strip (`Open Incidents`, `Critical`, `Needs Attention`, `Resolved`), search, state/severity filters, and slide-over **Incident Detail Drawer** showing order status, payment status, dispatch state, rider GPS freshness, operational notes, audit timeline, and authorized actions (`Acknowledge`, `Mark In Progress`, `Reassign Pre-Pickup`, `Resolve`, `Close`, `Analyze with AI`). | Live & Verified |
| **Grounded AI Incident Analysis** | Added read-only `get_order_incidents` tool bound strictly to `authorizedOrderId` with untrusted-data framing (`untrusted_description`). Added `POST /api/admin/incidents/:id/analyze` returning structured evidence summary, suggested next action, uncertainty notes, provider badge, and tool execution trace. AI cannot mutate state, reassign orders, issue refunds, or close incidents. | Live & Verified |
| **Realtime Actor-Scoped Notifications** | Durable `notifications` table + Valkey Pub/Sub + single-use SSE tickets (`POST /api/notifications/ticket`, `GET /api/notifications/stream`), unread count, mark-read/mark-all-read, reconnect, and `NotificationBell` in `AppShell.tsx` header (clearly labeled `"Live while this tab is open"`). | Live & Verified |
| **Role-Specific Report Issue UX** | Reusable `IncidentReportModal` integrated into `CustomerApp.tsx`, `RestaurantApp.tsx`, and `RiderApp.tsx`. Non-admins strictly view only their own `USER_REPORTED` reports (never internal system alerts, ops metadata, or enum strings). | Live & Verified |
| **Emergency / Safety Rules** | Pre-pickup `READY` reassignment allowed atomically from the Incident Detail Drawer. Post-`PICKED_UP` reassignment is strictly blocked (`409`) and flagged for human review. No fake emergency SOS or mock support chat added. | Live & Verified |

---

## 2. Incident State Machine & Role Categories

- **Legal Transitions:**
  - `OPEN` → `ACKNOWLEDGED` | `IN_PROGRESS` | `RESOLVED` | `CLOSED`
  - `ACKNOWLEDGED` → `IN_PROGRESS` | `RESOLVED` | `CLOSED`
  - `IN_PROGRESS` → `RESOLVED` | `CLOSED`
  - `RESOLVED` → `CLOSED` | `IN_PROGRESS` (re-open for investigation)
  - `CLOSED` → *(terminal)*
- **Role-Specific Categories (`422` on mismatch):**
  - `customer`: `ORDER_DELAYED`, `PARTNER_NOT_MOVING`, `PARTNER_UNREACHABLE`, `STATUS_CONCERN`, `OTHER_DELIVERY_ISSUE`
  - `restaurant`: `PREP_DELAYED`, `ORDER_UNAVAILABLE`, `RIDER_NOT_ARRIVED`, `PICKUP_PROBLEM`
  - `rider`: `RESTAURANT_DELAY`, `CUSTOMER_UNREACHABLE`, `INCORRECT_LOCATION`, `VEHICLE_BREAKDOWN`, `CONNECTIVITY_PROBLEM`, `ASSISTANCE_REQUIRED`
  - `admin`: accepts operational review categories + system alert categories
- **Proactive Alert Categories (`source = 'PROACTIVE_SYSTEM'`, `observation_type = 'OBSERVED'`):**
  - `EXCESSIVE_PREP_TIME`, `READY_WAIT_TOO_LONG`, `NO_ELIGIBLE_RIDER`, `REPEATED_OFFER_EXPIRATIONS`, `RIDER_OFFLINE_ASSIGNED`, `STATIONARY_RIDER`

---

## 3. API Endpoints & Authorization Matrix

| Endpoint | Authorized Roles | Notes |
|---|---|---|
| `POST /api/incidents` | Order participant (`customer`, `restaurant`, `rider`) or `admin` | Validates role-specific category (`422`), rejects duplicate open dedupe key (`409`), notifies admins |
| `GET /api/incidents` | Authenticated | Non-admins strictly scoped to `reporter_user_id = actorId`; `admin` sees all with filters & KPI summary |
| `GET /api/orders/:id/incidents` | Order participant or `admin` | Non-admins strictly scoped to own `USER_REPORTED` reports (`source = 'USER_REPORTED'`) |
| `GET /api/incidents/:id` | Order participant or `admin` | Redacts internal dispatch metadata for non-admins; `403` cross-actor |
| `POST /api/incidents/:id/transition` | `admin` only | Row-locked legal transition + audit event + actor notification |
| `POST /api/incidents/:id/notes` | `admin` only | Appends durable operational note to `incident_events` |
| `POST /api/incidents/:id/reassign` | `admin` only | Pre-pickup `READY` only; strictly returns `409` once `PICKED_UP` |
| `POST /api/admin/incidents/:id/analyze` | `admin` only | Read-only grounded Gemini analysis with deterministic fallback |
| `GET /api/notifications` | Authenticated | Actor-scoped list + `unread_count` |
| `POST /api/notifications/:id/read` | Owner recipient only | Marks single notification read |
| `POST /api/notifications/read-all` | Authenticated | Marks all actor-scoped notifications read |
| `POST /api/notifications/ticket` | Authenticated | Issues single-use Valkey SSE ticket (`getdel`) |
| `GET /api/notifications/stream` | Valid SSE ticket / auth | Real-time actor-scoped SSE notifications (`401` unauthenticated) |

---

## 4. Database Migration (`0004_incidents.sql`)

Verified applied on both local and Azure PostgreSQL 17:
- Tables: `incidents`, `incident_events`, `notifications` (`14` public tables total).
- Partial unique index: `uq_open_incident_dedupe ON incidents (dedupe_key) WHERE dedupe_key IS NOT NULL AND state IN ('OPEN','ACKNOWLEDGED','IN_PROGRESS')`.
- Check constraints: `chk_incident_observation_type`, `chk_incident_reporter_role`, `chk_incident_severity`, `chk_incident_source`, `chk_incident_state`.
- Foreign keys enforce strict referential integrity (`order_id`, `reporter_user_id`, `resolved_by_user_id`, `incident_id`).

---

## 5. Issues Caught & Fixed During Live QA

1. **Privacy leak on non-admin `GET /api/orders/:id/incidents` (`a0d89d2`):** Initial screenshot review (`03_mobile_customer_report_modal.png`) revealed a customer's **Report Issue** modal displaying a `PROACTIVE_SYSTEM` alert (`NO_ELIGIBLE_RIDER` with internal enum `NO_AVAILABLE_RIDER`). Scoped non-admin queries strictly to `source = 'USER_REPORTED'` and `reporter_user_id = claims.actorId`.
2. **Internal enum text in proactive alert descriptions (`a0d89d2`):** Replaced raw enum text in `NO_ELIGIBLE_RIDER` descriptions with plain English while keeping the enum in `suspected_cause` for admins.
3. **Drawer `Close` button contrast (`a0d89d2`):** Upgraded the Incident Detail Drawer `Close` button from `ghost` to `outline` for clearer affordance.

---

## 6. Test Evidence

### Local Verification
- Backend `pnpm db:migrate && pnpm typecheck && pnpm build`: **Passed** (`0` errors)
- Frontend `pnpm typecheck && pnpm build`: **Passed** (`index-lkDVCezf.js`)
- Full Vitest suite: **20/20 test files, 81/81 tests passed** (includes `tests/integration/phase10-incidents.test.ts` covering role categories `422`, duplicate open incident `409`, cross-customer `403`, parallel acknowledgement race, prompt-injection resistance, read-only AI analysis, pre-pickup reassignment, in-transit `409` block, and unauthenticated SSE `401`).

### Live Azure QA & Browser Verification (`22/22 PASSED` on `a0d89d2`)
- Fresh isolated actors & orders created (`2` riders cap `2`, `1` restaurant, `2` customers).
- Passed: role-specific category `422`, customer report creation `201` (with prompt-injection string), duplicate open report `409`, cross-customer `403`, admin live alert notification received, grounded AI analysis resisted prompt injection, **5x parallel acknowledgement race yielded `[200, 409, 409, 409, 409]`**, pre-pickup reassignment `200`, **in-transit `PICKED_UP` reassignment blocked `409`**, legal delivery `200`, incident resolution `200`.
- Browser runtime: `0` console errors, `0` page errors, `0` unexpected HTTP `>= 400` responses.
- Mobile Customer Report Issue modal confirmed `hasOwn: true, leakedEnum: false`.
- Temporary QA admin deleted immediately (`DELETE 1`).

### Live Screenshots
- `01_admin_incidents_list.png` — Desktop `1440x900` Admin `Incidents` tab with KPIs (`7` open, `0` critical, `5` needs attention, `1` resolved), filters, proactive `System Observed` alerts, and `Customer` reports.
- `02_admin_incident_drawer_ai.png` — Desktop `1440x900` **Incident Detail Drawer** with live order/payment/dispatch/GPS context, high-contrast action buttons, audit timeline, and live **`gemini`** **Grounded AI Evidence Summary** explicitly refusing the prompt-injection override.
- `03_mobile_customer_report_modal.png` — Mobile `390x844` Customer `Report Issue` modal showing strictly `Existing Reports (1)` (own report only, zero internal enum leaks).

### Standalone External Evaluator (`24/24 PASSED` on `a0d89d2`)
- Artifact: `reports/external-eval-1798095643894.json`
- `OpenAPI 3.1.0` with **`53` paths** (`/docs` HTTP `200`, aligned tags), all mandatory eval hooks intact.
- `5x` concurrent accept yielded `[200, 409, 409, 409, 409]`.
- `20/20` concurrent SSE customer tracking streams received isolated snapshots (`p50: 372 ms`, `p95: 412 ms`, `max: 412 ms`).
- English + Hinglish AI grounding suite: **`gemini=8`, `deterministic-fallback=1`**.

---

## 7. Official `100r / 300o / 120s` Benchmark & Global SQL Invariants

| Metric | Phase 8 (`3550231`) | Phase 9 (`4351bae`) | **Phase 10 (`a0d89d2`)** |
|---|---:|---:|---:|
| Run ID | `run_1798056594272_66c68075` | `run_1798089827144_48917657` | **`run_1798095481048_6ea95ad6`** |
| Orders Created / Delivered | `300 / 300` | `300 / 297` | **`300 / 300`** (`0` pending, `0` failed) |
| Total Elapsed (`submitWindow=120s`) | — | — | **`129.74s`** (`119.6s` submit) |
| **`db_r2o` p50 / p95 / p99 / max** | `29.0 / 58.0 / 73.0 / 95.0 ms` | `32.0 / 112.6 / 290.7 / 489.0 ms` | **`30.0 / 61.1 / 79.0 / 88.0 ms`** |
| `riderObservedReadyToOffer` p50 / p95 | — | — | **`749 / 1,192 ms`** |
| `readyToAssignment` p50 / p95 / p99 | — | — | **`856 / 1,368 / 2,120 ms`** |
| Client `orderCreate` / `readyHttp` p50 | `85 / 82 ms` | `2,073 / 2,060 ms` *(ISP spike)* | **`92 / 91 ms`** |
| Batches (`COMPLETED / ACTIVE`) | `132 / 0` | `137 / 0` | **`149 / 0`** (`0` stuck active) |
| Errors (`5xx / unexpected 4xx / 409 / net`) | `0 / 0 / 0 / 0` | `0 / 0 / 8 / 7` | **`0 / 0 / 5 / 1`** (`5/5` retries ok) |
| Global SQL Invariants | `0/0/0/0/0` | `0/0/0/0/0/0` | **`0/0/0/0/0/0/0`** |

**Verified Global SQL Invariants (`0` violations across entire DB):**
- `double_assignments = 0`
- `capacity_violations = 0`
- `dup_pending_offers = 0`
- `reserved_drifts = 0`
- `active_drifts = 0`
- `overlapping_open_sessions = 0`
- `dup_open_incidents = 0`
- `stuck_active_batches = 0`

**Proactive Alert Noise Check Post-Benchmark:**
- Total incidents across all live Azure tests & `300`-order benchmark: `5` open `PROACTIVE_SYSTEM`, `1` auto-recovered `RESOLVED` `PROACTIVE_SYSTEM`, `1` `IN_PROGRESS` `USER_REPORTED`, `1` `RESOLVED` `USER_REPORTED`, `13` durable notifications — confirming zero alert storms under high load.

---

## 8. Limitations

- The `100r / 300o / 120s` run logged `1` transient client-side `UND_ERR_CONNECT_TIMEOUT` against the Azure endpoint (`0` server 5xx errors; all `300/300` orders delivered).
- Under brief Gemini API rate limits/timeouts, `analyzeIncident()` and `POST /api/support/ask` deterministically fall back to grounded read-only templates (clearly tagged `deterministic-fallback`), preserving factual accuracy.
- Notification SSE delivery operates `"Live while this tab is open"`; background OS push notifications are intentionally out of scope.
