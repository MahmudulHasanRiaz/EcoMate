//! Golden tests from Node courier-status-mapper/settle-guard/
#![allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
//! address-format/getCollectableAmount semantics.

use super::model::{CollectableInput, DispatchStatus, courier_address_limit, is_supported_courier};
use super::rules::{
    collectable_poisha, format_courier_address, is_unsettled_courier_status,
    map_courier_return_signal, map_courier_status, map_steadfast_return_status,
    normalize_courier_key, normalize_invoice_for_compare, sanitize_courier_text,
};

#[test]
fn supported_couriers_exact_lowercase() {
    assert!(is_supported_courier("steadfast"));
    assert!(!is_supported_courier("Steadfast"));
    assert!(!is_supported_courier("ecourier"));
    assert_eq!(courier_address_limit("pathao"), 220);
    assert_eq!(courier_address_limit("carrybee"), 200);
    assert_eq!(courier_address_limit("unknown"), 490);
}

#[test]
fn exact_status_map_and_record_only_nulls() {
    assert_eq!(
        map_courier_status("steadfast", Some("delivered")),
        Some(DispatchStatus::Delivered)
    );
    // approval_pending exact entries: rider word, never DELIVERED.
    assert_eq!(
        map_courier_status("steadfast", Some("delivered_approval_pending")),
        Some(DispatchStatus::AssignedToRider)
    );
    assert_eq!(
        map_courier_status("steadfast", Some("partial_delivered_approval_pending")),
        Some(DispatchStatus::Partial)
    );
    assert_eq!(map_courier_status("steadfast", Some("exceptional")), None);
    assert_eq!(map_courier_status("steadfast", Some("unknown")), None);
    // Pickup-stage hold is record-only, never HOLD.
    assert_eq!(
        map_courier_status("pathao", Some("order.pickup-on-hold")),
        None
    );
    assert_eq!(map_courier_status("pathao", Some("Pickup On Hold")), None);
    assert_eq!(
        map_courier_status("pathao", Some("order.on-hold")),
        Some(DispatchStatus::Hold)
    );
    assert_eq!(
        map_courier_status("pathao", Some("order.pickup-failed")),
        Some(DispatchStatus::PickupFailed)
    );
    assert_eq!(
        map_courier_status("pathao", Some("order.delivery-failed")),
        None
    );
    assert_eq!(
        map_courier_status("redx", Some("ready-for-delivery")),
        Some(DispatchStatus::AssignedToRider)
    );
    assert_eq!(
        map_courier_status("carrybee", Some("order.paid")),
        Some(DispatchStatus::Delivered)
    );
    // Rule 25: returned caps at RETURN_PENDING.
    assert_eq!(
        map_courier_status("steadfast", Some("returned")),
        Some(DispatchStatus::ReturnPending)
    );
}

#[test]
fn keyword_fallback_and_guards() {
    assert_eq!(
        map_courier_status("steadfast", Some("Partially Delivered")),
        Some(DispatchStatus::Partial)
    );
    assert_eq!(
        map_courier_status("pathao", Some("delivery failed badly")),
        None
    );
    assert_eq!(
        map_courier_status("pathao", Some("delivered_approval_pending")),
        None
    );
    assert_eq!(map_courier_status("redx", Some("pickup hold at hub")), None);
    assert_eq!(
        map_courier_status("redx", Some("at central warehouse")),
        Some(DispatchStatus::InTransit)
    );
    assert_eq!(map_courier_status("redx", Some("")), None);
    assert_eq!(map_courier_status("redx", None), None);
    assert_eq!(
        map_courier_status("unknown-courier", Some("delivered")),
        Some(DispatchStatus::Delivered)
    );
}

#[test]
fn settle_guard_and_return_signals() {
    assert!(is_unsettled_courier_status(Some("exceptional")));
    assert!(is_unsettled_courier_status(Some(
        "delivered_approval_pending"
    )));
    assert!(!is_unsettled_courier_status(Some("delivered")));
    assert!(!is_unsettled_courier_status(None));

    let m = map_steadfast_return_status(Some("partial_delivered_return_received"))
        .expect("return mapping");
    assert_eq!(m.dispatch_status, DispatchStatus::Partial);
    assert_eq!(m.advance_order, Some("Partial"));
    assert!(m.reconcile_stock);
    assert!(map_steadfast_return_status(Some("delivered")).is_none());

    let s = map_courier_return_signal("steadfast", Some("return_request")).expect("signal");
    assert!(!s.create_if_missing);
    let s = map_courier_return_signal("redx", Some("returned")).expect("signal");
    assert_eq!(s.stage, "DELIVERED");
    assert!(s.create_if_missing);
    let s = map_courier_return_signal("steadfast", Some("partial_delivered_return_received"))
        .expect("signal");
    assert_eq!(s.kind, "PARTIAL");
    assert!(!s.create_if_missing);
    assert!(map_courier_return_signal("pathao", Some("delivered")).is_none());
}

#[test]
fn sanitize_and_normalize() {
    assert_eq!(
        sanitize_courier_text(Some("a{b};c<d>e$f"), 100),
        "a b  c d e f"
    );
    assert_eq!(sanitize_courier_text(Some("  hello world  "), 5), "hello");
    assert_eq!(sanitize_courier_text(None, 100), "");
    assert_eq!(normalize_courier_key(Some("  ABC123 "), 100), "abc123");
    assert_eq!(normalize_invoice_for_compare(Some("  ORD-1 ")), "ORD-1");
}

#[test]
fn address_format_dedupes() {
    assert_eq!(
        format_courier_address(&[
            Some("House 1, Road 2"),
            Some("Mirpur"),
            Some("mirpur"),
            Some("Dhaka"),
            None,
            Some("1216"),
            Some(""),
        ])
        .as_deref(),
        Some("House 1, Road 2, Mirpur, Dhaka, 1216")
    );
    assert_eq!(format_courier_address(&[None, Some("  ")]), None);
}

#[test]
fn collectable_poisha_exact() {
    let base = CollectableInput {
        total_poisha: 100_050,
        ..Default::default()
    };
    assert_eq!(collectable_poisha(&base), 100_050);
    assert_eq!(
        collectable_poisha(&CollectableInput {
            payment_status_paid: true,
            ..base
        }),
        0
    );
    assert_eq!(
        collectable_poisha(&CollectableInput {
            payment_option: Some("FULL_PAYMENT"),
            ..base
        }),
        0
    );
    assert_eq!(
        collectable_poisha(&CollectableInput {
            paid_sum_poisha: 40_000,
            ..base
        }),
        60_050
    );
    // Overpaid clamps at 0, never negative COD.
    assert_eq!(
        collectable_poisha(&CollectableInput {
            paid_sum_poisha: 200_000,
            ..base
        }),
        0
    );
    assert_eq!(
        collectable_poisha(&CollectableInput {
            payment_option: Some("PARTIAL_PAYMENT"),
            partial_amount_poisha: Some(30_000),
            ..base
        }),
        70_050
    );
    // partialAmount 0 is Node-falsy: full total.
    assert_eq!(
        collectable_poisha(&CollectableInput {
            payment_option: Some("PARTIAL_PAYMENT"),
            partial_amount_poisha: Some(0),
            ..base
        }),
        100_050
    );
}
