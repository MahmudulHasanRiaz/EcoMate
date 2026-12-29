//! HTTP handlers only: extract, call domain/repo, map errors to the
//! Node error shape. Guard chain runs in middleware before these.

use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{DbError, DbPool, TxOptions, with_tenant};
use ecomate_domain::orders::{CouponState, coupon_customer_key, validate_coupon};
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

use super::dto::{CouponValidateQuery, PageQuery};
use super::repo;
use crate::tenant_middleware::TenantContext;
use crate::website_commerce;

/// Shared state for orders/customers/coupons handlers.
pub struct OrdersState {
    /// Tenant DB pool.
    pub db: Arc<DbPool>,
}

pub(super) fn err_response_pub(e: &HttpError, path: &str) -> Response {
    let ts = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default();
    let status = StatusCode::from_u16(e.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (status, Json(e.body(path, &ts))).into_response()
}

/// Tx error wrapper: with_tenant needs E: From<DbError>.
pub(super) struct ApiErr(pub(super) HttpError);

impl From<DbError> for ApiErr {
    fn from(_: DbError) -> Self {
        Self(HttpError::internal())
    }
}
impl From<HttpError> for ApiErr {
    fn from(e: HttpError) -> Self {
        Self(e)
    }
}

pub(super) fn tenant_uuid_pub(ctx: &TenantContext) -> Result<Uuid, HttpError> {
    Uuid::parse_str(&ctx.tenant_id).map_err(|_| HttpError::internal())
}

/// GET /api/orders — staff list (Node findAll contract:
/// filters + {data, meta}).
pub async fn list_orders(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Query(q): Query<super::dto::OrdersListQuery>,
) -> Response {
    let tid = match tenant_uuid_pub(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response_pub(&e, "/api/orders"),
    };
    let plan = match q.plan() {
        Ok(p) => p,
        Err(message) => {
            return err_response_pub(&HttpError::bad_request(message), "/api/orders");
        }
    };
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            super::repo_list::list_orders_page(conn, &tid.to_string(), &plan)
                .await
                .map_err(ApiErr)
        })
    })
    .await;
    match result {
        Ok(page) => Json(page).into_response(),
        Err(ApiErr(e)) => err_response_pub(&e, "/api/orders"),
    }
}

/// GET /api/orders/:id
pub async fn get_order(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    let tid = match tenant_uuid_pub(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response_pub(&e, "/api/orders"),
    };
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::get_order(conn, &tid.to_string(), &id)
                .await
                .map_err(ApiErr)
        })
    })
    .await;
    match result {
        Ok(v) => Json(v).into_response(),
        Err(ApiErr(e)) => err_response_pub(&e, "/api/orders"),
    }
}

/// GET /api/coupons/validate — public; Node shape {valid,message} or
/// {valid:true, coupon:{code,type,value,minOrderValue,percentageCap}}.
pub async fn validate_coupon_handler(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Query(q): Query<CouponValidateQuery>,
) -> Response {
    let tid = match tenant_uuid_pub(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response_pub(&e, "/api/coupons/validate"),
    };
    let customer_key = coupon_customer_key(None, q.phone.as_deref());
    let website = website_commerce::resolve_context(Some(&*ctx));
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let Some(row) = repo::find_coupon(conn, &tid.to_string(), &q.code, website.is_some()).await.map_err(ApiErr)? else {
                return Ok::<Value, ApiErr>(
                    json!({"valid": false, "message": "Coupon not found"}),
                );
            };
            let coupon_id: String = row.try_get("id").unwrap_or_default();
            let max_per_customer: Option<i64> =
                row.try_get("maxUsesPerCustomer").ok().flatten();
            let customer_used = match (&customer_key, max_per_customer) {
                (Some(key), Some(_)) => {
                    repo::coupon_usage_count(conn, &tid.to_string(), &coupon_id, key).await.map_err(ApiErr)?
                }
                _ => 0,
            };
            let coupon_state = CouponState {
                is_active: row.try_get("isActive").unwrap_or(false),
                max_uses: row.try_get("maxUses").ok().flatten(),
                used_count: row.try_get("usedCount").unwrap_or(0),
                expired: row.try_get("expired").unwrap_or(false),
                not_yet_started: row.try_get("not_started").unwrap_or(false),
                min_order_value: None,
                max_uses_per_customer: max_per_customer,
                customer_used_count: customer_used,
            };
            // Phase 4 coupon scope: NULL = all websites; a
            // scoped coupon validates only on its own website.
            let coupon_website: Option<uuid::Uuid> =
                row.try_get("website_id").ok().flatten();
            if !website_commerce::coupon_allowed(coupon_website, website.as_ref()) {
                return Ok(json!({
                    "valid": false,
                    "message": "Coupon is not valid for this website"
                }));
            }
            if let Err(message) = validate_coupon(&coupon_state, None) {
                return Ok(json!({"valid": false, "message": message}));
            }
            Ok(json!({
                "valid": true,
                "coupon": {
                    "code": row.try_get::<String, _>("code").unwrap_or_default(),
                    "type": row.try_get::<String, _>("type").unwrap_or_default(),
                    "value": row.try_get::<Option<String>, _>("value").ok().flatten(),
                    "minOrderValue": row.try_get::<Option<String>, _>("minOrderValue").ok().flatten(),
                    "percentageCap": row.try_get::<Option<String>, _>("percentageCap").ok().flatten(),
                }
            }))
        })
    })
    .await;
    match result {
        Ok(v) => Json(v).into_response(),
        Err(ApiErr(e)) => err_response_pub(&e, "/api/coupons/validate"),
    }
}

/// GET /api/customers — staff list.
pub async fn list_customers(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> Response {
    let tid = match tenant_uuid_pub(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response_pub(&e, "/api/customers"),
    };
    let (limit, offset) = q.bounds();
    let search = q.search.clone();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::list_customers(conn, &tid.to_string(), limit, offset, search.as_deref())
                .await
                .map_err(ApiErr)
        })
    })
    .await;
    match result {
        Ok(page) => Json(page).into_response(),
        Err(ApiErr(e)) => err_response_pub(&e, "/api/customers"),
    }
}

/// POST /api/orders — native create (staff/guest/customer).
/// Actor extension optional until auth middleware lands; absent
/// actor = guest checkout exactly as Node unauthenticated path.
pub async fn create_order_handler(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<super::create::OrderActor>>,
    headers: axum::http::HeaderMap,
    Json(mut dto): Json<super::dto::CreateOrderDto>,
) -> Response {
    let tid = match tenant_uuid_pub(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response_pub(&e, "/api/orders"),
    };
    // Idempotency-Key header (POS/API convention) overrides the
    // body field; storefront/landing send the body field.
    if let Some(key) = headers.get("idempotency-key").and_then(|v| v.to_str().ok()) {
        dto.idempotency_key = Some(key.to_string());
    }
    let ip = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .unwrap_or("")
        .trim()
        .to_string();
    let ua = headers
        .get("user-agent")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let actor = actor.map(|Extension(a)| a).unwrap_or_default();
    match super::create::create_order(
        state.db.clone(),
        tid,
        dto,
        actor,
        ip,
        ua,
        ctx.record
            .features
            .clone()
            .unwrap_or_default()
            .into_iter()
            .collect(),
        website_commerce::resolve_context(Some(&*ctx)),
        website_commerce::resolve_identity(Some(&*ctx)),
    )
    .await
    {
        Ok(v) => (StatusCode::CREATED, Json(v)).into_response(),
        Err(e) => err_response_pub(&e, "/api/orders"),
    }
}
