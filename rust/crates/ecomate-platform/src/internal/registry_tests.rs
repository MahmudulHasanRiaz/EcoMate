#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
//! Golden tests for registry computation (Node shapes).

use super::*;

fn v(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| s.to_string()).collect()
}

#[test]
fn sanitize_preserves_order_and_dupes_strips_forbidden() {
    assert_eq!(
        sanitize_blocked_areas(&v(&["products", "orders", "pos", "products", "nope"])),
        v(&["products", "pos", "products"])
    );
}

#[test]
fn blocked_areas_grace_rules() {
    let cfg = BlockingSlice {
        mode: "grace_then_block".into(),
        blocked_areas: v(&["pos"]),
        pos_grace_orders: None,
    };
    // Not past due: never blocked.
    assert!(resolve_blocked_areas(Some("ACTIVE"), Some("ACTIVE"), None, &cfg, 100).is_empty());
    // Tenant status alone past due, no grace: blocked.
    assert_eq!(
        resolve_blocked_areas(None, Some("past_due"), None, &cfg, 100),
        v(&["pos"])
    );
    // In grace: open; after grace: blocked; boundary now==end open.
    assert!(resolve_blocked_areas(Some("PAST_DUE"), None, Some(200), &cfg, 200).is_empty());
    assert_eq!(
        resolve_blocked_areas(Some("PAST_DUE"), None, Some(200), &cfg, 201),
        v(&["pos"])
    );
    let immediate = BlockingSlice {
        mode: "block_immediately".into(),
        ..cfg
    };
    assert_eq!(
        resolve_blocked_areas(Some("PAST_DUE"), None, Some(999), &immediate, 100),
        v(&["pos"])
    );
}

#[test]
fn blocking_config_precedence() {
    let plan = BlockingSlice {
        mode: "block_immediately".into(),
        blocked_areas: v(&["pos", "orders"]),
        pos_grace_orders: Some(5),
    };
    let resolved = resolve_blocking_config(Some(&plan), None);
    assert_eq!(resolved.blocked_areas, v(&["pos"]));
    assert_eq!(resolved.pos_grace_orders, Some(5));
    let resolved = resolve_blocking_config(Some(&plan), Some(("weird", &v(&["products"]))));
    assert_eq!(resolved.mode, "grace_then_block");
    assert_eq!(resolved.pos_grace_orders, None);
}

#[test]
fn limit_merge_override_and_addon_raise_only() {
    let plan = json!({"products": 100, "staff_users": 5, "future_key": 7});
    let merged = merge_plan_limits(
        &plan,
        &[
            ("products".into(), json!(50)),
            ("unknown".into(), json!(1)),
            ("staff_users".into(), json!(-1)),
        ],
    );
    assert_eq!(merged["products"], 50);
    assert_eq!(merged["staff_users"], 5);
    assert_eq!(merged["future_key"], 7);
    // Add-on raises finite cap x quantity; absent key stays absent
    // (unlimited never capped); smaller grant never lowers.
    let merged = merge_addon_limits(
        merged,
        &[
            (json!({"products": 30, "warehouses": 9}), Some(2.0)),
            (json!({"products": 10}), None),
        ],
    );
    assert_eq!(merged["products"], 60);
    assert!(merged.get("warehouses").is_none());
}

#[test]
fn effective_pricing_fallback_overrides_rate_tier() {
    // Legacy version pricing {}: baseFee falls back to price column.
    let out = effective_pricing(Some(("999.00", Some("BDT"), &json!({}))), &[], &[]);
    assert_eq!(out["baseFee"], 999);
    assert_eq!(out["ratePerUnit"], Value::Null);
    // No plan version: all null, currency BDT.
    let out = effective_pricing(None, &[], &[]);
    assert_eq!(out["baseFee"], Value::Null);
    assert_eq!(out["currency"], "BDT");
    let pricing = json!({
        "baseFee": {"amount": 500, "currency": "BDT"},
        "metering": {"metric": "orders_per_month", "included": 100,
                     "ratePerUnit": 2, "minimumMonthly": 300}
    });
    // Rate tier oldest-first latest wins, then override wins over it;
    // negative override skipped.
    let out = effective_pricing(
        Some(("500", None, &pricing)),
        &[
            ("per_order_rate".into(), "1.5".into()),
            ("minimum_monthly".into(), "-5".into()),
            ("base_fee".into(), "750.25".into()),
        ],
        &[3.0, 2.5],
    );
    assert_eq!(out["baseFee"], 750.25);
    assert_eq!(out["ratePerUnit"], 1.5);
    assert_eq!(out["minimumMonthly"], 300);
}

#[test]
fn pricing_slice_lenient_defaults() {
    let doc = parse_pricing_slice(&json!({
        "baseFee": {"amount": -1},
        "metering": {"included": 2.5, "ratePerUnit": "x"},
        "blocking": {"mode": "bogus", "blockedAreas": ["orders", "pos"],
                     "posGraceOrders": 3}
    }));
    assert_eq!(doc.base_fee, Some((0.0, "BDT".into())));
    let m = doc.metering.expect("metering");
    assert_eq!(m.included, 0);
    assert_eq!(m.rate_per_unit, 0.0);
    assert_eq!(m.minimum_monthly, None);
    let b = doc.blocking.expect("blocking");
    assert_eq!(b.mode, "grace_then_block");
    assert_eq!(b.blocked_areas, v(&["pos"]));
    assert_eq!(b.pos_grace_orders, Some(3));
}

fn grant(metric: &str, revoked: bool, held: &str, peak: &str) -> GrantRow {
    GrantRow {
        metric: metric.into(),
        revoked,
        deposit_held: held.into(),
        peak_monthly: peak.into(),
        reason: Some("vip".into()),
        granted_at: Some("2026-12-01T00:00:00.000Z".into()),
    }
}

#[test]
fn billing_state_postpaid_and_trusted() {
    let (postpaid, trusted) = billing_state(&[], &[]);
    assert!(!postpaid);
    assert_eq!(trusted, Value::Null);
    // Meter grant only: postpaid, no trusted.
    let (postpaid, trusted) = billing_state(&[grant("orders_per_month", false, "0", "0")], &[]);
    assert!(postpaid);
    assert_eq!(trusted, Value::Null);
    // Star grant + unpaid deposit invoices (applied skipped).
    let meta = vec![
        json!({"trustedDepositAmount": 100.005}),
        json!({"trustedDepositAmount": 50, "trustedDepositAppliedAt": "2026-12-02"}),
        json!({"trustedDepositAmount": -20}),
    ];
    let (postpaid, trusted) = billing_state(&[grant("*", false, "2000.00", "3500.50")], &meta);
    assert!(postpaid);
    assert_eq!(trusted["enabled"], true);
    assert_eq!(trusted["depositHeld"], 2000);
    assert_eq!(trusted["requiredDeposit"], 3500.5);
    assert_eq!(trusted["unpaidDepositDue"], 100.01);
    // Revoked star with held deposit still published, enabled false;
    // revoked + nothing held -> null, not postpaid.
    let (postpaid, trusted) = billing_state(&[grant("*", true, "10", "10")], &[]);
    assert!(!postpaid);
    assert_eq!(trusted["enabled"], false);
    let (_, trusted) = billing_state(&[grant("*", true, "0", "10")], &[]);
    assert_eq!(trusted, Value::Null);
}

#[test]
fn quota_and_settings_pos_grace() {
    let q = quota_state(true, None, None, None, None, 10.0, false);
    assert_eq!(q["postpaid"], true);
    assert_eq!(q["included"], Value::Null);
    let metering = MeteringSlice {
        included: 0,
        rate_per_unit: 2.0,
        minimum_monthly: None,
    };
    let q = quota_state(
        false,
        Some(&metering),
        Some("2026-12-01T00:00:00.000Z"),
        None,
        Some(3),
        10.0,
        false,
    );
    assert_eq!(q["included"], 0);
    assert_eq!(q["posGraceOrders"], 3);
    assert_eq!(settings_pos_grace(&json!({"posGraceOrders": "7"})), 7.0);
    assert_eq!(settings_pos_grace(&json!({})), 10.0);
    assert_eq!(settings_pos_grace(&Value::Null), 10.0);
}
