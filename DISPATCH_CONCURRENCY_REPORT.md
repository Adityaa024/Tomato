# Tomato Live — Dispatch Concurrency & Location Report (Phase 11)

**Target:** `https://tomato-live.centralindia.cloudapp.azure.com` (`99c8548`)  
**Local Suite:** `20/20` Vitest files, `81/81` tests passed

## Live Adversarial Verification Results

| Scenario | Evidence | Status |
| --- | --- | --- |
| `READY` returns async (never assigns inline) | HTTP `200`, `76 ms`, `assigned_rider_id: null` | **PASS** |
| Nearest eligible rider receives offer | Closest fresh rider offered first | **PASS** |
| `5×` concurrent accept race | Exact statuses: `[200, 409, 409, 409, 409]` | **PASS** |
| Full-capacity nearest rider skipped | Cap-1 rider at `1/1` skipped; mid-distance rider offered | **PASS** |
| `30s` offer timeout & cascade | Ignored offer expired; late accept rejected `409`; cascaded to `dr2` | **PASS** |
| Cancel during pending offer | Succeeded `200`; `reserved_count` decremented cleanly | **PASS** |
| Rider silent `>60s` offline detection | Silent `64s` rider received **NO offer** | **PASS** |
| Rider reconnect recovery | Fresh ping immediately restored eligibility & delivered waiting offer | **PASS** |
| Route-compatible 2-order batching | Shared `batch_id` assigned (`ac9c2474-fb32-4c48-bec1-0fbfe5e67cff`) | **PASS** |
| 3 fresh `100r / 300o / 120s` runs (`900` orders) | `db_r2o p50: 31–34 ms`, `375 COMPLETED / 0 ACTIVE` batches | **PASS** |

## Post-Benchmark Global SQL Invariants (Zero Violations)

- `double_assignments = 0`
- `capacity_violations = 0`
- `dup_pending_offers = 0`
- `reserved_drifts = 0`
- `active_drifts = 0`
- `overlapping_open_sessions = 0`
- `dup_open_incidents = 0`
- `stuck_active_batches = 0`
