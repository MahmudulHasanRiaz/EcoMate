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
