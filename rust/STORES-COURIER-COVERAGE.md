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
- Accounts create: multiple-accounts feature/limit gate absent;
  fieldsPresent from enc columns only (hasStoreShopId false).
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
- Gaps/divergences named: single credential row (no channel-
  assignment/account/set resolution, setId ignored); already-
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
