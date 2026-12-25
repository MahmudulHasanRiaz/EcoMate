//! Auth service core: sign-in, session lifecycle, org reads.
//! OTP/reset flows live in `otp.rs`. Mail/SMS seams default to
//! the real platform internal relays (auth-mail / saas-sms,
//! PLATFORM_API_URL + INTERNAL_SERVICE_SECRET); log-only only
//! on explicit AUTH_MAIL_MODE/AUTH_SMS_MODE=log opt-in (config).
//! Never fake-sent: unconfigured relay = loud mail error /
//! silent SMS not-sent (sms-sender never-throw parity).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};

use serde_json::{Value, json};
use sqlx::PgPool;
use time::{Duration, OffsetDateTime};
use tokio::sync::Semaphore;

use crate::abuse::{IpBucket, RateLimiter, lockout_after_failure};
use crate::config::{
    AuthConfig, COOKIE_CACHE_MAX_AGE_SECS, SESSION_EXPIRES_SECS, SESSION_UPDATE_AGE_SECS,
};
use crate::cookies;
use crate::errors::{AuthError, AuthResult};
use crate::formats::{generate_id, generate_random_string, trust_device_token, verify_password};
use crate::model::{SessionRow, UserRow};
use crate::repo;

/// Mail seam: structured auth mail (platform auth-mail kinds).
/// `kind` is one of otp-sign-in / otp-forget-password /
/// otp-email-verification (with `otp`) or verification / reset
/// (with `url`) — the platform internal DTO contract.
#[async_trait::async_trait]
pub trait Mailer: Send + Sync {
    /// Send auth mail; Err = delivery failed.
    async fn send_auth_mail(
        &self,
        to: &str,
        kind: &str,
        otp: Option<&str>,
        url: Option<&str>,
    ) -> Result<(), String>;
}

/// Log-only mailer (explicit AUTH_MAIL_MODE=log opt-in only).
/// OTP/URL are never logged.
pub struct LogMailer;

#[async_trait::async_trait]
impl Mailer for LogMailer {
    async fn send_auth_mail(
        &self,
        to: &str,
        kind: &str,
        _otp: Option<&str>,
        _url: Option<&str>,
    ) -> Result<(), String> {
        tracing::info!(to, kind, "auth.mail.log_only");
        Ok(())
    }
}

/// SMS seam. Sender never throws to caller (sms-sender.ts parity):
/// implementations log `auth.sms.not_sent` and return Ok(false).
/// `tenant_id` is the resolved tenant/org whose SaaS SMS balance
/// pays (gate legs live in otp::send_phone_otp).
#[async_trait::async_trait]
pub trait SmsSender: Send + Sync {
    /// Attempt send; Ok(true)=sent, Ok(false)=silently not sent.
    async fn send_otp(&self, tenant_id: &str, phone: &str, code: &str) -> Result<bool, String>;
}

/// Log-only SMS sender (explicit AUTH_SMS_MODE=log opt-in only):
/// never sends, reports not-sent. Code is never logged.
pub struct LogSmsSender;

#[async_trait::async_trait]
impl SmsSender for LogSmsSender {
    async fn send_otp(&self, _tenant_id: &str, phone: &str, _code: &str) -> Result<bool, String> {
        tracing::info!(phone = %mask_phone(phone), "auth.sms.not_sent");
        Ok(false)
    }
}

/// Platform internal relay client (auth-mail + saas-sms).
/// Base includes the `/api` prefix (registry/worker convention:
/// `{PLATFORM_API_URL}/internal/...`). Secret, OTP, URL, phone
/// and code are never logged or put in error strings.
#[derive(Clone)]
pub struct PlatformRelay {
    base: String,
    secret: String,
    client: reqwest::Client,
}

impl PlatformRelay {
    /// New relay client; empty base = unconfigured (sends fail
    /// loud / not-sent, never fake).
    pub fn new(base: &str, secret: &str) -> Self {
        Self {
            base: base.trim().trim_end_matches('/').to_string(),
            secret: secret.to_string(),
            client: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(15))
                .build()
                .unwrap_or_else(|_| reqwest::Client::new()),
        }
    }

    fn configured(&self) -> bool {
        !self.base.is_empty() && !self.secret.is_empty()
    }

    async fn post(&self, path: &str, body: Value) -> Result<Value, String> {
        let resp = self
            .client
            .post(format!("{}{path}", self.base))
            .header("x-platform-service-token", &self.secret)
            .json(&body)
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    "platform relay request timed out".to_string()
                } else {
                    "platform relay request failed".to_string()
                }
            })?;
        let status = resp.status();
        let value: Value = resp.json().await.unwrap_or(Value::Null);
        if status.is_success() {
            Ok(value)
        } else {
            Err(format!("platform relay failed (HTTP {})", status.as_u16()))
        }
    }
}

/// Real mailer: POST {PLATFORM_API_URL}/internal/auth-mail/send
/// (platform SMTP transport + templates live platform-side).
pub struct PlatformMailer {
    relay: PlatformRelay,
}

impl PlatformMailer {
    /// New platform mailer from relay base + internal secret.
    pub fn new(base: &str, secret: &str) -> Self {
        Self {
            relay: PlatformRelay::new(base, secret),
        }
    }
}

#[async_trait::async_trait]
impl Mailer for PlatformMailer {
    async fn send_auth_mail(
        &self,
        to: &str,
        kind: &str,
        otp: Option<&str>,
        url: Option<&str>,
    ) -> Result<(), String> {
        if !self.relay.configured() {
            tracing::error!(kind, "auth.mail.relay_unconfigured");
            return Err(
                "platform mail relay is not configured (PLATFORM_API_URL / INTERNAL_SERVICE_SECRET)"
                    .to_string(),
            );
        }
        let mut body = serde_json::Map::new();
        body.insert("to".to_string(), json!(to));
        body.insert("kind".to_string(), json!(kind));
        if let Some(otp) = otp {
            body.insert("otp".to_string(), json!(otp));
        }
        if let Some(url) = url {
            body.insert("url".to_string(), json!(url));
        }
        match self
            .relay
            .post("/internal/auth-mail/send", Value::Object(body))
            .await
        {
            Ok(_) => {
                tracing::info!(to, kind, "auth.mail.sent");
                Ok(())
            }
            Err(e) => {
                tracing::error!(kind, error = %e, "auth.mail.relay_failed");
                Err(e)
            }
        }
    }
}

/// Real SMS sender: POST {PLATFORM_API_URL}/internal/saas-sms/send
/// (metered against the tenant SMS balance platform-side).
/// Never throws: every failure is logged `auth.sms.not_sent`
/// with a machine reason and returns Ok(false).
pub struct PlatformSmsSender {
    relay: PlatformRelay,
}

impl PlatformSmsSender {
    /// New platform SMS sender from relay base + internal secret.
    pub fn new(base: &str, secret: &str) -> Self {
        Self {
            relay: PlatformRelay::new(base, secret),
        }
    }
}

#[async_trait::async_trait]
impl SmsSender for PlatformSmsSender {
    async fn send_otp(&self, tenant_id: &str, phone: &str, code: &str) -> Result<bool, String> {
        if !self.relay.configured() {
            tracing::info!(
                phone = %mask_phone(phone),
                reason = "relay_unconfigured",
                "auth.sms.not_sent"
            );
            return Ok(false);
        }
        let body = json!({
            "tenantId": tenant_id,
            "to": phone,
            "message": format!(
                "Your EcoMate verification code is {code}. It expires in 15 minutes."
            ),
            "reference": uuid::Uuid::new_v4().to_string(),
        });
        match self.relay.post("/internal/saas-sms/send", body).await {
            Ok(value) if value.get("sent").and_then(Value::as_bool) == Some(true) => Ok(true),
            Ok(value) => {
                let reason = value
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("malformed_response");
                tracing::info!(
                    phone = %mask_phone(phone),
                    reason,
                    "auth.sms.not_sent"
                );
                Ok(false)
            }
            Err(e) => {
                tracing::info!(
                    phone = %mask_phone(phone),
                    reason = "relay_failed",
                    error = %e,
                    "auth.sms.not_sent"
                );
                Ok(false)
            }
        }
    }
}

/// Mask phone for logs: `+88017****678`.
pub fn mask_phone(phone: &str) -> String {
    if phone.len() > 8 {
        format!("{}****{}", &phone[..6], &phone[phone.len() - 3..])
    } else {
        "****".to_string()
    }
}

/// Shared auth state.
#[derive(Clone)]
pub struct AuthState {
    /// DB pool (ecomate_auth).
    pub pool: PgPool,
    /// Config.
    pub config: Arc<AuthConfig>,
    /// Mailer seam.
    pub mailer: Arc<dyn Mailer>,
    /// SMS seam.
    pub sms: Arc<dyn SmsSender>,
    /// Per-IP sign-in failure bucket.
    pub ip_signin: Arc<IpBucket>,
    /// Per-IP MFA attempt bucket.
    pub ip_mfa: Arc<IpBucket>,
    /// BA per-path rate limiter.
    pub rate: Arc<RateLimiter>,
    /// Bounded blocking pool for scrypt/bcrypt (~32MB each).
    pub hash_sem: Arc<Semaphore>,
    /// Tenant registry for trustedOrigins / allowedHosts sync.
    pub registry: Arc<crate::origin::TenantRegistry>,
    /// Social provider HTTP seam (real client by default).
    pub oauth_client: Arc<dyn crate::oauth_provider::OAuthProviderClient>,
    /// Live social provider config: env at boot, then platform-
    /// stored settings merged over it (oauth_settings refresher;
    /// Node rebuilds the BA instance, Rust swaps this cell).
    pub social: Arc<RwLock<crate::config::SocialProviders>>,
    /// Schema verified flag for /health/ready (boot check sets it;
    /// readiness re-verifies while false).
    pub schema_ok: Arc<AtomicBool>,
    /// Cached platform MFA policy (mfa refresher; defaults =
    /// platform roles required until first fetch).
    pub mfa_platform: Arc<RwLock<crate::mfa::MfaPolicyCache>>,
}

impl AuthState {
    /// New state. Mail/SMS default to the real platform relays;
    /// log-only only on explicit config opt-in. Relay mode with
    /// no platform URL warns at boot and fails loud/not-sent at
    /// send time — never silently log-only.
    pub fn new(pool: PgPool, config: AuthConfig) -> Self {
        let registry = Arc::new(crate::origin::TenantRegistry::new(&config));
        if (!config.mail_log_only || !config.sms_log_only) && config.platform_api_url.is_empty() {
            tracing::warn!(
                "auth mail/SMS relay mode but PLATFORM_API_URL/AUTH_PLATFORM_API_URL is empty; mail will fail and SMS will not send until configured (or set AUTH_MAIL_MODE=log / AUTH_SMS_MODE=log explicitly)"
            );
        }
        let mailer: Arc<dyn Mailer> = if config.mail_log_only {
            Arc::new(LogMailer)
        } else {
            Arc::new(PlatformMailer::new(
                &config.platform_api_url,
                &config.internal_secret,
            ))
        };
        let sms: Arc<dyn SmsSender> = if config.sms_log_only {
            Arc::new(LogSmsSender)
        } else {
            Arc::new(PlatformSmsSender::new(
                &config.platform_api_url,
                &config.internal_secret,
            ))
        };
        let social = Arc::new(RwLock::new(config.social.clone()));
        Self {
            registry,
            pool,
            social,
            config: Arc::new(config),
            mailer,
            sms,
            ip_signin: Arc::new(IpBucket::new()),
            ip_mfa: Arc::new(IpBucket::new()),
            rate: Arc::new(RateLimiter::new()),
            hash_sem: Arc::new(Semaphore::new(8)),
            oauth_client: Arc::new(crate::oauth_provider::HttpOAuthProviderClient::new()),
            schema_ok: Arc::new(AtomicBool::new(false)),
            mfa_platform: Arc::new(RwLock::new(crate::mfa::MfaPolicyCache::default())),
        }
    }
}

impl AuthState {
    /// Mark schema verified (boot self-check).
    pub fn set_schema_ok(&self, ok: bool) {
        self.schema_ok.store(ok, Ordering::SeqCst);
    }
    /// Schema verified?
    pub fn schema_ok(&self) -> bool {
        self.schema_ok.load(Ordering::SeqCst)
    }
    /// Live credentials for a provider (env + platform-stored
    /// merge); `None` when unknown or disabled.
    pub fn social_creds(&self, provider: &str) -> Option<crate::config::ProviderCreds> {
        self.social
            .read()
            .ok()?
            .get(provider)
            .filter(|c| c.enabled())
            .cloned()
    }

    /// Any-configured credentials (incl. disabled) for stored
    /// account token refresh; `None` for unknown providers.
    pub fn social_creds_any(&self, provider: &str) -> Option<crate::config::ProviderCreds> {
        self.social.read().ok()?.get(provider).cloned()
    }
}

/// Outcome of a successful credential/OTP authentication.
pub struct SignInOutcome {
    /// Response JSON body.
    pub body: Value,
    /// Set-Cookie headers.
    pub cookies: Vec<String>,
}

/// Verify a password on the bounded blocking pool.
pub async fn verify_password_bounded(
    state: &AuthState,
    stored: String,
    password: String,
) -> AuthResult<bool> {
    let _permit = state
        .hash_sem
        .acquire()
        .await
        .map_err(|e| AuthError::internal_logged("service.hash_sem_acquire", e))?;
    tokio::task::spawn_blocking(move || verify_password(&stored, &password))
        .await
        .map_err(|e| AuthError::internal_logged("service.verify_password_join", e))?
        .map_err(AuthError::from)
}

/// Hash a new password on the bounded blocking pool.
pub async fn hash_password_bounded(state: &AuthState, password: String) -> AuthResult<String> {
    let _permit = state
        .hash_sem
        .acquire()
        .await
        .map_err(|e| AuthError::internal_logged("service.hash_sem_acquire", e))?;
    tokio::task::spawn_blocking(move || crate::formats::hash_scrypt_password(&password))
        .await
        .map_err(|e| AuthError::internal_logged("service.hash_password_join", e))?
        .map_err(AuthError::from)
}

/// Session creation overrides (social consume active org,
/// impersonation impersonatedBy + short TTL).
#[derive(Default, Clone)]
pub struct SessionOverrides {
    /// activeOrganizationId to stamp, when a member.
    pub active_organization_id: Option<String>,
    /// impersonatedBy admin user id.
    pub impersonated_by: Option<String>,
    /// Explicit expiry seconds (impersonation TTL); None = default.
    pub expires_secs: Option<i64>,
}

/// Create a session row + cookies for a user.
pub async fn create_session(
    state: &AuthState,
    user: &UserRow,
    ip: Option<&str>,
    user_agent: Option<&str>,
    remember: bool,
) -> AuthResult<SignInOutcome> {
    create_session_with_overrides(
        state,
        user,
        ip,
        user_agent,
        remember,
        &SessionOverrides::default(),
    )
    .await
}

/// Create a session with overrides (handoff consume paths).
pub async fn create_session_with_overrides(
    state: &AuthState,
    user: &UserRow,
    ip: Option<&str>,
    user_agent: Option<&str>,
    remember: bool,
    overrides: &SessionOverrides,
) -> AuthResult<SignInOutcome> {
    let now = OffsetDateTime::now_utc();
    let token = generate_id(32);
    // BA createSession: dontRememberMe sessions expire in 1 day.
    let expires_secs = overrides.expires_secs.unwrap_or(if remember {
        SESSION_EXPIRES_SECS
    } else {
        86_400
    });
    let session = SessionRow {
        id: generate_id(32),
        expires_at: now + Duration::seconds(expires_secs),
        token: token.clone(),
        created_at: now,
        updated_at: now,
        ip_address: ip.map(str::to_string),
        user_agent: user_agent.map(str::to_string),
        user_id: user.id.clone(),
        active_organization_id: overrides.active_organization_id.clone(),
        impersonated_by: overrides.impersonated_by.clone(),
    };
    repo::insert_session(&state.pool, &session).await?;
    let now_ms = now.unix_timestamp() * 1000;
    let mut cookies = Vec::new();
    if remember {
        cookies.push(cookies::session_cookie(
            &token,
            &state.config.secret,
            expires_secs,
        )?);
        cookies.push(cookies::session_data_cookie(
            &session,
            user,
            &state.config.secret,
            now_ms,
        )?);
    } else {
        cookies.push(cookies::session_cookie_no_max_age(
            &token,
            &state.config.secret,
        )?);
        cookies.push(cookies::signed_session_cookie(
            cookies::DONT_REMEMBER_COOKIE,
            "true",
            &state.config.secret,
        )?);
        cookies.push(cookies::session_data_cookie_no_max_age(
            &session,
            user,
            &state.config.secret,
            now_ms,
        )?);
    }
    Ok(SignInOutcome {
        body: json!({ "redirect": false, "token": token, "user": user.to_json() }),
        cookies,
    })
}

/// Two-factor gate: challenge cookie + attempts row + redirect body
/// with `twoFactorMethods` (plugin after-hook shape, 1.7.30 dist).
pub async fn two_factor_challenge(state: &AuthState, user: &UserRow) -> AuthResult<SignInOutcome> {
    let now = OffsetDateTime::now_utc();
    let identifier = format!("2fa-{}", generate_random_string(20));
    let expires = now + Duration::seconds(crate::config::TWO_FACTOR_CHALLENGE_TTL_SECS);
    repo::replace_verification(&state.pool, &identifier, &user.id, expires, now).await?;
    let two_factor = repo::two_factor_by_user(&state.pool, &user.id).await?;
    repo::replace_verification(
        &state.pool,
        &crate::formats::two_factor_attempts_identifier(&identifier),
        "0",
        expires,
        now,
    )
    .await?;
    let cookie = cookies::signed_cookie(
        cookies::TWO_FACTOR_COOKIE,
        &identifier,
        &state.config.secret,
        crate::config::TWO_FACTOR_CHALLENGE_TTL_SECS,
    )?;
    // totp only when a verified secret exists; otp sendOTP is not
    // configured in EcoMate, so it never appears.
    let methods: Vec<&str> = match &two_factor {
        Some(row) if row.verified != Some(false) => vec!["totp"],
        _ => vec![],
    };
    Ok(SignInOutcome {
        body: json!({ "twoFactorRedirect": true, "twoFactorMethods": methods }),
        cookies: vec![cookie],
    })
}

/// Validate the session user's password (enable/disable/get-totp-uri/
/// generate-backup-codes): missing credential or mismatch = BA
/// 400 INVALID_PASSWORD. allowPasswordless is unset in EcoMate, so a
/// password is always required.
pub async fn validate_user_password(
    state: &AuthState,
    user_id: &str,
    password: Option<&str>,
) -> AuthResult<()> {
    let invalid = || AuthError::bad_request("INVALID_PASSWORD", "Invalid password");
    let password = password.filter(|p| !p.is_empty()).ok_or_else(invalid)?;
    if password.encode_utf16().count() > 128 {
        return Err(AuthError::bad_request(
            "PASSWORD_TOO_LONG",
            "Password too long",
        ));
    }
    let hash = repo::credential_hash(&state.pool, user_id)
        .await?
        .ok_or_else(invalid)?;
    if !verify_password_bounded(state, hash, password.to_string()).await? {
        return Err(invalid());
    }
    Ok(())
}

/// Trust-device check: signed cookie + verification row + HMAC match.
pub async fn trust_device_valid(state: &AuthState, cookie_header: &str, user_id: &str) -> bool {
    for (name, value) in cookies::parse_cookies(cookie_header) {
        if name != cookies::TRUST_DEVICE_COOKIE && !name.ends_with("better-auth.trust_device") {
            continue;
        }
        let Ok(inner) = crate::formats::verify_signed_cookie_value(&value, &state.config.secret)
        else {
            return false;
        };
        let Some((token, identifier)) = inner.split_once('!') else {
            return false;
        };
        let Ok(expected) = trust_device_token(user_id, identifier, &state.config.secret) else {
            return false;
        };
        if token != expected {
            return false;
        }
        // Cookie carries the FULL identifier (`trust-device-…`);
        // BA looks it up verbatim (readSignInTwoFactorState).
        let row = repo::verification_by_identifier(&state.pool, identifier)
            .await
            .ok()
            .flatten();
        return matches!(row, Some(r) if r.value == user_id && r.expires_at > OffsetDateTime::now_utc());
    }
    false
}

/// Email/password sign-in with lockout + IP layers (server.ts order:
/// lockout pre-check → IP block → BA verify → record outcome).
#[allow(clippy::too_many_arguments)]
pub async fn sign_in_email(
    state: &AuthState,
    email: &str,
    password: &str,
    remember: bool,
    ip: &str,
    user_agent: Option<&str>,
    cookie_header: &str,
) -> AuthResult<SignInOutcome> {
    let now = OffsetDateTime::now_utc();
    let now_s = now.unix_timestamp();
    let key = email.trim().to_lowercase();
    if let Some(row) = repo::lockout_by_email(&state.pool, &key).await?
        && let Some(until) = row.lockout_until
        && until > now
    {
        return Err(AuthError::account_locked(until.unix_timestamp() - now_s));
    }
    if state.ip_signin.blocked_until(ip, now_s).is_some() {
        return Err(AuthError::too_many_requests());
    }
    let fail = |state: &AuthState, ip: &str| {
        state.ip_signin.record(
            ip,
            now_s,
            state.config.ip_signin_max,
            state.config.ip_signin_window_secs,
            state.config.ip_signin_block_secs,
        );
    };
    let Some(user) = repo::user_by_email(&state.pool, &key).await? else {
        fail(state, ip);
        record_failure(state, &key).await?;
        return Err(AuthError::invalid_credentials());
    };
    let Some(hash) = repo::credential_hash(&state.pool, &user.id).await? else {
        fail(state, ip);
        record_failure(state, &key).await?;
        return Err(AuthError::invalid_credentials());
    };
    let ok = verify_password_bounded(state, hash, password.to_string()).await?;
    if !ok {
        fail(state, ip);
        record_failure(state, &key).await?;
        return Err(AuthError::invalid_credentials());
    }
    if user.is_banned(now) {
        return Err(AuthError::forbidden(
            "USER_BANNED",
            user.ban_reason
                .clone()
                .unwrap_or_else(|| "You have been banned from this application".into()),
        ));
    }
    repo::delete_lockout(&state.pool, &key).await?;
    state.ip_signin.clear(ip);
    if user.two_factor_enabled.unwrap_or(false)
        && !trust_device_valid(state, cookie_header, &user.id).await
    {
        return two_factor_challenge(state, &user).await;
    }
    create_session(state, &user, Some(ip), user_agent, remember).await
}

async fn record_failure(state: &AuthState, email_key: &str) -> AuthResult<()> {
    let now = OffsetDateTime::now_utc();
    let current = repo::lockout_by_email(&state.pool, email_key)
        .await?
        .map(|r| r.failed_attempts.max(0) as u32)
        .unwrap_or(0);
    let (attempts, until_s) = lockout_after_failure(
        current,
        state.config.lockout_max_attempts,
        now.unix_timestamp(),
        state.config.lockout_minutes,
    );
    let until = until_s.and_then(|s| OffsetDateTime::from_unix_timestamp(s).ok());
    repo::upsert_lockout(&state.pool, email_key, attempts as i32, until, now).await?;
    Ok(())
}

/// Resolved session for get-session / guards.
pub struct ResolvedSession {
    /// Session JSON.
    pub session: Value,
    /// User JSON.
    pub user: Value,
    /// Raw token (when DB-resolved).
    pub token: Option<String>,
    /// Set-Cookie headers to emit (refresh / cache rewrite).
    pub cookies: Vec<String>,
}

/// get-session: cookieCache first (unless disabled), else DB with
/// sliding refresh (updateAge) + expiry/ban handling. None = no session
/// (BA returns JSON null, not an error).
pub async fn get_session(
    state: &AuthState,
    cookie_header: &str,
    disable_cookie_cache: bool,
) -> AuthResult<Option<ResolvedSession>> {
    let now = OffsetDateTime::now_utc();
    if !disable_cookie_cache
        && let Some(raw) = cookies::session_data_from_cookies(cookie_header)
        && let Ok(Some(cache)) = cookies::parse_session_data_cookie(
            &raw,
            &state.config.secret,
            now.unix_timestamp() * 1000,
        )
    {
        return Ok(Some(ResolvedSession {
            session: cache.session,
            user: cache.user,
            token: cookies::session_token_from_cookies(cookie_header, &state.config.secret),
            cookies: vec![],
        }));
    }
    let Some(token) = cookies::session_token_from_cookies(cookie_header, &state.config.secret)
    else {
        if cookie_header.contains("better-auth.session_token") {
            tracing::warn!(reason = "token_unverifiable", "auth.get_session_none");
        }
        return Ok(None);
    };
    let Some(mut session) = repo::session_by_token(&state.pool, &token).await? else {
        tracing::warn!(reason = "session_row_missing", "auth.get_session_none");
        return Ok(None);
    };
    if session.expires_at <= now {
        tracing::warn!(reason = "session_expired", "auth.get_session_none");
        repo::delete_session_by_token(&state.pool, &token).await?;
        return Ok(None);
    }
    let Some(user) = repo::user_by_id(&state.pool, &session.user_id).await? else {
        tracing::warn!(reason = "user_missing", "auth.get_session_none");
        return Ok(None);
    };
    if user.is_banned(now) {
        tracing::warn!(reason = "user_banned", "auth.get_session_none");
        return Ok(None);
    }
    let mut out_cookies = Vec::new();
    if (now - session.updated_at).whole_seconds() >= SESSION_UPDATE_AGE_SECS {
        session.expires_at = now + Duration::seconds(SESSION_EXPIRES_SECS);
        session.updated_at = now;
        repo::refresh_session(&state.pool, &session.id, session.expires_at, now).await?;
        out_cookies.push(cookies::session_cookie(
            &token,
            &state.config.secret,
            SESSION_EXPIRES_SECS,
        )?);
    }
    out_cookies.push(cookies::session_data_cookie(
        &session,
        &user,
        &state.config.secret,
        now.unix_timestamp() * 1000,
    )?);
    let _ = COOKIE_CACHE_MAX_AGE_SECS;
    Ok(Some(ResolvedSession {
        session: session.to_json(),
        user: user.to_json(),
        token: Some(token),
        cookies: out_cookies,
    }))
}

/// Require a DB-resolved session (sensitive endpoints).
pub async fn require_session(
    state: &AuthState,
    cookie_header: &str,
) -> AuthResult<(SessionRow, UserRow)> {
    let token = cookies::session_token_from_cookies(cookie_header, &state.config.secret)
        .ok_or_else(|| AuthError::unauthorized("UNAUTHORIZED", "Unauthorized"))?;
    let now = OffsetDateTime::now_utc();
    let session = repo::session_by_token(&state.pool, &token)
        .await?
        .filter(|s| s.expires_at > now)
        .ok_or_else(|| AuthError::unauthorized("UNAUTHORIZED", "Unauthorized"))?;
    let user = repo::user_by_id(&state.pool, &session.user_id)
        .await?
        .ok_or_else(|| AuthError::unauthorized("UNAUTHORIZED", "Unauthorized"))?;
    if user.is_banned(now) {
        return Err(AuthError::unauthorized("UNAUTHORIZED", "Unauthorized"));
    }
    Ok((session, user))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod relay_tests {
    use super::*;

    #[tokio::test]
    async fn unconfigured_relay_never_fakes_sent() {
        let mailer = PlatformMailer::new("", "secret");
        let err = mailer
            .send_auth_mail("a@b.c", "otp-sign-in", Some("123456"), None)
            .await
            .unwrap_err();
        assert!(err.contains("not configured"));
        assert!(!err.contains("123456"));
        let sms = PlatformSmsSender::new("", "secret");
        assert!(
            !sms.send_otp("tenant", "+8801712345678", "123456")
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn log_only_seams_report_honestly() {
        assert!(
            LogMailer
                .send_auth_mail("a@b.c", "reset", None, Some("https://x/r"))
                .await
                .is_ok()
        );
        assert!(
            !LogSmsSender
                .send_otp("tenant", "+8801712345678", "123456")
                .await
                .unwrap()
        );
    }
}
