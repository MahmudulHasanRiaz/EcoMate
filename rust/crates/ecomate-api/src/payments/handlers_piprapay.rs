//! PipraPay provider legs (split from handlers_provider.rs).

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Extension, Query, State};
use axum::http::StatusCode;
use axum::response::Response;
use ecomate_db::{TxOptions, with_tenant};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, ProviderCreateBody};
use super::handlers::{HandlerResult, PaymentsState, actor_parts, tenant_uuid};
use super::handlers_provider::{
    app_url, assert_surface, bind, decrypt_credentials, http_client, load_config, mark_failed,
    pending_redirect, redirect, reserve, storefront_url,
};
use super::repo_provider::{self, SettleOutcome};
use crate::orders::OrderActor;
use crate::tenant_middleware::TenantContext;

struct PipraCreds {
    base_url: String,
    api_key: String,
}

async fn pipra_creds(state: &PaymentsState, tenant_id: Uuid) -> Result<PipraCreds, ApiError> {
    let config = load_config(state, tenant_id, "piprapay").await?;
    let Some(config) = config.filter(|c| c.enabled) else {
        return Err(ApiError::bad("PipraPay is not enabled"));
    };
    let creds = decrypt_credentials(state, &config)?;
    let base_url = creds
        .get("baseUrl")
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .unwrap_or_default();
    let api_key = creds.get("apiKey").cloned().unwrap_or_default();
    if base_url.is_empty()
        || api_key.trim().is_empty()
        || !(base_url.starts_with("https://") || base_url.starts_with("http://"))
    {
        return Err(ApiError::bad("PipraPay credentials not configured"));
    }
    Ok(PipraCreds { base_url, api_key })
}

async fn pipra_post(creds: &PipraCreds, path: &str, body: Value) -> Result<Value, ApiError> {
    let res = http_client()?
        .post(format!("{}/api/{path}", creds.base_url))
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .header("MHS-PIPRAPAY-API-KEY", &creds.api_key)
        .json(&body)
        .send()
        .await
        .map_err(|_| ApiError::bad("PipraPay request failed"))?;
    let ok = res.status().is_success();
    let data: Option<Value> = res.json().await.ok();
    match data {
        Some(data) if ok => Ok(data),
        Some(data) => Err(ApiError::bad(
            data.pointer("/error/message")
                .and_then(Value::as_str)
                .or_else(|| data.get("message").and_then(Value::as_str))
                .map(str::to_string)
                .unwrap_or_else(|| format!("PipraPay {path} failed")),
        )),
        None => Err(ApiError::bad(format!("PipraPay {path} failed"))),
    }
}

/// POST /api/payments/piprapay/create
pub(crate) async fn piprapay_create(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Json(body): Json<ProviderCreateBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    assert_surface(&state, tenant_id, "piprapay").await?;
    let creds = pipra_creds(&state, tenant_id).await?;
    let (user_id, _) = actor_parts(&actor);
    let reserved = reserve(&state, tenant_id, &body, "piprapay", user_id, true).await?;
    let created = pipra_post(
        &creds,
        "checkout/redirect",
        json!({
            "full_name": reserved.full_name,
            "email_address": reserved.email,
            "mobile_number": reserved.mobile,
            "amount": format!("{:.2}", reserved.amount),
            "currency": "BDT",
            "return_url": format!("{}/api/payments/piprapay/return", app_url()),
            "webhook_url": format!("{}/api/payments/piprapay/webhook", app_url()),
            "metadata": {
                "payment_id": reserved.payment_id,
                "order_id": reserved.order_id,
            },
        }),
    )
    .await;
    let data = match created {
        Ok(data) => data,
        Err(e) => {
            mark_failed(&state, tenant_id, &reserved.payment_id).await;
            return Err(e);
        }
    };
    let pp_id = data
        .get("pp_id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let pp_url = data
        .get("pp_url")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if pp_id.is_empty() || pp_url.is_empty() {
        mark_failed(&state, tenant_id, &reserved.payment_id).await;
        return Err(ApiError::bad("PipraPay create payment failed"));
    }
    bind(&state, tenant_id, &reserved.payment_id, pp_id).await?;
    Ok(Json(json!({
        "ppId": pp_id,
        "ppUrl": pp_url,
        "redirectURL": pp_url,
    })))
}

/// Shared verify-and-settle: webhook/return are untrusted triggers;
/// only server-side verify-payment confirms.
async fn pipra_settle(
    state: &PaymentsState,
    tenant_id: Uuid,
    pp_id: &str,
) -> Result<SettleOutcome, ApiError> {
    let creds = pipra_creds(state, tenant_id).await?;
    let verified = pipra_post(&creds, "verify-payment", json!({ "pp_id": pp_id })).await?;
    if verified.get("status").and_then(Value::as_str) != Some("completed") {
        return Ok(SettleOutcome::Unknown);
    }
    let metadata: Value = match verified.get("metadata") {
        Some(Value::String(s)) => serde_json::from_str(s).unwrap_or(json!({})),
        Some(other) => other.clone(),
        None => json!({}),
    };
    let meta_payment_id = metadata
        .get("payment_id")
        .and_then(Value::as_str)
        .map(str::to_string);
    let currency = verified
        .get("currency")
        .and_then(Value::as_str)
        .map(str::to_string);
    let amount_text = match verified.get("amount") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    };
    let transaction_id = verified.get("transaction_id").and_then(|v| match v {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    });
    let provider_id = pp_id.to_string();
    with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            let pending = repo_provider::find_pending(conn, tenant_id, &provider_id).await?;
            let Some(pending) = pending else {
                return match repo_provider::find_paid_order(conn, tenant_id, &provider_id).await? {
                    Some(_) => Ok(SettleOutcome::Duplicate),
                    None => Ok(SettleOutcome::Unknown),
                };
            };
            if meta_payment_id.as_deref().is_some_and(|m| m != pending.id)
                || currency.as_deref().is_some_and(|c| c != "BDT")
                || amount_text.parse::<Decimal>().ok() != Some(pending.amount)
            {
                return Ok(SettleOutcome::Unknown);
            }
            repo_provider::settle_claim(
                conn,
                tenant_id,
                &pending,
                "piprapay",
                transaction_id.as_deref(),
            )
            .await
        })
    })
    .await
}

/// POST /api/payments/piprapay/webhook — always {received:true}.
pub(crate) async fn piprapay_webhook(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    if let (Ok(tenant_id), Some(pp_id)) = (
        tenant_uuid(&ctx),
        body.get("pp_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty()),
    ) {
        let _ = pipra_settle(&state, tenant_id, pp_id).await;
    }
    (StatusCode::OK, Json(json!({ "received": true })))
}

/// GET /api/payments/piprapay/return
pub(crate) async fn piprapay_return(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let pp_id = query
        .get("transaction_ref")
        .or_else(|| query.get("pp_id"))
        .cloned()
        .unwrap_or_default();
    if pp_id.is_empty() {
        return pending_redirect();
    }
    let Ok(tenant_id) = tenant_uuid(&ctx) else {
        return pending_redirect();
    };
    match pipra_settle(&state, tenant_id, &pp_id).await {
        Ok(SettleOutcome::Paid {
            order_id,
            view_token: Some(token),
        }) => redirect(format!(
            "{}/checkout/thank-you?orderId={order_id}&t={token}",
            storefront_url()
        )),
        Ok(SettleOutcome::Paid { .. }) | Ok(SettleOutcome::Duplicate) => {
            redirect(format!("{}/checkout/thank-you", storefront_url()))
        }
        _ => pending_redirect(),
    }
}
