//! Provisioning + pricing + billing: pure money/state logic
//! (Batch 5 lane B). Node evidence (main 69d487c):
//! platform-api billing/{billing,invoice}.service.ts,
//! billing-dates.ts, trusted-postpaid.ts, pricing/pricing-engine.ts,
//! pricing/{blocking,ceilings}.ts, backend provisioning/
//! tenant-bootstrap.service.ts. Payment-pending whole-tenant gate
//! and 0-coupon auto-approve per Boss 2026-12-14.

pub mod errors;
pub mod model;
pub mod rules;
#[cfg(test)]
mod tests;

pub use errors::BillingError;
pub use model::{
    BillingInterval, CouponDuration, CouponKind, EngineLine, FeaturePeriod, FeaturePrice,
    InvoiceBalance, InvoiceKind, InvoiceLine, InvoiceStatus, InvoiceTotals, Metering, Poisha,
    PricedLimit, ProofStatus, ProvisionStep, ResolvedAddOn, SubscriptionStatus,
};
pub use rules::{
    BLOCKABLE_AREAS, CeilingState, EngineInput, FORBIDDEN_BLOCKING_AREAS, FinancialCeilings,
    TrustedMonthEnd, activation_after_settle, add_interval, apply_open_credit, blocked_areas,
    ceiling_state, compute_pricing, coupon_discount, fee_for_plan_period, financial_ceilings,
    invoice_balance, invoice_totals, next_provision_step, period_days_of, review_proof,
    rollback_allowed, sanitize_blocked_areas, settle, to_poisha, trusted_month_end,
    validate_coupon, whole_days_between,
};
