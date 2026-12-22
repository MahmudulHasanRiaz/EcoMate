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
