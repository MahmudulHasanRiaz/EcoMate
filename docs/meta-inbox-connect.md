# Meta inbox connect — asset resolution + WhatsApp number path

## Messenger / Instagram (Login for Business)

The `config_id` configuration — not code — decides token type, asset
types and permissions. Two token shapes reach the callback:

- **User token**: Pages list on `GET /me/accounts` (needs
  `pages_show_list`). Callback exchanges short-lived → long-lived
  (`fb_exchange_token`) first so derived Page tokens do not expire.
- **Business integration system user (BISU) token**: `/me/accounts`
  commonly returns **empty** even though the person selected a Page /
  Instagram account. Granted asset ids live in
  `GET /debug_token` → `granular_scopes[].target_ids`, and/or the
  client business (`/me?fields=client_business_id` →
  `owned_pages` / `client_pages` / `owned_instagram_accounts` /
  `client_instagram_accounts`).

Callback resolution (`metaResolveChannelAccounts`) tries all of:
`/me/accounts` (paginated) → granular Page targets →
business owned/client Pages → Page-linked Instagram →
granular/business direct Instagram targets. On empty it returns
diagnostics naming each step (token type, scopes, granular target
counts, per-edge counts) — read that before changing config.

Configuration checklist (Meta app → Facebook Login for Business →
Configurations): asset types include **Facebook Pages** and
**Instagram accounts**; permissions include `pages_show_list`,
`pages_messaging`, `pages_manage_metadata`, `instagram_basic`,
`instagram_manage_messages`. Instagram account must be professional
and linked to the selected Page, or granted as its own asset.
Standard access only covers people/assets with a role on the app /
own business; other businesses need Advanced Access (App Review +
Business Verification) and the app Live.

## WhatsApp: existing connected number not offered in Embedded Signup

A number already **Connected** in Business Suite (e.g. registered to
a WABA under another app/provider/BSP, or to Meta's own Business
Suite registration) is not a free number: Embedded Signup lists
numbers eligible to register/share with *this* app. It will not
offer a number that is already registered elsewhere, in another
business portfolio, shared with another partner, active in the
WhatsApp Business app (needs Coexistence flow), or blocked by
two-step verification / missing business verification / app in
Development with Standard access only. **Do not disconnect, delete
or move the live number to force it to appear.**

Correct paths, in order of safety:

1. **Same portfolio, own WABA**: if the WABA is owned by the same
   business portfolio that owns the Meta app, connect via Embedded
   Signup selecting that existing WABA/number when Meta offers it
   (requires the app's WhatsApp config to allow existing-WABA
   selection, Tech Provider / Advanced Access for
   `whatsapp_business_messaging` + `whatsapp_business_management`,
   app Live). Callback then resolves WABA from granular targets.
2. **Partner sharing**: WABA owner shares the WhatsApp account with
   the app owner's portfolio as partner (Business Suite → Partners),
   then Embedded Signup / system-user token scoped to that WABA.
3. **Migration from another provider**: only with the current
   provider's release, two-step verification disabled, and Meta's
   migration flow — this moves registration and can interrupt the
   live number; explicit owner decision required, never automatic.
4. **New/dedicated number** for EcoMate until 1–2 are approved:
   register a fresh number through Embedded Signup; keep the live
   Business Suite number untouched.

Until Advanced Access + Live, production connect of real assets may
succeed at selection yet fail asset resolution/webhooks for assets
outside the app's own roles — diagnostics in the callback error and
server log (`Meta <channel> callback asset resolution: ...`) show
which step Meta emptied.

## WhatsApp central connect page (all tenant domains)

Meta's **Allowed Domains for the JavaScript SDK** is exact-origin and
supports **no wildcard** (verified against Meta docs, 2026-12-14).
Running Embedded Signup on each tenant subdomain / custom domain
would therefore need per-tenant whitelisting — never do that.

Instead WhatsApp connect runs on one central page on the platform
API origin:

- `GET /api/inbox/oauth/whatsapp/connect?state=…` — serves the FB JS
  SDK Embedded Signup page. The HMAC-signed state (15 min) carries
  tenant, selected entity and the admin return origin; nothing
  tenant-identifying is trusted from query input.
- `POST /api/inbox/oauth/whatsapp/embedded-signup` — same-origin
  completion (code + `WA_EMBEDDED_SIGNUP` session ids), public but
  state-guarded, strict rate limit, feature re-checked inside the
  tenant context before saving.
- On success the page `postMessage`s `{type:'ecomate-whatsapp-connect'}`
  to the signed return origin only; the tenant admin refreshes.
- Edge routing: the api host (`api.em.commercians.com` /
  `api.staging.em.commercians.com`) catch-all is saas-api, so
  `portainer/Caddyfile` must route both paths above to tenant-api
  (`@whatsapp_central_connect` handle, above the catch-all) or they
  404 despite the Nest routes existing. Any future central-connect
  path needs the same edge handle.

One-time Meta app setup (Facebook Login for Business → Settings):

1. **Login with the JavaScript SDK: Yes.**
2. **Allowed Domains for the JavaScript SDK** — only the central
   origins, e.g. `https://api.em.commercians.com` and staging
   `https://api.staging.em.commercians.com`. Never add tenant
   subdomains or client custom domains.
3. App Domains: the platform domains above. Valid OAuth Redirect
   URIs keep the existing `/api/inbox/oauth/{channel}/callback` URLs.
4. WhatsApp Embedded Signup configuration (`config_id`) must grant
   `whatsapp_business_messaging` + `whatsapp_business_management`.

This pattern is the template for any future provider whose SDK
requires an exact-origin allowlist: central platform page + signed
state + postMessage back, so tenant/custom domains never need
provider-side registration.
