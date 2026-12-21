//! Commissions + courier COD settlement + reconciliation +
//! customer credit: pure money logic (Batch 4 lane B).
//!
//! Node evidence (main 69d487c): commissions/commission-math.ts
//! (calculateCommissionMoney, threshold, periodKey),
//! courier-settlement/economics.ts (expectedCod, position),
//! common/finance/order-due.ts (derived due),
//! courier-settlement/reconciliation/{matcher,rules}.ts,
//! customer-credit.service.ts (marginal grant, apply clamp).
//! Money exact poisha; Node float round2 divergences reported,
//! never replicated (Boss decision).

pub mod errors;
pub mod model;
pub mod rules;
#[cfg(test)]
mod tests;

pub use errors::SettlementError;
pub use model::{
    AmountType, COMMISSIONABLE_PURPOSES, CommissionResult, CommissionRule, DispatchRef,
    ExpectedCod, ExpectedCodOrder, ExpectedCodSource, Finding, IdentifierField, MatchIdentifier,
    MatchMethod, MatchResult, NetRule, PaymentFact, RuleContext, SUPPORTED_COURIERS, Severity,
    ThresholdPeriod, ValueBasis,
};
pub use rules::{
    MatchIndexes, apply_credit_poisha, calculate_commission, cash_disbursed, cash_received,
    cod_position_poisha, collection_shortfall, derive_invoice_credential_set_id,
    derived_due_poisha, evaluate_rules, expected_cod, is_blocked, is_unsettled_courier_status,
    marginal_overpay_grant_poisha, match_row, norm_identifier, outstanding_cod,
    parse_credit_amount, payable_to_courier, period_key, remittance_shortfall, residual_poisha,
    residual_severity, threshold_qualifies, to_poisha, validate_finance_rule,
};
