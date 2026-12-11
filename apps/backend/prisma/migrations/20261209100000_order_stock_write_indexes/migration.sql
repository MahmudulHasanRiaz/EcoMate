-- Round 4 (2026-12-09): order write + stock reservation/FIFO indexes.
--
-- Every index below traces to a verified predicate in the order/stock
-- write path; all are tenant_id-first (RLS-safe, same convention as
-- Slice C 20261207120000). These are migration-only indexes (partial /
-- INCLUDE shapes Prisma schema cannot express); schema.prisma carries a
-- comment at each model pointing here, following the existing
-- PhysicalInventory partial-unique precedent.
--
-- Locking: plain CREATE INDEX takes a short ACCESS EXCLUSIVE lock per
-- index; CREATE INDEX CONCURRENTLY cannot run inside Prisma Migrate's
-- transaction. lock_timeout makes the migration fail fast instead of
-- queueing behind a long transaction and freezing new queries behind
-- it. On a production-scale table, build these CONCURRENTLY out of band
-- under the same names first, then apply this migration.

SET lock_timeout = '3s';

-- FIFO claim (CostingLotService.claimFIFO): oldest open lots for
-- product+variant+warehouse. Partial on remainingQty > 0 keeps drained
-- lots (the ever-growing majority) out of the index; INCLUDE makes the
-- candidate scan index-only. NOTE (disposable-PG proof, 2026-12-09):
-- under the tenant RLS policy the planner still top-N sorts the open
-- lots of the scope instead of walking this index in order — the RLS
-- qual (current_setting + cast) is not leakproof, so ordered index
-- paths are not considered. The index still bounds the scan to the
-- scope's open lots, index-only.
CREATE INDEX "CostingLot_fifo_idx"
  ON "CostingLot" (tenant_id, "productId", "variantId", "warehouseId",
                   "receivedAt", "createdAt", id)
  INCLUDE ("remainingQty", "unitCost")
  WHERE "remainingQty" > 0;

-- Physical availability aggregate + reservation bin lock
-- (OrdersService.physicalAvailabilityByWarehouse groupBy warehouseId,
-- StockService.reservePhysicalAllocated eligible-bin lock): one index
-- for product+variant across warehouses, INCLUDE makes the availability
-- aggregate index-only.
CREATE INDEX "PhysicalInventory_availability_idx"
  ON "PhysicalInventory" (tenant_id, "productId", "variantId", "warehouseId")
  INCLUDE (quantity, "reservedQuantity", "binLocationId", "updatedAt");

-- Outstanding-balance gate (single + bulk cancel): PAID payments summed
-- per order, legacy approved/completed method-null refunds summed per
-- order. INCLUDE amount (+ method for the refund null check) makes both
-- aggregates index-only.
CREATE INDEX "Payment_tenant_order_status_amount_idx"
  ON "Payment" (tenant_id, "orderId", status)
  INCLUDE (amount);

CREATE INDEX "Refund_tenant_order_status_amount_idx"
  ON "Refund" (tenant_id, "orderId", status)
  INCLUDE (amount, method);

-- Active stock-cycle lookup on every reserve/verify/fulfill path:
-- WHERE orderId = $1 AND status = 'ACTIVE'.
CREATE INDEX "OrderStockCycle_tenant_order_status_idx"
  ON "OrderStockCycle" (tenant_id, "orderId", status);
