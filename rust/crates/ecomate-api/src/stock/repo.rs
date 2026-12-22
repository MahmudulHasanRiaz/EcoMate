//! SQL for stock only: parameterized, tenant_id=$1::uuid, with_tenant tx,
//! row-lock before availability/money checks, EXPLAIN-checked.
//! Port spec in STOCK-PAYMENTS-ROUTES.md + module doc in mod.rs.
//! Adjust: SELECT ... FROM "PhysicalInventory" WHERE tenant_id=$1::uuid
//! AND "productId"=$2 AND "warehouseId"=$3 FOR UPDATE; destructive
//! guard on available; UPDATE quantity; INSERT ledger leg; costing lots.
