# Orders/customers coverage — Batch 2 lane B (first slice)

Inventory scope: orders 40 routes, customers 8, addresses 6, coupons 8,
discounts 8, checkout-leads 9 (routes.csv, main 69d487c).

## Implemented this slice
- Domain `orders/` (model/rules/errors/tests): exact totals (subtotal,
  free-delivery boundary, discountBase, total floor 0), coupon
  percentage cap + flat clamp, coupon guard order/messages, partial
  bounds, phone normalize/variants + guest coupon key, status machine
  (16 statuses) + item-edit blocked/warning sets. 10 golden tests.
- API `orders/` (dto/handlers/repo): GET /api/orders, GET /api/orders/:id,
  GET /api/coupons/validate, GET /api/customers.

## Batch 2.5 lane A: POST /api/orders (native staff/guest/customer)
Implemented: pre-tx legs (initial status, identity override, phone
normalize, guest checkout field+payment parity minus entitlement,
manual-item staff gate, secondary phone, blocked IP/phone/suspended
throw-or-warn, findOrCreateCustomer via CustomerPhone link ->
CustomerProfile -> legacy User -> create User/UserSettings/Profile,
linked-user suspension, ensureCustomerProfile, secondary link /
resolve, blocked sweep, office-note merge) each write in own tx
(autocommit quirk preserved); main ONE tx legs 1-5 (actor GUCs,
catalog/variant/combo reads, cumulative managed availability),
7 shipping (options + auto_district zones/district/free/staff
override), 10-13 coupon FOR UPDATE + per-customer cap + exact
maths / staff manual discount / partial bounds, 15 showroom
resolve, 16 counter mint ORD-YYMMDD-NNNN (Dhaka date), 17 order+
items insert, 18 lead SUPERSEDE, 19 staff partial Payment,
20 lead CONVERTED, 21 coupon usedCount+usage, 23 combo component
snapshots + managed reserve (lock product->variant, reservedStock,
InventoryLog, ManagedStockLedger), 25 telemetry, 27 SKU freeze.
No native idempotency dedupe (Node quirk preserved: double-submit
= two orders; idempotencyKey only external ingest).
Lock order preserved: coupon -> orderCounter -> order/items ->
payment/coupon-usage -> stock -> customer telemetry.

Remaining inside create: leg 6 customization resolve (fail-loud
500 today), legs 8/9 auto-discount evaluate (auto=0 today),
leg 14 attribution snapshot + canonical channel mapper (dto values
pass through), leg 22 discount-application rows (with 8/9),
leg 23 INVENTORY_CONTROLLED physical allocation (ported
2026-12-30, fix/inventory-controlled-500: IM-on allocate at
create standalone+combo, IM-off skip, Node-exact 400s;
create_physical.rs + pg_inventory_controlled proof),
leg 26 address sync, legs 28/29 tracking capture, post-tx
security record / marketing attribution / order.created event
(WS/queue) / analytics invalidate / COD alert / payment journal /
referral, external-store ingest path entirely, guest payment
entitlement (canUseFeature) leg, org-member staff exemption in
suspended-phone check, synthetic-email domain extraction,
full Node response include shape (subset returned today).

Files (all <600 lines, hard rule): orders/create.rs (pre-tx),
create_tx.rs (legs 1-6), create_write.rs (legs 7-27 orchestration),
create_pricing.rs (leg 7), create_leads.rs (legs 18-21),
create_stock.rs (leg 23 reserve), create_customer.rs (identity),
create_repo.rs (catalog/coupon/counter SQL), create_response.rs;
domain orders/create.rs pure rules + 6 fixture tests.
Verified 2026-12-22: cargo fmt clean; clippy -p ecomate-domain
-p ecomate-api --all-targets -D warnings exit 0; tests 45 passed
(domain 40, api 5), 0 failed. No live-DB proof yet (needs
disposable Postgres); SQL is parameterized, tenant-predicated.

## Remaining (next slices, in order)
1. Create remainder legs above.
2. PUT /api/orders/:id/status — DB nextStatuses gate + target side
   effects (COD verify, stock deduct/release, refund-first cancel gate).
3. Orders rest: update, items add/remove, note, lock family, bulk
   family, public tracking family, my orders, payment proof/verify,
   trash/restore, staff list, others-info, remaining-fulfillment.
4. Customers rest: getOne, addresses, block/unblock, order-summary.
5. Coupons CRUD + usage; discounts CRUD/evaluate (exact engine port);
   addresses CRUD; checkout-leads family.

## Money evidence
DEC-13 exact decimal, unrounded intermediates, HALF_UP 2dp once per
persisted field; stored components may differ from stored total by
0.01 (golden-pinned in Node). Pinned divergence: 50% of 4.27 → 2.14.
Coupon percent stored = min(raw, cap/base×100); monetary exact
cap-clamped; base 0 + cap → percent raw, monetary 0.

## Unknowns
- Order/CustomerProfile full column sets (list/get use subset; create
  slice must extract ORDER_COLUMNS from orders-drizzle.repository.ts).
- Audit/queue/WS side-effect list per transition (orders-event.service,
  updateStatus legs) — extract before status slice.
- Customer dedupe exact find-or-create order (service pre-tx legs).

## Wave 2 lane C: remaining SQL legs
Implemented (handler + repo SQL, Node messages where extracted):
- PUT /api/orders/:id/status — transition gate (domain table),
  history row, cancel/return/damaged releases managed reservations,
  Delivered deducts managed stock. Remaining legs: COD verify,
  refund-first cancel gate, WS/queue/audit events, physical
  (INVENTORY_CONTROLLED) allocation reversal.
- Customers: GET :id, GET :id/addresses {shipping,billing},
  GET order-summary?phone= (variants match, counts, successRate,
  recent 5; null shape exact), POST :id/block|unblock {success:true}
  (status suspended/active; org-member exemption leg remaining).
- Coupons: GET list, POST (type gate 'Coupon type must be flat or
  percentage'), PUT, DELETE, GET :id/usage (page/perPage validation
  messages exact).
- Discounts: GET list, GET active (public summaries), GET :id,
  GET :id/applications, POST (scope-target gate), PUT, DELETE
  {message:'Deleted'}, POST evaluate (ALL-scope rules exact poisha,
  cap + subtotal clamp; scoped/cart-line evaluation remaining).
- Addresses (own-scoped via OrderActor.user_id): GET list/:id,
  POST, PUT, DELETE, PATCH :id/default.
- Checkout-leads: GET list/summary (byStatus counts)/:id, POST
  insert (upsert-by-phone + lead events remaining), PATCH
  :id/status, PATCH :id/assign, POST bulk/assign, POST bulk/status;
  POST :id/convert honest 501 (convert legs not ported).
Catalog wave 2 (see catalog/mod.rs table): product PUT, draft
create/update/publish, bulk delete/update, variants
generate/update/reorder/delete(-all), categories PUT/menu/tree,
brands PUT, tags get/PUT/bulk-delete/merge/facets, attributes
get/create/PUT/delete + values CRUD, size-charts get/create/PUT/
delete, combos create/PUT/delete + items replace. Domain: category
tree, cartesian, generated SKU, publish gates + 2 golden tests.
Unknowns: ProductTag/ComboItem/OrderStatusHistory/CustomerProfile
status/Address userId column shapes assumed from Node repos — verify
vs DDL at golden pass; no live-DB proof yet.

## Wave 8 lane A: orders_extra + create remainder legs

Implemented 26/32 orders_extra routes (dto/repo/handlers),
sharing the same `Arc<OrdersState>` as the orders router:
order-statuses GET/PUT (nextStatuses existence validation),
edit lock acquire/override/heartbeat/release/get (60s TTL),
add note, trash/restore (goods-left statuses skip reservation
release), rotate-view-token, backfill-view-tokens (batches of
500), bulk fetch/assign/status (transition validation via
domain can_transition, Returned-by-automated guard), my orders
+ my/:id (customer_profile_id scoped), public tracking by
phone/display/reference/view-token (allow-list DTOs, private
timeline entries dropped), remaining-fulfillment (dispatch
productMapping sums), others-info, cancel-by-customer (token,
transition, outstanding-balance guards, reservation release),
verify-payment, submit-payment-proof (view-token OR owning
customer_profile_id only).

Honest 501 (6): PUT update order, add item, remove item,
staff-partial-return, bulk dispatch, staff/list (central-auth
seam).

Order-create remainder legs now wired:
- Customization (leg 6): domain resolve_customization port of
  customization.service.ts (definition parse, single/multi/text,
  per_unit/per_line, optional groups never block, snapshot
  freeze); Product.customizations read in create_repo; addon
  amount folds into subtotal; OrderItem customization/
  addonAmount/addonCostAmount persisted. Combo/manual exact
  rejections. Gap: product-customization feature-entitlement
  assert unreachable (Prepared carries no tenant feature
  snapshot).
- Auto-discount (legs 8/9 + 22): ALL-scope active rules with
  min amount/quantity, percentage HALF_UP, cap, subtotal clamp;
  DiscountApplication rows inserted per applied rule. Gaps:
  scoped/cart-line rules, excludeSaleItems, firstOrderOnly,
  combineWithCoupon.
- Attribution (leg 14): domain build_attribution_snapshot port
  (version 1, click-id keys, utm payload-first, compact
  device/clickIds, 30d touch window, null when no signal);
  snapshot written to Order.attribution. Gaps: journey-session
  fallback, resolved platform/type, session start/window from
  tracking session.

Known gaps: no live-DB proof (assumed columns incl.
Order.attribution, OrderItem customization/addon*, Discount/
DiscountApplication shapes, Dispatch productMapping, edit-lock
unique key); release_reservations reservedStock decrement
guessed vs Node restoreForOrder; restore re-reserve
(verifyStockForOrder) not done; bulk-assign staff-event ledger
missing; verify-payment response shape provisional;
tracking_url returns stored value only (provider URL templates
unverified, never fabricated).

## 2026-12-26 orders page journey fix (unpushed, parent coordinates)
- GET /api/orders was a subset stub: `perPage` ignored (snake_case
  field), no filters, `{data:[subset]}` with no `meta` — admin page
  contract broken. Now Node findAll: page/perPage clamps (10/1000),
  search/statusId/paymentStatus/courier/assignedToId/date range/
  sort allowlist/trashed/kind/type/store/channel filters,
  `{data, meta{total,page,perPage,totalPages,statusCounts}}`,
  full list rows (status/assignee/items/payments/dispatches/
  editLock/counts) + transformOrder snapshot-customer/address/
  timeline/lock-expiry/badge legs. Gap: trackingUrl = stored
  dispatch URL only (provider URL builder not ported, not fabricated);
  search phone leg is digits-substring, not Node spelling set.
- GET /api/orders/staff/list was a named 501 seam. Now Node getStaff:
  active `User` profiles (staffProfiles SQL verbatim) ∩ central-auth
  org members (`/internal/memberships`, org id = tenant id, users
  member_roles leg), unknown org roles dropped, shape
  `[{id,firstName,lastName,role}]`; secret absent = Node 503
  'Central auth client is not configured'.
