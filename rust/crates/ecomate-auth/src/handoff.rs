//! Social + impersonation handoff endpoints (wave 17).
//!
//! Evidence: Node `social-handoff.ts`, `impersonation-handoff.ts`,
//! `server.ts` (/auth/social/start|app-return), `config.ts`.
//! Codes: 32 random bytes hex, SHA-256 at rest, single-use atomic
//! claim, TTL social 300 s / impersonation 900 s (clamped).
//! Return-to validation is allowlist-only against the tenant
//! registry; a raw URL is never echoed unvalidated.

use serde_json::{Value, json};
use time::{Duration, OffsetDateTime};

use crate::cookies;
use crate::errors::{AuthError, AuthResult};
use crate::formats::{
    generate_handoff_code, handoff_code_shape_ok, hash_handoff_code, symmetric_decrypt_versioned,
};
use crate::oauth_provider::form_encode;
use crate::origin::normalize_host;
use crate::repo;
use crate::service::{AuthState, SessionOverrides, create_session_with_overrides, require_session};

/// Central auth hosts (social-handoff CENTRAL_HOSTS).
pub const CENTRAL_HOSTS: [&str; 2] = ["auth.em.commercians.com", "auth.staging.em.commercians.com"];
/// Mobile app marker path.
pub const APP_RETURN_PATH: &str = "/auth/social/app-return";
/// App handoff returnTo sentinel.
pub const APP_HANDOFF_RETURN_TO: &str = "app";
/// Console/app sentinel organization id.
pub const CONSOLE_SOCIAL_ORG_ID: &str = "platform";
const RETURN_TO_PATHS: [&str; 5] = ["/", "/admin", "/pos", "/account", "/login"];
const FAIL_PATH: &str = "/admin/sign-in?error=social_failed";
const IMPERSONATION_FAIL: &str = "/admin/sign-in?error=impersonation_failed";

/// Validated return-to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidReturnTo {
    /// Normalized return-to URL.
    pub return_to: String,
    /// Host.
    pub host: String,
    /// Organization id (tenant id or `platform` sentinel).
    pub organization_id: String,
    /// Mobile-app marker return-to.
    pub app_return: bool,
}

struct ParsedUrl {
    host: String,
    path: String,
    query: String,
    has_userinfo: bool,
}

fn parse_https_url(raw: &str) -> Option<ParsedUrl> {
    let rest = raw.strip_prefix("https://")?;
    let (authority, tail) = match rest.find(['/', '?', '#']) {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let has_userinfo = authority.contains('@');
    let hostport = authority.rsplit('@').next()?;
    let host = normalize_host(hostport);
    if host.is_empty() {
        return None;
    }
    let tail = tail.split('#').next().unwrap_or(tail);
    let (path, query) = match tail.split_once('?') {
        Some((p, q)) => (if p.is_empty() { "/" } else { p }, q),
        None => (tail, ""),
    };
    Some(ParsedUrl {
        host,
        path: path.to_string(),
        query: query.to_string(),
        has_userinfo,
    })
}

fn query_has(query: &str, key: &str) -> bool {
    query
        .split('&')
        .any(|pair| pair.split('=').next() == Some(key))
}

/// Validate a return-to URL (social-handoff validateReturnTo).
/// Fail closed: non-HTTPS, userinfo, code/token params, central
/// host (except app marker), non-login path, unknown tenant host.
pub async fn validate_return_to(state: &AuthState, raw: Option<&str>) -> Option<ValidReturnTo> {
    let raw = raw.filter(|r| !r.is_empty())?;
    // WHATWG URL normalization parity: reject backslash and
    // dot-segments (raw or %2e) that browsers resolve elsewhere.
    let lower = raw.to_lowercase();
    if raw.contains('\\')
        || lower.contains("/../")
        || lower.contains("/./")
        || lower.contains("%2e%2e")
        || lower.ends_with("/..")
    {
        return None;
    }
    let url = parse_https_url(raw)?;
    if url.has_userinfo || query_has(&url.query, "code") || query_has(&url.query, "token") {
        return None;
    }
    if CENTRAL_HOSTS.contains(&url.host.as_str()) {
        if url.path == APP_RETURN_PATH {
            return Some(ValidReturnTo {
                return_to: raw.to_string(),
                host: url.host,
                organization_id: CONSOLE_SOCIAL_ORG_ID.to_string(),
                app_return: true,
            });
        }
        return None;
    }
    let path_ok = RETURN_TO_PATHS.iter().any(|p| {
        if *p == "/" {
            url.path == "/"
        } else {
            url.path == *p || url.path.starts_with(&format!("{p}/"))
        }
    });
    if !path_ok {
        return None;
    }
    if state
        .config
        .console_hosts
        .iter()
        .any(|h| h.to_lowercase() == url.host)
    {
        return Some(ValidReturnTo {
            return_to: raw.to_string(),
            host: url.host,
            organization_id: CONSOLE_SOCIAL_ORG_ID.to_string(),
            app_return: false,
        });
    }
    let organization_id = state.registry.tenant_id_for_host(&url.host).await?;
    Some(ValidReturnTo {
        return_to: raw.to_string(),
        host: url.host,
        organization_id,
        app_return: false,
    })
}

/// Consume-side host proof (social: fail closed; impersonation
/// shares proofs A/B but warning-accepts when no registry).
pub async fn is_host_of_organization(
    state: &AuthState,
    host: &str,
    organization_id: &str,
) -> AuthResult<bool> {
    let normalized = normalize_host(host);
    if organization_id == CONSOLE_SOCIAL_ORG_ID {
        return Ok(state
            .config
            .console_hosts
            .iter()
            .any(|h| h.to_lowercase() == normalized));
    }
    let primary_base = state
        .registry
        .primary_base_domain()
        .await
        .unwrap_or_else(|| state.config.tenant_primary_domain.clone())
        .trim()
        .to_lowercase();
    if !primary_base.is_empty() {
        let suffix = format!(".{primary_base}");
        if let Some(slug) = normalized.strip_suffix(&suffix) {
            let org = repo::org_by_id(&state.pool, organization_id).await?;
            return Ok(org.and_then(|o| o.slug).as_deref() == Some(slug));
        }
    }
    match state.registry.hosts_for_tenant(organization_id).await {
        Some(hosts) => Ok(hosts.contains(&normalized)),
        None => Ok(false),
    }
}

/// Redirect outcome shared by handoff GET endpoints.
pub struct RedirectOutcome {
    /// Location target.
    pub location: String,
    /// Set-Cookie headers.
    pub cookies: Vec<String>,
}

fn with_error_param(url: &str, error: &str) -> String {
    let sep = if url.contains('?') { '&' } else { '?' };
    format!("{url}{sep}error={}", form_encode(error))
}

async fn mint_social_code(
    state: &AuthState,
    user_id: &str,
    organization_id: &str,
    return_to: &str,
) -> AuthResult<String> {
    let code = generate_handoff_code();
    let now = OffsetDateTime::now_utc();
    repo::insert_social_handoff(
        &state.pool,
        &hash_handoff_code(&code),
        user_id,
        organization_id,
        return_to,
        now + Duration::seconds(state.config.social_handoff_ttl_secs),
        now,
    )
    .await?;
    Ok(code)
}

/// GET /social/landing?rt= (central host): session → mint code →
/// redirect to tenant consume (or app scheme). No session → back
/// to the tenant login with `error=social_failed`.
pub async fn social_landing(
    state: &AuthState,
    rt: Option<&str>,
    cookie_header: &str,
) -> AuthResult<RedirectOutcome> {
    let Some(valid) = validate_return_to(state, rt).await else {
        return Err(AuthError::bad_request(
            "BAD_REQUEST",
            "invalid return-to URL",
        ));
    };
    let Ok((_session, user)) = require_session(state, cookie_header).await else {
        tracing::warn!(host = %valid.host, org = %valid.organization_id, "auth.social.landing_no_session");
        return Ok(RedirectOutcome {
            location: with_error_param(&valid.return_to, "social_failed"),
            cookies: vec![],
        });
    };
    let code = mint_social_code(
        state,
        &user.id,
        &valid.organization_id,
        if valid.app_return {
            APP_HANDOFF_RETURN_TO
        } else {
            &valid.return_to
        },
    )
    .await?;
    if valid.app_return {
        return Ok(RedirectOutcome {
            location: format!("ecomate://auth/social?code={code}"),
            cookies: vec![],
        });
    }
    tracing::info!(host = %valid.host, org = %valid.organization_id, "auth.social.landing_minted");
    Ok(RedirectOutcome {
        location: format!(
            "https://{}/api/better-auth/social/consume?code={code}&rt={}",
            valid.host,
            form_encode(&valid.return_to)
        ),
        cookies: vec![],
    })
}

/// GET /social/error?rt=&error= (BA redirectOnError landing).
pub async fn social_error(
    state: &AuthState,
    rt: Option<&str>,
    error: Option<&str>,
) -> AuthResult<RedirectOutcome> {
    let Some(valid) = validate_return_to(state, rt).await else {
        return Err(AuthError::bad_request(
            "BAD_REQUEST",
            "invalid return-to URL",
        ));
    };
    if error == Some("TWO_FACTOR_REQUIRED") {
        return Ok(RedirectOutcome {
            location: format!("/auth/two-factor?rt={}", form_encode(&valid.return_to)),
            cookies: vec![],
        });
    }
    let safe = error
        .filter(|e| {
            !e.is_empty()
                && e.len() <= 64
                && e.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
        .unwrap_or("social_failed");
    if valid.app_return {
        return Ok(RedirectOutcome {
            location: format!("ecomate://auth/social?error={safe}"),
            cookies: vec![],
        });
    }
    Ok(RedirectOutcome {
        location: with_error_param(&valid.return_to, safe),
        cookies: vec![],
    })
}

/// GET /social/consume?code=&rt= (tenant host): atomic claim,
/// host proof, fresh session, redirect to the stored return-to.
/// Every failure redirects to the validated rt (or admin sign-in)
/// with `error=social_failed`; the code is burned on claim.
pub async fn social_consume(
    state: &AuthState,
    host: &str,
    code: Option<&str>,
    rt: Option<&str>,
    ip: &str,
    user_agent: Option<&str>,
) -> AuthResult<RedirectOutcome> {
    let fail_target = match validate_return_to(state, rt).await {
        Some(valid) => with_error_param(&valid.return_to, "social_failed"),
        None => FAIL_PATH.to_string(),
    };
    let fail = RedirectOutcome {
        location: fail_target,
        cookies: vec![],
    };
    let Some(code) = code.filter(|c| handoff_code_shape_ok(c)) else {
        tracing::warn!(host = %host, reason = "bad_code_shape", "auth.social.consume_failed");
        return Ok(fail);
    };
    let now = OffsetDateTime::now_utc();
    let Some(row) = repo::claim_social_handoff(
        &state.pool,
        &hash_handoff_code(code),
        now,
        Some(ip),
        user_agent,
    )
    .await?
    else {
        tracing::warn!(host = %host, reason = "claim_miss_expired_or_used", "auth.social.consume_failed");
        return Ok(fail);
    };
    if host.is_empty() || !is_host_of_organization(state, host, &row.organization_id).await? {
        tracing::warn!(host = %host, org = %row.organization_id, reason = "host_not_of_org", "auth.social.consume_failed");
        return Ok(fail);
    }
    let Some(user) = repo::user_by_id(&state.pool, &row.user_id).await? else {
        tracing::warn!(host = %host, reason = "user_missing", "auth.social.consume_failed");
        return Ok(fail);
    };
    if user.is_banned(now) {
        tracing::warn!(host = %host, reason = "user_banned", "auth.social.consume_failed");
        return Ok(fail);
    }
    let member = repo::member_exists(&state.pool, &row.organization_id, &row.user_id).await?;
    let overrides = SessionOverrides {
        active_organization_id: member.then(|| row.organization_id.clone()),
        ..Default::default()
    };
    let outcome =
        create_session_with_overrides(state, &user, Some(ip), user_agent, true, &overrides).await?;
    tracing::info!(host = %host, org = %row.organization_id, member, cookies = outcome.cookies.len(), "auth.social.consume_ok");
    // Platform console: returnTo is the login page itself; landing
    // back there relies on the login page auto-redirecting an
    // existing session, which staging evidence (2026-12-24) shows
    // does not happen — Boss bounced to login with a valid fresh
    // session. Send platform operators to the console root
    // (overview); auth/me + PlatformUser fallback authorize there.
    // Tenant return-tos keep Node behavior exactly.
    let location = if row.organization_id == CONSOLE_SOCIAL_ORG_ID {
        format!("https://{host}/")
    } else {
        row.return_to.clone()
    };
    tracing::info!(host = %host, location_path = if row.organization_id == CONSOLE_SOCIAL_ORG_ID { "/" } else { "return_to" }, "auth.social.consume_redirect");
    Ok(RedirectOutcome {
        location,
        cookies: outcome.cookies,
    })
}

/// POST /social/app-exchange {code} → `{token, cookieName, user}`.
/// Token is the SIGNED session-cookie value, also set as cookie.
pub async fn social_app_exchange(
    state: &AuthState,
    code: Option<&str>,
    ip: &str,
    user_agent: Option<&str>,
) -> AuthResult<(Value, Vec<String>)> {
    let invalid = || AuthError::bad_request("BAD_REQUEST", "invalid or expired code");
    let code = code
        .filter(|c| handoff_code_shape_ok(c))
        .ok_or_else(invalid)?;
    let now = OffsetDateTime::now_utc();
    let row = repo::claim_social_handoff(
        &state.pool,
        &hash_handoff_code(code),
        now,
        Some(ip),
        user_agent,
    )
    .await?
    .ok_or_else(invalid)?;
    if row.return_to != APP_HANDOFF_RETURN_TO || row.organization_id != CONSOLE_SOCIAL_ORG_ID {
        return Err(invalid());
    }
    let user = repo::user_by_id(&state.pool, &row.user_id)
        .await?
        .filter(|u| !u.is_banned(now))
        .ok_or_else(invalid)?;
    let outcome = create_session_with_overrides(
        state,
        &user,
        Some(ip),
        user_agent,
        true,
        &SessionOverrides::default(),
    )
    .await?;
    let raw_token = outcome
        .body
        .get("token")
        .and_then(Value::as_str)
        .ok_or_else(AuthError::internal)?
        .to_string();
    let signed = cookies::signed_cookie_wire_value(&raw_token, &state.config.secret)?;
    Ok((
        json!({
            "token": signed,
            "cookieName": cookies::SESSION_COOKIE,
            "user": { "id": user.id, "email": user.email, "name": user.name },
        }),
        outcome.cookies,
    ))
}

/// GET /impersonation/consume?token= — operator handoff consume.
/// Every failure redirects to admin sign-in with the generic
/// error; the reason stays in logs (impersonation-handoff.ts).
pub async fn impersonation_consume(
    state: &AuthState,
    host: &str,
    token: Option<&str>,
    ip: &str,
    user_agent: Option<&str>,
) -> AuthResult<RedirectOutcome> {
    let fail = |reason: &str| {
        tracing::warn!(reason, "auth.impersonation.consume_denied");
        RedirectOutcome {
            location: IMPERSONATION_FAIL.to_string(),
            cookies: vec![],
        }
    };
    let Some(token) = token.filter(|t| handoff_code_shape_ok(&t.to_lowercase())) else {
        return Ok(fail("invalid"));
    };
    let now = OffsetDateTime::now_utc();
    let Some(row) = repo::claim_impersonation_handoff(
        &state.pool,
        &hash_handoff_code(token),
        now,
        Some(ip),
        user_agent,
    )
    .await?
    else {
        return Ok(fail("already_used_or_expired"));
    };
    let Some(target) = repo::user_by_id(&state.pool, &row.target_user_id).await? else {
        return Ok(fail("target_unavailable"));
    };
    if target.banned.unwrap_or(false) {
        return Ok(fail("target_unavailable"));
    }
    if !repo::member_with_role_exists(
        &state.pool,
        &row.organization_id,
        &row.target_user_id,
        "owner",
    )
    .await?
    {
        return Ok(fail("target_unavailable"));
    }
    let Ok(admin_token) = symmetric_decrypt_versioned(
        &state.config.secret_key_refs(),
        Some(&state.config.secret),
        &row.admin_session_token_enc,
    ) else {
        return Ok(fail("decryption_failed"));
    };
    let admin_session = repo::session_by_token(&state.pool, &admin_token).await?;
    match admin_session {
        Some(s) if s.user_id == row.admin_user_id && s.expires_at > now => {}
        _ => return Ok(fail("admin_session_expired")),
    }
    // Host proof: strict slug, else registry; no registry
    // configured = Phase 1 warning-accept (dev parity).
    let bare = normalize_host(host);
    let primary_base = state
        .registry
        .primary_base_domain()
        .await
        .unwrap_or_else(|| state.config.tenant_primary_domain.clone())
        .trim()
        .to_lowercase();
    let suffix = format!(".{primary_base}");
    if !primary_base.is_empty() && bare.ends_with(&suffix) {
        let slug = bare.strip_suffix(&suffix).unwrap_or_default();
        let org = repo::org_by_id(&state.pool, &row.organization_id).await?;
        if org.and_then(|o| o.slug).as_deref() != Some(slug) {
            return Ok(fail("wrong_host"));
        }
    } else if state.registry.is_configured() {
        match state.registry.hosts_for_tenant(&row.organization_id).await {
            Some(hosts) if hosts.contains(&bare) => {}
            _ => return Ok(fail("unregistered_host")),
        }
    } else {
        tracing::warn!(host = %bare, "auth.impersonation.consume_custom_domain_host");
    }
    let overrides = SessionOverrides {
        active_organization_id: Some(row.organization_id.clone()),
        impersonated_by: Some(row.admin_user_id.clone()),
        expires_secs: Some(state.config.impersonation_ttl_secs),
    };
    // dontRememberMe session (Node createSession(user, true, …)).
    let outcome =
        create_session_with_overrides(state, &target, Some(ip), user_agent, false, &overrides)
            .await?;
    let mut cookies = outcome.cookies;
    cookies.push(cookies::signed_cookie(
        cookies::ADMIN_SESSION_COOKIE,
        &format!("{admin_token}:"),
        &state.config.secret,
        state.config.impersonation_ttl_secs,
    )?);
    // Best-effort platform callback; never blocks the redirect.
    if !state.config.platform_api_url.is_empty() {
        let url = format!(
            "{}/internal/impersonations/consumed",
            state.config.platform_api_url
        );
        let secret = state.config.internal_secret.clone();
        let body = json!({
            "handoffId": row.id,
            "organizationId": row.organization_id,
            "targetUserId": row.target_user_id,
            "adminUserId": row.admin_user_id,
            "consumedAt": crate::model::iso_ms(now),
        });
        tokio::spawn(async move {
            let client = reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(5))
                .build();
            match client {
                Ok(client) => match client
                    .post(url)
                    .header("x-platform-service-token", secret)
                    .json(&body)
                    .send()
                    .await
                {
                    Ok(resp) if resp.status().is_success() => {}
                    Ok(resp) => tracing::warn!(
                        status = resp.status().as_u16(),
                        "auth.impersonation_consumed_callback_failed"
                    ),
                    Err(e) => tracing::warn!(
                        error = %e,
                        "auth.impersonation_consumed_callback_failed"
                    ),
                },
                Err(e) => tracing::warn!(
                    error = %e,
                    "auth.impersonation_consumed_callback_client_failed"
                ),
            }
        });
    }
    Ok(RedirectOutcome {
        location: "/admin/".to_string(),
        cookies,
    })
}
