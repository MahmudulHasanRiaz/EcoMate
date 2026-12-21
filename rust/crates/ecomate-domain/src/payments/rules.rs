//! Payment state machine + gateway visibility rules.

use super::errors::PaymentError;
use super::model::{
    CreatePaymentInput, GatewaySurface, GatewayVisibility, OrderPaymentStatus, PaymentStatus,
};

/// Decide initial status exactly as Node create closure.
pub fn create_payment_status(input: &CreatePaymentInput) -> Result<PaymentStatus, PaymentError> {
    if input.amount_poisha == 0 {
        return Err(PaymentError::ZeroAmount);
    }
    if input.amount_poisha < 0 && !input.has_notes {
        return Err(PaymentError::NegativeNeedsNotes);
    }
    if let Some((required, true)) = input.partial_first_leg
        && input.amount_poisha < required
    {
        return Err(PaymentError::PartialFirstLegTooSmall);
    }
    if input.is_staff && !input.gateway_known {
        return Err(PaymentError::UnknownGateway);
    }
    let is_manual = !input.gateway_known || input.gateway_is_manual;
    if is_manual && !input.is_staff && !input.has_account {
        return Err(PaymentError::ManualAccountRequired);
    }
    let status = if is_manual {
        if input.is_staff && input.staff_auto_verified {
            PaymentStatus::Paid
        } else {
            PaymentStatus::Pending
        }
    } else {
        PaymentStatus::Paid
    };
    if status == PaymentStatus::Pending && !input.has_transaction_id {
        return Err(PaymentError::PendingNeedsTransactionId);
    }
    Ok(status)
}

/// Verify transition: VOID terminal; only PAID/FAILED settable.
/// Returns whether this verify is the first PAID transition (the
/// exactly-once overpay-grant / journal trigger).
pub fn verify_transition(
    current: PaymentStatus,
    target: PaymentStatus,
) -> Result<bool, PaymentError> {
    if current == PaymentStatus::Void {
        return Err(PaymentError::VoidTerminal);
    }
    if target != PaymentStatus::Paid && target != PaymentStatus::Failed {
        return Err(PaymentError::OnlyPaidOrFailedVerifiable);
    }
    Ok(target == PaymentStatus::Paid && current != PaymentStatus::Paid)
}

/// Marginal overpay eligible for customer-credit grant: amount by which
/// this PAID payment pushes paid-before over the order total.
pub fn overpay_grant_poisha(
    paid_before_poisha: i128,
    new_paid_poisha: i128,
    order_total_poisha: i128,
) -> i128 {
    let over_before = (paid_before_poisha - order_total_poisha).max(0);
    let over_after = (paid_before_poisha + new_paid_poisha - order_total_poisha).max(0);
    over_after - over_before
}

/// Idempotency dedupe decision for an existing row with same
/// (orderId, gatewayCode, transactionId), status != VOID.
pub fn dedupe_decision(
    existing_amount_poisha: i128,
    requested_amount_poisha: i128,
) -> Result<(), PaymentError> {
    if existing_amount_poisha != requested_amount_poisha {
        return Err(PaymentError::IdempotencyAmountConflict);
    }
    Ok(())
}

/// See module doc.
pub fn order_payment_status(
    total_paid_poisha: i128,
    order_total_poisha: i128,
) -> OrderPaymentStatus {
    if total_paid_poisha <= 0 {
        OrderPaymentStatus::PaymentPending
    } else if total_paid_poisha >= order_total_poisha {
        OrderPaymentStatus::Paid
    } else {
        OrderPaymentStatus::PartialPaid
    }
}

/// See module doc.
pub fn gateway_visible(v: &GatewayVisibility, surface: GatewaySurface) -> bool {
    if !v.enabled || !v.entitled || !v.configured {
        return false;
    }
    match surface {
        GatewaySurface::Storefront => v.show_on_storefront,
        GatewaySurface::Pos => v.show_on_pos,
        GatewaySurface::AdminForm => v.show_on_admin,
    }
}
