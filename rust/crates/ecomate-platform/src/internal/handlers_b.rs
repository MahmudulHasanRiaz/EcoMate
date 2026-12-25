//! Wave-22 internal handlers B: auth-mail, SaaS SMTP/SMS relays,
//! tenant SMS, balances, availability, top-ups.
//!
//! Wave 28: provider legs are real. SMTP via
//! settings::mail::send_message (existing hand-rolled transport,
//! no lettre dep in workspace), SMS via settings::sms::send
//! (MiMSMS/BulkSMSBD/Automas legs from the console test-send;
//! UmmahHostBD stays unconfigured — no provider docs, never
//! guessed). Platform settings secrets decrypt in memory only
//! (settings::repo::load_rows -> secret::decrypt_row, enc:v1).
//! Guard order and every `{sent:false,reason,...}` refusal shape
//! are unchanged. Metered relays charge BEFORE the provider leg
//! (balances_repo::consume, SEND ledger anchor per reference)
//! and refund the exact lots on provider failure
//! (`send_failed` + `refunded`); never a fake `sent`, never
//! silently eaten balance.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use serde::Deserialize;
use serde_json::{Value, json};

use super::balances_repo::{self, ConsumeResult, Kind};
use super::domains::domain_config_from_process_env;
use super::handlers::guard;
use super::validate::{
    assert_auth_mail, bad, normalize_bd_mobile, opt_email, opt_str, rate_assert, req_email,
    req_str, req_uuid, sms_segments, uuid,
};
use super::writes;
use crate::error::{ApiError, HandlerResult};
use crate::settings::value::{Rows, env_of};
use crate::settings::{mail, repo as settings_repo, sms as sms_gateway, value};
use crate::state::PlatformState;

fn not_found(m: &str) -> ApiError {
    ApiError(HttpError::not_found(m.to_string()))
}
fn suspended(status: &str) -> bool {
    matches!(status, "SUSPENDED" | "CANCELLED" | "DELETED")
}

/// All platform settings rows, secret fields decrypted in memory
/// only (enc:v1 via settings::secret; undecryptable = section
/// disabled, never plaintext fallback).
async fn load_rows(state: &PlatformState) -> Result<Rows, ApiError> {
    state
        .system_read("internal.read", |conn| {
            Box::pin(async move { settings_repo::load_rows(conn).await })
        })
        .await
}

fn branding(rows: &Rows) -> (String, String) {
    let b = value::branding_view(rows);
    (
        b["platformName"].as_str().unwrap_or("EcoMate").to_string(),
        b["supportEmail"].as_str().unwrap_or_default().to_string(),
    )
}

fn error_text(e: &ApiError) -> String {
    e.0.message
        .as_str()
        .unwrap_or("provider send failed")
        .to_string()
}

/// Refund a charged relay send; (refunded, remaining-after).
/// Refund failure is loud in logs and reported refunded=false —
/// callers must not retry under a fresh reference then.
async fn refund(
    state: &PlatformState,
    kind: Kind,
    tenant_id: &str,
    reference: &str,
    allocations: Vec<(String, i64)>,
    remaining_before: i64,
) -> (bool, i64) {
    let tenant = tenant_id.to_string();
    let reference = reference.to_string();
    match state
        .system_write("internal.write", |conn| {
            Box::pin(async move {
                balances_repo::refund(conn, kind, &tenant, &reference, &allocations).await
            })
        })
        .await
    {
        Ok(remaining) => (true, remaining),
        Err(e) => {
            tracing::error!(
                error = %error_text(&e),
                "relay refund failed; balance stays charged for this reference"
            );
            (false, remaining_before)
        }
    }
}

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Auth-mail subject/body per kind (Node PlatformMailService
/// auth templates; exact wording unpinned in this repo — OTP/URL
/// placement and kind split are the contract). OTP/URL are never
/// logged by callers.
fn auth_mail_content(
    kind: &str,
    otp: Option<&str>,
    url: Option<&str>,
    platform_name: &str,
) -> (String, String, String) {
    match kind {
        "otp-sign-in" | "otp-forget-password" | "otp-email-verification" => {
            let code = otp.unwrap_or_default();
            let purpose = match kind {
                "otp-sign-in" => "sign in",
                "otp-forget-password" => "reset your password",
                _ => "verify your email",
            };
            (
                format!("Your {platform_name} verification code"),
                format!(
                    "Your {platform_name} verification code to {purpose} is {code}. It expires in 15 minutes. If you did not request this, ignore this email."
                ),
                format!(
                    "<p>Your {} verification code to {} is <strong>{}</strong>.</p><p>It expires in 15 minutes. If you did not request this, ignore this email.</p>",
                    escape_html(platform_name),
                    purpose,
                    escape_html(code)
                ),
            )
        }
        "reset" => {
            let link = url.unwrap_or_default();
            (
                format!("Reset your {platform_name} password"),
                format!(
                    "Reset your {platform_name} password using this link: {link}\n\nIf you did not request this, ignore this email."
                ),
                format!(
                    "<p>Reset your {} password using this link:</p><p><a href=\"{}\">{}</a></p><p>If you did not request this, ignore this email.</p>",
                    escape_html(platform_name),
                    escape_html(link),
                    escape_html(link)
                ),
            )
        }
        "mfa-enabled" | "mfa-disabled" | "mfa-reset" | "mfa-policy-required" => {
            let (en, bn) = match kind {
                "mfa-enabled" => (
                    "Two-factor authentication was enabled on your account. If this was not you, contact support immediately.",
                    "আপনার অ্যাকাউন্টে টু-ফ্যাক্টর অথেনটিকেশন চালু করা হয়েছে। এটি আপনি না করে থাকলে অবিলম্বে সাপোর্টে যোগাযোগ করুন।",
                ),
                "mfa-disabled" => (
                    "Two-factor authentication was disabled on your account. If this was not you, contact support immediately.",
                    "আপনার অ্যাকাউন্টে টু-ফ্যাক্টর অথেনটিকেশন বন্ধ করা হয়েছে। এটি আপনি না করে থাকলে অবিলম্বে সাপোর্টে যোগাযোগ করুন।",
                ),
                "mfa-reset" => (
                    "An administrator reset two-factor authentication on your account and signed out all sessions. Please sign in and set it up again if your role requires it.",
                    "একজন অ্যাডমিনিস্ট্রেটর আপনার অ্যাকাউন্টের টু-ফ্যাক্টর অথেনটিকেশন রিসেট করেছেন এবং সব সেশন সাইন আউট করেছেন। আপনার ভূমিকার জন্য প্রয়োজন হলে সাইন ইন করে আবার চালু করুন।",
                ),
                _ => (
                    "Two-factor authentication is now required for your account. Please sign in and set it up within the grace period.",
                    "আপনার অ্যাকাউন্টের জন্য এখন টু-ফ্যাক্টর অথেনটিকেশন বাধ্যতামূলক। অনুগ্রহ করে সাইন ইন করে গ্রেস পিরিয়ডের মধ্যে এটি চালু করুন।",
                ),
            };
            (
                format!("{platform_name}: two-factor authentication update"),
                format!("{en}\n{bn}"),
                format!("<p>{}</p><p>{}</p>", escape_html(en), escape_html(bn)),
            )
        }
        _ => {
            // verification
            let link = url.unwrap_or_default();
            (
                format!("Verify your {platform_name} email"),
                format!(
                    "Verify your {platform_name} email using this link: {link}\n\nIf you did not request this, ignore this email."
                ),
                format!(
                    "<p>Verify your {} email using this link:</p><p><a href=\"{}\">{}</a></p><p>If you did not request this, ignore this email.</p>",
                    escape_html(platform_name),
                    escape_html(link),
                    escape_html(link)
                ),
            )
        }
    }
}

/// POST auth-mail/send (200). Validation + rate limits real;
/// SMTP unconfigured -> Node 503; configured -> real SMTP send.
/// OTP/URL never logged.
pub async fn auth_mail_send(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> HandlerResult {
    guard(&state, &headers)?;
    let to = req_email(&body, "to")?;
    if to.chars().count() > 254 {
        return Err(bad("to must be shorter than or equal to 254 characters"));
    }
    let kind = req_str(&body, "kind", 1, 64)?;
    const KINDS: [&str; 9] = [
        "otp-sign-in",
        "otp-forget-password",
        "otp-email-verification",
        "verification",
        "reset",
        "mfa-enabled",
        "mfa-disabled",
        "mfa-reset",
        "mfa-policy-required",
    ];
    if !KINDS.contains(&kind.as_str()) {
        return Err(bad(format!(
            "kind must be one of the following values: {}",
            KINDS.join(", ")
        )));
    }
    let otp = opt_str(&body, "otp", usize::MAX)?;
    let url = opt_str(&body, "url", 2048)?;
    // Domain config: stored `domains` row + env (registry parity).
    let stored = state
        .system_read("internal.read", |conn| {
            Box::pin(async move { writes::setting_row(conn, "domains").await })
        })
        .await?;
    let config = domain_config_from_process_env(stored.as_ref());
    let primary = config["primaryDomain"].as_str().unwrap_or("ecomate.bd");
    let app_domain = config["appDomain"].as_str().unwrap_or(primary);
    let base_domains: Vec<String> = config["baseDomains"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    assert_auth_mail(
        &kind,
        otp.as_deref(),
        url.as_deref(),
        &format!("auth.{app_domain}"),
        &base_domains,
    )?;
    rate_assert(
        &format!("auth-mail:to:{}", to.to_lowercase()),
        20,
        60_000,
        "Too many auth emails for this address. Try again later.",
    )?;
    rate_assert(
        "auth-mail:global",
        200,
        60_000,
        "Too many auth emails. Try again later.",
    )?;
    let configured = state
        .system_read("internal.read", |conn| {
            Box::pin(async move { balances_repo::smtp_configured(conn).await })
        })
        .await?;
    if !configured {
        return Err(ApiError(HttpError::new(
            503,
            "Email delivery is not configured. Set SMTP settings first.".to_string(),
        )));
    }
    let rows = load_rows(&state).await?;
    let smtp = value::smtp_effective(&rows, &env_of);
    if !smtp.configured {
        // Stored secret undecryptable (enc:v1, key missing/rotated)
        // disables the section in decrypt_row — same Node 503.
        return Err(ApiError(HttpError::new(
            503,
            "Email delivery is not configured. Set SMTP settings first.".to_string(),
        )));
    }
    let (platform_name, support_email) = branding(&rows);
    let (subject, text, html) =
        auth_mail_content(&kind, otp.as_deref(), url.as_deref(), &platform_name);
    mail::send_message(
        &smtp,
        &platform_name,
        &support_email,
        &mail::OutgoingMail {
            to,
            subject,
            text: Some(text),
            html: Some(html),
            reply_to: None,
        },
    )
    .await?;
    Ok(Json(json!({ "sent": true })))
}

/// POST saas-smtp/send (200).
pub async fn saas_smtp_send(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> HandlerResult {
    guard(&state, &headers)?;
    let tenant_id = req_uuid(&body, "tenantId")?;
    let to = req_email(&body, "to")?;
    let subject = req_str(&body, "subject", 1, 500)?;
    let html = opt_str(&body, "html", usize::MAX)?;
    let text = opt_str(&body, "text", usize::MAX)?;
    let reference = req_str(&body, "reference", 1, 200)?;
    let reply_to = opt_email(&body, "replyTo")?;
    let guard_tenant = tenant_id.clone();
    let (guard_row, smtp) = state
        .system_read("internal.read", |conn| {
            Box::pin(async move {
                let g = balances_repo::relay_guard(conn, Kind::Email, &guard_tenant).await?;
                let smtp = balances_repo::smtp_configured(conn).await?;
                Ok::<_, ApiError>((g, smtp))
            })
        })
        .await?;
    let Some(status) = guard_row.tenant_status else {
        return Err(not_found("Tenant not found"));
    };
    if suspended(&status) {
        return Ok(Json(json!({
            "sent": false, "reason": "tenant_suspended",
            "remaining": guard_row.balance,
        })));
    }
    if !guard_row.setting_exists {
        return Ok(Json(json!({
            "sent": false, "reason": "saas_smtp_disabled",
            "remaining": guard_row.balance,
        })));
    }
    if !smtp {
        return Ok(Json(json!({
            "sent": false, "reason": "platform_smtp_unconfigured",
            "remaining": guard_row.balance,
        })));
    }
    if guard_row.balance < 1 {
        return Ok(Json(json!({
            "sent": false, "reason": "email_balance_exhausted",
            "remaining": guard_row.balance,
        })));
    }
    let rows = load_rows(&state).await?;
    let smtp = value::smtp_effective(&rows, &env_of);
    if !smtp.configured {
        return Ok(Json(json!({
            "sent": false, "reason": "platform_smtp_unconfigured",
            "remaining": guard_row.balance,
        })));
    }
    let consume_tenant = tenant_id.clone();
    let consume_reference = reference.clone();
    let consumed = state
        .system_write("internal.write", |conn| {
            Box::pin(async move {
                balances_repo::consume(conn, Kind::Email, &consume_tenant, 1, &consume_reference)
                    .await
            })
        })
        .await?;
    let (remaining, allocations) = match consumed {
        ConsumeResult::Consumed {
            remaining,
            allocations,
        } => (remaining, allocations),
        ConsumeResult::Duplicate { remaining } => {
            return Ok(Json(json!({
                "sent": false, "reason": "duplicate_reference", "duplicate": true,
                "remaining": remaining,
            })));
        }
        ConsumeResult::Exhausted { remaining } => {
            return Ok(Json(json!({
                "sent": false, "reason": "email_balance_exhausted",
                "remaining": remaining,
            })));
        }
    };
    let (platform_name, support_email) = branding(&rows);
    let sent = mail::send_message(
        &smtp,
        &platform_name,
        &support_email,
        &mail::OutgoingMail {
            to,
            subject,
            text,
            html,
            reply_to,
        },
    )
    .await;
    match sent {
        Ok(()) => Ok(Json(json!({ "sent": true, "remaining": remaining }))),
        Err(e) => {
            let (refunded, remaining) = refund(
                &state,
                Kind::Email,
                &tenant_id,
                &reference,
                allocations,
                remaining,
            )
            .await;
            Ok(Json(json!({
                "sent": false, "reason": "send_failed", "refunded": refunded,
                "remaining": remaining, "error": error_text(&e),
            })))
        }
    }
}

struct SmsInput {
    tenant_id: String,
    to: String,
    message: String,
    reference: String,
}

fn sms_input(body: &Value) -> Result<SmsInput, ApiError> {
    Ok(SmsInput {
        tenant_id: req_uuid(body, "tenantId")?,
        to: req_str(body, "to", 1, 20)?,
        message: req_str(body, "message", 1, 500)?,
        reference: req_str(body, "reference", 1, 200)?,
    })
}

fn sms_recipient_key(to: &str) -> String {
    normalize_bd_mobile(to).unwrap_or_else(|| to.trim().to_lowercase())
}

/// Shared metered-send guard leg (Node meteredSend order).
async fn sms_send(
    state: &PlatformState,
    input: SmsInput,
    ledger_reference: String,
) -> HandlerResult {
    let tenant_id = input.tenant_id.clone();
    let reference = ledger_reference.clone();
    let (guard_row, gateway, duplicate) = state
        .system_read("internal.read", |conn| {
            Box::pin(async move {
                let g = balances_repo::relay_guard(conn, Kind::Sms, &tenant_id).await?;
                let gateway = balances_repo::sms_gateway_configured(conn).await?;
                let duplicate =
                    balances_repo::duplicate_send(conn, Kind::Sms, &tenant_id, &reference).await?;
                Ok::<_, ApiError>((g, gateway, duplicate))
            })
        })
        .await?;
    let Some(status) = guard_row.tenant_status else {
        return Err(not_found("Tenant not found"));
    };
    let remaining = guard_row.balance;
    if suspended(&status) {
        return Ok(Json(json!({
            "sent": false, "reason": "tenant_suspended",
            "remaining": remaining, "segments": 0,
        })));
    }
    if normalize_bd_mobile(&input.to).is_none() {
        return Ok(Json(json!({
            "sent": false, "reason": "invalid_number",
            "remaining": remaining, "segments": 0,
        })));
    }
    let segments = sms_segments(&input.message);
    if input.message.trim().is_empty() || segments == 0 {
        return Ok(Json(json!({
            "sent": false, "reason": "invalid_message",
            "remaining": remaining, "segments": 0,
        })));
    }
    if !guard_row.setting_exists {
        return Ok(Json(json!({
            "sent": false, "reason": "saas_sms_disabled",
            "remaining": remaining, "segments": 0,
        })));
    }
    if !gateway {
        return Ok(Json(json!({
            "sent": false, "reason": "platform_sms_unconfigured",
            "remaining": remaining, "segments": 0,
        })));
    }
    if duplicate {
        return Ok(Json(json!({
            "sent": false, "reason": "duplicate_reference", "duplicate": true,
            "remaining": remaining, "segments": segments,
        })));
    }
    if remaining < segments {
        return Ok(Json(json!({
            "sent": false, "reason": "sms_balance_exhausted",
            "remaining": remaining, "segments": segments,
        })));
    }
    let rows = load_rows(state).await?;
    let cfg = sms_gateway::effective(&rows, &env_of);
    if !value::sms_configured(cfg.provider.as_deref(), &cfg) {
        // Stored apiKey undecryptable (enc:v1) disables the
        // gateway in decrypt_row — same refusal as unconfigured.
        return Ok(Json(json!({
            "sent": false, "reason": "platform_sms_unconfigured",
            "remaining": remaining, "segments": 0,
        })));
    }
    let consume_tenant = input.tenant_id.clone();
    let consume_reference = ledger_reference.clone();
    let consumed = state
        .system_write("internal.write", |conn| {
            Box::pin(async move {
                balances_repo::consume(
                    conn,
                    Kind::Sms,
                    &consume_tenant,
                    segments,
                    &consume_reference,
                )
                .await
            })
        })
        .await?;
    let (remaining, allocations) = match consumed {
        ConsumeResult::Consumed {
            remaining,
            allocations,
        } => (remaining, allocations),
        ConsumeResult::Duplicate { remaining } => {
            return Ok(Json(json!({
                "sent": false, "reason": "duplicate_reference", "duplicate": true,
                "remaining": remaining, "segments": segments,
            })));
        }
        ConsumeResult::Exhausted { remaining } => {
            return Ok(Json(json!({
                "sent": false, "reason": "sms_balance_exhausted",
                "remaining": remaining, "segments": segments,
            })));
        }
    };
    match sms_gateway::send(&rows, &env_of, &input.to, &input.message).await {
        Ok(out) => {
            let mut body = json!({
                "sent": true, "remaining": remaining, "segments": segments,
                "provider": out["provider"],
            });
            if let Some(id) = out.get("messageId") {
                body["messageId"] = id.clone();
            }
            Ok(Json(body))
        }
        Err(e) => {
            let (refunded, remaining) = refund(
                state,
                Kind::Sms,
                &input.tenant_id,
                &ledger_reference,
                allocations,
                remaining,
            )
            .await;
            Ok(Json(json!({
                "sent": false, "reason": "send_failed", "refunded": refunded,
                "remaining": remaining, "segments": segments,
                "error": error_text(&e),
            })))
        }
    }
}

/// POST saas-sms/send (200, auth OTP relay).
pub async fn saas_sms_send(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> HandlerResult {
    guard(&state, &headers)?;
    let input = sms_input(&body)?;
    rate_assert(
        &format!("saas-sms:to:{}", sms_recipient_key(&input.to)),
        20,
        60_000,
        "Too many auth SMS for this number. Try again later.",
    )?;
    rate_assert(
        "saas-sms:global",
        200,
        60_000,
        "Too many auth SMS. Try again later.",
    )?;
    let reference = input.reference.clone();
    sms_send(&state, input, reference).await
}

/// POST tenant-sms/send (200, order SMS).
pub async fn tenant_sms_send(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> HandlerResult {
    guard(&state, &headers)?;
    let input = sms_input(&body)?;
    rate_assert(
        &format!(
            "tenant-sms:to:{}:{}",
            input.tenant_id,
            sms_recipient_key(&input.to)
        ),
        10,
        60_000,
        "Too many order SMS for this number. Try again later.",
    )?;
    rate_assert(
        &format!("tenant-sms:tenant:{}", input.tenant_id),
        180,
        60_000,
        "Too many order SMS for this tenant. Try again later.",
    )?;
    rate_assert(
        "tenant-sms:global",
        900,
        60_000,
        "Too many order SMS. Try again later.",
    )?;
    let reference = format!("order-sms:{}", input.reference);
    sms_send(&state, input, reference).await
}

/// tenantId query (ParseUUIDPipe).
#[derive(Debug, Deserialize)]
pub struct TenantQuery {
    #[serde(rename = "tenantId")]
    pub tenant_id: Option<String>,
}

fn tenant_query(q: &TenantQuery) -> Result<String, ApiError> {
    let raw = q.tenant_id.as_deref().unwrap_or("");
    uuid(raw)
}

/// GET email-balance?tenantId=
pub async fn email_balance(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Query(q): Query<TenantQuery>,
) -> HandlerResult {
    guard(&state, &headers)?;
    let tenant_id = tenant_query(&q)?;
    let out = state
        .system_read("internal.read", |conn| {
            Box::pin(
                async move { balances_repo::internal_balance(conn, Kind::Email, &tenant_id).await },
            )
        })
        .await?;
    Ok(Json(out))
}

/// GET sms-balance?tenantId=
pub async fn sms_balance(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Query(q): Query<TenantQuery>,
) -> HandlerResult {
    guard(&state, &headers)?;
    let tenant_id = tenant_query(&q)?;
    let out = state
        .system_read("internal.read", |conn| {
            Box::pin(
                async move { balances_repo::internal_balance(conn, Kind::Sms, &tenant_id).await },
            )
        })
        .await?;
    Ok(Json(out))
}

/// GET sms-availability?tenantId=
pub async fn sms_availability(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Query(q): Query<TenantQuery>,
) -> HandlerResult {
    guard(&state, &headers)?;
    let tenant_id = tenant_query(&q)?;
    // Node fail-closed: non-404 errors read as unavailable.
    match state
        .system_read("internal.read", |conn| {
            Box::pin(async move { balances_repo::sms_availability(conn, &tenant_id).await })
        })
        .await
    {
        Ok(out) => Ok(Json(out)),
        Err(e) if e.0.status == 404 => Err(e),
        Err(_) => Ok(Json(json!({
            "gatewayConfigured": false, "balance": 0, "available": false,
        }))),
    }
}

async fn topup(
    state: &PlatformState,
    headers: &HeaderMap,
    id: &str,
    body: &Value,
    kind: Kind,
) -> Result<Response, ApiError> {
    guard(state, headers)?;
    let tenant_id = uuid(id)?;
    let amount = body
        .get("amountBDT")
        .and_then(Value::as_f64)
        .ok_or_else(|| bad("amountBDT must be a number conforming to the specified constraints"))?;
    if amount < 0.0 {
        return Err(bad("amountBDT must not be less than 0"));
    }
    // Exact poisha from the JSON number text (Node moneyText:
    // BigNumber(String(value)) HALF_UP 2dp once).
    let amount_text = crate::rowjson::money_text(amount).map_err(bad)?;
    let amount_poisha = super::paid::parse_poisha(&amount_text);
    let out = state
        .system_write("internal.write", |conn| {
            Box::pin(async move {
                super::topup::create_topup(conn, kind, &tenant_id, amount_poisha).await
            })
        })
        .await?;
    // Nest POST default 201.
    Ok((StatusCode::CREATED, Json(out)).into_response())
}

/// POST tenants/{id}/sms-topups.
pub async fn sms_topup(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    topup(&state, &headers, &id, &body, Kind::Sms).await
}

/// POST tenants/{id}/email-topups.
pub async fn email_topup(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    topup(&state, &headers, &id, &body, Kind::Email).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auth_mail_content_kinds() {
        let (subject, text, html) =
            auth_mail_content("otp-sign-in", Some("123456"), None, "EcoMate");
        assert_eq!(subject, "Your EcoMate verification code");
        assert!(text.contains("123456") && html.contains("123456"));
        let (subject, text, _) = auth_mail_content(
            "reset",
            None,
            Some("https://auth.ecomate.bd/r?t=1"),
            "EcoMate",
        );
        assert_eq!(subject, "Reset your EcoMate password");
        assert!(text.contains("https://auth.ecomate.bd/r?t=1"));
        let (_, _, html) = auth_mail_content(
            "verification",
            None,
            Some("https://auth.ecomate.bd/v?x=\"1\""),
            "EcoMate",
        );
        assert!(!html.contains("x=\"1\""));
    }
}
