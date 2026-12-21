//! SQL port spec (no SQL executed yet): attendance day +
//! sessions + breaks parent-first FOR UPDATE day lock
//! (exactly-once clock), leave balances/requests overlap gate
//! (pending/approved), shift presets/rotations, employees +
//! bank accounts (primary flag), expenses + summary.
//! Every query tenant_id predicate + RLS GUC via with_tenant.
