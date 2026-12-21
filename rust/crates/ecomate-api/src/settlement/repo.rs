//! SQL port spec (not yet executed): Node drizzle repos on main
//! 69d487c — commissions-drizzle.repository.ts (54KB),
//! commission-engine-drizzle.repository.ts,
//! courier-settlement-{drizzle,money-drizzle,pinned-drizzle,
//! import-drizzle}.repository.ts, customer-credit-drizzle.
//! repository.ts. Tables/columns must be extracted per leg with
//! tenant_id predicate + RLS GUC via with_tenant, money ::text,
//! FOR UPDATE lock order pinned from Node txs before any tick.
//! Import leg needs calamine/csv parity + ingestion caps
//! (25MiB, 100k rows, 200 cols — courier-settlement.constants.ts).
