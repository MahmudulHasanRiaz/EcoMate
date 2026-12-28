# Stores + Courier-Manager Coverage (Batch 6 lane C, Wave 8 lane B)

Node evidence: main `69d487c` — stores/{stores.controller,
stores.service,stores-pinned-drizzle.repository,dto/*},
courier-manager/{courier-manager.controller,
courier-accounts.service,steadfast-credential-sets.service,
courier-customer-history.controller}. Inventory: stores 77,
courier-manager 56. Parity-ticked: 0 (no live-DB/golden proof).

## Implemented pure domain (Batch 6, golden-tested)
- Stores: STORE_KINDS, connection status + transitions, runtime
  kill-switch flags, webhook body cap, domain normalisation +
  identity fingerprint sha256, syncScope/syncDirection parsing,
  skip reasons.
- Courier: SUPPORTED_COURIERS, exact 111-entry status map +
  keyword fallback/guards, Steadfast return map, settle guard,
  address formatter, COD collectable poisha exact.

## Wave 8 SQL legs (compile/unit only, DDL verify at golden)
Stores implemented (33/77): list+_count, create (kind/name
validation, fingerprint duplicate 409, insert; credentials via
CredentialCipher seam), detail+_count, PATCH update (settings
merge syncScope/syncDirection-filtered/initialSyncPolicy BR-05,
NATIVE autoSync guard), DELETE disconnect (+health row, NATIVE
guard), POST credentials rotate (cipher seam), GET health,
import-skips list/create-upsert/delete/clear, webhook-failures
list/ignore, sync-states counts, store products (assigned/mapped
join, search, paged), order-sync-rows failed/pending, sync
attempts/issues/overrides/runs lists, run detail/items/
reason-counts, attempt/issue ignore, issue resolve, run cancel,
sync health aggregate, retention status, availability rules
list/upsert, product store-availability get/put-replace.
Runtime flag gate assertEnabled on store routes (BR-25).

Courier implemented (27/56): credentials masked list, reveal
(one courier, column>legacy merge), PUT upsert (blank=keep),
PATCH enabled (only enabled), generate-webhook-secret (32B hex),
default-note get/put (SystemSetting), dispatch validation,
dispatch-logs (50), webhook-status (presence + REDX env),
webhook-attempts list/summary/detail, order-tracking Dispatch
rows, customer-history cached read (phone required), accounts
list/create/update/delete/make-default (label required, first=
default, default disable/delete guards, dispatch/assignment
delete guards — Node messages exact), channel-assignments
CRUD (kind validation, replace), channel-options, credential-
sets list (hasApiKey/hasSecret/hasWebhook flags) + create
(cipher seam).

Seams: `CredentialCipher` trait (Node EncryptionService
AES-256-GCM) — bin wires None, so credential-bearing writes
honest 501, never plaintext. Provider clients not yet seamed
as traits; dispatch/test-connection/etc validate then 501.

## Honest 501 remaining
- Stores 44: internal release-identity, availability bulk+job,
  bridge v1 (5), store-install, import/import-catalog/retry/
  image-status, overrides keep/reset/reset-all, reconcile-orders,
  reconnect, remote-product, sku-mappings, sync/sync-product/
  sync-all/stock-sync (enqueue), test-connection, webhook
  replay/ensure/health, OAuth Shopify/Woo (5), sync attempts
  retry/retry-all, overrides history/retry, product-history,
  publish, retention purge, webhook intake (3).
- Courier 29: credential-sets update/delete/make-default/reveal
  (decrypt seam), customer-history refresh, webhook intake
  (legacy + 4 signed), cities/zones, dispatch booking, Pathao
  bulk/info, RedX cancel/charge/parcel/track, Carrybee
  details/cancel, Steadfast balance/bulk/payment(s)/
  police-stations/reconcile-return/return(s).

## Gaps / divergences (named)
- No live-DB proof; column shapes from Node specs/repos, verify
  DDL at golden (Store kind/status enum casts, StoreHealthCheck
  columns, SyncAttempt/StoreSyncIssue/ProductStoreFieldState
  status vocabulary, CourierCustomerHistory table name,
  SystemSetting value jsonb shape, assignment/availability
  conflict targets).
- Stores list: lazy NATIVE ensure + pending/stale provider
  probes not ported (read never fakes status). Create: platform
  binding claim, per-provider limit, provisioning, webhook
  ensure not ported. Disconnect: platform binding flip absent.
- Accounts create: multiple-accounts feature gate + console
  `courier_accounts_per_courier` per-courier limit enforced in
  handler (both create surfaces); required fields validated;
  partial credential merge on update; fieldsPresent/
  hasStoreShopId from decrypted blob (names only).
- sanitize truncates by char, Node by grapheme cluster.
- Guard metadata enforced by guard lane, not here.

## Wave 14 provider legs
Real reqwest client in ecomate-integrations outbound::provider
(15s timeout, Node BASE_URLS/paths/headers/messages, credentials
redacted Debug, never logged; encrypted blob only via cipher
decrypt seam, None = honest 501).
- Courier implemented +11: cities, zones, steadfast balance,
  steadfast dispatch booking (payload caps/strip, other couriers
  501), redx parcel/track/charge/cancel, carrybee details/cancel,
  pathao info. Bin wires ProviderHttp::new() (no call until request).
- Stores +5: test-connection (real reachability probe + health
  row; authenticated=false until adapter+cipher, never faked),
  sync/sync-product/stock-sync/sync-all behind SyncEnqueuer seam
  (bin None = honest 501).
- Remaining 501: courier bulk/payments/returns/police/webhook
  intake/customer-history refresh/credential-sets write legs;
  stores OAuth/bridge/import/webhook legs.
- No live provider calls; builders/parsers golden-tested.

## Wave 19a provider legs (Shopify/Woo adapters + courier booking)
Node evidence fetched main (courier-manager.service/controller,
courier-settle-guard, address-format, order-recipient; stores
providers contract/base/shopify/woocommerce/webhook-crypto,
oauth state/service/controller, stores.service testConnection).
- Integrations: outbound/store.rs StoreProvider trait +
  ShopifyStore/WooStore (15s; Woo Basic header system_status/
  products/orders/findBySku; Shopify client-credentials exchange
  or oauthAccessToken header, shop.json probe + webhooksOk +
  apiVersion fallForward, orders.json cursor + buyerIp, GraphQL
  findBySku + REST fallback, listProducts loud stub per Node);
  OAuth pure legs (state sign/verify 15m, authorize URLs, install
  HMAC, 24h timestamp, success/declined HTML, code exchange
  expiring=1). outbound/courier_booking.rs payload builders
  (steadfast/pathao/redx/carrybee, caps/sanitize/name/phone/
  collectable/weight Node rules, RedX area + Carrybee store_id/
  collectable/quantity guards Node-exact messages), booking calls
  with Fix-5 retry (5xx/network x3, never 4xx), permanent-error
  shaping + auth hints, steadfast bulk extended + entry-code
  sentences, pathao bulk 202-accepted shape, steadfast payments/
  payment/police-stations/returns/return/create-return.
  provider.rs: raw_fetch + redact_secrets (Node port).
- Courier wired +8: dispatch/{courier} ALL couriers (already-
  dispatched + PENDING-payment gates, Node result array, Order
  stamp + Dispatch row best-effort), steadfast/bulk, pathao/bulk,
  steadfast/payments, steadfast/payment/{id},
  steadfast/police-stations, steadfast/returns,
  steadfast/return/{id}, steadfast/return (POST).
- Stores wired +6: test-connection authenticated (adapter probe,
  override credentials, health row, PENDING->CONNECTED,
  providerStoreId fill; CUSTOM honest 501), remote-product
  {exists,externalId?}, oauth shopify authorize/callback,
  woocommerce authorize/callback/return (persist only via cipher
  seam; cipher None = 501 before Shopify exchange; Woo non-200
  revokes keys — consequence named in code).
- Still 501: courier credential-sets update/delete/make-default/
  reveal, customer-history refresh, webhook intake (legacy + 4
  signed), steadfast/reconcile-return (return mapping/stock leg);
  stores CUSTOM bridge adapter + bridge v1 (5), internal
  release-identity, availability bulk+job, store-install,
  import/import-catalog/retry/image-status, overrides
  keep/reset/reset-all/history/retry, reconcile-orders, reconnect,
  sku-mappings, webhook replay/ensure/health, sync attempts
  retry/retry-all, product-history, publish, retention purge,
  webhook intake (3). Sync enqueue seam unchanged (bin None 501).
- Credential resolution centralized (2026-12-28): manual
  credentialSetId -> channel assignment (website/showroom/
  messaging/call-center, per-channel separate Store/Shop ID,
  Steadfast none) -> default account -> legacy row; bulk groups
  per resolved account; Dispatch stamps credentialSetId +
  courierStoreShopId. Assignment integrity enforced (409 without
  replace, courier/enabled/channel-exists, Steadfast separate-ID
  reject, explicit-null clear); channel-options enumerates
  EcoMate Websites/showrooms/entities with assignment state.
- Gaps/divergences named: already-
  dispatched = any Dispatch row (live-row definition unverified);
  dispatch log/timeline/name-note persistence absent; pathao bulk
  accepted Dispatch row status DISPATCHED (Node bulk_accepted
  courierStatus + notes absent); grapheme caps are char caps;
  store timeout 15s (Node Woo 30s); no Shopify token cache
  (fresh exchange = forceRefresh semantics) and no expiring-token
  refresh/rotated-pair persistence; capabilities object omitted
  from test-connection; Shopify identity via REST shop.json
  (Node GraphQL); Shopify app env-only (console config absent);
  OAuth entitlement/limit + platform binding + webhook ensure
  absent; Dispatch/Order/Store column shapes verify at golden.
- No live provider calls; builders/parsers/state golden-tested.

## Wave 20 bridge/import + courier webhook intake
- Stores +8 routes: bridge v1 config/contact-check/
  restriction-check/incomplete-orders/tracking-events (HMAC
  exact Node strings, 5-min replay, generic 401, secret via
  cipher seam; tracking capture leg conditional 501 — no
  tracking seam in StoresState; config server tokens NOT
  returned, divergence named), import/import-catalog/retry
  (validation/dedup/batch-run real; enqueue conditional 501
  before batch creation until worker overrides
  supports_import_enqueue/enqueue_import_pages).
- Courier +5: webhook intake legacy + 4 signed (raw-body HMAC/
  verbatim secret, attempt persistence, Idempotency-Key dedup,
  status map, dispatch/order advance, return signals;
  conditional 501: encrypted secret without cipher, Steadfast
  COD-change recompute seam; OrdersService.updateStatus side
  effects no seam, named).
- CredentialCipher::decrypt_text seam added (AppCipherAdapter
  impl). No live DB/provider proof; parity-ticked 0.

## Wave 23 stores remainder (25 unconditional 501 mounts -> 0)
Node evidence main (stores controllers/services + drizzle COLS):
internal-stores, distribution, store-install, store-orders,
sync-ops + sync-retry, store-overrides + product-sync overrides,
stores.service reconnect/ensure/release/install, webhook intake/
health/failures, import imageStatus.
- Implemented SQL/pure (12): release-identity (identity clear +
  DISCONNECTED, NATIVE untouched, slug/tenant validation),
  availability bulk (all_on/all_off DISABLE confirm, NATIVE
  excluded, >50 background job + job status, Node in-memory map
  shape), store-install (Shopify HMAC + 24h freshness + escaped
  HTML; host TenantContext, no platform-binding resolver = 404
  named gap), import image-status (IMAGES_* reason parsing),
  sku-mappings (upsert + UNMATCHED_SKU issue, BR-17), overrides
  keep (SQL rebase + audit run/item), overrides reset-all empty
  case, overrides history (humanize/dedupe/fallback; actor name
  resolution omitted), overrides retry (PENDING attempts, BR-26),
  product-history (hashes stripped), webhooks health (stored
  summary + failure-rate alert issue upsert), reconnect
  (preserved webhookSecret matrix, cipher-seam credential row,
  PENDING; binding flip + hook force-recreate best-effort gaps).
- Conditional 501 seam legs (real validation/SQL first, seam
  checked before run/delivery claim): publish, retention purge,
  reconcile-orders, sync attempts retry/retry-by-ids/retry-all,
  webhook-failure replay, webhook intake order/product topics —
  all via new SyncEnqueuer::enqueue_job/supports_job_enqueue
  default-false seam (bin unwired = 501 named). Webhook intake
  x3 otherwise real: Woo probe gate, generic 401, HMAC verify
  (integrations verify_store_delivery), missing-delivery 400 +
  anomaly row, sanitized failure rows (no PII/secrets/raw body),
  deliveryKey dedupe claim, non-order ack, scope-skip ack;
  custom checkout.lead/review.created ingest = conditional 501
  after claim (no seam in StoresState). Tenant via host context
  (platform-binding resolver absent, named).
- Conditional 501 provider legs: webhooks ensure (Woo secret
  ensure real first, Node order; provider ensureWebhooks not in
  integrations StoreProvider trait), overrides reset/reset-all
  with drift (upsertProduct push not in trait).
- Fix: put_product_availability assignment column enabled ->
  available + source MANUAL (Node upsertAssignment evidence).
- Gaps: no live DB/provider proof, parity 0; StoreSkuMapping /
  StoreWebhookDelivery / issue+failure conflict targets, audit
  run scope/status, hashFieldValue eco-field source (Product row
  column + canonical JSON) verify at golden; entitlement gates
  (manual-reauth, webhook plan) absent as before.
--- courier wave23 section appended from courier lane ---

## Wave 23 courier remainder (last 6 mounts; 56/56 wired)
Node evidence: main (steadfast-credential-sets.service,
courier-secret-accounts-drizzle.repository,
courier-customer-history.{controller,service},
courier-webhook.service reconcileSteadfastReturn,
courier-manager.service getSteadfastReturnStatus).
- credential-sets PUT/DELETE/make-default/reveal: label update
  (404-before-400, 'Set label is required'), delete guards Node
  order/messages (dispatch refs, then default; no assignment
  guard), make-default (no enabled guard), toMeta shape.
  Reveal: per-field decrypt_text else credentialsEnc blob;
  enc present + cipher absent/failing = conditional 501
  'credential decrypt seam not wired'; AuditLog row
  (courier.credential_set.reveal, no secret material, actor
  unknown to lane) must land before values leave — Node has
  no audit leg, added per wave-23 rule.
- CONDITIONAL 501 named: credential-sets PUT secret fields
  (apiKey/secretKey/webhookSecret present, !== '') — Node
  writes per-field *Enc via encrypt(text); CredentialCipher
  seam has no encrypt_text (trait lives outside courier/ lane
  scope) and blob-only write would leave stale per-field keys
  winning in Node booking/reveal. Label-only PUT is real.
  Pre-existing divergence: Rust create writes blob only.
- customer-history/refresh: force getCustomerHistory/getAll,
  CourierReportCache (TTL 5d, fresh/stale/no_data), Steadfast
  fraud_check/score (429 backoff x3, default-set auth),
  Pathao merchant login+user/success (actual counts first,
  show_count gate, calibration setting, smart scale), RedX
  login+success-return-rate, Carrybee csrf/login/session/
  customer. Provider seam absent = conditional 501 before any
  cache write. GET customer-history corrected to same Node
  shape {report,cached,fresh,fetchedAt} (was cached-rows read
  of a non-Node table).
- steadfast/reconcile-return: status only from
  status_with_return_status_by_cid, non-return = reconciled
  false shape, order consignment->dispatch resolution, order
  courier stamp, fill-manual, dispatch upsert, advance
  (Return Pending/Partial, never Returned), Return stage only
  (partial no-auto-create = HELD), timeline, stockReconciled
  false, codOwed false. Booking-set credential resolution =
  existing single-row provider gap.
- Remaining courier honest-501 mounts: 0. Conditional legs
  above + earlier named gaps stand. No live DB/provider
  proof; parity-ticked 0.
