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

## Remaining (next slices, in order)
1. POST /api/orders create — full tx: customer find-or-create (phone
   variants dedupe, pre-tx autocommit quirk), stock reserve, coupon
   apply FOR UPDATE, counter mint, audit/queue/WS side-effects,
   checkout-lead supersede. Lock order: discount rules → coupon →
   orderCounter → order/items → payment/usage/apps → stock →
   customer/address → tracking.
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
