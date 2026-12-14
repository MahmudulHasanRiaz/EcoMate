# EcoMate Shopify app — deploy runbook (staging first)

Why Boss sees no COD popup yet: the popup is not in the theme. It ships
inside this app's theme app extension, and nothing of this app is deployed:
`shopify.app.toml` still has placeholder client ID/host, the app server has
no running host, and no extension version has been released to the test
store. The theme's "Order now (COD)" button currently just goes to
`/checkout`. All four pieces below must land before the popup can appear.

## Architecture decision

The app server is a **separate small service**, not part of the EcoMate
backend API: it holds per-shop Shopify tokens in its own encrypted registry
file, serves public storefront endpoints (`/api/cod/*`) with open CORS, and
must stay reachable even when a tenant API is down (fail-open guards).
Run it as its own container next to the staging stack on the same VPS,
behind Caddy, e.g. `https://shopify-app.staging.em.commercians.com`
(production later: its own host, separate registry + key). Registry file
on a persistent volume; `SHOP_REGISTRY_KEY` backed up separately.

## Order of operations

1. **App server host first.** Build `apps/shopify-app/Dockerfile`, run it
   in the staging stack with env from `.env.example` (real values only in
   Portainer env, never in git): `APP_URL`, `SHOPIFY_API_KEY`,
   `SHOPIFY_API_SECRET`, `SHOP_REGISTRY_KEY`, `SHOP_REGISTRY_FILE` on a
   volume. Verify `GET /api/cod/districts` answers 200 over HTTPS.
2. **Link the real app.** The Dev Dashboard app "EcoMate" already exists
   (custom distribution, installed on ecomate-test). Reuse it for staging
   proof: put its real client ID + the app-server host into
   `shopify.app.toml` (`client_id`, `application_url`, redirect URL,
   webhook URIs). The public App Store app later gets its own linked
   config (`shopify app config link` writes `shopify.app.<name>.toml`);
   same code, separate identity.
3. **Deploy extensions with Shopify CLI** from `apps/shopify-app`:
   `shopify app deploy`. First run is interactive: CLI login (Partner/Dev
   Dashboard account), generates each extension `uid` from its handle and
   writes it into `shopify.extension.toml` — commit those uid values.
   This releases a new app version (config + all 6 extensions) to stores
   that install/update the app.
4. **Update the app on ecomate-test.** Scope set changed (draft orders,
   products, script tags), so Shopify asks the merchant to approve the
   new permissions on update/reinstall. Then open the app: embedded home
   should load from the app server (not the old store-install page).
5. **Link the staging tenant.** In the embedded home (or env seed for the
   single test shop): EcoMate staging tenant store ID + bridge secret.
   Staging tenant only — never production for tests.
6. **Enable the theme app embed.** Shopify admin → Online Store → Edit
   theme → App embeds → toggle **EcoMate COD popup (embed)** on, expand
   settings, set **EcoMate app server URL** to the app-server host, Save.
   App embeds never auto-enable; every theme needs this once.
7. **Theme button trigger.** Theme "Order now (COD)" buttons (PDP, bag
   drawer, cart) carry `data-ecomate-cod-open`. With the embed enabled
   and mode not native-only, clicking opens the popup (cart re-read live
   from `/cart.js`); without the embed, or in native-only mode, the
   button keeps its normal `/checkout` behaviour. No theme change is
   needed again after the attribute lands.
8. **Checkout/thank-you blocks.** Thank-you/order-status block is added
   in Settings → Checkout → Customize (thank-you page); checkout guard
   block likewise (Plus for information/shipping/payment steps).
   Functions (validation blocklist, COD ceiling) activate via the app
   server sync writing their metafield config — no editor step.
9. **Live test on ecomate-test:** PDP Order now → popup with variant,
   drawer Order now → popup with live cart, valid BD phone → draft order
   created payment-pending → appears in EcoMate staging tenant; blocked
   phone refused; native Checkout button still reaches Shopify checkout;
   thank-you block shows COD amount/support/tracking/upsell.

## Boss-only steps (cannot be done from code)

- Shopify Partner/Dev Dashboard login for the first interactive
  `shopify app deploy` (CLI browser auth), or approve the CLI auth link.
- Reading the existing app's client ID / API secret from the Dev
  Dashboard into Portainer env (secret never in chat or git).
- Approving the app permission update on ecomate-test.
- Public App Store review + protected customer data approval (later,
  for public distribution; not needed for the staging test-store proof).
- DNS record if a new app-server hostname is chosen.
