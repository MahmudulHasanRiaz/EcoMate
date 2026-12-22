//! SQL port spec for Node `marketing`: parameterised SQL,
//! tenant_id predicate + RLS GUC via with_tenant, money
//! ::text exact Decimal. Node sources:
//! - apps/backend/src/marketing/marketing-analysis.controller.ts
//! - apps/backend/src/marketing/marketing-capture.controller.ts
//! - apps/backend/src/marketing/marketing-entities.controller.ts
//! - apps/backend/src/marketing/marketing-funding.controller.ts
//! - apps/backend/src/marketing/marketing-payment.controller.ts
//! - apps/backend/src/marketing/marketing-snapshot.controller.ts
//! - apps/backend/src/marketing/marketing-webhooks.controller.ts
//! - apps/backend/src/marketing/marketing.controller.ts
//! - apps/backend/src/marketing/oauth/marketing-oauth.controller.ts
