-- EcoMate DEC-29 composite-FK prep (Packet 21 batch A). PREP ONLY: not a Prisma
-- migration, never auto-applied. Apply manually on staging first, in file order,
-- only after Boss go + DEC29 scan gate. See README.md in this folder.

-- STEP 1: unique(tenant_id, id) on every FK parent. CONCURRENTLY = no write lock,
-- but cannot run inside a transaction: run with psql autocommit (psql -f), NOT
-- BEGIN...COMMIT, NOT prisma migrate. IF NOT EXISTS makes re-run a no-op;
-- a failed CONCURRENTLY build leaves an INVALID index: check 04-verify.sql,
-- DROP INDEX CONCURRENTLY the invalid one, then re-run this file.

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "AccessPreset_tenant_id_id_key" ON "AccessPreset" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Account_tenant_id_id_key" ON "Account" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "AdAccount_tenant_id_id_key" ON "AdAccount" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "BinLocation_tenant_id_id_key" ON "BinLocation" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Brand_tenant_id_id_key" ON "Brand" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Category_tenant_id_id_key" ON "Category" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Combo_tenant_id_id_key" ON "Combo" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "ComboComponentPhysicalReservation_tenant_id_id_key" ON "ComboComponentPhysicalReservation" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "CommissionEarning_tenant_id_id_key" ON "CommissionEarning" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "CommissionLedgerV2_tenant_id_id_key" ON "CommissionLedgerV2" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "CommissionRule_tenant_id_id_key" ON "CommissionRule" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "CommissionRuleV2_tenant_id_id_key" ON "CommissionRuleV2" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "CostingLot_tenant_id_id_key" ON "CostingLot" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "CostingLotConsumption_tenant_id_id_key" ON "CostingLotConsumption" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Coupon_tenant_id_id_key" ON "Coupon" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "CourierCredentialSet_tenant_id_id_key" ON "CourierCredentialSet" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "CourierSettlementFinanceRule_tenant_id_id_key" ON "CourierSettlementFinanceRule" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "CourierSettlementInvoice_tenant_id_id_key" ON "CourierSettlementInvoice" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "CourierSettlementRow_tenant_id_id_key" ON "CourierSettlementRow" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "CustomerProfile_tenant_id_id_key" ON "CustomerProfile" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Department_tenant_id_id_key" ON "Department" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Designation_tenant_id_id_key" ON "Designation" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Discount_tenant_id_id_key" ON "Discount" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Employee_tenant_id_id_key" ON "Employee" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "expense_categories_tenant_id_id_key" ON "expense_categories" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "FinancialPeriod_tenant_id_id_key" ON "FinancialPeriod" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "GoodsReceiptNote_tenant_id_id_key" ON "GoodsReceiptNote" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "JournalEntry_tenant_id_id_key" ON "JournalEntry" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "MarketingAd_tenant_id_id_key" ON "MarketingAd" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "MarketingAdSet_tenant_id_id_key" ON "MarketingAdSet" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "MarketingCampaign_tenant_id_id_key" ON "MarketingCampaign" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "MarketingCostAllocation_tenant_id_id_key" ON "MarketingCostAllocation" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "MarketingFundingEntry_tenant_id_id_key" ON "MarketingFundingEntry" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "MarketingFundingLedger_tenant_id_id_key" ON "MarketingFundingLedger" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "MarketingPayment_tenant_id_id_key" ON "MarketingPayment" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Order_tenant_id_id_key" ON "Order" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "OrderAttribution_tenant_id_id_key" ON "OrderAttribution" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "OrderItem_tenant_id_id_key" ON "OrderItem" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "OrderItemComboComponent_tenant_id_id_key" ON "OrderItemComboComponent" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "OrderStatus_tenant_id_id_key" ON "OrderStatus" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "OrderStatusTransition_tenant_id_id_key" ON "OrderStatusTransition" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "OrderStockCycle_tenant_id_id_key" ON "OrderStockCycle" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Payment_tenant_id_id_key" ON "Payment" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "PaymentGateway_tenant_id_id_key" ON "PaymentGateway" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Payslip_tenant_id_id_key" ON "Payslip" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "PhysicalInventory_tenant_id_id_key" ON "PhysicalInventory" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "PhysicalReservation_tenant_id_id_key" ON "PhysicalReservation" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "PosSession_tenant_id_id_key" ON "PosSession" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Product_tenant_id_id_key" ON "Product" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "ProductVariant_tenant_id_id_key" ON "ProductVariant" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Purchase_tenant_id_id_key" ON "Purchase" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Rack_tenant_id_id_key" ON "Rack" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Referral_tenant_id_id_key" ON "Referral" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Shelf_tenant_id_id_key" ON "Shelf" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "SizeChart_tenant_id_id_key" ON "SizeChart" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "StockTransfer_tenant_id_id_key" ON "StockTransfer" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Store_tenant_id_id_key" ON "Store" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Supplier_tenant_id_id_key" ON "Supplier" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "SupplierPayment_tenant_id_id_key" ON "SupplierPayment" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "User_tenant_id_id_key" ON "User" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Warehouse_tenant_id_id_key" ON "Warehouse" (tenant_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Zone_tenant_id_id_key" ON "Zone" (tenant_id, id);
