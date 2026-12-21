//! Addresses + checkout-leads handlers (wave 2). Node messages
//! exact where extracted (main 69d487c).

use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{TxOptions, with_tenant};
use serde_json::{Value, json};

use super::create::OrderActor;
use super::handlers::{ApiErr, OrdersState, err_response_pub};
use super::handlers_write::{ids_from, parse_id, run};
use super::repo_write::{self as rw, Col};
use crate::tenant_middleware::TenantContext;

const ADDRESS_COLS: &[(&str, &str, Col)] = &[
    ("userId", "userId", Col::Text),
    ("customerId", "customerId", Col::Uuid),
    ("type", "type", Col::Text),
    ("name", "name", Col::Text),
    ("phone", "phone", Col::Text),
    ("address", "address", Col::Text),
    ("area", "area", Col::Text),
    ("city", "city", Col::Text),
    ("district", "district", Col::Text),
    ("division", "division", Col::Text),
    ("postalCode", "postalCode", Col::Text),
    ("isDefault", "isDefault", Col::Bool),
];

fn actor_user(actor: &Option<Extension<OrderActor>>) -> Result<String, HttpError> {
    actor
        .as_ref()
        .and_then(|Extension(a)| a.user_id.clone())
        .ok_or_else(|| HttpError::unauthorized("Unauthorized"))
}

/// GET /api/addresses (own-scoped)
pub async fn list_addresses(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
) -> Response {
    let user_id = match actor_user(&actor) {
        Ok(u) => u,
        Err(e) => return err_response_pub(&e, "/api/addresses"),
    };
    run(state.clone(), &ctx, "/api/addresses", |tid| async move {
        let rows = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move { rw::user_addresses(conn, tid, &user_id).await })
        })
        .await
        .map_err(|ApiErr(e)| e)?;
        Ok(Value::Array(rows))
    })
    .await
}

/// GET /api/addresses/:id (own-scoped)
pub async fn get_address(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Path(id): Path<String>,
) -> Response {
    let user_id = match actor_user(&actor) {
        Ok(u) => u,
        Err(e) => return err_response_pub(&e, "/api/addresses"),
    };
    run(state.clone(), &ctx, "/api/addresses", |tid| async move {
        let id = parse_id(&id, "Address")?;
        let rows = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move { rw::user_addresses(conn, tid, &user_id).await })
        })
        .await
        .map_err(|ApiErr(e)| e)?;
        rows.into_iter()
            .find(|a| a["id"].as_str() == Some(&id.to_string()))
            .ok_or_else(|| HttpError::not_found("Address not found"))
    })
    .await
}

/// POST /api/addresses
pub async fn create_address(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Json(mut body): Json<Value>,
) -> Response {
    let user_id = match actor_user(&actor) {
        Ok(u) => u,
        Err(e) => return err_response_pub(&e, "/api/addresses"),
    };
    body["userId"] = json!(user_id);
    run(state.clone(), &ctx, "/api/addresses", |tid| async move {
        with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(
                async move { rw::insert_row(conn, "\"Address\"", tid, &body, ADDRESS_COLS).await },
            )
        })
        .await
        .map_err(|ApiErr(e)| e)
    })
    .await
}

/// PUT /api/addresses/:id (own-scoped check first)
pub async fn update_address(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let user_id = match actor_user(&actor) {
        Ok(u) => u,
        Err(e) => return err_response_pub(&e, "/api/addresses"),
    };
    run(state.clone(), &ctx, "/api/addresses", |tid| async move {
        let id = parse_id(&id, "Address")?;
        with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move {
                let owned = rw::user_addresses(conn, tid, &user_id).await?;
                if !owned
                    .iter()
                    .any(|a| a["id"].as_str() == Some(&id.to_string()))
                {
                    return Err(ApiErr(HttpError::not_found("Address not found")));
                }
                rw::patch_row(conn, "\"Address\"", tid, id, &body, ADDRESS_COLS).await
            })
        })
        .await
        .map_err(|ApiErr(e)| e)?
        .ok_or_else(|| HttpError::not_found("Address not found"))
    })
    .await
}

/// DELETE /api/addresses/:id
pub async fn delete_address(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Path(id): Path<String>,
) -> Response {
    let user_id = match actor_user(&actor) {
        Ok(u) => u,
        Err(e) => return err_response_pub(&e, "/api/addresses"),
    };
    run(state.clone(), &ctx, "/api/addresses", |tid| async move {
        let id = parse_id(&id, "Address")?;
        let done = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move {
                let owned = rw::user_addresses(conn, tid, &user_id).await?;
                if !owned
                    .iter()
                    .any(|a| a["id"].as_str() == Some(&id.to_string()))
                {
                    return Ok::<_, ApiErr>(false);
                }
                rw::delete_row(conn, "\"Address\"", tid, id).await
            })
        })
        .await
        .map_err(|ApiErr(e)| e)?;
        if !done {
            return Err(HttpError::not_found("Address not found"));
        }
        Ok(json!({ "message": "Address deleted" }))
    })
    .await
}

/// PATCH /api/addresses/:id/default
pub async fn set_default_address(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Path(id): Path<String>,
) -> Response {
    let user_id = match actor_user(&actor) {
        Ok(u) => u,
        Err(e) => return err_response_pub(&e, "/api/addresses"),
    };
    run(state.clone(), &ctx, "/api/addresses", |tid| async move {
        let id = parse_id(&id, "Address")?;
        with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move { rw::set_default_address(conn, tid, &user_id, id).await })
        })
        .await
        .map_err(|ApiErr(e)| e)?
        .ok_or_else(|| HttpError::not_found("Address not found"))
    })
    .await
}

const LEAD_COLS: &[(&str, &str, Col)] = &[
    ("name", "name", Col::Text),
    ("phone", "phone", Col::Text),
    ("email", "email", Col::Text),
    ("status", "status", Col::Text),
    ("assignedToId", "assignedToId", Col::Text),
    ("source", "source", Col::Text),
    ("note", "note", Col::Text),
    ("items", "items", Col::Json),
    ("total", "total", Col::Money),
    ("address", "address", Col::Json),
];

/// GET /api/checkout-leads
pub async fn list_leads(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
) -> Response {
    run(
        state.clone(),
        &ctx,
        "/api/checkout-leads",
        |tid| async move {
            let rows = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
                Box::pin(async move { rw::list_rows(conn, "\"CheckoutLead\"", tid).await })
            })
            .await
            .map_err(|ApiErr(e)| e)?;
            Ok(Value::Array(rows))
        },
    )
    .await
}

/// GET /api/checkout-leads/summary
pub async fn lead_summary(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
) -> Response {
    run(
        state.clone(),
        &ctx,
        "/api/checkout-leads/summary",
        |tid| async move {
            with_tenant(&state.db, tid, TxOptions::default(), |conn| {
                Box::pin(async move { rw::lead_summary(conn, tid).await })
            })
            .await
            .map_err(|ApiErr(e)| e)
        },
    )
    .await
}

/// GET /api/checkout-leads/:id
pub async fn get_lead(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    run(
        state.clone(),
        &ctx,
        "/api/checkout-leads",
        |tid| async move {
            let id = parse_id(&id, "Checkout lead")?;
            with_tenant(&state.db, tid, TxOptions::default(), |conn| {
                Box::pin(async move { rw::get_row(conn, "\"CheckoutLead\"", tid, id).await })
            })
            .await
            .map_err(|ApiErr(e)| e)?
            .ok_or_else(|| HttpError::not_found("Checkout lead not found"))
        },
    )
    .await
}

/// POST /api/checkout-leads (upsert-by-phone leg remaining; insert)
pub async fn create_lead(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Json(body): Json<Value>,
) -> Response {
    run(
        state.clone(),
        &ctx,
        "/api/checkout-leads",
        |tid| async move {
            with_tenant(&state.db, tid, TxOptions::default(), |conn| {
                Box::pin(async move {
                    rw::insert_row(conn, "\"CheckoutLead\"", tid, &body, LEAD_COLS).await
                })
            })
            .await
            .map_err(|ApiErr(e)| e)
        },
    )
    .await
}

/// PATCH /api/checkout-leads/:id/status {status}
pub async fn update_lead_status(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    run(
        state.clone(),
        &ctx,
        "/api/checkout-leads",
        |tid| async move {
            let id = parse_id(&id, "Checkout lead")?;
            with_tenant(&state.db, tid, TxOptions::default(), |conn| {
                Box::pin(async move {
                    rw::patch_row(conn, "\"CheckoutLead\"", tid, id, &body, LEAD_COLS).await
                })
            })
            .await
            .map_err(|ApiErr(e)| e)?
            .ok_or_else(|| HttpError::not_found("Checkout lead not found"))
        },
    )
    .await
}

/// PATCH /api/checkout-leads/:id/assign {assignedToId}
pub async fn assign_lead(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    update_lead_status(State(state), Extension(ctx), Path(id), Json(body)).await
}

/// POST /api/checkout-leads/bulk/assign {ids, assignedToId}
pub async fn bulk_assign_leads(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Json(body): Json<Value>,
) -> Response {
    run(
        state.clone(),
        &ctx,
        "/api/checkout-leads/bulk/assign",
        |tid| async move {
            let ids = ids_from(&body);
            let count = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
                Box::pin(
                    async move { rw::bulk_patch_leads(conn, tid, &ids, &body, LEAD_COLS).await },
                )
            })
            .await
            .map_err(|ApiErr(e)| e)?;
            Ok(json!({ "success": true, "count": count }))
        },
    )
    .await
}

/// POST /api/checkout-leads/bulk/status {ids, status}
pub async fn bulk_status_leads(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Json(body): Json<Value>,
) -> Response {
    bulk_assign_leads(State(state), Extension(ctx), Json(body)).await
}

/// POST /api/checkout-leads/:id/convert — honest 501 until convert
/// legs (order create + attribution) port; never fake-convert.
pub async fn convert_lead() -> Response {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({ "statusCode": 501, "message": "Not implemented" })),
    )
        .into_response()
}
