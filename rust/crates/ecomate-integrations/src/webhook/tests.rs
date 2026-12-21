//! Golden signature vectors: HMACs computed independently (Python
//! hmac/hashlib) over the exact Node signing recipes, pinned here so
//! a recipe drift fails the build, not production intake.

#![allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]

use serde_json::json;

use super::errors::WebhookError;
use super::model::{
    MetaEnvelope, MetaEventKind, Provider, WhatsAppStatus, classify_meta_event, idempotency_key,
    store_delivery_key,
};
use super::providers::{
    BkashCallback, CourierHeaders, StoreHeaders, meta_channel, piprapay_trigger_id, verify_courier,
    verify_meta_hub, verify_meta_signature, verify_shopify_install_hmac, verify_store_delivery,
    verify_tiktok_signature,
};
use super::signature::{verify_hmac_sha256_hex, verify_verbatim_secret};

const META_BODY: &[u8] = br#"{"object":"page","entry":[]}"#;
const META_SIG: &str = "sha256=e6e9d7a842a48e17f43a34d6125d0d933e2aab92ee37f0993a4d493b50e3d438";

#[test]
fn meta_hub_handshake() {
    assert_eq!(
        verify_meta_hub(
            Some("subscribe"),
            Some("verify-token"),
            Some("challenge-123"),
            "verify-token",
        ),
        Ok("challenge-123".to_string())
    );
    // Wrong token, wrong mode, unconfigured token: all generic fail.
    for (mode, token, expected) in [
        (Some("subscribe"), Some("wrong"), "verify-token"),
        (Some("unsubscribe"), Some("verify-token"), "verify-token"),
        (Some("subscribe"), Some(""), ""),
        (None, None, "verify-token"),
    ] {
        assert_eq!(
            verify_meta_hub(mode, token, Some("c"), expected),
            Err(WebhookError::HubVerificationFailed)
        );
    }
}

#[test]
fn meta_signature_golden() {
    assert_eq!(
        verify_meta_signature(Some(META_SIG), Some(META_BODY), "app-secret"),
        Ok(())
    );
    // Tampered body, missing prefix, missing raw body, empty secret.
    assert_eq!(
        verify_meta_signature(Some(META_SIG), Some(b"{}"), "app-secret"),
        Err(WebhookError::InvalidSignature)
    );
    assert_eq!(
        verify_meta_signature(
            Some("e6e9d7a842a48e17f43a34d6125d0d933e2aab92ee37f0993a4d493b50e3d438"),
            Some(META_BODY),
            "app-secret",
        ),
        Err(WebhookError::InvalidSignature)
    );
    assert_eq!(
        verify_meta_signature(Some(META_SIG), None, "app-secret"),
        Err(WebhookError::InvalidSignature)
    );
    assert_eq!(
        verify_meta_signature(Some(META_SIG), Some(META_BODY), ""),
        Err(WebhookError::MissingSecret)
    );
    // Uppercase hex accepted (Node lowercases before compare).
    let upper = format!("sha256={}", META_SIG[7..].to_uppercase());
    assert_eq!(
        verify_meta_signature(Some(&upper), Some(META_BODY), "app-secret"),
        Ok(())
    );
}

#[test]
fn meta_channel_and_envelope() {
    assert_eq!(meta_channel("instagram"), Provider::Instagram);
    assert_eq!(meta_channel("page"), Provider::Messenger);
    let envelope: MetaEnvelope = serde_json::from_value(json!({
        "object": "instagram",
        "entry": [{
            "id": "ig-1", "time": 1700000000000_i64,
            "messaging": [{"sender": {"id": "u1"}, "message": {"mid": "m1", "text": "hi"}}],
            "standby": [{"sender": {"id": "u2"}, "delivery": {"mids": ["m0"]}}]
        }]
    }))
    .unwrap();
    assert_eq!(envelope.entry[0].id, "ig-1");
    assert_eq!(
        classify_meta_event(&envelope.entry[0].messaging[0]),
        MetaEventKind::Message
    );
    assert_eq!(
        classify_meta_event(&envelope.entry[0].standby[0]),
        MetaEventKind::Delivery
    );
    assert_eq!(
        classify_meta_event(&json!({"pass_thread_control": {}})),
        MetaEventKind::Handover
    );
    assert_eq!(classify_meta_event(&json!({})), MetaEventKind::Unknown);
    assert_eq!(
        WhatsAppStatus::from_provider("played"),
        Some(WhatsAppStatus::Played)
    );
    assert_eq!(WhatsAppStatus::from_provider("queued"), None);
}

#[test]
fn tiktok_signature_golden_and_freshness() {
    let body = br#"{"event":"im_receive_msg"}"#;
    let header = "t=1700000000,s=9039e9700acd5e10d05d5f1c571adaddb23d372196f0d31941d715d87c9a11ed";
    assert_eq!(
        verify_tiktok_signature(Some(header), body, "tt-secret", 1_700_000_100.0),
        Ok(())
    );
    // Exactly 300s old is stale (Node strict < 300).
    assert_eq!(
        verify_tiktok_signature(Some(header), body, "tt-secret", 1_700_000_300.0),
        Err(WebhookError::StaleTimestamp)
    );
    assert_eq!(
        verify_tiktok_signature(Some("t=abc,s=00"), body, "tt-secret", 1_700_000_000.0),
        Err(WebhookError::StaleTimestamp)
    );
    assert_eq!(
        verify_tiktok_signature(None, body, "tt-secret", 1_700_000_000.0),
        Err(WebhookError::StaleTimestamp)
    );
}

#[test]
fn courier_recipes() {
    let body = br#"{"consignment_id":"C1"}"#;
    let hmac = "22289936bb9b2a0a9a6c7fb0552706e708ebf8c491a40989e723b94a284524e9";
    // Steadfast HMAC, second account matches.
    let headers = CourierHeaders {
        x_signature: Some(hmac),
        ..Default::default()
    };
    assert_eq!(
        verify_courier(
            Provider::Steadfast,
            &headers,
            body,
            &["other", "courier-secret"]
        ),
        Ok(1)
    );
    // RedX HMAC header, and query-token fallback without it.
    let headers = CourierHeaders {
        x_redx_signature: Some(hmac),
        ..Default::default()
    };
    assert_eq!(
        verify_courier(Provider::RedX, &headers, body, &["courier-secret"]),
        Ok(0)
    );
    let headers = CourierHeaders {
        query_token: Some("courier-secret"),
        ..Default::default()
    };
    assert_eq!(
        verify_courier(Provider::RedX, &headers, body, &["courier-secret"]),
        Ok(0)
    );
    // Pathao verbatim; the public integration constant is never a
    // candidate here, so presenting it cannot match.
    let headers = CourierHeaders {
        x_pathao_signature: Some("merchant-secret"),
        ..Default::default()
    };
    assert_eq!(
        verify_courier(Provider::Pathao, &headers, body, &["merchant-secret"]),
        Ok(0)
    );
    // Carrybee: both headers must match the SAME account.
    let headers = CourierHeaders {
        x_carrybee_signature: Some("cb-1"),
        x_cb_integration_header: Some("cb-2"),
        ..Default::default()
    };
    assert_eq!(
        verify_courier(Provider::Carrybee, &headers, body, &["cb-1", "cb-2"]),
        Err(WebhookError::InvalidSignature)
    );
    let headers = CourierHeaders {
        x_cb_integration_header: Some("cb-2"),
        ..Default::default()
    };
    assert_eq!(
        verify_courier(Provider::Carrybee, &headers, body, &["cb-1", "cb-2"]),
        Ok(1)
    );
    // No secret configured: fail closed, never accept unverified.
    assert_eq!(
        verify_courier(Provider::Pathao, &headers, body, &[]),
        Err(WebhookError::MissingSecret)
    );
    assert_eq!(
        verify_courier(Provider::Pathao, &headers, body, &["  "]),
        Err(WebhookError::MissingSecret)
    );
}

#[test]
fn store_deliveries() {
    let body = br#"{"id":123}"#;
    let now_ms = 1_700_000_000_000;
    // WooCommerce base64 HMAC.
    let headers = StoreHeaders {
        signature: Some("oqFx3yUVqAmUoSLlngmUMYVoNf8ClAxUUEcXkcx+9gU="),
        delivery_id: Some("del-1"),
        topic: Some("order.created"),
        timestamp: None,
    };
    let delivery = verify_store_delivery(
        Provider::WooCommerce,
        "store-1",
        &headers,
        body,
        "woo-secret",
        now_ms,
    )
    .unwrap();
    assert_eq!(
        delivery.delivery_key,
        "5340b619ebe361dd174ce6229e2e4d1eebea47fa43f1e04ca2579b27187a2a18"
    );
    // Same base64 recipe for Shopify.
    assert!(
        verify_store_delivery(
            Provider::Shopify,
            "store-1",
            &headers,
            body,
            "woo-secret",
            now_ms,
        )
        .is_ok()
    );
    // Stale optional timestamp rejects even with a valid signature.
    let stale = StoreHeaders {
        timestamp: Some("1699999000"),
        ..headers
    };
    assert_eq!(
        verify_store_delivery(
            Provider::WooCommerce,
            "store-1",
            &stale,
            body,
            "woo-secret",
            now_ms,
        ),
        Err(WebhookError::StaleTimestamp)
    );
    // Custom bridge: hex HMAC over deliveryId.timestamp.raw.
    let headers = StoreHeaders {
        signature: Some("43d2ca411b7169f9255432398bd7a578faacd443a99fb81a05d236f6308c63f9"),
        delivery_id: Some("del-1"),
        topic: Some("order.created"),
        timestamp: Some("1700000000"),
    };
    assert!(
        verify_store_delivery(
            Provider::CustomBridge,
            "store-1",
            &headers,
            body,
            "bridge-secret",
            now_ms,
        )
        .is_ok()
    );
    // Transplanted onto another delivery id: signature breaks.
    let transplanted = StoreHeaders {
        delivery_id: Some("del-2"),
        ..headers
    };
    assert_eq!(
        verify_store_delivery(
            Provider::CustomBridge,
            "store-1",
            &transplanted,
            body,
            "bridge-secret",
            now_ms,
        ),
        Err(WebhookError::InvalidSignature)
    );
    // Missing delivery id is its own 400, not a silent 401.
    let no_id = StoreHeaders {
        delivery_id: None,
        ..headers
    };
    let err = verify_store_delivery(
        Provider::CustomBridge,
        "store-1",
        &no_id,
        body,
        "bridge-secret",
        now_ms,
    )
    .unwrap_err();
    assert_eq!(err, WebhookError::MissingDeliveryId);
    assert_eq!(err.http_status(), 400);
}

#[test]
fn shopify_install_hmac_golden() {
    let query = [
        ("shop", "demo.myshopify.com"),
        ("timestamp", "1700000000"),
        ("code", "abc"),
        (
            "hmac",
            "6721b531492ba52414213e51ba786b6a927478f2e0adbec83ee9266a5cd4a0aa",
        ),
    ];
    assert_eq!(verify_shopify_install_hmac(&query, "app-secret"), Ok(()));
    assert_eq!(
        verify_shopify_install_hmac(&query[..3], "app-secret"),
        Err(WebhookError::InvalidSignature)
    );
}

#[test]
fn payment_callbacks_are_unsigned_triggers() {
    let callback =
        BkashCallback::from_query(&[("paymentID", "pay-1"), ("status", "success")]).unwrap();
    assert!(callback.is_success());
    assert_eq!(BkashCallback::from_query(&[("status", "success")]), None);
    assert_eq!(
        piprapay_trigger_id(&json!({"pp_id": "pp-9"})),
        Some("pp-9".to_string())
    );
    assert_eq!(
        piprapay_trigger_id(&json!({"pp_id": 42})),
        Some("42".to_string())
    );
    assert_eq!(piprapay_trigger_id(&json!({})), None);
}

#[test]
fn idempotency_keys() {
    // Node store key byte-exact.
    assert_eq!(
        store_delivery_key("store-1", "del-1"),
        "5340b619ebe361dd174ce6229e2e4d1eebea47fa43f1e04ca2579b27187a2a18"
    );
    // Provider-scoped key pinned; account scoping separates Pages.
    assert_eq!(
        idempotency_key(Provider::Messenger, "page-1", "mid.123"),
        "182edfb2d7d4c33e5bf09962bf5118d1d72550643c21a086e79b2aa541e1fba8"
    );
    assert_ne!(
        idempotency_key(Provider::Messenger, "page-1", "mid.123"),
        idempotency_key(Provider::Messenger, "page-2", "mid.123")
    );
}

#[test]
fn primitive_contracts() {
    // Non-hex / wrong-length signatures never panic, always invalid.
    for bad in ["", "zz", "abcd", &"g".repeat(64)] {
        assert_eq!(
            verify_hmac_sha256_hex("secret", &[b"body"], Some(bad)),
            Err(WebhookError::InvalidSignature)
        );
    }
    assert_eq!(
        verify_verbatim_secret(Some("x"), None),
        Err(WebhookError::MissingSecret)
    );
    assert_eq!(
        verify_verbatim_secret(None, Some("x")),
        Err(WebhookError::InvalidSignature)
    );
}
