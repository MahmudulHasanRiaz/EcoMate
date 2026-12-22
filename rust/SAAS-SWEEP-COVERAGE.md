# SaaS-api sweep coverage — wave 5 lane C

Node evidence: main `69d487c`, inventory routes.csv (saas-api 380).
Batch 5 lane A registered 146 (tenants/plans/subscriptions/
settings/operators/internal). This lane registers the remaining
**234**, so all **380 saas-api routes are now registered**.
Parity-ticked: **0 new** (no live DB/golden diff yet).

## Billing overlap reconciled
Old `billing::routes()` skeleton (pricing 46 + billing 34, never
merged) deleted. Pricing 46 now lives in `pricing::router` and is
merged; billing 34 stays in `subscriptions::router` (GET
subscriptions ported there). No duplicate route registrations;
full-router assembly test proves no matchit panic. Bin duplicate
`/api/health` removed (platform ops module owns it; bin keeps
live/ready). Also fixed 7 missing settings GETs from lane A
(inbox-channel-apps/marketing-attribution-apps/oauth/saas-sms/
saas-smtp/shopify-oauth/sms-gateway) — handler-ref count now
380 = inventory.

## Modules registered (route counts)
pricing 46, content 40 (blog 16 + case-studies 7 + client-reviews
6 + landing-content 11), console-inbox 26, media 22, leads 19
(leads 16 + ad-dispatch 3), plan-changes 15, domains 13, balances
10 (email 5 + sms 5), signup 7, usage 6, features 5,
external-stores 5, jobs 5, auth-me 4, own-tracking 4, audit 3,
ops 4 (health/metrics/observability/search). Total 234.

## Role gates (Node controller evidence)
GET = READ_ROLES (SUPERADMIN/BILLING/SUPPORT); mutations =
WRITE_ROLES (SUPERADMIN/BILLING); commercial-config + rate-cards +
basket writes and domains-config PATCH = SUPERADMIN only; domain
recheck = SUPERADMIN/SUPPORT/BILLING; audit export =
SUPERADMIN/BILLING; public routes ungated; internal routes
service-token fail-closed; auth-me any operator incl. READONLY.
Modules whose controllers were not individually read (content,
console-inbox, media, plan-changes, external-stores internal,
own-tracking) use the same default pattern — verify per-handler
at SQL-leg landing (named gap).

## Implemented beyond registration
- Pure logic + golden tests per module (dto.rs): commercial-config
  lifecycle + rate-card two-person publish (Node-exact messages),
  signup slug/token/availability reasons, lead claim lock (90s),
  content slug/slugify, hostname shape, credit adjust/top-up,
  usage override keys, channel allowlist, media folder shape,
  plan-change action gates (provisional vocabulary), claim lease,
  job/event names, role vocabulary, features kind, audit export
  format, search q bounds.
- Real handlers: GET /api/health (DB ping, 2s budget, degraded
  503; domains block not yet ported), GET /api/auth/me (operator
  id/role, shape provisional), signup subdomain-availability
  invalid/reserved answers (Node 200 shape; valid slug taken-check
  501), signup verify malformed-token 400, features kind 400,
  audit export format 400, search q 400. Everything else honest
  501 after its role gate — never fake.

## Remaining / unknowns (honest)
1. All SQL legs: every module repo.rs is a port spec only.
2. Signup create/verify/resend are secret + exactly-once legs
   (password/token hashes, mail, provisioning) — pinned in Node,
   must not be approximated.
3. Plan-change status vocabulary provisional; console-inbox
   system-tenant wiring + live-chat rate limits; media storage/
   secret config; pricing margin/basket/commercial cascade SQL;
   balances ledger tx; usage metering refresh.
4. Health domains block, auth-me profile shape, search/metrics
   aggregates not ported.
5. Per-handler role verification for default-pattern modules.
