//! Wave-22 internal handlers B: auth-mail, SaaS SMTP/SMS relays,
//! tenant SMS, balances, availability, top-ups.
//!
//! Relay seam: PlatformState carries no SMTP/SMS provider
//! transport. Guards, validation, rate limits, duplicate and
//! balance reads are real (Node order); when Node would send,
//! the provider leg is a named conditional 501 BEFORE any
//! balance consume — never a fake `sent`, never eaten balance.
//! When Node itself would refuse (unconfigured/disabled/
//! suspended/invalid/exhausted pre-checks), its exact result
//! shape is returned.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use serde::Deserialize;
use serde_json::{Value, json};

use super::balances_repo::{self, Kind};
use super::domains::domain_config_from_process_env;
use super::handlers::guard;
use super::validate::{
    assert_auth_mail, bad, normalize_bd_mobile, opt_email, opt_str, rate_assert, req_email,
    req_str, req_uuid, sms_segments, uuid,
};
use super::writes;
use crate::error::{ApiError, HandlerResult};
use crate::state::PlatformState;

fn not_found(m: &str) -> ApiError {
    ApiError(HttpError::not_found(m.to_string()))
}
fn suspended(status: &str) -> bool {
    matches!(status, "SUSPENDED" | "CANCELLED" | "DELETED")
}

/// POST auth-mail/send (200). Validation + rate limits real;
/// SMTP unconfigured -> Node 503; configured -> conditional 501
/// (platform mail transport seam). OTP/URL never logged.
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
    const KINDS: [&str; 5] = [
        "otp-sign-in",
        "otp-forget-password",
        "otp-email-verification",
        "verification",
        "reset",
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
    Err(ApiError::not_ported(
        "auth-mail platform SMTP transport (PlatformMailService seam in ecomate-platform)",
    ))
}

/// POST saas-smtp/send (200).
pub async fn saas_smtp_send(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> HandlerResult {
    guard(&state, &headers)?;
    let tenant_id = req_uuid(&body, "tenantId")?;
    let _to = req_email(&body, "to")?;
    let _subject = req_str(&body, "subject", 1, 500)?;
    let _html = opt_str(&body, "html", usize::MAX)?;
    let _text = opt_str(&body, "text", usize::MAX)?;
    let _reference = req_str(&body, "reference", 1, 200)?;
    let _reply_to = opt_email(&body, "replyTo")?;
    let (guard_row, smtp) = state
        .system_read("internal.read", |conn| {
            Box::pin(async move {
                let g = balances_repo::relay_guard(conn, Kind::Email, &tenant_id).await?;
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
    Err(ApiError::not_ported(
        "SaaS SMTP relay transport (PlatformMailService seam in ecomate-platform; balance not consumed)",
    ))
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
    Err(ApiError::not_ported(
        "SMS gateway provider transport (SmsGatewayService seam in ecomate-platform; balance not consumed)",
    ))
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
