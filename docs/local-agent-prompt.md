# Local Agent Prompt — Tenant Admin Redesign

Boss: copy the block below to your local AI agent after it clones the
repo. It is intentionally short; the detail lives in
`docs/tenant-admin-redesign-spec.md` and
`docs/remaining-work-roadmap.md`.

```text
Clone github.com/MahmudulHasanRiaz/EcoMate and work on branch `staging`
only (never main, never a new branch, never deploy production).

Task: tenant admin (apps/admin) console-like redesign, per
docs/tenant-admin-redesign-spec.md — read it fully first, plus
docs/architecture-governance.md and
docs/remaining-work-roadmap.md for state/do-nots. Priority: (1) sidebar
fully premium/UX (groups, +/− only, no chevrons, no clipping/truncation,
Landing Pages stays in GROWTH outside Sales Channels), (2) overall shell
look matching the SaaS console (apps/platform-admin is reference, do not
redesign it), applying the Sales Channels optimisation pattern,
(3) note every inner-page UI gap in the spec §9 gap log (fix later is OK,
noting is mandatory).

Hard rules: architecture governance is binding — whole project stays
organised, feature-first boundaries, one shared core (no duplicated
helpers/types/rules), explicit contracts/versioning (no silent
breaking changes; field Flutter apps keep working), tenant isolation
by construction, future-proof/easy-maintenance/scalable design
(governance §10: capacity targets, queues/backpressure/idempotency,
caching, DB indexes/pooling, tenant fairness/rate limits,
observability/SLOs, failure isolation, rollback, backups/DR,
security/abuse, cost guardrails, load/soak/chaos proof before
launch — "works at test volume" is not done; DB guide §11:
extensions only where/when justified, tenant-first indexes,
EXPLAIN proof, concurrent migrations, vacuum/unused-index care);
never break the structure to move faster — if it cannot fit, stop
and report instead of improvising. Drop/rename/re-route nothing; keep every route, feature gate
and permission; radius 4/2/6px; tenant brand accent with contrast in both
themes (no white-on-white); theme-aware logo; one language per page;
searchable dropdowns over ~5 items; unconfigured features built
conditionally, never skipped; no Capacitor/PWA revival (storefront PWA
stays); no secrets in commits.

Before finishing run the full gates: apps/admin `npm run typecheck`,
`npm run build`, `npm test` (bare `tsc --noEmit` checks nothing — do not
use it as proof); backend Jest if backend touched; grep old expectations
for changed behaviour. Fix failures, do not stop at a red build.

Commit to staging with a clear message and report: what changed,
which contracts/structure it touches, gap log
entries, exact gate results, and anything you could not verify.
Update docs in the same commit when structure/contracts/decisions
change. Muse
will review, redeploy staging, and live-verify afterwards.
```


## Current round — CommandCode (2026-12-04)

The next code round is roadmap §0.2, assigned to CommandCode:
shipments `allowedTransitions` contract fix, compose
`AUTH_TENANT_PRIMARY_DOMAIN` empty default (registry-first),
Capacitor/mobile/PWA final sweep (preserve storefront PWA + Flutter
downloads), notifications delete-confirm regression test, then
Desktop Packing foundation if cleanup is green. Chats demo: do not
delete without Boss decision. Local tested, errorless push; full
gates for every touched app including Flutter analyze/test.
