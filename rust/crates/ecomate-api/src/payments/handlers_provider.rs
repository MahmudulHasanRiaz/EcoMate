//! bKash PGW + PipraPay provider legs. Node evidence:
//! bkash-pgw.controller/service, piprapay.controller/service.
//! Reserve PENDING (committed) -> provider HTTP outside tx ->
//! bind providerPaymentId; provider failure marks FAILED; settle
//! only after server-side verify (amount/currency/reference).
//! Credentials decrypted via cipher seam in memory only, never
//! logged/returned. Encrypted credentials + unwired cipher =
//! honest conditional 501 after exact pre-checks.

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Extension, Query, State};
use axum::response::{IntoResponse, Redirect, Response};
use ecomate_db::{TxOptions, with_tenant};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, ProviderCreateBody};
use super::handlers::{HandlerResult, PaymentsState, actor_parts, read_opts, tenant_uuid};
use super::repo_provider::{self, GatewayConfig, SettleOutcome};
use crate::orders::OrderActor;
use crate::tenant_middleware::TenantContext;

/// Per-website public origin for provider callback/return URLs
/// (Phase 2): resolved website canonical host, never a single
/// APP_URL/STOREFRONT_URL shared by every website. Fail-closed.
pub(crate) fn website_origin(ctx: &Option<Extension<TenantContext>>) -> Result<String, ApiError> {
    let host = ctx.as_ref().and_then(|Extension(c)| {
        c.website_canonical_host
            .as_deref()
            .or(c.canonical_host.as_deref())
    });
    ecomate_domain::tenancy::website_origin(host)
        .ok_or_else(|| ApiError::bad("Website domain is not configured for payment return"))
}

/// Decrypt gateway credentials (enc:v1: via seam; legacy plaintext
/// passes through, Node decryptGatewayCredentials).
pub(crate) fn decrypt_credentials(
    state: &PaymentsState,
    config: &GatewayConfig,
) -> Result<HashMap<String, String>, ApiError> {
    let mut out = HashMap::new();
    let Some(obj) = config.credentials.as_object() else {
        return Ok(out);
    };
    for (key, value) in obj {
        let Some(s) = value.as_str() else { continue };
        if let Some(blob) = s.strip_prefix("enc:v1:") {
            let Some(cipher) = &state.cipher else {
                return Err(ApiError::not_ported(
                    "gateway credential decryption (cipher seam unwired)",
                ));
            };
            let plain = cipher
                .decrypt(blob)
                .map_err(|_| ApiError::bad("Gateway credentials could not be decrypted"))?;
            out.insert(key.clone(), plain);
        } else {
            out.insert(key.clone(), s.to_string());
        }
    }
    Ok(out)
}

pub(crate) async fn load_config(
    state: &PaymentsState,
    tenant_id: Uuid,
    code: &'static str,
) -> Result<Option<GatewayConfig>, ApiError> {
    with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_provider::gateway_config(conn, tenant_id, code).await })
    })
    .await
}

pub(crate) async fn assert_surface(
    state: &PaymentsState,
    tenant_id: Uuid,
    code: &'static str,
) -> Result<(), ApiError> {
    with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(
            async move { repo_provider::assert_usable_on_storefront(conn, tenant_id, code).await },
        )
    })
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn reserve(
    state: &PaymentsState,
    tenant_id: Uuid,
    body: &ProviderCreateBody,
    gateway_code: &'static str,
    user_id: Option<String>,
    require_email: bool,
) -> Result<repo_provider::Reserved, ApiError> {
    let order_id = body.order_id.clone().unwrap_or_default();
    let token = body.token.clone();
    let email = body.email.clone();
    with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_provider::reserve_payment(
                conn,
                tenant_id,
                &order_id,
                gateway_code,
                user_id.as_deref(),
                token.as_deref(),
                email.as_deref(),
                require_email,
            )
            .await
        })
    })
    .await
}

pub(crate) async fn mark_failed(state: &PaymentsState, tenant_id: Uuid, payment_id: &str) {
    let payment_id = payment_id.to_string();
    let _ = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { repo_provider::mark_failed(conn, tenant_id, &payment_id).await })
    })
    .await;
}

pub(crate) async fn bind(
    state: &PaymentsState,
    tenant_id: Uuid,
    payment_id: &str,
    provider_id: &str,
) -> Result<(), ApiError> {
    let payment_id = payment_id.to_string();
    let provider_id = provider_id.to_string();
    with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_provider::bind_provider_id(conn, tenant_id, &payment_id, &provider_id).await
        })
    })
    .await
}

pub(crate) fn http_client() -> Result<reqwest::Client, ApiError> {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|_| ApiError::bad("Provider request failed"))
}

// ── bKash PGW ────────────────────────────────────────────────────

struct BkashCreds {
    base_url: &'static str,
    app_key: String,
    app_secret: String,
    username: String,
    password: String,
}

async fn bkash_creds(state: &PaymentsState, tenant_id: Uuid) -> Result<BkashCreds, ApiError> {
    let config = load_config(state, tenant_id, "bkash_pgw").await?;
    let Some(config) = config.filter(|c| c.enabled) else {
        return Err(ApiError::bad("bKash PGW is not enabled"));
    };
    let creds = decrypt_credentials(state, &config)?;
    let get = |k: &str| creds.get(k).filter(|v| !v.is_empty()).cloned();
    let (Some(app_key), Some(app_secret), Some(username), Some(password)) = (
        get("appKey"),
        get("appSecret"),
        get("username"),
        get("password"),
    ) else {
        return Err(ApiError::bad("bKash PGW credentials not configured"));
    };
    Ok(BkashCreds {
        base_url: if config.mode == "production" {
            "https://tokenized.pay.bka.sh/v1.2.0-beta"
        } else {
            "https://tokenized.sandbox.bka.sh/v1.2.0-beta"
        },
        app_key,
        app_secret,
        username,
        password,
    })
}

async fn bkash_grant_token(creds: &BkashCreds) -> Result<String, ApiError> {
    let res = http_client()?
        .post(format!("{}/tokenized/checkout/token/grant", creds.base_url))
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .header("username", &creds.username)
        .header("password", &creds.password)
        .json(&json!({ "app_key": creds.app_key, "app_secret": creds.app_secret }))
        .send()
        .await
        .map_err(|_| ApiError::bad("bKash token error"))?;
    let data: Value = res
        .json()
        .await
        .map_err(|_| ApiError::bad("bKash token error"))?;
    if data.get("statusCode").and_then(Value::as_str) != Some("0000") {
        return Err(ApiError::bad(
            data.get("statusMessage")
                .and_then(Value::as_str)
                .unwrap_or("bKash grant token failed")
                .to_string(),
        ));
    }
    data.get("id_token")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| ApiError::bad("bKash grant token failed"))
}

/// POST /api/payments/bkash/create
pub(crate) async fn bkash_create(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Json(body): Json<ProviderCreateBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let origin = website_origin(&ctx)?;
    assert_surface(&state, tenant_id, "bkash_pgw").await?;
    // Exact pre-checks before reserving: enabled + credentials.
    let creds = bkash_creds(&state, tenant_id).await?;
    let (user_id, _) = actor_parts(&actor);
    let reserved = reserve(&state, tenant_id, &body, "bkash_pgw", user_id, false).await?;
    let created = async {
        let token = bkash_grant_token(&creds).await?;
        let res = http_client()?
            .post(format!("{}/tokenized/checkout/create", creds.base_url))
            .header("Content-Type", "application/json")
            .header("Accept", "application/json")
            .header("Authorization", &token)
            .header("X-APP-Key", &creds.app_key)
            .json(&json!({
                "mode": "0011",
                "payerReference": reserved.payment_id,
                "callbackURL": format!("{origin}/api/payments/bkash/callback"),
                "amount": reserved.amount.normalize().to_string(),
                "currency": "BDT",
                "intent": "sale",
                "merchantInvoiceNumber": format!("ECO-{}", reserved.payment_id),
            }))
            .send()
            .await
            .map_err(|_| ApiError::bad("bKash create error"))?;
        let data: Value = res
            .json()
            .await
            .map_err(|_| ApiError::bad("bKash create error"))?;
        if data.get("statusCode").and_then(Value::as_str) != Some("0000") {
            return Err(ApiError::bad(
                data.get("statusMessage")
                    .and_then(Value::as_str)
                    .unwrap_or("bKash create payment failed")
                    .to_string(),
            ));
        }
        Ok::<Value, ApiError>(data)
    }
    .await;
    let data = match created {
        Ok(data) => data,
        Err(e) => {
            mark_failed(&state, tenant_id, &reserved.payment_id).await;
            return Err(e);
        }
    };
    let payment_id = data
        .get("paymentID")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    // Bind failure after provider success: row stays PENDING,
    // callback recovery binds via payerReference (Node rule).
    bind(&state, tenant_id, &reserved.payment_id, &payment_id).await?;
    Ok(Json(json!({
        "paymentID": payment_id,
        "bkashURL": data.get("bkashURL").cloned().unwrap_or(Value::Null),
    })))
}

pub(crate) fn redirect(url: String) -> Response {
    Redirect::to(&url).into_response()
}

/// Same-host relative: callback arrived on paying website host.
pub(crate) fn pending_redirect() -> Response {
    redirect("/checkout/thank-you?pending=true".to_string())
}

/// GET /api/payments/bkash/callback — generic redirects only; no
/// unverified order id/token ever exposed.
pub(crate) async fn bkash_callback(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let payment_id = query.get("paymentID").cloned().unwrap_or_default();
    if query.get("status").map(String::as_str) != Some("success") || payment_id.is_empty() {
        return pending_redirect();
    }
    let Ok(tenant_id) = tenant_uuid(&ctx) else {
        return pending_redirect();
    };
    match bkash_settle(&state, tenant_id, &payment_id).await {
        Ok(SettleOutcome::Paid {
            order_id,
            view_token: Some(token),
        }) => redirect(format!("/checkout/thank-you?orderId={order_id}&t={token}")),
        Ok(SettleOutcome::Duplicate) => redirect("/checkout/thank-you".to_string()),
        _ => pending_redirect(),
    }
}

async fn bkash_settle(
    state: &PaymentsState,
    tenant_id: Uuid,
    payment_id: &str,
) -> Result<SettleOutcome, ApiError> {
    let creds = bkash_creds(state, tenant_id).await?;
    let token = bkash_grant_token(&creds).await?;
    let res = http_client()?
        .post(format!("{}/tokenized/checkout/execute", creds.base_url))
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .header("Authorization", &token)
        .header("X-APP-Key", &creds.app_key)
        .json(&json!({ "paymentID": payment_id }))
        .send()
        .await
        .map_err(|_| ApiError::bad("bKash execute error"))?;
    let result: Value = res
        .json()
        .await
        .map_err(|_| ApiError::bad("bKash execute error"))?;
    if result.get("statusCode").and_then(Value::as_str) != Some("0000") {
        return Err(ApiError::bad(
            result
                .get("statusMessage")
                .and_then(Value::as_str)
                .unwrap_or("bKash execute failed")
                .to_string(),
        ));
    }
    if result.get("transactionStatus").and_then(Value::as_str) != Some("Completed") {
        return Ok(SettleOutcome::Unknown);
    }
    let payer_reference = result
        .get("payerReference")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if payer_reference.is_empty() {
        return Ok(SettleOutcome::Unknown);
    }
    let provider_id = payment_id.to_string();
    let currency = result
        .get("currency")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let amount_text = match result.get("amount") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    };
    let trx_id = result
        .get("trxID")
        .and_then(Value::as_str)
        .map(str::to_string);
    with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            let pending = repo_provider::find_pending(conn, tenant_id, &provider_id).await?;
            let Some(pending) = pending else {
                return match repo_provider::find_paid_order(conn, tenant_id, &provider_id).await? {
                    Some(_) => Ok(SettleOutcome::Duplicate),
                    None => Ok(SettleOutcome::Unknown),
                };
            };
            if payer_reference != pending.id
                || currency != "BDT"
                || amount_text.parse::<Decimal>().ok() != Some(pending.amount)
            {
                return Ok(SettleOutcome::Unknown);
            }
            repo_provider::settle_claim(conn, tenant_id, &pending, "bkash", trx_id.as_deref()).await
        })
    })
    .await
}
