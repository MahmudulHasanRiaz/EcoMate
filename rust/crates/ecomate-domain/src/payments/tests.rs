#![allow(clippy::unwrap_used)]
//! Fixture tests beside the logic.

use super::{errors::*, model::*, rules::*};

fn base() -> CreatePaymentInput {
    CreatePaymentInput {
        amount_poisha: 50_000,
        is_staff: false,
        has_notes: false,
        gateway_known: true,
        gateway_is_manual: true,
        staff_auto_verified: false,
        has_account: true,
        has_transaction_id: true,
        partial_first_leg: None,
    }
}

#[test]
fn manual_customer_proof_is_pending() {
    assert_eq!(
        create_payment_status(&base()).unwrap(),
        PaymentStatus::Pending
    );
}

#[test]
fn staff_auto_verified_and_api_gateway_are_paid() {
    let mut i = base();
    i.is_staff = true;
    i.staff_auto_verified = true;
    assert_eq!(create_payment_status(&i).unwrap(), PaymentStatus::Paid);
    let mut i = base();
    i.gateway_is_manual = false; // bKash PGW / PipraPay API leg
    assert_eq!(create_payment_status(&i).unwrap(), PaymentStatus::Paid);
}

#[test]
fn create_guards() {
    let mut i = base();
    i.amount_poisha = 0;
    assert_eq!(create_payment_status(&i), Err(PaymentError::ZeroAmount));
    let mut i = base();
    i.amount_poisha = -100;
    assert_eq!(
        create_payment_status(&i),
        Err(PaymentError::NegativeNeedsNotes)
    );
    i.has_notes = true;
    i.has_transaction_id = true;
    assert!(create_payment_status(&i).is_ok());
    let mut i = base();
    i.has_transaction_id = false;
    assert_eq!(
        create_payment_status(&i),
        Err(PaymentError::PendingNeedsTransactionId)
    );
    let mut i = base();
    i.has_account = false;
    assert_eq!(
        create_payment_status(&i),
        Err(PaymentError::ManualAccountRequired)
    );
    let mut i = base();
    i.partial_first_leg = Some((60_000, true));
    assert_eq!(
        create_payment_status(&i),
        Err(PaymentError::PartialFirstLegTooSmall)
    );
}

#[test]
fn verify_state_machine() {
    assert_eq!(
        verify_transition(PaymentStatus::Pending, PaymentStatus::Paid),
        Ok(true)
    );
    // Double-verify: not first PAID again (grant exactly-once).
    assert_eq!(
        verify_transition(PaymentStatus::Paid, PaymentStatus::Paid),
        Ok(false)
    );
    assert_eq!(
        verify_transition(PaymentStatus::Void, PaymentStatus::Paid),
        Err(PaymentError::VoidTerminal)
    );
    assert_eq!(
        verify_transition(PaymentStatus::Pending, PaymentStatus::Pending),
        Err(PaymentError::OnlyPaidOrFailedVerifiable)
    );
}

#[test]
fn order_status_and_overpay_exact_poisha() {
    assert_eq!(
        order_payment_status(0, 100_000),
        OrderPaymentStatus::PaymentPending
    );
    assert_eq!(
        order_payment_status(99_999, 100_000),
        OrderPaymentStatus::PartialPaid
    );
    assert_eq!(
        order_payment_status(100_000, 100_000),
        OrderPaymentStatus::Paid
    );
    // Paid 90_000 before, new 25_000, total 100_000 -> grant 15_000.
    assert_eq!(overpay_grant_poisha(90_000, 25_000, 100_000), 15_000);
    assert_eq!(overpay_grant_poisha(110_000, 5_000, 100_000), 5_000);
    assert_eq!(overpay_grant_poisha(0, 50_000, 100_000), 0);
}

#[test]
fn dedupe_conflict() {
    assert!(dedupe_decision(50_000, 50_000).is_ok());
    assert_eq!(
        dedupe_decision(50_000, 50_001),
        Err(PaymentError::IdempotencyAmountConflict)
    );
}

#[test]
fn gateway_visibility_surfaces() {
    let admin_only = GatewayVisibility {
        enabled: true,
        show_on_storefront: false,
        show_on_pos: false,
        show_on_admin: true,
        entitled: true,
        configured: true,
    };
    assert!(!gateway_visible(&admin_only, GatewaySurface::Storefront));
    assert!(!gateway_visible(&admin_only, GatewaySurface::Pos));
    assert!(gateway_visible(&admin_only, GatewaySurface::AdminForm));
    // Unconfigured PipraPay hidden everywhere; unentitled too.
    let mut v = admin_only;
    v.show_on_storefront = true;
    v.configured = false;
    assert!(!gateway_visible(&v, GatewaySurface::Storefront));
    v.configured = true;
    v.entitled = false;
    assert!(!gateway_visible(&v, GatewaySurface::Storefront));
}
