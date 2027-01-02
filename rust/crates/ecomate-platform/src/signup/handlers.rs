//! Signup handlers (Node SignupController + SignupService).
//! Secret legs are real: scrypt password hash (ecomate-auth
//! Better Auth format; Node bcrypt(12) — see report), SHA-256
//! token hashes, exactly-once conditional-UPDATE claims,
//! compensating delete/restore around the verification mail.
//! Named seams: central Better Auth user create (best-effort in
//! Node, logged), provisioning kick (fire-and-forget in Node,
//! logged; retry start leg is a conditional 501 because Node
//! would claim started:true), Redis rate-limit sharing
//! (in-process window, Node's own fallback shape).

use std::time::Duration;

use axum::Json;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::dto::{
    CreateSignup, SlugVerdict, bad, is_disposable_email, local_availability, normalize_phone,
    parse_module_selections, phone_variants, poisha_number, slug_message, token_shape_ok,
    validate_coupon, validate_create, validate_resend, validate_retry, validate_slug,
};
use super::mail;
use super::protect::{assert_captcha, assert_honeypot, assert_limit, consume};
use super::repo;
use crate::domains::config::sha256_hex;
use crate::error::{ApiError, HandlerResult};
use crate::state::PlatformState;
use ecomate_core::error::HttpError;

const TOKEN_TTL_MS: i64 = 24 * 60 * 60_000;

fn request_ip(headers: &HeaderMap) -> Option<String> {
    headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn user_agent(headers: &HeaderMap) -> Option<String> {
    headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
}

async fn load_rows(state: &PlatformState, purpose: &str) -> Result<Map<String, Value>, ApiError> {
    state
        .system_read(purpose, |conn| {
            Box::pin(async move { crate::settings::repo::load_rows(conn).await })
        })
        .await
}

/// Landing origin for verification links (DomainConfig
/// landingUrl: stored override, else https://{landing host}).
fn landing_url(rows: &Map<String, Value>) -> String {
    let domains = rows.get("domains").and_then(Value::as_object);
    if let Some(url) = domains
        .and_then(|d| d.get("landingUrl"))
        .and_then(Value::as_str)
        .filter(|u| u.starts_with("http://") || u.starts_with("https://"))
    {
        return url.trim_end_matches('/').to_string();
    }
    let landing_host = domains
        .and_then(|d| d.get("platformHosts"))
        .and_then(|h| h.get("landing"))
        .and_then(Value::as_str)
        .filter(|h| !h.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            let primary = domains
                .and_then(|d| d.get("primaryDomain"))
                .and_then(Value::as_str)
                .filter(|p| !p.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| {
                    std::env::var("SAAS_PRIMARY_DOMAIN")
                        .ok()
                        .filter(|p| !p.trim().is_empty())
                        .unwrap_or_default()
                });
            format!("www.{}", primary.trim().trim_start_matches("www."))
        });
    if let Ok(url) = std::env::var("PLATFORM_LANDING_URL")
        && (url.starts_with("http://") || url.starts_with("https://"))
        && domains.is_none()
    {
        return url.trim_end_matches('/').to_string();
    }
    if landing_host.is_empty() || landing_host == "www." {
        String::new()
    } else {
        format!("https://{landing_host}")
    }
}

/// Tenant absolute URL (DomainConfig.absoluteUrl, fallback-aware).
fn absolute_url(rows: &Map<String, Value>, slug: &str, path: &str) -> String {
    let domains = rows.get("domains").and_then(Value::as_object);
    let primary = domains
        .and_then(|d| d.get("primaryDomain"))
        .and_then(Value::as_str)
        .filter(|p| !p.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            std::env::var("SAAS_PRIMARY_DOMAIN")
                .ok()
                .filter(|p| !p.trim().is_empty())
                .unwrap_or_default()
        });
    let primary_healthy = std::env::var("SAAS_PRIMARY_UNHEALTHY").as_deref() != Ok("true")
        && domains
            .and_then(|d| d.get("primaryHealthy"))
            .and_then(Value::as_bool)
            != Some(false);
    let base = if !primary_healthy
        && let Some(fallback) = domains
            .and_then(|d| d.get("fallbackDomain"))
            .and_then(Value::as_str)
            .filter(|f| !f.is_empty())
    {
        fallback.to_string()
    } else {
        primary
    };
    if base.is_empty() {
        String::new()
    } else {
        format!("https://{slug}.{base}{path}")
    }
}

fn kick_provisioning_seam(signup_id: &str, context: &str) {
    // Node: fire-and-forget provisioning.startForSignup; the
    // response never claims provisioning finished. The Rust
    // provisioning seam is not wired in PlatformState yet —
    // the VERIFIED row stays retryable via /retry once it lands.
    tracing::warn!(
        signup_id,
        context,
        "provisioning kick not started: provisioning seam not wired in Rust"
    );
}

struct Basket {
    intent: String,
    plan_slug: String,
    billing_months: Option<i64>,
    modules: Vec<(String, i64)>,
    coupon_code: Option<String>,
}

/// Node validateBasket (catalogue validation before mail).
async fn validate_basket(state: &PlatformState, dto: &CreateSignup) -> Result<Basket, ApiError> {
    let intent = dto.intent.clone().unwrap_or_else(|| "trial".to_string());
    let modules = parse_module_selections(&dto.modules)?;
    let coupon_code = dto
        .coupon_code
        .as_deref()
        .map(|c| c.trim().to_uppercase())
        .filter(|c| !c.is_empty());
    if intent == "trial" {
        if !modules.is_empty() {
            return Err(bad(
                "Modules are bought with a paid plan — a trial package includes exactly what its console configuration lists",
            ));
        }
        if coupon_code.is_some() {
            return Err(bad(
                "Coupon codes apply to a purchase, not a free trial package",
            ));
        }
        if dto.billing_months.is_some_and(|m| m != 1) {
            return Err(bad("A trial package has no billing period"));
        }
        let plan_slug = dto.plan_slug.clone();
        let version = state
            .system_read("signup.public-capture", |conn| {
                Box::pin(async move { repo::resolve_trial(conn, plan_slug.as_deref()).await })
            })
            .await?;
        return Ok(Basket {
            intent,
            plan_slug: version
                .pointer("/plan/slug")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            billing_months: None,
            modules: Vec::new(),
            coupon_code: None,
        });
    }
    let (plan_slug, billing, coupon) = (
        dto.plan_slug.clone(),
        dto.billing_months,
        coupon_code.clone(),
    );
    let resolved = state
        .system_read("signup.public-capture", |conn| {
            Box::pin(async move {
                repo::resolve_purchase(
                    conn,
                    plan_slug.as_deref(),
                    billing,
                    &modules,
                    coupon.as_deref(),
                )
                .await
            })
        })
        .await?;
    Ok(Basket {
        intent,
        plan_slug: resolved
            .plan_version
            .pointer("/plan/slug")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        billing_months: Some(resolved.billing_months),
        modules: resolved
            .modules
            .iter()
            .map(|(add_on, quantity)| {
                (
                    add_on
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    *quantity,
                )
            })
            .collect(),
        coupon_code: resolved.coupon_code,
    })
}

/// expireStale: gated write (audit tx only when stale rows exist).
async fn expire_stale(state: &PlatformState) -> Result<(), ApiError> {
    let stale = state
        .system_read("signup.expire-stale", |conn| {
            Box::pin(async move { repo::has_stale(conn).await })
        })
        .await?;
    if !stale {
        return Ok(());
    }
    state
        .system_write("signup.expire-stale", |conn| {
            Box::pin(async move { repo::expire_stale(conn).await })
        })
        .await?;
    Ok(())
}

/// POST /api/public/signup (201)
pub async fn create(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let dto = validate_create(&body)?;
    let ip = request_ip(&headers);
    assert_limit(
        &format!("signup:ip:{}", ip.as_deref().unwrap_or("unknown")),
        5,
        10 * 60_000,
    )?;
    assert_honeypot(dto.website.as_deref())?;
    assert_captcha(dto.captcha_token.as_deref(), ip.as_deref()).await?;

    let slug = match validate_slug(&dto.slug) {
        SlugVerdict::Ok(slug) => slug,
        verdict => {
            return Err(bad(slug_message(&verdict).unwrap_or("Invalid slug")));
        }
    };
    let owner_email = dto.owner_email.trim().to_lowercase();
    let owner_phone = normalize_phone(dto.owner_phone.as_deref());
    if is_disposable_email(&owner_email) {
        return Err(bad(
            "Disposable email addresses are not supported. Use a permanent address.",
        ));
    }
    let basket = validate_basket(&state, &dto).await?;
    expire_stale(&state).await?;
    let phones = phone_variants(owner_phone.as_deref());
    let (slug2, email2) = (slug.clone(), owner_email.clone());
    let conflicts = state
        .system_read("signup.public-capture", |conn| {
            Box::pin(
                async move { repo::availability_conflicts(conn, &slug2, &email2, &phones).await },
            )
        })
        .await?;
    repo::throw_conflict(&conflicts)?;
    // Central identity preflight: an email that already has an
    // EcoMate account (staff/customer/another store) must not
    // silently ignore the password chosen here — provisioning
    // links the existing account and keeps its current
    // password, so the visitor would be locked out of the
    // password they just set. Fail before any signup write
    // with the sign-in path instead. Lookup failure fails
    // closed (502) rather than recreating the silent-ignore.
    let existing_identity =
        crate::tenants::provisioning_legs::lookup_owner_identity(&owner_email)
            .await
            .map_err(|e| ApiError(HttpError::new(502, e)))?;
    if existing_identity.is_some() {
        return Err(ApiError(HttpError::conflict(
            "This email already has an EcoMate account. Sign in with your current password to create another store, reset your password if you forgot it, or use a different email.".to_string(),
        )));
    }
    assert_limit(&format!("signup:email:{owner_email}"), 3, 60 * 60_000)?;

    let rows = load_rows(&state, "signup.settings").await?;
    let (require_email, require_phone) = repo::trial_flags(&rows);
    if require_phone {
        return Err(bad(
            "Phone verification is required for signup but is not available yet — please try again later",
        ));
    }

    // Password hash: Better Auth scrypt via ecomate-auth (Node
    // bcrypt cost 12; the stored hash feeds only the bootstrap
    // shape check downstream — format divergence named).
    let password_hash = ecomate_auth::formats::hash_scrypt_password(&dto.password)
        .map_err(|_| ApiError(HttpError::internal()))?;
    let token = ecomate_auth::formats::random_hex(32);
    let modules_json = repo::basket_json(&basket.intent, &basket.plan_slug, &basket.modules);
    let tenant_name = dto.tenant_name.trim().to_string();
    let ua = user_agent(&headers);
    let input = repo::CreateRow {
        tenant_name: &tenant_name,
        slug: &slug,
        owner_email: &owner_email,
        owner_phone: owner_phone.as_deref(),
        intent: &basket.intent,
        plan_slug: Some(&basket.plan_slug),
        billing_months: basket.billing_months,
        modules: modules_json,
        coupon_code: basket.coupon_code.as_deref(),
        password_hash: &password_hash,
        status: if require_email {
            "PENDING_EMAIL"
        } else {
            "VERIFIED"
        },
        verification_token_hash: None,
        verification_expires_at: require_email.then(|| repo::wall_offset_ms(TOKEN_TTL_MS)),
        verified_at: (!require_email).then(crate::rowjson::wall_now),
        ip_address: ip.as_deref(),
        user_agent: ua.as_deref(),
    };
    // Hash binds move into the tx closure; rebuild owned copies.
    let token_hash = require_email.then(|| sha256_hex(&token));
    let (tn, sl, em, ph, it, ps, cc, pwh, st, vth, vea, va, ipa, uaa) = (
        input.tenant_name.to_string(),
        input.slug.to_string(),
        input.owner_email.to_string(),
        input.owner_phone.map(str::to_string),
        input.intent.to_string(),
        input.plan_slug.map(str::to_string),
        input.coupon_code.map(str::to_string),
        input.password_hash.to_string(),
        input.status.to_string(),
        token_hash,
        input.verification_expires_at.clone(),
        input.verified_at.clone(),
        input.ip_address.map(str::to_string),
        input.user_agent.map(str::to_string),
    );
    let (billing, modules_json) = (input.billing_months, input.modules.clone());
    let signup = state
        .system_write("signup.secret.write", |conn| {
            Box::pin(async move {
                let row = repo::CreateRow {
                    tenant_name: &tn,
                    slug: &sl,
                    owner_email: &em,
                    owner_phone: ph.as_deref(),
                    intent: &it,
                    plan_slug: ps.as_deref(),
                    billing_months: billing,
                    modules: modules_json,
                    coupon_code: cc.as_deref(),
                    password_hash: &pwh,
                    status: &st,
                    verification_token_hash: vth.as_deref(),
                    verification_expires_at: vea,
                    verified_at: va,
                    ip_address: ipa.as_deref(),
                    user_agent: uaa.as_deref(),
                };
                repo::insert_signup(conn, &row).await
            })
        })
        .await?;
    let signup_id = signup
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    // Central identity create is best-effort in Node (failure
    // logged, provisioning creates the user later). No central
    // seam in PlatformState — named, never faked.
    tracing::warn!(
        signup_id,
        "central Better Auth user create not attempted: CentralAuthClient seam not wired in Rust"
    );

    let response = |message: &str| {
        (
            StatusCode::CREATED,
            Json(json!({
                "signupId": signup_id,
                "status": signup.get("status").cloned().unwrap_or(Value::Null),
                "email": owner_email,
                "intent": basket.intent,
                "planSlug": basket.plan_slug,
                "billingMonths": basket.billing_months,
                "modules": basket.modules.iter()
                    .map(|(id, quantity)| json!({"id": id, "quantity": quantity}))
                    .collect::<Vec<_>>(),
                "couponCode": basket.coupon_code,
                "message": message,
            })),
        )
            .into_response()
    };

    if !require_email {
        kick_provisioning_seam(&signup_id, "signup");
        return Ok(response(if basket.intent == "purchase" {
            "Your store is being created. Log in to complete the payment and activate your plan."
        } else {
            "Your store is being created."
        }));
    }

    let verification_url = format!("{}/verify-email?token={token}", landing_url(&rows));
    if let Err(err) = mail::send_verification(
        &rows,
        &owner_email,
        signup
            .get("tenantName")
            .and_then(Value::as_str)
            .unwrap_or(&tenant_name),
        &verification_url,
    )
    .await
    {
        // Compensating delete so the same email/slug can retry.
        let id = signup_id.clone();
        if let Err(cleanup) = state
            .system_write("signup.secret.write", |conn| {
                Box::pin(async move { repo::delete_signup(conn, &id).await })
            })
            .await
        {
            tracing::error!(
                signup_id,
                error = ?cleanup.0.message,
                "signup cleanup after mail failure failed"
            );
        }
        return Err(err);
    }
    Ok(response(
        "Check your email for the verification link. It expires in 24 hours.",
    ))
}

/// Slug query.
#[derive(Deserialize)]
pub struct SlugQuery {
    slug: Option<String>,
}

/// GET /api/public/signup/subdomain-availability (always 200,
/// no-store; 429 only from the rate limit).
pub async fn subdomain_availability(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Query(q): Query<SlugQuery>,
) -> Result<Response, ApiError> {
    let ip = request_ip(&headers);
    if !consume(
        &format!("subdomain-check:ip:{}", ip.as_deref().unwrap_or("unknown")),
        30,
        Duration::from_millis(60_000),
    ) {
        return Err(ApiError(HttpError::new(
            429,
            "Too many availability checks. Please try again in a moment.",
        )));
    }
    let raw = q.slug.as_deref().unwrap_or_default();
    let body = match local_availability(raw) {
        Some((slug, reason)) => json!({
            "slug": slug, "available": false, "reason": reason,
        }),
        None => {
            let slug = super::dto::normalise_slug(raw);
            let slug2 = slug.clone();
            let taken = state
                .system_read("signup.public-capture", |conn| {
                    Box::pin(async move { repo::slug_taken(conn, &slug2).await })
                })
                .await?;
            if taken {
                json!({"slug": slug, "available": false, "reason": "taken"})
            } else {
                json!({"slug": slug, "available": true, "reason": "available"})
            }
        }
    };
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(body)).into_response())
}

/// Token query.
#[derive(Deserialize)]
pub struct TokenQuery {
    token: Option<String>,
}

fn token_hash(raw: Option<&str>) -> Result<String, ApiError> {
    let token = raw.unwrap_or_default().trim();
    if !token_shape_ok(token) {
        return Err(bad("Invalid verification token"));
    }
    Ok(sha256_hex(&token.to_lowercase()))
}

/// GET /api/public/signup/verify
pub async fn verify_token(
    State(state): State<PlatformState>,
    Query(q): Query<TokenQuery>,
) -> HandlerResult {
    let hash = token_hash(q.token.as_deref())?;
    let claim = state
        .system_write("signup.secret.write", |conn| {
            Box::pin(async move { repo::claim_verification(conn, &hash).await })
        })
        .await?;
    let verified_body = |signup: &Value, already: bool| {
        json!({
            "verified": true,
            "alreadyVerified": already,
            "slug": signup.get("slug").cloned().unwrap_or(Value::Null),
            "tenantName": signup.get("tenantName").cloned().unwrap_or(Value::Null),
            "intent": signup.get("intent").and_then(Value::as_str).unwrap_or("trial"),
            "planSlug": signup.get("planSlug").cloned().unwrap_or(Value::Null),
        })
    };
    match claim {
        repo::VerifyClaim::NotFound => Err(ApiError(HttpError::not_found(
            "Verification link is not valid",
        ))),
        repo::VerifyClaim::AlreadyVerified(signup) => {
            kick_provisioning_seam(
                signup.get("id").and_then(Value::as_str).unwrap_or_default(),
                "signup",
            );
            Ok(Json(verified_body(&signup, true)))
        }
        repo::VerifyClaim::Cancelled(_) => {
            Err(ApiError(HttpError::new(410, "This signup was cancelled")))
        }
        repo::VerifyClaim::Expired(_, _) => Err(ApiError(HttpError::new(
            410,
            "This verification link has expired. Request a new one from the signup page.",
        ))),
        repo::VerifyClaim::Verified(signup) => {
            kick_provisioning_seam(
                signup.get("id").and_then(Value::as_str).unwrap_or_default(),
                "signup",
            );
            Ok(Json(verified_body(&signup, false)))
        }
    }
}

/// GET /api/public/signup/status
pub async fn status(
    State(state): State<PlatformState>,
    Query(q): Query<TokenQuery>,
) -> HandlerResult {
    let hash = token_hash(q.token.as_deref())?;
    let row = state
        .system_read("signup.public-capture", |conn| {
            Box::pin(async move { repo::status_row(conn, &hash).await })
        })
        .await?
        .ok_or_else(|| ApiError(HttpError::not_found("Signup not found")))?;
    let signup = row.get("signup").cloned().unwrap_or(Value::Null);
    let job = row.get("job").cloned().unwrap_or(Value::Null);
    let tenant = row.get("tenant").cloned().unwrap_or(Value::Null);
    // Invoice leg in its own read; errors swallow to null (Node).
    let invoice =
        if !tenant.is_null() && signup.get("intent").and_then(Value::as_str) == Some("purchase") {
            let tenant_id = tenant
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            state
                .system_read("signup.public-capture", |conn| {
                    Box::pin(async move { repo::latest_invoice(conn, &tenant_id).await })
                })
                .await
                .ok()
                .flatten()
        } else {
            None
        };
    let invoice_json = invoice.map(|mut inv| {
        if let Some(obj) = inv.as_object_mut() {
            let total = obj
                .get("total")
                .and_then(Value::as_str)
                .and_then(super::dto::parse_poisha)
                .unwrap_or(0);
            obj.insert("total".into(), poisha_number(total));
        }
        inv
    });
    let ready = job.get("status").and_then(Value::as_str) == Some("SUCCEEDED");
    let slug = signup
        .get("slug")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let urls = if !tenant.is_null() && ready {
        let rows = load_rows(&state, "signup.settings").await?;
        json!({
            "admin": absolute_url(&rows, &slug, "/admin/"),
            "storefront": absolute_url(&rows, &slug, "/"),
        })
    } else {
        Value::Null
    };
    Ok(Json(json!({
        "status": signup.get("status").cloned().unwrap_or(Value::Null),
        "slug": signup.get("slug").cloned().unwrap_or(Value::Null),
        "tenantName": signup.get("tenantName").cloned().unwrap_or(Value::Null),
        "intent": signup.get("intent").and_then(Value::as_str).unwrap_or("trial"),
        "planSlug": signup.get("planSlug").cloned().unwrap_or(Value::Null),
        "billingMonths": signup.get("billingMonths").cloned().unwrap_or(Value::Null),
        "modules": signup.get("modules").cloned().unwrap_or_else(|| json!([])),
        "couponCode": signup.get("couponCode").cloned().unwrap_or(Value::Null),
        "tenantStatus": tenant.get("status").cloned().unwrap_or(Value::Null),
        "invoice": invoice_json,
        "ready": ready,
        "urls": urls,
        "provisioning": if job.is_null() {
            Value::Null
        } else {
            json!({
                "status": job.get("status").cloned().unwrap_or(Value::Null),
                "step": job.get("step").cloned().unwrap_or(Value::Null),
                "attempts": job.get("attempts").cloned().unwrap_or(Value::Null),
            })
        },
    })))
}

/// POST /api/public/signup/coupon/validate (200)
pub async fn validate_coupon_quote(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> HandlerResult {
    let dto = validate_coupon(&body)?;
    let ip = request_ip(&headers);
    assert_limit(
        &format!("coupon-quote:ip:{}", ip.as_deref().unwrap_or("unknown")),
        10,
        10 * 60_000,
    )?;
    let modules = parse_module_selections(&dto.modules)?;
    let (plan_slug, billing, code) = (dto.plan_slug.clone(), dto.billing_months, dto.code.clone());
    let (resolved, coupon) = state
        .system_read("signup.public-capture", |conn| {
            Box::pin(async move {
                let resolved =
                    repo::resolve_purchase(conn, Some(&plan_slug), billing, &modules, Some(&code))
                        .await?;
                let plan_id = resolved
                    .plan_version
                    .pointer("/plan/id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let coupon = repo::assert_coupon_usable(conn, &code, &plan_id).await?;
                Ok::<_, ApiError>((resolved, coupon))
            })
        })
        .await?;
    let (subtotal, advance) = repo::purchase_totals_poisha(&resolved);
    let after_advance = subtotal - advance;
    let coupon_discount = repo::quote_coupon_discount(&coupon, after_advance);
    Ok(Json(json!({
        "valid": true,
        "code": resolved.coupon_code,
        "subtotal": poisha_number(subtotal),
        "advanceDiscount": poisha_number(advance),
        "couponDiscount": poisha_number(coupon_discount),
        "total": poisha_number(after_advance - coupon_discount),
        "billingMonths": resolved.billing_months,
    })))
}

/// POST /api/public/signup/resend (200, enumeration-safe)
pub async fn resend(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> HandlerResult {
    let dto = validate_resend(&body)?;
    let ip = request_ip(&headers);
    assert_limit(
        &format!("resend:ip:{}", ip.as_deref().unwrap_or("unknown")),
        5,
        10 * 60_000,
    )?;
    assert_honeypot(dto.website.as_deref())?;
    assert_captcha(dto.captcha_token.as_deref(), ip.as_deref()).await?;
    let owner_email = dto.email.trim().to_lowercase();
    assert_limit(&format!("resend:email:{owner_email}"), 3, 10 * 60_000)?;
    expire_stale(&state).await?;

    let message =
        "If a pending signup exists for this email, a new verification link has been sent.";
    let token = ecomate_auth::formats::random_hex(32);
    let rotated_hash = sha256_hex(&token);
    let (email2, hash2) = (owner_email.clone(), rotated_hash.clone());
    let rotation = state
        .system_write("signup.secret.write", |conn| {
            Box::pin(async move {
                repo::rotate_verification(
                    conn,
                    &email2,
                    &hash2,
                    &repo::wall_offset_ms(TOKEN_TTL_MS),
                )
                .await
            })
        })
        .await?;
    let Some(rotation) = rotation else {
        return Ok(Json(json!({"message": message})));
    };
    let rows = load_rows(&state, "signup.settings").await?;
    let verification_url = format!("{}/verify-email?token={token}", landing_url(&rows));
    if let Err(err) = mail::send_verification(
        &rows,
        &owner_email,
        &rotation.tenant_name,
        &verification_url,
    )
    .await
    {
        let (id, rotated) = (rotation.id.clone(), rotated_hash.clone());
        let (prev_hash, prev_exp) = (
            rotation.previous_hash.clone(),
            rotation.previous_expires_at.clone(),
        );
        let _ = state
            .system_write("signup.secret.write", |conn| {
                Box::pin(async move {
                    repo::restore_verification(
                        conn,
                        &id,
                        &rotated,
                        prev_hash.as_deref(),
                        prev_exp.as_deref(),
                    )
                    .await
                })
            })
            .await;
        return Err(err);
    }
    Ok(Json(json!({"message": message})))
}

/// POST /api/public/signup/retry (202)
pub async fn retry(
    State(state): State<PlatformState>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let raw = validate_retry(&body)?;
    let hash = token_hash(Some(&raw))?;
    assert_limit(&format!("provision-retry:{hash}"), 5, 60 * 60_000)?;
    let row = state
        .system_read("signup.public-capture", |conn| {
            Box::pin(async move { repo::retry_row(conn, &hash).await })
        })
        .await?
        .ok_or_else(|| ApiError(HttpError::not_found("Signup not found")))?;
    let signup = row.get("signup").cloned().unwrap_or(Value::Null);
    let job = row.get("job").cloned().unwrap_or(Value::Null);
    if signup.get("status").and_then(Value::as_str) != Some("VERIFIED") {
        return Err(bad("Verify your email before retrying setup"));
    }
    if !job.is_null()
        && matches!(
            job.get("status").and_then(Value::as_str),
            Some("SUCCEEDED" | "RUNNING")
        )
    {
        return Ok((
            StatusCode::ACCEPTED,
            Json(json!({
                "started": false,
                "provisioning": {
                    "status": job.get("status").cloned().unwrap_or(Value::Null),
                    "step": job.get("step").cloned().unwrap_or(Value::Null),
                    "attempts": job.get("attempts").cloned().unwrap_or(Value::Null),
                },
            })),
        )
            .into_response());
    }
    // Node would kick provisioning and claim started:true. The
    // provisioning seam is not wired in PlatformState, so this
    // leg is a named conditional 501 after the real decision
    // read — never a fake started:true.
    Err(ApiError::not_ported(
        "Provisioning start/retry kick (ProvisioningService.startForSignup/retry seam)",
    ))
}
