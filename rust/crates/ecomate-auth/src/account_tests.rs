//! Wave 27 lane A pure-logic tests: link purpose key, scope
//! parsing/merging, list-accounts token stripping, account
//! selection validation, link stateData round-trip. No live DB /
//! provider calls (staging golden pass owed, AUTH-COVERAGE).

use std::collections::HashMap;

use time::OffsetDateTime;

use crate::account_link::{
    LinkState, decrypt_link_session_token, encrypt_link_session_token, link_purpose_key,
};
use crate::account_tokens::AccountSelection;
use crate::config::AuthConfig;
use crate::oauth::StateData;
use crate::repo_account::{FullAccountRow, merge_scopes, parse_stored_scopes};
use crate::service::AuthState;

const SECRET: &str = "test-secret-for-golden-vectors-only";

fn test_state(extra_env: &[(&str, &str)]) -> AuthState {
    let mut env: HashMap<String, String> = HashMap::from([
        ("BETTER_AUTH_SECRET".to_string(), SECRET.to_string()),
        (
            "INTERNAL_SERVICE_SECRET".to_string(),
            "internal-test".to_string(),
        ),
    ]);
    for (k, v) in extra_env {
        env.insert((*k).to_string(), (*v).to_string());
    }
    let config = AuthConfig::from_env_map(&env).unwrap();
    let pool = sqlx::postgres::PgPoolOptions::new()
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .unwrap();
    AuthState::new(pool, config)
}

#[test]
fn link_purpose_key_matches_hkdf_vector() {
    // HKDF-SHA256(salt=better-auth:oauth-encryption:v1,
    // info=better-auth:oauth-link-session-token:v1), computed
    // independently (Python hmac/hashlib) from BA purpose.mjs.
    assert_eq!(
        link_purpose_key(SECRET),
        "04928c6d175d3482b6c9e94b5422110226018c927802307289673551eaf9e289"
    );
}

#[tokio::test]
async fn link_session_token_round_trip_bare_and_envelope() {
    let state = test_state(&[]);
    let stored = encrypt_link_session_token(&state, "session-token-abc").unwrap();
    assert!(!stored.starts_with("$ba$"));
    assert_eq!(
        decrypt_link_session_token(&state, &stored).as_deref(),
        Some("session-token-abc")
    );
    // Wrong secret cannot decrypt.
    let other = test_state(&[("BETTER_AUTH_SECRET", "another-secret-value-0123456789")]);
    assert_eq!(decrypt_link_session_token(&other, &stored), None);

    // Versioned secrets: envelope with first (current) version.
    let versioned = test_state(&[(
        "BETTER_AUTH_SECRETS",
        "2:version-two-secret-0123456789ab,1:version-one-secret-0123456789ab",
    )]);
    let stored = encrypt_link_session_token(&versioned, "session-token-xyz").unwrap();
    assert!(stored.starts_with("$ba$2$"), "stored: {stored}");
    assert_eq!(
        decrypt_link_session_token(&versioned, &stored).as_deref(),
        Some("session-token-xyz")
    );
    // Bare legacy payload still decrypts under versioned config
    // via BETTER_AUTH_SECRET (BA legacySecret leg).
    let bare = encrypt_link_session_token(&state, "legacy-token").unwrap();
    assert_eq!(
        decrypt_link_session_token(&versioned, &bare).as_deref(),
        Some("legacy-token")
    );
}

#[test]
fn stored_scopes_parse_and_merge() {
    assert_eq!(parse_stored_scopes(None), Vec::<String>::new());
    assert_eq!(parse_stored_scopes(Some("")), Vec::<String>::new());
    assert_eq!(
        parse_stored_scopes(Some("email, profile ,,openid")),
        vec!["email", "profile", "openid"]
    );
    assert_eq!(
        merge_scopes(Some("email,profile"), &["profile".into(), "openid".into()]),
        "email,profile,openid"
    );
    assert_eq!(merge_scopes(None, &[]), "");
    assert_eq!(merge_scopes(Some("email"), &[]), "email");
}

#[test]
fn list_accounts_json_never_exposes_tokens() {
    let now = OffsetDateTime::from_unix_timestamp(1_700_000_000).unwrap();
    let row = FullAccountRow {
        id: "acc1".into(),
        account_id: "google-sub".into(),
        provider_id: "google".into(),
        user_id: "user1".into(),
        access_token: Some("ya29.secret".into()),
        refresh_token: Some("refresh-secret".into()),
        id_token: Some("id-secret".into()),
        access_token_expires_at: Some(now),
        refresh_token_expires_at: Some(now),
        scope: Some("email,profile".into()),
        created_at: now,
        updated_at: now,
    };
    let body = row.to_list_json();
    let text = body.to_string();
    for leaked in ["ya29.secret", "refresh-secret", "id-secret"] {
        assert!(!text.contains(leaked), "token leaked in {text}");
    }
    for key in [
        "accessToken",
        "refreshToken",
        "idToken",
        "accessTokenExpiresAt",
        "refreshTokenExpiresAt",
        "password",
        "scope",
    ] {
        assert!(body.get(key).is_none(), "{key} must be stripped: {body}");
    }
    assert_eq!(body["scopes"], serde_json::json!(["email", "profile"]));
    assert_eq!(body["providerId"], "google");
    // Debug redacts tokens too.
    let debug = format!("{row:?}");
    assert!(!debug.contains("ya29.secret"));
}

#[test]
fn account_selection_union_validation() {
    let by_id: AccountSelection =
        serde_json::from_value(serde_json::json!({ "accountId": "acc1" })).unwrap();
    assert!(by_id.validate().is_ok());
    let by_cookie: AccountSelection =
        serde_json::from_value(serde_json::json!({ "useAccountCookie": true })).unwrap();
    assert!(by_cookie.validate().is_ok());
    for bad in [
        serde_json::json!({}),
        serde_json::json!({ "accountId": "acc1", "useAccountCookie": true }),
        serde_json::json!({ "useAccountCookie": false }),
        serde_json::json!({ "userId": "someone-else" }),
        serde_json::json!({ "accountId": "" }),
    ] {
        let selection: AccountSelection = serde_json::from_value(bad).unwrap();
        let err = selection.validate().unwrap_err();
        assert_eq!(err.code, "VALIDATION_ERROR");
    }
}

#[test]
fn link_state_data_round_trip_and_node_shape() {
    let data = StateData {
        callback_url: "https://example.com/done".into(),
        code_verifier: "verifier".into(),
        error_url: Some("https://example.com/err".into()),
        new_user_url: None,
        expires_at: 1_700_000_600_000,
        request_sign_up: None,
        oauth_state: Some("state123".into()),
        link: Some(LinkState {
            user_id: "user1".into(),
            email: "boss@example.com".into(),
            encrypted_session_token: Some("$ba$2$deadbeef".into()),
        }),
    };
    let text = serde_json::to_string(&data).unwrap();
    assert!(text.contains("\"link\""));
    assert!(text.contains("\"encryptedSessionToken\""));
    let parsed: StateData = serde_json::from_str(&text).unwrap();
    assert_eq!(parsed.link.unwrap().user_id, "user1");

    // Node-minted shape (additionalData keys + link, no oauthState
    // field name differences) parses; unknown keys ignored.
    let node = r#"{"callbackURL":"https://example.com/done",
        "codeVerifier":"v","expiresAt":1700000600000,
        "link":{"userId":"u2","email":"a@b.c","encryptedSessionToken":"abc"},
        "custom":"additional-data"}"#;
    let parsed: StateData = serde_json::from_str(node).unwrap();
    assert_eq!(parsed.link.unwrap().email, "a@b.c");

    // Sign-in state (no link) stays link-free.
    let sign_in = r#"{"callbackURL":"/","codeVerifier":"v","expiresAt":1}"#;
    let parsed: StateData = serde_json::from_str(sign_in).unwrap();
    assert!(parsed.link.is_none());
}
