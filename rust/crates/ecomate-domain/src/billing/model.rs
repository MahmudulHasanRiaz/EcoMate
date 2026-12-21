//! Billing value types. Money is integer poisha (i128); rates are
//! exact Decimal. Node float round2 is never replicated.

use rust_decimal::Decimal;

/// Exact money amount in poisha (1 BDT = 100 poisha).
pub type Poisha = i128;

/// Billing interval (Node BillingIntervalValue).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BillingInterval {
    /// Calendar month, day clamped (Jan 31 -> Feb 28).
    Monthly,
    /// Calendar year, day clamped.
    Yearly,
    /// Fixed day count (min 1, default 30).
    Custom,
    /// Add-on one-time: no recurring period, end = start.
    OneTime,
}

/// Invoice status (Node INVOICE_STATUSES).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InvoiceStatus {
    /// Not yet issued.
    Draft,
    /// Issued, awaiting settlement.
    Open,
    /// Fully settled (payments + applied credit >= total).
    Paid,
    /// Voided.
    Void,
    /// Written off.
    Uncollectible,
}

impl InvoiceStatus {
    /// Parse Node status string; unknown is an error, never a guess.
    pub fn parse(raw: &str) -> Result<Self, super::errors::BillingError> {
        match raw.to_ascii_uppercase().as_str() {
            "DRAFT" => Ok(Self::Draft),
            "OPEN" => Ok(Self::Open),
            "PAID" => Ok(Self::Paid),
            "VOID" => Ok(Self::Void),
            "UNCOLLECTIBLE" => Ok(Self::Uncollectible),
            _ => Err(super::errors::BillingError::UnknownInvoiceStatus),
        }
    }
    /// Node wire label.
    pub fn label(self) -> &'static str {
        match self {
            Self::Draft => "DRAFT",
            Self::Open => "OPEN",
            Self::Paid => "PAID",
            Self::Void => "VOID",
            Self::Uncollectible => "UNCOLLECTIBLE",
        }
    }
}

/// Invoice kind (Node INVOICE_KINDS). Only subscription-linked
/// SUBSCRIPTION/METERED/MANUAL extend a subscription on PAID;
/// ONE_TIME and TOPUP never do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InvoiceKind {
    /// Plan subscription.
    Subscription,
    /// One-time purchase.
    OneTime,
    /// Metered usage.
    Metered,
    /// Operator-created.
    Manual,
    /// Email/SMS credit top-up.
    Topup,
}

impl InvoiceKind {
    /// Whether PAID may extend the subscription.
    pub fn extends_subscription(self) -> bool {
        matches!(self, Self::Subscription | Self::Metered | Self::Manual)
    }
}

/// Manual payment proof status (Node PROOF_STATUSES).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProofStatus {
    /// Awaiting operator review; tenant stays gated.
    Pending,
    /// Approved: payment recorded, invoice settled.
    Approved,
    /// Rejected: no payment, tenant stays gated.
    Rejected,
}

impl ProofStatus {
    /// Parse Node status string.
    pub fn parse(raw: &str) -> Result<Self, super::errors::BillingError> {
        match raw.to_ascii_uppercase().as_str() {
            "PENDING" => Ok(Self::Pending),
            "APPROVED" => Ok(Self::Approved),
            "REJECTED" => Ok(Self::Rejected),
            _ => Err(super::errors::BillingError::UnknownProofStatus),
        }
    }
}

/// Subscription status (Node SUBSCRIPTION_STATUSES).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubscriptionStatus {
    /// Free trial.
    Trial,
    /// Active paid.
    Active,
    /// Past due (grace/blocking rules apply).
    PastDue,
    /// Manual/cash payment awaiting approval: whole tenant gated.
    PaymentPending,
    /// Suspended wholesale.
    Suspended,
    /// Cancelled.
    Cancelled,
    /// Expired.
    Expired,
}

impl SubscriptionStatus {
    /// Parse Node status string.
    pub fn parse(raw: &str) -> Result<Self, super::errors::BillingError> {
        match raw.to_ascii_uppercase().as_str() {
            "TRIAL" => Ok(Self::Trial),
            "ACTIVE" => Ok(Self::Active),
            "PAST_DUE" => Ok(Self::PastDue),
            "PAYMENT_PENDING" => Ok(Self::PaymentPending),
            "SUSPENDED" => Ok(Self::Suspended),
            "CANCELLED" => Ok(Self::Cancelled),
            "EXPIRED" => Ok(Self::Expired),
            _ => Err(super::errors::BillingError::UnknownSubscriptionStatus),
        }
    }
    /// Whole-tenant gate: PAYMENT_PENDING/SUSPENDED/CANCELLED/EXPIRED
    /// get login + billing/setup only, no module usable (Boss
    /// 2026-12-14). PAST_DUE is area-blocking, never wholesale.
    pub fn whole_tenant_gated(self) -> bool {
        matches!(
            self,
            Self::PaymentPending | Self::Suspended | Self::Cancelled | Self::Expired
        )
    }
}

/// One invoice line input (Node InvoiceLineInput).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvoiceLine {
    /// Description shown on the invoice.
    pub description: String,
    /// Quantity (engine lines always 1; manual lines may vary).
    pub quantity: i64,
    /// Unit price in poisha.
    pub unit_price: Poisha,
}

/// Computed invoice totals, all poisha-exact.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InvoiceTotals {
    /// Sum of line amounts.
    pub subtotal: Poisha,
    /// Flat discount applied (clamped to subtotal).
    pub discount: Poisha,
    /// Tax amount.
    pub tax: Poisha,
    /// subtotal - discount + tax, never negative.
    pub total: Poisha,
}

/// Invoice balance: payments + applied credit vs total.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InvoiceBalance {
    /// Sum of recorded payments.
    pub paid: Poisha,
    /// Sum of applied credit notes.
    pub credit: Poisha,
    /// max(0, total - paid - credit).
    pub remaining: Poisha,
    /// Overpayment banked as open credit: max(0, paid+credit-total).
    pub overpayment_credit: Poisha,
}

/// Coupon kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CouponKind {
    /// Percent off (value = percent, max 100).
    Percent,
    /// Flat amount off (value = poisha).
    Fixed,
}

/// Coupon duration.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CouponDuration {
    /// Applies once.
    Once,
    /// Applies for N months (durationMonths required).
    Months,
    /// Applies forever.
    Forever,
}

/// Metered component config (Node MeteringConfig, money exact).
#[derive(Debug, Clone, PartialEq)]
pub struct Metering {
    /// Meter key, e.g. "orders", "storage_gb_months".
    pub metric: String,
    /// Included units per period (never rolls over).
    pub included: Decimal,
    /// Rate per billable unit, BDT exact (may be sub-poisha).
    pub rate_per_unit: Decimal,
    /// Minimum monthly charge in poisha, if any.
    pub minimum_monthly: Option<Poisha>,
}

/// Resolved add-on for the pricing engine.
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedAddOn {
    /// Add-on name.
    pub name: String,
    /// Base fee in poisha for its own period.
    pub base_fee: Poisha,
    /// Feature keys granted (package override matching).
    pub features: Vec<String>,
    /// Own price period; None = same as plan period.
    pub period: Option<FeaturePeriod>,
    /// CUSTOM_DAYS length.
    pub period_days: Option<i64>,
    /// Plan already includes every granted feature: never charge.
    pub included_in_package: bool,
    /// Per-tenant negotiated price: beats package/included.
    pub price_overridden: bool,
    /// Optional metered component.
    pub metering: Option<Metering>,
}

/// Feature price period.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FeaturePeriod {
    /// Monthly.
    Monthly,
    /// Yearly.
    Yearly,
    /// Custom day count.
    CustomDays,
    /// One-time, never recurs.
    OneTime,
}

/// Package feature price override.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeaturePrice {
    /// Feature key.
    pub feature_key: String,
    /// Amount in poisha.
    pub amount: Poisha,
    /// Price period.
    pub period: FeaturePeriod,
    /// CUSTOM_DAYS length.
    pub period_days: Option<i64>,
    /// Included in package (fee 0).
    pub included: bool,
}

/// Priced limit (R-5): fee per excess unit held.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PricedLimit {
    /// Limit key, e.g. "staff_users".
    pub limit_key: String,
    /// Included units.
    pub included: i64,
    /// Unit price in poisha.
    pub unit_price: Poisha,
}

/// Engine output line: quantity always 1 so total = sum of lines.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EngineLine {
    /// Description carrying rate/count for transparency.
    pub description: String,
    /// Line amount in poisha.
    pub amount: Poisha,
}

/// Provisioning saga step, in order. Ready means warm + enterable.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProvisionStep {
    /// Tenant + subscription reserved (PAYMENT_PENDING if manual).
    Reserved,
    /// Owner account created in central auth.
    OwnerCreated,
    /// Idempotent bootstrap seed applied.
    Seeded,
    /// Entitlements/registry published.
    RegistryPublished,
    /// Warm-up done: first-load cost not on the user.
    Warmed,
    /// Instantly enterable.
    Ready,
}
