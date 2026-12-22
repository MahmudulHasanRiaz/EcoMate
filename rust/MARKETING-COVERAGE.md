# Marketing coverage (wave 7 lane A)

Node evidence: `apps/backend/src/marketing/*` on main `69d487c`
(controllers, connections/entities/funding/payment/attribution
services, dto, constants read directly).

## Implemented: 42 / 96 routes (SQL legs, compile/unit only)
- Platforms list (constants; `oauthEnabled:false` until OAuth
  availability leg — config-gated, never fabricated true).
- Connections: list (disconnected hidden default, hasActivity/
  canDelete, secrets stripped), get, update (non-token fields;
  token/name legs return 501), disconnect (token wipe + deactivate
  + audit; provider revocation NOT ported, metadata
  `providerRevoked:false`), remove (delete only zero ad accounts,
  else disconnect shape).
- Ad accounts: list paged, add, get, update, disconnect, remove
  (delete only no campaigns/funding/payments).
- Campaigns: list (ARCHIVED/DELETED OR-branches, search, adAccount
  filter), get, update. Enrichment (spend aggregates, assignments,
  suggestions, adSets/ads nesting) NOT ported.
- Insights / sessions / attributions / audit paged lists.
- Campaign aliases get/put (SystemSetting
  `marketing_campaign_aliases`, replace-whole-map).
- Entity products (campaign/adset/ad): list assignments (+product
  name), assign (dedupe, 1–100), unassign, singular set/clear
  (Node shape assignedProduct/assignmentSource/assignedProducts).
- Spend by level (insight group-by, Node shape; products list
  empty — assignments enrichment leg remains).
- Funding: list, summary (ledger group-by Node shape), confirm
  (draft-only, exact conflict message), archive, remove.
- Payments: list, get. Snapshot products list.
- Domain pure logic: parsePage exact messages, perPage clamp,
  totalPages, campaign status filter, entity level map, platforms
  constants (+ existing attribution window / ROAS bps).

## Honest 501: 54 routes (named legs)
- OAuth (10): authorize/callback/select/available/providers x2
  mounts + admin start/complete/pending — provider OAuth apps
  client, state, token encryption legs.
- Provider sync/status (14): ad-account sync/refresh/discover,
  campaign/adset/ad pause/resume/status, analysis sync — provider
  adapters (Meta/Google/TikTok), token decrypt, send-claim legs.
- Analysis (8): kpis/overview/intelligence/profitability/
  funding-pnl/campaign performance/recalculate/allocations
  rebuild — aggregate shape + allocation engine legs.
- Attribution/capture (2): capture, attribution rebuild.
- Suggestions/auto-assign (6).
- Funding money (3): create (ledger lot), post (journal),
  consume. Payments money (3): create, reconcile, post;
  credit-due position (1) lot valuation leg.
- Connection create/refresh (2): provider token validation +
  encryption. Snapshot rebuild (1).

## Gaps / unverified
- No live DB proof: SQL compile/unit only. Column shapes from Node
  services/repos; DDL verify owed at golden pass (e.g.
  MarketingDailyProductCost date/productId, SystemSetting
  conflict target (tenant_id,key), audit actorId NULL — actor
  extension not wired in this lane).
- Money numeric rendering via row_to_json (JSON number) vs Node
  Decimal — pin exact at golden; never float-computed here except
  spend totalSpend sum (Node also Number-sums; pin).
- Ad-account list hasActivity/canDelete enrichment omitted;
  campaign get enrichment omitted (above).
- Parity-ticked: 0.

## Wave 14 provider legs
Meta Graph client (v21.0): ad-account refresh/sync = token status
probe (/me), campaigns/ad-sets/ads pause/resume = POST status
PAUSED/ACTIVE. Token only via cipher decrypt seam (bin None =
honest 501); Google/TikTok honest 501 (Node factory parity).
Status route ({id}/status body shape) + analysis sync remain 501.
No live calls; parity-ticked 0.

## Wave 19 provider sub-lane B (OAuth + analysis)
Implemented (compile/unit only, no live calls, parity-ticked 0):
- OAuth 10/10 routes (both mounts): providers (console apps fetch,
  fail-closed booleans), authorize + admin start (alias resolve,
  returnTo safety, HMAC state 15m, Meta/Google/TikTok authorize
  URLs), callback (exact pre-checks, cipher-None honest 501 before
  exchange, exchange all 3, connection upsert/reconnect + audit,
  success HTML / pendingId redirect / oauth_error redirect),
  available + pending (live list annotated existingState), select
  + complete (live revalidation, advisory-lock apply tx,
  re-enable, skipped reasons).
- outbound/marketing.rs: apps parse/configured/availability,
  authorize builders, state sign/verify, token/account parsers,
  exchange/list/refresh/revoke HTTP legs (secrets in body/header
  where provider allows; TikTok advertiser/get keeps Node query).
  COORDINATOR: add `pub mod marketing;` to outbound/mod.rs
  (temporarily wired locally for gates, reverted before finish).
- Discover ad accounts, connection create (Meta manual-token
  validation; Google/TikTok/LinkedIn Node 400), connection
  refresh (console apps, Meta SystemSetting fallback, else null).
- Entity status body x3 via meta_set_status with claim flip /
  revert / audit; pause/resume now resolve provider entity id per
  level (campaign/adset/ad) + AdAccount/platform-slug joins fixed.
- Analysis 7/9: kpis, overview (bucket series), intelligence,
  profitability, funding-pnl, campaign performance, recalculate
  (delete+rebuild daily summaries one tx). Exact Decimal sums;
  f64 only Node-pinned round2/ratios.
Still honest 501: analysis sync, allocations rebuild (allocation
engine), suggestions/auto-assign (6), attribution rebuild/capture,
funding/payments money, credit-due, snapshot rebuild, webhooks.
Gaps: per-provider micro entitlement gate has no seam (guard
lane); cipher seam encrypts JSON-string token (Rust round-trip,
Node raw-string decrypt would see quotes — pin at golden);
apps fetch uncached (Node 60s cache); discover apply shape
approximates send-claim repo; no live DB/provider proof.

## Wave 20 attribution + capture sub-lane
Implemented (compile/unit only, no live DB proof, parity 0):
- POST /api/marketing/capture: sessionToken upsert with Node
  merge semantics (incoming || existing || null; visitorId
  NOT merged, dto ?? 'anonymous'; endedAt cleared), click-id
  precedence clickId>fbclid>gclid>wbraid>gbraid>msclkid>
  ttclid>twclid>igshid into generic clickId, campaign matched
  at capture (exact provider id/name -> case-insensitive ->
  operator alias, deletedFromProvider=false), trusted-proxy
  XFF walk for ip (never leftmost; TRUSTED_PROXIES extras and
  direct-peer IP not wired), one tenant tx + advisory lock.
  Public/storefront rate limit stays guard layer's leg.
- POST /api/marketing/attribution/rebuild: gap-fill only
  (kind SALE, NOT EXISTS OrderAttribution, oldest first, cap
  500, fromDate T00:00:00Z / toDate T23:59:59Z, no default
  window — Node comment says 30d but code has none), snapshot
  mapping (utm.* + clickIds spread last), resolution order
  session 95/40 -> click_id 90/30 (most recent session) ->
  utm 80 (sourceType ad) / 65 -> ad-target campaign 70 ->
  ad-only 50; ad/adSet from session else utm_content/
  utm_term provider ids; exactly-once (existing = no-op);
  whole rebuild one atomic tenant tx + advisory lock
  (Node: per-order txs). Response {scanned, attributed}.
- Still honest named 501: analysis/allocations/rebuild
  (allocation engine) and snapshots/products/rebuild
  (product snapshot engine) — separate Decimal-money legs,
  not this engine; no float money introduced.
Gaps: no live DB/golden proof (enum cast, SystemSetting
value shape — parser accepts Node JSON-string, object, and
this crate's array form); invalid rebuild date = 400 (Node
Invalid Date 500); capture validation shape for missing/
mistyped fields is axum 422, not class-validator body.

## Wave 23 marketing lane (funding/payments/suggest/webhook/snapshot)
Node evidence fetched via GitHub connector (main): funding
controller+service, payment controller+service, consumption
service, webhooks controller, analysis controller, snapshot
controller+service, allocation service, entities
controller+service. Then GitHub 429 = hard stop for that
source: dto/marketing.dto.ts, marketing.constants.ts (account
codes + WEBHOOK_*_SETTING keys), marketing-sync.service.ts,
marketing-allocation-drizzle.repository.ts and pinned/secret
repo column shapes were NOT read. No values guessed from them.

Implemented (compile/unit only, no live DB proof, parity 0):
- Funding create (draft entry + ledger lot, one tx; Decimal
  HALF_UP 2dp currencyAmount/computed base; platform slug
  copied type-preserving from connection), post (confirmed-only,
  period rules, promotional = no journal, Dr Marketing Prepaid /
  Cr funding account, audit; exactly-once FOR UPDATE + journal
  + status flip one tx), consume (FIFO paid-before-promotional
  text order, MarketingConsumption rows, accrual Dr Expense /
  Cr Prepaid + threshold Dr Expense / Cr Payable journals,
  period missing/closed skips journal only per Node; whole
  consume one tx vs Node per-row txs).
- Payments create (provider-id conflict, source account
  default), reconcile (rate 4dp HALF_UP), post (Dr Marketing
  Payable / Cr source, exactly-once), credit-due (lot-valued
  paid credit, threshold-journal campaign-description due
  minus reconciled payments, Node shape, Decimal).
- Suggestions x3 + auto-assign x3 (landing_url 0.95 /
  entity_name 0.8 / attributed_orders mix >=3, assigned
  excluded, auto applies >=0.9 source=auto).
- Snapshot products rebuild (per-day Decimal aggregation from
  allocations x ProductMarketingCost x OrderItem, upsert on
  tenant/product/date; spend 4dp, money 2dp HALF_UP).
- Webhooks/meta GET verify (subscribe echo, else 409
  'Verification failed') + POST intake (HMAC-SHA256 over raw
  body, fail-closed 401 'Invalid signature', 10-min identical
  payload dedupe, MarketingRawPayload store). Secrets from
  SystemSetting candidate keys, constant-time, never logged.
Remaining honest named 501 (2 routes):
- POST /api/marketing/analysis/sync (sync service evidence
  blocked by 429; provider sync + queue seam absent).
- POST /api/marketing/analysis/allocations/rebuild
  (allocation repository evidence blocked by 429; mode/weights/
  rounding unverified — not guessed with money).
Conditional honest 501 inside implemented money routes:
marketing prepaid/payable/expense account absent by Node name
(ensure-create code constants unverified) — fails before any
mutation, tx rolls back. Webhook sync enqueue (ad_account/page)
has no queue seam in MarketingState: intake stores + dedupes,
enqueue leg remains (not faked as done).
Gaps: DTO validation shapes (axum 422 vs class-validator),
fundingType/platform/status enum column types, assignment
confidence column not written, allocatedSpend/allocationRatio
column names from snapshot service only, webhook setting key
names are candidates (fail-closed if wrong), actor/createdBy
NULL (actor extension not wired), analytics cache invalidation
on consume absent, no live DB/golden proof.
Counts: 96 routes; generic not_yet mounts 16 -> 0; named 501
2 (above); implemented-or-conditional 94. Parity-ticked: 0.

Gate (wave 23 lane): cargo clippy -j1 -p ecomate-api -- -D warnings exit 0; cargo test -j1 -p ecomate-api marketing exit 0 (12 passed). No push.

## Wave 26 last 2 named 501 (analysis sync + allocations rebuild)
Implemented in wave26-marketing/rust, not pushed, parity 0.
- allocations/rebuild: full allocation engine (handlers_allocation.rs)
  per alloc-repo.ts SQL truth; mode setting, weighted dayRate,
  HALF_UP 4/2/6dp, upsert + ProductMarketingCost replace.
- analysis/sync?force: Meta leg full (handlers_sync*.rs +
  integrations outbound/marketing_sync.rs): campaigns/adsets/ads/
  insights, consumption FIFO, allocation run wired to engine,
  sync status marks, console-disabled pause. Google/TikTok =
  per-account skipped (adapter absent), cipher absent = 501,
  per-provider micro entitlement seam absent, analytics-cache
  invalidation seam absent. No live DB/Meta proof.
- Gates integrated copy: fmt 0, clippy -j1 api+integrations 0,
  tests api marketing 18 + integrations marketing 7 pass.
