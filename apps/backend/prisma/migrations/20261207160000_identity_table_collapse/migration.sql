-- Identity-table collapse (H3+M1+M3+M2, 2026-12-07). The tenant DB stops
-- being an identity authority:
--   * UserProfile loses password / role / failedLoginAttempts / lockoutUntil /
--     lastIp (credentials live on the central auth service; the role comes
--     from central org membership on every request). This RETIRES
--     TENANT_AUTH_MODE=legacy-jwt: legacy login has no password column left.
--   * The tenant-local better_auth_users / session / account / verification
--     tables are dropped (sessions are verified against the central service;
--     the tenant Better Auth adapter is deleted with them).
--   * RefreshToken (legacy JWT sessions) is dropped — no writers remain.
--   * Employee.betterAuthUserId keeps the CENTRAL user id as a plain scalar;
--     its FK is dropped, the CustomerProfile precedent (2026-11-26).
--   * HR custom permission deltas move to user_permission_overrides BEFORE
--     better_auth_users is dropped (copy below) — the central user carries
--     no override fields, so this tenant-local table is their only home.
--
-- The overrides copy is cross-tenant DML run by the migrator (same pattern
-- as 20261118175500 / 20261204040000): the new table is created first and
-- its RLS trigger is attached only at the end, so the copy needs no
-- app.tenant_id context; the migrator (superuser in CI/staging deploy)
-- bypasses the source table's FORCE RLS on the SELECT.
-- The ~220 `SET DEFAULT` ALTERs below are Prisma's no-op normalization of
-- the dbgenerated tenant_id default — the same noise the 20261201
-- migrations already carry; they change no value.

-- DropForeignKey
ALTER TABLE "Employee" DROP CONSTRAINT "Employee_betterAuthUserId_fkey";

-- DropForeignKey
ALTER TABLE "RefreshToken" DROP CONSTRAINT "RefreshToken_userId_fkey";

-- DropForeignKey
ALTER TABLE "account" DROP CONSTRAINT "account_userId_fkey";

-- DropForeignKey
ALTER TABLE "session" DROP CONSTRAINT "session_userId_fkey";

-- DropIndex
DROP INDEX "User_tenant_id_role_createdAt_idx";

-- DropIndex
DROP INDEX "User_tenant_id_role_idx";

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
ALTER TABLE "InboxAuditLog" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "InboxAutoReplyRule" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "InboxChannelConnection" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "InboxConversation" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "InboxConversationTag" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "InboxMessage" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "InboxSavedReply" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "InboxTag" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "InboxWebhookEvent" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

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
ALTER TABLE "PosShowroomStaff" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "PosTerminal" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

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
ALTER TABLE "Refund" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "Return" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "ReturnCounter" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "SalaryStructure" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "SalesChannelEntity" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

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
ALTER TABLE "StorageDailyGauge" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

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
ALTER TABLE "SwuDailyCounter" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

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
ALTER TABLE "User" DROP COLUMN "failedLoginAttempts",
DROP COLUMN "lastIp",
DROP COLUMN "lockoutUntil",
DROP COLUMN "password",
DROP COLUMN "role",
ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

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
ALTER TABLE "auth_settings" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "expense_categories" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- AlterTable
ALTER TABLE "reviews" ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;

-- CreateTable
CREATE TABLE "user_permission_overrides" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "betterAuthUserId" TEXT NOT NULL,
    "override_permissions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "denied_permissions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_permission_overrides_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "user_permission_overrides_tenant_id_idx" ON "user_permission_overrides"("tenant_id");

-- CreateIndex
CREATE UNIQUE INDEX "user_permission_overrides_tenant_id_betterAuthUserId_key" ON "user_permission_overrides"("tenant_id", "betterAuthUserId");

-- Copy surviving HR overrides off better_auth_users before it is dropped.
-- Only rows that actually restrict/widen someone (non-empty adds or
-- removes) get a row; tenant_id is carried verbatim per row.
INSERT INTO "user_permission_overrides"
  ("id", "tenant_id", "betterAuthUserId", "override_permissions", "denied_permissions", "createdAt", "updatedAt")
SELECT
  gen_random_uuid(),
  "tenant_id",
  "id",
  "override_permissions",
  "denied_permissions",
  NOW(),
  NOW()
FROM "better_auth_users"
WHERE cardinality("override_permissions") > 0
   OR cardinality("denied_permissions") > 0;

-- DropTable
DROP TABLE "RefreshToken";

-- DropTable
DROP TABLE "account";

-- DropTable
DROP TABLE "better_auth_users";

-- DropTable
DROP TABLE "session";

-- DropTable
DROP TABLE "verification";

-- Tenant isolation for the new table (0002_rls_and_tenant_guards template).
ALTER TABLE "user_permission_overrides" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "user_permission_overrides" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "user_permission_overrides";
CREATE POLICY tenant_isolation ON "user_permission_overrides"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
DROP TRIGGER IF EXISTS tenant_id_guard ON "user_permission_overrides";
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "user_permission_overrides"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
