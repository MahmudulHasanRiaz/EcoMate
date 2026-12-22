//! SQL port spec for Node `entitlements`: parameterised SQL,
//! tenant_id predicate + RLS GUC via with_tenant, money
//! ::text exact Decimal. Node sources:
//! - apps/backend/src/entitlements/entitlements.controller.ts
//! - apps/backend/src/entitlements/internal-media.controller.ts
//! - apps/backend/src/entitlements/internal-usage.controller.ts
//! - apps/backend/src/entitlements/storefront-meter/storefront-meter.controller.ts
