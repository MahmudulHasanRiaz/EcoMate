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

**Distribution: custom app first** (fast, per-tenant install, no App Store
review), structure ready for public later (OAuth routes, per-shop registry,
GDPR webhooks, embedded home). Order sync is **not** duplicated here:
EcoMate backend already ingests Shopify orders/products
(`apps/backend/src/stores/providers/shopify.provider.ts`, webhooks
`orders/create|updated|delete`, `products/update`, status push).

## Layout

```
app/server.mjs                 dependency-free Node >=20 app server
app/lib/bridge.mjs             signed EcoMate store-bridge client (same API as Woo)
app/lib/events.mjs             event map, SKU content_id, direct Meta/TikTok/GA4 payloads
app/lib/{phone,attribution,guards,config,shopify}.mjs
extensions/web-pixel/          standard customer events -> platform beacons + server mirror
extensions/checkout-ui/        phone validation, block/restriction verdict, incomplete capture
extensions/checkout-validation/  Function: BD phone backstop (no network in Functions)
extensions/payment-customization/ Function: hide COD above ceiling
extensions/theme-app-extension/  attribution capture (cookies) + Clarity injection
tests/app.test.mjs             node --test, pure logic + function runs
```

## Feature coverage vs Woo companion

| # | Woo companion feature | Shopify | Notes |
|---|---|---|---|
| 1 | Link/auth to EcoMate store | ✅ Done | storeId + bridge secret; app inert until linked |
| 2 | Config pull from EcoMate | ✅ Done | bridge `/config`, 5-min TTL, pushed to pixel settings + function metafield |
| 3 | Browser Meta/TikTok/GA4 pre-purchase | ✅ Done | web pixel standard events, direct beacons, SKU content_id, consent-gated |
| 4 | Microsoft Clarity | ✅ Done | theme extension (pixel sandbox cannot inject scripts) |
| 5 | Server pre-purchase events | ⚠️ Partial | Direct senders built (Meta CAPI/TikTok/GA4 MP); inert until EcoMate config pull carries scoped tokens (backend gap — `/config` returns public IDs only today). Opt-in `bridge` interim mode is EcoMate-metered, off by default |
| 6 | Consent / opt-out | ✅ Done | Shopify customer privacy + EcoMate consent-required flag |
| 7 | Duplicate pixel detection | ⚠️ Partial | Other web pixels + pixel script tags detected via API; built-in channel data-sharing toggle is **not API-readable** — mandatory manual onboarding check + warning |
| 8 | BD phone validation | ✅ Done | checkout UI intercept + validation Function backstop |
| 9 | Phone/IP block check | ⚠️ Partial | Phone block enforced at checkout; **IP** is not reliably available in checkout extension (no buyer IP API) — IP block stays EcoMate-ingest-side |
| 10 | Order restriction — global | ✅ Done | bridge `restriction-check` verdict at checkout |
| 11 | Order restriction — site_only | ✅ Done | app server counts this shop's recent orders (Admin API) when EcoMate defers |
| 12 | COD ceiling | ✅ Done | payment-customization Function hides COD + checkout warning banner |
| 13 | Incomplete checkout capture | ✅ Done | checkout UI capture + `checkouts/*` webhooks → bridge `incomplete-orders`; complete on `orders/create`. Webhook email/phone need protected-customer-data approval |
| 14 | Attribution attach to order | ⚠️ Partial | App attaches durably (`note_attributes`); EcoMate order intake reading it is a tracked backend gap |
| 15 | Purchase suppression (EcoMate-only) | ✅ Done | refused at pixel, server, and bridge layers |
| 16 | Order/product sync, status push | ✅ Existing | EcoMate backend Shopify provider — reused, not duplicated |

**Counts: 12 done (incl. 1 existing-backend), 4 partial, 0 not-possible.**
Platform limits that shape the partials: web-pixel sandbox (no DOM/cookies/
script injection), Functions have no network (live verdicts must go through
the checkout UI extension), no buyer-IP in checkout, built-in data-sharing
toggle not exposed via API. Checkout UI extensions run on all plans; the
cart/checkout **validation Function has been Plus-gated** in some
plans/regions — verify on the target store (UI guard works without it).
Payment-customization Functions likewise verify per store plan.

## Setup — custom app (recommended first)

Boss/merchant-side steps (cannot be done from this repo):

1. **Connect the store in EcoMate first** (Sales Channels → Shopify) so the
   storeId + bridge secret exist and order sync already flows.
2. Shopify admin → Settings → Apps and sales channels → Develop apps →
   **Create an app** (custom app). Configure Admin API scopes:
   `read_orders, read_checkouts, write_pixels, read_customer_events`.
   Install it; copy the Admin API access token, API key and API secret.
   (For a Partner/public app instead: create the app in the Partner
   dashboard, fill `shopify.app.toml` placeholders, deploy extensions with
   Shopify CLI — `shopify app deploy`.)
3. Deploy this app server anywhere HTTPS (env from `.env.example`), set
   `APP_URL`, shop domain, admin token, EcoMate API base/storeId/secret.
4. Deploy extensions (`shopify app deploy` with Shopify CLI, or custom-app
   extension upload), set checkout-UI + theme-block settings
   (`app_server_url`, shop domain), enable the theme app embed.
5. **Turn Shopify built-in data sharing OFF**: Facebook & Instagram channel,
   Google & YouTube channel, TikTok channel, and Settings → Customer events
   — remove/disable their pixels. Leaving them on duplicates events and
   fires an instant Purchase outside EcoMate control.
6. Sync config: `POST /api/admin/sync {shop}` (writes pixel settings +
   guard metafield). Check `GET /api/admin/status?shop=…` — resolve every
   duplicate warning.
7. Test on the store (see below), then set `SERVER_EVENTS_MODE`:
   `direct` once EcoMate config carries tokens, or explicitly opt into
   `bridge` interim knowing it is EcoMate-metered.

## Testing

```bash
npm test    # node --test: phone, bridge signatures, event/Purchase guard,
            # attribution round-trip, guards, config, HMAC, function runs
npm run check
```

Live-store test checklist (after Boss creates the app): pixel events in
Meta Events Manager Test Events with SKU content_ids and **no Purchase** on
thank-you; blocked phone refused at checkout; restriction verdict; COD
hidden above ceiling; incomplete lead appears in EcoMate; order
`note_attributes` carries `_ecomate_attribution`; built-in sharing OFF
verified manually.

## Known backend gaps (EcoMate side, not this app)

- Bridge `/config` must add scoped server tokens (Meta/TikTok/GA4) for
  direct server events, or direct mode stays inert (by design, honest).
- Order intake must read Shopify `note_attributes` attribution + snapshot
  SKU (tracking-model implementation task).
- Companion settings arrive under `wordpressCompanion` key; a
  platform-neutral `companion`/`shopifyCompanion` key is preferred
  (this app already reads it first when present).
- Credential reveal/rotation UX for storeId + bridge secret (shared with Woo).
