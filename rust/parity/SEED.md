# Parity seed fixture spec (PLAN section 11)

One synthetic tenant seeded IDENTICALLY into Node staging DB and Rust
staging DB (same SQL seed script, fixed UUIDs where the schema allows,
else seed manifest maps logical names to actual ids per side).

Seed contents (edge cases mandatory):
- Tenant `parity-seed` (host in seed.json `tenantHost`), staff user +
  session cookie (`staffCookie`), customer with BD phone variants.
- Catalog: product with variants/combo, sale price, out-of-stock,
  draft (public-strip proof), category/brand/tag/attribute/size-chart.
- Orders: every status, partial payment, coupon percent-cap boundary
  (50% of 4.27), free-delivery threshold edge, COD settlement rows.
- Stock: managed + physical, reserved, low-stock, destructive adjust.
- Inbox: Messenger/Instagram/website conversations, unread, note,
  reaction, saved reply, auto-reply rule.
- Money: journal balanced/unbalanced, payroll, commission threshold,
  reconciliation residual.

seed.json keys: tenantHost, tenantId, staffCookie, productId,
productSlug, couponCode, orderId, customerPhone, staffEmail,
platformHost, platformCookie, invoiceId, proofId (wave 19). Values are staging-only, never production.

Shadow run: Rust stack parallel on staging (Node staging intact);
read corpus mirrored, diffs logged; write cases only with
--include-writes against synthetic tenant; DB side-effects via
--node-db/--rust-db (read-only roles).
