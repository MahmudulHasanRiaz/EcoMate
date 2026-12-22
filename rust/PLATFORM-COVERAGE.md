# Platform (saas-api) coverage — Batch 5 lane A

Node evidence: main `69d487c`, inventory routes.csv (saas-api 380
routes / 31 modules). This lane scope: tenants 28, plans 10,
billing/subscriptions 34, settings 33, users/operators 14,
internal 27 = **146 routes registered**.

## Ported (handler + repo SQL + role gate + audit-mandatory tx)
- Tenants: GET list (page/limit clamp, status allowlist 400
  "Unknown tenant status", search name/slug/ownerEmail ILIKE
  escaped, system excluded, domains/planVersion/subscription
  includes, verificationToken null never selected), GET summary
  (status counts + recent 8), GET detail (includes + _count).
- Plans: GET list/detail (+versions DESC, currentVersion=versions[0],
  price exact decimal text).
- Subscriptions: GET /api/billing/subscriptions (status allowlist
  400 "Unknown subscription status", search tenant/plan, meta).
- Settings: GET /api/settings + GET retention — PROVISIONAL shape:
  stored non-secret sections only (allowlist SQL, secret keys never
  selected). Node returns effective config (defaults merged,
  secrets masked) — merge/masking slice remaining.
- Operators: GET roles (names only; Node ROLE_MATRIX body
  remaining), GET list, GET detail (SUPERADMIN only).
- Internal: GET tenants/registry (exact SQL batches: tenants/
  domains/active add-ons/purchases; hosts VERIFIED/ACTIVE only,
  mainHost, redirectHosts, feature union plan+add-on+unlock,
  payment-pending = [], system synthetic inbox set + "EcoMate
  Support" plan), GET tenants/resolve-host (slug/custom, DELETED
  404, reserved 404, "host is required" 400), GET
  settings/organization-limit. Service-token timing-safe, empty
  token fail-closed.
- Registry computation (wave 5 lane A, Node main 69d487c):
  blockedAreas (blocking.ts resolve config/areas, R-4 sanitize
  order-preserving, system never blocked), quotaState (metering
  included, period, plan/settings posGraceOrders default 10,
  postpaid grant), trustedPostpaid (registryBillingState: '*'
  grant, round2, unpaid OPEN deposit invoices, published only
  enabled or depositHeld>0), effectivePricing (version pricing
  + price-column baseFee fallback, rate-tier latest wins,
  overrides base_fee/per_order_rate/minimum_monthly), limits
  merge (plan+overrides win, add-on raise-only x quantity,
  absent=unlimited), domains config (env bootstrap + stored
  PlatformSetting `domains` merge + normalise, derived hosts/
  URLs, edge-IP public filter). Subscription slice exact Node
  {status,trialEndsAt,currentPeriodEnd}.

## Registered honest 501 (never fake)
Tenants lifecycle/provisioning/export/domains/public-host (25),
plans writes + public (8), billing rest (33), settings writes +
secret sections + public (31), operators writes/invites/sessions
(11), internal rest (24).

## Remaining / unknowns (honest)
1. Registry computation landed wave 5 lane A (above). Remaining
   registry unknowns: no live-DB/golden diff yet (SQL compile/
   unit only; TenantLimitOverride.value type, PostpaidGrant/
   Invoice metadata shapes from Node reads); domain validate()
   boot gate + primaryHealthy probe state not ported (normalise
   only); feature:<key> pricing overrides parsed by Node but
   never reach registry output, skipped here.
2. Tenant detail includes invoices(20)/provisioningJobs(1)/
   externalStoreBindings not yet; summary status-count system
   tenant inclusion unverified vs Node tenantStatusCounts.
3. Subscription/operator column sets from Node reads; verify vs
   DDL (PlatformUser status/name columns, Subscription extra
   columns) at golden pass. No live DB proof yet — SQL compile/
   unit only.
4. Settings effective-config merge + secret masking + writes
   (in-tx audit) remaining; ROLE_MATRIX body remaining.
5. Guard chain: session guard must insert OperatorContext;
   401/403 message shapes provisional vs RolesGuard exact body.
6. Unlock purchase effect shape assumed effect.features[].
7. Out of lane scope (380-146=234): pricing 46, console-inbox 26,
   media 22, blog/leads 16+16, plan-change-requests 15, domains 13,
   landing-content 11, case-studies 7, signup 7, client-reviews 6,
   usage 6, email/sms-balance 5+5, features 5, external-stores 5,
   jobs 5, auth 4, own-tracking 4, ad-dispatch 3, audit 3,
   health/observability/metrics/search 1 each.
