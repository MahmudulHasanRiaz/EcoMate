# Feature-flag residuals — Lane B3 audit (2026-12-25)

Scope: `rust/crates` only. Not edited (per lane rule):
`settings/handlers_public.rs`, `entitlements/handlers.rs`.
Not pushed, not deployed. No live-DB proof in this lane —
unit tests + compile only.

## Fixed

### 1. Inbox webhook ungated — DONE
`inbox_extra/handlers_webhook.rs`: `binding_ingest` now checks
the tenant's channel micro (`inbox_facebook/instagram/whatsapp/
tiktok`, prerequisites via `guard::can_use`) against the
platform registry snapshot (`GET {PLATFORM_API_URL}/internal/
tenants/registry`, same effective features the guard enforces:
plan + add-ons + unlocks + per-tenant overrides applied last,
payment-pending = empty, system tenant = all inbox micros).
60s cache; failed refresh serves stale; never fetched = fail
closed (drop, still `received=true`, same as binding miss — no
provider retry storm, no plan oracle). Applies to Meta,
WhatsApp and TikTok ingest (all go through `binding_ingest`).
Hub verification (GET) stays ungated: it only proves the verify
token, ingests nothing, and Meta needs it to (re)subscribe.
Test: `registry_entitlement_gate`.

### 2. Overview counts ungated — DONE
`inbox/handlers.rs` + `inbox/repo.rs`: `GET /api/inbox/overview`
(route meta already requires `admin_unified_inbox`) now filters
every aggregate — byStatus, byChannel, byConnection, unread/
awaiting/unassigned/mine — to `entitled_channel_values(ctx)`
(same filter conversation list already used). Unentitled
channels report 0 in `byChannel` (shape kept for the frontend);
internal console overview uses the system tenant = all channels,
unchanged.

### 3. Bridge meta/tiktok/ga4/googleAds hardcoded entitled — DONE
`stores/handlers_bridge_config.rs`: `entitled` now reports
`integration_meta` / `integration_tiktok` / `integration_ga4` /
`integration_google_ads` (clarity already did). Unentitled =>
`enabled=false` and ids/codes/labels/destinations withheld
(meta pixelIds/destinations, tiktok pixelCode, ga4
measurementId+serverEvents, googleAds conversionId/label/labels),
matching the clarity leg and `settings/handlers_storefront.rs`.
Test: `bridge_platform_needs_entitlement_and_config`.

### 4. Worker marketing sync seam — DONE
`ecomate-worker/.../bodies_marketing/sync.rs`: per-account
provider micro gate (`attribution_meta/google/tiktok`, parent
`marketing_attribution`, `*` satisfies) over the platform
registry snapshot (60s cache, stale-on-outage). Unentitled
account = skipped result with reason (api `analysis_sync`
parity — that leg was already gated; its stale "no seam"
comment corrected). Registry never fetched / unconfigured =
retryable error (501 shim -> `ProcessError::Retryable`), never a
silent ungated sync. No accounts = no fetch. Providers with no
catalogue key (LinkedIn) stay ungated, api parity.
Test: `registry_provider_gate`.

### 5. Unknown gateway codes — DONE (fail closed)
`payments/handlers_gateways.rs`: unknown code/type is now
not-entitled everywhere — filtered from public/admin/options/
payment-form lists, 403 on create/upsert/find-one (disabling an
existing row via `enabled=false` still allowed). Custom
manual-type gateways still ride `gateway_manual`.
`payments/handlers.rs` create-payment: unknown code does one
type lookup; manual-type + `gateway_manual` passes, anything
else 403. `orders/create.rs` guest checkout: explicit unknown
code fails closed, with the configured gateway's type honoured
(`guest_payment_catalog` now also returns `PaymentGateway.type`)
so custom manual gateways keep working when entitled.
Even a `*` plan cannot entitle an unknown code.
Test: `unknown_gateway_fails_closed`.

### 7a. offline_conversion assumptions — PARTLY DONE
Already gated before this lane: tracking source-policy GET
(mask) + POST (403 on enable, disable allowed), settings
`set_key` (403). Fixed here:
- `settings/handlers.rs` generic dump now strips unentitled
  integration + offline keys (meta/tiktok/ga4/clarity/
  googleAds/offline_conversion), not just clarity.
- `set_key` now allows turning an offline switch OFF without
  the micro (downgrade path, source-policy parity); turning on
  still 403s.
Tests: `tracking_keys_stripped_when_unentitled`,
`gated_feature_mapping`.
Assumption left documented, not changed: the category set
POS/MANUAL/INCOMPLETE_CONVERSION = offline_conversion
(`tracking/handlers.rs:is_offline_category`) is inferred from
the `tracking_send_*` key names; no Node source in this repo
confirms INCOMPLETE_CONVERSION belongs to offline_conversion
rather than admin_incomplete_orders. Changing it either way
without Node evidence risks un-gating a paid micro or breaking
a paid tenant, so it stays and is named here.

## Not fixed — documented with evidence

### 6. two_factor_auth not gated — NOT DONE, product conflict
Evidence: `two_factor_auth` exists only in the catalogues
(`guard/feature_catalogue.rs:106`, `plans/catalogue.rs:106`);
`grep two_factor_auth crates bins` finds no gate anywhere.
MFA policy now exists as a separate axis
(`ecomate-core/src/mfa_policy.rs`: Required/Optional/Disabled
per platform+tenant role, platform force for owner/admin;
enrolment/disable enforcement in `ecomate-auth/src/mfa.rs` +
`two_factor.rs` `enable_forbidden`/`disable_forbidden`;
tenant policy endpoint `settings/mfa.rs`).
Why not hard-gated here: if a plan lacks `two_factor_auth`
while policy (tenant or platform-forced) says Required, gating
enrolment locks the user out with no way to comply; gating only
the policy endpoint leaves enrolment open. Which axis wins —
plan feature vs MFA policy vs platform force — is a Boss
product decision, and Boss's standing rule is MFA
Required/Optional/Disabled fully working on every surface,
never bypass enrolled. Recommendation: treat `two_factor_auth`
as always-included (remove from paid gating / grant in every
plan) OR gate only Optional self-enrolment when policy is
Optional and feature unheld, never Required/platform-forced.
Needs Boss decision before code.

### 7b. admin_incomplete_orders assumptions — NOT DONE, ambiguous owner
Evidence: bridge incomplete capture is gated on
`admin_incomplete_orders` (`handlers_bridge_companion.rs:357`,
config companion force-off `handlers_bridge_config.rs:228`),
while every admin checkout-lead route requires
`admin_checkout_leads` (route_meta_table: GET/PATCH/POST
`/api/checkout-leads*`), and public `POST /api/checkout-leads`
(storefront capture) is public with no feature in route meta.
Both micros depend on `admin_orders` only. Which micro owns
storefront lead capture vs external-store incomplete capture
is not provable from this repo (no Node source); gating the
public POST on either could silently stop lead capture for
tenants holding only the other. Left as-is, named here.
Recommendation: confirm against Node
(`checkout-leads` controller + store-bridge companion) which
micro each capture path checks, then gate public POST to match.

## Residual risks of the fixes
- Webhook/worker registry gates add a platform dependency:
  first-ever fetch failure drops webhook ingest / retries
  marketing sync (fail closed). Stale cache covers outages
  after first success. Verify `PLATFORM_API_URL` +
  `INTERNAL_SERVICE_SECRET` are set in tenant-api and worker
  staging env before deploy (webhook binding resolve already
  needs both, so tenant-api is proven-configured by existing
  ingest; worker marketing already fetches OAuth apps from the
  same base).
- Bridge config: external stores of tenants without the
  integration micros will now receive `entitled:false,
  enabled:false` and no pixel ids — intended, but a visible
  behaviour change for any tenant relying on the old hardcoded
  true without the micro in plan.
- Unknown-gateway fail-closed: any tenant with a configured
  non-manual gateway whose code is not in the known list loses
  it from lists/checkout until the code is mapped. Known list:
  bkash, nagad, rocket, sslcommerz, surjopay, aamarpay,
  piprapay, cash/cod, bank/manual (+ manual type).
