//! OAuth social sign-in (wave 17), callback link leg (wave 27),
//! change-email. Evidence: BA 1.7.30 dist sign-in/callback/state/
//! link-account/update-user; EcoMate auth-options/server.ts.
//! State: database strategy, signed cookie 300 s, row 600 s.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use time::{Duration, OffsetDateTime};

use crate::config::EMAIL_VERIFICATION_TTL_SECS;
use crate::cookies;
use crate::errors::{AuthError, AuthResult};
use crate::formats::{
    create_email_verification_token, generate_code_verifier, generate_id, generate_oauth_state,
    oauth_state_identifier,
};
use crate::model::UserRow;
use crate::oauth_provider::{ProviderUser, authorization_url, form_encode, provider_def};
use crate::repo;
use crate::repo_oauth::AccountTokens;
use crate::service::{
    AuthState, SignInOutcome, create_session, trust_device_valid, two_factor_challenge,
};
use crate::signup::valid_email;

/// BA stateData JSON (database strategy).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateData {
    /// Post-callback redirect.
    #[serde(rename = "callbackURL")]
    pub callback_url: String,
    /// PKCE verifier.
    pub code_verifier: String,
    /// Error redirect (errorCallbackURL).
    #[serde(rename = "errorURL", skip_serializing_if = "Option::is_none", default)]
    pub error_url: Option<String>,
    /// New-user redirect.
    #[serde(
        rename = "newUserURL",
        skip_serializing_if = "Option::is_none",
        default
    )]
    pub new_user_url: Option<String>,
    /// Expiry, ms epoch (+600_000).
    pub expires_at: i64,
    /// Explicit sign-up request.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub request_sign_up: Option<bool>,
    /// The state value itself (mismatch check).
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub oauth_state: Option<String>,
    /// Link leg (BA stateData.link): link, don't sign in.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub link: Option<crate::account_link::LinkState>,
}

/// sign-in/social request body (BA socialSignInBodySchema subset).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignInSocialBody {
    pub provider: String,
    #[serde(rename = "callbackURL")]
    pub callback_url: Option<String>,
    #[serde(rename = "newUserCallbackURL")]
    pub new_user_callback_url: Option<String>,
    #[serde(rename = "errorCallbackURL")]
    pub error_callback_url: Option<String>,
    pub disable_redirect: Option<bool>,
    pub scopes: Option<Vec<String>>,
    /// Explicit sign-up request.
    pub request_sign_up: Option<bool>,
    pub login_hint: Option<String>,
    /// Extra authorization params (reserved keys dropped).
    pub additional_params: Option<serde_json::Map<String, Value>>,
    /// Google ID-token branch.
    pub id_token: Option<IdTokenBody>,
}

/// idToken branch body.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdTokenBody {
    pub token: String,
    pub nonce: Option<String>,
    /// Access token to persist.
    pub access_token: Option<String>,
    /// Refresh token to persist.
    pub refresh_token: Option<String>,
}

/// Dynamic base URL for the request host (BA dynamic baseURL).
pub fn base_url(state: &AuthState, host: &str) -> String {
    format!(
        "{}://{}/api/better-auth",
        state.config.base_protocol,
        host.trim()
    )
}

fn redirect_uri(state: &AuthState, host: &str, provider: &str) -> String {
    format!("{}/callback/{provider}", base_url(state, host))
}

/// POST /sign-in/social outcome: JSON body + cookies + Location.
pub struct SocialStartOutcome {
    /// `{url, redirect}` or id-token session body.
    pub body: Value,
    /// Set-Cookie headers (state cookie / session cookies).
    pub cookies: Vec<String>,
    /// Location header when redirect is enabled.
    pub location: Option<String>,
}

/// POST /sign-in/social (BA signInSocial + EcoMate strict gate).
pub async fn sign_in_social(
    state: &AuthState,
    host: &str,
    body: &SignInSocialBody,
    ip: &str,
    user_agent: Option<&str>,
    cookie_header: &str,
) -> AuthResult<SocialStartOutcome> {
    let Some(def) = provider_def(&body.provider) else {
        return Err(AuthError::not_found(
            "PROVIDER_NOT_FOUND",
            "Provider not found",
        ));
    };
    let Some(creds) = state.social_creds(def.id) else {
        tracing::warn!(
            provider = def.id,
            "auth.oauth.provider_not_configured: sign-in/social for disabled/unconfigured provider (check platform OAuth settings + AUTH_*_ID/SECRET env)"
        );
        // Empty creds = disabled in EcoMate → provider-not-found
        // (named divergence from BA 500, AUTH-COVERAGE).
        return Err(AuthError::not_found(
            "PROVIDER_NOT_FOUND",
            "Provider not found",
        ));
    };
    // Q11 strict gate (server.ts): loginHint identifies a TOTP user.
    if state.config.social_totp_strict
        && let Some(hint) = &body.login_hint
        && let Some(user) = repo::user_by_email(&state.pool, hint.trim()).await?
        && user.two_factor_enabled.unwrap_or(false)
    {
        tracing::info!("auth.social_totp.strict_rejected");
        return Err(AuthError::forbidden(
            "TWO_FACTOR_REQUIRED",
            "Two-factor authentication is required. Sign in with email and password.",
        ));
    }
    if let Some(id_token) = &body.id_token {
        if def.id != "google" {
            return Err(AuthError::not_found(
                "ID_TOKEN_NOT_SUPPORTED",
                "Provider does not support id token verification",
            ));
        }
        let user_info = state
            .oauth_client
            .verify_google_id_token(&creds, &id_token.token, id_token.nonce.as_deref())
            .await
            .map_err(|e| AuthError::internal_logged("oauth.google_id_token_verify", e))?;
        let Some(user_info) = user_info else {
            return Err(AuthError::unauthorized("INVALID_TOKEN", "Invalid token"));
        };
        let tokens = AccountTokens {
            access_token: id_token.access_token.clone(),
            refresh_token: id_token.refresh_token.clone(),
            id_token: Some(id_token.token.clone()),
            ..Default::default()
        };
        let outcome = handle_provider_user(
            state,
            def.id,
            &user_info,
            &tokens,
            ip,
            user_agent,
            cookie_header,
        )
        .await?;
        return match outcome {
            HandleOutcome::Session(o) => Ok(SocialStartOutcome {
                body: json!({
                    "redirect": false,
                    "token": o.body.get("token").cloned().unwrap_or(Value::Null),
                    "user": o.body.get("user").cloned().unwrap_or(Value::Null),
                }),
                cookies: o.cookies,
                location: None,
            }),
            HandleOutcome::TwoFactor(o) => Ok(SocialStartOutcome {
                body: o.body,
                cookies: o.cookies,
                location: None,
            }),
            HandleOutcome::Error(code) => Err(AuthError::unauthorized(
                "OAUTH_LINK_ERROR",
                code.replace('_', " "),
            )),
        };
    }
    let oauth_state = generate_oauth_state();
    let code_verifier = generate_code_verifier();
    let now = OffsetDateTime::now_utc();
    let callback_url = body
        .callback_url
        .clone()
        .unwrap_or_else(|| base_url(state, host));
    let state_data = StateData {
        callback_url,
        code_verifier: code_verifier.clone(),
        error_url: body.error_callback_url.clone(),
        new_user_url: body.new_user_callback_url.clone(),
        expires_at: now.unix_timestamp() * 1000 + 600_000,
        request_sign_up: body.request_sign_up,
        oauth_state: Some(oauth_state.clone()),
        link: None,
    };
    let value = serde_json::to_string(&state_data)
        .map_err(|e| AuthError::internal_logged("oauth.state_serialize", e))?;
    repo::replace_verification(
        &state.pool,
        &oauth_state_identifier(&oauth_state),
        &value,
        now + Duration::seconds(600),
        now,
    )
    .await?;
    let additional: Vec<(String, String)> = body
        .additional_params
        .as_ref()
        .map(|map| {
            map.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                .collect()
        })
        .unwrap_or_default();
    let url = authorization_url(
        &def,
        &creds,
        &oauth_state,
        &code_verifier,
        &redirect_uri(state, host, def.id),
        body.scopes.as_deref(),
        body.login_hint.as_deref(),
        &additional,
    );
    let state_cookie = cookies::signed_cookie(
        cookies::STATE_COOKIE,
        &oauth_state,
        &state.config.secret,
        300,
    )?;
    let redirect = !body.disable_redirect.unwrap_or(false);
    Ok(SocialStartOutcome {
        body: json!({ "url": url, "redirect": redirect }),
        cookies: vec![state_cookie],
        location: redirect.then_some(url),
    })
}

/// Callback outcome: always a redirect (BA callbackOAuth).
pub struct CallbackOutcome {
    /// Location target.
    pub location: String,
    /// Set-Cookie headers.
    pub cookies: Vec<String>,
}

fn append_error(base: &str, error: &str, description: Option<&str>) -> String {
    let sep = if base.contains('?') { '&' } else { '?' };
    let mut url = format!("{base}{sep}error={}", form_encode(error));
    if let Some(desc) = description.filter(|d| !d.is_empty()) {
        url.push_str(&format!("&error_description={}", form_encode(desc)));
    }
    url
}

/// GET /callback/{provider} (BA callbackOAuth order).
#[allow(clippy::too_many_arguments)]
pub async fn callback(
    state: &AuthState,
    host: &str,
    provider_id: &str,
    code: Option<&str>,
    error: Option<&str>,
    error_description: Option<&str>,
    oauth_state: Option<&str>,
    ip: &str,
    user_agent: Option<&str>,
    cookie_header: &str,
) -> AuthResult<CallbackOutcome> {
    let default_error_url = format!("{}/error", base_url(state, host));
    let fail = |base: &str, err: &str, cookies: Vec<String>| CallbackOutcome {
        location: append_error(base, err, None),
        cookies,
    };
    let Some(oauth_state) = oauth_state.filter(|s| !s.is_empty()) else {
        return Ok(fail(&default_error_url, "state_not_found", vec![]));
    };
    // parseGenericState: row + cookie must match; row consumed.
    let Some(raw) =
        repo::consume_verification_value(&state.pool, &oauth_state_identifier(oauth_state)).await?
    else {
        return Ok(fail(&default_error_url, "state_mismatch", vec![]));
    };
    let Ok(state_data) = serde_json::from_str::<StateData>(&raw) else {
        return Ok(fail(&default_error_url, "state_invalid", vec![]));
    };
    let error_base = state_data
        .error_url
        .clone()
        .unwrap_or_else(|| default_error_url.clone());
    let clear_state = vec![cookies::clear_cookie(cookies::STATE_COOKIE)];
    if state_data
        .oauth_state
        .as_deref()
        .is_some_and(|s| s != oauth_state)
    {
        return Ok(fail(&error_base, "state_mismatch", clear_state));
    }
    let cookie_state =
        cookies::signed_cookie_value(cookie_header, "better-auth.state", &state.config.secret);
    if cookie_state.as_deref() != Some(oauth_state) {
        return Ok(fail(&error_base, "state_mismatch", clear_state));
    }
    if state_data.expires_at < OffsetDateTime::now_utc().unix_timestamp() * 1000 {
        return Ok(fail(&error_base, "state_mismatch", clear_state));
    }
    if let Some(err) = error.filter(|e| !e.is_empty()) {
        return Ok(CallbackOutcome {
            location: append_error(&error_base, err, error_description),
            cookies: clear_state,
        });
    }
    let Some(code) = code.filter(|c| !c.is_empty()) else {
        return Ok(fail(&error_base, "no_code", clear_state));
    };
    let Some(def) = provider_def(provider_id) else {
        return Ok(fail(&error_base, "oauth_provider_not_found", clear_state));
    };
    let Some(creds) = state.social_creds(def.id) else {
        tracing::warn!(
            provider = def.id,
            "auth.oauth.provider_not_configured: callback for disabled/unconfigured provider"
        );
        return Ok(fail(&error_base, "oauth_provider_not_found", clear_state));
    };
    let tokens = match state
        .oauth_client
        .exchange_code(
            &def,
            &creds,
            code,
            &state_data.code_verifier,
            &redirect_uri(state, host, def.id),
        )
        .await
    {
        Ok(tokens) => tokens,
        Err(_) => return Ok(fail(&error_base, "invalid_code", clear_state)),
    };
    let user_info = match state.oauth_client.user_info(&def, &creds, &tokens).await {
        Ok(Some(info)) => info,
        _ => return Ok(fail(&error_base, "unable_to_get_user_info", clear_state)),
    };
    // Link leg before email/sign-in handling (BA callback).
    if let Some(link) = &state_data.link {
        return match crate::account_link::callback_link(state, link, def.id, &user_info, &tokens)
            .await?
        {
            Ok(()) => Ok(CallbackOutcome {
                location: state_data.callback_url.clone(),
                cookies: clear_state,
            }),
            Err(code) => Ok(fail(&error_base, code, clear_state)),
        };
    }
    if user_info.email.as_deref().unwrap_or_default().is_empty() {
        return Ok(fail(&error_base, "email_not_found", clear_state));
    }
    match handle_provider_user(
        state,
        def.id,
        &user_info,
        &tokens,
        ip,
        user_agent,
        cookie_header,
    )
    .await?
    {
        HandleOutcome::Session(o) => {
            let mut cookies = clear_state;
            cookies.extend(o.cookies);
            let is_register = o
                .body
                .get("isRegister")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let target = if is_register {
                state_data
                    .new_user_url
                    .clone()
                    .unwrap_or_else(|| state_data.callback_url.clone())
            } else {
                state_data.callback_url.clone()
            };
            Ok(CallbackOutcome {
                location: target,
                cookies,
            })
        }
        HandleOutcome::TwoFactor(o) => {
            // Q11: TWO_FACTOR_REQUIRED via errorCallbackURL.
            let mut cookies = clear_state;
            cookies.extend(o.cookies);
            Ok(fail(&error_base, "TWO_FACTOR_REQUIRED", cookies))
        }
        HandleOutcome::Error(code) => Ok(fail(&error_base, &code, clear_state)),
    }
}

/// Result of linking/creating + session minting.
pub enum HandleOutcome {
    /// Session created (body carries isRegister for callback).
    Session(SignInOutcome),
    /// TOTP challenge minted instead of a session (Q11).
    TwoFactor(SignInOutcome),
    /// BA error code for redirect (`account_not_linked`, …).
    Error(String),
}

/// BA handleOAuthUserInfo, EcoMate accountLinking config
/// (provider-verified email required to link; no trusted list).
#[allow(clippy::too_many_arguments)]
pub async fn handle_provider_user(
    state: &AuthState,
    provider_id: &str,
    info: &ProviderUser,
    tokens: &AccountTokens,
    ip: &str,
    user_agent: Option<&str>,
    cookie_header: &str,
) -> AuthResult<HandleOutcome> {
    let now = OffsetDateTime::now_utc();
    let email = info.email.clone().unwrap_or_default().to_lowercase();
    let existing_account =
        repo::account_by_provider_key(&state.pool, provider_id, &info.subject).await?;
    let (user, is_register) = if let Some(account) = existing_account {
        let Some(user) = repo::user_by_id(&state.pool, &account.user_id).await? else {
            return Ok(HandleOutcome::Error("unable_to_link_account".into()));
        };
        repo::update_oauth_account_tokens(&state.pool, &account.id, tokens, now).await?;
        if info.email_verified && !user.email_verified && email == user.email.to_lowercase() {
            repo::mark_email_verified(&state.pool, &user.id, now).await?;
        }
        (user, false)
    } else if let Some(user) = repo::user_by_email(&state.pool, &email).await? {
        if !info.email_verified {
            return Ok(HandleOutcome::Error("account_not_linked".into()));
        }
        repo::insert_oauth_account(
            &state.pool,
            provider_id,
            &info.subject,
            &user.id,
            tokens,
            now,
        )
        .await?;
        if !user.email_verified {
            repo::mark_email_verified(&state.pool, &user.id, now).await?;
        }
        (user, false)
    } else {
        let user = UserRow {
            id: generate_id(32),
            name: info.name.clone(),
            email: email.clone(),
            email_verified: info.email_verified,
            image: info.image.clone(),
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
        repo::insert_user_with_oauth_account(
            &state.pool,
            &user,
            provider_id,
            &info.subject,
            tokens,
            now,
        )
        .await
        .map_err(|e| AuthError::internal_logged("oauth.create_user", e))?;
        (user, true)
    };
    if user.is_banned(now) {
        return Ok(HandleOutcome::Error("unable_to_create_session".into()));
    }
    // Q11 social TOTP gate: challenge, trust-device honoured,
    // stale session cookies cleared.
    if user.two_factor_enabled.unwrap_or(false)
        && !trust_device_valid(state, cookie_header, &user.id).await
    {
        let mut outcome = two_factor_challenge(state, &user).await?;
        outcome
            .cookies
            .push(cookies::clear_cookie(cookies::SESSION_COOKIE));
        outcome
            .cookies
            .push(cookies::clear_cookie(cookies::SESSION_DATA_COOKIE));
        return Ok(HandleOutcome::TwoFactor(outcome));
    }
    let mut outcome = create_session(state, &user, Some(ip), user_agent, true).await?;
    if let Some(obj) = outcome.body.as_object_mut() {
        obj.insert("isRegister".into(), json!(is_register));
    }
    Ok(HandleOutcome::Session(outcome))
}

/// POST /change-email. Disabled in EcoMate → 400
/// CHANGE_EMAIL_DISABLED (Node parity); enabled flow behind flag.
pub async fn change_email(
    state: &AuthState,
    user: &UserRow,
    new_email_raw: &str,
    callback_url: Option<&str>,
) -> AuthResult<Vec<String>> {
    if !state.config.change_email_enabled {
        tracing::error!("Change email is disabled.");
        return Err(AuthError::bad_request(
            "CHANGE_EMAIL_DISABLED",
            "Change email is disabled",
        ));
    }
    if !valid_email(new_email_raw) {
        return Err(AuthError::bad_request("INVALID_EMAIL", "Invalid email"));
    }
    let new_email = new_email_raw.trim().to_lowercase();
    if new_email == user.email.to_lowercase() {
        return Err(AuthError::bad_request("BAD_REQUEST", "Email is the same"));
    }
    let now = OffsetDateTime::now_utc();
    let callback = form_encode(callback_url.unwrap_or("/"));
    let mint = |email: &str, update_to: Option<&str>, request_type: Option<&str>| {
        create_email_verification_token(
            &state.config.secret,
            email,
            update_to,
            Some(&user.id),
            request_type,
            now.unix_timestamp(),
            EMAIL_VERIFICATION_TTL_SECS,
        )
        .map_err(AuthError::from)
    };
    // Existing email: mint (timing parity) but send nothing.
    if repo::user_by_email(&state.pool, &new_email)
        .await?
        .is_some()
    {
        let _ = mint(&user.email, Some(&new_email), None)?;
        return Ok(vec![]);
    }
    // No sendChangeEmailConfirmation: mail NEW address directly.
    let token = mint(
        &user.email,
        Some(&new_email),
        Some("change-email-verification"),
    )?;
    let url = format!(
        "{}/api/better-auth/verify-email?token={token}&callbackURL={callback}",
        state.config.public_url
    );
    let _ = state
        .mailer
        .send_auth_mail(&new_email, "verification", None, Some(&url))
        .await;
    Ok(vec![])
}
