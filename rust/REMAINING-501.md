# Remaining honest-501 inventory

## Delta 2026-12-25 (scanner execute / job CV / attendance probe lane)

Implemented, removing their unconditional 501 sites: scanner
execute (all five purposes incl. batch + DISPATCH_RETURN damage
items via rtn buildDamageMap/persistDispatchDamage; delegates
dispatch/rtn/orders/returns handlers), job apply (multipart +
honeypot + CV magic-byte/private-local storage) + CV
download/delete, attendance-device TCP probe test/sync (3s, Node
error strings, sync-state writes) + credential encryption on
create (AppCipher Node format). Remaining in these modules:
scanner resolve DISPATCH_RETURN/RETURN_RECEIVE linked-candidate
legs (1 site). Parity tick still 0 — implemented != proven.

## Recount 2026-12-25 (lane A, head ea5cec5 + this batch)

Method: textual call/construction sites of
`not_implemented`/`not_yet`/`not_ported` in rust/crates+bins,
excluding helper definitions (51) and comments. **124 sites:
35 unconditional, 88 seam/input-conditional, 1 intentional**
(auth fallback). Biggest modules: marketing 23, stores 22,
courier 15 (mostly credential/provider seam-conditional).
This batch fixes 2 unconditional: entitlements refresh +
tenancy registry refresh (Notify trigger into bin poller).
Remaining unconditional are money cascades (exchange/refunds/
returns/rtn), import CSV, tenant-backup/migration storage,
job CV storage, campaigns send (email seam exists, claim/
recipient port missing), cache-purge (2/4 layers need Node
semantics), pos-analytics xlsx, scanner, attendance devices.
Parity tick still 0 — implemented != proven.

---

Method: grep route mounts whose handler is the module `not_yet` /
`not_ported` stub in every `crates/*/src/**/mod.rs` (method-level
count), plus conditional-501 sites (implemented route, seam-None /
partial leg returns 501). Parity-ticked: 0 everywhere — implemented
here means code present, NOT golden/isolation/staging proven.

## Headline counts (before wave 20)

- Unconditional 501 mounts, live code: **309**
  - tenant-api (ecomate-api): **210** of 1,185 registered routes
  - saas-api (ecomate-platform): **99** of 380 registered routes
  - auth: 2 explicit (`/two-factor/send-otp`, `/two-factor/verify-otp`)
    + fallback 501 for admin/org-write surface
- Dead code warning: `crates/ecomate-platform/src/billing/` is an
  orphan dir (not declared in lib.rs, never compiled) holding 80
  further `not_yet` mounts. Real billing lives in `subscriptions/`.
  Delete the orphan dir in a cleanup batch; do not count it.
- Conditional 501: ~55 sites across sweep modules (one
  `HttpError::new(501,...)` helper per module) + seam-None legs
  (cipher/storage/sync-enqueue/provider) in stores, courier,
  marketing, settings, media, hr, pos, accounting, settlement,
  analytics. Route counts as implemented; leg is not.

## Ranked by module (unconditional mounts, biggest first)

| # | Module | 501 mounts | Nature |
|---|--------|-----------:|--------|
| 1 | ecomate-api/warehouses | 40 | warehouses/zones/suppliers/purchases/GRN CRUD+money |
| 2 | ecomate-api/stores | 33 | bridge v1, import, sync retry/publish, webhook intake, overrides |
| 3 | ecomate-platform/settings | 31 | console settings writes + secret sections |
| 4 | ecomate-api/stock | 27 | inventory adjust/transfer/reconcile/valuation/reports |
| 5 | ecomate-api/payments | 27 | payments + gateways (bkash/piprapay/bank/overrides) |
| 6 | ecomate-platform/tenants | 25 | lifecycle/provisioning/domains slices |
| 7 | ecomate-platform/internal | 24 | internal writes/mail/sms/entitlements |
| 8 | ecomate-api/marketing | 20 | funding/payments money, attribution, capture, webhooks, suggestions |
| 9 | ecomate-api/settings | 15 | branding/footer/storefront/storage/PWA composition, feeds, smtp topup |
| 10 | ecomate-api/courier | 11 | webhook intake (5), credential-set reveal, history refresh, reconcile-return |
| 11 | ecomate-platform/operators | 11 | operator writes/invites/sessions/mfa reset |
| 12 | ecomate-api/media | 8 | upload/reprocess/backfill/migrate-orphans |
| 13 | ecomate-api/tracking | 8 | tracking events/identity/page-view + admin replay |
| 14 | ecomate-platform/plans | 8 | plan writes |
| 15 | ecomate-api/dispatch | 7 | dispatch assign/status/cancel-preview/sync-status |
| 16 | ecomate-api/orders_extra | 6 | order update/items/staff-partial-return/bulk dispatch |
| 17 | ecomate-api/hr | 4 | employee create/update/delete (central-auth saga) |
| 18 | ecomate-api/accounting | 2 | backfill-journals, salary-structure create |
| 19 | ecomate-api/inbox_extra | 2 | (see INBOX-COVERAGE) |

Tenant priority read: warehouses+stock+payments = 94 mounts are
plain CRUD/money SQL (no provider seam) — highest value next.
Stores/courier/marketing legs are seam/provider-shaped; wave 20
takes bridge+import, courier webhook intake, attribution+capture.

## Full route list per module

## ecomate-api/warehouses: 40
- GET /api/warehouses
- POST /api/warehouses
- GET /api/warehouses/bin-locations
- GET /api/warehouses/bin-locations
- PUT /api/warehouses/bin-locations
- DELETE /api/warehouses/bin-locations
- GET /api/warehouses/bin-locations
- POST /api/warehouses/bin-locations
- PUT /api/warehouses/bin-locations
- DELETE /api/warehouses/bin-locations
- GET /api/warehouses/{id}/zones
- POST /api/warehouses/{id}/zones
- PUT /api/warehouses/{id}/zones
- DELETE /api/warehouses/{id}/zones
- GET /api/warehouses/{id}/zones
- POST /api/warehouses/{id}/zones
- PUT /api/warehouses/{id}/zones
- DELETE /api/warehouses/{id}/zones
- GET /api/warehouses/{id}/zones
- POST /api/warehouses/{id}/zones
- PUT /api/warehouses/{id}/zones
- DELETE /api/warehouses/{id}/zones
- GET /api/suppliers
- POST /api/suppliers
- GET /api/suppliers
- PUT /api/suppliers
- DELETE /api/suppliers
- GET /api/suppliers/{id}/payments
- POST /api/suppliers/{id}/payments
- GET /api/suppliers/payments/{paymentId}
- GET /api/purchases
- POST /api/purchases
- GET /api/purchases/grn/{grnId}
- GET /api/purchases/grn/{grnId}
- PUT /api/purchases/grn/{grnId}
- DELETE /api/purchases/grn/{grnId}
- POST /api/purchases/{id}/cancel
- POST /api/purchases/{id}/short-close
- POST /api/purchases/{id}/grn
- GET /api/purchases/{id}/grns

## ecomate-api/stores: 33
- POST None
- POST /api/products/{id}/store-availability/bulk
- GET /api/products/{id}/store-availability/bulk
- GET /api/store-bridge/v1/config
- GET /api/store-bridge/v1/contact-check
- POST /api/store-bridge/v1/incomplete-orders
- GET /api/store-bridge/v1/restriction-check
- POST /api/store-bridge/v1/tracking/events
- GET /api/store-install
- POST /api/stores/{id}/import
- GET /api/stores/{id}/import-catalog
- GET /api/stores/{id}/import-catalog
- POST /api/stores/{id}/import/runs/{runId}/retry
- POST /api/stores/{id}/products
- POST /api/stores/{id}/products
- POST /api/stores/{id}/products
- POST /api/stores/{id}/reconcile-orders
- POST /api/stores/{id}/reconnect
- POST /api/stores/{id}/sku-mappings
- POST /api/stores/{id}/sync-states
- POST /api/stores/{id}/webhooks/ensure
- GET /api/stores/{id}/webhooks/health
- POST /api/sync/attempts/{id}/retry
- POST /api/sync/attempts/retry
- POST /api/sync/attempts/retry-all
- GET /api/sync/overrides/history
- POST /api/sync/overrides/retry
- GET /api/sync/product-history
- POST /api/sync/publish
- POST /api/sync/retention/purge
- POST /api/webhooks/stores/custom/{storeKey}
- POST /api/webhooks/stores/shopify/{storeKey}
- POST /api/webhooks/stores/woocommerce/{storeKey}

## ecomate-platform/settings: 31
- PATCH /api/settings
- PATCH /api/settings/smtp
- POST /api/settings/smtp/test
- PATCH /api/settings/trial
- PATCH /api/settings/billing
- PATCH /api/settings/tax
- PATCH /api/settings/branding
- PATCH /api/settings/maintenance
- PATCH /api/settings/landing
- PATCH /api/settings/landing
- GET /api/settings/landing
- PATCH /api/settings/landing
- GET /api/settings/landing
- PATCH /api/settings/landing
- GET /api/settings/landing
- POST /api/settings/sms-gateway/test
- GET /api/settings/sms-gateway/test
- PATCH /api/settings/sms-gateway/test
- GET /api/settings/sms-gateway/test
- PATCH /api/settings/sms-gateway/test
- GET /api/settings/sms-gateway/test
- PATCH /api/settings/sms-gateway/test
- GET /api/settings/sms-gateway/test
- PATCH /api/settings/sms-gateway/test
- GET /api/settings/sms-gateway/test
- PATCH /api/settings/sms-gateway/test
- GET /api/settings/ad-tracking
- PATCH /api/settings/ad-tracking
- GET /api/public/branding
- GET /api/public/landing-settings
- GET /api/public/oauth-providers

## ecomate-api/stock: 27
- GET /api/inventory/low-stock
- GET /api/inventory/replenishment
- GET /api/inventory/logs
- GET /api/inventory/transfers
- GET /api/inventory/stock-overview
- GET /api/inventory/product-lookup
- POST /api/inventory/adjust
- POST /api/inventory/bulk-adjust
- GET /api/inventory/valuation
- GET /api/inventory/valuation/managed
- GET /api/inventory/ledger
- GET /api/inventory/reports/fast-moving
- GET /api/inventory/reports/dead-stock
- GET /api/inventory/reports/aging
- POST /api/inventory/transfer
- GET /api/inventory/transfer-requests
- POST /api/inventory/transfer-requests
- POST /api/inventory/transfer-requests
- POST /api/inventory/reconcile
- POST /api/inventory/reconcile/apply
- POST /api/inventory/reconcile/fix-all
- POST /api/inventory/reconciliation/q8-settle
- GET /api/inventory/physical
- POST /api/inventory/physical/adjust
- POST /api/inventory/physical/bulk-adjust
- GET /api/inventory/physical/reservations
- DELETE /api/inventory/physical/reservations/{id}

## ecomate-api/payments: 27
- GET /api/payments
- GET /api/payments/settings
- POST /api/payments/{orderId}
- PUT /api/payments/{id}/verify
- POST /api/payments/bkash/create
- GET /api/payments/bkash/callback
- POST /api/payments/piprapay/create
- GET /api/payments/piprapay/return
- POST /api/payments/piprapay/webhook
- GET /api/gateways
- POST /api/gateways
- GET /api/gateways/admin
- GET /api/gateways/options
- PUT /api/gateways/options/{type}
- GET /api/gateways/payment-form
- GET /api/gateways/bank-accounts
- POST /api/gateways/bank-accounts
- PUT /api/gateways/bank-accounts
- DELETE /api/gateways/bank-accounts
- GET /api/gateways/product-overrides/{productId}
- PUT /api/gateways/product-overrides/{productId}
- DELETE /api/gateways/product-overrides/{productId}
- GET /api/gateways/combo-overrides/{comboId}
- PUT /api/gateways/combo-overrides/{comboId}
- DELETE /api/gateways/combo-overrides/{comboId}
- GET /api/gateways/{code}
- PUT /api/gateways/{code}

## ecomate-platform/tenants: 25
- POST None
- DELETE /api/tenants/summary
- GET /api/tenants/{id}/export
- POST /api/tenants/{id}/exports
- GET /api/tenants/{id}/exports
- GET /api/tenants/{id}/exports
- POST /api/tenants/{id}/restore
- POST /api/tenants/{id}/impersonate
- POST /api/tenants/{id}/impersonate
- POST /api/tenants/{id}/purge
- POST /api/tenants/{id}/purge
- POST /api/tenants/{id}/repair-owner
- PATCH /api/tenants/{id}/status
- PATCH /api/tenants/{id}/status
- POST /api/tenants/{id}/extend-trial
- POST /api/tenants/{id}/change-plan
- POST /api/tenants/{id}/cancel
- GET /api/tenants/{id}/cancel
- POST /api/tenants/{id}/cancel
- DELETE /api/tenants/{id}/cancel
- POST /api/tenants/{id}/cancel
- POST /api/tenants/{id}/cancel
- PATCH /api/tenants/{id}/cancel
- POST /api/tenants/{id}/cancel
- GET /api/public/tenants/{id}/host

## ecomate-platform/internal: 24
- POST /api/internal/tenants/registry
- POST /api/internal/tenants/registry
- POST /api/internal/tenants/registry
- GET /api/internal/tenants/registry
- GET /api/internal/payment-methods
- GET /api/internal/settings/oauth
- GET /api/internal/settings/oauth
- GET /api/internal/settings/oauth
- GET /api/internal/settings/oauth
- POST /api/internal/auth-mail/send
- POST /api/internal/saas-smtp/send
- POST /api/internal/saas-sms/send
- POST /api/internal/tenant-sms/send
- GET /api/internal/email-balance
- GET /api/internal/sms-balance
- GET /api/internal/sms-availability
- POST /api/internal/sms-availability
- POST /api/internal/sms-availability
- GET /api/internal/sms-availability
- POST /api/internal/sms-availability
- GET /api/internal/sms-availability
- POST /api/internal/sms-availability
- GET /api/internal/sms-availability
- GET /api/internal/sms-availability

## ecomate-api/marketing: 20
- POST None
- GET None
- POST /api/marketing/ads/{p1}/product
- GET /api/marketing/ads/{p1}/products/suggestions
- POST /api/marketing/analysis/allocations/rebuild
- POST /api/marketing/analysis/sync
- POST /api/marketing/attribution/rebuild
- POST /api/marketing/audit
- GET /api/marketing/audit
- POST /api/marketing/capture
- POST /api/marketing/funding
- POST /api/marketing/funding/{p1}/post
- POST /api/marketing/funding/consume
- POST /api/marketing/insights
- POST /api/marketing/payments/{p1}/post
- POST /api/marketing/payments/{p1}/reconcile
- GET /api/marketing/payments/credit-due
- POST /api/marketing/snapshots/products/rebuild
- GET /api/marketing/webhooks/meta
- POST /api/marketing/webhooks/meta

## ecomate-api/settings: 15
- GET /api/system-settings/{key}
- GET /api/system-settings/admin-pwa-manifest
- GET /api/system-settings/branding
- GET /api/system-settings/footer-config
- GET /api/system-settings/inbox-pwa-manifest
- GET /api/system-settings/pos-pwa-icon/{kind}
- GET /api/system-settings/pos-pwa-manifest
- GET /api/system-settings/storage
- GET /api/system-settings/storefront
- GET /api/system-settings/storefront
- GET /api/system-settings/storefront
- POST /api/settings/smtp/topup
- GET /api/v1/feeds/catalog/{token}/{platform}
- GET /api/v1/feeds/config/{id}/preview
- GET /api/v1/feeds/taxonomy

## ecomate-api/courier: 11
- DELETE /api/couriers/cities
- PUT /api/couriers/cities
- POST /api/couriers/cities
- GET /api/couriers/credential-sets/{id}/reveal
- POST /api/couriers/customer-history/refresh
- POST /api/couriers/steadfast/reconcile-return
- POST /api/couriers/webhook/{courier}
- POST /api/webhooks/courier/carrybee
- POST /api/webhooks/courier/pathao
- POST /api/webhooks/courier/redx
- POST /api/webhooks/courier/steadfast

## ecomate-platform/operators: 11
- POST /api/users/roles
- GET /api/users/invites
- POST /api/users/invite
- POST /api/users/invite/accept
- DELETE /api/users/invites/{id}
- PATCH /api/users/invites/{id}
- DELETE /api/users/invites/{id}
- POST /api/users/{id}/reset-password
- POST /api/users/{id}/mfa/reset
- GET /api/users/{id}/sessions
- DELETE /api/users/{id}/sessions

## ecomate-api/media: 8
- GET /api/files
- POST /api/media/{id}/reprocess
- POST /api/media/backfill
- POST /api/media/backfill-avif
- POST /api/media/backfill-derivatives
- POST /api/media/migrate-orphans
- POST /api/media/recover-stuck
- POST /api/media/reprocess-failed

## ecomate-api/tracking: 8
- GET /api/tracking/admin/dead
- GET /api/tracking/admin/monitoring/health
- POST /api/tracking/admin/replay/{p1}
- POST /api/tracking/admin/replay/bulk
- POST /api/tracking/context
- POST /api/tracking/events
- GET /api/tracking/identity
- POST /api/tracking/page-view

## ecomate-platform/plans: 8
- POST None
- PATCH None
- POST /api/plans/{id}/versions
- POST /api/plans/{id}/archive
- POST /api/plans/{id}/archive
- POST /api/plans/{id}/archive
- GET /api/public/plans
- GET /api/public/add-ons

## ecomate-api/dispatch: 7
- POST /api/dispatch
- DELETE /api/dispatch/{p1}
- POST /api/dispatch/{p1}/assign
- POST /api/dispatch/{p1}/confirm-panel-cancel
- PATCH /api/dispatch/{p1}/status
- POST /api/dispatch/cancel-preview
- POST /api/dispatch/sync-status

## ecomate-api/orders_extra: 6
- PUT /api/orders/{id}
- POST /api/orders/{id}/items
- DELETE /api/orders/{id}/items/{p2}
- POST /api/orders/{id}/staff-partial-return
- POST /api/orders/bulk/dispatch
- GET /api/orders/staff/list

## ecomate-api/hr: 4
- POST /api/employees
- DELETE /api/employees
- PUT /api/employees
- GET /api/employees/search/ba-users

## ecomate-api/accounting: 2
- POST None
- POST /api/payroll/salary-structure

## ecomate-api/inbox_extra: 2
- POST /api/inbox/public/website/status
- POST /api/inbox/public/website/status

TOTAL 389

## Wave 20 lane A delta (integrated in wave20-remaining/rust)

Unconditional 501 mounts: **309 -> 292** (-17). Implemented
15 routes; 2 marketing rebuilds renamed to named-501 (still 501,
not implemented — count drop overstates by 2).

| Module | Before | After | Implemented |
|--------|-------:|------:|-------------|
| ecomate-api/stores | 33 | 25 | bridge v1 x5 (config/contact-check/restriction-check/incomplete-orders/tracking-events validation; tracking capture leg conditional 501, no seam), import + import-catalog + import retry (enqueue seam conditional 501 before batch-run creation) |
| ecomate-api/courier | 11 | 6 | webhook intake x5 (legacy + steadfast/pathao/redx/carrybee signed, attempt persistence, idempotency) |
| ecomate-api/marketing | 20 | 16 | capture + attribution/rebuild; allocations/snapshots rebuild = named 501 |
| tenant total | 210 | 193 | |
| saas total | 99 | 99 | untouched |
| **live total** | **309** | **292** | |

Conditional-501 legs added/named: bridge tracking capture (no
tracking seam), import enqueue (SyncEnqueuer default unwired;
worker must override supports_import_enqueue/enqueue_import_pages),
courier encrypted-secret-without-cipher 501, Steadfast COD-change
recompute seam 501. Next biggest: warehouses 40, platform
settings 31, stock 27, payments 27, platform tenants 25,
stores 25, platform internal 24.

## Wave 24 lane C delta

Unconditional 501 mounts removed: **12** (inbox 4, hr 4,
accounting 2, inbox_extra 2). Zero unconditional mounts
remain in those four modules. Conditional named seams left:
WhatsApp embedded-signup provider exchange, voice ffmpeg
transcode, catalog order-create, central-auth saga when
INTERNAL_SERVICE_SECRET absent (employee create/delete/
search), plus pre-existing conditional legs. Details:
INBOX-COVERAGE.md / HR-POS-COVERAGE.md /
ACCOUNTING-COVERAGE.md wave-24 sections.
