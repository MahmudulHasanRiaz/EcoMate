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

// --- wave 7: sign-up / verification / two-factor / origin ---

use std::collections::HashSet;

use crate::formats::{
    JwtError, base32_decode, create_email_verification_token, generate_backup_codes,
    handoff_code_shape_ok, hash_handoff_code, oauth_state_identifier, otpauth_url,
    pkce_s256_challenge, totp_key_bytes, verify_email_verification_token, verify_totp_bytes,
};
use crate::origin::{
    OriginHeaders, host_allowed, host_matches_pattern, is_safe_relative_url, is_trusted_url,
    parse_registry_payload, validate_callback_url, validate_form_csrf, validate_origin,
};
use crate::signup::valid_email;

fn test_config() -> AuthConfig {
    let mut env = HashMap::new();
    env.insert("BETTER_AUTH_SECRET".into(), SECRET.into());
    env.insert("INTERNAL_SERVICE_SECRET".into(), "i".into());
    AuthConfig::from_env_map(&env).unwrap()
}

#[test]
fn email_verification_jwt_golden_vector() {
    // Python hmac-sha256 vector, payload order email,userId,iat,exp.
    let token = create_email_verification_token(
        SECRET,
        "User@Example.com",
        None,
        Some("user123"),
        None,
        1_700_000_000,
        86_400,
    )
    .unwrap();
    assert_eq!(
        token,
        "eyJhbGciOiJIUzI1NiJ9.eyJlbWFpbCI6InVzZXJAZXhhbXBsZS5jb20iLCJ1c2VySWQiOiJ1c2VyMTIzIiwiaWF0IjoxNzAwMDAwMDAwLCJleHAiOjE3MDAwODY0MDB9.ovLsa8OasdY4JW7D7dARBkIPRrPWZe-citXtA4G2n7o"
    );
    let claims = verify_email_verification_token(SECRET, &token, 1_700_000_100).unwrap();
    assert_eq!(claims.email, "user@example.com");
    assert_eq!(claims.user_id.as_deref(), Some("user123"));
    assert_eq!(
        verify_email_verification_token(SECRET, &token, 1_700_086_400),
        Err(JwtError::Expired)
    );
    assert_eq!(
        verify_email_verification_token("wrong", &token, 1_700_000_100),
        Err(JwtError::Invalid)
    );
    // Change-email claims round-trip.
    let token = create_email_verification_token(
        SECRET,
        "old@example.com",
        Some("New@Example.com"),
        Some("u1"),
        Some("change-email-verification"),
        1_700_000_000,
        86_400,
    )
    .unwrap();
    let claims = verify_email_verification_token(SECRET, &token, 1_700_000_100).unwrap();
    assert_eq!(claims.update_to.as_deref(), Some("new@example.com"));
    assert_eq!(
        claims.request_type.as_deref(),
        Some("change-email-verification")
    );
}

#[test]
fn backup_codes_and_otpauth_shapes() {
    let codes = generate_backup_codes();
    assert_eq!(codes.len(), 10);
    for code in &codes {
        assert_eq!(code.len(), 11);
        assert_eq!(&code[5..6], "-");
        assert!(code.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'));
    }
    assert_eq!(
        otpauth_url(
            "EcoMate",
            "user@example.com",
            "aB3dEf7hIJKlMnOpQrStUvWxYz012345"
        ),
        "otpauth://totp/EcoMate:user%40example.com?secret=aB3dEf7hIJKlMnOpQrStUvWxYz012345&issuer=EcoMate&digits=6&period=30"
    );
}

#[test]
fn base32_imported_secret_key() {
    // RFC 4648 vectors.
    assert_eq!(base32_decode("MY======").unwrap(), b"f");
    assert_eq!(base32_decode("MZXW6===").unwrap(), b"foo");
    assert_eq!(base32_decode("MZXW6YQ=").unwrap(), b"foob");
    assert!(base32_decode("MZXW6YQ!").is_none());
    let key = totp_key_bytes("base32:JBSWY3DPEHPK3PXP").unwrap();
    assert_eq!(key, b"Hello!\xde\xad\xbe\xef");
    assert!(verify_totp_bytes(
        &key,
        &crate::formats::hotp_bytes(&key, 1, 6),
        45
    ));
    assert_eq!(totp_key_bytes("plainsecret").unwrap(), b"plainsecret");
}

#[test]
fn oauth_state_pkce_handoff_formats() {
    assert_eq!(oauth_state_identifier("abc"), "auth-state:abc");
    // RFC 7636 appendix B vector.
    assert_eq!(
        pkce_s256_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
        "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
    );
    assert!(handoff_code_shape_ok(&"a".repeat(64)));
    assert!(!handoff_code_shape_ok(&"A".repeat(64)));
    assert!(!handoff_code_shape_ok("abc"));
    // SHA-256("abc") well-known digest.
    assert_eq!(
        hash_handoff_code("abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
}

#[test]
fn origin_trust_decisions() {
    let cfg = test_config();
    let registry: HashSet<String> = ["shop.custom.com".to_string()].into();
    assert!(host_matches_pattern("a.faah.net", "*.faah.net"));
    assert!(!host_matches_pattern("faah.net", "*.faah.net"));
    assert!(host_allowed(&cfg, &registry, "tenant.faah.net"));
    assert!(host_allowed(&cfg, &registry, "shop.custom.com"));
    assert!(!host_allowed(&cfg, &registry, "evil.com"));
    assert!(is_trusted_url(
        &cfg,
        &registry,
        "https://tenant.faah.net",
        false
    ));
    assert!(is_trusted_url(
        &cfg,
        &registry,
        "https://console.em.commercians.com",
        false
    ));
    assert!(is_trusted_url(
        &cfg,
        &registry,
        "https://shop.custom.com",
        false
    ));
    assert!(!is_trusted_url(&cfg, &registry, "https://evil.com", false));
    assert!(!is_trusted_url(
        &cfg,
        &registry,
        "https://faah.net.evil.com",
        false
    ));
    assert!(is_safe_relative_url("/dashboard"));
    assert!(!is_safe_relative_url("//evil.com"));
    assert!(!is_safe_relative_url("/%2e%2e/%2fetc"));
    assert!(validate_callback_url(&cfg, &registry, Some("/ok"), "callbackURL").is_ok());
    assert!(
        validate_callback_url(&cfg, &registry, Some("https://evil.com"), "callbackURL").is_err()
    );
}

#[test]
fn origin_csrf_gates() {
    let cfg = test_config();
    let registry = HashSet::new();
    // No cookie → validateOrigin is a no-op (BA semantics).
    let no_cookie = OriginHeaders {
        origin: Some("https://evil.com".into()),
        ..Default::default()
    };
    assert!(validate_origin(&cfg, &registry, &no_cookie, false).is_ok());
    // Cookie + evil origin → 403.
    let with_cookie = OriginHeaders {
        has_cookie: true,
        ..no_cookie.clone()
    };
    assert!(validate_origin(&cfg, &registry, &with_cookie, false).is_err());
    // Cookie + missing origin → 403 MISSING_OR_NULL_ORIGIN.
    let missing = OriginHeaders {
        has_cookie: true,
        ..Default::default()
    };
    let err = validate_origin(&cfg, &registry, &missing, false).unwrap_err();
    assert_eq!(err.code, "MISSING_OR_NULL_ORIGIN");
    // Form CSRF: cross-site navigation blocked even without cookie.
    let nav = OriginHeaders {
        sec_fetch_site: Some("cross-site".into()),
        sec_fetch_mode: Some("navigate".into()),
        ..Default::default()
    };
    let err = validate_form_csrf(&cfg, &registry, &nav).unwrap_err();
    assert_eq!(err.code, "CROSS_SITE_NAVIGATION_LOGIN_BLOCKED");
    // Form CSRF: trusted origin passes, evil fails.
    let good = OriginHeaders {
        origin: Some("https://console.em.commercians.com".into()),
        ..Default::default()
    };
    assert!(validate_form_csrf(&cfg, &registry, &good).is_ok());
    assert!(validate_form_csrf(&cfg, &registry, &no_cookie).is_err());
}

#[test]
fn registry_payload_derivation() {
    let body = serde_json::json!({
        "tenants": [
            {"id": "t1", "slug": "shop", "hosts": ["old.example.com"]},
            {"id": "t2", "slug": "admin", "hosts": []}
        ],
        "domains": {"primaryDomain": "faah.net", "baseDomains": ["ecomate.bd"]}
    });
    let tenants = parse_registry_payload(&body);
    let t1 = tenants.get("t1").unwrap();
    assert!(t1.contains("old.example.com"));
    assert!(t1.contains("shop.faah.net"));
    assert!(t1.contains("shop.ecomate.bd"));
    // Reserved slug never derives.
    assert!(tenants.get("t2").unwrap().is_empty());
}

#[test]
fn signup_email_shape_and_two_factor_rate() {
    assert!(valid_email("user@example.com"));
    assert!(!valid_email("user@example"));
    assert!(!valid_email("user@@example.com"));
    assert!(!valid_email("user name@example.com"));
    let rl = RateLimiter::new();
    for _ in 0..3 {
        assert!(rl.allow("1.1.1.1", "/two-factor/verify-totp", 100));
    }
    assert!(!rl.allow("1.1.1.1", "/two-factor/verify-totp", 100));
    assert!(rl.allow("1.1.1.1", "/two-factor/verify-totp", 110));
}
