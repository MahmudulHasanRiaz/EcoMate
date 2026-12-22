//! Golden + pure-logic tests. Vectors from AUTH-FORMATS.md
//! (Python-computed, cross-verified vs real Node packages 10/10).

use std::collections::HashMap;

use time::OffsetDateTime;

use crate::abuse::{IpBucket, RateLimiter, lockout_after_failure, rate_limit_for};
use crate::config::AuthConfig;
use crate::cookies;
use crate::formats::{
    generate_id, generate_otp, generate_random_string, hash_scrypt_with_salt, password_length_ok,
    symmetric_decrypt, symmetric_encrypt_with_nonce, verify_password, verify_scrypt_password,
};
use crate::model::{SessionRow, UserRow, iso_ms};
use crate::otp::valid_bd_phone;

const SECRET: &str = "test-secret-for-golden-vectors-only";

#[test]
fn scrypt_issuance_matches_golden_vector() {
    let hash = hash_scrypt_with_salt(
        "correct horse battery staple",
        "0123456789abcdeffedcba9876543210",
    )
    .unwrap();
    assert!(hash.starts_with("0123456789abcdeffedcba9876543210:bb68a5c8"));
    assert!(verify_scrypt_password(&hash, "correct horse battery staple").unwrap());
    assert!(!verify_scrypt_password(&hash, "wrong").unwrap());
    // NFKC: fullwidth equals ascii.
    let h2 = hash_scrypt_with_salt("password123", "0123456789abcdeffedcba9876543210").unwrap();
    assert!(verify_password(&h2, "ｐａｓｓｗｏｒｄ１２３").unwrap());
}

#[test]
fn bcrypt_legacy_verify() {
    // bcryptjs-compatible $2a$ hash of "password" (cost 4 test vector
    // generated with the bcrypt crate; Node bcryptjs verifies $2a$).
    let hash = bcrypt::hash("password", 4).unwrap();
    assert!(hash.starts_with("$2"));
    assert!(verify_password(&hash, "password").unwrap());
    assert!(!verify_password(&hash, "nope").unwrap());
}

#[test]
fn symmetric_encrypt_matches_golden_vector() {
    let nonce: [u8; 24] = std::array::from_fn(|i| i as u8);
    let stored = symmetric_encrypt_with_nonce(SECRET, "123456", &nonce).unwrap();
    assert_eq!(
        stored,
        "000102030405060708090a0b0c0d0e0f1011121314151617b5e34574a988e958c83d53928bbc23894a48052a2860"
    );
    assert_eq!(symmetric_decrypt(SECRET, &stored).unwrap(), "123456");
}

#[test]
fn id_and_otp_shapes() {
    let id = generate_id(32);
    assert_eq!(id.len(), 32);
    assert!(id.bytes().all(|b| b.is_ascii_alphanumeric()));
    let rs = generate_random_string(32);
    assert_eq!(rs.len(), 32);
    let otp = generate_otp(6);
    assert_eq!(otp.len(), 6);
    assert!(otp.bytes().all(|b| b.is_ascii_digit()));
    assert!(password_length_ok("12345678"));
    assert!(!password_length_ok("short"));
    assert!(!password_length_ok(&"a".repeat(129)));
    // UTF-16 units: 64 astral chars = 128 units = ok.
    assert!(password_length_ok(&"𐍈".repeat(64)));
    assert!(!password_length_ok(&"𐍈".repeat(65)));
}

fn sample_user_session() -> (UserRow, SessionRow) {
    let now = OffsetDateTime::from_unix_timestamp(1_700_000_000).unwrap();
    let user = UserRow {
        id: "user1".into(),
        name: "Test".into(),
        email: "t@example.com".into(),
        email_verified: true,
        image: None,
        created_at: now,
        updated_at: now,
        two_factor_enabled: Some(false),
        phone_number: None,
        phone_number_verified: None,
        platform_role: None,
        role: None,
        banned: None,
        ban_reason: None,
        ban_expires: None,
    };
    let session = SessionRow {
        id: "sess1".into(),
        expires_at: now + time::Duration::days(7),
        token: "AbC123xYz09tokenValue32charsXX".into(),
        created_at: now,
        updated_at: now,
        ip_address: None,
        user_agent: None,
        user_id: "user1".into(),
        active_organization_id: None,
        impersonated_by: None,
    };
    (user, session)
}

#[test]
fn session_cookie_round_trip_and_cache() {
    let (user, session) = sample_user_session();
    let set = cookies::session_cookie(&session.token, SECRET, 604800).unwrap();
    assert!(set.starts_with("__Secure-better-auth.session_token="));
    let header = set.split(';').next().unwrap().to_string();
    assert_eq!(
        cookies::session_token_from_cookies(&header, SECRET).as_deref(),
        Some("AbC123xYz09tokenValue32charsXX")
    );
    assert_eq!(
        cookies::session_token_from_cookies(&header, "wrong-secret"),
        None
    );
    let now_ms = 1_700_000_000_000i64;
    let data = cookies::session_data_cookie(&session, &user, SECRET, now_ms).unwrap();
    let raw = data
        .split(';')
        .next()
        .unwrap()
        .split_once('=')
        .unwrap()
        .1
        .to_string();
    let parsed = cookies::parse_session_data_cookie(&raw, SECRET, now_ms + 1000)
        .unwrap()
        .unwrap();
    assert_eq!(parsed.user["email"], "t@example.com");
    assert_eq!(parsed.session["token"], "AbC123xYz09tokenValue32charsXX");
    // Expired cache = None, tampered = error.
    assert!(
        cookies::parse_session_data_cookie(&raw, SECRET, now_ms + 301_000)
            .unwrap()
            .is_none()
    );
    let mut tampered = raw.clone();
    tampered.push('A');
    assert!(cookies::parse_session_data_cookie(&tampered, SECRET, now_ms).is_err());
}

#[test]
fn lockout_and_ip_bucket_rules() {
    assert_eq!(lockout_after_failure(0, 4, 1000, 15), (1, None));
    assert_eq!(lockout_after_failure(3, 4, 1000, 15), (4, Some(1900)));
    assert_eq!(lockout_after_failure(4, 4, 1000, 15).0, 4);
    let bucket = IpBucket::new();
    for i in 0..9 {
        assert!(!bucket.record("1.2.3.4", 1000 + i, 10, 60, 900));
    }
    assert!(bucket.record("1.2.3.4", 1010, 10, 60, 900));
    assert_eq!(bucket.blocked_until("1.2.3.4", 1500), Some(1910));
    assert_eq!(bucket.blocked_until("1.2.3.4", 2000), None);
    assert_eq!(rate_limit_for("/request-password-reset"), 3);
    assert_eq!(rate_limit_for("/get-session"), 600);
    let rl = RateLimiter::new();
    for _ in 0..3 {
        assert!(rl.allow("1.1.1.1", "/request-password-reset", 600));
    }
    assert!(!rl.allow("1.1.1.1", "/request-password-reset", 600));
    assert!(rl.allow("1.1.1.1", "/request-password-reset", 660));
}

#[test]
fn phone_validator_and_config_fail_closed() {
    assert!(valid_bd_phone("+8801712345678"));
    assert!(!valid_bd_phone("+8801212345678"));
    assert!(!valid_bd_phone("01712345678"));
    assert!(!valid_bd_phone("+880171234567"));
    let empty = HashMap::new();
    assert!(AuthConfig::from_env_map(&empty).is_err());
    let mut env = HashMap::new();
    env.insert("BETTER_AUTH_SECRET".into(), "s".into());
    env.insert("INTERNAL_SERVICE_SECRET".into(), "i".into());
    env.insert("BETTER_AUTH_SECRETS".into(), "2:new,1:old".into());
    let cfg = AuthConfig::from_env_map(&env).unwrap();
    assert_eq!(cfg.lockout_max_attempts, 4);
    assert_eq!(cfg.secret_versions.len(), 2);
}

#[test]
fn iso_ms_shape() {
    let t = OffsetDateTime::from_unix_timestamp(1_700_000_000).unwrap();
    assert_eq!(iso_ms(t), "2023-11-14T22:13:20.000Z");
}
