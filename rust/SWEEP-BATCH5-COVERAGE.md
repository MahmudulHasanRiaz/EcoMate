# Sweep batch 5 coverage (wave 13 lane A)

Last small tenant modules + tenant billing/subscription proxy.
Node evidence: main via GitHub connector (controllers + services/
DTOs/repos fetched, no 429). tenant_id binds $n::uuid.
Parity-ticked: 0 (no live-DB proof this lane).

## Counts: 61 routes — 51 implemented, 1 partial, 9 honest 501

| module | routes | implemented | 501/partial |
|---|---|---|---|
| tenant_auth | 4 | 3 me/updateProfile/verifyEmail | changePassword central proxy leg |
| exchange | 4 | 3 preview/readiness/findById | createFromOrder cascade (pre-checks exact) |
| refunds | 4 | 3 list/one/updateStatus | create money cascade (guards exact) |
| activity_logs | 3 | 3 | — |
| hr_schedule | 3 | 3 | — |
| import | 3 | 1 job status | import products/orders processing |
| pos_analytics | 3 | 2 overview/transactions | export.xlsx (ExcelJS seam) |
| scanner | 3 | 2 purposes/resolve | scan execute (+return-purpose resolve) |
| shipment | 3 | 3 | — |
| cache_purge | 2 | 1 version | purgeAll (cache/revalidate seams) |
| courier_extra | 2 | 2 search/summary (provider leg) | — (caches not ported) |
| delivery_areas | 2 | 2 (64 districts/554 thanas static) | — |
| tenancy | 2 | 1 resolve (registry snapshot) | registry refresh sync seam |
| cod_mismatch | 2 | 2 | — |
| permissions | 2 | 2 (302-key catalogue ported) | — |
| sales_channel | 2 | 2 | — |
| security | 2 | 2 | — (IP = direct peer ConnectInfo) |
| app_root | 1 | 1 Hello World! | — |
| search | 1 | 1 | — |
| observability | 1 | partial: HELP/TYPE + live pool stats | http/queue/alert/process samples (no registry) |
| rate_limit | 1 | 1 browser-check token | — |
| billing (tenant) | 6 | 6 platform proxy (tenant_domains pattern, PDF buffered) | — |
| tenant_subscription | 5 | 5 platform proxy | — |

## Named gaps
- Entitlements WS publish after billing coupon/proof +
  subscription create not ported (no publish seam in state).
- Central-auth mirror on profile update / verify-email skipped
  (Node warn-and-swallows; central copy can go stale).
- 501 routes run exact DTO validation + read-only pre-checks
  first and write nothing (exchange/refunds/import/scanner).
- observability: Node serves root /metrics; inventory path
  /api/metrics kept for coordinator/bin decision.
- Column types inferred from Node repos (EmploymentHistory.field,
  WeeklyOff.dayOfWeek, stock quantities, Account flags);
  verify at golden/live-DB pass. Money in full-row shapes is
  JSON number where Node Decimal string (exchange findById).
- Correlation headers on platform proxy not ported (same as
  tenant_domains). Import multipart: axum 2MB body limit,
  no RFC5987 filename*.
