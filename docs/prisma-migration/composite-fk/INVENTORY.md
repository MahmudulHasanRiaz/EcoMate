# Composite-FK inventory — money/stock (DEC-29, Packet 21A)

Generated from `apps/backend/prisma/schema.prisma` at branch head `72cada49`
(242 models). Regenerate with `generate.py` in this folder; do not hand-edit counts.

Scope rule (child table in programme if any): has a `Decimal` field (money-bearing),
or is in the explicit stock list, or explicit money-without-Decimal list in
`generate.py`. Result: **100 child tables, 188 composite FKs,
62 parent tables needing unique(tenant_id,id)**.
On-delete mix mirrored from existing FKs: {'SetNull': 77, 'Cascade': 55, 'Restrict': 56}.
Schema-derived onDelete (explicit, else SetNull-if-optional / Restrict-if-required)
was cross-checked against `prisma/migrations/*`: 0 mismatches where found.
Existing state: 0 unique(tenantId,id) in schema; 3 composite FKs already exist
(PaymentOption, below).

## Already composite (no DDL here)

- `Order` (tenantId, paymentOptionType) -> `PaymentOption` (tenantId, type)
- `PaymentGateway` (tenantId, paymentOptionType) -> `PaymentOption` (tenantId, type)
- `ProductPaymentOption` (tenantId, paymentOptionType) -> `PaymentOption` (tenantId, type)

## Excluded relations (cannot composite)

- `Order.sourceSlug` -> `SourcePlatform`: non-id reference (global lookup, no tenant_id)

## Child tables in scope

| Model | Table | Reason | FKs |
|---|---|---|---|
| Account | Account | money | 1 |
| AnalyticsDailyRollup | AnalyticsDailyRollup | Decimal(20) | 0 |
| BankAccount | BankAccount | money | 1 |
| BinLocation | BinLocation | stock | 4 |
| CodMismatchAlert | CodMismatchAlert | Decimal(2) | 1 |
| Combo | Combo | Decimal(2) | 2 |
| ComboComponentPhysicalReservation | ComboComponentPhysicalReservation | stock | 3 |
| ComboComponentPhysicalReservationAllocation | ComboComponentPhysicalReservationAllocation | stock | 3 |
| ComboItem | ComboItem | Decimal(1) | 3 |
| CommissionEarning | CommissionEarning | Decimal(1) | 3 |
| CommissionLedgerV2 | CommissionLedgerV2 | Decimal(3) | 5 |
| CommissionReversal | CommissionReversal | Decimal(2) | 1 |
| CommissionReversalV2 | CommissionReversalV2 | Decimal(2) | 1 |
| CommissionRule | CommissionRule | Decimal(3) | 2 |
| CommissionRuleV2 | CommissionRuleV2 | Decimal(3) | 1 |
| CommissionThresholdCounter | CommissionThresholdCounter | money | 1 |
| CostingLot | CostingLot | Decimal(2) | 5 |
| CostingLotConsumption | CostingLotConsumption | Decimal(1) | 3 |
| CostingLotRestoration | CostingLotRestoration | Decimal(1) | 2 |
| Coupon | Coupon | Decimal(3) | 0 |
| CouponUsage | CouponUsage | Decimal(1) | 2 |
| CourierSettlementActivity | CourierSettlementActivity | money | 1 |
| CourierSettlementAdjustment | CourierSettlementAdjustment | Decimal(1) | 3 |
| CourierSettlementColumnAlias | CourierSettlementColumnAlias | Decimal(1) | 0 |
| CourierSettlementException | CourierSettlementException | money | 3 |
| CourierSettlementFinalizationSnapshot | CourierSettlementFinalizationSnapshot | money | 1 |
| CourierSettlementFinanceRule | CourierSettlementFinanceRule | Decimal(2) | 0 |
| CourierSettlementFinanceRuleVersion | CourierSettlementFinanceRuleVersion | money | 1 |
| CourierSettlementInvoice | CourierSettlementInvoice | money | 3 |
| CourierSettlementRow | CourierSettlementRow | Decimal(8) | 3 |
| CustomerCreditEntry | CustomerCreditEntry | Decimal(1) | 3 |
| Discount | Discount | Decimal(3) | 0 |
| DiscountApplication | DiscountApplication | Decimal(1) | 2 |
| Dispatch | Dispatch | Decimal(1) | 2 |
| Employee | Employee | Decimal(1) | 4 |
| EmployeeDeduction | EmployeeDeduction | Decimal(1) | 1 |
| EmployeeEarning | EmployeeEarning | Decimal(1) | 1 |
| Expense | Expense | Decimal(2) | 3 |
| ExpenseCategory | expense_categories | money | 1 |
| FinancialPeriod | FinancialPeriod | money | 0 |
| GoodsReceiptNote | GoodsReceiptNote | stock | 2 |
| GoodsReceiptNoteItem | GoodsReceiptNoteItem | Decimal(2) | 1 |
| InventoryLog | InventoryLog | stock | 0 |
| JournalEntry | JournalEntry | Decimal(2) | 1 |
| JournalEntryLine | JournalEntryLine | Decimal(2) | 2 |
| ManagedStockLedger | ManagedStockLedger | stock | 0 |
| MarketingAdInsight | MarketingAdInsight | Decimal(7) | 1 |
| MarketingAdSet | MarketingAdSet | Decimal(1) | 1 |
| MarketingAdSetInsight | MarketingAdSetInsight | Decimal(7) | 1 |
| MarketingCampaign | MarketingCampaign | Decimal(2) | 1 |
| MarketingCampaignInsight | MarketingCampaignInsight | Decimal(7) | 1 |
| MarketingConsumption | MarketingConsumption | Decimal(3) | 2 |
| MarketingCostAllocation | MarketingCostAllocation | Decimal(3) | 3 |
| MarketingDailyProductCost | MarketingDailyProductCost | Decimal(4) | 0 |
| MarketingDailySummary | MarketingDailySummary | Decimal(6) | 1 |
| MarketingFundingEntry | MarketingFundingEntry | Decimal(5) | 3 |
| MarketingFundingLedger | MarketingFundingLedger | Decimal(4) | 2 |
| MarketingPayment | MarketingPayment | Decimal(6) | 3 |
| MarketingProductAssignment | MarketingProductAssignment | Decimal(1) | 3 |
| OpeningBalance | OpeningBalance | Decimal(2) | 2 |
| Order | Order | Decimal(9) | 8 |
| OrderItem | OrderItem | Decimal(4) | 5 |
| OrderItemComboComponent | OrderItemComboComponent | stock | 2 |
| OrderStockCycle | OrderStockCycle | stock | 1 |
| Payment | Payment | Decimal(3) | 5 |
| PaymentGateway | PaymentGateway | money | 1 |
| PayrollPayment | PayrollPayment | Decimal(1) | 2 |
| Payslip | Payslip | Decimal(3) | 1 |
| PayslipItem | PayslipItem | Decimal(1) | 1 |
| PhysicalInventory | PhysicalInventory | stock | 4 |
| PhysicalInventoryLedger | PhysicalInventoryLedger | Decimal(1) | 3 |
| PhysicalReservation | PhysicalReservation | stock | 3 |
| PhysicalReservationAllocation | PhysicalReservationAllocation | stock | 3 |
| PosSession | PosSession | Decimal(3) | 2 |
| Product | Product | Decimal(4) | 5 |
| ProductFeedConfig | ProductFeedConfig | Decimal(1) | 0 |
| ProductMarketingCost | ProductMarketingCost | Decimal(2) | 2 |
| ProductPaymentOption | ProductPaymentOption | Decimal(2) | 2 |
| ProductVariant | ProductVariant | Decimal(3) | 3 |
| Purchase | Purchase | Decimal(5) | 1 |
| PurchaseEvent | PurchaseEvent | money | 1 |
| PurchaseItem | PurchaseItem | Decimal(3) | 3 |
| Rack | Rack | stock | 1 |
| Referral | Referral | Decimal(1) | 1 |
| ReferralLead | ReferralLead | Decimal(1) | 2 |
| ReferralReward | ReferralReward | Decimal(1) | 1 |
| Refund | Refund | Decimal(1) | 4 |
| Return | Return | money | 2 |
| SalaryStructure | SalaryStructure | Decimal(11) | 1 |
| Shelf | Shelf | stock | 1 |
| Shipment | Shipment | money | 1 |
| ShippingOption | ShippingOption | Decimal(1) | 0 |
| ShippingZoneGroup | ShippingZoneGroup | Decimal(1) | 0 |
| StockTransfer | StockTransfer | stock | 3 |
| StockTransferItem | StockTransferItem | stock | 3 |
| Supplier | Supplier | Decimal(3) | 0 |
| SupplierPayment | SupplierPayment | Decimal(1) | 2 |
| SupplierPaymentInvoice | SupplierPaymentInvoice | money | 1 |
| Warehouse | Warehouse | stock | 0 |
| Zone | Zone | stock | 1 |

## Parent tables (unique index step 1)

`AccessPreset`, `Account`, `AdAccount`, `BinLocation`, `Brand`, `Category`, `Combo`, `ComboComponentPhysicalReservation`, `CommissionEarning`, `CommissionLedgerV2`, `CommissionRule`, `CommissionRuleV2`, `CostingLot`, `CostingLotConsumption`, `Coupon`, `CourierCredentialSet`, `CourierSettlementFinanceRule`, `CourierSettlementInvoice`, `CourierSettlementRow`, `CustomerProfile`, `Department`, `Designation`, `Discount`, `Employee`, `ExpenseCategory`, `FinancialPeriod`, `GoodsReceiptNote`, `JournalEntry`, `MarketingAd`, `MarketingAdSet`, `MarketingCampaign`, `MarketingCostAllocation`, `MarketingFundingEntry`, `MarketingFundingLedger`, `MarketingPayment`, `Order`, `OrderAttribution`, `OrderItem`, `OrderItemComboComponent`, `OrderStatus`, `OrderStatusTransition`, `OrderStockCycle`, `Payment`, `PaymentGateway`, `Payslip`, `PhysicalInventory`, `PhysicalReservation`, `PosSession`, `Product`, `ProductVariant`, `Purchase`, `Rack`, `Referral`, `Shelf`, `SizeChart`, `StockTransfer`, `Store`, `Supplier`, `SupplierPayment`, `UserProfile`, `Warehouse`, `Zone`

## Composite FKs (step 3)

| Child | FK column | Parent | On delete | Constraint |
|---|---|---|---|---|
| Account | parentId | Account | SetNull | Account_parentId_tenant_fkey |
| BankAccount | gatewayId | PaymentGateway | Cascade | BankAccount_gatewayId_tenant_fkey |
| BinLocation | warehouseId | Warehouse | Restrict | BinLocation_warehouseId_tenant_fkey |
| BinLocation | zoneId | Zone | SetNull | BinLocation_zoneId_tenant_fkey |
| BinLocation | rackId | Rack | SetNull | BinLocation_rackId_tenant_fkey |
| BinLocation | shelfId | Shelf | SetNull | BinLocation_shelfId_tenant_fkey |
| CodMismatchAlert | orderId | Order | Cascade | CodMismatchAlert_orderId_tenant_fkey |
| Combo | categoryId | Category | SetNull | Combo_categoryId_tenant_fkey |
| Combo | warehouseId | Warehouse | SetNull | Combo_warehouseId_tenant_fkey |
| ComboComponentPhysicalReservation | componentId | OrderItemComboComponent | Cascade | ComboComponentPhysicalReservation_componentId_tenant_fkey |
| ComboComponentPhysicalReservation | warehouseId | Warehouse | Restrict | ComboComponentPhysicalReservation_warehouseId_tenant_fkey |
| ComboComponentPhysicalReservation | cycleId | OrderStockCycle | Cascade | ComboComponentPhysicalReservation_cycleId_tenant_fkey |
| ComboComponentPhysicalReservationAllocation | reservationId | ComboComponentPhysicalReservation | Cascade | ComboComponentPhysicalReservationAllocatio_5b065317_tenant_fkey |
| ComboComponentPhysicalReservationAllocation | physicalInventoryId | PhysicalInventory | Restrict | ComboComponentPhysicalReservationAllocatio_a5bc2048_tenant_fkey |
| ComboComponentPhysicalReservationAllocation | binLocationId | BinLocation | SetNull | ComboComponentPhysicalReservationAllocatio_ea694743_tenant_fkey |
| ComboItem | comboId | Combo | Cascade | ComboItem_comboId_tenant_fkey |
| ComboItem | productId | Product | Restrict | ComboItem_productId_tenant_fkey |
| ComboItem | variantId | ProductVariant | SetNull | ComboItem_variantId_tenant_fkey |
| CommissionEarning | employeeId | Employee | Cascade | CommissionEarning_employeeId_tenant_fkey |
| CommissionEarning | ruleId | CommissionRule | Cascade | CommissionEarning_ruleId_tenant_fkey |
| CommissionEarning | orderId | Order | Cascade | CommissionEarning_orderId_tenant_fkey |
| CommissionLedgerV2 | employeeId | Employee | Restrict | CommissionLedgerV2_employeeId_tenant_fkey |
| CommissionLedgerV2 | orderId | Order | Restrict | CommissionLedgerV2_orderId_tenant_fkey |
| CommissionLedgerV2 | ruleId | CommissionRuleV2 | Restrict | CommissionLedgerV2_ruleId_tenant_fkey |
| CommissionLedgerV2 | transitionId | OrderStatusTransition | Restrict | CommissionLedgerV2_transitionId_tenant_fkey |
| CommissionLedgerV2 | actorEmployeeId | Employee | SetNull | CommissionLedgerV2_actorEmployeeId_tenant_fkey |
| CommissionReversal | commissionEarningId | CommissionEarning | Cascade | CommissionReversal_commissionEarningId_tenant_fkey |
| CommissionReversalV2 | ledgerId | CommissionLedgerV2 | Restrict | CommissionReversalV2_ledgerId_tenant_fkey |
| CommissionRule | employeeId | Employee | Cascade | CommissionRule_employeeId_tenant_fkey |
| CommissionRule | triggerStatusId | OrderStatus | SetNull | CommissionRule_triggerStatusId_tenant_fkey |
| CommissionRuleV2 | employeeId | Employee | Cascade | CommissionRuleV2_employeeId_tenant_fkey |
| CommissionThresholdCounter | employeeId | Employee | Cascade | CommissionThresholdCounter_employeeId_tenant_fkey |
| CostingLot | purchaseId | Purchase | SetNull | CostingLot_purchaseId_tenant_fkey |
| CostingLot | grnId | GoodsReceiptNote | SetNull | CostingLot_grnId_tenant_fkey |
| CostingLot | warehouseId | Warehouse | Restrict | CostingLot_warehouseId_tenant_fkey |
| CostingLot | transferId | StockTransfer | SetNull | CostingLot_transferId_tenant_fkey |
| CostingLot | sourceConsumptionId | CostingLotConsumption | SetNull | CostingLot_sourceConsumptionId_tenant_fkey |
| CostingLotConsumption | costingLotId | CostingLot | Restrict | CostingLotConsumption_costingLotId_tenant_fkey |
| CostingLotConsumption | sourceLotId | CostingLot | SetNull | CostingLotConsumption_sourceLotId_tenant_fkey |
| CostingLotConsumption | cycleId | OrderStockCycle | SetNull | CostingLotConsumption_cycleId_tenant_fkey |
| CostingLotRestoration | consumptionId | CostingLotConsumption | Restrict | CostingLotRestoration_consumptionId_tenant_fkey |
| CostingLotRestoration | cycleId | OrderStockCycle | SetNull | CostingLotRestoration_cycleId_tenant_fkey |
| CouponUsage | couponId | Coupon | Restrict | CouponUsage_couponId_tenant_fkey |
| CouponUsage | orderId | Order | Restrict | CouponUsage_orderId_tenant_fkey |
| CourierSettlementActivity | invoiceId | CourierSettlementInvoice | Cascade | CourierSettlementActivity_invoiceId_tenant_fkey |
| CourierSettlementAdjustment | invoiceId | CourierSettlementInvoice | Cascade | CourierSettlementAdjustment_invoiceId_tenant_fkey |
| CourierSettlementAdjustment | rowId | CourierSettlementRow | SetNull | CourierSettlementAdjustment_rowId_tenant_fkey |
| CourierSettlementAdjustment | orderId | Order | SetNull | CourierSettlementAdjustment_orderId_tenant_fkey |
| CourierSettlementException | invoiceId | CourierSettlementInvoice | Cascade | CourierSettlementException_invoiceId_tenant_fkey |
| CourierSettlementException | rowId | CourierSettlementRow | SetNull | CourierSettlementException_rowId_tenant_fkey |
| CourierSettlementException | orderId | Order | SetNull | CourierSettlementException_orderId_tenant_fkey |
| CourierSettlementFinalizationSnapshot | invoiceId | CourierSettlementInvoice | Cascade | CourierSettlementFinalizationSnapshot_invoiceId_tenant_fkey |
| CourierSettlementFinanceRuleVersion | ruleId | CourierSettlementFinanceRule | Cascade | CourierSettlementFinanceRuleVersion_ruleId_tenant_fkey |
| CourierSettlementInvoice | credentialSetId | CourierCredentialSet | SetNull | CourierSettlementInvoice_credentialSetId_tenant_fkey |
| CourierSettlementInvoice | journalEntryId | JournalEntry | SetNull | CourierSettlementInvoice_journalEntryId_tenant_fkey |
| CourierSettlementInvoice | revisionOfId | CourierSettlementInvoice | SetNull | CourierSettlementInvoice_revisionOfId_tenant_fkey |
| CourierSettlementRow | credentialSetId | CourierCredentialSet | SetNull | CourierSettlementRow_credentialSetId_tenant_fkey |
| CourierSettlementRow | invoiceId | CourierSettlementInvoice | Cascade | CourierSettlementRow_invoiceId_tenant_fkey |
| CourierSettlementRow | orderId | Order | SetNull | CourierSettlementRow_orderId_tenant_fkey |
| CustomerCreditEntry | customerId | CustomerProfile | Cascade | CustomerCreditEntry_customerId_tenant_fkey |
| CustomerCreditEntry | orderId | Order | Cascade | CustomerCreditEntry_orderId_tenant_fkey |
| CustomerCreditEntry | paymentId | Payment | SetNull | CustomerCreditEntry_paymentId_tenant_fkey |
| DiscountApplication | discountId | Discount | Restrict | DiscountApplication_discountId_tenant_fkey |
| DiscountApplication | orderId | Order | Restrict | DiscountApplication_orderId_tenant_fkey |
| Dispatch | credentialSetId | CourierCredentialSet | SetNull | Dispatch_credentialSetId_tenant_fkey |
| Dispatch | orderId | Order | Cascade | Dispatch_orderId_tenant_fkey |
| Employee | departmentId | Department | SetNull | Employee_departmentId_tenant_fkey |
| Employee | designationId | Designation | SetNull | Employee_designationId_tenant_fkey |
| Employee | accessPresetId | AccessPreset | SetNull | Employee_accessPresetId_tenant_fkey |
| Employee | reportingToId | Employee | SetNull | Employee_reportingToId_tenant_fkey |
| EmployeeDeduction | employeeId | Employee | Cascade | EmployeeDeduction_employeeId_tenant_fkey |
| EmployeeEarning | employeeId | Employee | Cascade | EmployeeEarning_employeeId_tenant_fkey |
| Expense | categoryId | ExpenseCategory | Restrict | Expense_categoryId_tenant_fkey |
| Expense | paymentAccountId | Account | SetNull | Expense_paymentAccountId_tenant_fkey |
| Expense | journalEntryId | JournalEntry | SetNull | Expense_journalEntryId_tenant_fkey |
| ExpenseCategory | accountId | Account | SetNull | expense_categories_accountId_tenant_fkey |
| GoodsReceiptNote | purchaseId | Purchase | Restrict | GoodsReceiptNote_purchaseId_tenant_fkey |
| GoodsReceiptNote | warehouseId | Warehouse | Restrict | GoodsReceiptNote_warehouseId_tenant_fkey |
| GoodsReceiptNoteItem | grnId | GoodsReceiptNote | Cascade | GoodsReceiptNoteItem_grnId_tenant_fkey |
| JournalEntry | periodId | FinancialPeriod | Restrict | JournalEntry_periodId_tenant_fkey |
| JournalEntryLine | entryId | JournalEntry | Cascade | JournalEntryLine_entryId_tenant_fkey |
| JournalEntryLine | accountId | Account | Restrict | JournalEntryLine_accountId_tenant_fkey |
| MarketingAdInsight | adId | MarketingAd | Restrict | MarketingAdInsight_adId_tenant_fkey |
| MarketingAdSet | campaignId | MarketingCampaign | Restrict | MarketingAdSet_campaignId_tenant_fkey |
| MarketingAdSetInsight | adSetId | MarketingAdSet | Restrict | MarketingAdSetInsight_adSetId_tenant_fkey |
| MarketingCampaign | adAccountId | AdAccount | Restrict | MarketingCampaign_adAccountId_tenant_fkey |
| MarketingCampaignInsight | campaignId | MarketingCampaign | Restrict | MarketingCampaignInsight_campaignId_tenant_fkey |
| MarketingConsumption | ledgerId | MarketingFundingLedger | Restrict | MarketingConsumption_ledgerId_tenant_fkey |
| MarketingConsumption | campaignId | MarketingCampaign | SetNull | MarketingConsumption_campaignId_tenant_fkey |
| MarketingCostAllocation | orderId | Order | Restrict | MarketingCostAllocation_orderId_tenant_fkey |
| MarketingCostAllocation | attributionId | OrderAttribution | SetNull | MarketingCostAllocation_attributionId_tenant_fkey |
| MarketingCostAllocation | campaignId | MarketingCampaign | Restrict | MarketingCostAllocation_campaignId_tenant_fkey |
| MarketingDailySummary | adAccountId | AdAccount | Restrict | MarketingDailySummary_adAccountId_tenant_fkey |
| MarketingFundingEntry | adAccountId | AdAccount | Restrict | MarketingFundingEntry_adAccountId_tenant_fkey |
| MarketingFundingEntry | paymentId | MarketingPayment | SetNull | MarketingFundingEntry_paymentId_tenant_fkey |
| MarketingFundingEntry | journalEntryId | JournalEntry | SetNull | MarketingFundingEntry_journalEntryId_tenant_fkey |
| MarketingFundingLedger | fundingEntryId | MarketingFundingEntry | Restrict | MarketingFundingLedger_fundingEntryId_tenant_fkey |
| MarketingFundingLedger | adAccountId | AdAccount | Restrict | MarketingFundingLedger_adAccountId_tenant_fkey |
| MarketingPayment | adAccountId | AdAccount | Restrict | MarketingPayment_adAccountId_tenant_fkey |
| MarketingPayment | sourceAccountId | Account | SetNull | MarketingPayment_sourceAccountId_tenant_fkey |
| MarketingPayment | journalEntryId | JournalEntry | SetNull | MarketingPayment_journalEntryId_tenant_fkey |
| MarketingProductAssignment | campaignId | MarketingCampaign | Cascade | MarketingProductAssignment_campaignId_tenant_fkey |
| MarketingProductAssignment | adSetId | MarketingAdSet | Cascade | MarketingProductAssignment_adSetId_tenant_fkey |
| MarketingProductAssignment | adId | MarketingAd | Cascade | MarketingProductAssignment_adId_tenant_fkey |
| OpeningBalance | accountId | Account | Restrict | OpeningBalance_accountId_tenant_fkey |
| OpeningBalance | periodId | FinancialPeriod | Restrict | OpeningBalance_periodId_tenant_fkey |
| Order | posSessionId | PosSession | SetNull | Order_posSessionId_tenant_fkey |
| Order | showroomId | Warehouse | SetNull | Order_showroomId_tenant_fkey |
| Order | storeId | Store | SetNull | Order_storeId_tenant_fkey |
| Order | customerId | CustomerProfile | SetNull | Order_customerId_tenant_fkey |
| Order | assignedToId | UserProfile | SetNull | Order_assignedToId_tenant_fkey |
| Order | returnOfOrderId | Order | SetNull | Order_returnOfOrderId_tenant_fkey |
| Order | exchangeOfOrderId | Order | SetNull | Order_exchangeOfOrderId_tenant_fkey |
| Order | statusId | OrderStatus | Restrict | Order_statusId_tenant_fkey |
| OrderItem | orderId | Order | Cascade | OrderItem_orderId_tenant_fkey |
| OrderItem | productId | Product | SetNull | OrderItem_productId_tenant_fkey |
| OrderItem | variantId | ProductVariant | SetNull | OrderItem_variantId_tenant_fkey |
| OrderItem | comboId | Combo | SetNull | OrderItem_comboId_tenant_fkey |
| OrderItem | sourceWarehouseId | Warehouse | SetNull | OrderItem_sourceWarehouseId_tenant_fkey |
| OrderItemComboComponent | orderItemId | OrderItem | Cascade | OrderItemComboComponent_orderItemId_tenant_fkey |
| OrderItemComboComponent | productId | Product | Restrict | OrderItemComboComponent_productId_tenant_fkey |
| OrderStockCycle | orderId | Order | Cascade | OrderStockCycle_orderId_tenant_fkey |
| Payment | accountId | Account | SetNull | Payment_accountId_tenant_fkey |
| Payment | orderId | Order | Cascade | Payment_orderId_tenant_fkey |
| Payment | sourceOrderId | Order | SetNull | Payment_sourceOrderId_tenant_fkey |
| Payment | verifiedBy | UserProfile | SetNull | Payment_verifiedBy_tenant_fkey |
| Payment | sourcePaymentId | Payment | SetNull | Payment_sourcePaymentId_tenant_fkey |
| PaymentGateway | accountId | Account | SetNull | PaymentGateway_accountId_tenant_fkey |
| PayrollPayment | payslipId | Payslip | Cascade | PayrollPayment_payslipId_tenant_fkey |
| PayrollPayment | accountId | Account | SetNull | PayrollPayment_accountId_tenant_fkey |
| Payslip | employeeId | Employee | Restrict | Payslip_employeeId_tenant_fkey |
| PayslipItem | payslipId | Payslip | Cascade | PayslipItem_payslipId_tenant_fkey |
| PhysicalInventory | productId | Product | Cascade | PhysicalInventory_productId_tenant_fkey |
| PhysicalInventory | variantId | ProductVariant | Cascade | PhysicalInventory_variantId_tenant_fkey |
| PhysicalInventory | warehouseId | Warehouse | Restrict | PhysicalInventory_warehouseId_tenant_fkey |
| PhysicalInventory | binLocationId | BinLocation | SetNull | PhysicalInventory_binLocationId_tenant_fkey |
| PhysicalInventoryLedger | productId | Product | Cascade | PhysicalInventoryLedger_productId_tenant_fkey |
| PhysicalInventoryLedger | variantId | ProductVariant | Cascade | PhysicalInventoryLedger_variantId_tenant_fkey |
| PhysicalInventoryLedger | warehouseId | Warehouse | Restrict | PhysicalInventoryLedger_warehouseId_tenant_fkey |
| PhysicalReservation | productId | Product | Cascade | PhysicalReservation_productId_tenant_fkey |
| PhysicalReservation | warehouseId | Warehouse | Restrict | PhysicalReservation_warehouseId_tenant_fkey |
| PhysicalReservation | cycleId | OrderStockCycle | Cascade | PhysicalReservation_cycleId_tenant_fkey |
| PhysicalReservationAllocation | reservationId | PhysicalReservation | Cascade | PhysicalReservationAllocation_reservationId_tenant_fkey |
| PhysicalReservationAllocation | physicalInventoryId | PhysicalInventory | Restrict | PhysicalReservationAllocation_physicalInventoryId_tenant_fkey |
| PhysicalReservationAllocation | binLocationId | BinLocation | SetNull | PhysicalReservationAllocation_binLocationId_tenant_fkey |
| PosSession | showroomId | Warehouse | Restrict | PosSession_showroomId_tenant_fkey |
| PosSession | cashierId | UserProfile | Restrict | PosSession_cashierId_tenant_fkey |
| Product | brandId | Brand | SetNull | Product_brandId_tenant_fkey |
| Product | warehouseId | Warehouse | SetNull | Product_warehouseId_tenant_fkey |
| Product | defaultBinLocationId | BinLocation | SetNull | Product_defaultBinLocationId_tenant_fkey |
| Product | categoryId | Category | SetNull | Product_categoryId_tenant_fkey |
| Product | sizeChartId | SizeChart | SetNull | Product_sizeChartId_tenant_fkey |
| ProductMarketingCost | allocationId | MarketingCostAllocation | Restrict | ProductMarketingCost_allocationId_tenant_fkey |
| ProductMarketingCost | orderItemId | OrderItem | Restrict | ProductMarketingCost_orderItemId_tenant_fkey |
| ProductPaymentOption | productId | Product | Cascade | ProductPaymentOption_productId_tenant_fkey |
| ProductPaymentOption | comboId | Combo | Cascade | ProductPaymentOption_comboId_tenant_fkey |
| ProductVariant | productId | Product | Cascade | ProductVariant_productId_tenant_fkey |
| ProductVariant | warehouseId | Warehouse | SetNull | ProductVariant_warehouseId_tenant_fkey |
| ProductVariant | binLocationId | BinLocation | SetNull | ProductVariant_binLocationId_tenant_fkey |
| Purchase | supplierId | Supplier | Restrict | Purchase_supplierId_tenant_fkey |
| PurchaseEvent | purchaseId | Purchase | Cascade | PurchaseEvent_purchaseId_tenant_fkey |
| PurchaseItem | purchaseId | Purchase | Cascade | PurchaseItem_purchaseId_tenant_fkey |
| PurchaseItem | productId | Product | SetNull | PurchaseItem_productId_tenant_fkey |
| PurchaseItem | variantId | ProductVariant | SetNull | PurchaseItem_variantId_tenant_fkey |
| Rack | zoneId | Zone | Restrict | Rack_zoneId_tenant_fkey |
| Referral | referrerId | UserProfile | Restrict | Referral_referrerId_tenant_fkey |
| ReferralLead | referralId | Referral | Cascade | ReferralLead_referralId_tenant_fkey |
| ReferralLead | orderId | Order | SetNull | ReferralLead_orderId_tenant_fkey |
| ReferralReward | referralId | Referral | Cascade | ReferralReward_referralId_tenant_fkey |
| Refund | orderId | Order | Cascade | Refund_orderId_tenant_fkey |
| Refund | exchangeOrderId | Order | SetNull | Refund_exchangeOrderId_tenant_fkey |
| Refund | sourcePaymentId | Payment | SetNull | Refund_sourcePaymentId_tenant_fkey |
| Refund | processedBy | UserProfile | SetNull | Refund_processedBy_tenant_fkey |
| Return | orderId | Order | Cascade | Return_orderId_tenant_fkey |
| Return | receivedById | UserProfile | SetNull | Return_receivedById_tenant_fkey |
| SalaryStructure | employeeId | Employee | Restrict | SalaryStructure_employeeId_tenant_fkey |
| Shelf | rackId | Rack | Restrict | Shelf_rackId_tenant_fkey |
| Shipment | orderId | Order | Cascade | Shipment_orderId_tenant_fkey |
| StockTransfer | orderId | Order | SetNull | StockTransfer_orderId_tenant_fkey |
| StockTransfer | sourceWarehouseId | Warehouse | Restrict | StockTransfer_sourceWarehouseId_tenant_fkey |
| StockTransfer | destWarehouseId | Warehouse | Restrict | StockTransfer_destWarehouseId_tenant_fkey |
| StockTransferItem | transferId | StockTransfer | Cascade | StockTransferItem_transferId_tenant_fkey |
| StockTransferItem | productId | Product | Cascade | StockTransferItem_productId_tenant_fkey |
| StockTransferItem | variantId | ProductVariant | SetNull | StockTransferItem_variantId_tenant_fkey |
| SupplierPayment | accountId | Account | SetNull | SupplierPayment_accountId_tenant_fkey |
| SupplierPayment | supplierId | Supplier | Restrict | SupplierPayment_supplierId_tenant_fkey |
| SupplierPaymentInvoice | paymentId | SupplierPayment | Cascade | SupplierPaymentInvoice_paymentId_tenant_fkey |
| Zone | warehouseId | Warehouse | Restrict | Zone_warehouseId_tenant_fkey |

## Gap: plain id columns with NO relation/FK today (NOT in this DDL)
These money/stock columns have no FK at all in Prisma, so composite-FK prep
cannot just mirror an existing FK; adding one is a new integrity decision
(orphan/ledger-history rows may be legitimate, e.g. after product delete).
Boss decision needed per column before any FK; listed so they are not lost.
External/provider ids are mixed in and must be separated first.

- `CodMismatchAlert`: consignmentId
- `ComboComponentPhysicalReservation`: orderId, productId, variantId
- `CommissionEarning`: payslipId
- `CommissionLedgerV2`: payslipId
- `CommissionReversal`: orderId, reversedById
- `CommissionReversalV2`: orderId, reversedById
- `CommissionRule`: createdById
- `CommissionRuleV2`: createdById
- `CostingLot`: productId, variantId
- `CostingLotConsumption`: referenceId
- `CostingLotRestoration`: returnReferenceId
- `CouponUsage`: userId
- `CourierSettlementAdjustment`: userId, journalEntryId, reversalOfId, reversedById
- `CourierSettlementException`: dispatchId, ruleId
- `CourierSettlementFinalizationSnapshot`: takenById, journalEntryId
- `CourierSettlementFinanceRule`: approvedById
- `CourierSettlementFinanceRuleVersion`: approvedById
- `CourierSettlementInvoice`: displayId, fileStorageId, supersedesInvoiceId
- `CourierSettlementRow`: consignmentId, dispatchId, supersededByRowId, supersededByInvoiceId
- `Dispatch`: consignmentId, courierStoreShopId
- `Employee`: betterAuthUserId, employeeId
- `EmployeeDeduction`: payslipId, createdById, approvedById
- `EmployeeEarning`: payslipId, createdById, approvedById
- `Expense`: sourceId
- `GoodsReceiptNoteItem`: purchaseItemId, productId, variantId, lineWarehouseId
- `InventoryLog`: productId, variantId, comboId
- `ManagedStockLedger`: productId, variantId, comboId, referenceId, performedById
- `MarketingAdSet`: providerAdSetId
- `MarketingCampaign`: providerCampaignId
- `MarketingConsumption`: orderId
- `MarketingDailyProductCost`: productId
- `MarketingPayment`: providerPaymentId
- `MarketingProductAssignment`: productId
- `Order`: displayId, courierConsignmentId, trackingSessionId, selectedShippingOptionId, externalOrderId
- `OrderItem`: sourceOrderItemId
- `OrderItemComboComponent`: comboItemId, variantId
- `Payment`: transactionId, providerPaymentId, journalEntryId, reversalJournalEntryId
- `PayrollPayment`: recordedById, voidedById, journalEntryId, reversalJournalEntryId
- `Payslip`: reviewedById, approvedById
- `PhysicalReservation`: orderId, orderItemId, variantId
- `PosSession`: terminalId
- `Return`: displayId, courierReturnId, refundId, exchangeOrderId
- `SalaryStructure`: createdById, updatedById
- `Supplier`: taxId
- `SupplierPayment`: journalEntryId, reversalJournalEntryId
