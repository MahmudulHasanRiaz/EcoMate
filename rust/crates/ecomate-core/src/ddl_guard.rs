//! DDL identifier guard (2026-12-24 case sweep).
//!
//! Every table name referenced from Rust SQL must appear here with
//! exact case. Source: wave26 gate-a DDL extract (235 tenant + 64
//! platform tables), AUTH-DESIGN section 2 (12 auth tables), and
//! Node repository SQL evidence for tables outside the gate-a
//! extract (Department, Category, reviews, TenantMigration*, ...).
//! A handful of referenced names have no DDL evidence yet
//! (OrderPayment, ExpenseCategory, OrderStatusHistory,
//! ManagedStock) — they are listed so the guard stays exact-case,
//! and flagged in DDL-VERIFICATION.md as unverified.
//!
//! Postgres folds unquoted identifiers to lowercase, so the sweep
//! test also rejects unquoted references whose folded form is not
//! the exact table name (e.g. `FROM User` -> `user` != `"User"`).

/// Exact-case table names allowed in Rust SQL, all three DBs.
pub const KNOWN_TABLES: &[&str] = &[
    "AccessPreset",
    "Account",
    "AdAccount",
    "AdDispatch",
    "AddOn",
    "Address",
    "AdminActivityLog",
    "AnalyticsDailyRollup",
    "AttendanceAdjustment",
    "AttendanceBreak",
    "AttendanceDay",
    "AttendanceDevice",
    "AttendanceRecord",
    "AttendanceSession",
    "AttendanceSettings",
    "Attribute",
    "AttributeValue",
    "AuditLog",
    "BackupJob",
    "BankAccount",
    "BinLocation",
    "BlockSettings",
    "BlockedIp",
    "BlockedPhone",
    "BlogCategory",
    "BlogPost",
    "BlogPostTag",
    "BlogTag",
    "Brand",
    "CaseStudy",
    "Category",
    "CheckoutLead",
    "ClientReview",
    "CmsPage",
    "CodMismatchAlert",
    "Combo",
    "ComboComponentPhysicalReservation",
    "ComboComponentPhysicalReservationAllocation",
    "ComboItem",
    "CommercialConfig",
    "CommercialConfigCascadeRun",
    "CommissionEarning",
    "CommissionLedgerV2",
    "CommissionReversal",
    "CommissionReversalV2",
    "CommissionRule",
    "CommissionRuleV2",
    "CommissionThresholdCounter",
    "CostingLot",
    "CostingLotConsumption",
    "CostingLotRestoration",
    "Coupon",
    "CouponRedemption",
    "CouponUsage",
    "CourierAuthToken",
    "CourierChannelAssignment",
    "CourierCredentialSet",
    "CourierCredentials",
    "CourierDispatchLog",
    "CourierReportCache",
    "CourierSettlementActivity",
    "CourierSettlementAdjustment",
    "CourierSettlementColumnAlias",
    "CourierSettlementException",
    "CourierSettlementFinalizationSnapshot",
    "CourierSettlementFinanceRule",
    "CourierSettlementFinanceRuleVersion",
    "CourierSettlementInvoice",
    "CourierSettlementRow",
    "CourierWebhookEvent",
    "CreditNote",
    "CustomerAddress",
    "CustomerCreditEntry",
    "CustomerPhone",
    "CustomerProfile",
    "Department",
    "Designation",
    "DeviceEmployeeMapping",
    "Discount",
    "DiscountApplication",
    "Dispatch",
    "EmailBalanceLedger",
    "EmailBalanceLot",
    "EmailCampaign",
    "EmailTemplate",
    "EmailTopUp",
    "Employee",
    "EmployeeBankAccount",
    "EmployeeDeduction",
    "EmployeeEarning",
    "EmploymentHistory",
    "Expense",
    "ExpenseCategory",
    "Feature",
    "FinancialPeriod",
    "GoodsReceiptNote",
    "GoodsReceiptNoteItem",
    "HeldLimitSnapshot",
    "ImpersonationSession",
    "InboxAccountBinding",
    "InboxAuditLog",
    "InboxAutoReplyRule",
    "InboxChannelConnection",
    "InboxConversation",
    "InboxConversationEvent",
    "InboxConversationTag",
    "InboxMessage",
    "InboxMessageReaction",
    "InboxSavedReply",
    "InboxTag",
    "InboxWebhookEvent",
    "InventoryLog",
    "Invoice",
    "InvoiceLine",
    "InvoiceReminder",
    "JobApplication",
    "JobPosting",
    "JournalEntry",
    "JournalEntryLine",
    "LandingContent",
    "LandingContentRevision",
    "LandingPage",
    "Lead",
    "LeadClaimRequest",
    "LeaveRequest",
    "LeaveType",
    "ManagedStock",
    "ManagedStockLedger",
    "MarketingAd",
    "MarketingAdInsight",
    "MarketingAdSet",
    "MarketingAdSetInsight",
    "MarketingAuditLog",
    "MarketingBusiness",
    "MarketingCampaign",
    "MarketingCampaignInsight",
    "MarketingConnection",
    "MarketingConsumption",
    "MarketingCostAllocation",
    "MarketingDailyProductCost",
    "MarketingDailySummary",
    "MarketingFundingEntry",
    "MarketingFundingLedger",
    "MarketingPayment",
    "MarketingPlatform",
    "MarketingProductAssignment",
    "MarketingRawPayload",
    "MarketingSession",
    "MarketingSyncStatus",
    "Media",
    "MediaAsset",
    "MediaAttachment",
    "MediaFolder",
    "NotificationLog",
    "NotificationSetting",
    "OpeningBalance",
    "Order",
    "OrderAttribution",
    "OrderCounter",
    "OrderEditLock",
    "OrderItem",
    "OrderItemComboComponent",
    "OrderPayment",
    "OrderSmsLog",
    "OrderStaffEvent",
    "OrderStatus",
    "OrderStatusHistory",
    "OrderStatusTransition",
    "OrderStockCycle",
    "OutboxEvent",
    "PackingEvent",
    "PackingLock",
    "PageView",
    "Payment",
    "PaymentGateway",
    "PaymentMethod",
    "PaymentOption",
    "PaymentProof",
    "PayrollPayment",
    "Payslip",
    "PayslipItem",
    "PhysicalInventory",
    "PhysicalInventoryLedger",
    "PhysicalReservation",
    "PhysicalReservationAllocation",
    "Plan",
    "PlanChangeRequest",
    "PlanVersion",
    "PlatformSetting",
    "PlatformUser",
    "PlatformUserInvite",
    "PosSession",
    "PosShowroomStaff",
    "PosTerminal",
    "PostpaidGrant",
    "PrepaidDeposit",
    "Product",
    "ProductCategory",
    "ProductFeedConfig",
    "ProductFeedLog",
    "ProductMarketingCost",
    "ProductPaymentOption",
    "ProductStoreAssignment",
    "ProductStoreFieldState",
    "ProductTag",
    "ProductVariant",
    "ProductVariantAttributeValue",
    "ProductWebsiteOverride",
    "ProviderPrice",
    "ProvisioningJob",
    "Purchase",
    "PurchaseCounter",
    "PurchaseEvent",
    "PurchaseItem",
    "Quote",
    "Rack",
    "RateCard",
    "RateCardEntry",
    "RawAttendanceEvent",
    "ReconciliationRun",
    "Referral",
    "ReferralLead",
    "ReferralReward",
    "Refund",
    "RefundRequest",
    "Return",
    "ReturnCounter",
    "SalaryStructure",
    "SalesChannelEntity",
    "SecurityBlockDaily",
    "SecurityEvent",
    "SecurityEventDaily",
    "SecurityEventHourly",
    "SecurityRetentionPolicy",
    "Shelf",
    "ShiftAssignment",
    "ShiftPreset",
    "Shipment",
    "ShippingOption",
    "ShippingZoneGroup",
    "SignupRequest",
    "SizeChart",
    "SmsBalanceLedger",
    "SmsBalanceLot",
    "SmsTopUp",
    "SmtpConfig",
    "SourcePlatform",
    "StockTransfer",
    "StockTransferItem",
    "StorageDailyGauge",
    "Store",
    "StoreAvailabilityRule",
    "StoreCategoryMapping",
    "StoreCredential",
    "StoreHealthCheck",
    "StoreLocation",
    "StoreMediaMapping",
    "StoreOrderMapping",
    "StoreOrderStatusMap",
    "StoreProductImportSkip",
    "StoreProductMapping",
    "StoreSkuMapping",
    "StoreSyncIssue",
    "StoreVariantMapping",
    "StoreWebhookDelivery",
    "StoreWebhookFailure",
    "Subscription",
    "SubscriptionAddOn",
    "Supplier",
    "SupplierPayment",
    "SupplierPaymentInvoice",
    "SupportEnquiry",
    "SwuDailyCounter",
    "SyncAttempt",
    "SyncRun",
    "SyncRunItem",
    "SystemSetting",
    "Tag",
    "Task",
    "TaskTimeEntry",
    "Tenant",
    "TenantBlockingOverride",
    "TenantDomain",
    "TenantEmailAccount",
    "TenantEntitlementCache",
    "TenantExternalStoreBinding",
    "TenantLimitOverride",
    "TenantMigrationChangeLog",
    "TenantMigrationChunk",
    "TenantMigrationJob",
    "TenantMigrationLink",
    "TenantPricingOverride",
    "TenantPurchase",
    "TenantSmsAccount",
    "TrackingContext",
    "TrackingDispatch",
    "TrackingDispatchEvent",
    "TrackingGroupAssignment",
    "TrackingOutbox",
    "TrackingReplayArchive",
    "TrackingSnapshot",
    "UsageCounter",
    "UsageDaily",
    "User",
    "UserSettings",
    "VendorInvoice",
    "VerificationToken",
    "Warehouse",
    "WebhookAttempt",
    "WeeklyOff",
    "Website",
    "WebsiteDomainQuarantine",
    "WebsiteEntitlementState",
    "WebsiteSetting",
    "Zone",
    "access_presets",
    "account",
    "auth_settings",
    "expense_categories",
    "impersonation_handoff",
    "information_schema",
    "invitation",
    "login_lockout",
    "member",
    "organization",
    "organizationRole",
    "pg_class",
    "pg_constraint",
    "pg_enum",
    "pg_namespace",
    "pg_type",
    "reviews",
    "session",
    "social_handoff",
    "twoFactor",
    "user",
    "user_permission_overrides",
    "verification",
    // Migration-runner tracking tables (db-migrate Rust port):
    // created by ecomate-migrate itself; _prisma_migrations is the
    // legacy Prisma history read for adoption.
    "_ecomate_migrations",
    "_prisma_migrations",
];

#[cfg(test)]
mod tests {
    use super::KNOWN_TABLES;
    use std::collections::HashSet;
    use std::path::PathBuf;

    fn rs_files(dir: &PathBuf, out: &mut Vec<PathBuf>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for e in entries.flatten() {
            let p = e.path();
            if p.is_dir() {
                rs_files(&p, out);
            } else if p.extension().is_some_and(|x| x == "rs") {
                out.push(p);
            }
        }
    }

    /// Sweep every crate/bin source: FROM/JOIN/INTO/UPDATE targets
    /// must be exact-case known tables. EXTRACT(x FROM "col") and
    /// CTE names are not table references.
    #[test]
    fn sql_table_names_match_ddl_case() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
        let mut files = Vec::new();
        rs_files(&root.join("crates"), &mut files);
        rs_files(&root.join("bins"), &mut files);
        assert!(files.len() > 500, "sweep must see sources");
        let known: HashSet<&str> = KNOWN_TABLES.iter().copied().collect();
        let mut bad = Vec::new();
        let mut seen = 0usize;
        for f in &files {
            if f.ends_with("ddl_guard.rs") {
                continue;
            }
            let src = std::fs::read_to_string(f).unwrap_or_default();
            let cleaned = src.replace('\\', "");
            for kw in ["FROM ", "JOIN ", "INTO ", "UPDATE "] {
                for (i, _) in cleaned.match_indices(kw) {
                    let before = &cleaned[..i];
                    if kw == "FROM "
                        && (before.ends_with("EXTRACT(EPOCH ")
                            || before.to_uppercase().ends_with("EXTRACT(YEAR ")
                            || before.to_uppercase().ends_with("EXTRACT(MONTH ")
                            || before.to_uppercase().ends_with("EXTRACT(DAY "))
                    {
                        continue;
                    }
                    let after = cleaned[i + kw.len()..].trim_start();
                    let quoted = after.starts_with('"');
                    let name: String = after
                        .trim_start_matches('"')
                        .chars()
                        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                        .collect();
                    if name.is_empty()
                        || matches!(
                            name.as_str(),
                            // "OR"/"ON" = trigger event list
                            // (BEFORE INSERT OR UPDATE ON <table>),
                            // not an UPDATE target.
                            "SET" | "SELECT" | "LATERAL" | "OF" | "OR" | "ON" | "k"
                            | "customer"
                            // "STDIN" = COPY ... FROM STDIN, not a table.
                            | "STDIN"
                            // Deliberately nonexistent tables in
                            // ecomate-migrate proof fixtures.
                            | "missing_table" | "role_permissions"
                        )
                        || name.starts_with("pg_")
                        || name == "information_schema"
                    {
                        continue;
                    }
                    // Function call or CTE definition/reference.
                    let rest = after[name.len() + usize::from(quoted) * 2..].trim_start();
                    if !quoted && rest.starts_with('(') {
                        continue;
                    }
                    if cleaned.contains(&format!("{name} AS ("))
                        || cleaned.contains(&format!("\"{name}\" AS ("))
                    {
                        continue;
                    }
                    // Prose/comments: unquoted lowercase single
                    // words are not table references.
                    if !quoted
                        && !name.chars().next().is_some_and(|c| c.is_ascii_uppercase())
                        && !name.contains('_')
                        && !known.contains(name.as_str())
                    {
                        continue;
                    }
                    seen += 1;
                    let exact = if quoted {
                        name.clone()
                    } else {
                        name.to_lowercase()
                    };
                    if !known.contains(exact.as_str()) {
                        bad.push(format!("{}: {name} (quoted={quoted})", f.display()));
                    }
                }
            }
        }
        assert!(seen > 1000, "sweep must see table refs, saw {seen}");
        assert!(
            bad.is_empty(),
            "unknown/wrong-case tables:\n{}",
            bad.join("\n")
        );
    }

    /// Top-level argument counts of every literal
    /// jsonb_build_object call in `src` (nested calls counted
    /// separately, quotes honoured, Rust-escaped quotes folded).
    fn jsonb_arg_counts(src: &str) -> Vec<usize> {
        let cleaned = src.replace("\\\"", "\"");
        let bytes = cleaned.as_bytes();
        let needle = b"jsonb_build_object(";
        let mut out = Vec::new();
        let mut i = 0;
        while i + needle.len() <= bytes.len() {
            if &bytes[i..i + needle.len()] != needle {
                i += 1;
                continue;
            }
            let mut k = i + needle.len();
            let mut depth = 1usize;
            let mut commas = 0usize;
            let mut quote: Option<u8> = None;
            while k < bytes.len() && depth > 0 {
                let c = bytes[k];
                match quote {
                    Some(q) => {
                        if c == q {
                            // SQL '' escape inside a literal.
                            if q == b'\'' && bytes.get(k + 1) == Some(&b'\'') {
                                k += 1;
                            } else {
                                quote = None;
                            }
                        }
                    }
                    None => match c {
                        b'\'' | b'"' => quote = Some(c),
                        b'(' => depth += 1,
                        b')' => depth -= 1,
                        b',' if depth == 1 => commas += 1,
                        _ => {}
                    },
                }
                k += 1;
            }
            out.push(commas + 1);
            i += needle.len();
        }
        out
    }

    /// Postgres caps function arguments at 100: a row object
    /// with more than 50 key/value pairs in one call fails at
    /// plan time for every tenant (orders list, 2026-12-26).
    /// Wide objects must merge chunked calls with `||`.
    /// Spec-generated calls show as one placeholder argument
    /// here; their builders chunk (rowjson::obj_json).
    #[test]
    fn jsonb_build_object_arg_cap_sweep() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
        let mut files = Vec::new();
        rs_files(&root.join("crates"), &mut files);
        rs_files(&root.join("bins"), &mut files);
        assert!(files.len() > 500, "sweep must see sources");
        let mut bad = Vec::new();
        let mut seen = 0usize;
        for f in &files {
            if f.ends_with("ddl_guard.rs") {
                continue;
            }
            let src = std::fs::read_to_string(f).unwrap_or_default();
            for n in jsonb_arg_counts(&src) {
                seen += 1;
                if n > 100 {
                    bad.push(format!("{}: {n} arguments", f.display()));
                }
            }
        }
        assert!(seen > 100, "sweep must see calls, saw {seen}");
        assert!(
            bad.is_empty(),
            "jsonb_build_object over Postgres 100-arg cap:\n{}",
            bad.join("\n")
        );
    }
}
