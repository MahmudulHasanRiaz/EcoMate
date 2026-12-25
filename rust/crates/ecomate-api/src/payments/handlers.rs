//! Payments handlers: extract -> tenant tx -> repo -> shape.
//! Guards (Roles/Permissions/RequiresFeature) enforced by guard
//! lane, same as settlement/settings modules.

use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, CreatePaymentBody, ListPaymentsQuery, VerifyPaymentBody, money};
use super::repo;
use crate::orders::OrderActor;
use crate::settings::SecretCipher;
use crate::tenant_middleware::TenantContext;

/// Payments handler state. Cipher = Node AES-256-GCM seam
/// (enc:v1: gateway credentials); None = credential writes /
/// encrypted-credential provider legs honest conditional 501,
/// never plaintext at rest.
#[derive(Clone)]
pub struct PaymentsState {
    /// Tenant DB pool.
    pub db: Arc<DbPool>,
    /// Credential cipher seam.
    pub cipher: Option<Arc<dyn SecretCipher>>,
}

pub(crate) type HandlerResult = Result<Json<Value>, ApiError>;

pub(crate) fn tenant_uuid(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse::<Uuid>().ok())
        .ok_or_else(|| ApiError::forbidden("Tenant context required"))
}

pub(crate) fn read_opts() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    }
}

pub(crate) fn actor_parts(actor: &Option<Extension<OrderActor>>) -> (Option<String>, bool) {
    let user_id = actor
        .as_ref()
        .and_then(|Extension(a)| a.user_id.clone())
        .filter(|s| !s.is_empty());
    let role = actor.as_ref().and_then(|Extension(a)| a.role.clone());
    let is_staff = user_id.is_some() && role.as_deref() != Some("customer");
    (user_id, is_staff)
}

/// GET /api/payments
pub(crate) async fn list_payments(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListPaymentsQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    // Node: page = parseInt || 1; perPage clamp 1..=100, default 10.
    let parse = |s: &Option<String>| {
        s.as_deref()
            .and_then(|v| v.trim().parse::<i64>().ok())
            .filter(|n| *n != 0)
    };
    let page = parse(&q.page).unwrap_or(1).max(1);
    let per_page = parse(&q.per_page).unwrap_or(10).clamp(1, 100);
    let order_number = q.order_number.clone();
    let result = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            repo::list_payments(
                conn,
                tenant_id,
                page,
                per_page,
                q.gateway_code.as_deref(),
                q.status.as_deref(),
                q.order_id.as_deref(),
                q.order_number.as_deref(),
            )
            .await
        })
    })
    .await?;
    let Some((data, total)) = result else {
        return Err(ApiError::not_found(format!(
            "Order {} not found",
            order_number.unwrap_or_default()
        )));
    };
    Ok(Json(json!({
        "data": data,
        "meta": {
            "total": total,
            "page": page,
            "perPage": per_page,
            "totalPages": (total + per_page - 1) / per_page,
        }
    })))
}

/// GET /api/payments/settings
pub(crate) async fn payment_settings(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let value = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo::effective_settings(conn, tenant_id).await })
    })
    .await?;
    Ok(Json(value))
}

/// POST /api/payments/:orderId (public; ownership/token/staff gate
/// inside the money closure, 404 never 403).
pub(crate) async fn create_payment(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Path(order_id): Path<String>,
    Json(body): Json<CreatePaymentBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    if body.gateway_code.as_deref().is_none_or(|s| s.is_empty()) {
        return Err(ApiError::bad("gatewayCode must be a string"));
    }
    // Micro gate: recording a payment through a gateway the plan
    // does not include is denied, and an unknown gateway code
    // fails closed (verify of an already-received payment stays
    // allowed).
    let code = body.gateway_code.as_deref().unwrap_or_default().to_string();
    // Unknown code: only a configured manual-type gateway can
    // still be entitled (gateway_manual); anything else fails
    // closed. Known codes never need the lookup.
    let gateway_type: Option<String> =
        if super::handlers_gateways::gateway_feature(&code, None).is_none() {
            let code_lookup = code.clone();
            with_tenant(&state.db, tenant_id, read_opts(), |conn| {
                Box::pin(async move {
                    let row: Option<(Option<String>,)> = sqlx::query_as(
                        "SELECT type::text FROM \"PaymentGateway\" \
                         WHERE tenant_id = $1::uuid AND code = $2 LIMIT 1",
                    )
                    .bind(tenant_id)
                    .bind(&code_lookup)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    Ok::<_, ApiError>(row.and_then(|r| r.0))
                })
            })
            .await?
        } else {
            None
        };
    if !super::handlers_gateways::gateway_entitled_held(
        &super::handlers_gateways::held_features(&ctx),
        &code,
        gateway_type.as_deref(),
    ) {
        return Err(ApiError::forbidden(
            match super::handlers_gateways::gateway_feature(&code, gateway_type.as_deref()) {
                Some(f) => format!("Feature \"{f}\" is not included in your plan"),
                None => {
                    format!("Unknown payment gateway \"{code}\" is not included in your plan")
                }
            },
        ));
    }
    let amount = match &body.amount {
        Some(v) => money(v)?,
        None => return Err(ApiError::bad("amount must be a number")),
    };
    // DTO @IsNumber({maxDecimalPlaces: 2}).
    if amount.scale() > 2 && amount != super::dto::round2(amount) {
        return Err(ApiError::bad(
            "amount must be a number conforming to the specified constraints",
        ));
    }
    let (user_id, is_staff) = actor_parts(&actor);
    let created = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::create_payment(
                conn,
                tenant_id,
                repo::CreateInput {
                    order_id: &order_id,
                    body: &body,
                    amount,
                    user_id: user_id.as_deref(),
                    is_staff,
                },
            )
            .await
        })
    })
    .await?;
    Ok(Json(created))
}

/// PUT /api/payments/:id/verify
pub(crate) async fn verify_payment(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Path(id): Path<String>,
    Json(body): Json<VerifyPaymentBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let (user_id, _) = actor_parts(&actor);
    let Some(user_id) = user_id else {
        return Err(ApiError(HttpError::unauthorized("Unauthorized")));
    };
    let status = body.status.clone().unwrap_or_default();
    let fee = match &body.fee_amount {
        Some(v) => {
            let fee = money(v).map_err(|_| ApiError::bad("feeAmount must be a number"))?;
            if fee < Decimal::ZERO {
                return Err(ApiError::bad("feeAmount must not be less than 0"));
            }
            Some(fee)
        }
        None => None,
    };
    let updated = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            super::repo_verify::verify_payment(
                conn,
                tenant_id,
                &id,
                &status,
                body.notes.as_deref(),
                fee,
                &user_id,
            )
            .await
        })
    })
    .await?;
    Ok(Json(updated))
}
