# DDL shape verification (wave 26, 2026-12-22)
Source: Node main Drizzle schema via GitHub connector — backend gate-a-enums,
gate-a-tables a-c/d-i/j-o/p-s/t-z, warehouse, employee, gate-a-pilot,
user-settings; platform gate-a-enums + gate-a-tables a-c/d-i/j-o/p-s/t-z.
235 tenant tables, 64 platform tables extracted.

## Verified OK
- All 40 enum casts in Rust exist as pgEnum with matching name
  (incl. EmployeeStatus in employee.ts; tenant PurchaseStatus
  draft/ordered/... vs platform PENDING/PAID/... — separate DBs, correct).
- Warehouse/BinLocation/Supplier/Purchase/Payment/PaymentGateway/
  SmtpConfig/Plan/PlanVersion/PlatformUser/PlatformSetting columns match.
- GoodsReceiptNote(Item) columns match.

## Mismatch fixed
- "SystemSetting" has NO id / createdAt (PK tenant_id+key, value text).
  4 insert sites fixed: settings/repo.rs, marketing/handlers.rs,
  courier/handlers.rs (also to_jsonb -> text), tracking/handlers.rs.
  referrals site was already correct.

## Full identifier case sweep (2026-12-24)
Method: extracted every SQL literal from crates+bins (3,156 literals,
3,876 table refs / 297 distinct, 14,530 quoted identifiers / 1,301
distinct, 5,138 INSERT/UPDATE columns checked per-table) and
cross-checked exact case against gate-a DDL extract (235 tenant +
64 platform tables, 4,083 columns incl. pgTable parse), AUTH-DESIGN
§2 auth tables, and Node repository SQL corpus (979 files, 210
tables) for tables outside the gate-a extract.
CI guard: `ecomate-core::ddl_guard` — exact-case table allowlist
(331 names) swept over all sources in tests.

Proven mismatches fixed:
- guard/profile_store: `"access_presets"` -> `"AccessPreset"`;
  `"overridePermissions"/"deniedPermissions"` -> snake columns
  `override_permissions/denied_permissions` (aliased back).
- inbox_extra: `"User"` insert `phone` -> `"phoneNumber"`;
  disconnect wipe `"accessToken"/"refreshToken"` -> `...Enc`.
- pos orders: StockTransfer `from/toWarehouseId` ->
  `source/destWarehouseId`, `requestedById` -> `requestedBy`,
  dropped non-existent `updatedAt` (header + item).

Unverified (no DDL evidence; semantics need Node/golden proof,
not guessed): OrderPayment, ExpenseCategory, OrderStatusHistory,
ManagedStock table names; Order.status / CustomerProfile.status
updates (DDL: Order has statusId only); AuditLog tenant inserts
(entityType/metadata/tenant_id — tenant AuditLog not in extract);
stores columns remoteId (DDL externalId), StoreAvailabilityRule
enabled/storeIds/mode, StoreWebhookDelivery.duplicateCount (DDL
occurrences), StoreHealthCheck createdAt/updatedAt; SignupRequest
passwordHash; SubscriptionAddOn interval*Override (Node SQL proves
columns exist — DDL extract stale); Coupon.description; ProductTag
id; ComboItem/EmploymentHistory/MarketingAuditLog/OrderStatus/
OrderEditLock createdAt/updatedAt extras. Dynamic SQL (65 format!
sites) and SELECT column lists are only partially machine-checked.
