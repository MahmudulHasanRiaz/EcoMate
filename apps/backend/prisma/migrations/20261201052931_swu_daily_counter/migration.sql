-- AlterTable
ALTER TABLE "AccessPreset" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Account" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "AdAccount" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Address" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "AttendanceAdjustment" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "AttendanceBreak" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "AttendanceDay" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "AttendanceDevice" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "AttendanceRecord" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "AttendanceSession" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "AttendanceSettings" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Attribute" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "AttributeValue" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "BackupJob" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "BankAccount" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "BinLocation" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "BlockSettings" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "BlockedIp" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "BlockedPhone" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Brand" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Category" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CheckoutLead" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CmsPage" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CodMismatchAlert" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Combo" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ComboComponentPhysicalReservation" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ComboComponentPhysicalReservationAllocation" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ComboItem" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CommissionEarning" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CommissionLedgerV2" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CommissionReversal" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CommissionReversalV2" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CommissionRule" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CommissionRuleV2" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CommissionThresholdCounter" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CostingLot" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CostingLotConsumption" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CostingLotRestoration" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Coupon" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CouponUsage" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CourierAuthToken" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CourierCredentialSet" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CourierCredentials" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CourierDispatchLog" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CourierReportCache" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CourierSettlementActivity" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CourierSettlementAdjustment" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CourierSettlementColumnAlias" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CourierSettlementException" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CourierSettlementFinalizationSnapshot" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CourierSettlementFinanceRule" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CourierSettlementFinanceRuleVersion" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CourierSettlementInvoice" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CourierSettlementRow" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CustomerAddress" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CustomerCreditEntry" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CustomerPhone" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "CustomerProfile" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Department" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Designation" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "DeviceEmployeeMapping" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Discount" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "DiscountApplication" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Dispatch" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "EmailCampaign" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "EmailTemplate" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Employee" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "EmployeeBankAccount" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "EmployeeDeduction" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "EmployeeEarning" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "EmploymentHistory" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Expense" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "FinancialPeriod" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "GoodsReceiptNote" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "GoodsReceiptNoteItem" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "InventoryLog" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "JobApplication" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "JobPosting" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "JournalEntry" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "JournalEntryLine" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "LandingPage" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "LeaveRequest" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "LeaveType" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ManagedStockLedger" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MarketingAd" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MarketingAdInsight" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MarketingAdSet" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MarketingAdSetInsight" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MarketingAuditLog" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MarketingBusiness" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MarketingCampaign" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MarketingCampaignInsight" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MarketingConnection" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MarketingConsumption" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MarketingCostAllocation" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MarketingDailyProductCost" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MarketingDailySummary" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MarketingFundingEntry" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MarketingFundingLedger" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MarketingPayment" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MarketingRawPayload" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MarketingSession" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MarketingSyncStatus" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Media" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MediaAttachment" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "MobileBuild" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "NotificationLog" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "NotificationSetting" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "OpeningBalance" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Order" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "OrderAttribution" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "OrderCounter" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "OrderEditLock" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "OrderItem" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "OrderItemComboComponent" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "OrderStaffEvent" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "OrderStatus" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "OrderStatusTransition" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "OrderStockCycle" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "PackingEvent" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "PackingLock" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "PageView" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Payment" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "PaymentGateway" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "PayrollPayment" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Payslip" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "PayslipItem" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "PhysicalInventory" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "PhysicalInventoryLedger" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "PhysicalReservation" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "PhysicalReservationAllocation" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "PosSession" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Product" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ProductCategory" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ProductFeedConfig" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ProductFeedLog" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ProductMarketingCost" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ProductPaymentOption" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ProductStoreAssignment" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ProductStoreFieldState" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ProductTag" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ProductVariant" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ProductVariantAttributeValue" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Purchase" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "PurchaseCounter" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "PurchaseEvent" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "PurchaseItem" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Rack" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "RawAttendanceEvent" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ReconciliationRun" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Referral" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ReferralLead" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ReferralReward" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "RefreshToken" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Refund" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Return" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ReturnCounter" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "SalaryStructure" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "SecurityBlockDaily" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "SecurityEvent" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "SecurityEventDaily" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "SecurityEventHourly" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "SecurityRetentionPolicy" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Shelf" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ShiftAssignment" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ShiftPreset" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Shipment" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ShippingOption" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ShippingZoneGroup" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "SizeChart" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "SmtpConfig" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "StockTransfer" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "StockTransferItem" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Store" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "StoreAvailabilityRule" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "StoreCategoryMapping" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "StoreCredential" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "StoreHealthCheck" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "StoreLocation" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "StoreMediaMapping" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "StoreOrderMapping" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "StoreOrderStatusMap" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "StoreProductImportSkip" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "StoreProductMapping" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "StoreSkuMapping" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "StoreSyncIssue" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "StoreVariantMapping" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "StoreWebhookDelivery" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "StoreWebhookFailure" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Supplier" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "SupplierPayment" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "SupplierPaymentInvoice" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "SupportEnquiry" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "SyncAttempt" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "SyncRun" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "SyncRunItem" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "SystemSetting" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Tag" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Task" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "TaskTimeEntry" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "TrackingContext" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "TrackingDispatch" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "TrackingDispatchEvent" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "TrackingOutbox" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "TrackingReplayArchive" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "TrackingSnapshot" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "UsageCounter" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "User" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "UserSettings" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "VerificationToken" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Warehouse" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "WebhookAttempt" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "WeeklyOff" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Zone" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "account" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "auth_settings" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "better_auth_users" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "expense_categories" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "reviews" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "session" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "verification" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- CreateTable
CREATE TABLE "SwuDailyCounter" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "renders" INTEGER NOT NULL DEFAULT 0,
    "missHeavy" INTEGER NOT NULL DEFAULT 0,
    "missMedium" INTEGER NOT NULL DEFAULT 0,
    "missLight" INTEGER NOT NULL DEFAULT 0,
    "apiCalls" INTEGER NOT NULL DEFAULT 0,
    "enumUnits" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SwuDailyCounter_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SwuDailyCounter_tenant_id_date_idx" ON "SwuDailyCounter"("tenant_id", "date");

-- CreateIndex
CREATE UNIQUE INDEX "SwuDailyCounter_tenant_id_date_key" ON "SwuDailyCounter"("tenant_id", "date");

-- SwuDailyCounter -> SwuDailyCounter (0002 RLS pattern, as in packing_event)
ALTER TABLE "SwuDailyCounter" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SwuDailyCounter" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "SwuDailyCounter";
CREATE POLICY tenant_isolation ON "SwuDailyCounter"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
DROP TRIGGER IF EXISTS tenant_id_guard ON "SwuDailyCounter";
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "SwuDailyCounter"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();

-- The app role reads/writes this table like every other tenant table.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ecomate_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON "SwuDailyCounter" TO ecomate_app';
  END IF;
END $$;
