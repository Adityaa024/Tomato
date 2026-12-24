# Tomato Live — Submission Checklist (Phase 11)

- [x] **Public GitHub repository created after brief unlocked:** `https://github.com/Adityaa024/Tomato` (`public`, `MIT`, created `2026-12-21T15:38:30Z`)
- [x] **Primary live HTTPS deployment verified:** `https://tomato-live.centralindia.cloudapp.azure.com` (`HTTP→HTTPS 308`, valid Let's Encrypt cert)
- [x] **Fallback deployment verified:** `https://tomato-live-ic3o.onrender.com` (`/health 200 OK`)
- [x] **OpenAPI docs & JSON verified:** `/docs` (`200 HTML`), `/openapi.json` (`OpenAPI 3.1.0`, `53` paths)
- [x] **Exact mandatory contract verified:** `POST /api/orders`, `POST /api/orders/:id/status`, `POST /api/riders/:id/location`, `POST /api/riders/:id/offers/:offerId/accept`, `GET /api/orders/:id`, `GET /api/orders/:id/track`, `POST /api/eval/actors`, `GET /api/riders/:id/offers`, `POST /api/payments/webhook`, `POST /api/support/ask`
- [x] **`ENABLE_EVAL_HOOKS=true` & `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` configured server-side** (absent from live frontend bundle)
- [x] **Zero-trust security audit passed:** 4 roles, JWT tamper `401`, admin signup blocked `422`, cross-role `403`, SQLi safe, XSS safe, CSV formula safe, `413` oversized body, `422` invalid coords, `600/min` rate limits
- [x] **3 fresh `100r / 300o / 120s` Azure benchmarks completed:** Run #3 `300/300` delivered (`db_r2o p50: 32.0 / p95: 61.0 / p99: 90.0 ms`, `143` completed batches), `0/0/0/0/0/0/0/0` global invariants across all `900` orders
- [x] **50 concurrent SSE customer streams passed:** `50/50 ok` (`p50: 575 ms`, `p95: 650 ms`, `max: 679 ms`)
- [x] **AI grounding verified live:** `11/11` fresh states on real Gemini (`gemini=11, fallback=0`), EN & Hinglish, prompt injection resisted, `403` cross-customer, `404` invented ID
- [x] **Multi-viewport live browser QA passed:** `9/9` checks across `320×568` → `1920×1080`, light & dark modes, all 4 roles, `0` console/page/HTTP errors
- [x] **Git history & frontend bundle secret scan clean**
- [x] **Zero unnecessary third-party repo credits or local machine paths**
- [x] **Temporary QA admin accounts deleted from Azure PG**
- [x] **Complete walkthrough guide prepared:** `WALKTHROUGH_PREPARATION.md` (`78` code-grounded Q&As)
- [ ] **Owner final approval to submit competition entry** *(waiting on owner — NOT auto-submitted)*
