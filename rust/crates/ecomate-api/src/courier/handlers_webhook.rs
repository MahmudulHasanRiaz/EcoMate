//! Courier webhook intake controller (Node courier-webhook.
//! controller.ts + legacy courier-manager webhook): raw-body
//! auth, WebhookAttempt persistence, Idempotency-Key claim
//! (unique violation = 2xx no-reprocess), status discipline
//! (401 generic / 400 / 404 kept / transient 500), echo headers
//! only after MATCHED. Query string never persisted (RedX
//! ?token=). Secrets never logged.

use std::time::Instant;

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::with_tenant;
use ecomate_integrations::outbound::provider::redact_secrets;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::ApiError;
use super::handlers::{CourierState, rw, tenant};
use super::handlers_webhook_attempt::{
    Ctx, Meta, Start, complete_attempt, log_duplicate, start_attempt,
};
use super::handlers_webhook_auth::{Auth, authenticate};
use super::handlers_webhook_repo as wr;
use super::handlers_webhook_service::handle_steadfast;
use super::handlers_webhook_service2::{handle_pathao, handle_redx};
use super::handlers_webhook_service3::handle_carrybee;
use super::repo;
use crate::tenant_middleware::TenantContext;

fn header(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
}

fn base_ctx(headers: &HeaderMap, uri: &Uri) -> Ctx {
    // Rightmost XFF entry (closest proxy); never the forgeable
    // leftmost (Node clientIpFromRequest discipline).
    let source_ip = header(headers, "x-real-ip")
        .filter(|v| !v.trim().is_empty())
        .or_else(|| {
            header(headers, "x-forwarded-for")
                .and_then(|v| v.rsplit(',').next().map(|p| p.trim().to_string()))
                .filter(|v| !v.is_empty())
        })
        .unwrap_or_default();
    Ctx {
        correlation_id: header(headers, "x-correlation-id")
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string()),
        source_ip,
        path: uri.path().to_string(),
        idempotency_key: header(headers, "idempotency-key")
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty()),
        started: Instant::now(),
    }
}

fn query_token(uri: &Uri) -> Option<String> {
    let query = uri.query()?;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=')
            && k == "token"
            && !v.is_empty()
        {
            return Some(percent_decode(v));
        }
    }
    None
}
fn percent_decode(v: &str) -> String {
    let bytes = v.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Ok(n) = u8::from_str_radix(&v[i + 1..i + 3], 16)
        {
            out.push(n);
            i += 3;
        } else {
            out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn err_response(
    status: u16,
    message: &str,
    path: &str,
    echo: Option<(&'static str, &str)>,
) -> Response {
    let err = HttpError::new(status, message);
    let mut res = (
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        Json(err.body(path, &wr::now_iso())),
    )
        .into_response();
    if let Some((name, value)) = echo
        && let Ok(v) = HeaderValue::from_str(value)
    {
        res.headers_mut().insert(name, v);
    }
    res
}
fn ok_response(status: u16, body: Value, echo: Option<(&'static str, &str)>) -> Response {
    let mut res = (
        StatusCode::from_u16(status).unwrap_or(StatusCode::OK),
        Json(body),
    )
        .into_response();
    if let Some((name, value)) = echo
        && let Ok(v) = HeaderValue::from_str(value)
    {
        res.headers_mut().insert(name, v);
    }
    res
}

async fn run_service(
    s: &CourierState,
    t: Uuid,
    courier: &str,
    body: &Value,
) -> Result<Value, ApiError> {
    let courier = courier.to_string();
    let body = body.clone();
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            match courier.as_str() {
                "steadfast" => handle_steadfast(conn, t, &body).await,
                "pathao" => handle_pathao(conn, t, &body).await,
                "redx" => handle_redx(conn, t, &body).await,
                _ => handle_carrybee(conn, t, &body).await,
            }
        })
    })
    .await
}

/// Shared tail (Node processWebhook + runAndComplete).
#[allow(clippy::too_many_arguments)]
async fn process(
    s: &CourierState,
    t: Uuid,
    courier: &str,
    auth: Auth,
    success_status: u16,
    meta: Meta,
    body: &Value,
    ctx: &Ctx,
) -> Response {
    let echo_name = match courier {
        "pathao" => Some("x-pathao-merchant-webhook-integration-secret"),
        "carrybee" => Some("x-cb-webhook-integration-header"),
        _ => None,
    };
    let (echo_value, auth_failure) = match &auth {
        Auth::Matched { echo } => (echo.clone(), None),
        Auth::Missing(d) => (None, Some(("AUTH_HEADER_MISSING", d.clone(), 401))),
        Auth::Mismatch(d) | Auth::Unconfigured(d) => (None, Some(("AUTH_FAILED", d.clone(), 401))),
        Auth::SeamMissing => (
            None,
            Some((
                "PROCESSING_ERROR",
                "credential decrypt seam not wired".to_string(),
                501,
            )),
        ),
    };
    let echo = echo_name.zip(echo_value.as_deref());
    if let Some((outcome, detail, status)) = auth_failure {
        let attempt = match start_attempt(s, t, courier, ctx, None).await {
            Start::Started(id) => Some(id),
            _ => None,
        };
        complete_attempt(
            s,
            t,
            attempt.as_deref(),
            status,
            outcome,
            Some(if status == 501 { "PROCESSING" } else { "AUTH" }),
            &detail,
            &meta,
            None,
            ctx,
        )
        .await;
        let message = if status == 501 {
            "credential decrypt seam not wired"
        } else {
            "Invalid webhook signature"
        };
        return err_response(status, message, &ctx.path, None);
    }
    // Idempotency-Key claim.
    let mut attempt_id: Option<String> = None;
    if let Some(key) = &ctx.idempotency_key {
        match start_attempt(s, t, courier, ctx, Some(key)).await {
            Start::Started(id) => attempt_id = Some(id),
            Start::Duplicate => {
                log_duplicate(s, t, courier, success_status, &meta, ctx).await;
                return ok_response(
                    success_status,
                    json!({"status": "success",
                        "message": "Duplicate webhook ignored",
                        "duplicate": true}),
                    echo,
                );
            }
            Start::Failed => {
                tracing::warn!(courier, "webhook attempt start failed");
            }
        }
    }
    if attempt_id.is_none()
        && let Start::Started(id) = start_attempt(s, t, courier, ctx, None).await
    {
        attempt_id = Some(id);
    }
    match run_service(s, t, courier, body).await {
        Ok(result) => {
            let message = result
                .get("message")
                .and_then(Value::as_str)
                .map(|m| m.chars().take(500).collect::<String>());
            complete_attempt(
                s,
                t,
                attempt_id.as_deref(),
                success_status,
                "SUCCESS",
                None,
                "MATCHED",
                &meta,
                message.as_deref(),
                ctx,
            )
            .await;
            ok_response(success_status, result, echo)
        }
        Err(e) => {
            let status = e.0.status;
            let raw_message = e.0.message.as_str().unwrap_or_default().to_string();
            let (outcome, stage, response_status, response_message) = match status {
                404 => (
                    "ORDER_NOT_FOUND",
                    "ORDER_RESOLUTION",
                    404,
                    raw_message.clone(),
                ),
                400..=499 => ("PAYLOAD_INVALID", "PAYLOAD", status, raw_message.clone()),
                501 => ("PROCESSING_ERROR", "PROCESSING", 501, raw_message.clone()),
                _ => (
                    "PROCESSING_ERROR",
                    "PROCESSING",
                    500,
                    "Webhook processing failed".to_string(),
                ),
            };
            let recorded = redact_secrets(&raw_message)
                .chars()
                .take(500)
                .collect::<String>();
            complete_attempt(
                s,
                t,
                attempt_id.as_deref(),
                response_status,
                outcome,
                Some(stage),
                "MATCHED",
                &meta,
                Some(&recorded),
                ctx,
            )
            .await;
            err_response(response_status, &response_message, &ctx.path, echo)
        }
    }
}

fn parse_body(raw: &Bytes) -> Value {
    match serde_json::from_slice::<Value>(raw) {
        Ok(v) if v.is_object() => v,
        _ => json!({}),
    }
}

async fn intake(
    s: CourierState,
    ctx_ext: Option<Extension<TenantContext>>,
    headers: HeaderMap,
    uri: Uri,
    raw: Bytes,
    courier: &str,
    success_status: u16,
) -> Response {
    let ctx = base_ctx(&headers, &uri);
    let t = match tenant(&ctx_ext) {
        Ok(t) => t,
        Err(e) => return err_response(e.0.status, "Tenant context required", &ctx.path, None),
    };
    let body = parse_body(&raw);
    let (meta, consignment) = match courier {
        "steadfast" => (
            Meta {
                notification_type: wr::opt_field(&body, "notification_type")
                    .or_else(|| wr::opt_field(&body, "status")),
                consignment_id: Some(wr::field(&body, "consignment_id")).filter(|v| !v.is_empty()),
                invoice: Some(wr::field(&body, "invoice")).filter(|v| !v.is_empty()),
            },
            wr::field(&body, "consignment_id"),
        ),
        "pathao" => (
            Meta {
                notification_type: wr::opt_field(&body, "event"),
                consignment_id: Some(wr::field(&body, "consignment_id")).filter(|v| !v.is_empty()),
                invoice: Some(wr::field(&body, "invoice_id")).filter(|v| !v.is_empty()),
            },
            wr::field(&body, "consignment_id"),
        ),
        "redx" => (
            Meta {
                notification_type: None,
                consignment_id: Some(wr::field(&body, "tracking_number")).filter(|v| !v.is_empty()),
                invoice: Some(wr::field(&body, "invoice_number")).filter(|v| !v.is_empty()),
            },
            wr::field(&body, "tracking_number"),
        ),
        _ => (
            Meta {
                notification_type: wr::opt_field(&body, "event"),
                consignment_id: Some(wr::field(&body, "consignment_id")).filter(|v| !v.is_empty()),
                invoice: Some(wr::field(&body, "invoice_id"))
                    .filter(|v| !v.is_empty())
                    .or_else(|| Some(wr::field(&body, "invoice_number")).filter(|v| !v.is_empty())),
            },
            wr::field(&body, "consignment_id"),
        ),
    };
    let auth = match authenticate(
        &s,
        t,
        courier,
        &headers,
        &raw,
        Some(&consignment),
        query_token(&uri).as_deref(),
    )
    .await
    {
        Ok(a) => a,
        Err(_) => {
            return err_response(500, "Internal server error", &ctx.path, None);
        }
    };
    process(&s, t, courier, auth, success_status, meta, &body, &ctx).await
}

/// POST /api/webhooks/courier/steadfast (200).
pub async fn steadfast(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    headers: HeaderMap,
    uri: Uri,
    raw: Bytes,
) -> Response {
    intake(s, ctx, headers, uri, raw, "steadfast", 200).await
}
/// POST /api/webhooks/courier/pathao (202 + echo header).
pub async fn pathao(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    headers: HeaderMap,
    uri: Uri,
    raw: Bytes,
) -> Response {
    intake(s, ctx, headers, uri, raw, "pathao", 202).await
}
/// POST /api/webhooks/courier/redx (200).
pub async fn redx(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    headers: HeaderMap,
    uri: Uri,
    raw: Bytes,
) -> Response {
    intake(s, ctx, headers, uri, raw, "redx", 200).await
}
/// POST /api/webhooks/courier/carrybee (202 + echo header).
pub async fn carrybee(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    headers: HeaderMap,
    uri: Uri,
    raw: Bytes,
) -> Response {
    intake(s, ctx, headers, uri, raw, "carrybee", 202).await
}

/// POST /api/couriers/webhook/{courier} (legacy, role-gated by
/// guard lane; Node default POST 201, {received:true} always).
pub async fn legacy(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Path(_courier): Path<String>,
    raw: Bytes,
) -> Response {
    let t = match tenant(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(e.0.status, "Tenant context required", "/", None),
    };
    let body = parse_body(&raw);
    let order_id = ["merchant_order_id", "invoice", "orderNumber", "order_id"]
        .into_iter()
        .find_map(|k| wr::opt_field(&body, k));
    let status = ["status", "event", "delivery_status"]
        .into_iter()
        .find_map(|k| wr::opt_field(&body, k));
    if let (Some(order_id), Some(status)) = (order_id, status) {
        let mapped = match status.to_lowercase().as_str() {
            "pending" | "picked" | "in_transit" => "In Courier".to_string(),
            "delivered" => "Delivered".into(),
            "cancelled" | "failed" => "Cancelled".into(),
            "returned" => "Returned".into(),
            "partial" => "Partial Return".into(),
            "hold" => "On Hold".into(),
            _ => status.clone(),
        };
        let result = with_tenant(&s.db, t, rw(), |conn| {
            Box::pin(async move {
                // displayId first, then consignmentId; no trashed
                // filter (Node legacy leg exactly).
                let row: Option<(String,)> = sqlx::query_as(
                    r#"SELECT id FROM "Order" WHERE tenant_id=$1::uuid
                       AND "displayId"=$2 ORDER BY id ASC LIMIT 1"#,
                )
                .bind(t)
                .bind(&order_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let row = match row {
                    Some(r) => Some(r),
                    None => sqlx::query_as(
                        r#"SELECT id FROM "Order"
                               WHERE tenant_id=$1::uuid
                                 AND "courierConsignmentId"=$2
                               ORDER BY id ASC LIMIT 1"#,
                    )
                    .bind(t)
                    .bind(&order_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?,
                };
                if let Some((id,)) = row {
                    sqlx::query(
                        r#"UPDATE "Order" SET "courierStatus"=$3,
                             "updatedAt"=now()
                           WHERE tenant_id=$1::uuid AND id=$2"#,
                    )
                    .bind(t)
                    .bind(&id)
                    .bind(&mapped)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                }
                Ok::<_, ApiError>(())
            })
        })
        .await;
        if result.is_err() {
            return err_response(500, "Internal server error", "/", None);
        }
    }
    ok_response(201, json!({"received": true}), None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_token_never_in_path() {
        let uri = Uri::from_static("/api/webhooks/courier/redx?token=sekret%20x");
        assert_eq!(query_token(&uri).as_deref(), Some("sekret x"));
        assert_eq!(uri.path(), "/api/webhooks/courier/redx");
    }

    #[test]
    fn body_parse_non_object_is_empty() {
        assert_eq!(parse_body(&Bytes::from("[1]")), json!({}));
        assert_eq!(parse_body(&Bytes::from("nope")), json!({}));
        assert_eq!(parse_body(&Bytes::from(r#"{"a":1}"#)), json!({"a": 1}));
    }
}
