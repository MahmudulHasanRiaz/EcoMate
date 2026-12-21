//! Settlement types. Money = integer poisha (i128) at rest; Decimal
//! only for percent intermediates, rounded once HALF_UP 2dp
//! (DEC-13). Node evidence: main 69d487c commission-math.ts,
//! courier-settlement/economics.ts, reconciliation/{matcher,rules}.ts,
//! customer-credit.service.ts, common/finance/order-due.ts.

use rust_decimal::Decimal;

/// Commissionable purposes (Node COMMISSIONABLE_PURPOSES).
pub const COMMISSIONABLE_PURPOSES: [&str; 6] = [
    "Confirmed",
    "Packed",
    "Shipping",
    "Delivered",
    "Returned",
    "Cancelled",
];

/// Supported couriers for settlement finance rules. Node:
/// SUPPORTED_COURIERS in courier-manager/courier-status-mapper
/// (Pathao/Steadfast/RedX/Carrybee per inventory); exact string
/// casing unverified — verify before staging tick.
pub const SUPPORTED_COURIERS: [&str; 4] = ["pathao", "steadfast", "redx", "carrybee"];

/// Finance-rule net computation kinds (Node allowlist).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NetRule {
    /// Use declared net field.
    DeclaredField,
    /// collected - charges.
    CollectedMinusCharges,
    /// Billing amount when no collection.
    BillingWhenNoCollection,
    /// Sum of components.
    ComponentSum,
}

impl NetRule {
    /// Parse Node string; None = invalid (400 in Node).
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "declared_field" => Some(Self::DeclaredField),
            "collected_minus_charges" => Some(Self::CollectedMinusCharges),
            "billing_when_no_collection" => Some(Self::BillingWhenNoCollection),
            "component_sum" => Some(Self::ComponentSum),
            _ => None,
        }
    }
}

/// Commission amount kind (Node CommissionAmountType).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AmountType {
    /// Fixed taka per qualifying order.
    Fixed,
    /// Percent of basis amount.
    Percentage,
}

/// Value basis for percentage commission.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ValueBasis {
    /// Order total (canonical default; any non-'subtotal' in Node).
    OrderTotal,
    /// Subtotal excluding shipping.
    Subtotal,
}

impl ValueBasis {
    /// Node: only exact 'subtotal' selects subtotal.
    pub fn parse(s: &str) -> Self {
        if s == "subtotal" {
            Self::Subtotal
        } else {
            Self::OrderTotal
        }
    }
}

/// Commission rule money fields (exact decimals from pg numeric).
#[derive(Debug, Clone)]
pub struct CommissionRule {
    /// Fixed amount or percent value.
    pub amount_type: AmountType,
    /// Amount / percent.
    pub amount: Decimal,
    /// Basis selector.
    pub value_basis: ValueBasis,
    /// Per-order amount gate.
    pub min_order_amount: Option<Decimal>,
    /// Per-order cap.
    pub cap_per_order: Option<Decimal>,
}

/// Commission calculation result (poisha-exact).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CommissionResult {
    /// Earned amount, poisha.
    pub amount_poisha: i128,
    /// Basis amount, poisha.
    pub source_poisha: i128,
    /// Cap was applied.
    pub cap_applied: bool,
}

/// Threshold period (Dhaka calendar buckets).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThresholdPeriod {
    /// Daily.
    Daily,
    /// ISO weekly.
    Weekly,
    /// Monthly.
    Monthly,
    /// Yearly.
    Yearly,
}

/// Expected-COD source tag (Node ExpectedCodSource).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExpectedCodSource {
    /// Derived from payments.
    CashPayments,
    /// No payment rows: order total fallback.
    OrderTotalFallback,
    /// Not collectable.
    NotCod,
}

/// One payment row fact for derived-due / expected-COD.
#[derive(Debug, Clone)]
pub struct PaymentFact {
    /// Amount poisha.
    pub amount_poisha: i128,
    /// Gateway code.
    pub gateway_code: String,
    /// Status string (PAID counts).
    pub status: String,
    /// Applied credit poisha.
    pub applied_credit_poisha: i128,
}

/// Order facts for expected COD.
#[derive(Debug, Clone)]
pub struct ExpectedCodOrder {
    /// paymentOptionType.
    pub payment_option_type: Option<String>,
    /// paymentStatus.
    pub payment_status: Option<String>,
    /// Trashed.
    pub trashed: bool,
    /// Status name.
    pub status_name: Option<String>,
    /// Raw courier status.
    pub courier_status: Option<String>,
    /// Total poisha.
    pub total_poisha: i128,
    /// Payment rows.
    pub payments: Vec<PaymentFact>,
}

/// Expected COD result.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExpectedCod {
    /// Value poisha.
    pub value_poisha: i128,
    /// Source.
    pub source: ExpectedCodSource,
}

/// Row identifier fields for matching.
#[derive(Debug, Clone, Default)]
pub struct MatchIdentifier {
    /// Consignment id.
    pub consignment_id: Option<String>,
    /// Display id.
    pub display_id: Option<String>,
    /// Tracking code.
    pub tracking_code: Option<String>,
}

/// Identifier precedence field.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IdentifierField {
    /// consignmentId.
    ConsignmentId,
    /// displayId.
    DisplayId,
    /// trackingCode.
    TrackingCode,
    /// orderId (alias of displayId in Node matcher).
    OrderId,
}

/// Dispatch reference in match indexes.
#[derive(Debug, Clone)]
pub struct DispatchRef {
    /// Dispatch id.
    pub id: String,
    /// Order id.
    pub order_id: Option<String>,
    /// Booking account; None = legacy/default, never guessed.
    pub credential_set_id: Option<String>,
}

/// Match method (Node MatchMethod strings).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MatchMethod {
    /// BY_CONSIGNMENT.
    ByConsignment,
    /// BY_ORDER_DISPLAYID.
    ByOrderDisplayId,
    /// BY_ORDER_EXTERNALID.
    ByOrderExternalId,
    /// BY_TRACKING.
    ByTracking,
    /// NONE.
    None,
}

impl MatchMethod {
    /// Node wire string.
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::ByConsignment => "BY_CONSIGNMENT",
            Self::ByOrderDisplayId => "BY_ORDER_DISPLAYID",
            Self::ByOrderExternalId => "BY_ORDER_EXTERNALID",
            Self::ByTracking => "BY_TRACKING",
            Self::None => "NONE",
        }
    }
}

/// Match outcome.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MatchResult {
    /// Matched order.
    pub order_id: Option<String>,
    /// Matched dispatch.
    pub dispatch_id: Option<String>,
    /// Booking account tag.
    pub credential_set_id: Option<String>,
    /// Method.
    pub method: MatchMethod,
    /// Via: dispatch/order/displayId/external/tracking field label.
    pub via: Option<&'static str>,
}

/// Finding severity.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Severity {
    /// Blocking.
    Red,
    /// Warning; blocks until ack when requireWarningAck.
    Yellow,
}

/// Reconciliation rule context (money in poisha).
#[derive(Debug, Clone, Default)]
pub struct RuleContext {
    /// Row class (DATA/...).
    pub row_class: Option<String>,
    /// Row kind.
    pub row_kind: Option<String>,
    /// Has identifier.
    pub has_identifier: Option<bool>,
    /// Matched.
    pub matched: Option<bool>,
    /// Residual poisha.
    pub residual_poisha: Option<i128>,
    /// Residual threshold poisha (default 100 taka).
    pub residual_threshold_poisha: Option<i128>,
    /// Arithmetic delta poisha.
    pub arithmetic_delta_poisha: Option<i128>,
    /// Arithmetic tolerance poisha (default 1 taka).
    pub arithmetic_tolerance_poisha: Option<i128>,
    /// Expected COD poisha.
    pub expected_cod_poisha: Option<i128>,
    /// Gross collected poisha.
    pub gross_collected_poisha: Option<i128>,
    /// COD position poisha.
    pub cod_position_poisha: Option<i128>,
    /// Duplicate settlement.
    pub duplicate_settlement: bool,
    /// Expected COD divergence.
    pub expected_cod_divergence: bool,
}

/// One reconciliation finding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Finding {
    /// Rule id.
    pub id: &'static str,
    /// Severity.
    pub severity: Severity,
    /// Blocking finalization.
    pub blocking: bool,
}
