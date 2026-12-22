use super::errors::ReturnsError;
use super::model::RefundBasis;
use super::rules::{refundable_poisha, validate_refund};

#[test]
fn ceiling_exact_poisha() {
    let b = RefundBasis {
        paid_poisha: 100_050,
        already_refunded_poisha: 20_025,
        return_shipping_poisha: 6_000,
    };
    assert_eq!(refundable_poisha(b), 74_025);
    assert!(validate_refund(b, 74_025).is_ok());
    assert_eq!(
        validate_refund(b, 74_026),
        Err(ReturnsError::ExceedsRefundable)
    );
    assert_eq!(validate_refund(b, 0), Err(ReturnsError::NonPositive));
}

#[test]
fn ceiling_floors_at_zero() {
    let b = RefundBasis {
        paid_poisha: 100,
        already_refunded_poisha: 200,
        return_shipping_poisha: 0,
    };
    assert_eq!(refundable_poisha(b), 0);
}
