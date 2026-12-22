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

## Wave 9 lane C — content/console/media/leads SQL legs

Node evidence: main 69d487c. Content sources read directly
(blog/case-studies/client-reviews/landing-content controllers,
services, drizzle reads/writes, DTOs, constants) EXCEPT
landing-content.service.ts + public-landing-content.controller.ts.
Console-inbox/media/leads/ad-dispatch sources: GitHub MCP
returned HTTP 429 mid-fetch (hard stop honoured, no retry via
another route) — those legs below use only pre-existing local
evidence (route table, dto rules, repo port specs).

Implemented (real handlers + SQL, parity-ticked 0):
- Content 39/40: blog posts/categories/tags admin CRUD +
  public list/categories/by-slug (visibility = live +
  effectively published, scheduled on-read, auto slug -2/-3,
  readTime auto, soft delete frees slug, category tree);
  case-studies CRUD + public published list/by-slug;
  client-reviews CRUD + public published list with
  effectiveFormat; landing-content list/create/update
  (expectedVersion conflict)/delete/publish (revision
  snapshot, cachePurged=false honest)/revisions/restore
  (forward-only version++)/health + public grouped
  (locale->section shapes, draft serves latest revision) +
  public legal blocks.
- Leads claim family 5/19: claim status, claim (conditional
  UPDATE, 90s TTL), heartbeat, release, force-open.
  Table "Lead" + response shape provisional (429).
- Console-inbox connect-intent: channel allowlist 400, then 501.

Honest 501: landing-cache purge 1 (SUPERADMIN gate kept,
external revalidate leg); console-inbox 26 (system-tenant
wiring/proxy + live-chat legs, sources 429); media 22
(PlatformMedia/storage/binary legs, sources 429); leads
remaining 14 incl. ad-dispatch 3 + public create.

Gaps: no live-DB proof (SQL compile/unit only; column shapes
from Node drizzle specs, verify at golden); media-field
resolve/legacy derive approximated (thumbnail fallback);
landing grouped/health/publish shapes provisional (service
429); DTO validation messages approximate except slug/key/
scheduled messages copied; audit purposes approximate;
console/media/leads per-handler role verification still owed
(default READ/WRITE pattern kept).

## Wave 11 lane B — media/console-inbox/leads SQL

Node evidence: leads controller + dto/* + lead-contact +
leads.drizzle.ts + specs read directly (main 69d487c); GitHub
then returned HTTP 429 (hard stop honoured) — leads.service.ts,
media/*, console-inbox/*, ad-dispatch/* sources NOT read this
lane (wave-9 local copies were empty placeholders).

Implemented (parity-ticked 0, no live-DB proof):
- Leads 16/19 total (11 new): list (buildWhere parity: invalid
  status ignored, escaped ILIKE, overdue terminal rule, page/
  limit clamps, expired-claim masking), detail, assignees,
  CSV export (SUPERADMIN/BILLING, cap 10000, filename shape),
  status/assign/follow-up/notes/convert triage mutations
  (TRIAGE roles incl SUPPORT, claim-holder 409 guard, assignee
  ACTIVE+triage validation, notes trim/clear, convert sets
  WON + tenant link), claim-request (LeadClaimRequest insert),
  public create (DTO validation + contact classify + insert;
  captcha/rate-limit/mail/ad-dispatch legs NOT ported).
  Claim-status corrected to Node shape (holderName/isHolder/
  pendingRequests, expired masked); force-open SUPERADMIN-only
  (was WRITE_ROLES); claim mutations TRIAGE roles.
- Media 0/22, console-inbox 0/26 implemented this lane:
  sources 429-blocked; guessing PlatformMedia/storage/binary
  or system-tenant proxy shapes would fake parity — honest
  501 kept (connect-intent channel validation pre-existing).

Honest 501: media 22, console-inbox 26, ad-dispatch 3.
Gaps: leads.service messages/shapes provisional where specs
don't pin them (list envelope {data,total,page,limit}, CSV
column set, claim-request response, public-create source
default + side-effect legs, export audit record shape);
no SQL run against live Postgres; media/console per-handler
roles still default pattern.
