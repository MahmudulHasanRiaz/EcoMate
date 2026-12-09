=== EcoMate Companion ===
Contributors: ecomate
Tags: woocommerce, fraud prevention, order blocking, meta pixel, tracking
Requires at least: 6.5
Tested up to: 6.8
Requires PHP: 8.0
Stable tag: 0.2.0
License: GPLv2 or later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

Connects a WordPress/WooCommerce site to EcoMate: browser tracking pixels
(Meta, TikTok, GA4, Microsoft Clarity), a signed phone/IP block check at
checkout, and local order restrictions (COD ceiling, repeat-order guard).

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
* Tracking: enter Meta / TikTok / GA4 / Clarity IDs to inject the browser
  pixels, including InitiateCheckout and Purchase (with a deterministic
  event ID). Respects the `ecomate_tracking_optout` cookie and the
  `ecomate_companion_tracking_allowed` filter for consent tools.

The bridge secret is the only credential stored, is never shown back in the
admin or sent to the browser, and all API traffic is HTTPS.

HPOS (High-Performance Order Storage) and Cart/Checkout Blocks compatible.

== Installation ==

1. Upload the plugin folder to `/wp-content/plugins/` or install the zip via
   Plugins → Add New → Upload.
2. Activate. WooCommerce is optional (tracking-only on plain WordPress).
3. Settings → EcoMate Companion: enter API URL, Store ID, bridge secret,
   test the connection, then enable the checkout guard.

== External services ==

This plugin connects to the merchant's own EcoMate account (the API URL the
merchant enters in settings) to verify checkout phone/IP block status, fetch
entitled tracking configuration, mirror server-side tracking events, and
capture incomplete checkouts. Requests are HMAC-signed with the merchant's
bridge secret over HTTPS. No data is sent until the merchant configures the
connection. When the merchant enables them, browser pixels load from Meta
(connect.facebook.net), TikTok (analytics.tiktok.com), Google Analytics
(www.googletagmanager.com) and Microsoft Clarity (www.clarity.ms) under those
providers' terms and privacy policies.

== Changelog ==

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

