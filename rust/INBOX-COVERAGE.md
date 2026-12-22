# Unified Inbox — Rust port coverage (Batch 3 lane A, 2026-12-22)

Node evidence: main `69d487c`, `apps/backend/src/inbox/`
(controller, service, dto, drizzle repository, message-content,
chat-media, events service, state). Inventory: 82 inbox routes.

## Implemented (admin controller, 35 of 39 routes non-501)

Domain (`ecomate-domain/src/inbox/`): channels/statuses/direction/
message-status enums, send state machine (QUEUED→SENT/FAILED,
SENT→DELIVERED/READ/FAILED, DELIVERED→READ/FAILED, terminal
READ/FAILED/RECORDED, idempotent same-status), postMessage content
guards, attachment/quick-reply/template parsing with chat-media
caps + MIME allow-lists, rich preview, content metadata,
edit/delete/react guards, conversation update/bulk/handover
validation, WhatsApp start-phone normalisation, saved-reply /
auto-reply validation + keyword clean/match/cooldown, list
queue/sort/unread validation, base64url cursor encode/decode,
waiting-minutes/priority, response-time segments, viewer-lock
(45s TTL) decisions, room names + event room routing, typing
throttle, strict collect-birthday parse. 15 golden tests.

API (`ecomate-api/src/inbox/`, router() route table):
overview aggregates; channels list (placeholder per channel,
credential columns never selected); website enable/disable upsert
(exact Node conflict key); realtime-ticket HMAC sign (60s, secret
chain fail-closed); connect-intent honest not-configured shape;
channel entities list/create; link connection entity; tags
list/add/remove; saved-replies CRUD; auto-reply rules CRUD;
staff-performance; conversations list (full filter plan, keyset
cursor, total without cursor), detail (thread 200 + count +
response-time), update (assign/status/markRead + events), bulk
(assign/status/markRead, cap 100); messages list (cursor page),
post (internal note RECORDED / website SENT / external QUEUED,
clientMessageId idempotent resend + re-enqueue heal, quote
snapshot, preview + first-response leg, enqueue/publish seams),
reactions (local row, honest providerDelivered), edit/delete
(website-only, author-only, tombstone), media moderation stamp +
audit, typing, handover (internal assign + audit; provider leg
honest 400 until seam), start conversation (WhatsApp find-or-
create/reopen + template QUEUED).

## Registered but 501 (later lanes, never fake success)

- DELETE channels/connections/:id (disconnect — channels lane)
- POST channels/whatsapp/embedded-signup (OAuth lane)
- POST conversations/:id/upload (chat-media upload pipeline)
- POST conversations/:id/collect (customer-profile collect)
- GET staff-candidates returns [] (Node `!centralAuth` behaviour;
  central-auth seam not wired)

## Not in this lane (43 routes)

Webhooks/OAuth (9: meta/whatsapp/tiktok verify+events, OAuth
callbacks, WhatsApp connect pages), public website chat (11),
internal inbox (23). Channels/webhooks lane owns these; domain
rules above are the shared contract. Realtime gateway itself is
the socketioxide lane (spike GO); publish/enqueue seams here are
the integration points. Resume/replay: message cursor page here;
gateway `resume` handler must map onto it (publicOnly filter for
visitors not yet implemented).

## Known gaps / unknowns (verify before staging)

1. No live-DB proof: SQL compile/unit only, never executed
   against Postgres. Column shapes from Node drizzle repo.
2. List `responseTime` per row = null (SQL aggregate not ported);
   detail computes it in Rust. `viewer` = null (presence state
   lives in realtime lane). `customerSummary` = null.
3. Catalog snapshot on postMessage: presence validated, snapshot
   resolution (products read) not ported — metadata.catalog absent.
4. Provider seams absent: reactions/typing/handover external legs
   local-only with honest flags; channel-feature micro add-on
   assert (assertChannelFeature) not ported; websiteChatEnabled
   storefront-entitlement leg not checked (connection only).
5. Quote resolve: missing/note quote returns no quote instead of
   Node's exact error (resolveQuote messages unverified).
6. listMessages cursor = message-id boundary; Node cursor format
   is channels-service owned, may differ on the wire.
7. activeUserId predicate, listTags/saved-replies ordering,
   reaction table unique key, InboxMessage attempts/mediaStatus
   defaults: assumed from repo shapes, verify against DDL.
8. Start-conversation externalThreadId = digits assumption;
   residue-repo exact legs (customer link, reopen rules) unverified.
9. JS slice surrogate split at caps -> replacement char (Node
   keeps lone surrogate); astral chars exactly at cap only.
10. Guard chain (feature/roles/permissions) is middleware-owned,
    not in these handlers — same seam as catalog/orders lanes.

## Wave 8 lane A: inbox_extra internal/public/webhook

Implemented 37/43 routes in `inbox_extra/` (dto/repo/handlers/
handlers_webhook), sharing the same `Arc<InboxState>` as the admin
inbox router in tenant-api:

- Internal (service-token guard: `INTERNAL_SERVICE_SECRET`
  timing-safe + forwarded-header rejection; operator profile
  get/heal/create with sha256-derived username and placeholder
  email; fabricated system-tenant context delegating to admin
  inbox handlers): overview, channels, website enable/disable,
  connect-intent, disconnect, conversations list/get/update,
  messages list/post (catalogProductIds stripped), start
  conversation (WhatsApp-only, BD+E164 phone, 409 without a
  CONNECTED WhatsApp connection), tags, saved-replies CRUD,
  staff-candidates (mapped operator profiles only).
- Public website chat + internal visitor proxy: status, start
  (signed visitor token, known-name first name only), profile,
  send (clientMessageId idempotent, quote resolve, publish
  inbox.message + inbox.updated), messages page (base64url
  `<iso>|<id>` cursor, limit clamp 1-100), react, edit/delete
  (own INBOUND only, idempotent tombstone), realtime-ticket
  (60s signed visitor ticket). Signed tokens are Node
  inbox-state parity: base64url(JSON).base64url(HMAC-SHA256),
  secret chain OAUTH_STATE_SECRET -> APP_ENCRYPTION_KEY ->
  LICENSE_ENCRYPTION_KEY, fail-closed.
- Webhooks (raw-body intake, signature verify via
  ecomate-integrations): Meta hub verify + events (messaging/
  standby, handover/optin/referral audit, message_edit/
  is_deleted, echo thread=recipient, attachment mapping incl.
  audio->voice, postback synthetic mid, reactions, read/delivery
  watermarks), WhatsApp events (binding by phone_number_id,
  text/media/location/contacts/interactive/button/order,
  reaction/edit/revoke, statuses), TikTok events (mark_read/
  reaction/im_receive_msg). Channel-apps + binding resolution
  port ChannelAppsClient (platform fetch, 5s timeout, 60s cache,
  60s positive / 2s negative binding cache).

Honest 501 (6): visitor upload, catalog-order, WhatsApp connect
page, connect redirect, embedded-signup token exchange, OAuth
callback provider leg (last four return Node-shaped HTML/401
guards before the 501 where Node validates first).

Known gaps: service-token direct-peer IP leg not wired (needs
ConnectInfo in bin); no live-DB proof (assumed columns incl.
InboxConnection accessToken/refreshToken wipe, CustomerPhone.
customerId, AuditLog shape); websiteChatEnabled feature legs
guard-owned; auto-reply on visitor send missing; named
senderName in visitor wire = null.
