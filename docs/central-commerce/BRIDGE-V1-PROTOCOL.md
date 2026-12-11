# EcoMate Bridge v1 Protocol (Custom Provider)

SaaS port of the upstream protocol (`feature/central-commerce-p0`,
`a7ea95f5`), plan `docs/Commandcode/EcoMate SaaS — Multi-Tenant Conversion
Plan` §3.12. Ported 2026-11-22 for Phase 9 (central-commerce, built
multi-tenant first). See `PORT-RECORD.md` in this directory for the sync
boundary.

**SaaS deltas vs upstream** (the rest of this document is verbatim):

- **Webhook callback URL carries `:storeKey`.** Upstream webhooks POST to
  `{callbackBaseUrl}/api/webhooks/stores/custom`; the SaaS intake is
  tenant-routed, so the registered URL is
  `{callbackBaseUrl}/api/webhooks/stores/custom/:storeKey` where
  `storeKey` is the `Store.id` UUID (§2, §6). The same `:storeKey`
  segment applies to the WooCommerce and Shopify webhook URLs.
- **Callback host is the api host.** `{callbackBaseUrl}` is
  `https://api.<base>` — external stores call the platform-stable api host,
  and the Caddy edge routes `/api/webhooks/stores/*` to the tenant
  backend (ruling D1).
- **Contact-check carries the global `/api` prefix** (§8):
  `GET https://api.<base>/api/store-bridge/v1/contact-check?...`.
- **200-without-ingest.** A store whose tenant is downgraded or suspended
  still gets a `200` acknowledgement for a valid webhook, but the payload
  is audited and NOT ingested (no enqueue). The response body is identical
  to the success case — the bridge cannot distinguish the two (§2).

This document is the **published contract** a custom site implements so
EcoMate can connect to it using only this spec. The in-repo reference stub
bridge (`apps/backend/src/stores/providers/__tests__/reference-bridge.ts`,
test-only) implements exactly this document, and the conformance suite
(`bridge-conformance.spec.ts`) proves the adapter against it.

Conventions: `{endpoint}` is the bridge base URL entered in the connect
wizard (e.g. `https://store.example.com`, no trailing slash). JSON over
HTTPS. Timestamps are epoch **seconds**. Auth for EcoMate→bridge calls is
`Authorization: Bearer {bridgeKey}`. Auth for bridge→EcoMate webhooks is
HMAC (§2) with the shared webhook secret — **required** in the connect
wizard: order webhooks are rejected (`no-secret-configured`) without it.
EcoMate also signs its own EcoMate→bridge calls with the same secret and
scheme (`x-ecomate-signature` / `x-ecomate-delivery-id` /
`x-ecomate-timestamp`, §2) whenever a secret is configured; bridges SHOULD
verify it when present and reject a present-but-invalid or stale signature
even with a valid bearer key. Bearer-only remains accepted for peers that
have not adopted signing yet.

No secrets appear in this document. All examples use placeholders.

---

## 1. Manifest discovery

```
GET {endpoint}/.well-known/ecomate-bridge
Authorization: Bearer {bridgeKey}
Accept: application/json
```

Success: `200` with:

```json
{
  "bridge": "ecomate-bridge/1.0",
  "storeId": "bridge-store-1",
  "displayName": "Dhaka flagship",
  "capabilities": {
    "products": true,
    "variations": true,
    "variantDelete": true,
    "categories": true,
    "media": true,
    "mediaReuse": true,
    "delete": true,
    "seo": true,
    "costPrice": false,
    "weight": true,
    "dimensions": true,
    "slug": true,
    "orders": true,
    "webhooks": true,
    "orderStatusUpdate": true,
    "orderStatusUpdateTargets": ["cancelled", "completed"],
    "stockStatusFidelity": "faithful",
    "contactCheckExposure": true,
    "combos": false
  },
  "categoryModel": "custom",
  "seoModel": "native",
  "mediaModel": "url-fetch",
  "webhookTopics": ["order.created", "order.updated", "product.updated"],
  "mediaProbeUrl": "https://store.example.com/cdn/probe.jpg"
}
```

Validation rules (enforced by `CustomBridgeProvider`, tested in
conformance):

1. `storeId` (non-empty string) is **required** — it feeds
   `Store.identityFingerprint` (§8.10 duplicate protection). A 200 without
   it is treated as `permissionsOk: false`, never as a connected store.
2. `capabilities` is optional; absent keys fall back to EcoMate's safe
   defaults (products/variations/categories/media/delete/seo/weight/
   dimensions/slug/orders/webhooks/order-status `true`, `variantDelete`
   `true`, `mediaReuse` `true`, `costPrice` `false`, `stockStatusFidelity`
   `"faithful"`, `contactCheckExposure` `true`,
   `orderStatusUpdateTargets` `["cancelled", "completed"]`).
3. **Narrowing only.** A manifest may turn a default-`true` capability to
   `false` (EcoMate then gates that surface: capability-gated skips with an
   explicit reason, never silent writes). A manifest may NOT widen a
   default-`false` capability, **except `costPrice`**, which the manifest
   may enable — cost stays push-only and is never customer-facing (BR-23).
4. **`combos` MUST be `false`.** EcoMate forces `false` even if the
   manifest claims `true`: combos are skipped with an explicit reason and
   never fabricated (BR-22).
5. `orderStatusUpdateTargets` is intersected with the canonical
   `["cancelled", "completed", "on-hold", "confirmed", "processing",
   "shipped", "delivered", "returned", "refunded"]`; unknown targets are
   ignored. The widened journey targets (`confirmed`…`refunded`, §7) are
   opt-in per manifest: when declared, EcoMate prefers the widened target
   for that status; when not, the canonical mapping applies
   (Confirmed→`on-hold`, Delivered→`completed`, Returned→`cancelled`).
   A push to an unlisted target fails loud
   (`ORDER_STATUS_TARGET_UNSUPPORTED`), never a silent no-op (§8.6).
   `on-hold` (ingest-time Hold push, Boss 2026-11-24) is opt-in: a peer
   must declare it in its manifest — the default targets stay
   `["cancelled", "completed"]`.
6. `stockStatusFidelity` is `"faithful"` or `"unsupported"`.
   `"faithful"` means the bridge expresses IN/OUT faithfully via §4
   (status-only, **recommended default**). `"unsupported"` means EcoMate
   performs **zero writes** and runs read-only drift monitoring (BR-08,
   same as Shopify). No quantity, sentinel or placeholder value is ever
   written (BR-06).
7. `categoryModel` ∈ `custom|unsupported` (default `custom`);
   `seoModel` ∈ `native|unsupported` (default `native`);
   `mediaModel` ∈ `url-fetch|binary-upload|unsupported` (default
   `url-fetch`).
8. `webhookTopics` defaults to `["order.created", "order.updated",
   "product.updated"]` when absent.
9. `mediaProbeUrl` (optional) is HEAD-probed during Test Connection; when
   absent the media preflight reports `undefined` (not failure).

HTTP taxonomy for the manifest probe: `401` → reachable but not
authenticated; `403` → authenticated but not permitted; other non-200 →
reachable but not authenticated; network failure → unreachable as data,
never a throw. Missing `baseUrl`/`bridgeKey` → unreachable with zero HTTP
calls.

## 2. Webhook signing (bridge → EcoMate)

Deliveries POST to the URL registered via §6:

```
POST {callbackBaseUrl}/api/webhooks/stores/custom/:storeKey
```

`storeKey` is the `Store.id` UUID (SaaS tenant routing — the intake
resolves the tenant from the platform binding before any tenant DB query).
`{callbackBaseUrl}` is `https://api.<base>`.

Headers (all required except topic):

```
X-EcoMate-Signature:   hex HMAC-SHA256 over "{deliveryId}.{timestamp}.{rawBody}"
X-EcoMate-Delivery-Id: unique per delivery (e.g. UUID)
X-EcoMate-Timestamp:   epoch seconds
X-EcoMate-Topic:       order.created | order.updated | product.updated
                       | checkout.lead | review.created   (extension topics, §7A)
```

The HMAC key is the shared webhook secret. The timestamp must be within
**5 minutes** of EcoMate's clock (replay window). Verification reasons:
`no-secret-configured`, `missing-signature`, `missing-delivery-id`,
`stale-timestamp`, `bad-signature`. Error bodies are generic (never the
secret or the expected signature). `deliveryKey` uniqueness is the
authoritative dedupe; EcoMate answers 200 only after enqueue (§8.5,
BR-11/BR-21) — except for a downgraded/suspended tenant, which is
acknowledged 200 and audited WITHOUT ingest (see the SaaS deltas above).
The raw body is capped at 256KB; larger deliveries are rejected with 413.

## 3. Products, variants, media, categories, publication, delete

All calls carry `Authorization: Bearer {bridgeKey}`. All payloads are
§8.11 Table A shapes rendered in bridge vocabulary (names below); fields
the manifest disables are omitted by EcoMate (capability-gated, never
silent). EcoMate never sends quantities, secrets, or cost unless
`costPrice: true` was declared (§1 rule 3).

```
POST   /bridge/v1/products                 create {product}
PUT    /bridge/v1/products/{id}            update {product} (changed fields)
GET    /bridge/v1/products?sku={sku}&limit=1   first-contact lookup (BR-05)
DELETE /bridge/v1/products/{id}            capability-gated (BR-09, hard-delete path only)
POST   /bridge/v1/products/{id}/publication   {state: published|draft} (§8.8)
GET    /bridge/v1/products/{id}/variants?limit=250
POST   /bridge/v1/products/{id}/variants   create variant
PUT    /bridge/v1/variants/{id}            update variant
GET    /bridge/v1/categories?slug={slug}&parent={parentId}
POST   /bridge/v1/categories               {name, slug, parent_id}
PUT    /bridge/v1/categories/{id}          rename / re-parent
GET    /bridge/v1/media?hash={sha256}
POST   /bridge/v1/media                    url-fetch: {src, hash?} → {id} (hash enables reuse)
```

Bridge product shape (create/update accept partials on PUT):

```json
{
  "id": "br-9001",
  "name": "Fixture Tee",
  "short_description": "Short",
  "description": "Full",
  "sku": "SKU-001",
  "price": "250.00",
  "sale_price": null,
  "cost_price": "180.00",
  "weight": 0.5,
  "dimensions": { "length": 1, "width": 2, "height": 3 },
  "slug": "fixture-tee",
  "status": "published",
  "brand": "EcoMate",
  "tags": ["fixture", "tee"],
  "category_ids": ["12"],
  "images": [{ "src": "https://store.example.com/cdn/tee.jpg" }],
  "seo_title": "Tee",
  "seo_description": "Buy the tee",
  "custom_fields": { "material": "cotton" }
}
```

`status` is `published|draft`. `cost_price` is accepted only when the
manifest declares `costPrice: true`, is never returned by GET (push-only,
BR-23), and is never rendered into any customer-facing field.
`custom_fields` keys SHOULD be allowlisted (`material, care, fit, origin,
warranty, purchaseNote, visibility, taxClass, taxStatus, size_chart`);
`size_chart` carries the product/category size chart as JSON rows when one
is set in EcoMate (§7A); keys matching
`secret|token|password|api[_-]?key|private` are never sent by EcoMate.
Idempotency is by SKU: a create whose SKU already exists updates in place
(same id, no duplicate). EcoMate sends a combo product **never** — the
adapter throws `COMBO_SKIPPED` before any HTTP call (BR-22).

Categories: lookup by `slug` **within** `parent` precedes create
(duplicate prevention, §8.9); rename PUTs the mapped id (never a second
term); re-parent PUTs `parent_id` — a bridge that cannot re-parent answers
`422 capability_unsupported` and EcoMate records a loud skip (never a
duplicate). `categories: false` in the manifest → EcoMate raises the
`CATEGORY_UNSUPPORTED` notice and product sync proceeds (§8.9).

Media (`media: false` → images omitted, informational row): url-fetch —
EcoMate sends `{src}`; the bridge fetches the bytes. Reuse is by sha256
`hash`: `GET /bridge/v1/media?hash=` first; mapped media is never
re-uploaded (Table B rows 7–8).

Delete (`delete: false` → loud `CAPABILITY_UNSUPPORTED`, EcoMate raises
`MANUAL_ACTION_REQUIRED`, BR-09): unpublish and assignment-OFF move the
remote product to `draft` and are never deletion.

## 4. Stock (status-only)

**Recommended default: faithful status.** The bridge exposes per-product
(and per-variant) availability as status only:

```
GET /bridge/v1/products/{id}/stock              → {"status": "in_stock"}
PUT /bridge/v1/products/{id}/stock              {"status": "in_stock"}
GET /bridge/v1/products/{id}/variants/{vid}/stock
PUT /bridge/v1/products/{id}/variants/{vid}/stock
```

`status` ∈ `in_stock|out_of_stock`. EcoMate's PUT body carries **only**
`{"status"}` — no quantity field exists in this protocol (BR-06). A push
is `SUCCESS` only after a read-back confirms the remote state (§8.4).

When the manifest declares `stockStatusFidelity: "unsupported"`, EcoMate
performs **zero writes**: the PUT endpoints are never called (the adapter
throws before any HTTP write beyond the manifest GET), the daily audit
reads `GET …/stock` and raises `STOCK_DRIFT_MONITOR_ONLY` on mismatch
(BR-08, same path as Shopify).

## 5. Order pull + webhook payloads

```
GET /bridge/v1/orders?since={ISO}&until={ISO}&status={csv}&page={1-based}&page_size={n}
→ {"orders": [Order], "has_more": false}
```

`since`/`until` are inclusive ISO-8601 bounds (the 3-day reconcile window,
BR-10); `page` is 1-based; `page_size` is clamped to 1…100. `status` is an
optional CSV of bridge status strings (passthrough filter). `has_more`
drives pagination; the worker caps pages per BR-10.

Order shape (webhook `order.created`/`order.updated` bodies use the same
object):

```json
{
  "id": "ext-order-1",
  "status": "processing",
  "total": "250.00",
  "currency": "BDT",
  "created_at": "2026-09-20T10:00:00.000Z",
  "updated_at": "2026-09-20T10:05:00.000Z",
  "customer": { "name": "Order One", "phone": "+8801700000001", "email": "one@example.com" },
  "billing": { "phone": "+8801700000001", "email": "one@example.com" },
  "shipping": { "city": "Dhaka", "country": "BD" },
  "line_items": [{ "sku": "SKU-001", "name": "Fixture Tee", "quantity": 1, "price": "250.00" }]
}
```

Optional order fields EcoMate accepts on ingest: `payment`
(`{method:"manual", status:"pending_verification|paid|rejected",
gateway, transaction_id, sender_number}` — manual-payment proof verified
in EcoMate, verdict pushed back per §7A), `coupon_code` + `discount`
(decimal string), and checkout `attribution` (`fbp/fbc/ttclid/gclid`/UTM).
`line_items[]` with `quantity` is canonical; `items[]` with `qty` is also
accepted (EcoMate's `normalizeOrder` already handles both, plus
`customer{}`/`billing{}` phone/name/email variants — no core change). Every
already-created bridge order is always ingested (BR-13); totals/items are
immutable after ingest (BR-17); tracking dispatch for external orders is
off by default (BR-24).

## 6. Webhook registration (EcoMate → bridge)

```
GET  /bridge/v1/webhooks                 → {"webhooks": [{"topic": "order.created", "url": "…"}]}
POST /bridge/v1/webhooks                 {"url": "…", "topics": ["order.created", …]} → {"ok": true}
```

EcoMate registers the missing canonical topics only (idempotent):
`order.created`, `order.updated`, `product.updated`, plus the extension
topics `checkout.lead` / `review.created` **only when the manifest's
`webhookTopics` declares them**, with
`url = {callbackBaseUrl}/api/webhooks/stores/custom/:storeKey`
(`storeKey` = the `Store.id` UUID; SaaS tenant routing). Delivery failures
on the bridge side SHOULD retry locally (durable relay); EcoMate's hourly
reconcile recovers anything missed (BR-11).

## 7. Status push + read-back

```
POST /bridge/v1/orders/{id}/status   {"target": "cancelled"}   → {"ok": true, "status": "cancelled"}
GET  /bridge/v1/orders/{id}          → the §5 order object (read-back verification, read-only)
```

`target` ∈ `cancelled|completed|on-hold|confirmed|processing|shipped|
delivered|returned|refunded` intersected with the manifest's
`orderStatusUpdateTargets` (`on-hold` and the widened journey targets
require the peer to declare them — see rule 5). The status body may carry
`courier: {name, tracking_id, tracking_url}` and a customer-facing `note`
when available. Unsupported targets fail loud, idempotent via
`lastPushedStatus`, verified by read-back (§8.6).

## 7A. Config, payment verdict, reviews, checkout leads (extensions)

EcoMate pushes store config (on connect and when the underlying data
changes). Money in config payloads is integer **poisha**; order payloads
keep decimal strings.

```
POST /bridge/v1/config
{ "coupons": [{ "code": "EID10", "type": "percent|fixed", "value": 10,
    "min_subtotal": 0, "max_discount": null, "active": true,
    "usage_limit": null }],
  "currency": { "code": "BDT", "symbol": "৳" },
  "shipping": { "mode": "options|auto_district", "options": [...],
    "districtCharges": { "Dhaka": 6000 }, "freeDeliveryMin": 100000,
    "districtEnabled": true, "districtRequired": true,
    "thanaEnabled": true, "thanaRequired": false } }
```

Coupon semantics: full-list replace per code (upsert by `code`;
`active:false` disables). The bridge validates coupons locally at
checkout and reports `coupon_code` + `discount` on the order (§5).

Manual-payment verdict (after verify/reject in EcoMate tenant admin):

```
POST /bridge/v1/orders/{id}/payment  {"status": "paid|rejected|pending_verification"}
```

Reviews sync both ways (moderated in EcoMate):

```
POST /bridge/v1/reviews   EcoMate → bridge (approved review push)
{ "id": "...", "product_sku": "SKU-1", "author_name": "...", "rating": 5,
  "title": "...", "body": "...", "status": "approved|pending|rejected" }
topic: review.created     bridge → EcoMate webhook, same shape
```

Checkout leads (incomplete orders), bridge → EcoMate webhook, same HMAC
signing as §2; EcoMate ingests as a checkout lead:

```
topic: checkout.lead
{ "id": "...", "name": "...", "phone": "+8801...", "email": null,
  "items": [{ "sku": "SKU-1", "quantity": 1, "price": "250.00" }],
  "subtotal": "250.00", "attribution": { "fbp": "..." }, "created_at": "ISO" }
```

Size charts travel as `custom_fields.size_chart` (JSON rows) in the §3
product payload when the product/category has a chart in EcoMate.

## 8. Contact-check (exposure, never enforcement — BR-14)

The custom site calls **EcoMate** during *its own* checkout so it may
prevent an order before creating it. Enforcement is entirely the external
channel's responsibility; EcoMate's ingest path never consults this
endpoint (BR-13).

```
GET https://api.<base>/api/store-bridge/v1/contact-check?storeId={id}&phone={p}&ip={ip}&timestamp={epoch}&signature={hex}
signature = hex HMAC-SHA256 over "{phone}.{ip}.{timestamp}" with the store's webhook secret
→ {"blocked": false, "reasons": []}
```

`reasons` ⊆ `ip_blocked|phone_blocked|account_suspended`. Read-only: no
order, no audit row, no counters. 5-minute replay window; failures are
generic `401 Unauthorized`. The manifest's `contactCheckExposure: true`
(required default) declares the bridge surfaces this flow to its
storefront.

## 9. Error taxonomy

Bridge errors use the envelope `{"error": {"code": "…", "message": "…"}}`.
EcoMate classifies (§8.1) as:

| Bridge `code` / HTTP | EcoMate category | Retryable |
|---|---|---|
| `unauthorized` / 401 | AUTHENTICATION_FAILED | never (store → AUTH_FAILED) |
| `forbidden` / 403 | INVALID_REQUEST (permission) | never |
| `not_found` / 404 | REMOTE_NOT_FOUND (remote-deleted recovery) | never |
| `validation_failed` / 400, 422 | INVALID_REQUEST | never |
| `capability_unsupported` / 422 | INVALID_REQUEST (loud skip, actionable issue) | never |
| `conflict` / 409 | INVALID_REQUEST | never |
| `rate_limited` / 429 | RATE_LIMITED | backs off `[30s, 2m, 10m, 1h, 6h]`, ≤5 attempts |
| `internal` / 408, 5xx | TEMPORARY_FAILURE | backs off, ≤5 attempts → DEAD + issue |
| network failure | TEMPORARY_FAILURE | backs off |

Permanent failures never loop; transient failures become `DEAD` + an
actionable issue after 5 attempts.

## 10. Conformance (proving a custom site)

A custom site runs the documented suite against its own bridge by pointing
the reference harness at it, or self-checks with the in-repo suite:

```bash
cd apps/backend && npx jest bridge-conformance   # reference stub bridge + MockFetch
cd apps/backend && npx jest provider-contract    # multi-provider gate incl. bridge vectors
```

Conformance covers: manifest validation (good / missing-`storeId` /
`combos:true` forced false / narrowing / target intersection),
testConnection taxonomy (200/401/403/500/unreachable/missing-keys/media
preflight), signature vectors (accept / tampered / wrong secret / missing
fields / stale timestamp), order-pull window (inclusive edges, 1-based
pages, `has_more`, status filter), product/variant/category/media/
publication/delete round-trips, status push + read-back, stock status-only
wire shape (`{"status"}` only — a full flow is scanned for
`quantity|inventory_quantity|available` in write bodies), and the
unsupported-fidelity zero-write gate (no PUT/POST beyond the manifest
GET).
