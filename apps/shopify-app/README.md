# EcoMate Shopify app

Shopify counterpart of the WooCommerce companion plugin
(`apps/wordpress-plugin/ecomate-companion`), built to the FINAL external-site
tracking model (`docs/external-site-tracking-model.md`, Boss 2026-12-10):

- **Pre-purchase events direct from the site** (browser web pixel + app-server
  mirror, shared `event_id`, `content_id` = SKU), no EcoMate billing for sends.
- **Purchase is NEVER sent by this app** — EcoMate sends it with the EcoMate
  order ID (instant/confirmed/delivered). `checkout_completed` is swallowed
  in the pixel and refused in the app server and bridge client.
- **Attribution travels with the order** (fbp/fbc/ttclid/gclid/UTM/ctx in cart
  attributes → order `note_attributes`).
- **Config source of truth is EcoMate** — pixel IDs, entitlement, guard rules
  are pulled via the signed store-bridge API; nothing is typed into Shopify.
- **Shopify built-in data sharing must be OFF** (see onboarding).

**Distribution: public App Store app** (Boss decision 2026-12-13 — public
listing, not custom-app-first; OAuth install, embedded home, GDPR webhooks).
Order sync is **not** duplicated here:
EcoMate backend already ingests Shopify orders/products
(`apps/backend/src/stores/providers/shopify.provider.ts`, webhooks
`orders/create|updated|delete`, `products/update`, status push).

## Layout

```
rust/bins/shopify-app/         Rust app server (axum + shopify_api crate:
                               OAuth/session/webhook/app-proxy/expiring tokens)
  src/auth_registry.rs         registry (AES-256-GCM, Node-format compatible),
                               settings, bridge client, operator HMAC
  src/domain.rs                config/events/guards/attribution/thank-you/districts
  src/commerce.rs              COD, order tracking, embedded home
extensions/web-pixel/          standard customer events -> platform beacons + server mirror
extensions/checkout-ui/        phone validation, block/restriction verdict, incomplete capture
extensions/checkout-validation/  Function: BD phone + synced hashed blocklist (non-Plus guard)
extensions/payment-customization/ Function: hide COD above ceiling
extensions/theme-app-extension/  attribution capture (cookies) + Clarity injection
cargo test -p shopify-app      Rust parity tests (59)
```

## Feature coverage vs Woo companion

| # | Woo companion feature | Shopify | Notes |
|---|---|---|---|
| 1 | Link/auth to EcoMate store | ✅ Done | storeId + bridge secret; app inert until linked |
| 2 | Config pull from EcoMate | ✅ Done | bridge `/config`, 5-min TTL, pushed to pixel settings + function metafield |
| 3 | Browser Meta/TikTok/GA4/Google Ads pre-purchase | ✅ Done | web pixel standard events, direct beacons, SKU content_id, consent-gated. Google Ads beacon is label-gated per event: EcoMate settings `tracking_google_ads_label_<event>` (page_view/view_content/add_to_cart/initiate_checkout/add_payment_info/search) populate bridge `labels`; unconfigured events stay inert and the Purchase label never reaches the pixel (a copy pasted into a pre-purchase field is dropped backend-side) |
| 4 | Microsoft Clarity | ✅ Done | theme extension (pixel sandbox cannot inject scripts) |
| 5 | Server pre-purchase events | ✅ Done | Direct senders (Meta CAPI per-destination/TikTok/GA4 MP) fed by bridge `/config` `serverCredentials` (canonical, verified on staging backend); `direct-unconfigured` reported honestly when no entitled token is configured in EcoMate. Opt-in `bridge` interim mode is EcoMate-metered, off by default |
| 6 | Consent / opt-out | ✅ Done | Shopify customer privacy + EcoMate consent-required flag |
| 7 | Duplicate pixel detection | ⚠️ Partial | Other web pixels + pixel script tags detected via API; built-in channel data-sharing toggle is **not API-readable** — mandatory manual onboarding check + warning |
| 8 | BD phone validation | ✅ Done | Plus checkout UI intercept + validation Function (all plans) |
| 9 | Phone/IP block check | ⚠️ Partial | Plus: live bridge verdict at checkout (app server uses the checkout-check request IP — no buyer-IP API in checkout). Non-Plus native checkout: validation Function checks the phone's SHA-256 hash against the synced blocklist snapshot in the `ecomate.guards` metafield (72h expiry, **fail-open when stale/missing**, re-synced every 6h + on demand; manual phone blocks only — no IP/suspended/restriction-count in a Function). COD popup form: live check on all plans |
| 10 | Order restriction — global | ✅ Done (Plus/COD form) | bridge `restriction-check` live verdict; cannot run inside a Function, so non-Plus native checkout does not get the count check |
| 11 | Order restriction — site_only | ✅ Done | app server counts this shop's recent orders (Admin API) when EcoMate defers |
| 12 | COD ceiling | ✅ Done | payment-customization Function hides COD + checkout warning banner |
| 13 | Incomplete checkout capture | ✅ Done | checkout UI capture + `checkouts/*` webhooks → bridge `incomplete-orders`; complete on `orders/create`. Webhook email/phone need protected-customer-data approval |
| 14 | Attribution attach to order | ✅ Done | Per-key `_ecomate_<key>` cart attributes → order `note_attributes`, the exact shape EcoMate ingest reads (`external-attribution.ts`, verified staging; JSON blob alone would be ignored) + blob for the app itself |
| 15 | Purchase suppression (EcoMate-only) | ✅ Done | refused at pixel, server, and bridge layers |
| 16 | Order/product sync, status push | ✅ Existing | EcoMate backend Shopify provider — reused, not duplicated |
| 17 | Order tracking (Shopify OR EcoMate number + phone) | ✅ Done | App proxy `/apps/ecomate/track`; EcoMate-number lookup needs backend tag/metafield write (see below) |

**Counts: 15 done (incl. 1 existing-backend), 2 partial, 0 not-possible.**

### Plan limits (correct, Boss-verified 2026-12-13)

| Surface | Plans |
|---|---|
| Checkout UI extensions — information / shipping / payment steps | **Plus only** (live verdict guard lives here) |
| Thank-you page UI extensions | All plans **except Starter** |
| Public-app Functions (validation, payment customization) | **Non-Plus included** (synced-blocklist guard + COD ceiling) |
| Theme extension / COD popup form + draft orders | All plans (live EcoMate check) |
| Web pixel | All plans |

Other platform limits: web-pixel sandbox (no DOM/cookies/script injection),
Functions have no network and no buyer IP, built-in data-sharing toggle not
exposed via API. Blocklist snapshot honesty: hashes keep plaintext numbers
out of Shopify, but a BD mobile space is small enough that a leaked snapshot
is brute-forceable — treat it as personal data (see protected data below).
Snapshot cap is 2,000 numbers (`truncated` is reported in sync/status, never
hidden); beyond that the Plus/COD live check remains authoritative.

## Setup — public App Store app

Boss/merchant-side steps (cannot be done from this repo):

1. **Connect the store in EcoMate first** (Sales Channels → Shopify) so the
   storeId + bridge secret exist and order sync already flows.
2. Create the app in the Shopify Partner/Dev dashboard as a **public** app;
   fill `shopify.app.toml` placeholders (client id, app host), deploy with
   Shopify CLI (`shopify app deploy`). Apply for **protected customer data**
   access (below) before listing — review needs the scopes' purposes.
3. Deploy this app server anywhere HTTPS (env from `.env.example`), set
   `APP_URL` + Shopify API key/secret. Merchants install via OAuth; the
   env-seeded single shop is for local/dev testing only. Before listing,
   replace the in-memory shop registry with durable storage (marked TODO
   in `app/server.mjs`).
4. Set checkout-UI + theme-block settings (`app_server_url`, shop domain),
   enable the theme app embed. On non-Plus stores the checkout-UI guard
   simply does not render — the validation Function + COD form carry the
   guard there; do not promise merchants the Plus live verdict on non-Plus.
5. **Turn Shopify built-in data sharing OFF**: Facebook & Instagram channel,
   Google & YouTube channel, TikTok channel, and Settings → Customer events
   — remove/disable their pixels. Leaving them on duplicates events and
   fires an instant Purchase outside EcoMate control. (Duplicate-tracking
   confirmation is required only to enable tracking, never to install or
   place orders.)
6. **Native checkout settings (verify in Shopify admin → Settings →
   Checkout):** set customer contact method to **Phone number or email**
   so email is optional for BD COD buyers (a store can otherwise force
   email — EnliveBD live test, 2026-12-13), and set **shipping address
   phone number = Required** so every native order carries a callable
   number. Note Shopify's native phone field is lenient: it accepts and
   auto-formats `017…`, `88017…`, `+88017…`, `0088017…` and bare `17…`
   on blur, rejecting only clearly-too-short input — it does NOT enforce
   BD operator prefix (013–019) or exact digit count. Strict BD
   validation is EcoMate's job: the validation Function (native checkout)
   and the COD popup form enforce it; EcoMate stores the canonical
   `+8801…` form regardless of what the buyer typed.
7. Sync config: `POST /api/admin/sync {shop}` (writes pixel settings +
   guard metafield incl. blocklist snapshot; response reports snapshot
   count/expiry/truncation). The server also re-syncs every 6h
   (`SYNC_INTERVAL_MS`). Check `GET /api/admin/status?shop=…` — resolve
   every duplicate warning; a stale/absent blocklist snapshot means the
   non-Plus guard is failing open.
8. Test on the store (see below). `SERVER_EVENTS_MODE` defaults to
   `direct` (tokens come from EcoMate config `serverCredentials`); only
   explicitly opt into `bridge` interim knowing it is EcoMate-metered.

### Scopes (least privilege; `shopify.app.toml` = `app/lib/shopify.mjs`, tested)

| Scope | Purpose |
|---|---|
| `read_orders` | site_only restriction count, attribution read-back |
| `read_draft_orders`, `write_draft_orders` | COD popup form creates/reads/completes draft orders |
| `read_products` | COD form variant/SKU/price lookup |
| `read_checkouts` | incomplete-checkout capture |
| `write_pixels`, `read_customer_events` | web pixel activation |
| `read_script_tags` | duplicate-pixel detection warnings |

Deliberately **not** requested: `write_orders` (order sync/status is the
EcoMate backend provider, separate credentials), `read_customers` (buyer
phone arrives via checkout/webhooks; no customer lookup needed).

### Protected customer data

`read_orders` / `read_checkouts` expose name, email, phone, address and
order details. A public app needs Shopify's protected-customer-data
approval (Partner dashboard: purpose, minimisation, retention, encryption
in transit/at rest, staff access) **before** those fields are released;
without it they arrive redacted/null and incomplete capture + site_only
phone counting degrade fail-open — never fabricated. Buyer IP
(`browser_ip`) and the hashed blocklist snapshot are personal data under
the same posture: collect only for block/restriction checks, retain only
as long as the order/lead record needs, never sell/share, honour the GDPR
mandatory webhooks (`customers/data_request`, `customers/redact`,
`shop/redact` — subscribed in `shopify.app.toml`).

## Testing

```bash
npm test    # node --test: phone, bridge signatures, event/Purchase guard,
            # attribution round-trip, guards, config, HMAC, function runs
npm run check
```

Live-store test checklist (staging tenant only, never production): pixel
events in Meta Events Manager Test Events with SKU content_ids and **no
Purchase** on thank-you; blocked phone refused at checkout on Plus (live)
AND on a non-Plus store (synced Function, fresh snapshot) and allowed
again after unblock + re-sync; stale snapshot fails open; restriction
verdict; COD hidden above ceiling; incomplete lead appears in EcoMate;
order `note_attributes` carries `_ecomate_attribution`; built-in sharing
OFF verified manually.

## Known integration gaps (full repo, outside this snapshot)

- **Blocklist source**: bridge `/config` emits the hashed snapshot only
  when `BlockedEntriesService.listBlockedPhones(limit)` exists (tenant-
  scoped manual phone blocks). Implement it in the full repo; until then
  `blocking.phoneBlocklist` is `null` and the non-Plus synced guard is
  inert (fail-open). Account-suspended customers and IP blocks are not
  in the snapshot by design (live check / ingest only).
- **Buyer IP pass-through**: the Shopify provider now requests
  `browser_ip,client_details` (plus `note_attributes`) in `fetchOrders`,
  annotates `buyerIp`, and exports `extractShopifyBuyerIp()`. Still
  needed in the full repo: `normalize-order.ts` calls the extractor on
  webhook + reconcile payloads and `store-order-ingest.service.ts`
  passes it to `ordersSvc.create(dto, buyerIp, …)` instead of
  `undefined`, so the ingest-side BLOCKED_IP flag can fire.
- **Google Ads label settings UI**: keys
  `tracking_google_ads_label_<event>` are read by the bridge config;
  the tenant-admin Tracking settings form must expose them (absent =
  inert). The Purchase label field must stay clearly separate.
- Companion settings arrive under `wordpressCompanion` key; a
  platform-neutral `companion`/`shopifyCompanion` key is preferred
  (this app already reads it first when present).
- Durable shop registry + job-driven sync before App Store listing
  (in-memory map today); credential reveal/rotation UX for storeId +
  bridge secret (shared with Woo).
## COD popup mode

Merchant selects `cod_popup` | `native` | `both` (EcoMate config
`companion.cod.mode` when the backend exposes it — see gaps; theme block
setting is the UI fallback, server config wins when reachable). Enable
**one** surface: the section block on product/cart templates **or** the
app embed (cart context, any page) — enabling both shows two buttons.
Block settings also carry district/thana required/optional/disabled and
the optional upsell (enable + variant ID + label; EcoMate
`companion.cod.upsell` is the alternative source).

Flow: popup validates BD phone (Bangla digits accepted) → lead capture
on valid phone (`POST /api/cod/lead`) → submit (`POST /api/cod/order`,
`Idempotency-Key` required) → server re-validates (thana must belong to
district when both enabled), prices variants via Admin API, captures/
refreshes the lead, runs the live EcoMate guard (block/restriction/COD
ceiling on the server subtotal; fail-open unless merchant
`cod.failClosed` or `FAIL_CLOSED=true`), creates + completes the draft
order `paymentPending`, closes the lead. Attribution rides draft
`customAttributes` as per-key `_ecomate_*` → order `note_attributes`.

Limits (honest): no shipping rate/discount/tax logic beyond Shopify
draft defaults (delivery charge is not added — merchant/future config);
draft orders can oversell (`availableForSale` is the gate, inventory is
not hard-checked); rate-limit + idempotency stores are in-memory per
instance (draft tag lookup is the cross-restart backstop; multi-instance
needs Redis/durable store); popup order does not clear the Shopify cart;
no email field, so no Shopify order-confirmation email unless EcoMate
sends one; block district/thana settings and EcoMate `cod` field modes
must be kept in sync by the merchant until EcoMate owns both (popup
applies the stricter of the two).

**Public App Store review risk:** creating orders outside Shopify
checkout via draft orders is the known grey area — reviewers may treat
a checkout-bypassing COD form as circumventing checkout extensibility /
Shopify Payments, and `write_orders` + protected customer data
(name/phone/address on drafts) need justification + approval. Custom-app
distribution avoids review; for public listing, expect scrutiny, keep
native checkout available (`both` mode), and be ready to gate the popup
behind review feedback. Also verify `draftOrderComplete` behaviour
(inventory, taxes, order emails, Plus/non-Plus) on the live test store.

## Thank-you / order-status config shape

EcoMate tenant admin (bridge `companion.thankYou`, preferred) or per-shop
`settings.thankYou` via authenticated `POST /api/admin/settings`:

```json
{ "thankYou": {
  "enabled": true, "heading": "", "showCodAmount": true,
  "codMessage": "Please keep {amount} {currency} ready — pay in cash when your order is delivered.",
  "manualPaymentIsCod": true,
  "deliveryGuidance": "Delivery in 2-3 days…",
  "supportPhone": "01…", "supportWhatsapp": "01…", "supportEmail": "", "supportHours": "",
  "trackingUrlTemplate": "https://track.example/orders/{confirmation}",
  "upsellHeading": "You may also like",
  "upsells": [{ "title": "…", "url": "/products/…", "price": 299, "imageUrl": "https://…" }]
} }
```

Absent fields hide their section. Backend follow-up: bridge `/config` does
not send `companion.thankYou` yet (this app reads it the moment it does;
until then per-shop settings are the source).

## Order tracking (dual number + phone)

Boss decision 2026-12-15: shoppers track with **either** the Shopify
order number **or** the EcoMate order number, always with the phone used
for the order. Theme page (`page.tracking` in Eco-Fashion theme) posts to
the Shopify **app proxy** `/apps/ecomate/track`; Shopify forwards a signed
request to `POST /proxy/track` here (`[app_proxy]` in `shopify.app.toml`,
prefix `apps`, subpath `ecomate` — merchant renames must match the theme
endpoint setting).

- Signature verified (hex HMAC-SHA256, sorted `key=value` concatenated
  with no separator, 90s timestamp bound — `lib/tracking.mjs`, Shopify
  documented example in tests). Body is not signed, so the route is
  rate-limited per shop+IP and shop+phone and the phone match is always
  server-side.
- Lookup: `name:'#1001'` for Shopify numbers, `tag:'ecomate-order:<n>'`
  for EcoMate numbers. Every candidate order is phone-checked
  (BD-normalised, order/customer/shipping/billing phone) before anything
  returns. Phone mismatch and missing order return the identical generic
  `404 {found:false,error:"not_found"}` — existence is never revealed.
- Status: EcoMate status wins when present — metafield `ecomate.status`,
  else tag `ecomate-status:<status>`; EcoMate number likewise from
  metafield `ecomate.order_number`, else tag `ecomate-order:<number>`
  (the tag is the searchable key; Admin search cannot reliably find
  orders by arbitrary metafields, so the backend status push MUST write
  the tags, metafields alone are not findable). Shopify has no custom
  order statuses: without an EcoMate status, fulfillment/financial state
  maps onto Order placed → Preparing → On its way → Delivered, with
  fulfilled = On its way (never claimed delivered) and
  cancelled/returned/refunded as terminal with no fake timeline.
- Standalone theme stores (app installed, EcoMate not linked) still get
  Shopify-number tracking — only the installed shop + Admin token are
  required. Unknown/uninstalled shop: `404 {error:"app_not_connected"}`.
- Response (allowlist, no name/address/email/phone ever):
  `{found, shopifyOrderNumber, ecomateOrderNumber, status, statusLabel,
  statusSource: "ecomate"|"shopify", timelineStage: 0-3|null, terminal,
  placedAt, updatedAt, itemCount, total:{amount,currency},
  tracking:{company,number,url}|null}`.
- Protected customer data approval is required for Shopify to release
  order phone numbers; without it phones arrive null and lookups are an
  honest generic not_found.
- Deploy: `shopify app deploy` (registers the app proxy) + redeploy this
  server. Backend follow-up: EcoMate status push writes the
  `ecomate-order:`/`ecomate-status:` tags + `ecomate.*` metafields on
  ingest/status change (today only the `EcoMate` ingest tag is written,
  so EcoMate-number lookup activates when that lands; Shopify-number
  tracking works immediately).

## Limits (this slice)

- Registry is a single-instance encrypted file (whole-file atomic rewrite
  per mutation). Multi-instance deploys need Postgres/SQLite on shared
  storage; key rotation/re-encryption tooling is not built yet.
- Thank-you/order-status extension is React (API 2025-07 is the last React
  version) — migrate to Polaris web components before 2026-10-01, together
  with the checkout-guard extension. Mixed checkout + customer-account
  targets in one extension directory must be verified with Shopify CLI on
  the target API version; modules split cleanly if CLI requires it.
- Order-status COD amount is platform-blocked (no total/payment API) and
  deliberately not worked around with an unauthenticated order lookup.
- Embedded home is dependency-free HTML + App Bridge, not Polaris React;
  visual polish/App Store review pass still needed. Session-token auth is
  implemented; Shopify token exchange for expiring offline tokens is not
  (OAuth offline token is stored as issued).
