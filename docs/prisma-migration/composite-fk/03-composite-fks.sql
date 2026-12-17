-- EcoMate DEC-29 composite-FK prep (Packet 21 batch A). PREP ONLY: not a Prisma
-- migration, never auto-applied. Apply manually on staging first, in file order,
-- only after Boss go + DEC29 scan gate. See README.md in this folder.

-- STEP 3: additive composite FKs (tenant_id, fk) -> parent(tenant_id, id).
-- Existing single-column FKs stay (rollback = drop only these; dropping the
-- singles is a later soak-gated decision). NOT VALID add takes a brief lock and
-- enforces NEW writes immediately; VALIDATE then scans existing rows under a
-- weaker lock. Run scan (step 2) BEFORE this file or VALIDATE will fail on
-- corrupt rows. ON DELETE mirrors the existing FK; SET NULL uses the PG15+
-- column-list form SET NULL (fk) so tenant_id (NOT NULL) is never nulled:
-- CHECK server_version >= 15 before applying. ON UPDATE CASCADE mirrors Prisma.
-- Idempotent: DO blocks skip constraints that already exist; VALIDATE is
-- re-runnable. Safe in one transaction, but split VALIDATE into its own run
-- if lock time on big tables is a concern.

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Account_parentId_tenant_fkey'
                 AND conrelid = '"Account"'::regclass) THEN
    ALTER TABLE "Account" ADD CONSTRAINT "Account_parentId_tenant_fkey"
      FOREIGN KEY (tenant_id, "parentId") REFERENCES "Account" (tenant_id, id)
      ON DELETE SET NULL ("parentId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'BankAccount_gatewayId_tenant_fkey'
                 AND conrelid = '"BankAccount"'::regclass) THEN
    ALTER TABLE "BankAccount" ADD CONSTRAINT "BankAccount_gatewayId_tenant_fkey"
      FOREIGN KEY (tenant_id, "gatewayId") REFERENCES "PaymentGateway" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'BinLocation_warehouseId_tenant_fkey'
                 AND conrelid = '"BinLocation"'::regclass) THEN
    ALTER TABLE "BinLocation" ADD CONSTRAINT "BinLocation_warehouseId_tenant_fkey"
      FOREIGN KEY (tenant_id, "warehouseId") REFERENCES "Warehouse" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'BinLocation_zoneId_tenant_fkey'
                 AND conrelid = '"BinLocation"'::regclass) THEN
    ALTER TABLE "BinLocation" ADD CONSTRAINT "BinLocation_zoneId_tenant_fkey"
      FOREIGN KEY (tenant_id, "zoneId") REFERENCES "Zone" (tenant_id, id)
      ON DELETE SET NULL ("zoneId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'BinLocation_rackId_tenant_fkey'
                 AND conrelid = '"BinLocation"'::regclass) THEN
    ALTER TABLE "BinLocation" ADD CONSTRAINT "BinLocation_rackId_tenant_fkey"
      FOREIGN KEY (tenant_id, "rackId") REFERENCES "Rack" (tenant_id, id)
      ON DELETE SET NULL ("rackId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'BinLocation_shelfId_tenant_fkey'
                 AND conrelid = '"BinLocation"'::regclass) THEN
    ALTER TABLE "BinLocation" ADD CONSTRAINT "BinLocation_shelfId_tenant_fkey"
      FOREIGN KEY (tenant_id, "shelfId") REFERENCES "Shelf" (tenant_id, id)
      ON DELETE SET NULL ("shelfId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CodMismatchAlert_orderId_tenant_fkey'
                 AND conrelid = '"CodMismatchAlert"'::regclass) THEN
    ALTER TABLE "CodMismatchAlert" ADD CONSTRAINT "CodMismatchAlert_orderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Combo_categoryId_tenant_fkey'
                 AND conrelid = '"Combo"'::regclass) THEN
    ALTER TABLE "Combo" ADD CONSTRAINT "Combo_categoryId_tenant_fkey"
      FOREIGN KEY (tenant_id, "categoryId") REFERENCES "Category" (tenant_id, id)
      ON DELETE SET NULL ("categoryId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Combo_warehouseId_tenant_fkey'
                 AND conrelid = '"Combo"'::regclass) THEN
    ALTER TABLE "Combo" ADD CONSTRAINT "Combo_warehouseId_tenant_fkey"
      FOREIGN KEY (tenant_id, "warehouseId") REFERENCES "Warehouse" (tenant_id, id)
      ON DELETE SET NULL ("warehouseId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ComboComponentPhysicalReservation_componentId_tenant_fkey'
                 AND conrelid = '"ComboComponentPhysicalReservation"'::regclass) THEN
    ALTER TABLE "ComboComponentPhysicalReservation" ADD CONSTRAINT "ComboComponentPhysicalReservation_componentId_tenant_fkey"
      FOREIGN KEY (tenant_id, "componentId") REFERENCES "OrderItemComboComponent" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ComboComponentPhysicalReservation_warehouseId_tenant_fkey'
                 AND conrelid = '"ComboComponentPhysicalReservation"'::regclass) THEN
    ALTER TABLE "ComboComponentPhysicalReservation" ADD CONSTRAINT "ComboComponentPhysicalReservation_warehouseId_tenant_fkey"
      FOREIGN KEY (tenant_id, "warehouseId") REFERENCES "Warehouse" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ComboComponentPhysicalReservation_cycleId_tenant_fkey'
                 AND conrelid = '"ComboComponentPhysicalReservation"'::regclass) THEN
    ALTER TABLE "ComboComponentPhysicalReservation" ADD CONSTRAINT "ComboComponentPhysicalReservation_cycleId_tenant_fkey"
      FOREIGN KEY (tenant_id, "cycleId") REFERENCES "OrderStockCycle" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ComboComponentPhysicalReservationAllocatio_5b065317_tenant_fkey'
                 AND conrelid = '"ComboComponentPhysicalReservationAllocation"'::regclass) THEN
    ALTER TABLE "ComboComponentPhysicalReservationAllocation" ADD CONSTRAINT "ComboComponentPhysicalReservationAllocatio_5b065317_tenant_fkey"
      FOREIGN KEY (tenant_id, "reservationId") REFERENCES "ComboComponentPhysicalReservation" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ComboComponentPhysicalReservationAllocatio_a5bc2048_tenant_fkey'
                 AND conrelid = '"ComboComponentPhysicalReservationAllocation"'::regclass) THEN
    ALTER TABLE "ComboComponentPhysicalReservationAllocation" ADD CONSTRAINT "ComboComponentPhysicalReservationAllocatio_a5bc2048_tenant_fkey"
      FOREIGN KEY (tenant_id, "physicalInventoryId") REFERENCES "PhysicalInventory" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ComboComponentPhysicalReservationAllocatio_ea694743_tenant_fkey'
                 AND conrelid = '"ComboComponentPhysicalReservationAllocation"'::regclass) THEN
    ALTER TABLE "ComboComponentPhysicalReservationAllocation" ADD CONSTRAINT "ComboComponentPhysicalReservationAllocatio_ea694743_tenant_fkey"
      FOREIGN KEY (tenant_id, "binLocationId") REFERENCES "BinLocation" (tenant_id, id)
      ON DELETE SET NULL ("binLocationId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ComboItem_comboId_tenant_fkey'
                 AND conrelid = '"ComboItem"'::regclass) THEN
    ALTER TABLE "ComboItem" ADD CONSTRAINT "ComboItem_comboId_tenant_fkey"
      FOREIGN KEY (tenant_id, "comboId") REFERENCES "Combo" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ComboItem_productId_tenant_fkey'
                 AND conrelid = '"ComboItem"'::regclass) THEN
    ALTER TABLE "ComboItem" ADD CONSTRAINT "ComboItem_productId_tenant_fkey"
      FOREIGN KEY (tenant_id, "productId") REFERENCES "Product" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ComboItem_variantId_tenant_fkey'
                 AND conrelid = '"ComboItem"'::regclass) THEN
    ALTER TABLE "ComboItem" ADD CONSTRAINT "ComboItem_variantId_tenant_fkey"
      FOREIGN KEY (tenant_id, "variantId") REFERENCES "ProductVariant" (tenant_id, id)
      ON DELETE SET NULL ("variantId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CommissionEarning_employeeId_tenant_fkey'
                 AND conrelid = '"CommissionEarning"'::regclass) THEN
    ALTER TABLE "CommissionEarning" ADD CONSTRAINT "CommissionEarning_employeeId_tenant_fkey"
      FOREIGN KEY (tenant_id, "employeeId") REFERENCES "Employee" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CommissionEarning_ruleId_tenant_fkey'
                 AND conrelid = '"CommissionEarning"'::regclass) THEN
    ALTER TABLE "CommissionEarning" ADD CONSTRAINT "CommissionEarning_ruleId_tenant_fkey"
      FOREIGN KEY (tenant_id, "ruleId") REFERENCES "CommissionRule" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CommissionEarning_orderId_tenant_fkey'
                 AND conrelid = '"CommissionEarning"'::regclass) THEN
    ALTER TABLE "CommissionEarning" ADD CONSTRAINT "CommissionEarning_orderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CommissionLedgerV2_employeeId_tenant_fkey'
                 AND conrelid = '"CommissionLedgerV2"'::regclass) THEN
    ALTER TABLE "CommissionLedgerV2" ADD CONSTRAINT "CommissionLedgerV2_employeeId_tenant_fkey"
      FOREIGN KEY (tenant_id, "employeeId") REFERENCES "Employee" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CommissionLedgerV2_orderId_tenant_fkey'
                 AND conrelid = '"CommissionLedgerV2"'::regclass) THEN
    ALTER TABLE "CommissionLedgerV2" ADD CONSTRAINT "CommissionLedgerV2_orderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CommissionLedgerV2_ruleId_tenant_fkey'
                 AND conrelid = '"CommissionLedgerV2"'::regclass) THEN
    ALTER TABLE "CommissionLedgerV2" ADD CONSTRAINT "CommissionLedgerV2_ruleId_tenant_fkey"
      FOREIGN KEY (tenant_id, "ruleId") REFERENCES "CommissionRuleV2" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CommissionLedgerV2_transitionId_tenant_fkey'
                 AND conrelid = '"CommissionLedgerV2"'::regclass) THEN
    ALTER TABLE "CommissionLedgerV2" ADD CONSTRAINT "CommissionLedgerV2_transitionId_tenant_fkey"
      FOREIGN KEY (tenant_id, "transitionId") REFERENCES "OrderStatusTransition" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CommissionLedgerV2_actorEmployeeId_tenant_fkey'
                 AND conrelid = '"CommissionLedgerV2"'::regclass) THEN
    ALTER TABLE "CommissionLedgerV2" ADD CONSTRAINT "CommissionLedgerV2_actorEmployeeId_tenant_fkey"
      FOREIGN KEY (tenant_id, "actorEmployeeId") REFERENCES "Employee" (tenant_id, id)
      ON DELETE SET NULL ("actorEmployeeId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CommissionReversal_commissionEarningId_tenant_fkey'
                 AND conrelid = '"CommissionReversal"'::regclass) THEN
    ALTER TABLE "CommissionReversal" ADD CONSTRAINT "CommissionReversal_commissionEarningId_tenant_fkey"
      FOREIGN KEY (tenant_id, "commissionEarningId") REFERENCES "CommissionEarning" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CommissionReversalV2_ledgerId_tenant_fkey'
                 AND conrelid = '"CommissionReversalV2"'::regclass) THEN
    ALTER TABLE "CommissionReversalV2" ADD CONSTRAINT "CommissionReversalV2_ledgerId_tenant_fkey"
      FOREIGN KEY (tenant_id, "ledgerId") REFERENCES "CommissionLedgerV2" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CommissionRule_employeeId_tenant_fkey'
                 AND conrelid = '"CommissionRule"'::regclass) THEN
    ALTER TABLE "CommissionRule" ADD CONSTRAINT "CommissionRule_employeeId_tenant_fkey"
      FOREIGN KEY (tenant_id, "employeeId") REFERENCES "Employee" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CommissionRule_triggerStatusId_tenant_fkey'
                 AND conrelid = '"CommissionRule"'::regclass) THEN
    ALTER TABLE "CommissionRule" ADD CONSTRAINT "CommissionRule_triggerStatusId_tenant_fkey"
      FOREIGN KEY (tenant_id, "triggerStatusId") REFERENCES "OrderStatus" (tenant_id, id)
      ON DELETE SET NULL ("triggerStatusId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CommissionRuleV2_employeeId_tenant_fkey'
                 AND conrelid = '"CommissionRuleV2"'::regclass) THEN
    ALTER TABLE "CommissionRuleV2" ADD CONSTRAINT "CommissionRuleV2_employeeId_tenant_fkey"
      FOREIGN KEY (tenant_id, "employeeId") REFERENCES "Employee" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CommissionThresholdCounter_employeeId_tenant_fkey'
                 AND conrelid = '"CommissionThresholdCounter"'::regclass) THEN
    ALTER TABLE "CommissionThresholdCounter" ADD CONSTRAINT "CommissionThresholdCounter_employeeId_tenant_fkey"
      FOREIGN KEY (tenant_id, "employeeId") REFERENCES "Employee" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CostingLot_purchaseId_tenant_fkey'
                 AND conrelid = '"CostingLot"'::regclass) THEN
    ALTER TABLE "CostingLot" ADD CONSTRAINT "CostingLot_purchaseId_tenant_fkey"
      FOREIGN KEY (tenant_id, "purchaseId") REFERENCES "Purchase" (tenant_id, id)
      ON DELETE SET NULL ("purchaseId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CostingLot_grnId_tenant_fkey'
                 AND conrelid = '"CostingLot"'::regclass) THEN
    ALTER TABLE "CostingLot" ADD CONSTRAINT "CostingLot_grnId_tenant_fkey"
      FOREIGN KEY (tenant_id, "grnId") REFERENCES "GoodsReceiptNote" (tenant_id, id)
      ON DELETE SET NULL ("grnId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CostingLot_warehouseId_tenant_fkey'
                 AND conrelid = '"CostingLot"'::regclass) THEN
    ALTER TABLE "CostingLot" ADD CONSTRAINT "CostingLot_warehouseId_tenant_fkey"
      FOREIGN KEY (tenant_id, "warehouseId") REFERENCES "Warehouse" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CostingLot_transferId_tenant_fkey'
                 AND conrelid = '"CostingLot"'::regclass) THEN
    ALTER TABLE "CostingLot" ADD CONSTRAINT "CostingLot_transferId_tenant_fkey"
      FOREIGN KEY (tenant_id, "transferId") REFERENCES "StockTransfer" (tenant_id, id)
      ON DELETE SET NULL ("transferId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CostingLot_sourceConsumptionId_tenant_fkey'
                 AND conrelid = '"CostingLot"'::regclass) THEN
    ALTER TABLE "CostingLot" ADD CONSTRAINT "CostingLot_sourceConsumptionId_tenant_fkey"
      FOREIGN KEY (tenant_id, "sourceConsumptionId") REFERENCES "CostingLotConsumption" (tenant_id, id)
      ON DELETE SET NULL ("sourceConsumptionId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CostingLotConsumption_costingLotId_tenant_fkey'
                 AND conrelid = '"CostingLotConsumption"'::regclass) THEN
    ALTER TABLE "CostingLotConsumption" ADD CONSTRAINT "CostingLotConsumption_costingLotId_tenant_fkey"
      FOREIGN KEY (tenant_id, "costingLotId") REFERENCES "CostingLot" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CostingLotConsumption_sourceLotId_tenant_fkey'
                 AND conrelid = '"CostingLotConsumption"'::regclass) THEN
    ALTER TABLE "CostingLotConsumption" ADD CONSTRAINT "CostingLotConsumption_sourceLotId_tenant_fkey"
      FOREIGN KEY (tenant_id, "sourceLotId") REFERENCES "CostingLot" (tenant_id, id)
      ON DELETE SET NULL ("sourceLotId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CostingLotConsumption_cycleId_tenant_fkey'
                 AND conrelid = '"CostingLotConsumption"'::regclass) THEN
    ALTER TABLE "CostingLotConsumption" ADD CONSTRAINT "CostingLotConsumption_cycleId_tenant_fkey"
      FOREIGN KEY (tenant_id, "cycleId") REFERENCES "OrderStockCycle" (tenant_id, id)
      ON DELETE SET NULL ("cycleId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CostingLotRestoration_consumptionId_tenant_fkey'
                 AND conrelid = '"CostingLotRestoration"'::regclass) THEN
    ALTER TABLE "CostingLotRestoration" ADD CONSTRAINT "CostingLotRestoration_consumptionId_tenant_fkey"
      FOREIGN KEY (tenant_id, "consumptionId") REFERENCES "CostingLotConsumption" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CostingLotRestoration_cycleId_tenant_fkey'
                 AND conrelid = '"CostingLotRestoration"'::regclass) THEN
    ALTER TABLE "CostingLotRestoration" ADD CONSTRAINT "CostingLotRestoration_cycleId_tenant_fkey"
      FOREIGN KEY (tenant_id, "cycleId") REFERENCES "OrderStockCycle" (tenant_id, id)
      ON DELETE SET NULL ("cycleId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CouponUsage_couponId_tenant_fkey'
                 AND conrelid = '"CouponUsage"'::regclass) THEN
    ALTER TABLE "CouponUsage" ADD CONSTRAINT "CouponUsage_couponId_tenant_fkey"
      FOREIGN KEY (tenant_id, "couponId") REFERENCES "Coupon" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CouponUsage_orderId_tenant_fkey'
                 AND conrelid = '"CouponUsage"'::regclass) THEN
    ALTER TABLE "CouponUsage" ADD CONSTRAINT "CouponUsage_orderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CourierSettlementActivity_invoiceId_tenant_fkey'
                 AND conrelid = '"CourierSettlementActivity"'::regclass) THEN
    ALTER TABLE "CourierSettlementActivity" ADD CONSTRAINT "CourierSettlementActivity_invoiceId_tenant_fkey"
      FOREIGN KEY (tenant_id, "invoiceId") REFERENCES "CourierSettlementInvoice" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CourierSettlementAdjustment_invoiceId_tenant_fkey'
                 AND conrelid = '"CourierSettlementAdjustment"'::regclass) THEN
    ALTER TABLE "CourierSettlementAdjustment" ADD CONSTRAINT "CourierSettlementAdjustment_invoiceId_tenant_fkey"
      FOREIGN KEY (tenant_id, "invoiceId") REFERENCES "CourierSettlementInvoice" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CourierSettlementAdjustment_rowId_tenant_fkey'
                 AND conrelid = '"CourierSettlementAdjustment"'::regclass) THEN
    ALTER TABLE "CourierSettlementAdjustment" ADD CONSTRAINT "CourierSettlementAdjustment_rowId_tenant_fkey"
      FOREIGN KEY (tenant_id, "rowId") REFERENCES "CourierSettlementRow" (tenant_id, id)
      ON DELETE SET NULL ("rowId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CourierSettlementAdjustment_orderId_tenant_fkey'
                 AND conrelid = '"CourierSettlementAdjustment"'::regclass) THEN
    ALTER TABLE "CourierSettlementAdjustment" ADD CONSTRAINT "CourierSettlementAdjustment_orderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE SET NULL ("orderId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CourierSettlementException_invoiceId_tenant_fkey'
                 AND conrelid = '"CourierSettlementException"'::regclass) THEN
    ALTER TABLE "CourierSettlementException" ADD CONSTRAINT "CourierSettlementException_invoiceId_tenant_fkey"
      FOREIGN KEY (tenant_id, "invoiceId") REFERENCES "CourierSettlementInvoice" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CourierSettlementException_rowId_tenant_fkey'
                 AND conrelid = '"CourierSettlementException"'::regclass) THEN
    ALTER TABLE "CourierSettlementException" ADD CONSTRAINT "CourierSettlementException_rowId_tenant_fkey"
      FOREIGN KEY (tenant_id, "rowId") REFERENCES "CourierSettlementRow" (tenant_id, id)
      ON DELETE SET NULL ("rowId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CourierSettlementException_orderId_tenant_fkey'
                 AND conrelid = '"CourierSettlementException"'::regclass) THEN
    ALTER TABLE "CourierSettlementException" ADD CONSTRAINT "CourierSettlementException_orderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE SET NULL ("orderId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CourierSettlementFinalizationSnapshot_invoiceId_tenant_fkey'
                 AND conrelid = '"CourierSettlementFinalizationSnapshot"'::regclass) THEN
    ALTER TABLE "CourierSettlementFinalizationSnapshot" ADD CONSTRAINT "CourierSettlementFinalizationSnapshot_invoiceId_tenant_fkey"
      FOREIGN KEY (tenant_id, "invoiceId") REFERENCES "CourierSettlementInvoice" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CourierSettlementFinanceRuleVersion_ruleId_tenant_fkey'
                 AND conrelid = '"CourierSettlementFinanceRuleVersion"'::regclass) THEN
    ALTER TABLE "CourierSettlementFinanceRuleVersion" ADD CONSTRAINT "CourierSettlementFinanceRuleVersion_ruleId_tenant_fkey"
      FOREIGN KEY (tenant_id, "ruleId") REFERENCES "CourierSettlementFinanceRule" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CourierSettlementInvoice_credentialSetId_tenant_fkey'
                 AND conrelid = '"CourierSettlementInvoice"'::regclass) THEN
    ALTER TABLE "CourierSettlementInvoice" ADD CONSTRAINT "CourierSettlementInvoice_credentialSetId_tenant_fkey"
      FOREIGN KEY (tenant_id, "credentialSetId") REFERENCES "CourierCredentialSet" (tenant_id, id)
      ON DELETE SET NULL ("credentialSetId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CourierSettlementInvoice_journalEntryId_tenant_fkey'
                 AND conrelid = '"CourierSettlementInvoice"'::regclass) THEN
    ALTER TABLE "CourierSettlementInvoice" ADD CONSTRAINT "CourierSettlementInvoice_journalEntryId_tenant_fkey"
      FOREIGN KEY (tenant_id, "journalEntryId") REFERENCES "JournalEntry" (tenant_id, id)
      ON DELETE SET NULL ("journalEntryId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CourierSettlementInvoice_revisionOfId_tenant_fkey'
                 AND conrelid = '"CourierSettlementInvoice"'::regclass) THEN
    ALTER TABLE "CourierSettlementInvoice" ADD CONSTRAINT "CourierSettlementInvoice_revisionOfId_tenant_fkey"
      FOREIGN KEY (tenant_id, "revisionOfId") REFERENCES "CourierSettlementInvoice" (tenant_id, id)
      ON DELETE SET NULL ("revisionOfId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CourierSettlementRow_credentialSetId_tenant_fkey'
                 AND conrelid = '"CourierSettlementRow"'::regclass) THEN
    ALTER TABLE "CourierSettlementRow" ADD CONSTRAINT "CourierSettlementRow_credentialSetId_tenant_fkey"
      FOREIGN KEY (tenant_id, "credentialSetId") REFERENCES "CourierCredentialSet" (tenant_id, id)
      ON DELETE SET NULL ("credentialSetId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CourierSettlementRow_invoiceId_tenant_fkey'
                 AND conrelid = '"CourierSettlementRow"'::regclass) THEN
    ALTER TABLE "CourierSettlementRow" ADD CONSTRAINT "CourierSettlementRow_invoiceId_tenant_fkey"
      FOREIGN KEY (tenant_id, "invoiceId") REFERENCES "CourierSettlementInvoice" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CourierSettlementRow_orderId_tenant_fkey'
                 AND conrelid = '"CourierSettlementRow"'::regclass) THEN
    ALTER TABLE "CourierSettlementRow" ADD CONSTRAINT "CourierSettlementRow_orderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE SET NULL ("orderId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CustomerCreditEntry_customerId_tenant_fkey'
                 AND conrelid = '"CustomerCreditEntry"'::regclass) THEN
    ALTER TABLE "CustomerCreditEntry" ADD CONSTRAINT "CustomerCreditEntry_customerId_tenant_fkey"
      FOREIGN KEY (tenant_id, "customerId") REFERENCES "CustomerProfile" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CustomerCreditEntry_orderId_tenant_fkey'
                 AND conrelid = '"CustomerCreditEntry"'::regclass) THEN
    ALTER TABLE "CustomerCreditEntry" ADD CONSTRAINT "CustomerCreditEntry_orderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CustomerCreditEntry_paymentId_tenant_fkey'
                 AND conrelid = '"CustomerCreditEntry"'::regclass) THEN
    ALTER TABLE "CustomerCreditEntry" ADD CONSTRAINT "CustomerCreditEntry_paymentId_tenant_fkey"
      FOREIGN KEY (tenant_id, "paymentId") REFERENCES "Payment" (tenant_id, id)
      ON DELETE SET NULL ("paymentId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'DiscountApplication_discountId_tenant_fkey'
                 AND conrelid = '"DiscountApplication"'::regclass) THEN
    ALTER TABLE "DiscountApplication" ADD CONSTRAINT "DiscountApplication_discountId_tenant_fkey"
      FOREIGN KEY (tenant_id, "discountId") REFERENCES "Discount" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'DiscountApplication_orderId_tenant_fkey'
                 AND conrelid = '"DiscountApplication"'::regclass) THEN
    ALTER TABLE "DiscountApplication" ADD CONSTRAINT "DiscountApplication_orderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Dispatch_credentialSetId_tenant_fkey'
                 AND conrelid = '"Dispatch"'::regclass) THEN
    ALTER TABLE "Dispatch" ADD CONSTRAINT "Dispatch_credentialSetId_tenant_fkey"
      FOREIGN KEY (tenant_id, "credentialSetId") REFERENCES "CourierCredentialSet" (tenant_id, id)
      ON DELETE SET NULL ("credentialSetId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Dispatch_orderId_tenant_fkey'
                 AND conrelid = '"Dispatch"'::regclass) THEN
    ALTER TABLE "Dispatch" ADD CONSTRAINT "Dispatch_orderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Employee_departmentId_tenant_fkey'
                 AND conrelid = '"Employee"'::regclass) THEN
    ALTER TABLE "Employee" ADD CONSTRAINT "Employee_departmentId_tenant_fkey"
      FOREIGN KEY (tenant_id, "departmentId") REFERENCES "Department" (tenant_id, id)
      ON DELETE SET NULL ("departmentId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Employee_designationId_tenant_fkey'
                 AND conrelid = '"Employee"'::regclass) THEN
    ALTER TABLE "Employee" ADD CONSTRAINT "Employee_designationId_tenant_fkey"
      FOREIGN KEY (tenant_id, "designationId") REFERENCES "Designation" (tenant_id, id)
      ON DELETE SET NULL ("designationId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Employee_accessPresetId_tenant_fkey'
                 AND conrelid = '"Employee"'::regclass) THEN
    ALTER TABLE "Employee" ADD CONSTRAINT "Employee_accessPresetId_tenant_fkey"
      FOREIGN KEY (tenant_id, "accessPresetId") REFERENCES "AccessPreset" (tenant_id, id)
      ON DELETE SET NULL ("accessPresetId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Employee_reportingToId_tenant_fkey'
                 AND conrelid = '"Employee"'::regclass) THEN
    ALTER TABLE "Employee" ADD CONSTRAINT "Employee_reportingToId_tenant_fkey"
      FOREIGN KEY (tenant_id, "reportingToId") REFERENCES "Employee" (tenant_id, id)
      ON DELETE SET NULL ("reportingToId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'EmployeeDeduction_employeeId_tenant_fkey'
                 AND conrelid = '"EmployeeDeduction"'::regclass) THEN
    ALTER TABLE "EmployeeDeduction" ADD CONSTRAINT "EmployeeDeduction_employeeId_tenant_fkey"
      FOREIGN KEY (tenant_id, "employeeId") REFERENCES "Employee" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'EmployeeEarning_employeeId_tenant_fkey'
                 AND conrelid = '"EmployeeEarning"'::regclass) THEN
    ALTER TABLE "EmployeeEarning" ADD CONSTRAINT "EmployeeEarning_employeeId_tenant_fkey"
      FOREIGN KEY (tenant_id, "employeeId") REFERENCES "Employee" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Expense_categoryId_tenant_fkey'
                 AND conrelid = '"Expense"'::regclass) THEN
    ALTER TABLE "Expense" ADD CONSTRAINT "Expense_categoryId_tenant_fkey"
      FOREIGN KEY (tenant_id, "categoryId") REFERENCES "expense_categories" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Expense_paymentAccountId_tenant_fkey'
                 AND conrelid = '"Expense"'::regclass) THEN
    ALTER TABLE "Expense" ADD CONSTRAINT "Expense_paymentAccountId_tenant_fkey"
      FOREIGN KEY (tenant_id, "paymentAccountId") REFERENCES "Account" (tenant_id, id)
      ON DELETE SET NULL ("paymentAccountId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Expense_journalEntryId_tenant_fkey'
                 AND conrelid = '"Expense"'::regclass) THEN
    ALTER TABLE "Expense" ADD CONSTRAINT "Expense_journalEntryId_tenant_fkey"
      FOREIGN KEY (tenant_id, "journalEntryId") REFERENCES "JournalEntry" (tenant_id, id)
      ON DELETE SET NULL ("journalEntryId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'expense_categories_accountId_tenant_fkey'
                 AND conrelid = '"expense_categories"'::regclass) THEN
    ALTER TABLE "expense_categories" ADD CONSTRAINT "expense_categories_accountId_tenant_fkey"
      FOREIGN KEY (tenant_id, "accountId") REFERENCES "Account" (tenant_id, id)
      ON DELETE SET NULL ("accountId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'GoodsReceiptNote_purchaseId_tenant_fkey'
                 AND conrelid = '"GoodsReceiptNote"'::regclass) THEN
    ALTER TABLE "GoodsReceiptNote" ADD CONSTRAINT "GoodsReceiptNote_purchaseId_tenant_fkey"
      FOREIGN KEY (tenant_id, "purchaseId") REFERENCES "Purchase" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'GoodsReceiptNote_warehouseId_tenant_fkey'
                 AND conrelid = '"GoodsReceiptNote"'::regclass) THEN
    ALTER TABLE "GoodsReceiptNote" ADD CONSTRAINT "GoodsReceiptNote_warehouseId_tenant_fkey"
      FOREIGN KEY (tenant_id, "warehouseId") REFERENCES "Warehouse" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'GoodsReceiptNoteItem_grnId_tenant_fkey'
                 AND conrelid = '"GoodsReceiptNoteItem"'::regclass) THEN
    ALTER TABLE "GoodsReceiptNoteItem" ADD CONSTRAINT "GoodsReceiptNoteItem_grnId_tenant_fkey"
      FOREIGN KEY (tenant_id, "grnId") REFERENCES "GoodsReceiptNote" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'JournalEntry_periodId_tenant_fkey'
                 AND conrelid = '"JournalEntry"'::regclass) THEN
    ALTER TABLE "JournalEntry" ADD CONSTRAINT "JournalEntry_periodId_tenant_fkey"
      FOREIGN KEY (tenant_id, "periodId") REFERENCES "FinancialPeriod" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'JournalEntryLine_entryId_tenant_fkey'
                 AND conrelid = '"JournalEntryLine"'::regclass) THEN
    ALTER TABLE "JournalEntryLine" ADD CONSTRAINT "JournalEntryLine_entryId_tenant_fkey"
      FOREIGN KEY (tenant_id, "entryId") REFERENCES "JournalEntry" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'JournalEntryLine_accountId_tenant_fkey'
                 AND conrelid = '"JournalEntryLine"'::regclass) THEN
    ALTER TABLE "JournalEntryLine" ADD CONSTRAINT "JournalEntryLine_accountId_tenant_fkey"
      FOREIGN KEY (tenant_id, "accountId") REFERENCES "Account" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingAdInsight_adId_tenant_fkey'
                 AND conrelid = '"MarketingAdInsight"'::regclass) THEN
    ALTER TABLE "MarketingAdInsight" ADD CONSTRAINT "MarketingAdInsight_adId_tenant_fkey"
      FOREIGN KEY (tenant_id, "adId") REFERENCES "MarketingAd" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingAdSet_campaignId_tenant_fkey'
                 AND conrelid = '"MarketingAdSet"'::regclass) THEN
    ALTER TABLE "MarketingAdSet" ADD CONSTRAINT "MarketingAdSet_campaignId_tenant_fkey"
      FOREIGN KEY (tenant_id, "campaignId") REFERENCES "MarketingCampaign" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingAdSetInsight_adSetId_tenant_fkey'
                 AND conrelid = '"MarketingAdSetInsight"'::regclass) THEN
    ALTER TABLE "MarketingAdSetInsight" ADD CONSTRAINT "MarketingAdSetInsight_adSetId_tenant_fkey"
      FOREIGN KEY (tenant_id, "adSetId") REFERENCES "MarketingAdSet" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingCampaign_adAccountId_tenant_fkey'
                 AND conrelid = '"MarketingCampaign"'::regclass) THEN
    ALTER TABLE "MarketingCampaign" ADD CONSTRAINT "MarketingCampaign_adAccountId_tenant_fkey"
      FOREIGN KEY (tenant_id, "adAccountId") REFERENCES "AdAccount" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingCampaignInsight_campaignId_tenant_fkey'
                 AND conrelid = '"MarketingCampaignInsight"'::regclass) THEN
    ALTER TABLE "MarketingCampaignInsight" ADD CONSTRAINT "MarketingCampaignInsight_campaignId_tenant_fkey"
      FOREIGN KEY (tenant_id, "campaignId") REFERENCES "MarketingCampaign" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingConsumption_ledgerId_tenant_fkey'
                 AND conrelid = '"MarketingConsumption"'::regclass) THEN
    ALTER TABLE "MarketingConsumption" ADD CONSTRAINT "MarketingConsumption_ledgerId_tenant_fkey"
      FOREIGN KEY (tenant_id, "ledgerId") REFERENCES "MarketingFundingLedger" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingConsumption_campaignId_tenant_fkey'
                 AND conrelid = '"MarketingConsumption"'::regclass) THEN
    ALTER TABLE "MarketingConsumption" ADD CONSTRAINT "MarketingConsumption_campaignId_tenant_fkey"
      FOREIGN KEY (tenant_id, "campaignId") REFERENCES "MarketingCampaign" (tenant_id, id)
      ON DELETE SET NULL ("campaignId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingCostAllocation_orderId_tenant_fkey'
                 AND conrelid = '"MarketingCostAllocation"'::regclass) THEN
    ALTER TABLE "MarketingCostAllocation" ADD CONSTRAINT "MarketingCostAllocation_orderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingCostAllocation_attributionId_tenant_fkey'
                 AND conrelid = '"MarketingCostAllocation"'::regclass) THEN
    ALTER TABLE "MarketingCostAllocation" ADD CONSTRAINT "MarketingCostAllocation_attributionId_tenant_fkey"
      FOREIGN KEY (tenant_id, "attributionId") REFERENCES "OrderAttribution" (tenant_id, id)
      ON DELETE SET NULL ("attributionId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingCostAllocation_campaignId_tenant_fkey'
                 AND conrelid = '"MarketingCostAllocation"'::regclass) THEN
    ALTER TABLE "MarketingCostAllocation" ADD CONSTRAINT "MarketingCostAllocation_campaignId_tenant_fkey"
      FOREIGN KEY (tenant_id, "campaignId") REFERENCES "MarketingCampaign" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingDailySummary_adAccountId_tenant_fkey'
                 AND conrelid = '"MarketingDailySummary"'::regclass) THEN
    ALTER TABLE "MarketingDailySummary" ADD CONSTRAINT "MarketingDailySummary_adAccountId_tenant_fkey"
      FOREIGN KEY (tenant_id, "adAccountId") REFERENCES "AdAccount" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingFundingEntry_adAccountId_tenant_fkey'
                 AND conrelid = '"MarketingFundingEntry"'::regclass) THEN
    ALTER TABLE "MarketingFundingEntry" ADD CONSTRAINT "MarketingFundingEntry_adAccountId_tenant_fkey"
      FOREIGN KEY (tenant_id, "adAccountId") REFERENCES "AdAccount" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingFundingEntry_paymentId_tenant_fkey'
                 AND conrelid = '"MarketingFundingEntry"'::regclass) THEN
    ALTER TABLE "MarketingFundingEntry" ADD CONSTRAINT "MarketingFundingEntry_paymentId_tenant_fkey"
      FOREIGN KEY (tenant_id, "paymentId") REFERENCES "MarketingPayment" (tenant_id, id)
      ON DELETE SET NULL ("paymentId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingFundingEntry_journalEntryId_tenant_fkey'
                 AND conrelid = '"MarketingFundingEntry"'::regclass) THEN
    ALTER TABLE "MarketingFundingEntry" ADD CONSTRAINT "MarketingFundingEntry_journalEntryId_tenant_fkey"
      FOREIGN KEY (tenant_id, "journalEntryId") REFERENCES "JournalEntry" (tenant_id, id)
      ON DELETE SET NULL ("journalEntryId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingFundingLedger_fundingEntryId_tenant_fkey'
                 AND conrelid = '"MarketingFundingLedger"'::regclass) THEN
    ALTER TABLE "MarketingFundingLedger" ADD CONSTRAINT "MarketingFundingLedger_fundingEntryId_tenant_fkey"
      FOREIGN KEY (tenant_id, "fundingEntryId") REFERENCES "MarketingFundingEntry" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingFundingLedger_adAccountId_tenant_fkey'
                 AND conrelid = '"MarketingFundingLedger"'::regclass) THEN
    ALTER TABLE "MarketingFundingLedger" ADD CONSTRAINT "MarketingFundingLedger_adAccountId_tenant_fkey"
      FOREIGN KEY (tenant_id, "adAccountId") REFERENCES "AdAccount" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingPayment_adAccountId_tenant_fkey'
                 AND conrelid = '"MarketingPayment"'::regclass) THEN
    ALTER TABLE "MarketingPayment" ADD CONSTRAINT "MarketingPayment_adAccountId_tenant_fkey"
      FOREIGN KEY (tenant_id, "adAccountId") REFERENCES "AdAccount" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingPayment_sourceAccountId_tenant_fkey'
                 AND conrelid = '"MarketingPayment"'::regclass) THEN
    ALTER TABLE "MarketingPayment" ADD CONSTRAINT "MarketingPayment_sourceAccountId_tenant_fkey"
      FOREIGN KEY (tenant_id, "sourceAccountId") REFERENCES "Account" (tenant_id, id)
      ON DELETE SET NULL ("sourceAccountId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingPayment_journalEntryId_tenant_fkey'
                 AND conrelid = '"MarketingPayment"'::regclass) THEN
    ALTER TABLE "MarketingPayment" ADD CONSTRAINT "MarketingPayment_journalEntryId_tenant_fkey"
      FOREIGN KEY (tenant_id, "journalEntryId") REFERENCES "JournalEntry" (tenant_id, id)
      ON DELETE SET NULL ("journalEntryId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingProductAssignment_campaignId_tenant_fkey'
                 AND conrelid = '"MarketingProductAssignment"'::regclass) THEN
    ALTER TABLE "MarketingProductAssignment" ADD CONSTRAINT "MarketingProductAssignment_campaignId_tenant_fkey"
      FOREIGN KEY (tenant_id, "campaignId") REFERENCES "MarketingCampaign" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingProductAssignment_adSetId_tenant_fkey'
                 AND conrelid = '"MarketingProductAssignment"'::regclass) THEN
    ALTER TABLE "MarketingProductAssignment" ADD CONSTRAINT "MarketingProductAssignment_adSetId_tenant_fkey"
      FOREIGN KEY (tenant_id, "adSetId") REFERENCES "MarketingAdSet" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MarketingProductAssignment_adId_tenant_fkey'
                 AND conrelid = '"MarketingProductAssignment"'::regclass) THEN
    ALTER TABLE "MarketingProductAssignment" ADD CONSTRAINT "MarketingProductAssignment_adId_tenant_fkey"
      FOREIGN KEY (tenant_id, "adId") REFERENCES "MarketingAd" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'OpeningBalance_accountId_tenant_fkey'
                 AND conrelid = '"OpeningBalance"'::regclass) THEN
    ALTER TABLE "OpeningBalance" ADD CONSTRAINT "OpeningBalance_accountId_tenant_fkey"
      FOREIGN KEY (tenant_id, "accountId") REFERENCES "Account" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'OpeningBalance_periodId_tenant_fkey'
                 AND conrelid = '"OpeningBalance"'::regclass) THEN
    ALTER TABLE "OpeningBalance" ADD CONSTRAINT "OpeningBalance_periodId_tenant_fkey"
      FOREIGN KEY (tenant_id, "periodId") REFERENCES "FinancialPeriod" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Order_posSessionId_tenant_fkey'
                 AND conrelid = '"Order"'::regclass) THEN
    ALTER TABLE "Order" ADD CONSTRAINT "Order_posSessionId_tenant_fkey"
      FOREIGN KEY (tenant_id, "posSessionId") REFERENCES "PosSession" (tenant_id, id)
      ON DELETE SET NULL ("posSessionId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Order_showroomId_tenant_fkey'
                 AND conrelid = '"Order"'::regclass) THEN
    ALTER TABLE "Order" ADD CONSTRAINT "Order_showroomId_tenant_fkey"
      FOREIGN KEY (tenant_id, "showroomId") REFERENCES "Warehouse" (tenant_id, id)
      ON DELETE SET NULL ("showroomId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Order_storeId_tenant_fkey'
                 AND conrelid = '"Order"'::regclass) THEN
    ALTER TABLE "Order" ADD CONSTRAINT "Order_storeId_tenant_fkey"
      FOREIGN KEY (tenant_id, "storeId") REFERENCES "Store" (tenant_id, id)
      ON DELETE SET NULL ("storeId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Order_customerId_tenant_fkey'
                 AND conrelid = '"Order"'::regclass) THEN
    ALTER TABLE "Order" ADD CONSTRAINT "Order_customerId_tenant_fkey"
      FOREIGN KEY (tenant_id, "customerId") REFERENCES "CustomerProfile" (tenant_id, id)
      ON DELETE SET NULL ("customerId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Order_assignedToId_tenant_fkey'
                 AND conrelid = '"Order"'::regclass) THEN
    ALTER TABLE "Order" ADD CONSTRAINT "Order_assignedToId_tenant_fkey"
      FOREIGN KEY (tenant_id, "assignedToId") REFERENCES "User" (tenant_id, id)
      ON DELETE SET NULL ("assignedToId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Order_returnOfOrderId_tenant_fkey'
                 AND conrelid = '"Order"'::regclass) THEN
    ALTER TABLE "Order" ADD CONSTRAINT "Order_returnOfOrderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "returnOfOrderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE SET NULL ("returnOfOrderId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Order_exchangeOfOrderId_tenant_fkey'
                 AND conrelid = '"Order"'::regclass) THEN
    ALTER TABLE "Order" ADD CONSTRAINT "Order_exchangeOfOrderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "exchangeOfOrderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE SET NULL ("exchangeOfOrderId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Order_statusId_tenant_fkey'
                 AND conrelid = '"Order"'::regclass) THEN
    ALTER TABLE "Order" ADD CONSTRAINT "Order_statusId_tenant_fkey"
      FOREIGN KEY (tenant_id, "statusId") REFERENCES "OrderStatus" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'OrderItem_orderId_tenant_fkey'
                 AND conrelid = '"OrderItem"'::regclass) THEN
    ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_orderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'OrderItem_productId_tenant_fkey'
                 AND conrelid = '"OrderItem"'::regclass) THEN
    ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_productId_tenant_fkey"
      FOREIGN KEY (tenant_id, "productId") REFERENCES "Product" (tenant_id, id)
      ON DELETE SET NULL ("productId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'OrderItem_variantId_tenant_fkey'
                 AND conrelid = '"OrderItem"'::regclass) THEN
    ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_variantId_tenant_fkey"
      FOREIGN KEY (tenant_id, "variantId") REFERENCES "ProductVariant" (tenant_id, id)
      ON DELETE SET NULL ("variantId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'OrderItem_comboId_tenant_fkey'
                 AND conrelid = '"OrderItem"'::regclass) THEN
    ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_comboId_tenant_fkey"
      FOREIGN KEY (tenant_id, "comboId") REFERENCES "Combo" (tenant_id, id)
      ON DELETE SET NULL ("comboId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'OrderItem_sourceWarehouseId_tenant_fkey'
                 AND conrelid = '"OrderItem"'::regclass) THEN
    ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_sourceWarehouseId_tenant_fkey"
      FOREIGN KEY (tenant_id, "sourceWarehouseId") REFERENCES "Warehouse" (tenant_id, id)
      ON DELETE SET NULL ("sourceWarehouseId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'OrderItemComboComponent_orderItemId_tenant_fkey'
                 AND conrelid = '"OrderItemComboComponent"'::regclass) THEN
    ALTER TABLE "OrderItemComboComponent" ADD CONSTRAINT "OrderItemComboComponent_orderItemId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderItemId") REFERENCES "OrderItem" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'OrderItemComboComponent_productId_tenant_fkey'
                 AND conrelid = '"OrderItemComboComponent"'::regclass) THEN
    ALTER TABLE "OrderItemComboComponent" ADD CONSTRAINT "OrderItemComboComponent_productId_tenant_fkey"
      FOREIGN KEY (tenant_id, "productId") REFERENCES "Product" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'OrderStockCycle_orderId_tenant_fkey'
                 AND conrelid = '"OrderStockCycle"'::regclass) THEN
    ALTER TABLE "OrderStockCycle" ADD CONSTRAINT "OrderStockCycle_orderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Payment_accountId_tenant_fkey'
                 AND conrelid = '"Payment"'::regclass) THEN
    ALTER TABLE "Payment" ADD CONSTRAINT "Payment_accountId_tenant_fkey"
      FOREIGN KEY (tenant_id, "accountId") REFERENCES "Account" (tenant_id, id)
      ON DELETE SET NULL ("accountId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Payment_orderId_tenant_fkey'
                 AND conrelid = '"Payment"'::regclass) THEN
    ALTER TABLE "Payment" ADD CONSTRAINT "Payment_orderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Payment_sourceOrderId_tenant_fkey'
                 AND conrelid = '"Payment"'::regclass) THEN
    ALTER TABLE "Payment" ADD CONSTRAINT "Payment_sourceOrderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "sourceOrderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE SET NULL ("sourceOrderId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Payment_verifiedBy_tenant_fkey'
                 AND conrelid = '"Payment"'::regclass) THEN
    ALTER TABLE "Payment" ADD CONSTRAINT "Payment_verifiedBy_tenant_fkey"
      FOREIGN KEY (tenant_id, "verifiedBy") REFERENCES "User" (tenant_id, id)
      ON DELETE SET NULL ("verifiedBy") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Payment_sourcePaymentId_tenant_fkey'
                 AND conrelid = '"Payment"'::regclass) THEN
    ALTER TABLE "Payment" ADD CONSTRAINT "Payment_sourcePaymentId_tenant_fkey"
      FOREIGN KEY (tenant_id, "sourcePaymentId") REFERENCES "Payment" (tenant_id, id)
      ON DELETE SET NULL ("sourcePaymentId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentGateway_accountId_tenant_fkey'
                 AND conrelid = '"PaymentGateway"'::regclass) THEN
    ALTER TABLE "PaymentGateway" ADD CONSTRAINT "PaymentGateway_accountId_tenant_fkey"
      FOREIGN KEY (tenant_id, "accountId") REFERENCES "Account" (tenant_id, id)
      ON DELETE SET NULL ("accountId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PayrollPayment_payslipId_tenant_fkey'
                 AND conrelid = '"PayrollPayment"'::regclass) THEN
    ALTER TABLE "PayrollPayment" ADD CONSTRAINT "PayrollPayment_payslipId_tenant_fkey"
      FOREIGN KEY (tenant_id, "payslipId") REFERENCES "Payslip" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PayrollPayment_accountId_tenant_fkey'
                 AND conrelid = '"PayrollPayment"'::regclass) THEN
    ALTER TABLE "PayrollPayment" ADD CONSTRAINT "PayrollPayment_accountId_tenant_fkey"
      FOREIGN KEY (tenant_id, "accountId") REFERENCES "Account" (tenant_id, id)
      ON DELETE SET NULL ("accountId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Payslip_employeeId_tenant_fkey'
                 AND conrelid = '"Payslip"'::regclass) THEN
    ALTER TABLE "Payslip" ADD CONSTRAINT "Payslip_employeeId_tenant_fkey"
      FOREIGN KEY (tenant_id, "employeeId") REFERENCES "Employee" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PayslipItem_payslipId_tenant_fkey'
                 AND conrelid = '"PayslipItem"'::regclass) THEN
    ALTER TABLE "PayslipItem" ADD CONSTRAINT "PayslipItem_payslipId_tenant_fkey"
      FOREIGN KEY (tenant_id, "payslipId") REFERENCES "Payslip" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PhysicalInventory_productId_tenant_fkey'
                 AND conrelid = '"PhysicalInventory"'::regclass) THEN
    ALTER TABLE "PhysicalInventory" ADD CONSTRAINT "PhysicalInventory_productId_tenant_fkey"
      FOREIGN KEY (tenant_id, "productId") REFERENCES "Product" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PhysicalInventory_variantId_tenant_fkey'
                 AND conrelid = '"PhysicalInventory"'::regclass) THEN
    ALTER TABLE "PhysicalInventory" ADD CONSTRAINT "PhysicalInventory_variantId_tenant_fkey"
      FOREIGN KEY (tenant_id, "variantId") REFERENCES "ProductVariant" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PhysicalInventory_warehouseId_tenant_fkey'
                 AND conrelid = '"PhysicalInventory"'::regclass) THEN
    ALTER TABLE "PhysicalInventory" ADD CONSTRAINT "PhysicalInventory_warehouseId_tenant_fkey"
      FOREIGN KEY (tenant_id, "warehouseId") REFERENCES "Warehouse" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PhysicalInventory_binLocationId_tenant_fkey'
                 AND conrelid = '"PhysicalInventory"'::regclass) THEN
    ALTER TABLE "PhysicalInventory" ADD CONSTRAINT "PhysicalInventory_binLocationId_tenant_fkey"
      FOREIGN KEY (tenant_id, "binLocationId") REFERENCES "BinLocation" (tenant_id, id)
      ON DELETE SET NULL ("binLocationId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PhysicalInventoryLedger_productId_tenant_fkey'
                 AND conrelid = '"PhysicalInventoryLedger"'::regclass) THEN
    ALTER TABLE "PhysicalInventoryLedger" ADD CONSTRAINT "PhysicalInventoryLedger_productId_tenant_fkey"
      FOREIGN KEY (tenant_id, "productId") REFERENCES "Product" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PhysicalInventoryLedger_variantId_tenant_fkey'
                 AND conrelid = '"PhysicalInventoryLedger"'::regclass) THEN
    ALTER TABLE "PhysicalInventoryLedger" ADD CONSTRAINT "PhysicalInventoryLedger_variantId_tenant_fkey"
      FOREIGN KEY (tenant_id, "variantId") REFERENCES "ProductVariant" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PhysicalInventoryLedger_warehouseId_tenant_fkey'
                 AND conrelid = '"PhysicalInventoryLedger"'::regclass) THEN
    ALTER TABLE "PhysicalInventoryLedger" ADD CONSTRAINT "PhysicalInventoryLedger_warehouseId_tenant_fkey"
      FOREIGN KEY (tenant_id, "warehouseId") REFERENCES "Warehouse" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PhysicalReservation_productId_tenant_fkey'
                 AND conrelid = '"PhysicalReservation"'::regclass) THEN
    ALTER TABLE "PhysicalReservation" ADD CONSTRAINT "PhysicalReservation_productId_tenant_fkey"
      FOREIGN KEY (tenant_id, "productId") REFERENCES "Product" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PhysicalReservation_warehouseId_tenant_fkey'
                 AND conrelid = '"PhysicalReservation"'::regclass) THEN
    ALTER TABLE "PhysicalReservation" ADD CONSTRAINT "PhysicalReservation_warehouseId_tenant_fkey"
      FOREIGN KEY (tenant_id, "warehouseId") REFERENCES "Warehouse" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PhysicalReservation_cycleId_tenant_fkey'
                 AND conrelid = '"PhysicalReservation"'::regclass) THEN
    ALTER TABLE "PhysicalReservation" ADD CONSTRAINT "PhysicalReservation_cycleId_tenant_fkey"
      FOREIGN KEY (tenant_id, "cycleId") REFERENCES "OrderStockCycle" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PhysicalReservationAllocation_reservationId_tenant_fkey'
                 AND conrelid = '"PhysicalReservationAllocation"'::regclass) THEN
    ALTER TABLE "PhysicalReservationAllocation" ADD CONSTRAINT "PhysicalReservationAllocation_reservationId_tenant_fkey"
      FOREIGN KEY (tenant_id, "reservationId") REFERENCES "PhysicalReservation" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PhysicalReservationAllocation_physicalInventoryId_tenant_fkey'
                 AND conrelid = '"PhysicalReservationAllocation"'::regclass) THEN
    ALTER TABLE "PhysicalReservationAllocation" ADD CONSTRAINT "PhysicalReservationAllocation_physicalInventoryId_tenant_fkey"
      FOREIGN KEY (tenant_id, "physicalInventoryId") REFERENCES "PhysicalInventory" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PhysicalReservationAllocation_binLocationId_tenant_fkey'
                 AND conrelid = '"PhysicalReservationAllocation"'::regclass) THEN
    ALTER TABLE "PhysicalReservationAllocation" ADD CONSTRAINT "PhysicalReservationAllocation_binLocationId_tenant_fkey"
      FOREIGN KEY (tenant_id, "binLocationId") REFERENCES "BinLocation" (tenant_id, id)
      ON DELETE SET NULL ("binLocationId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PosSession_showroomId_tenant_fkey'
                 AND conrelid = '"PosSession"'::regclass) THEN
    ALTER TABLE "PosSession" ADD CONSTRAINT "PosSession_showroomId_tenant_fkey"
      FOREIGN KEY (tenant_id, "showroomId") REFERENCES "Warehouse" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PosSession_cashierId_tenant_fkey'
                 AND conrelid = '"PosSession"'::regclass) THEN
    ALTER TABLE "PosSession" ADD CONSTRAINT "PosSession_cashierId_tenant_fkey"
      FOREIGN KEY (tenant_id, "cashierId") REFERENCES "User" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Product_brandId_tenant_fkey'
                 AND conrelid = '"Product"'::regclass) THEN
    ALTER TABLE "Product" ADD CONSTRAINT "Product_brandId_tenant_fkey"
      FOREIGN KEY (tenant_id, "brandId") REFERENCES "Brand" (tenant_id, id)
      ON DELETE SET NULL ("brandId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Product_warehouseId_tenant_fkey'
                 AND conrelid = '"Product"'::regclass) THEN
    ALTER TABLE "Product" ADD CONSTRAINT "Product_warehouseId_tenant_fkey"
      FOREIGN KEY (tenant_id, "warehouseId") REFERENCES "Warehouse" (tenant_id, id)
      ON DELETE SET NULL ("warehouseId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Product_defaultBinLocationId_tenant_fkey'
                 AND conrelid = '"Product"'::regclass) THEN
    ALTER TABLE "Product" ADD CONSTRAINT "Product_defaultBinLocationId_tenant_fkey"
      FOREIGN KEY (tenant_id, "defaultBinLocationId") REFERENCES "BinLocation" (tenant_id, id)
      ON DELETE SET NULL ("defaultBinLocationId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Product_categoryId_tenant_fkey'
                 AND conrelid = '"Product"'::regclass) THEN
    ALTER TABLE "Product" ADD CONSTRAINT "Product_categoryId_tenant_fkey"
      FOREIGN KEY (tenant_id, "categoryId") REFERENCES "Category" (tenant_id, id)
      ON DELETE SET NULL ("categoryId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Product_sizeChartId_tenant_fkey'
                 AND conrelid = '"Product"'::regclass) THEN
    ALTER TABLE "Product" ADD CONSTRAINT "Product_sizeChartId_tenant_fkey"
      FOREIGN KEY (tenant_id, "sizeChartId") REFERENCES "SizeChart" (tenant_id, id)
      ON DELETE SET NULL ("sizeChartId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProductMarketingCost_allocationId_tenant_fkey'
                 AND conrelid = '"ProductMarketingCost"'::regclass) THEN
    ALTER TABLE "ProductMarketingCost" ADD CONSTRAINT "ProductMarketingCost_allocationId_tenant_fkey"
      FOREIGN KEY (tenant_id, "allocationId") REFERENCES "MarketingCostAllocation" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProductMarketingCost_orderItemId_tenant_fkey'
                 AND conrelid = '"ProductMarketingCost"'::regclass) THEN
    ALTER TABLE "ProductMarketingCost" ADD CONSTRAINT "ProductMarketingCost_orderItemId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderItemId") REFERENCES "OrderItem" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProductPaymentOption_productId_tenant_fkey'
                 AND conrelid = '"ProductPaymentOption"'::regclass) THEN
    ALTER TABLE "ProductPaymentOption" ADD CONSTRAINT "ProductPaymentOption_productId_tenant_fkey"
      FOREIGN KEY (tenant_id, "productId") REFERENCES "Product" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProductPaymentOption_comboId_tenant_fkey'
                 AND conrelid = '"ProductPaymentOption"'::regclass) THEN
    ALTER TABLE "ProductPaymentOption" ADD CONSTRAINT "ProductPaymentOption_comboId_tenant_fkey"
      FOREIGN KEY (tenant_id, "comboId") REFERENCES "Combo" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProductVariant_productId_tenant_fkey'
                 AND conrelid = '"ProductVariant"'::regclass) THEN
    ALTER TABLE "ProductVariant" ADD CONSTRAINT "ProductVariant_productId_tenant_fkey"
      FOREIGN KEY (tenant_id, "productId") REFERENCES "Product" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProductVariant_warehouseId_tenant_fkey'
                 AND conrelid = '"ProductVariant"'::regclass) THEN
    ALTER TABLE "ProductVariant" ADD CONSTRAINT "ProductVariant_warehouseId_tenant_fkey"
      FOREIGN KEY (tenant_id, "warehouseId") REFERENCES "Warehouse" (tenant_id, id)
      ON DELETE SET NULL ("warehouseId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProductVariant_binLocationId_tenant_fkey'
                 AND conrelid = '"ProductVariant"'::regclass) THEN
    ALTER TABLE "ProductVariant" ADD CONSTRAINT "ProductVariant_binLocationId_tenant_fkey"
      FOREIGN KEY (tenant_id, "binLocationId") REFERENCES "BinLocation" (tenant_id, id)
      ON DELETE SET NULL ("binLocationId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Purchase_supplierId_tenant_fkey'
                 AND conrelid = '"Purchase"'::regclass) THEN
    ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_supplierId_tenant_fkey"
      FOREIGN KEY (tenant_id, "supplierId") REFERENCES "Supplier" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PurchaseEvent_purchaseId_tenant_fkey'
                 AND conrelid = '"PurchaseEvent"'::regclass) THEN
    ALTER TABLE "PurchaseEvent" ADD CONSTRAINT "PurchaseEvent_purchaseId_tenant_fkey"
      FOREIGN KEY (tenant_id, "purchaseId") REFERENCES "Purchase" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PurchaseItem_purchaseId_tenant_fkey'
                 AND conrelid = '"PurchaseItem"'::regclass) THEN
    ALTER TABLE "PurchaseItem" ADD CONSTRAINT "PurchaseItem_purchaseId_tenant_fkey"
      FOREIGN KEY (tenant_id, "purchaseId") REFERENCES "Purchase" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PurchaseItem_productId_tenant_fkey'
                 AND conrelid = '"PurchaseItem"'::regclass) THEN
    ALTER TABLE "PurchaseItem" ADD CONSTRAINT "PurchaseItem_productId_tenant_fkey"
      FOREIGN KEY (tenant_id, "productId") REFERENCES "Product" (tenant_id, id)
      ON DELETE SET NULL ("productId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PurchaseItem_variantId_tenant_fkey'
                 AND conrelid = '"PurchaseItem"'::regclass) THEN
    ALTER TABLE "PurchaseItem" ADD CONSTRAINT "PurchaseItem_variantId_tenant_fkey"
      FOREIGN KEY (tenant_id, "variantId") REFERENCES "ProductVariant" (tenant_id, id)
      ON DELETE SET NULL ("variantId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Rack_zoneId_tenant_fkey'
                 AND conrelid = '"Rack"'::regclass) THEN
    ALTER TABLE "Rack" ADD CONSTRAINT "Rack_zoneId_tenant_fkey"
      FOREIGN KEY (tenant_id, "zoneId") REFERENCES "Zone" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Referral_referrerId_tenant_fkey'
                 AND conrelid = '"Referral"'::regclass) THEN
    ALTER TABLE "Referral" ADD CONSTRAINT "Referral_referrerId_tenant_fkey"
      FOREIGN KEY (tenant_id, "referrerId") REFERENCES "User" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ReferralLead_referralId_tenant_fkey'
                 AND conrelid = '"ReferralLead"'::regclass) THEN
    ALTER TABLE "ReferralLead" ADD CONSTRAINT "ReferralLead_referralId_tenant_fkey"
      FOREIGN KEY (tenant_id, "referralId") REFERENCES "Referral" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ReferralLead_orderId_tenant_fkey'
                 AND conrelid = '"ReferralLead"'::regclass) THEN
    ALTER TABLE "ReferralLead" ADD CONSTRAINT "ReferralLead_orderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE SET NULL ("orderId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ReferralReward_referralId_tenant_fkey'
                 AND conrelid = '"ReferralReward"'::regclass) THEN
    ALTER TABLE "ReferralReward" ADD CONSTRAINT "ReferralReward_referralId_tenant_fkey"
      FOREIGN KEY (tenant_id, "referralId") REFERENCES "Referral" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Refund_orderId_tenant_fkey'
                 AND conrelid = '"Refund"'::regclass) THEN
    ALTER TABLE "Refund" ADD CONSTRAINT "Refund_orderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Refund_exchangeOrderId_tenant_fkey'
                 AND conrelid = '"Refund"'::regclass) THEN
    ALTER TABLE "Refund" ADD CONSTRAINT "Refund_exchangeOrderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "exchangeOrderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE SET NULL ("exchangeOrderId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Refund_sourcePaymentId_tenant_fkey'
                 AND conrelid = '"Refund"'::regclass) THEN
    ALTER TABLE "Refund" ADD CONSTRAINT "Refund_sourcePaymentId_tenant_fkey"
      FOREIGN KEY (tenant_id, "sourcePaymentId") REFERENCES "Payment" (tenant_id, id)
      ON DELETE SET NULL ("sourcePaymentId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Refund_processedBy_tenant_fkey'
                 AND conrelid = '"Refund"'::regclass) THEN
    ALTER TABLE "Refund" ADD CONSTRAINT "Refund_processedBy_tenant_fkey"
      FOREIGN KEY (tenant_id, "processedBy") REFERENCES "User" (tenant_id, id)
      ON DELETE SET NULL ("processedBy") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Return_orderId_tenant_fkey'
                 AND conrelid = '"Return"'::regclass) THEN
    ALTER TABLE "Return" ADD CONSTRAINT "Return_orderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Return_receivedById_tenant_fkey'
                 AND conrelid = '"Return"'::regclass) THEN
    ALTER TABLE "Return" ADD CONSTRAINT "Return_receivedById_tenant_fkey"
      FOREIGN KEY (tenant_id, "receivedById") REFERENCES "User" (tenant_id, id)
      ON DELETE SET NULL ("receivedById") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'SalaryStructure_employeeId_tenant_fkey'
                 AND conrelid = '"SalaryStructure"'::regclass) THEN
    ALTER TABLE "SalaryStructure" ADD CONSTRAINT "SalaryStructure_employeeId_tenant_fkey"
      FOREIGN KEY (tenant_id, "employeeId") REFERENCES "Employee" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Shelf_rackId_tenant_fkey'
                 AND conrelid = '"Shelf"'::regclass) THEN
    ALTER TABLE "Shelf" ADD CONSTRAINT "Shelf_rackId_tenant_fkey"
      FOREIGN KEY (tenant_id, "rackId") REFERENCES "Rack" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Shipment_orderId_tenant_fkey'
                 AND conrelid = '"Shipment"'::regclass) THEN
    ALTER TABLE "Shipment" ADD CONSTRAINT "Shipment_orderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'StockTransfer_orderId_tenant_fkey'
                 AND conrelid = '"StockTransfer"'::regclass) THEN
    ALTER TABLE "StockTransfer" ADD CONSTRAINT "StockTransfer_orderId_tenant_fkey"
      FOREIGN KEY (tenant_id, "orderId") REFERENCES "Order" (tenant_id, id)
      ON DELETE SET NULL ("orderId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'StockTransfer_sourceWarehouseId_tenant_fkey'
                 AND conrelid = '"StockTransfer"'::regclass) THEN
    ALTER TABLE "StockTransfer" ADD CONSTRAINT "StockTransfer_sourceWarehouseId_tenant_fkey"
      FOREIGN KEY (tenant_id, "sourceWarehouseId") REFERENCES "Warehouse" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'StockTransfer_destWarehouseId_tenant_fkey'
                 AND conrelid = '"StockTransfer"'::regclass) THEN
    ALTER TABLE "StockTransfer" ADD CONSTRAINT "StockTransfer_destWarehouseId_tenant_fkey"
      FOREIGN KEY (tenant_id, "destWarehouseId") REFERENCES "Warehouse" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'StockTransferItem_transferId_tenant_fkey'
                 AND conrelid = '"StockTransferItem"'::regclass) THEN
    ALTER TABLE "StockTransferItem" ADD CONSTRAINT "StockTransferItem_transferId_tenant_fkey"
      FOREIGN KEY (tenant_id, "transferId") REFERENCES "StockTransfer" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'StockTransferItem_productId_tenant_fkey'
                 AND conrelid = '"StockTransferItem"'::regclass) THEN
    ALTER TABLE "StockTransferItem" ADD CONSTRAINT "StockTransferItem_productId_tenant_fkey"
      FOREIGN KEY (tenant_id, "productId") REFERENCES "Product" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'StockTransferItem_variantId_tenant_fkey'
                 AND conrelid = '"StockTransferItem"'::regclass) THEN
    ALTER TABLE "StockTransferItem" ADD CONSTRAINT "StockTransferItem_variantId_tenant_fkey"
      FOREIGN KEY (tenant_id, "variantId") REFERENCES "ProductVariant" (tenant_id, id)
      ON DELETE SET NULL ("variantId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'SupplierPayment_accountId_tenant_fkey'
                 AND conrelid = '"SupplierPayment"'::regclass) THEN
    ALTER TABLE "SupplierPayment" ADD CONSTRAINT "SupplierPayment_accountId_tenant_fkey"
      FOREIGN KEY (tenant_id, "accountId") REFERENCES "Account" (tenant_id, id)
      ON DELETE SET NULL ("accountId") ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'SupplierPayment_supplierId_tenant_fkey'
                 AND conrelid = '"SupplierPayment"'::regclass) THEN
    ALTER TABLE "SupplierPayment" ADD CONSTRAINT "SupplierPayment_supplierId_tenant_fkey"
      FOREIGN KEY (tenant_id, "supplierId") REFERENCES "Supplier" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'SupplierPaymentInvoice_paymentId_tenant_fkey'
                 AND conrelid = '"SupplierPaymentInvoice"'::regclass) THEN
    ALTER TABLE "SupplierPaymentInvoice" ADD CONSTRAINT "SupplierPaymentInvoice_paymentId_tenant_fkey"
      FOREIGN KEY (tenant_id, "paymentId") REFERENCES "SupplierPayment" (tenant_id, id)
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Zone_warehouseId_tenant_fkey'
                 AND conrelid = '"Zone"'::regclass) THEN
    ALTER TABLE "Zone" ADD CONSTRAINT "Zone_warehouseId_tenant_fkey"
      FOREIGN KEY (tenant_id, "warehouseId") REFERENCES "Warehouse" (tenant_id, id)
      ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;

-- VALIDATE (existing rows). Re-runnable; fails if corrupt rows remain.
ALTER TABLE "Account" VALIDATE CONSTRAINT "Account_parentId_tenant_fkey";
ALTER TABLE "BankAccount" VALIDATE CONSTRAINT "BankAccount_gatewayId_tenant_fkey";
ALTER TABLE "BinLocation" VALIDATE CONSTRAINT "BinLocation_warehouseId_tenant_fkey";
ALTER TABLE "BinLocation" VALIDATE CONSTRAINT "BinLocation_zoneId_tenant_fkey";
ALTER TABLE "BinLocation" VALIDATE CONSTRAINT "BinLocation_rackId_tenant_fkey";
ALTER TABLE "BinLocation" VALIDATE CONSTRAINT "BinLocation_shelfId_tenant_fkey";
ALTER TABLE "CodMismatchAlert" VALIDATE CONSTRAINT "CodMismatchAlert_orderId_tenant_fkey";
ALTER TABLE "Combo" VALIDATE CONSTRAINT "Combo_categoryId_tenant_fkey";
ALTER TABLE "Combo" VALIDATE CONSTRAINT "Combo_warehouseId_tenant_fkey";
ALTER TABLE "ComboComponentPhysicalReservation" VALIDATE CONSTRAINT "ComboComponentPhysicalReservation_componentId_tenant_fkey";
ALTER TABLE "ComboComponentPhysicalReservation" VALIDATE CONSTRAINT "ComboComponentPhysicalReservation_warehouseId_tenant_fkey";
ALTER TABLE "ComboComponentPhysicalReservation" VALIDATE CONSTRAINT "ComboComponentPhysicalReservation_cycleId_tenant_fkey";
ALTER TABLE "ComboComponentPhysicalReservationAllocation" VALIDATE CONSTRAINT "ComboComponentPhysicalReservationAllocatio_5b065317_tenant_fkey";
ALTER TABLE "ComboComponentPhysicalReservationAllocation" VALIDATE CONSTRAINT "ComboComponentPhysicalReservationAllocatio_a5bc2048_tenant_fkey";
ALTER TABLE "ComboComponentPhysicalReservationAllocation" VALIDATE CONSTRAINT "ComboComponentPhysicalReservationAllocatio_ea694743_tenant_fkey";
ALTER TABLE "ComboItem" VALIDATE CONSTRAINT "ComboItem_comboId_tenant_fkey";
ALTER TABLE "ComboItem" VALIDATE CONSTRAINT "ComboItem_productId_tenant_fkey";
ALTER TABLE "ComboItem" VALIDATE CONSTRAINT "ComboItem_variantId_tenant_fkey";
ALTER TABLE "CommissionEarning" VALIDATE CONSTRAINT "CommissionEarning_employeeId_tenant_fkey";
ALTER TABLE "CommissionEarning" VALIDATE CONSTRAINT "CommissionEarning_ruleId_tenant_fkey";
ALTER TABLE "CommissionEarning" VALIDATE CONSTRAINT "CommissionEarning_orderId_tenant_fkey";
ALTER TABLE "CommissionLedgerV2" VALIDATE CONSTRAINT "CommissionLedgerV2_employeeId_tenant_fkey";
ALTER TABLE "CommissionLedgerV2" VALIDATE CONSTRAINT "CommissionLedgerV2_orderId_tenant_fkey";
ALTER TABLE "CommissionLedgerV2" VALIDATE CONSTRAINT "CommissionLedgerV2_ruleId_tenant_fkey";
ALTER TABLE "CommissionLedgerV2" VALIDATE CONSTRAINT "CommissionLedgerV2_transitionId_tenant_fkey";
ALTER TABLE "CommissionLedgerV2" VALIDATE CONSTRAINT "CommissionLedgerV2_actorEmployeeId_tenant_fkey";
ALTER TABLE "CommissionReversal" VALIDATE CONSTRAINT "CommissionReversal_commissionEarningId_tenant_fkey";
ALTER TABLE "CommissionReversalV2" VALIDATE CONSTRAINT "CommissionReversalV2_ledgerId_tenant_fkey";
ALTER TABLE "CommissionRule" VALIDATE CONSTRAINT "CommissionRule_employeeId_tenant_fkey";
ALTER TABLE "CommissionRule" VALIDATE CONSTRAINT "CommissionRule_triggerStatusId_tenant_fkey";
ALTER TABLE "CommissionRuleV2" VALIDATE CONSTRAINT "CommissionRuleV2_employeeId_tenant_fkey";
ALTER TABLE "CommissionThresholdCounter" VALIDATE CONSTRAINT "CommissionThresholdCounter_employeeId_tenant_fkey";
ALTER TABLE "CostingLot" VALIDATE CONSTRAINT "CostingLot_purchaseId_tenant_fkey";
ALTER TABLE "CostingLot" VALIDATE CONSTRAINT "CostingLot_grnId_tenant_fkey";
ALTER TABLE "CostingLot" VALIDATE CONSTRAINT "CostingLot_warehouseId_tenant_fkey";
ALTER TABLE "CostingLot" VALIDATE CONSTRAINT "CostingLot_transferId_tenant_fkey";
ALTER TABLE "CostingLot" VALIDATE CONSTRAINT "CostingLot_sourceConsumptionId_tenant_fkey";
ALTER TABLE "CostingLotConsumption" VALIDATE CONSTRAINT "CostingLotConsumption_costingLotId_tenant_fkey";
ALTER TABLE "CostingLotConsumption" VALIDATE CONSTRAINT "CostingLotConsumption_sourceLotId_tenant_fkey";
ALTER TABLE "CostingLotConsumption" VALIDATE CONSTRAINT "CostingLotConsumption_cycleId_tenant_fkey";
ALTER TABLE "CostingLotRestoration" VALIDATE CONSTRAINT "CostingLotRestoration_consumptionId_tenant_fkey";
ALTER TABLE "CostingLotRestoration" VALIDATE CONSTRAINT "CostingLotRestoration_cycleId_tenant_fkey";
ALTER TABLE "CouponUsage" VALIDATE CONSTRAINT "CouponUsage_couponId_tenant_fkey";
ALTER TABLE "CouponUsage" VALIDATE CONSTRAINT "CouponUsage_orderId_tenant_fkey";
ALTER TABLE "CourierSettlementActivity" VALIDATE CONSTRAINT "CourierSettlementActivity_invoiceId_tenant_fkey";
ALTER TABLE "CourierSettlementAdjustment" VALIDATE CONSTRAINT "CourierSettlementAdjustment_invoiceId_tenant_fkey";
ALTER TABLE "CourierSettlementAdjustment" VALIDATE CONSTRAINT "CourierSettlementAdjustment_rowId_tenant_fkey";
ALTER TABLE "CourierSettlementAdjustment" VALIDATE CONSTRAINT "CourierSettlementAdjustment_orderId_tenant_fkey";
ALTER TABLE "CourierSettlementException" VALIDATE CONSTRAINT "CourierSettlementException_invoiceId_tenant_fkey";
ALTER TABLE "CourierSettlementException" VALIDATE CONSTRAINT "CourierSettlementException_rowId_tenant_fkey";
ALTER TABLE "CourierSettlementException" VALIDATE CONSTRAINT "CourierSettlementException_orderId_tenant_fkey";
ALTER TABLE "CourierSettlementFinalizationSnapshot" VALIDATE CONSTRAINT "CourierSettlementFinalizationSnapshot_invoiceId_tenant_fkey";
ALTER TABLE "CourierSettlementFinanceRuleVersion" VALIDATE CONSTRAINT "CourierSettlementFinanceRuleVersion_ruleId_tenant_fkey";
ALTER TABLE "CourierSettlementInvoice" VALIDATE CONSTRAINT "CourierSettlementInvoice_credentialSetId_tenant_fkey";
ALTER TABLE "CourierSettlementInvoice" VALIDATE CONSTRAINT "CourierSettlementInvoice_journalEntryId_tenant_fkey";
ALTER TABLE "CourierSettlementInvoice" VALIDATE CONSTRAINT "CourierSettlementInvoice_revisionOfId_tenant_fkey";
ALTER TABLE "CourierSettlementRow" VALIDATE CONSTRAINT "CourierSettlementRow_credentialSetId_tenant_fkey";
ALTER TABLE "CourierSettlementRow" VALIDATE CONSTRAINT "CourierSettlementRow_invoiceId_tenant_fkey";
ALTER TABLE "CourierSettlementRow" VALIDATE CONSTRAINT "CourierSettlementRow_orderId_tenant_fkey";
ALTER TABLE "CustomerCreditEntry" VALIDATE CONSTRAINT "CustomerCreditEntry_customerId_tenant_fkey";
ALTER TABLE "CustomerCreditEntry" VALIDATE CONSTRAINT "CustomerCreditEntry_orderId_tenant_fkey";
ALTER TABLE "CustomerCreditEntry" VALIDATE CONSTRAINT "CustomerCreditEntry_paymentId_tenant_fkey";
ALTER TABLE "DiscountApplication" VALIDATE CONSTRAINT "DiscountApplication_discountId_tenant_fkey";
ALTER TABLE "DiscountApplication" VALIDATE CONSTRAINT "DiscountApplication_orderId_tenant_fkey";
ALTER TABLE "Dispatch" VALIDATE CONSTRAINT "Dispatch_credentialSetId_tenant_fkey";
ALTER TABLE "Dispatch" VALIDATE CONSTRAINT "Dispatch_orderId_tenant_fkey";
ALTER TABLE "Employee" VALIDATE CONSTRAINT "Employee_departmentId_tenant_fkey";
ALTER TABLE "Employee" VALIDATE CONSTRAINT "Employee_designationId_tenant_fkey";
ALTER TABLE "Employee" VALIDATE CONSTRAINT "Employee_accessPresetId_tenant_fkey";
ALTER TABLE "Employee" VALIDATE CONSTRAINT "Employee_reportingToId_tenant_fkey";
ALTER TABLE "EmployeeDeduction" VALIDATE CONSTRAINT "EmployeeDeduction_employeeId_tenant_fkey";
ALTER TABLE "EmployeeEarning" VALIDATE CONSTRAINT "EmployeeEarning_employeeId_tenant_fkey";
ALTER TABLE "Expense" VALIDATE CONSTRAINT "Expense_categoryId_tenant_fkey";
ALTER TABLE "Expense" VALIDATE CONSTRAINT "Expense_paymentAccountId_tenant_fkey";
ALTER TABLE "Expense" VALIDATE CONSTRAINT "Expense_journalEntryId_tenant_fkey";
ALTER TABLE "expense_categories" VALIDATE CONSTRAINT "expense_categories_accountId_tenant_fkey";
ALTER TABLE "GoodsReceiptNote" VALIDATE CONSTRAINT "GoodsReceiptNote_purchaseId_tenant_fkey";
ALTER TABLE "GoodsReceiptNote" VALIDATE CONSTRAINT "GoodsReceiptNote_warehouseId_tenant_fkey";
ALTER TABLE "GoodsReceiptNoteItem" VALIDATE CONSTRAINT "GoodsReceiptNoteItem_grnId_tenant_fkey";
ALTER TABLE "JournalEntry" VALIDATE CONSTRAINT "JournalEntry_periodId_tenant_fkey";
ALTER TABLE "JournalEntryLine" VALIDATE CONSTRAINT "JournalEntryLine_entryId_tenant_fkey";
ALTER TABLE "JournalEntryLine" VALIDATE CONSTRAINT "JournalEntryLine_accountId_tenant_fkey";
ALTER TABLE "MarketingAdInsight" VALIDATE CONSTRAINT "MarketingAdInsight_adId_tenant_fkey";
ALTER TABLE "MarketingAdSet" VALIDATE CONSTRAINT "MarketingAdSet_campaignId_tenant_fkey";
ALTER TABLE "MarketingAdSetInsight" VALIDATE CONSTRAINT "MarketingAdSetInsight_adSetId_tenant_fkey";
ALTER TABLE "MarketingCampaign" VALIDATE CONSTRAINT "MarketingCampaign_adAccountId_tenant_fkey";
ALTER TABLE "MarketingCampaignInsight" VALIDATE CONSTRAINT "MarketingCampaignInsight_campaignId_tenant_fkey";
ALTER TABLE "MarketingConsumption" VALIDATE CONSTRAINT "MarketingConsumption_ledgerId_tenant_fkey";
ALTER TABLE "MarketingConsumption" VALIDATE CONSTRAINT "MarketingConsumption_campaignId_tenant_fkey";
ALTER TABLE "MarketingCostAllocation" VALIDATE CONSTRAINT "MarketingCostAllocation_orderId_tenant_fkey";
ALTER TABLE "MarketingCostAllocation" VALIDATE CONSTRAINT "MarketingCostAllocation_attributionId_tenant_fkey";
ALTER TABLE "MarketingCostAllocation" VALIDATE CONSTRAINT "MarketingCostAllocation_campaignId_tenant_fkey";
ALTER TABLE "MarketingDailySummary" VALIDATE CONSTRAINT "MarketingDailySummary_adAccountId_tenant_fkey";
ALTER TABLE "MarketingFundingEntry" VALIDATE CONSTRAINT "MarketingFundingEntry_adAccountId_tenant_fkey";
ALTER TABLE "MarketingFundingEntry" VALIDATE CONSTRAINT "MarketingFundingEntry_paymentId_tenant_fkey";
ALTER TABLE "MarketingFundingEntry" VALIDATE CONSTRAINT "MarketingFundingEntry_journalEntryId_tenant_fkey";
ALTER TABLE "MarketingFundingLedger" VALIDATE CONSTRAINT "MarketingFundingLedger_fundingEntryId_tenant_fkey";
ALTER TABLE "MarketingFundingLedger" VALIDATE CONSTRAINT "MarketingFundingLedger_adAccountId_tenant_fkey";
ALTER TABLE "MarketingPayment" VALIDATE CONSTRAINT "MarketingPayment_adAccountId_tenant_fkey";
ALTER TABLE "MarketingPayment" VALIDATE CONSTRAINT "MarketingPayment_sourceAccountId_tenant_fkey";
ALTER TABLE "MarketingPayment" VALIDATE CONSTRAINT "MarketingPayment_journalEntryId_tenant_fkey";
ALTER TABLE "MarketingProductAssignment" VALIDATE CONSTRAINT "MarketingProductAssignment_campaignId_tenant_fkey";
ALTER TABLE "MarketingProductAssignment" VALIDATE CONSTRAINT "MarketingProductAssignment_adSetId_tenant_fkey";
ALTER TABLE "MarketingProductAssignment" VALIDATE CONSTRAINT "MarketingProductAssignment_adId_tenant_fkey";
ALTER TABLE "OpeningBalance" VALIDATE CONSTRAINT "OpeningBalance_accountId_tenant_fkey";
ALTER TABLE "OpeningBalance" VALIDATE CONSTRAINT "OpeningBalance_periodId_tenant_fkey";
ALTER TABLE "Order" VALIDATE CONSTRAINT "Order_posSessionId_tenant_fkey";
ALTER TABLE "Order" VALIDATE CONSTRAINT "Order_showroomId_tenant_fkey";
ALTER TABLE "Order" VALIDATE CONSTRAINT "Order_storeId_tenant_fkey";
ALTER TABLE "Order" VALIDATE CONSTRAINT "Order_customerId_tenant_fkey";
ALTER TABLE "Order" VALIDATE CONSTRAINT "Order_assignedToId_tenant_fkey";
ALTER TABLE "Order" VALIDATE CONSTRAINT "Order_returnOfOrderId_tenant_fkey";
ALTER TABLE "Order" VALIDATE CONSTRAINT "Order_exchangeOfOrderId_tenant_fkey";
ALTER TABLE "Order" VALIDATE CONSTRAINT "Order_statusId_tenant_fkey";
ALTER TABLE "OrderItem" VALIDATE CONSTRAINT "OrderItem_orderId_tenant_fkey";
ALTER TABLE "OrderItem" VALIDATE CONSTRAINT "OrderItem_productId_tenant_fkey";
ALTER TABLE "OrderItem" VALIDATE CONSTRAINT "OrderItem_variantId_tenant_fkey";
ALTER TABLE "OrderItem" VALIDATE CONSTRAINT "OrderItem_comboId_tenant_fkey";
ALTER TABLE "OrderItem" VALIDATE CONSTRAINT "OrderItem_sourceWarehouseId_tenant_fkey";
ALTER TABLE "OrderItemComboComponent" VALIDATE CONSTRAINT "OrderItemComboComponent_orderItemId_tenant_fkey";
ALTER TABLE "OrderItemComboComponent" VALIDATE CONSTRAINT "OrderItemComboComponent_productId_tenant_fkey";
ALTER TABLE "OrderStockCycle" VALIDATE CONSTRAINT "OrderStockCycle_orderId_tenant_fkey";
ALTER TABLE "Payment" VALIDATE CONSTRAINT "Payment_accountId_tenant_fkey";
ALTER TABLE "Payment" VALIDATE CONSTRAINT "Payment_orderId_tenant_fkey";
ALTER TABLE "Payment" VALIDATE CONSTRAINT "Payment_sourceOrderId_tenant_fkey";
ALTER TABLE "Payment" VALIDATE CONSTRAINT "Payment_verifiedBy_tenant_fkey";
ALTER TABLE "Payment" VALIDATE CONSTRAINT "Payment_sourcePaymentId_tenant_fkey";
ALTER TABLE "PaymentGateway" VALIDATE CONSTRAINT "PaymentGateway_accountId_tenant_fkey";
ALTER TABLE "PayrollPayment" VALIDATE CONSTRAINT "PayrollPayment_payslipId_tenant_fkey";
ALTER TABLE "PayrollPayment" VALIDATE CONSTRAINT "PayrollPayment_accountId_tenant_fkey";
ALTER TABLE "Payslip" VALIDATE CONSTRAINT "Payslip_employeeId_tenant_fkey";
ALTER TABLE "PayslipItem" VALIDATE CONSTRAINT "PayslipItem_payslipId_tenant_fkey";
ALTER TABLE "PhysicalInventory" VALIDATE CONSTRAINT "PhysicalInventory_productId_tenant_fkey";
ALTER TABLE "PhysicalInventory" VALIDATE CONSTRAINT "PhysicalInventory_variantId_tenant_fkey";
ALTER TABLE "PhysicalInventory" VALIDATE CONSTRAINT "PhysicalInventory_warehouseId_tenant_fkey";
ALTER TABLE "PhysicalInventory" VALIDATE CONSTRAINT "PhysicalInventory_binLocationId_tenant_fkey";
ALTER TABLE "PhysicalInventoryLedger" VALIDATE CONSTRAINT "PhysicalInventoryLedger_productId_tenant_fkey";
ALTER TABLE "PhysicalInventoryLedger" VALIDATE CONSTRAINT "PhysicalInventoryLedger_variantId_tenant_fkey";
ALTER TABLE "PhysicalInventoryLedger" VALIDATE CONSTRAINT "PhysicalInventoryLedger_warehouseId_tenant_fkey";
ALTER TABLE "PhysicalReservation" VALIDATE CONSTRAINT "PhysicalReservation_productId_tenant_fkey";
ALTER TABLE "PhysicalReservation" VALIDATE CONSTRAINT "PhysicalReservation_warehouseId_tenant_fkey";
ALTER TABLE "PhysicalReservation" VALIDATE CONSTRAINT "PhysicalReservation_cycleId_tenant_fkey";
ALTER TABLE "PhysicalReservationAllocation" VALIDATE CONSTRAINT "PhysicalReservationAllocation_reservationId_tenant_fkey";
ALTER TABLE "PhysicalReservationAllocation" VALIDATE CONSTRAINT "PhysicalReservationAllocation_physicalInventoryId_tenant_fkey";
ALTER TABLE "PhysicalReservationAllocation" VALIDATE CONSTRAINT "PhysicalReservationAllocation_binLocationId_tenant_fkey";
ALTER TABLE "PosSession" VALIDATE CONSTRAINT "PosSession_showroomId_tenant_fkey";
ALTER TABLE "PosSession" VALIDATE CONSTRAINT "PosSession_cashierId_tenant_fkey";
ALTER TABLE "Product" VALIDATE CONSTRAINT "Product_brandId_tenant_fkey";
ALTER TABLE "Product" VALIDATE CONSTRAINT "Product_warehouseId_tenant_fkey";
ALTER TABLE "Product" VALIDATE CONSTRAINT "Product_defaultBinLocationId_tenant_fkey";
ALTER TABLE "Product" VALIDATE CONSTRAINT "Product_categoryId_tenant_fkey";
ALTER TABLE "Product" VALIDATE CONSTRAINT "Product_sizeChartId_tenant_fkey";
ALTER TABLE "ProductMarketingCost" VALIDATE CONSTRAINT "ProductMarketingCost_allocationId_tenant_fkey";
ALTER TABLE "ProductMarketingCost" VALIDATE CONSTRAINT "ProductMarketingCost_orderItemId_tenant_fkey";
ALTER TABLE "ProductPaymentOption" VALIDATE CONSTRAINT "ProductPaymentOption_productId_tenant_fkey";
ALTER TABLE "ProductPaymentOption" VALIDATE CONSTRAINT "ProductPaymentOption_comboId_tenant_fkey";
ALTER TABLE "ProductVariant" VALIDATE CONSTRAINT "ProductVariant_productId_tenant_fkey";
ALTER TABLE "ProductVariant" VALIDATE CONSTRAINT "ProductVariant_warehouseId_tenant_fkey";
ALTER TABLE "ProductVariant" VALIDATE CONSTRAINT "ProductVariant_binLocationId_tenant_fkey";
ALTER TABLE "Purchase" VALIDATE CONSTRAINT "Purchase_supplierId_tenant_fkey";
ALTER TABLE "PurchaseEvent" VALIDATE CONSTRAINT "PurchaseEvent_purchaseId_tenant_fkey";
ALTER TABLE "PurchaseItem" VALIDATE CONSTRAINT "PurchaseItem_purchaseId_tenant_fkey";
ALTER TABLE "PurchaseItem" VALIDATE CONSTRAINT "PurchaseItem_productId_tenant_fkey";
ALTER TABLE "PurchaseItem" VALIDATE CONSTRAINT "PurchaseItem_variantId_tenant_fkey";
ALTER TABLE "Rack" VALIDATE CONSTRAINT "Rack_zoneId_tenant_fkey";
ALTER TABLE "Referral" VALIDATE CONSTRAINT "Referral_referrerId_tenant_fkey";
ALTER TABLE "ReferralLead" VALIDATE CONSTRAINT "ReferralLead_referralId_tenant_fkey";
ALTER TABLE "ReferralLead" VALIDATE CONSTRAINT "ReferralLead_orderId_tenant_fkey";
ALTER TABLE "ReferralReward" VALIDATE CONSTRAINT "ReferralReward_referralId_tenant_fkey";
ALTER TABLE "Refund" VALIDATE CONSTRAINT "Refund_orderId_tenant_fkey";
ALTER TABLE "Refund" VALIDATE CONSTRAINT "Refund_exchangeOrderId_tenant_fkey";
ALTER TABLE "Refund" VALIDATE CONSTRAINT "Refund_sourcePaymentId_tenant_fkey";
ALTER TABLE "Refund" VALIDATE CONSTRAINT "Refund_processedBy_tenant_fkey";
ALTER TABLE "Return" VALIDATE CONSTRAINT "Return_orderId_tenant_fkey";
ALTER TABLE "Return" VALIDATE CONSTRAINT "Return_receivedById_tenant_fkey";
ALTER TABLE "SalaryStructure" VALIDATE CONSTRAINT "SalaryStructure_employeeId_tenant_fkey";
ALTER TABLE "Shelf" VALIDATE CONSTRAINT "Shelf_rackId_tenant_fkey";
ALTER TABLE "Shipment" VALIDATE CONSTRAINT "Shipment_orderId_tenant_fkey";
ALTER TABLE "StockTransfer" VALIDATE CONSTRAINT "StockTransfer_orderId_tenant_fkey";
ALTER TABLE "StockTransfer" VALIDATE CONSTRAINT "StockTransfer_sourceWarehouseId_tenant_fkey";
ALTER TABLE "StockTransfer" VALIDATE CONSTRAINT "StockTransfer_destWarehouseId_tenant_fkey";
ALTER TABLE "StockTransferItem" VALIDATE CONSTRAINT "StockTransferItem_transferId_tenant_fkey";
ALTER TABLE "StockTransferItem" VALIDATE CONSTRAINT "StockTransferItem_productId_tenant_fkey";
ALTER TABLE "StockTransferItem" VALIDATE CONSTRAINT "StockTransferItem_variantId_tenant_fkey";
ALTER TABLE "SupplierPayment" VALIDATE CONSTRAINT "SupplierPayment_accountId_tenant_fkey";
ALTER TABLE "SupplierPayment" VALIDATE CONSTRAINT "SupplierPayment_supplierId_tenant_fkey";
ALTER TABLE "SupplierPaymentInvoice" VALIDATE CONSTRAINT "SupplierPaymentInvoice_paymentId_tenant_fkey";
ALTER TABLE "Zone" VALIDATE CONSTRAINT "Zone_warehouseId_tenant_fkey";
