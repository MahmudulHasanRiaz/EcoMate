/**
 * Public developer documentation — single source of truth.
 *
 * Rendered as HTML at /documentation, served as Markdown at
 * /documentation/md/<slug>, and indexed for AI tools at /llms.txt.
 * Public surfaces only: no internal routes, no platform secrets.
 * Keep in sync with the code contracts these pages describe.
 */

export interface DocSection {
  slug: string;
  title: string;
  summary: string;
  body: string;
}

export const DOC_SECTIONS: DocSection[] = [
  {
    slug: 'getting-started',
    title: 'Getting started',
    summary:
      'How EcoMate identifies a store, where your endpoint URL comes from, and how to share these docs with an AI.',
    body: `
EcoMate is a multi-tenant commerce platform. Every store (tenant) has its
own address — a subdomain or the store's own custom domain. **That store
address is your endpoint.** There is no single shared API host to hardcode:
the platform resolves which store a request belongs to from the request
host itself.

## Your endpoint URL

- If you are building for a store, **ask the store owner for their store
  address** (for example \`https://yourstore.example.com\`). All public
  EcoMate Website endpoints live under that address, for example
  \`https://yourstore.example.com/api/products\`.
- Public EcoMate Website endpoints need **no API key**. They only ever return
  that one store's public data.
- Connected-store integrations (WooCommerce, Shopify, Custom Store) use
  per-store keys the owner creates in their admin panel. Keys are never
  shared in documentation — the owner gives them to you directly, and you
  keep them server-side only.

## What you can build

- **Custom landing pages** — full HTML, CSS and JavaScript inside the
  landing page builder, with platform checkout. See
  [Custom landing pages](/documentation/custom-landing-pages).
- **Custom websites** — load products and place orders with the public
  EcoMate Website API. See [EcoMate Website API](/documentation/storefront-api).
- **Custom store connections** — sync products, stock and orders between
  EcoMate and a store you run, with the Bridge protocol. See
  [Custom Store Bridge](/documentation/custom-store-bridge).
- **Webhooks** — send order events from WooCommerce, Shopify or your own
  platform into EcoMate. See [Webhooks](/documentation/webhooks).
- **Tracking** — Meta, TikTok, Google Analytics 4 and Microsoft Clarity.
  See [Tracking](/documentation/tracking).
- **WordPress companion** — order restriction, phone validation and
  incomplete-checkout capture inside WordPress. See
  [WordPress companion](/documentation/wordpress-companion).

## Building with AI

Every page here is also available as plain Markdown: add \`/md/\` before
the page name, for example \`/documentation/md/custom-landing-pages\`, or use
the **Copy as Markdown** button on any page and paste it into your AI tool
together with your requirements. The full index for AI tools is at
[\`/llms.txt\`](/llms.txt).

## Ground rules

- Prices, discounts, delivery charges and totals are **always computed by
  the server** from the store's database. Anything your code sends for
  those fields is ignored or re-checked — never rely on client-side totals.
- Never put a store's keys or secrets in browser code, mobile apps or
  public repositories.
- Send order and customer data only to the store it belongs to.
`,
  },
  {
    slug: 'custom-landing-pages',
    title: 'Custom landing pages',
    summary:
      'Full HTML, CSS and JavaScript in the landing page builder — the sandbox contract, checkout mount and EcoMate bridge.',
    body: `
The landing page builder has two modes. **Template mode** edits ready-made
sections. **Custom mode** gives you three fields — HTML, CSS and
JavaScript — with full freedom: there is no tag or attribute allowlist and
nothing is stripped. Size caps: HTML 384 KB, CSS 128 KB, JavaScript 128 KB.

Your code runs inside a **sandboxed iframe with an opaque origin**. That is
the safety boundary, and it has hard edges you must design around:

- No access to the parent page, the admin panel, cookies or
  \`localStorage\` / \`sessionStorage\` (they may throw — guard them).
- **No network egress**: \`fetch()\`, XHR and WebSocket to any origin fail,
  and external \`<script src>\` libraries cannot load. Paste library code
  inline into the JavaScript field instead. Tailwind utility classes only
  work if you paste the compiled CSS yourself.
- Images and media load over \`https:\` URLs (upload to the Media Library
  and use the URL it gives you). Google Fonts stylesheets load; other
  external stylesheets are blocked. The only embeddable iframe is YouTube.
- External links (\`https:\`, \`mailto:\`, \`tel:\`) open in a new tab.

Everything self-contained works: DOM manipulation, countdowns, sliders,
variant pickers, galleries.

## HTML, CSS, JavaScript fields

The HTML field accepts a fragment or a complete document. With a fragment
the platform adds the document shell; with a full document your document is
used as-is and the CSS/JS fields are injected into it. CSS is plain and
unscoped — any selector, \`@media\`, \`@keyframes\` and CSS variables work.
JavaScript runs as a classic script after the HTML; \`DOMContentLoaded\` is
not needed.

## Checkout — platform mount point

To sell the assigned products with the platform checkout (name, phone,
address, delivery zone, Cash on Delivery), include this element **once**
where the order form should appear:

\`\`\`html
<div id="ecomate-checkout-mount"></div>
\`\`\`

The platform renders the real checkout there and submits orders itself,
computing prices and delivery charges on the server.

## Products and the EcoMate bridge

Products are assigned in the builder's Products tab. Inside the page,
\`window.EcoMate\` exposes them:

\`\`\`js
// Assigned products with real prices and stock — render from this,
// never hardcode prices.
EcoMate.products // [{id, name, slug, price, salePrice, basePrice,
//                    stock, images, variants: [{id, label, price, stock, isActive}]}]

// Refreshed copy of the same list
const products = await EcoMate.loadProducts();

// Place a Cash on Delivery order for assigned products only.
// Prices and shipping are computed by the platform.
const order = await EcoMate.checkout.submit({
  name: 'Customer name',
  phone: '01XXXXXXXXX',
  address: 'Full address',
  deliveryZone: 'inside_dhaka', // or 'outside_dhaka'
  items: [{ productId: products[0].id, variantId: null, quantity: 1 }],
});

// Incomplete-order capture — call as the customer types/blurs in YOUR
// form (the platform form captures automatically). Without this call
// there is no incomplete-order follow-up for your form.
await EcoMate.checkout.captureLead({
  name: 'Customer name', phone: '01XXXXXXXXX', address: 'Full address',
  district: 'Dhaka', thana: 'Mirpur',
  items: [{ productId: products[0].id, quantity: 1 }],
});

// Marketing events + scroll helper
EcoMate.track('AddToCart', { contentId: products[0].id, value: products[0].price });
EcoMate.scrollToCheckout();
\`\`\`

\`EcoMate.track\` accepts \`ViewContent\`, \`AddToCart\`, \`Lead\` and
\`InitiateCheckout\`. PageView and ViewContent also fire automatically —
do not add your own copy of the platform pixels.

In the admin preview, \`EcoMate\` exists as an inert stub (empty products,
checkout disabled), so guard for empty products while designing.

## Mandatory requirements — checkout parity checklist

A custom landing page gets the **same checkout behaviour as the
EcoMate Website** only if you include/call the following. Everything else
is enforced by the platform automatically.

**You MUST:**

- [ ] Include \`<div id="ecomate-checkout-mount"></div>\` once, **or**
  submit orders only through \`EcoMate.checkout.submit(...)\`. Never
  build your own order POST — the sandbox has no network egress and
  the parent rebuilds the payload.
- [ ] If you render your own form, call
  \`EcoMate.checkout.captureLead({...})\` as the customer types/blurs
  (name/phone/address/items). The platform checkout form captures
  incomplete orders automatically; your form does not, unless you
  call this. Leads land in the same incomplete-order queue as
  EcoMate Website checkout.
- [ ] Collect every field the store requires. Name, valid Bangladeshi
  mobile (\`01XXXXXXXXX\`) and delivery address are always required;
  district, thana and email are required when the store enabled
  "required" for them in checkout settings — the server rejects the
  order without them, whichever form sent it. Pass them as
  \`district\`, \`thana\`, \`email\`.
- [ ] Sell only assigned products (\`EcoMate.products\`), render prices
  from \`EcoMate.products\` / \`EcoMate.loadProducts()\`, never hardcode
  prices, delivery charges or totals.
- [ ] For delivery, pass \`district\` (district-based shipping) or
  \`shippingOptionId\` from the store's configured shipping options.
  The charge is always derived by the server from store settings.

**The platform enforces automatically (you cannot bypass or need to
implement):** server-derived price/stock/discount/coupon/shipping,
phone validation, IP block, phone block, suspended-account block,
order-velocity restriction (auto-block after the store's configured
order limit), incomplete-lead attribution/session/device capture,
and payment-option/gateway availability. \`checkout.submit\` is Cash
on Delivery only and only when the store enabled COD; online/partial
payment goes through the platform checkout mount, which offers only
the store's enabled gateways.

## Building with AI

Copy this page as Markdown (button above), paste it into your AI tool with
your requirements, and ask for three blocks back: the HTML, the CSS for the
CSS field, and the JavaScript for the JavaScript field.
`,
  },
  {
    slug: 'storefront-api',
    title: 'EcoMate Website API',
    summary:
      'Public, keyless endpoints on the store address: products, checkout orders, incomplete-checkout capture and order tracking.',
    body: `
All endpoints live on the **store's own address** (see
[Getting started](/documentation/getting-started)) under \`/api\`. No API
key is needed; responses only ever contain that store's public data.
Cost prices and internal stock fields are never exposed.

## Products

\`\`\`
GET /api/products
GET /api/products/slug/{slug}
\`\`\`

\`GET /api/products\` accepts \`page\`, \`perPage\` (max 100), \`search\`,
\`category\` (slug), \`categoryId\`, \`tagSlug\`, \`brandSlug\`, \`minPrice\`,
\`maxPrice\`, \`isFeatured\`, \`ids\` (comma-separated), \`hasStock\`, \`sort\`,
\`order\`, \`cursor\`, and \`fields=card\` for a slim card projection. It
returns \`{ data: [...], meta: { total, page, perPage, totalPages, hasMore } }\`.
Each product includes \`availableStock\` and variants with \`price\`,
\`salePrice\`, \`availableStock\` and attribute values.

\`GET /api/products/slug/{slug}\` returns one active product, or 404 for a
draft or inactive product.

## Place an order

\`\`\`
POST /api/orders
Content-Type: application/json
\`\`\`

\`\`\`json
{
  "items": [{ "productId": "...", "variantId": null, "quantity": 1, "price": 1250 }],
  "guestName": "Customer name",
  "guestPhone": "01XXXXXXXXX",
  "shippingAddress": { "address": "Full address", "city": "Dhaka" },
  "district": "Dhaka",
  "paymentOptionType": "CASH_ON_DELIVERY",
  "couponCode": "OPTIONAL",
  "customerNotes": "Optional note"
}
\`\`\`

- \`items\` holds 1–100 lines; each needs \`quantity\` (1–9999) and the
  product and/or variant id.
- \`paymentOptionType\` is \`CASH_ON_DELIVERY\`, \`FULL_PAYMENT\` or
  \`PARTIAL_PAYMENT\` (with \`gatewayCode\`, and \`partialAmount\` for partial).
- The server re-checks every product, variant, stock level, price,
  discount and delivery charge against the store's database. Client-sent
  totals are never trusted.
- The response contains the order id and number. Keep the view token from
  the response if you want to show the customer a tracking page.
- **Mandatory for guest checkout:** \`guestName\`, a valid Bangladeshi
  \`guestPhone\` (\`01XXXXXXXXX\`) and a delivery address
  (\`shippingAddress.fullAddress\`). \`district\`, \`thana\` and
  \`guestEmail\` are additionally required when the store enabled
  "required" for them in checkout settings — ask the store owner, or
  read the public EcoMate Website config. The server rejects orders
  missing required fields.
- \`paymentOptionType\` defaults to \`CASH_ON_DELIVERY\` when omitted.
  The chosen option and \`gatewayCode\` must be enabled for the store
  (see \`GET /api/gateways\` on the store address for the enabled
  list); disabled options/gateways are rejected. Online
  (\`FULL_PAYMENT\`/\`PARTIAL_PAYMENT\`) orders must name an enabled
  gateway for that option.
- Send \`district\` (district-based shipping) or
  \`selectedShippingOptionId\` (options-mode shipping, from the public
  EcoMate Website config). Never send a delivery charge you computed —
  the server derives it from store settings.
- IP block, phone block, suspended-account block, phone validation
  and the store's order-velocity restriction are enforced by the
  server on every order, from the real customer IP of your request.
  If your server proxies orders, forward the customer's real IP
  (\`X-Forwarded-For\`) — otherwise every order looks like it comes
  from your proxy and one block/restriction hits all customers.
  Browser-direct calls from the customer's device need no forwarding.
- Include \`attribution\` (utm/click ids/referrer), \`device\` and
  \`trackingSessionId\` when you have them, so the order keeps its
  marketing source like an EcoMate Website order.

## Incomplete-checkout capture

\`\`\`
POST /api/checkout-leads
\`\`\`

Send what you have as the customer types — this powers the store's
incomplete-order follow-up, and **nothing is captured unless you call
this endpoint** (or the signed bridge endpoint below for connected
stores). Fields: \`phone\` (valid Bangladeshi mobile — an invalid phone
rejects the lead, so omit it until it validates), \`name\`, \`email\`,
\`address\`, \`items\` (\`[{id, name, price, quantity, image}]\`),
\`paymentMethod\`, plus a stable per-visitor \`fingerprint\` (repeat
calls update one lead instead of creating duplicates), \`ctxId\`,
\`attribution\` and \`device\` when available.

## Order tracking

\`\`\`
GET /api/orders/public/display/{displayId}
GET /api/orders/public/token/{viewToken}
\`\`\`

The display-id endpoint returns a no-personal-data status view. The token
endpoint returns the richer guest view for the token issued at order
creation. Never expose another customer's token.

## Published landing pages

\`\`\`
GET /api/landing-pages/published/{slug}
\`\`\`

Returns the published landing page (type, sections or custom code,
assigned product ids, tracking settings) for the store on this address.
`,
  },
  {
    slug: 'custom-store-bridge',
    title: 'Custom Store Bridge',
    summary:
      'Connect a store you run to EcoMate: the manifest, product/stock/order sync endpoints your server implements, and contact-check.',
    body: `
The Custom Store Bridge lets EcoMate sync products, stock and orders with a
store platform you operate. The store owner connects it in their admin
panel with three things you provide: your store **base URL**, a **bridge
key**, and a **webhook secret**. EcoMate then calls your server; every call
is JSON with \`Authorization: Bearer <bridgeKey>\`.

## Manifest

\`\`\`
GET /.well-known/ecomate-bridge
\`\`\`

Required: \`storeId\` (non-empty). Optional: \`bridge: "ecomate-bridge/1.0"\`,
\`displayName\`, \`capabilities\`, \`categoryModel\` (\`"custom"\` or
\`"unsupported"\`), \`seoModel\` (\`"native"\` or \`"unsupported"\`),
\`mediaModel\` (\`"url-fetch"\`, \`"binary-upload"\` or \`"unsupported"\`),
\`webhookTopics\`, \`mediaProbeUrl\`. An invalid manifest rejects the
connection. Capabilities may only narrow the defaults — except
\`costPrice\` and \`stockQuantity\`, which you opt into.

## Endpoints your server implements

- **Categories** — \`GET /bridge/v1/categories?slug=&parent=\` →
  \`{categories: [...]}\`; \`POST /bridge/v1/categories {name, slug, parent_id}\`
  → \`{category: {id}}\`; \`PUT /bridge/v1/categories/{id}\`.
- **Products** — \`GET /bridge/v1/products?sku=\` → \`{products: [{id}]}\`;
  \`POST /bridge/v1/products\` → \`{product: {id}}\` (SKU required, create is
  SKU-idempotent); \`GET/PUT/DELETE /bridge/v1/products/{id}\`. Updates are
  field-scoped: only changed fields are sent.
- **Variants** — \`GET/POST /bridge/v1/products/{id}/variants\`,
  \`PUT /bridge/v1/variants/{id}\`. SKU-keyed.
- **Media** — \`GET /bridge/v1/media?hash=\` → \`{media: [{id}]}\`;
  \`POST /bridge/v1/media {src, hash}\` → \`{media: {id}}\` (URL fetch with
  content-hash reuse).
- **Publication** — \`POST /bridge/v1/products/{id}/publication
  {state: "published" | "draft"}\`.
- **Stock** — \`GET/PUT /bridge/v1/products/{id}/stock\` and the variant
  equivalent. Default is status-only
  (\`{status: "in_stock" | "out_of_stock"}\`); exact \`quantity\` only when
  your manifest declares \`stockQuantity: true\`.
- **Orders** — \`GET /bridge/v1/orders?since=&until=&status=&page=&page_size=\`
  (ISO dates, page size max 100) → \`{orders: [...], has_more}\`;
  \`GET /bridge/v1/orders/{id}\`; \`POST /bridge/v1/orders/{id}/status
  {target}\` where target is one of \`cancelled\`, \`completed\`, \`on-hold\`
  as declared in your manifest.
- **Webhooks** — \`GET /bridge/v1/webhooks\` → \`{webhooks: [{topic, url}]}\`;
  \`POST /bridge/v1/webhooks {url, topics}\`. EcoMate registers
  \`order.created\`, \`order.updated\` and \`product.updated\` pointing at its
  intake — see [Webhooks](/documentation/webhooks) for the signature
  format your server must send.

## Product payload

\`name\`, \`short_description\`, \`description\`, \`sku\`, \`price\`,
\`sale_price\`, \`brand\`, \`tags\`, \`status\` (\`"published"\` or \`"draft"\`),
\`slug\`, \`weight\`, \`dimensions {length, width, height}\`, \`category_ids\`,
\`images [{src}]\`, \`seo_title\`, \`seo_description\`, allowlisted
\`custom_fields\`. \`cost_price\` is sent only if your manifest enables
\`costPrice\`, and is never read back. Variant payload: \`sku\`, \`name\`,
\`price\`, \`sale_price\`, \`barcode\`, \`weight\`, \`attributes\`.

Errors use \`{error: {code, message}}\`; return \`422\` with code
\`capability_unsupported\` for operations your manifest does not support.

## Mandatory requirements — checkout parity checklist

A connected custom store gets the **same checkout protection as the
EcoMate Website** only if your checkout calls the signed endpoints below.
Orders you later push through webhooks are always ingested (they
already exist on your store) and are only *flagged* when blocked —
prevention must happen in your checkout, before you accept the order.

**You MUST (server-side, with the store's webhook secret — never in
browser code):**

- [ ] Before accepting an order, call **restriction-check** with the
  customer's real phone and real IP, and refuse the order when
  \`allowed\` is false. This covers IP block, phone block,
  suspended account and the store's order-velocity restriction
  (global mode counts the store's full EcoMate order list;
  site-only mode returns \`deferToSite\` and you apply the count
  against your own orders — manual blocks still apply in both).
- [ ] Capture incomplete checkouts: call **incomplete-orders**
  (\`action: "capture"\`) as the customer fills your checkout, and
  \`action: "complete"\` after a successful order so the lead closes.
  Without this call there is no incomplete-order follow-up.
- [ ] Validate the Bangladeshi mobile format
  (\`01XXXXXXXXX\` / \`+8801XXXXXXXXX\`) in your checkout, and apply the
  store's COD ceiling / phone-validation settings from **config**.
- [ ] Send the customer's **real IP**, not your server/proxy IP, in
  every check — otherwise one customer's block or restriction hits
  everyone behind your proxy.
- [ ] Get your credentials from the store owner: store base URL,
  bridge key, webhook secret and the EcoMate store id. Keep them
  server-side only.

**EcoMate enforces automatically:** blocked/restricted verdicts from
the store's live block settings, incomplete leads in the same queue
as EcoMate Website leads, and flagging (never rejecting) blocked external
orders at ingest.

### Restriction check

\`\`\`
GET /api/store-bridge/v1/restriction-check?storeId=&phone=&ip=&timestamp=&signature=
\`\`\`

\`signature\` is the hex HMAC-SHA256 of
\`restriction.{storeId}.{phone}.{ip}.{timestamp}\` with the webhook
secret; \`timestamp\` is epoch seconds within 5 minutes. Returns
\`{allowed, enabled, mode, reason?, message?, supportPhone?,
deferToSite?, maxOrders, timeWindowMinutes}\`. Reasons:
\`ip_blocked\`, \`phone_blocked\`, \`account_suspended\`,
\`order_restriction\`, \`ip_order_restriction\`.

### Incomplete-order capture

\`\`\`
POST /api/store-bridge/v1/incomplete-orders?storeId=&timestamp=&signature=
\`\`\`

\`signature\` is the hex HMAC-SHA256 of
\`incomplete.{storeId}.{timestamp}.\` followed by the raw JSON body.
Body: \`{action: "capture" | "complete", phone, name, email,
address: {line1, city, district, postcode}, items: [{id, sku, name,
price, quantity}], paymentMethod, fingerprint, ctxId, url}\`. A valid
Bangladeshi phone and a stable per-visitor \`fingerprint\` are
required for capture updates to dedupe into one lead.

### Store config

\`\`\`
GET /api/store-bridge/v1/config?storeId=&timestamp=&signature=
\`\`\`

\`signature\` is the hex HMAC-SHA256 of \`config.{storeId}.{timestamp}\`.
Returns the store's non-secret settings your checkout must mirror:
order-restriction mode/limits, incomplete-capture and
phone-validation toggles, COD ceiling, block messages and public
tracking ids. Fetch it server-side and cache briefly; never hardcode
the store's limits.

## Contact check (optional)

Ask EcoMate whether a phone/IP is blocked before accepting an order:

\`\`\`
GET /api/store-bridge/v1/contact-check?storeId=&phone=&ip=&timestamp=&signature=
\`\`\`

On the store's EcoMate address. \`signature\` is the hex HMAC-SHA256 of
\`phone.ip.timestamp\` with your webhook secret; \`timestamp\` is epoch
seconds within 5 minutes. Returns \`{blocked, reasons}\` where reasons can
contain \`ip_blocked\`, \`phone_blocked\`, \`account_suspended\`. Read-only —
enforcement is yours.
`,
  },
  {
    slug: 'webhooks',
    title: 'Webhooks',
    summary:
      'Send order events into EcoMate from WooCommerce, Shopify or your own platform — topics, signatures and retries.',
    body: `
Connected stores push order events to EcoMate's intake:

\`\`\`
POST /api/webhooks/stores/{woocommerce|shopify|custom}/{storeKey}
\`\`\`

On the store's EcoMate address. \`storeKey\` is the EcoMate store id shown
in the owner's admin panel. JSON body, 256 KB max.

Responses: \`200 {received: true, duplicate: false}\` on success.
Duplicates (same delivery id) return \`200\` with \`duplicate: true\` and are
not re-processed. A bad signature returns a generic \`401\`. If enqueueing
fails you get \`503\` — retry with backoff. Only order topics create orders;
product and other topics are acknowledged and recorded.

## Signatures

- **WooCommerce** — topics \`order.created\`, \`order.updated\`,
  \`order.deleted\`, \`product.updated\` (auto-provisioned). Header
  \`X-WC-Webhook-Signature\` is base64 HMAC-SHA256 of the raw body with the
  webhook secret, plus \`X-WC-Webhook-Delivery-ID\` and \`X-WC-Webhook-Topic\`.
  Body is the standard WooCommerce REST order.
- **Shopify** — topics \`orders/create\`, \`orders/updated\`,
  \`orders/delete\`, \`products/update\`. Header \`X-Shopify-Hmac-Sha256\` is
  base64 HMAC-SHA256 of the raw body, plus required \`X-Shopify-Webhook-Id\`
  and \`X-Shopify-Topic\`. Body is the standard Shopify REST order.
- **Custom Bridge** — topics \`order.created\`, \`order.updated\`,
  \`product.updated\`. Header \`X-EcoMate-Signature\` is hex HMAC-SHA256 over
  \`deliveryId.timestamp.\` followed by the raw body, with the webhook
  secret. Also send \`X-EcoMate-Delivery-Id\`, \`X-EcoMate-Timestamp\` (epoch
  seconds, 5-minute window) and \`X-EcoMate-Topic\`.

Always sign the **raw** request body, byte for byte.

## Order fields EcoMate reads

\`id\`, \`status\`, payment status (\`paid\`, \`partially_paid\`, \`pending\`,
\`refunded\`, …), \`total\`, \`currency\` (default BDT), \`created_at\`,
customer name/phone/email, shipping address, \`line_items\`
(\`[{sku, quantity, price, name}]\` — **the SKU must match an EcoMate
product or variant**), shipping total, and customer note. Unknown fields
are ignored.
`,
  },
  {
    slug: 'tracking',
    title: 'Tracking',
    summary:
      'Meta, TikTok, GA4 and Microsoft Clarity setup, plus the EcoMate Website event endpoints for custom builds.',
    body: `
Tracking is configured per store in the admin panel under
**Settings → Tracking**. Each platform is plan-gated; unconfigured or
unentitled platforms simply do not fire.

## What the store owner provides

- **Meta** — one or more destinations, each a pixel/dataset ID plus a
  Conversions API access token, with browser pixel on/off per destination.
  Optional test event code, and Purchase firing either instantly or when
  the order reaches a chosen status.
- **TikTok** — Pixel Code plus Events API access token, optional test
  code, same Purchase timing choices.
- **Google Analytics 4** — Measurement ID (\`G-...\`). Server events are an
  optional toggle and additionally need a Measurement Protocol API secret.
- **Microsoft Clarity** — Project ID. Browser-only.

Browser and server events are deduplicated by event id, so a Purchase is
never double-counted.

## Custom website events

On the store's address, no key needed:

\`\`\`
GET  /api/tracking/config
POST /api/tracking/events
POST /api/tracking/page-view
\`\`\`

\`GET /api/tracking/config\` returns the public browser configuration
(consent requirement, GA4 and Clarity public ids — never secrets).
\`POST /api/tracking/events\` accepts \`{eventName, eventId, customData}\`
where \`eventName\` is one of \`page_view\`, \`view_content\`, \`add_to_cart\`,
\`add_to_wishlist\`, \`initiate_checkout\`, \`add_payment_info\`, \`purchase\`,
\`search\`, \`complete_registration\`, \`lead\`. \`customData\` may carry
\`value\`, \`currency\`, \`content_ids\`, \`content_type\`, \`content_name\`,
\`contents\`, \`num_items\`, \`search_string\`, \`order_id\`. Unknown event
names are dropped.

On EcoMate Website and landing pages all of this fires
automatically — only use these endpoints from a fully custom build, and do
not duplicate the platform pixels.
`,
  },
  {
    slug: 'wordpress-companion',
    title: 'WordPress companion',
    summary:
      'What the EcoMate companion plugin does inside WordPress: order restriction, phone validation, COD ceiling and incomplete-checkout capture.',
    body: `
When a WooCommerce store connects to EcoMate, product, stock and order sync
run from EcoMate's side. The companion plugin covers only what must happen
**inside** WordPress, at checkout time:

- **Order restriction** — limit how many orders a phone number can place in
  a time window, with a custom message and support phone shown to blocked
  customers. Two modes, chosen in EcoMate settings: **site-only** counts
  orders in that WordPress site; **global** checks the store's full EcoMate
  order list through the signed
  [contact-check endpoint](/documentation/custom-store-bridge).
- **Phone validation** — Bangladeshi mobile number validation and blocking
  at checkout.
- **COD ceiling** — cap the Cash on Delivery amount per order.
- **Incomplete-checkout capture** — save partial checkout details so the
  store can follow up.

Everything else — courier booking, order status, invoices, dashboards,
settlement — lives in EcoMate, not in WordPress. The plugin is configured
from the store's EcoMate admin settings; the store owner installs it in
WordPress and connects it with the store's keys. Keep those keys
server-side in WordPress configuration, never in theme or browser code.
`,
  },
];

export function getDocSection(slug: string): DocSection | undefined {
  return DOC_SECTIONS.find((s) => s.slug === slug);
}

export function docMarkdown(section: DocSection): string {
  return `# ${section.title} — EcoMate Documentation\n\n${section.summary}\n${section.body.trim()}\n`;
}

export function llmsTxt(origin: string): string {
  const lines = DOC_SECTIONS.map(
    (s) =>
      `- [${s.title}](${origin}/documentation/md/${s.slug}): ${s.summary}`,
  );
  return [
    '# EcoMate Documentation',
    '',
    '> Developer documentation for building on EcoMate, a multi-tenant commerce platform. Every store has its own address (subdomain or custom domain); that address is the API endpoint — ask the store owner for it. Public EcoMate Website endpoints need no key. Prices and totals are always computed server-side.',
    '',
    '## Pages',
    '',
    ...lines,
    '',
    '## Notes for AI tools',
    '',
    '- Fetch the Markdown version of a page before writing code against it.',
    '- Custom landing page code runs in a sandboxed iframe with no network egress; commerce goes through the EcoMate bridge and checkout mount described in Custom landing pages.',
    '- Never hardcode a store address, key or secret; the store owner provides them.',
    '',
  ].join('\n');
}
