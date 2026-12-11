# External-site tracking model — FINAL (Boss, 2026-12-10)

Applies to WooCommerce, Shopify and custom sites (incl. Custom Store starter)
connected to EcoMate. EcoMate's own storefront/landing keep the existing
in-house tracking; this model is for external sites only.

## The model

1. **Pre-purchase events go direct from the site, no EcoMate billing.**
   PageView, ViewContent, AddToCart, InitiateCheckout etc. — browser AND
   server side — are sent by the site's own component straight to the ad
   platform: WooCommerce companion plugin, EcoMate Shopify app (web pixel
   extension), or built-in code in the custom starter/bridge. EcoMate bears
   no server cost for these direct sends, so the sends themselves are
   **not metered and not billed** (Boss decision 2026-12-10). This does
   not make the whole pre-purchase flow free — see point 3: the
   attribution data those events produce still has to reach EcoMate,
   and that intake is an EcoMate request/cost.
2. **Purchase is sent only by EcoMate, and only that is billed.**
   The site never fires Purchase — not even in instant mode — because the
   order ID must be the EcoMate order ID generated after the order lands in
   EcoMate. EcoMate sends the server Purchase per tenant settings:
   **instant / confirmed / delivered** — **default is confirmed**
   (validated mode, Confirmed trigger; Boss decision 2026-12-10). The
   default applies only when the tenant has no explicit setting saved;
   an explicitly saved instant/delivered choice is never overridden. Each Purchase EcoMate triggers is
   metered/billed (per platform); retries of the same send are not
   double-billed. No tracking feature = EcoMate sends no Purchase.
   Purchase metering may also carry the attribution-intake cost (point 3)
   if the bundled option below is chosen — never both for the same order.
3. **Attribution travels with the order — and that intake is billed
   smartly.** At checkout the site captures `fbp`/`fbc` (Meta), `ttclid`
   (TikTok), `gclid` (Google), UTM/session ids and sends them with the
   order to EcoMate, so the EcoMate-sent Purchase keeps full match
   quality even though the site never fired it. Unlike the direct
   pre-purchase sends, this attribution intake lands on EcoMate's
   servers: it is a real EcoMate request/storage cost, so it is counted
   and billed — smartly, not per identifier and not per pre-purchase
   event (Boss clarification 2026-12-10). Design options:

   - **Option A — one tracked unit per attribution intake:** each order
     (or checkout session that reaches EcoMate) carrying attribution
     counts as 1 tracked event/unit, regardless of how many identifiers
     (fbp/fbc/ttclid/gclid/UTM) or platforms it contains. Simple and
     cost-true: EcoMate cost is per intake request, not per platform.
   - **Option B — bundled into Purchase metering:** no separate intake
     line; the per-platform Purchase price is set to also cover the
     intake. Simplest bill for the tenant, but intake cost for orders
     that never reach Purchase (cancelled/fake, delayed modes) is then
     carried by EcoMate or averaged into the Purchase price.
   - **Option C — hybrid (recommended):** count 1 attribution-intake
     unit per order under Option A, and if/when that order's Purchase is
     sent, do not charge intake again per platform — Purchase metering
     stays per platform, intake stays once per order. This matches
     actual cost on both sides with no double charge.

   Whichever option pricing finalises, these rules hold:
   - Intake is counted **once per order/checkout session**, deduped by
     order/session id — retries, webhook replays and attribution
     updates for the same order never re-count.
   - Never counted per identifier and never per pre-purchase event;
     PageView/ViewContent/AddToCart volume on the site creates no
     EcoMate bill by itself.
   - No double charge: an order is never billed both a separate intake
     unit and an intake-inclusive Purchase bundle for the same intake.
   - Orders with no attribution payload create no intake unit (nothing
     extra reached EcoMate); their Purchase, if sent, is metered as
     Purchase only.
   - The intake unit is shown in usage/billing with its own label
     (e.g. "attribution intake") so tenants can see why an external
     order costs anything before Purchase.
4. **`content_id` = SKU everywhere.** Pre-purchase events, EcoMate Purchase,
   EcoMate storefront and product feeds all use SKU as the content/product
   id — SKU is the one identifier kept identical across all connected sites,
   while Woo/Shopify/EcoMate numeric IDs can never match. Variation SKU
   first, parent SKU next; if SKU is empty, fall back to the EcoMate
   external-ID mapping so the event is never dropped.
5. **Plugin/app authentication is the gate.** The companion plugin / Shopify
   app only activates after authenticating against EcoMate as a real tenant
   client; non-clients never get it. No separate feature gate is needed on
   the site side — without the tracking feature EcoMate simply never sends
   Purchase, which is the part that matters.
6. **Shopify built-in data sharing must be OFF.** Shopify's Facebook &
   Instagram / Google / TikTok channels also send browser+server events;
   leaving them on alongside the EcoMate app duplicates events and fires an
   instant Purchase outside EcoMate's control. Tenants without the EcoMate
   tracking feature may use Shopify built-in freely.
7. **Config source of truth is EcoMate.** Pixel/dataset IDs and tokens are
   configured once in EcoMate; the plugin/app/starter pulls its config from
   EcoMate (authenticated) instead of the tenant entering it in two places.
   Standalone starter mode (no EcoMate) is the only place manual pixel entry
   exists.
8. **Browser+server dedupe on the site side:** pre-purchase browser and
   server events share one `event_id` per event so platforms count once.

## Implementation tasks

### EcoMate app (backend + admin)
- [x] Order intake stores attribution payload (fbp/fbc/ttclid/gclid/UTM/
      session) from Woo plugin, Shopify app and custom bridge; snapshot SKU
      per order item at order time.
- [ ] Purchase sender: settings instant/confirmed/delivered per tenant (partial: EcoMate-only Purchase + timing config landed 9292a90; live parity per platform not yet proven)
      (per platform), EcoMate order ID as order/event identifier, hashed
      phone (+880-normalised)/email, stored attribution, `content_ids` = SKU
      (fallback mapping), idempotent — exactly one Purchase per order per
      platform across webhook retries/status replays.
- [x] Metering/billing: EcoMate-sent Purchase per platform, plus
      attribution intake counted smartly per point 3 (once per
      order/session, deduped, own usage label; final option A/B/C set
      with pricing). Direct pre-purchase sends from the site are never
      counted. Failed send retry / intake replay never double-bills.
- [x] Config API for plugin/app/starter: authenticated pull of pixel IDs,
      tokens, enabled platforms, consent settings; token rotation without
      touching the site.
- [ ] Admin UI: purchase timing setting, (partial: tracking settings UI touched 9292a90; diagnostics/warning not verified complete) per-platform on/off, last Purchase
      sends + diagnostics (sent/failed/skipped-no-feature), warning when
      delayed mode risks attribution-window loss.
- [ ] Storefront/landing/feeds: switch `content_id`/feed id to SKU for
      consistency with external sites.
- [ ] Refund/cancel after Purchase sent: platform correction path (Google
      adjustment; Meta/TikTok documented as non-retractable) — decide and
      document behaviour.
- [ ] Orders with no attribution (phone/inbox/manual): still send Purchase
      per settings using phone/email matching only — confirm in UI copy.

### WooCommerce companion plugin
- [x] Browser + server pre-purchase events (Meta/TikTok/Google Ads/GA4)
      direct to platform, shared `event_id`, SKU content_ids, consent-aware.
- [x] Suppress any Purchase firing (incl. thank-you page); capture
      attribution at checkout and attach to the order sent to EcoMate.
- [x] Pull tracking config from EcoMate after authentication; no manual
      pixel/token fields in WP admin (except standalone/no-EcoMate mode if
      ever offered).
- [x] Detect other pixel plugins / duplicate pixels and warn in WP admin.

### Shopify app
- [x] EcoMate Shopify app with web pixel extension: pre-purchase browser
      events from standard customer events; server events direct from the
      app/site side per model; SKU content_ids; consent-aware.
- [x] Capture attribution (incl. fbp/fbc within web-pixel sandbox limits)
      and attach to order → EcoMate; never fire Purchase.
- [x] Onboarding check + warning: Shopify built-in channel data sharing
      must be turned off; detect duplicate pixel where possible.
- [x] Decide distribution: custom app first (fast), public App Store later.

### Custom site / Custom Store starter + bridge
- [ ] Same model built in: pre-purchase browser+server direct, attribution
      with order, SKU content_ids, no Purchase from site.
- [ ] Bridge manifest/config pull from EcoMate; standalone mode manual
      pixel entry only when not connected to EcoMate.

### Docs
- [ ] Public documentation: external-site tracking model, Shopify built-in
      OFF instruction, SKU requirement, purchase timing trade-offs.
- [ ] Tenant-facing setup guide per platform (Woo/Shopify/custom).

## Remaining risks / open points (audit 2026-12-10)

- **Attribution window vs delayed Purchase:** Meta/TikTok/Google attribute
  within limited click windows; "delivered" mode on slow COD delivery can
  fall outside the window and lose attribution entirely. Mitigation: UI
  warning; confirmed is the default (above). Delayed-Purchase
  `event_time` stays as currently implemented (capture time) — Boss
  decided 2026-12-10 not to switch it to send time for now; revisit
  only on a future explicit decision.
- **No browser Purchase = slightly lower match quality** than redundant
  browser+server, especially in delayed modes. Accepted trade-off: fake/
  cancelled COD orders never teach the platform. Instant mode could
  optionally add browser Purchase with EcoMate order ID only if the site
  can obtain it before thank-you render — not assumed; revisit only if
  match quality proves poor.
- **SKU hygiene:** duplicate SKUs across products, SKU changed after order,
  or missing SKU break matching. Mitigation: snapshot SKU on order item,
  duplicate-SKU warning in admin, mapping fallback.
- **Value definition consistency:** Purchase value (shipping/tax/discount
  included or not) must be one documented rule, same across platforms and
  ideally consistent with pre-purchase event values.
- **Token on the site:** server-side sending from WP/Shopify means the
  platform token reaches the site component. It is the tenant's own token,
  pulled via authenticated config; rotation from EcoMate must propagate.
  Never expose another tenant's token; scope config pull per tenant/store.
- **Consent/privacy:** site-side server events must respect the site's
  consent state (consent mode / Shopify customer privacy); plugin/app must
  not send marketing events for visitors who declined where consent applies.
- **Duplicate sources:** theme pixel snippets, other tracking plugins, or
  Shopify built-in left on = duplicate events. Detection/warning is part of
  onboarding, not optional.
- **GA4 / Clarity:** this billing model is for ad-platform server events
  (Meta/TikTok/Google Ads). GA4 stays flat with optional server toggle and
  Clarity flat, per earlier packaging decisions — keep the distinction
  clear in pricing/UI so tenants are not double-charged. Same for
  attribution intake: if GA4/Clarity identifiers ride in the same intake
  payload, the intake unit is still counted once, not once per product.
- **Downgrade behaviour:** if the tracking feature is removed, EcoMate
  stops Purchase immediately; site-side pre-purchase sending stops at next
  config refresh/auth check — define the refresh TTL so it cannot run
  forever unauthenticated.
- **Multi-site same pixel:** tenant running Woo + Shopify + storefront on
  one pixel gets merged reporting by design (SKU keeps products unified);
  document this so it is a feature, not a surprise.

## Config alignment (verified 2026-12-10, staging)

One authenticated endpoint: `GET /store-bridge/v1/config` (HMAC per store).
Canonical credential shape — consumers must read this; the backend also
mirrors tokens into `platforms.*` because Woo companion v0.3.0 shipped
reading that shape (both emitted until consumers move):

- `platforms.meta {entitled, enabled, pixelIds[], destinations[] {pixelId, accessToken?, testEventCode?}}` — browser destinations only in `destinations[]`.
- `platforms.tiktok {entitled, enabled, pixelCode, accessToken}` · `platforms.ga4 {entitled, enabled, measurementId, serverEvents, apiSecret}` · `platforms.clarity {entitled, enabled, projectId}`.
- `platforms.googleAds {entitled, enabled, conversionId, conversionLabel, labels}` — `enabled` = entitled + conversion id configured. `conversionLabel` is the EcoMate-sent **Purchase** label and must never fire on the site; `labels` holds pre-purchase per-event labels and is `{}` until EcoMate settings carry them.
- `serverCredentials {meta[] {pixelId, accessToken}, tiktok {pixelCode, accessToken}|null, ga4 {measurementId, apiSecret}|null, googleAds {conversionId, conversionLabel, labels}|null}` — entitled + enabled only; Meta includes server-only destinations (`browserPixelEnabled=false`) that must not init a browser pixel. Each Meta destination has its OWN token.
- `externalTracking {model, purchaseSender:'ecomate', suppressPurchaseOnSite:true, contentId:'sku', configTtlSeconds, purchaseTiming}`.

Consumers aligned: Woo companion (reads `platforms.*`, merges
`serverCredentials` incl. server-only Meta destinations), Shopify app
(reads `serverCredentials`, per-destination Meta sends; legacy flat
`serverTokens` still accepted). Tokens are tenant-own, server-side only,
never enqueued to a browser/pixel.

### Remaining gaps

- Google Ads pre-purchase: no per-event labels in EcoMate settings yet
  (`labels:{}`), so Woo fires no pre-purchase Google Ads conversions and
  the Shopify web pixel has no Google Ads beacon at all (gtag cannot run
  in the pixel sandbox; needs a designed beacon/app-server path).
- Shopify app is code-complete scaffold, not deployed/live-proven on a
  real shop; Woo v0.3.0 + backend config not live-proven end-to-end on a
  tenant store yet.
- Custom Store starter/bridge: model not yet built in.
- Purchase sender live parity, refund/cancel correction, storefront/feed
  SKU switch, public docs + tenant setup guides: open (see checklist).
- Attribution metering landed as Option C (one intake unit per order,
  Purchase per platform, no double charge) — pricing values still to set.
