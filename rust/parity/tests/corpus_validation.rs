//! Offline corpus validation (wave 19): every case loads, ids are
//! unique, routes/methods are sane, and the normalizer+diff harness
//! passes identical bodies while still catching a 1-poisha money
//! change. This is NOT Node parity — that needs staging (SEED.md).
#![allow(clippy::expect_used)]
use ecomate_parity::corpus::load_corpus;
use ecomate_parity::diff::diff_json;
use ecomate_parity::normalize::normalize;
use serde_json::json;
use std::collections::BTreeSet;
use std::path::PathBuf;

#[test]
fn corpus_cases_valid_and_money_never_normalized() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("corpus");
    let cases = load_corpus(&dir, None).expect("corpus loads");
    assert!(cases.len() >= 50, "corpus shrank: {}", cases.len());
    let mut ids = BTreeSet::new();
    let mut modules = BTreeSet::new();
    for case in &cases {
        assert!(ids.insert(case.id.clone()), "duplicate id {}", case.id);
        modules.insert(case.module.clone());
        assert!(
            ["GET", "POST", "PUT", "PATCH", "DELETE"].contains(&case.request.method.as_str()),
            "{} bad method",
            case.id
        );
        assert!(case.request.path.starts_with('/'), "{} bad path", case.id);
        if case.request.method != "GET" {
            assert!(case.write, "{} mutating case must be write-gated", case.id);
        }
        // Normalizer self-diff: volatile fields may differ, money may not.
        let node = json!({"id":"123e4567-e89b-12d3-a456-426614174000",
            "createdAt":"2026-12-22T04:16:37.123Z","total":"810.45"});
        let rust = json!({"id":"123e4567-e89b-12d3-a456-426614174001",
            "createdAt":"2026-12-22T05:16:37.123Z","total":"810.45"});
        assert!(
            diff_json(
                &normalize(&node, &case.normalize),
                &normalize(&rust, &case.normalize)
            )
            .is_empty(),
            "{} volatile-only diff must pass",
            case.id
        );
        let rust_money = json!({"id":"123e4567-e89b-12d3-a456-426614174001",
            "createdAt":"2026-12-22T05:16:37.123Z","total":"810.46"});
        assert_eq!(
            diff_json(
                &normalize(&node, &case.normalize),
                &normalize(&rust_money, &case.normalize)
            )
            .len(),
            1,
            "{} 1-poisha diff must fail",
            case.id
        );
        println!("PASS {}", case.id);
    }
    for m in [
        "orders",
        "catalog",
        "billing",
        "settlement",
        "analytics",
        "auth",
    ] {
        assert!(modules.contains(m), "module {m} missing from corpus");
    }
}
