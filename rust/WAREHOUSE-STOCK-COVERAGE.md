# Wave 21 lane A — warehouses 40 + stock 27
Implemented: warehouses hierarchy 23/23, suppliers 8/8, purchases 9/10 (GRN create write leg honest 501: stock leaf), stock 23/27 (reconcile/apply/fix-all/q8-settle honest 501: finder services not in evidence).
Conditional: supplier payment with resolved account -> 501 whole-tx rollback (journal service absent).
Bin wired: warehouses::routes(WarehousesState{db}), stock::routes(StockState{db}).
Parity tick 0. No live DB proof. Column/enum shapes from Node drizzle repos; verify DDL at golden.

## Wave 28 lane C delta
Implemented: stock reconcile finder / apply (confirmed+backupId,
rowIds, dryRun) / fix-all / q8-settle (lot alignment to physical
for INVENTORY_CONTROLLED keys + reserved-excess clamp), GRN create
write leg (atomic: GRN/items, stock routed by availabilityMode,
costing lots, supplier payable money, status recompute, clientKey
replay), supplier payment journal leg (Dr supplier-payable /
Cr asset in the payment tx when accounting enabled). No 501 left
in stock/warehouses. Parity tick 0, no live DB proof; GRN status
'received', payable = accepted + company-damage, and reconcile
row-id format need golden verification.
