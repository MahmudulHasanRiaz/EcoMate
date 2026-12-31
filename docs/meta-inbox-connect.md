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

### Embedded Signup version + session events (2026-12-14 debug)

- Launch is Embedded Signup **v4**: `FB.login` with
  `extras: { setup: {} }` and **no** `sessionInfoVersion` (that key
  is the retired v2/v3 marker; Meta deprecated v2/v3 on 2026-10-15
  and serves such requests as v4, but the v4 launch sample omits it).
  The `config_id` must be a Facebook Login for Business configuration
  with the **WhatsApp Embedded Signup** variation and products
  selected (selecting products is what sets a configuration to v4);
  if connect still cancels, verify that configuration in the App
  Dashboard / Embedded Signup Builder before changing code again.
- Two return channels race: exchangeable `code` via the `FB.login`
  callback, session ids via `WA_EMBEDDED_SIGNUP` postMessage
  (`FINISH` / `FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING` with
  `waba_id` or v5 `messaging_account_ids`, `phone_number_id`,
  `business_id`; `CANCEL` with `current_step`; `ERROR` with
  `error_code`). Closing/skipping the final screen (e.g. "Skip and
  finish setup" instead of adding a payment method) can emit
  `CANCEL` and issues **no code** — the code is only issued on the
  Finish action. The central page therefore never fails instantly on
  `CANCEL`/no-code: it waits a grace window for the other channel,
  then explains the Finish-button retry.
- The central page shows a small diagnostics log (launch config id,
  every session event + origin host + step, FB.login callback status
  / hasCode, POST result). Read it before guessing: no session event
  at all points at config/origin; `CANCEL` at a final step with
  `hasCode=false` points at Skip/close instead of Finish; `FINISH`
  with ids but no code is the same Finish issue.
- Early no-code callback (observed live 2026-12-14): `FB.login` can
  fire its callback with no code while the signup popup is still
  open, and no session event may ever follow. The page must NOT fail
  on a short timer in that state — it waits (FINISH/CANCEL/ERROR or
  a 15-minute ceiling decide), tells the user to finish in the Meta
  window, and offers Start again. The consumed callback means no
  code can arrive for that attempt, so a later FINISH fails fast
  with the Finish-button instruction; attempt ids ignore stale
  callbacks after a restart.

- Redirect fallback (2026-12-14): when the popup returns neither a
  session event nor a code despite a correct config, the central
  page surfaces "Continue in this tab instead" ->
  `GET /api/inbox/oauth/whatsapp/connect/redirect?state=...`, which
  re-signs the state and 302s to Meta's OAuth dialog with the same
  `config_id`, `response_type=code`,
  `override_default_response_type=true` and v4 `extras={"setup":{}}`.
  Meta redirects to the standard WhatsApp callback with a code
  (exchanged with `redirect_uri`); there are no session ids on this
  path, so `whatsappResolveNumbers` discovers the WABA from the
  token (granular candidates as businesses, then as WABAs directly).
  The fallback path needs its own Caddy handle entry or it 404s on
  the api host. Note the long-term gate is unchanged: Live app +
  Standard access only serves people with an app role; other
  businesses need Advanced Access (App Review) for
  `whatsapp_business_messaging` + `whatsapp_business_management`.

## WABA resolution (2026-12-14)
Code captured but resolution failed: granular targets carried business-portfolio ids and business edges returned `(#100) nonexisting field`. Latest Graph: granular `whatsapp_business_*` target_ids are documented as WABA/Messaging-account ids; `owned_whatsapp_business_accounts` = portfolio-owned, `client_whatsapp_business_accounts` = shared with that portfolio; portfolio edges normally need `business_management`, so a BISU token may see them as nonexisting. Resolver order: session `waba_id`/`messaging_account_ids` → granular targets as WABA `/{id}/phone_numbers` → business owned/client edges → node probe (`owner_business_info`) → session `phone_number_id`. Any nonexisting-field error retries once with default fields. WhatsApp resolution floors Graph at v24 (console may pin v21, pre-Messaging-account model).

## Webhook fields (app level + per account, 2026-12-15)

Two subscriptions must agree, or events silently never arrive:

1. **App level** (Meta app → Webhooks): Page and Instagram objects
   point at the PRODUCTION callback
   `https://api.em.commercians.com/api/webhooks/inbox/meta`
   (WhatsApp: `.../api/webhooks/inbox/whatsapp`). One callback per
   object — staging needs its own Meta app, never flip prod back.
   Subscribe every field below, not just `messages`: with only
   `messages`, customer reactions / deliveries / reads cannot
   arrive no matter what the code does.
2. **Per account** (`POST /{id}/subscribed_apps`): code subscribes
   the same lists at connect and self-heals on channel listing
   (`MESSENGER_WEBHOOK_FIELDS` / `INSTAGRAM_WEBHOOK_FIELDS` in
   `apps/backend/src/inbox/providers.ts`).

- Page: `messages,message_echoes,messaging_postbacks,message_deliveries,message_reads,message_reactions,message_edits,messaging_handovers,messaging_referrals,messaging_optins`
- Instagram: `messages,messaging_seen,messaging_postbacks,message_reactions,messaging_referral,messaging_optins`

The reaction field is `message_reactions` on both surfaces
(`messaging_reactions` is invalid and rejects the whole
subscribed_apps call). Quoted replies: inbound carries
`message.reply_to.mid`; outbound Messenger + Instagram both accept
`message.reply_to {mid}`. Reactions both ways use
`sender_action: react|unreact` with `payload {message_id, reaction}`.

## Instagram voice send (2026-12-31)

Audio is a supported IG attachment (aac/m4a/wav/mp4, 25MB) on
both login routes; permissions are the messaging ones above
(`instagram_manage_messages` + Page token on Facebook Login,
professional account linked to the Page) — no extra voice
permission or App Review item exists. URL-send
(`payload.url` + `is_reusable`) kept returning IG's opaque
attachment-format refusal even with verified AAC-LC faststart
M4A bytes, a `.m4a` path and `audio/mp4` Content-Type, while
Messenger accepted the same file. IG voice therefore uploads
the bytes binary via the Attachment Upload API
(`POST /{account}/message_attachments`, multipart `message`
JSON + one `filedata` part `voice.m4a`/`audio/mp4`,
`is_reusable: true`) and sends `payload.attachment_id`;
Messenger keeps the URL payload. Errors are stage-named
(`inbox_ig_voice_upload_refused` vs `inbox_provider_refused`)
with Meta code/subcode/fbtrace_id in the worker log, plus a
container summary line (brand/moov order/mp4a/edts) — read
those before changing format code again. Error reference:
100/2018047 upload type mismatch, 100/2018008 URL fetch
failure, 100/2018109 size, 100/2534080 unsupported format.
