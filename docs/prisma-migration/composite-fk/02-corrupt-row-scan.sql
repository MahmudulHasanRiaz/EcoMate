-- EcoMate DEC-29 composite-FK prep (Packet 21 batch A). PREP ONLY: not a Prisma
-- migration, never auto-applied. Apply manually on staging first, in file order,
-- only after Boss go + DEC29 scan gate. See README.md in this folder.

-- STEP 2 (GATE): read-only corrupt cross-tenant scan, scoped to money/stock FKs
-- in this programme, generated from the CURRENT Prisma schema (the packet-5
-- DEC29-CORRUPT-ROW-SCAN.sql is stale: schema gained FKs since, e.g. Order.showroomId,
-- Payment.accountId). Run as owner/BYPASSRLS (RLS hides corrupt rows from app role).
-- GATE: every corrupt_rows must be 0 before step 3 VALIDATE. Non-zero = stop,
-- report rows, Boss decision on cleanup; never auto-delete money/stock rows.
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '120s';

SELECT 'Account.parentId->Account' AS relation, count(*) AS corrupt_rows
FROM "Account" c JOIN "Account" p ON p.id = c."parentId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'BankAccount.gatewayId->PaymentGateway' AS relation, count(*) AS corrupt_rows
FROM "BankAccount" c JOIN "PaymentGateway" p ON p.id = c."gatewayId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'BinLocation.warehouseId->Warehouse' AS relation, count(*) AS corrupt_rows
FROM "BinLocation" c JOIN "Warehouse" p ON p.id = c."warehouseId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'BinLocation.zoneId->Zone' AS relation, count(*) AS corrupt_rows
FROM "BinLocation" c JOIN "Zone" p ON p.id = c."zoneId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'BinLocation.rackId->Rack' AS relation, count(*) AS corrupt_rows
FROM "BinLocation" c JOIN "Rack" p ON p.id = c."rackId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'BinLocation.shelfId->Shelf' AS relation, count(*) AS corrupt_rows
FROM "BinLocation" c JOIN "Shelf" p ON p.id = c."shelfId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CodMismatchAlert.orderId->Order' AS relation, count(*) AS corrupt_rows
FROM "CodMismatchAlert" c JOIN "Order" p ON p.id = c."orderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Combo.categoryId->Category' AS relation, count(*) AS corrupt_rows
FROM "Combo" c JOIN "Category" p ON p.id = c."categoryId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Combo.warehouseId->Warehouse' AS relation, count(*) AS corrupt_rows
FROM "Combo" c JOIN "Warehouse" p ON p.id = c."warehouseId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'ComboComponentPhysicalReservation.componentId->OrderItemComboComponent' AS relation, count(*) AS corrupt_rows
FROM "ComboComponentPhysicalReservation" c JOIN "OrderItemComboComponent" p ON p.id = c."componentId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'ComboComponentPhysicalReservation.warehouseId->Warehouse' AS relation, count(*) AS corrupt_rows
FROM "ComboComponentPhysicalReservation" c JOIN "Warehouse" p ON p.id = c."warehouseId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'ComboComponentPhysicalReservation.cycleId->OrderStockCycle' AS relation, count(*) AS corrupt_rows
FROM "ComboComponentPhysicalReservation" c JOIN "OrderStockCycle" p ON p.id = c."cycleId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'ComboComponentPhysicalReservationAllocation.reservationId->ComboComponentPhysicalReservation' AS relation, count(*) AS corrupt_rows
FROM "ComboComponentPhysicalReservationAllocation" c JOIN "ComboComponentPhysicalReservation" p ON p.id = c."reservationId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'ComboComponentPhysicalReservationAllocation.physicalInventoryId->PhysicalInventory' AS relation, count(*) AS corrupt_rows
FROM "ComboComponentPhysicalReservationAllocation" c JOIN "PhysicalInventory" p ON p.id = c."physicalInventoryId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'ComboComponentPhysicalReservationAllocation.binLocationId->BinLocation' AS relation, count(*) AS corrupt_rows
FROM "ComboComponentPhysicalReservationAllocation" c JOIN "BinLocation" p ON p.id = c."binLocationId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'ComboItem.comboId->Combo' AS relation, count(*) AS corrupt_rows
FROM "ComboItem" c JOIN "Combo" p ON p.id = c."comboId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'ComboItem.productId->Product' AS relation, count(*) AS corrupt_rows
FROM "ComboItem" c JOIN "Product" p ON p.id = c."productId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'ComboItem.variantId->ProductVariant' AS relation, count(*) AS corrupt_rows
FROM "ComboItem" c JOIN "ProductVariant" p ON p.id = c."variantId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CommissionEarning.employeeId->Employee' AS relation, count(*) AS corrupt_rows
FROM "CommissionEarning" c JOIN "Employee" p ON p.id = c."employeeId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CommissionEarning.ruleId->CommissionRule' AS relation, count(*) AS corrupt_rows
FROM "CommissionEarning" c JOIN "CommissionRule" p ON p.id = c."ruleId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CommissionEarning.orderId->Order' AS relation, count(*) AS corrupt_rows
FROM "CommissionEarning" c JOIN "Order" p ON p.id = c."orderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CommissionLedgerV2.employeeId->Employee' AS relation, count(*) AS corrupt_rows
FROM "CommissionLedgerV2" c JOIN "Employee" p ON p.id = c."employeeId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CommissionLedgerV2.orderId->Order' AS relation, count(*) AS corrupt_rows
FROM "CommissionLedgerV2" c JOIN "Order" p ON p.id = c."orderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CommissionLedgerV2.ruleId->CommissionRuleV2' AS relation, count(*) AS corrupt_rows
FROM "CommissionLedgerV2" c JOIN "CommissionRuleV2" p ON p.id = c."ruleId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CommissionLedgerV2.transitionId->OrderStatusTransition' AS relation, count(*) AS corrupt_rows
FROM "CommissionLedgerV2" c JOIN "OrderStatusTransition" p ON p.id = c."transitionId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CommissionLedgerV2.actorEmployeeId->Employee' AS relation, count(*) AS corrupt_rows
FROM "CommissionLedgerV2" c JOIN "Employee" p ON p.id = c."actorEmployeeId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CommissionReversal.commissionEarningId->CommissionEarning' AS relation, count(*) AS corrupt_rows
FROM "CommissionReversal" c JOIN "CommissionEarning" p ON p.id = c."commissionEarningId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CommissionReversalV2.ledgerId->CommissionLedgerV2' AS relation, count(*) AS corrupt_rows
FROM "CommissionReversalV2" c JOIN "CommissionLedgerV2" p ON p.id = c."ledgerId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CommissionRule.employeeId->Employee' AS relation, count(*) AS corrupt_rows
FROM "CommissionRule" c JOIN "Employee" p ON p.id = c."employeeId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CommissionRule.triggerStatusId->OrderStatus' AS relation, count(*) AS corrupt_rows
FROM "CommissionRule" c JOIN "OrderStatus" p ON p.id = c."triggerStatusId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CommissionRuleV2.employeeId->Employee' AS relation, count(*) AS corrupt_rows
FROM "CommissionRuleV2" c JOIN "Employee" p ON p.id = c."employeeId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CommissionThresholdCounter.employeeId->Employee' AS relation, count(*) AS corrupt_rows
FROM "CommissionThresholdCounter" c JOIN "Employee" p ON p.id = c."employeeId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CostingLot.purchaseId->Purchase' AS relation, count(*) AS corrupt_rows
FROM "CostingLot" c JOIN "Purchase" p ON p.id = c."purchaseId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CostingLot.grnId->GoodsReceiptNote' AS relation, count(*) AS corrupt_rows
FROM "CostingLot" c JOIN "GoodsReceiptNote" p ON p.id = c."grnId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CostingLot.warehouseId->Warehouse' AS relation, count(*) AS corrupt_rows
FROM "CostingLot" c JOIN "Warehouse" p ON p.id = c."warehouseId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CostingLot.transferId->StockTransfer' AS relation, count(*) AS corrupt_rows
FROM "CostingLot" c JOIN "StockTransfer" p ON p.id = c."transferId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CostingLot.sourceConsumptionId->CostingLotConsumption' AS relation, count(*) AS corrupt_rows
FROM "CostingLot" c JOIN "CostingLotConsumption" p ON p.id = c."sourceConsumptionId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CostingLotConsumption.costingLotId->CostingLot' AS relation, count(*) AS corrupt_rows
FROM "CostingLotConsumption" c JOIN "CostingLot" p ON p.id = c."costingLotId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CostingLotConsumption.sourceLotId->CostingLot' AS relation, count(*) AS corrupt_rows
FROM "CostingLotConsumption" c JOIN "CostingLot" p ON p.id = c."sourceLotId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CostingLotConsumption.cycleId->OrderStockCycle' AS relation, count(*) AS corrupt_rows
FROM "CostingLotConsumption" c JOIN "OrderStockCycle" p ON p.id = c."cycleId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CostingLotRestoration.consumptionId->CostingLotConsumption' AS relation, count(*) AS corrupt_rows
FROM "CostingLotRestoration" c JOIN "CostingLotConsumption" p ON p.id = c."consumptionId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CostingLotRestoration.cycleId->OrderStockCycle' AS relation, count(*) AS corrupt_rows
FROM "CostingLotRestoration" c JOIN "OrderStockCycle" p ON p.id = c."cycleId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CouponUsage.couponId->Coupon' AS relation, count(*) AS corrupt_rows
FROM "CouponUsage" c JOIN "Coupon" p ON p.id = c."couponId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CouponUsage.orderId->Order' AS relation, count(*) AS corrupt_rows
FROM "CouponUsage" c JOIN "Order" p ON p.id = c."orderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CourierSettlementActivity.invoiceId->CourierSettlementInvoice' AS relation, count(*) AS corrupt_rows
FROM "CourierSettlementActivity" c JOIN "CourierSettlementInvoice" p ON p.id = c."invoiceId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CourierSettlementAdjustment.invoiceId->CourierSettlementInvoice' AS relation, count(*) AS corrupt_rows
FROM "CourierSettlementAdjustment" c JOIN "CourierSettlementInvoice" p ON p.id = c."invoiceId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CourierSettlementAdjustment.rowId->CourierSettlementRow' AS relation, count(*) AS corrupt_rows
FROM "CourierSettlementAdjustment" c JOIN "CourierSettlementRow" p ON p.id = c."rowId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CourierSettlementAdjustment.orderId->Order' AS relation, count(*) AS corrupt_rows
FROM "CourierSettlementAdjustment" c JOIN "Order" p ON p.id = c."orderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CourierSettlementException.invoiceId->CourierSettlementInvoice' AS relation, count(*) AS corrupt_rows
FROM "CourierSettlementException" c JOIN "CourierSettlementInvoice" p ON p.id = c."invoiceId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CourierSettlementException.rowId->CourierSettlementRow' AS relation, count(*) AS corrupt_rows
FROM "CourierSettlementException" c JOIN "CourierSettlementRow" p ON p.id = c."rowId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CourierSettlementException.orderId->Order' AS relation, count(*) AS corrupt_rows
FROM "CourierSettlementException" c JOIN "Order" p ON p.id = c."orderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CourierSettlementFinalizationSnapshot.invoiceId->CourierSettlementInvoice' AS relation, count(*) AS corrupt_rows
FROM "CourierSettlementFinalizationSnapshot" c JOIN "CourierSettlementInvoice" p ON p.id = c."invoiceId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CourierSettlementFinanceRuleVersion.ruleId->CourierSettlementFinanceRule' AS relation, count(*) AS corrupt_rows
FROM "CourierSettlementFinanceRuleVersion" c JOIN "CourierSettlementFinanceRule" p ON p.id = c."ruleId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CourierSettlementInvoice.credentialSetId->CourierCredentialSet' AS relation, count(*) AS corrupt_rows
FROM "CourierSettlementInvoice" c JOIN "CourierCredentialSet" p ON p.id = c."credentialSetId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CourierSettlementInvoice.journalEntryId->JournalEntry' AS relation, count(*) AS corrupt_rows
FROM "CourierSettlementInvoice" c JOIN "JournalEntry" p ON p.id = c."journalEntryId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CourierSettlementInvoice.revisionOfId->CourierSettlementInvoice' AS relation, count(*) AS corrupt_rows
FROM "CourierSettlementInvoice" c JOIN "CourierSettlementInvoice" p ON p.id = c."revisionOfId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CourierSettlementRow.credentialSetId->CourierCredentialSet' AS relation, count(*) AS corrupt_rows
FROM "CourierSettlementRow" c JOIN "CourierCredentialSet" p ON p.id = c."credentialSetId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CourierSettlementRow.invoiceId->CourierSettlementInvoice' AS relation, count(*) AS corrupt_rows
FROM "CourierSettlementRow" c JOIN "CourierSettlementInvoice" p ON p.id = c."invoiceId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CourierSettlementRow.orderId->Order' AS relation, count(*) AS corrupt_rows
FROM "CourierSettlementRow" c JOIN "Order" p ON p.id = c."orderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CustomerCreditEntry.customerId->CustomerProfile' AS relation, count(*) AS corrupt_rows
FROM "CustomerCreditEntry" c JOIN "CustomerProfile" p ON p.id = c."customerId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CustomerCreditEntry.orderId->Order' AS relation, count(*) AS corrupt_rows
FROM "CustomerCreditEntry" c JOIN "Order" p ON p.id = c."orderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'CustomerCreditEntry.paymentId->Payment' AS relation, count(*) AS corrupt_rows
FROM "CustomerCreditEntry" c JOIN "Payment" p ON p.id = c."paymentId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'DiscountApplication.discountId->Discount' AS relation, count(*) AS corrupt_rows
FROM "DiscountApplication" c JOIN "Discount" p ON p.id = c."discountId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'DiscountApplication.orderId->Order' AS relation, count(*) AS corrupt_rows
FROM "DiscountApplication" c JOIN "Order" p ON p.id = c."orderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Dispatch.credentialSetId->CourierCredentialSet' AS relation, count(*) AS corrupt_rows
FROM "Dispatch" c JOIN "CourierCredentialSet" p ON p.id = c."credentialSetId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Dispatch.orderId->Order' AS relation, count(*) AS corrupt_rows
FROM "Dispatch" c JOIN "Order" p ON p.id = c."orderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Employee.departmentId->Department' AS relation, count(*) AS corrupt_rows
FROM "Employee" c JOIN "Department" p ON p.id = c."departmentId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Employee.designationId->Designation' AS relation, count(*) AS corrupt_rows
FROM "Employee" c JOIN "Designation" p ON p.id = c."designationId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Employee.accessPresetId->AccessPreset' AS relation, count(*) AS corrupt_rows
FROM "Employee" c JOIN "AccessPreset" p ON p.id = c."accessPresetId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Employee.reportingToId->Employee' AS relation, count(*) AS corrupt_rows
FROM "Employee" c JOIN "Employee" p ON p.id = c."reportingToId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'EmployeeDeduction.employeeId->Employee' AS relation, count(*) AS corrupt_rows
FROM "EmployeeDeduction" c JOIN "Employee" p ON p.id = c."employeeId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'EmployeeEarning.employeeId->Employee' AS relation, count(*) AS corrupt_rows
FROM "EmployeeEarning" c JOIN "Employee" p ON p.id = c."employeeId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Expense.categoryId->ExpenseCategory' AS relation, count(*) AS corrupt_rows
FROM "Expense" c JOIN "expense_categories" p ON p.id = c."categoryId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Expense.paymentAccountId->Account' AS relation, count(*) AS corrupt_rows
FROM "Expense" c JOIN "Account" p ON p.id = c."paymentAccountId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Expense.journalEntryId->JournalEntry' AS relation, count(*) AS corrupt_rows
FROM "Expense" c JOIN "JournalEntry" p ON p.id = c."journalEntryId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'ExpenseCategory.accountId->Account' AS relation, count(*) AS corrupt_rows
FROM "expense_categories" c JOIN "Account" p ON p.id = c."accountId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'GoodsReceiptNote.purchaseId->Purchase' AS relation, count(*) AS corrupt_rows
FROM "GoodsReceiptNote" c JOIN "Purchase" p ON p.id = c."purchaseId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'GoodsReceiptNote.warehouseId->Warehouse' AS relation, count(*) AS corrupt_rows
FROM "GoodsReceiptNote" c JOIN "Warehouse" p ON p.id = c."warehouseId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'GoodsReceiptNoteItem.grnId->GoodsReceiptNote' AS relation, count(*) AS corrupt_rows
FROM "GoodsReceiptNoteItem" c JOIN "GoodsReceiptNote" p ON p.id = c."grnId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'JournalEntry.periodId->FinancialPeriod' AS relation, count(*) AS corrupt_rows
FROM "JournalEntry" c JOIN "FinancialPeriod" p ON p.id = c."periodId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'JournalEntryLine.entryId->JournalEntry' AS relation, count(*) AS corrupt_rows
FROM "JournalEntryLine" c JOIN "JournalEntry" p ON p.id = c."entryId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'JournalEntryLine.accountId->Account' AS relation, count(*) AS corrupt_rows
FROM "JournalEntryLine" c JOIN "Account" p ON p.id = c."accountId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingAdInsight.adId->MarketingAd' AS relation, count(*) AS corrupt_rows
FROM "MarketingAdInsight" c JOIN "MarketingAd" p ON p.id = c."adId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingAdSet.campaignId->MarketingCampaign' AS relation, count(*) AS corrupt_rows
FROM "MarketingAdSet" c JOIN "MarketingCampaign" p ON p.id = c."campaignId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingAdSetInsight.adSetId->MarketingAdSet' AS relation, count(*) AS corrupt_rows
FROM "MarketingAdSetInsight" c JOIN "MarketingAdSet" p ON p.id = c."adSetId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingCampaign.adAccountId->AdAccount' AS relation, count(*) AS corrupt_rows
FROM "MarketingCampaign" c JOIN "AdAccount" p ON p.id = c."adAccountId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingCampaignInsight.campaignId->MarketingCampaign' AS relation, count(*) AS corrupt_rows
FROM "MarketingCampaignInsight" c JOIN "MarketingCampaign" p ON p.id = c."campaignId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingConsumption.ledgerId->MarketingFundingLedger' AS relation, count(*) AS corrupt_rows
FROM "MarketingConsumption" c JOIN "MarketingFundingLedger" p ON p.id = c."ledgerId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingConsumption.campaignId->MarketingCampaign' AS relation, count(*) AS corrupt_rows
FROM "MarketingConsumption" c JOIN "MarketingCampaign" p ON p.id = c."campaignId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingCostAllocation.orderId->Order' AS relation, count(*) AS corrupt_rows
FROM "MarketingCostAllocation" c JOIN "Order" p ON p.id = c."orderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingCostAllocation.attributionId->OrderAttribution' AS relation, count(*) AS corrupt_rows
FROM "MarketingCostAllocation" c JOIN "OrderAttribution" p ON p.id = c."attributionId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingCostAllocation.campaignId->MarketingCampaign' AS relation, count(*) AS corrupt_rows
FROM "MarketingCostAllocation" c JOIN "MarketingCampaign" p ON p.id = c."campaignId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingDailySummary.adAccountId->AdAccount' AS relation, count(*) AS corrupt_rows
FROM "MarketingDailySummary" c JOIN "AdAccount" p ON p.id = c."adAccountId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingFundingEntry.adAccountId->AdAccount' AS relation, count(*) AS corrupt_rows
FROM "MarketingFundingEntry" c JOIN "AdAccount" p ON p.id = c."adAccountId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingFundingEntry.paymentId->MarketingPayment' AS relation, count(*) AS corrupt_rows
FROM "MarketingFundingEntry" c JOIN "MarketingPayment" p ON p.id = c."paymentId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingFundingEntry.journalEntryId->JournalEntry' AS relation, count(*) AS corrupt_rows
FROM "MarketingFundingEntry" c JOIN "JournalEntry" p ON p.id = c."journalEntryId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingFundingLedger.fundingEntryId->MarketingFundingEntry' AS relation, count(*) AS corrupt_rows
FROM "MarketingFundingLedger" c JOIN "MarketingFundingEntry" p ON p.id = c."fundingEntryId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingFundingLedger.adAccountId->AdAccount' AS relation, count(*) AS corrupt_rows
FROM "MarketingFundingLedger" c JOIN "AdAccount" p ON p.id = c."adAccountId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingPayment.adAccountId->AdAccount' AS relation, count(*) AS corrupt_rows
FROM "MarketingPayment" c JOIN "AdAccount" p ON p.id = c."adAccountId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingPayment.sourceAccountId->Account' AS relation, count(*) AS corrupt_rows
FROM "MarketingPayment" c JOIN "Account" p ON p.id = c."sourceAccountId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingPayment.journalEntryId->JournalEntry' AS relation, count(*) AS corrupt_rows
FROM "MarketingPayment" c JOIN "JournalEntry" p ON p.id = c."journalEntryId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingProductAssignment.campaignId->MarketingCampaign' AS relation, count(*) AS corrupt_rows
FROM "MarketingProductAssignment" c JOIN "MarketingCampaign" p ON p.id = c."campaignId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingProductAssignment.adSetId->MarketingAdSet' AS relation, count(*) AS corrupt_rows
FROM "MarketingProductAssignment" c JOIN "MarketingAdSet" p ON p.id = c."adSetId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'MarketingProductAssignment.adId->MarketingAd' AS relation, count(*) AS corrupt_rows
FROM "MarketingProductAssignment" c JOIN "MarketingAd" p ON p.id = c."adId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'OpeningBalance.accountId->Account' AS relation, count(*) AS corrupt_rows
FROM "OpeningBalance" c JOIN "Account" p ON p.id = c."accountId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'OpeningBalance.periodId->FinancialPeriod' AS relation, count(*) AS corrupt_rows
FROM "OpeningBalance" c JOIN "FinancialPeriod" p ON p.id = c."periodId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Order.posSessionId->PosSession' AS relation, count(*) AS corrupt_rows
FROM "Order" c JOIN "PosSession" p ON p.id = c."posSessionId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Order.showroomId->Warehouse' AS relation, count(*) AS corrupt_rows
FROM "Order" c JOIN "Warehouse" p ON p.id = c."showroomId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Order.storeId->Store' AS relation, count(*) AS corrupt_rows
FROM "Order" c JOIN "Store" p ON p.id = c."storeId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Order.customerId->CustomerProfile' AS relation, count(*) AS corrupt_rows
FROM "Order" c JOIN "CustomerProfile" p ON p.id = c."customerId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Order.assignedToId->UserProfile' AS relation, count(*) AS corrupt_rows
FROM "Order" c JOIN "User" p ON p.id = c."assignedToId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Order.returnOfOrderId->Order' AS relation, count(*) AS corrupt_rows
FROM "Order" c JOIN "Order" p ON p.id = c."returnOfOrderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Order.exchangeOfOrderId->Order' AS relation, count(*) AS corrupt_rows
FROM "Order" c JOIN "Order" p ON p.id = c."exchangeOfOrderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Order.statusId->OrderStatus' AS relation, count(*) AS corrupt_rows
FROM "Order" c JOIN "OrderStatus" p ON p.id = c."statusId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'OrderItem.orderId->Order' AS relation, count(*) AS corrupt_rows
FROM "OrderItem" c JOIN "Order" p ON p.id = c."orderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'OrderItem.productId->Product' AS relation, count(*) AS corrupt_rows
FROM "OrderItem" c JOIN "Product" p ON p.id = c."productId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'OrderItem.variantId->ProductVariant' AS relation, count(*) AS corrupt_rows
FROM "OrderItem" c JOIN "ProductVariant" p ON p.id = c."variantId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'OrderItem.comboId->Combo' AS relation, count(*) AS corrupt_rows
FROM "OrderItem" c JOIN "Combo" p ON p.id = c."comboId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'OrderItem.sourceWarehouseId->Warehouse' AS relation, count(*) AS corrupt_rows
FROM "OrderItem" c JOIN "Warehouse" p ON p.id = c."sourceWarehouseId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'OrderItemComboComponent.orderItemId->OrderItem' AS relation, count(*) AS corrupt_rows
FROM "OrderItemComboComponent" c JOIN "OrderItem" p ON p.id = c."orderItemId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'OrderItemComboComponent.productId->Product' AS relation, count(*) AS corrupt_rows
FROM "OrderItemComboComponent" c JOIN "Product" p ON p.id = c."productId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'OrderStockCycle.orderId->Order' AS relation, count(*) AS corrupt_rows
FROM "OrderStockCycle" c JOIN "Order" p ON p.id = c."orderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Payment.accountId->Account' AS relation, count(*) AS corrupt_rows
FROM "Payment" c JOIN "Account" p ON p.id = c."accountId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Payment.orderId->Order' AS relation, count(*) AS corrupt_rows
FROM "Payment" c JOIN "Order" p ON p.id = c."orderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Payment.sourceOrderId->Order' AS relation, count(*) AS corrupt_rows
FROM "Payment" c JOIN "Order" p ON p.id = c."sourceOrderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Payment.verifiedBy->UserProfile' AS relation, count(*) AS corrupt_rows
FROM "Payment" c JOIN "User" p ON p.id = c."verifiedBy"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Payment.sourcePaymentId->Payment' AS relation, count(*) AS corrupt_rows
FROM "Payment" c JOIN "Payment" p ON p.id = c."sourcePaymentId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PaymentGateway.accountId->Account' AS relation, count(*) AS corrupt_rows
FROM "PaymentGateway" c JOIN "Account" p ON p.id = c."accountId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PayrollPayment.payslipId->Payslip' AS relation, count(*) AS corrupt_rows
FROM "PayrollPayment" c JOIN "Payslip" p ON p.id = c."payslipId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PayrollPayment.accountId->Account' AS relation, count(*) AS corrupt_rows
FROM "PayrollPayment" c JOIN "Account" p ON p.id = c."accountId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Payslip.employeeId->Employee' AS relation, count(*) AS corrupt_rows
FROM "Payslip" c JOIN "Employee" p ON p.id = c."employeeId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PayslipItem.payslipId->Payslip' AS relation, count(*) AS corrupt_rows
FROM "PayslipItem" c JOIN "Payslip" p ON p.id = c."payslipId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PhysicalInventory.productId->Product' AS relation, count(*) AS corrupt_rows
FROM "PhysicalInventory" c JOIN "Product" p ON p.id = c."productId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PhysicalInventory.variantId->ProductVariant' AS relation, count(*) AS corrupt_rows
FROM "PhysicalInventory" c JOIN "ProductVariant" p ON p.id = c."variantId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PhysicalInventory.warehouseId->Warehouse' AS relation, count(*) AS corrupt_rows
FROM "PhysicalInventory" c JOIN "Warehouse" p ON p.id = c."warehouseId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PhysicalInventory.binLocationId->BinLocation' AS relation, count(*) AS corrupt_rows
FROM "PhysicalInventory" c JOIN "BinLocation" p ON p.id = c."binLocationId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PhysicalInventoryLedger.productId->Product' AS relation, count(*) AS corrupt_rows
FROM "PhysicalInventoryLedger" c JOIN "Product" p ON p.id = c."productId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PhysicalInventoryLedger.variantId->ProductVariant' AS relation, count(*) AS corrupt_rows
FROM "PhysicalInventoryLedger" c JOIN "ProductVariant" p ON p.id = c."variantId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PhysicalInventoryLedger.warehouseId->Warehouse' AS relation, count(*) AS corrupt_rows
FROM "PhysicalInventoryLedger" c JOIN "Warehouse" p ON p.id = c."warehouseId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PhysicalReservation.productId->Product' AS relation, count(*) AS corrupt_rows
FROM "PhysicalReservation" c JOIN "Product" p ON p.id = c."productId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PhysicalReservation.warehouseId->Warehouse' AS relation, count(*) AS corrupt_rows
FROM "PhysicalReservation" c JOIN "Warehouse" p ON p.id = c."warehouseId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PhysicalReservation.cycleId->OrderStockCycle' AS relation, count(*) AS corrupt_rows
FROM "PhysicalReservation" c JOIN "OrderStockCycle" p ON p.id = c."cycleId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PhysicalReservationAllocation.reservationId->PhysicalReservation' AS relation, count(*) AS corrupt_rows
FROM "PhysicalReservationAllocation" c JOIN "PhysicalReservation" p ON p.id = c."reservationId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PhysicalReservationAllocation.physicalInventoryId->PhysicalInventory' AS relation, count(*) AS corrupt_rows
FROM "PhysicalReservationAllocation" c JOIN "PhysicalInventory" p ON p.id = c."physicalInventoryId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PhysicalReservationAllocation.binLocationId->BinLocation' AS relation, count(*) AS corrupt_rows
FROM "PhysicalReservationAllocation" c JOIN "BinLocation" p ON p.id = c."binLocationId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PosSession.showroomId->Warehouse' AS relation, count(*) AS corrupt_rows
FROM "PosSession" c JOIN "Warehouse" p ON p.id = c."showroomId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PosSession.cashierId->UserProfile' AS relation, count(*) AS corrupt_rows
FROM "PosSession" c JOIN "User" p ON p.id = c."cashierId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Product.brandId->Brand' AS relation, count(*) AS corrupt_rows
FROM "Product" c JOIN "Brand" p ON p.id = c."brandId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Product.warehouseId->Warehouse' AS relation, count(*) AS corrupt_rows
FROM "Product" c JOIN "Warehouse" p ON p.id = c."warehouseId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Product.defaultBinLocationId->BinLocation' AS relation, count(*) AS corrupt_rows
FROM "Product" c JOIN "BinLocation" p ON p.id = c."defaultBinLocationId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Product.categoryId->Category' AS relation, count(*) AS corrupt_rows
FROM "Product" c JOIN "Category" p ON p.id = c."categoryId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Product.sizeChartId->SizeChart' AS relation, count(*) AS corrupt_rows
FROM "Product" c JOIN "SizeChart" p ON p.id = c."sizeChartId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'ProductMarketingCost.allocationId->MarketingCostAllocation' AS relation, count(*) AS corrupt_rows
FROM "ProductMarketingCost" c JOIN "MarketingCostAllocation" p ON p.id = c."allocationId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'ProductMarketingCost.orderItemId->OrderItem' AS relation, count(*) AS corrupt_rows
FROM "ProductMarketingCost" c JOIN "OrderItem" p ON p.id = c."orderItemId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'ProductPaymentOption.productId->Product' AS relation, count(*) AS corrupt_rows
FROM "ProductPaymentOption" c JOIN "Product" p ON p.id = c."productId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'ProductPaymentOption.comboId->Combo' AS relation, count(*) AS corrupt_rows
FROM "ProductPaymentOption" c JOIN "Combo" p ON p.id = c."comboId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'ProductVariant.productId->Product' AS relation, count(*) AS corrupt_rows
FROM "ProductVariant" c JOIN "Product" p ON p.id = c."productId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'ProductVariant.warehouseId->Warehouse' AS relation, count(*) AS corrupt_rows
FROM "ProductVariant" c JOIN "Warehouse" p ON p.id = c."warehouseId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'ProductVariant.binLocationId->BinLocation' AS relation, count(*) AS corrupt_rows
FROM "ProductVariant" c JOIN "BinLocation" p ON p.id = c."binLocationId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Purchase.supplierId->Supplier' AS relation, count(*) AS corrupt_rows
FROM "Purchase" c JOIN "Supplier" p ON p.id = c."supplierId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PurchaseEvent.purchaseId->Purchase' AS relation, count(*) AS corrupt_rows
FROM "PurchaseEvent" c JOIN "Purchase" p ON p.id = c."purchaseId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PurchaseItem.purchaseId->Purchase' AS relation, count(*) AS corrupt_rows
FROM "PurchaseItem" c JOIN "Purchase" p ON p.id = c."purchaseId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PurchaseItem.productId->Product' AS relation, count(*) AS corrupt_rows
FROM "PurchaseItem" c JOIN "Product" p ON p.id = c."productId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'PurchaseItem.variantId->ProductVariant' AS relation, count(*) AS corrupt_rows
FROM "PurchaseItem" c JOIN "ProductVariant" p ON p.id = c."variantId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Rack.zoneId->Zone' AS relation, count(*) AS corrupt_rows
FROM "Rack" c JOIN "Zone" p ON p.id = c."zoneId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Referral.referrerId->UserProfile' AS relation, count(*) AS corrupt_rows
FROM "Referral" c JOIN "User" p ON p.id = c."referrerId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'ReferralLead.referralId->Referral' AS relation, count(*) AS corrupt_rows
FROM "ReferralLead" c JOIN "Referral" p ON p.id = c."referralId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'ReferralLead.orderId->Order' AS relation, count(*) AS corrupt_rows
FROM "ReferralLead" c JOIN "Order" p ON p.id = c."orderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'ReferralReward.referralId->Referral' AS relation, count(*) AS corrupt_rows
FROM "ReferralReward" c JOIN "Referral" p ON p.id = c."referralId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Refund.orderId->Order' AS relation, count(*) AS corrupt_rows
FROM "Refund" c JOIN "Order" p ON p.id = c."orderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Refund.exchangeOrderId->Order' AS relation, count(*) AS corrupt_rows
FROM "Refund" c JOIN "Order" p ON p.id = c."exchangeOrderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Refund.sourcePaymentId->Payment' AS relation, count(*) AS corrupt_rows
FROM "Refund" c JOIN "Payment" p ON p.id = c."sourcePaymentId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Refund.processedBy->UserProfile' AS relation, count(*) AS corrupt_rows
FROM "Refund" c JOIN "User" p ON p.id = c."processedBy"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Return.orderId->Order' AS relation, count(*) AS corrupt_rows
FROM "Return" c JOIN "Order" p ON p.id = c."orderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Return.receivedById->UserProfile' AS relation, count(*) AS corrupt_rows
FROM "Return" c JOIN "User" p ON p.id = c."receivedById"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'SalaryStructure.employeeId->Employee' AS relation, count(*) AS corrupt_rows
FROM "SalaryStructure" c JOIN "Employee" p ON p.id = c."employeeId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Shelf.rackId->Rack' AS relation, count(*) AS corrupt_rows
FROM "Shelf" c JOIN "Rack" p ON p.id = c."rackId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Shipment.orderId->Order' AS relation, count(*) AS corrupt_rows
FROM "Shipment" c JOIN "Order" p ON p.id = c."orderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'StockTransfer.orderId->Order' AS relation, count(*) AS corrupt_rows
FROM "StockTransfer" c JOIN "Order" p ON p.id = c."orderId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'StockTransfer.sourceWarehouseId->Warehouse' AS relation, count(*) AS corrupt_rows
FROM "StockTransfer" c JOIN "Warehouse" p ON p.id = c."sourceWarehouseId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'StockTransfer.destWarehouseId->Warehouse' AS relation, count(*) AS corrupt_rows
FROM "StockTransfer" c JOIN "Warehouse" p ON p.id = c."destWarehouseId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'StockTransferItem.transferId->StockTransfer' AS relation, count(*) AS corrupt_rows
FROM "StockTransferItem" c JOIN "StockTransfer" p ON p.id = c."transferId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'StockTransferItem.productId->Product' AS relation, count(*) AS corrupt_rows
FROM "StockTransferItem" c JOIN "Product" p ON p.id = c."productId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'StockTransferItem.variantId->ProductVariant' AS relation, count(*) AS corrupt_rows
FROM "StockTransferItem" c JOIN "ProductVariant" p ON p.id = c."variantId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'SupplierPayment.accountId->Account' AS relation, count(*) AS corrupt_rows
FROM "SupplierPayment" c JOIN "Account" p ON p.id = c."accountId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'SupplierPayment.supplierId->Supplier' AS relation, count(*) AS corrupt_rows
FROM "SupplierPayment" c JOIN "Supplier" p ON p.id = c."supplierId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'SupplierPaymentInvoice.paymentId->SupplierPayment' AS relation, count(*) AS corrupt_rows
FROM "SupplierPaymentInvoice" c JOIN "SupplierPayment" p ON p.id = c."paymentId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
UNION ALL
SELECT 'Zone.warehouseId->Warehouse' AS relation, count(*) AS corrupt_rows
FROM "Zone" c JOIN "Warehouse" p ON p.id = c."warehouseId"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id;
COMMIT;
