//! SQL port spec for Node `tracking`: parameterised SQL,
//! tenant_id predicate + RLS GUC via with_tenant, money
//! ::text exact Decimal. Node sources:
//! - apps/backend/src/tracking/deletion.controller.ts
//! - apps/backend/src/tracking/monitoring.controller.ts
//! - apps/backend/src/tracking/order-source-policy.controller.ts
//! - apps/backend/src/tracking/replay.controller.ts
//! - apps/backend/src/tracking/tracking.controller.ts
