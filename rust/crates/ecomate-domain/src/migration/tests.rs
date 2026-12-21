//! Golden tests: Node spec cases (migration-protocol.spec.ts,
//! migration-data.spec.ts, main 69d487c) + independently computed
//! sha256/HMAC/canonical-JSON vectors (Python hashlib/hmac).

#![allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]

use std::collections::{BTreeSet, HashMap, HashSet};

use super::MigrationError;
use super::data::*;
use super::model::{
    BundleSegment, DeltaEntry, DeltaOp, Manifest, ManifestSource, ManifestTable, Mode, Phase,
    SegmentKind, SourceKind,
};
use super::package::*;
use super::rules::*;

#[test]
fn link_token_issue_parse_and_hash_golden() {
    // Entropy all-zero -> base64url is 43 'A's.
    let (token, secret_hash) = issue_link_token(&[0u8; 32]);
    assert_eq!(token, format!("ecomig_{}", "A".repeat(43)));
    // Python: sha256("ecomig_"+"A"*43)
    assert_eq!(
        secret_hash,
        "965e62460b14192c55b2127fbdef917ccc00fcf6732a6ac182a70c5e5fcd1584"
    );
    assert_eq!(parse_link_token(&token), Some(token.as_str()));
    assert!(link_secret_matches(&token, &secret_hash));
    assert!(!link_secret_matches("wrong-secret", &secret_hash));
    assert!(!token.contains(&secret_hash));
    // Node malformed cases.
    assert_eq!(parse_link_token("nope"), None);
    assert_eq!(parse_link_token("ecomig_short"), None);
    assert_eq!(parse_link_token("emig1.a.b"), None);
    assert_eq!(
        parse_link_token(&format!("ecomig_{}", "A".repeat(44))),
        None
    );
    assert_eq!(
        parse_link_token(&format!("ecomig_{}!", "A".repeat(42))),
        None
    );
    // Malformed stored hash fails closed.
    assert!(!link_secret_matches(&token, "zz"));
    assert!(!link_secret_matches(&token, ""));
}

#[test]
fn validity_selectable_and_extend_only_forward() {
    // 2026-12-21T00:00:00Z
    let now = 1_797_811_200i64;
    assert_eq!(link_expires_at(now, 1).unwrap(), now + 3600);
    assert_eq!(link_expires_at(now, 12).unwrap(), now + 12 * 3600);
    assert_eq!(link_expires_at(now, 72).unwrap(), now + 72 * 3600);
    assert_eq!(
        link_expires_at(now, 2),
        Err(MigrationError::InvalidValidityHours)
    );
    assert_eq!(
        link_expires_at(now, 0),
        Err(MigrationError::InvalidValidityHours)
    );
    let current = link_expires_at(now, 12).unwrap();
    assert_eq!(extend_expiry(current, now, 1).unwrap(), current);
    assert!(extend_expiry(current, now, 24).unwrap() > current);
    assert!(is_valid_validity_hours(6));
    assert!(!is_valid_validity_hours(7));
}

#[test]
fn claim_decision_node_order_and_messages() {
    let now = 1_000i64;
    let live = LinkState {
        revoked: false,
        claimed: false,
        expires_at_unix: now + 60,
    };
    assert_eq!(claim_decision(live, now), Ok(()));
    // Revoked wins over expired+claimed (Node check order).
    let revoked = LinkState {
        revoked: true,
        claimed: true,
        expires_at_unix: now - 1,
    };
    assert_eq!(
        claim_decision(revoked, now).unwrap_err().to_string(),
        "Migration link is revoked"
    );
    // Expiry is <= now (Node `expiresAt <= new Date()`).
    let expired = LinkState {
        expires_at_unix: now,
        ..live
    };
    assert_eq!(
        claim_decision(expired, now).unwrap_err().to_string(),
        "Migration link has expired"
    );
    let used = LinkState {
        claimed: true,
        ..live
    };
    assert_eq!(
        claim_decision(used, now).unwrap_err().to_string(),
        "Migration link was already used"
    );
}

#[test]
fn chunk_plan_and_resume_node_cases() {
    let plan = plan_chunks(25, 10).unwrap();
    assert_eq!(
        plan.iter()
            .map(|c| (c.index, c.offset, c.bytes))
            .collect::<Vec<_>>(),
        vec![(0, 0, 10), (1, 10, 10), (2, 20, 5)]
    );
    assert!(plan_chunks(0, 10).unwrap().is_empty());
    assert_eq!(plan_chunks(25, 0), Err(MigrationError::InvalidChunkBytes));
    let received: HashSet<u64> = [0, 2].into_iter().collect();
    let missing = missing_chunks(25, &received, 10).unwrap();
    assert_eq!(missing.len(), 1);
    assert_eq!(missing[0].index, 1);
    // Bitmap helpers (migration-data.spec).
    assert_eq!(chunk_count(0, 8), 0);
    assert_eq!(chunk_count(17, 8), 3);
    assert_eq!(chunk_count(16, 8), 2);
    assert_eq!(missing_chunk_indexes(17, 8, &received), vec![1]);
    assert!(upload_complete(17, &[]));
    assert!(!upload_complete(0, &[]));
    assert!(!upload_complete(17, &[1]));
    // 8 MiB default plan + range.
    assert_eq!(plan_chunks_default(0).len(), 0);
    assert_eq!(plan_chunks_default(8 * 1024 * 1024 + 1).len(), 2);
    assert_eq!(chunk_range(25, 0), Some((0, 24)));
    assert_eq!(chunk_range(0, 0), None);
}

#[test]
fn sha256_and_hmac_golden_vectors() {
    // Python hashlib.sha256(b"abc")
    assert_eq!(
        sha256_hex(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    // Python hmac.new(b"session-secret", b"chunk:3:abc", sha256)
    let sig = sign_chunk_request("session-secret", "chunk:3:abc");
    assert_eq!(
        sig,
        "e7c7de94fad1d838cfab72e8d68389b96bdd608a6f18f12f2e445d773a23579d"
    );
    assert!(verify_chunk_request("session-secret", "chunk:3:abc", &sig));
    assert!(!verify_chunk_request("session-secret", "chunk:4:abc", &sig));
    assert!(!verify_chunk_request(
        "session-secret",
        "chunk:3:abc",
        "abcd"
    ));
    assert!(!verify_chunk_request("other-secret", "chunk:3:abc", &sig));
}

fn sample_manifest() -> Manifest {
    Manifest {
        protocol_version: 1,
        package_id: "pkg-1".to_string(),
        created_at: "2026-12-21T00:00:00.000Z".to_string(),
        source: ManifestSource {
            kind: SourceKind::Multi,
            store_ref: "tenant-1".to_string(),
            slug: None,
            name: None,
            schema_fingerprint: "fp-1".to_string(),
            app_version: None,
        },
        mode: Mode::Replace,
        watermark: "42".to_string(),
        tables: vec![ManifestTable {
            name: "Product".to_string(),
            rows: 2,
            bytes: 10,
            sha256: "x".to_string(),
            contains_secrets: false,
        }],
        files: vec![],
        redirects: vec![],
        reconnect_checklist: vec![],
        manifest_sha256: String::new(),
        extra: Default::default(),
    }
}

#[test]
fn canonical_json_and_manifest_digest() {
    // Sorted keys, nested, arrays preserved (Node canonicalJson).
    let value = serde_json::json!({"b": 1, "a": {"d": [3, 2], "c": null}});
    assert_eq!(
        canonical_json(&value),
        r#"{"a":{"c":null,"d":[3,2]},"b":1}"#
    );
    assert_eq!(canonical_json(&serde_json::json!("x\"y")), r#""x\"y""#);
    assert_eq!(canonical_json(&serde_json::Value::Null), "null");

    let mut manifest = sample_manifest();
    let digest = manifest_digest(&manifest).unwrap();
    assert_eq!(digest.len(), 64);
    manifest.manifest_sha256 = digest;
    assert_eq!(verify_manifest_digest(&manifest), Ok(()));
    // Tamper: row count change breaks digest.
    manifest.tables[0].rows = 3;
    assert_eq!(
        verify_manifest_digest(&manifest),
        Err(MigrationError::ManifestDigestMismatch)
    );
}

#[test]
fn package_parse_checks_before_decrypt() {
    let mut manifest = sample_manifest();
    manifest.manifest_sha256 = manifest_digest(&manifest).unwrap();
    let ciphertext = b"cipher-bytes";
    let header = serde_json::json!({
        "magic": "ECOMATE-MIGRATION",
        "version": 1,
        "manifest": serde_json::to_value(&manifest).unwrap(),
        "kdf": "scrypt",
        "salt": "c2FsdA==",
        "iv": "aXY=",
        "authTag": "dGFn",
        "ciphertextSha256": sha256_hex(ciphertext),
        "signerPublicKey": "cGs=",
        "signature": "c2ln",
    });
    let mut pkg = format!("{header}\n").into_bytes();
    pkg.extend_from_slice(ciphertext);
    let (parsed, body) = parse_package(&pkg).unwrap();
    assert_eq!(parsed.manifest.package_id, "pkg-1");
    assert_eq!(body, ciphertext);
    // Signed payload is canonical JSON of the three fields.
    let payload = String::from_utf8(signed_payload(&parsed).unwrap()).unwrap();
    assert!(payload.starts_with("{\"ciphertextSha256\":"));
    assert!(payload.contains("\"signerPublicKey\":\"cGs=\""));

    // Tampered ciphertext -> checksum mismatch (Node message).
    let mut tampered = pkg.clone();
    let last = tampered.len() - 1;
    tampered[last] ^= 0xff;
    assert_eq!(
        parse_package(&tampered).unwrap_err(),
        MigrationError::CiphertextChecksumMismatch
    );
    // Missing header / bad JSON / wrong magic.
    assert_eq!(
        parse_package(b"no-newline").unwrap_err(),
        MigrationError::PackageMissingHeader
    );
    assert_eq!(
        parse_package(b"not json\nx").unwrap_err(),
        MigrationError::PackageHeaderNotJson
    );
    let mut bad = header.clone();
    bad["magic"] = serde_json::json!("OTHER");
    let mut pkg2 = format!("{bad}\n").into_bytes();
    pkg2.extend_from_slice(ciphertext);
    assert!(matches!(
        parse_package(&pkg2).unwrap_err(),
        MigrationError::PackageUnsupported { .. }
    ));
    // Passphrase gate.
    assert_eq!(
        check_passphrase("short"),
        Err(MigrationError::PassphraseTooShort)
    );
    assert_eq!(check_passphrase("correct horse battery"), Ok(()));
}

#[test]
fn redirect_map_node_cases() {
    let out = build_redirect_map(&[
        ("products/a/".to_string(), "/p/a".to_string()),
        ("/same".to_string(), "/same".to_string()),
        // Exact duplicate deduped.
        ("products/a".to_string(), "/p/a".to_string()),
    ])
    .unwrap();
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].from, "/products/a");
    assert_eq!(out[0].to, "/p/a");
    assert_eq!(out[0].status, 301);

    let conflict = build_redirect_map(&[
        ("/a".to_string(), "/b".to_string()),
        ("/a".to_string(), "/c".to_string()),
    ]);
    assert_eq!(
        conflict.unwrap_err().to_string(),
        "Conflicting redirects for /a: /b vs /c"
    );
    let looped = build_redirect_map(&[
        ("/a".to_string(), "/b".to_string()),
        ("/b".to_string(), "/a".to_string()),
    ]);
    assert_eq!(looped.unwrap_err().to_string(), "Redirect loop: /a <-> /b");
    // Sorted by from.
    let sorted = build_redirect_map(&[
        ("/z".to_string(), "/y".to_string()),
        ("/a".to_string(), "/b".to_string()),
    ])
    .unwrap();
    assert_eq!(sorted[0].from, "/a");
    assert_eq!(sorted[1].from, "/z");
}

#[test]
fn reconnect_checklist_node_keys() {
    let items = default_reconnect_checklist();
    let keys: Vec<&str> = items.iter().map(|i| i.key.as_str()).collect();
    assert_eq!(
        keys,
        vec![
            "custom_domain_dns",
            "meta_pages",
            "whatsapp",
            "payment_webhooks",
            "courier_webhooks",
            "smtp_dns",
            "external_stores",
            "analytics_pixels",
        ]
    );
    assert!(items[..7].iter().all(|i| i.required && !i.done));
    assert!(!items[7].required);
}

#[test]
fn bundle_round_trip_and_truncation() {
    let segments = vec![
        BundleSegment {
            kind: SegmentKind::Table,
            name: "Product".to_string(),
            body: b"1\t\\N\ta\\tb\n".to_vec(),
        },
        BundleSegment {
            kind: SegmentKind::File,
            name: "tenants/x/a.jpg".to_string(),
            body: vec![0, 1, 2, 255],
        },
        BundleSegment {
            kind: SegmentKind::Table,
            name: "Empty".to_string(),
            body: vec![],
        },
    ];
    let encoded = encode_bundle(&segments);
    assert_eq!(decode_bundle(&encoded).unwrap(), segments);
    assert_eq!(
        decode_bundle(&encoded[..encoded.len() - 1]).unwrap_err(),
        MigrationError::BundleTruncatedSegment
    );
    assert_eq!(
        decode_bundle(&[0, 1, 2]).unwrap_err(),
        MigrationError::BundleTruncated
    );
    assert!(decode_bundle(&[]).unwrap().is_empty());
}

#[test]
fn copy_tenant_rewrite_node_cases() {
    let line = "id1\tsrc-tenant\tsecret-value\t\\N";
    assert_eq!(
        rewrite_copy_line_tenant(line, &["id", "tenant_id", "apiKey", "note"], "dst").unwrap(),
        "id1\tdst\tsecret-value\t\\N"
    );
    assert!(rewrite_copy_line_tenant("a\tb", &["id", "tenant_id", "x"], "dst").is_err());
    // No tenant_id column: byte-preserved.
    assert_eq!(
        rewrite_copy_line_tenant("a\tb", &["id", "name"], "dst").unwrap(),
        "a\tb"
    );
    let (body, rows) =
        rewrite_copy_body_tenant(b"1\tsrc\n2\tsrc\n", &["id", "tenant_id"], "dst").unwrap();
    assert_eq!(rows, 2);
    assert_eq!(body, b"1\tdst\n2\tdst\n".to_vec());
    let (empty, rows) = rewrite_copy_body_tenant(b"", &["id"], "dst").unwrap();
    assert!(empty.is_empty());
    assert_eq!(rows, 0);
}

#[test]
fn delta_collapse_latest_wins_tombstone() {
    let entry = |op: DeltaOp, pk: &str| DeltaEntry {
        table: "Product".to_string(),
        op,
        pk: vec![pk.to_string()],
    };
    let mut rows = HashMap::new();
    rows.insert(
        delta_key("Product", &["1".to_string()]),
        "1\tnew".to_string(),
    );
    let out = collapse_delta(
        &[
            entry(DeltaOp::Insert, "1"),
            entry(DeltaOp::Update, "1"),
            entry(DeltaOp::Insert, "2"),
            entry(DeltaOp::Delete, "2"),
        ],
        &rows,
    );
    assert_eq!(out.len(), 2);
    assert_eq!(out[0].op, DeltaOp::Update);
    assert_eq!(out[0].row.as_deref(), Some("1\tnew"));
    assert_eq!(out[1].op, DeltaOp::Delete);
    assert_eq!(out[1].row, None);
    // Vanished row (update, no current row) -> None like Node.
    let out = collapse_delta(&[entry(DeltaOp::Update, "9")], &rows);
    assert_eq!(out[0].row, None);
    // Composite PK key.
    assert_eq!(
        delta_key("T", &["a".to_string(), "b".to_string()]),
        "T\u{0}a\u{0}b"
    );
}

#[test]
fn merge_slug_and_excluded_tables() {
    let taken: BTreeSet<String> = ["shoe".to_string(), "shoe-2".to_string()]
        .into_iter()
        .collect();
    assert_eq!(merge_slug("shoe", &BTreeSet::new()), "shoe");
    assert_eq!(merge_slug("shoe", &taken), "shoe-3");
    assert!(is_excluded_table("TenantMigrationJob"));
    assert!(is_excluded_table("BackupJob"));
    assert!(!is_excluded_table("Product"));
}

#[test]
fn phase_state_machine() {
    use Phase::*;
    // Happy paths from Node writes.
    for (from, to) in [
        (Created, LinkIssued),
        (LinkIssued, Claimed),
        (LinkIssued, Revoked),
        (Claimed, FullCopy),
        (FullCopy, Verifying),
        (Verifying, FullCopy),
        (FullCopy, Completed),
        (FullCopy, Delta),
        (Delta, Completed),
        (Delta, Cutover),
        (Cutover, Completed),
        (FullCopy, Failed),
        (Verifying, RolledBack),
        (Completed, RolledBack),
        (FullCopy, FullCopy), // progress rewrite
    ] {
        assert!(can_transition(from, to), "{from:?} -> {to:?}");
    }
    // Illegal: terminal exits, claim after revoke, skip claim gate
    // backwards, completed -> delta.
    for (from, to) in [
        (Revoked, Claimed),
        (Expired, Claimed),
        (Failed, FullCopy),
        (RolledBack, Completed),
        (Completed, Delta),
        (Completed, FullCopy),
        (Claimed, LinkIssued),
        (Created, Completed),
        (Created, Claimed),
    ] {
        assert!(!can_transition(from, to), "{from:?} -> {to:?}");
        assert!(transition(from, to).is_err());
    }
    assert_eq!(Phase::LinkIssued.as_str(), "link_issued");
    assert!(Completed.is_terminal());
    assert!(!Delta.is_terminal());
    // Serde strings are Node-exact.
    assert_eq!(
        serde_json::to_string(&Phase::RolledBack).unwrap(),
        "\"rolled_back\""
    );
    assert_eq!(
        serde_json::from_str::<Phase>("\"full_copy\"").unwrap(),
        Phase::FullCopy
    );
}
