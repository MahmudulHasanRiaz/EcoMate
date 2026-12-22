//! SQL port spec for Node `orders`: parameterised SQL,
//! tenant_id predicate + RLS GUC via with_tenant, money
//! ::text exact Decimal. Node sources:
//! - apps/backend/src/orders/order-status.controller.ts
//! - apps/backend/src/orders/orders.controller.ts
