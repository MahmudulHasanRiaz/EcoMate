//! SQL for warehouses only: parameterized, tenant_id=$1::uuid, with_tenant tx,
//! row-lock before availability/money checks, EXPLAIN-checked.
//! Port spec in STOCK-PAYMENTS-ROUTES.md + module doc in mod.rs.
//! CRUD + bin/zone/rack/shelf hierarchy, warehouse limit guard;
//! suppliers/purchases GRN stock-in legs join stock tx.
