# Parity Log — EcoMate Rust Backend

Rule: a module ticks only when ALL hold (PLAN section 3): golden diff 0
(routes/status/body/error-shape), permission matrix diff 0, money exact,
tenant-isolation probe pass, audit/side-effects equivalent, p95 not worse
than Node on same fixture. States: prepared / pushed / deployed-staging /
live-verified. Never "done" without proof.

## Main-branch fixes to port (rebase cadence)

| Date | Main commit | Fix | Rust ported? |
|---|---|---|---|
| | | | |

## Module ticks

| Module | Batch | Golden | Isolation | Money | p95 | State |
|---|---|---|---|---|---|---|
| scaffold (workspace/CI/Docker) | 0 | n/a | n/a | n/a | n/a | prepared |
| health endpoints | 1 | | | n/a | | |
| tenant resolution + entitlements | 1 | | | | | |
| catalog/settings (read-only) | 1 | | | | | |
| commerce core (products/orders/customers/stock/payments/courier) | 2 | | | | | |
| inbox/channels/realtime + worker queues | 3 | | | | | |
| money-heavy (accounting/payroll/commissions/settlement/reconciliation/analytics) | 4 | | | | | |
| platform/saas-api + provisioning/billing + migration feature | 5 | | | | | |
| auth service (LAST, separate gate) | 6 | | | | | |

## Poisha divergences pinned (Node float -> Rust exact)

| Date | Module | Case | Node | Rust | Boss reported |
|---|---|---|---|---|---|
| | | | | | |
