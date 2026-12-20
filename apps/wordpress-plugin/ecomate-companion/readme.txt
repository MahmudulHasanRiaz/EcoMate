=== EcoMate Companion ===
Contributors: ecomate
Tags: woocommerce, fraud prevention, order blocking, meta pixel, tracking
Requires at least: 6.5
Tested up to: 6.8
Requires PHP: 8.0
Stable tag: 0.3.1
License: GPLv2 or later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

Connects WordPress/WooCommerce to EcoMate: tracking pixels, signed
checkout phone/IP block check, and order restrictions.

== Description ==

Requires an EcoMate account with this site connected as a sales channel.
In EcoMate, open the connected store to get the Store ID and bridge secret,
then enter them under Settings → EcoMate Companion and run "Test connection".

* Checkout guard: before an order is created, the plugin asks EcoMate
  (HMAC-signed, read-only) whether the billing phone or customer IP is
  blocked or the account suspended, and refuses the order if so. Works with
  both the classic shortcode checkout and the block checkout. If EcoMate is
  unreachable you choose fail-open (allow) or fail-closed (block).
* Order restrictions: optional cash-on-delivery maximum and a repeat-order
  limit per phone number within a time window.
* Tracking (external-site model): pixel IDs and server tokens are
  configured once in EcoMate and pulled by this plugin after it
  authenticates as your store — there are no manual pixel fields in
  WordPress, and tracking stays off until authentication succeeds.
  Pre-purchase events (PageView, ViewContent, AddToCart,
  InitiateCheckout, Search) go direct from this site to Meta / TikTok /
  Google Ads / GA4, browser and server side sharing one event_id, with
  SKU as content_id. This site NEVER fires Purchase: EcoMate alone
  sends Purchase (instant/confirmed/delivered per your EcoMate
  settings). At checkout the plugin captures attribution
  (fbp/fbc/ttclid/gclid/UTM) onto the order sent to EcoMate so that
  Purchase keeps full match quality. Consent-aware: respects the
  `ecomate_tracking_optout` cookie, the WP Consent API, the
  `ecomate_companion_tracking_allowed` filter, and EcoMate's
  consent-required setting. The plugin warns in wp-admin when another
  tracking plugin is active (duplicate pixels double-count and may
  fire Purchase outside EcoMate).
* Incomplete-checkout capture to EcoMate and BD phone validation with
  canonical +880 storage; order restriction Global (all EcoMate
  orders) vs Site-only (this site), selected in EcoMate.

Credentials: the bridge secret plus your own platform server tokens
(pulled from EcoMate config) are stored server-side only, never shown
in admin or sent to the browser, and all API traffic is HTTPS. Note:
GA4 has no browser/server event deduplication, so when GA4 server
events are on in EcoMate the server send is the only GA4 copy and the
browser GA4 events are suppressed (gtag still loads for Google Ads);
when server events are off, GA4 is browser-only. Google Ads
pre-purchase conversions are browser-only and only fire when EcoMate
config supplies per-event labels; there is no Google Ads server upload
from this site.

HPOS (High-Performance Order Storage) and Cart/Checkout Blocks compatible.

== Installation ==

1. Upload the plugin folder to `/wp-content/plugins/` or install the zip via
   Plugins → Add New → Upload.
2. Activate. WooCommerce is optional (tracking-only on plain WordPress).
3. Settings → EcoMate Companion: enter API URL, Store ID, bridge secret,
   test the connection, then enable the checkout guard.

== External services ==

This plugin connects to the merchant's own EcoMate account (the API URL the
merchant enters in settings) to verify checkout phone/IP block status, pull
entitled tracking configuration (pixel IDs and the merchant's own server
tokens), and capture incomplete checkouts. Requests are HMAC-signed with
the merchant's bridge secret over HTTPS. No data is sent until the merchant
configures the connection and EcoMate authenticates the site. Pre-purchase
tracking events are sent direct from this site to the merchant's own
Meta (connect.facebook.net / graph.facebook.com), TikTok
(analytics.tiktok.com / business-api.tiktok.com), Google
(www.googletagmanager.com / www.google-analytics.com) and Microsoft
Clarity (www.clarity.ms) accounts under those providers' terms and
privacy policies. Purchase events are sent by EcoMate, not by this plugin.

== Changelog ==

= 0.3.1 =
* GA4 double-count fix: with GA4 server events on, the direct server
  send is the only GA4 copy (browser GA4 events incl. auto page_view
  suppressed; GA4 has no dedup). Browser-only when server events off.
* Entitlement guard (explicit entitled=false never runs), canonical
  GA4 credentials imply server events, duplicate-pixel detection now
  includes network-activated plugins, config fetch failures are
  negative-cached for a minute, block checkout never silently allows
  a refused order, honest GA4/Google Ads status lines in settings.
* Dual-number order tracking contract: EcoMate order number saved on
  the Woo order as `_ecomate_order_number` (single writer
  EcoMate_Companion_Order_Link, `ecomate_companion_order_linked`
  action, admin order screen display) so guest tracking accepts the
  WooCommerce or the EcoMate number with the billing mobile.

= 0.3.0 =
* External-site tracking model: pre-purchase browser + server events go
  direct from this site to Meta/TikTok/Google Ads/GA4 with shared
  event_id and SKU content_id; this site never fires Purchase (EcoMate
  sends it alone). Attribution (fbp/fbc/ttclid/gclid/UTM) captured at
  checkout and attached to the order sent to EcoMate.
* Auth gate: tracking config (IDs + tokens) pulled only from
  authenticated EcoMate config; manual pixel fields removed; stale
  config expires after 7 days.
* Duplicate-pixel plugin detection warning in wp-admin; consent-aware
  sending (opt-out cookie, WP Consent API, consent-required config).

= 0.2.0 =
* EcoMate config sync: entitled platforms + feature settings from EcoMate.
* Server-side tracking mirror (Meta CAPI/TikTok/GA4 via EcoMate) with
  browser-shared deterministic event IDs and canonical Purchase adoption.
* Order restriction Global (all EcoMate orders) vs Site-only (this site),
  tenant-selected in EcoMate; BD phone validation + canonicalisation;
  incomplete-checkout capture to EcoMate; phone-blur restriction pre-check.


= 0.1.0 =
* Initial release: settings + verified connection test, signed checkout
  block check (classic + block checkout), COD/repeat order restrictions,
  Meta/TikTok/GA4/Clarity browser pixels.

