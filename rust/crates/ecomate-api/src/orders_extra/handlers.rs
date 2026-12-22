//! Orders extra handlers (wave 8). Honest 501: update order,
//! add/remove item, staff partial return, bulk dispatch, staff list
//! (central-auth members seam).

use std::collections::HashMap;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{DbError, TxOptions, with_tenant};
use ecomate_domain::orders::{can_transition, normalize_phone};
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto;
use super::repo;
use crate::guard::AuthUser;
use crate::orders::{OrderActor, OrdersState};
use crate::tenant_middleware::TenantContext;

pub struct ApiErr(pub HttpError);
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

fn err_response(e: &HttpError, path: &str) -> Response {
    let ts = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default();
    let status = StatusCode::from_u16(e.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (status, Json(e.body(path, &ts))).into_response()
}

pub async fn not_yet() -> (StatusCode, Json<Value>) {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({ "message": "not yet ported (wave 8: orders_extra)" })),
    )
}

fn tenant_uuid(ctx: &TenantContext) -> Result<Uuid, HttpError> {
    Uuid::parse_str(&ctx.tenant_id).map_err(|_| HttpError::internal())
}

fn now_iso() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default()
}

async fn run<F, Fut>(ctx: &TenantContext, path: &str, f: F) -> Response
where
    F: FnOnce(String, Uuid) -> Fut,
    Fut: std::future::Future<Output = Result<Value, HttpError>>,
{
    let tid = match tenant_uuid(ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    match f(tid.to_string(), tid).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => err_response(&e, path),
    }
}

async fn tx<T, F>(state: &Arc<OrdersState>, tid: Uuid, f: F) -> Result<T, HttpError>
where
    T: Send + 'static,
    F: for<'c> FnOnce(
            &'c mut PgConnection,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<T, ApiErr>> + Send + 'c>,
        > + Send
        + 'static,
{
    with_tenant(&state.db, tid, TxOptions::default(), f)
        .await
        .map_err(|ApiErr(e)| e)
}

// ── Order statuses ──────────────────────────────────────────────────

pub async fn list_order_statuses(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
) -> Response {
    run(&ctx, "/api/order-statuses", |tid_str, tid| async move {
        let rows = tx(&state, tid, move |conn| {
            Box::pin(async move {
                repo::list_order_statuses(conn, &tid_str)
                    .await
                    .map_err(ApiErr::from)
            })
        })
        .await?;
        Ok(json!(rows))
    })
    .await
}

pub async fn update_order_status_config(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    run(&ctx, "/api/order-statuses", |tid_str, tid| async move {
        let id2 = id.clone();
        let row = tx(&state, tid, move |conn| {
            Box::pin(async move {
                repo::update_order_status_config(conn, &tid_str, &id2, &body)
                    .await
                    .map_err(ApiErr::from)
            })
        })
        .await?;
        row.ok_or_else(|| HttpError::not_found(format!("Order status {id} not found")))
    })
    .await
}

// ── Edit lock ───────────────────────────────────────────────────────

fn actor_user(actor: &Option<Extension<OrderActor>>) -> String {
    actor
        .as_ref()
        .and_then(|Extension(a)| a.user_id.clone())
        .unwrap_or_default()
}

pub async fn acquire_lock(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Path(id): Path<String>,
) -> Response {
    let user = actor_user(&actor);
    run(
        &ctx,
        "/api/orders/lock/acquire",
        |tid_str, tid| async move {
            tx(&state, tid, move |conn| {
                Box::pin(async move {
                    if !repo::order_exists(conn, &tid_str, &id)
                        .await
                        .map_err(ApiErr::from)?
                    {
                        return Err(ApiErr(HttpError::not_found("Order not found")));
                    }
                    if let Some(lock) = repo::find_lock(conn, &tid_str, &id)
                        .await
                        .map_err(ApiErr::from)?
                        && lock["live"] == json!(true)
                        && lock["userId"].as_str() != Some(user.as_str())
                    {
                        return Ok(json!({ "acquired": false, "heldBy": lock }));
                    }
                    let lock = repo::upsert_lock(conn, &tid_str, &id, &user, false)
                        .await
                        .map_err(ApiErr::from)?;
                    Ok(json!({ "acquired": true, "lock": lock }))
                })
            })
            .await
        },
    )
    .await
}

pub async fn override_lock(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Path(id): Path<String>,
) -> Response {
    let user = actor_user(&actor);
    run(
        &ctx,
        "/api/orders/lock/override",
        |tid_str, tid| async move {
            tx(&state, tid, move |conn| {
                Box::pin(async move {
                    if !repo::order_exists(conn, &tid_str, &id)
                        .await
                        .map_err(ApiErr::from)?
                    {
                        return Err(ApiErr(HttpError::not_found("Order not found")));
                    }
                    let lock = repo::upsert_lock(conn, &tid_str, &id, &user, true)
                        .await
                        .map_err(ApiErr::from)?;
                    Ok(json!({ "acquired": true, "lock": lock }))
                })
            })
            .await
        },
    )
    .await
}

pub async fn heartbeat_lock(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Path(id): Path<String>,
) -> Response {
    let user = actor_user(&actor);
    run(
        &ctx,
        "/api/orders/lock/heartbeat",
        |tid_str, tid| async move {
            tx(&state, tid, move |conn| {
                Box::pin(async move {
                    match repo::find_lock(conn, &tid_str, &id)
                        .await
                        .map_err(ApiErr::from)?
                    {
                        Some(lock)
                            if lock["live"] == json!(true)
                                && lock["userId"].as_str() == Some(user.as_str()) =>
                        {
                            let lock = repo::upsert_lock(conn, &tid_str, &id, &user, false)
                                .await
                                .map_err(ApiErr::from)?;
                            Ok(json!({ "acquired": true, "lock": lock }))
                        }
                        Some(lock) if lock["live"] == json!(true) => {
                            Ok(json!({ "acquired": false, "heldBy": lock }))
                        }
                        _ => Ok(json!({ "acquired": false, "heldBy": null })),
                    }
                })
            })
            .await
        },
    )
    .await
}

pub async fn release_lock(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Path(id): Path<String>,
) -> Response {
    let user = actor_user(&actor);
    run(&ctx, "/api/orders/lock", |tid_str, tid| async move {
        let released = tx(&state, tid, move |conn| {
            Box::pin(async move {
                repo::release_lock(conn, &tid_str, &id, &user)
                    .await
                    .map_err(ApiErr::from)
            })
        })
        .await?;
        Ok(json!({ "released": released }))
    })
    .await
}

pub async fn get_lock(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    run(&ctx, "/api/orders/lock", |tid_str, tid| async move {
        let lock = tx(&state, tid, move |conn| {
            Box::pin(async move {
                repo::find_lock(conn, &tid_str, &id)
                    .await
                    .map_err(ApiErr::from)
            })
        })
        .await?;
        Ok(match lock {
            Some(lock) if lock["live"] == json!(true) => lock,
            _ => Value::Null,
        })
    })
    .await
}

// ── Note / trash / restore / tokens ─────────────────────────────────

pub async fn add_note(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let performed_by = actor
        .as_ref()
        .and_then(|Extension(a)| a.email.clone().or_else(|| a.user_id.clone()))
        .unwrap_or_default();
    let entry = json!({
        "type": "note",
        "visibility": body["visibility"].as_str().unwrap_or("private"),
        "timestamp": now_iso(),
        "note": body["note"].as_str().unwrap_or(""),
        "performedBy": performed_by,
    });
    run(&ctx, "/api/orders/note", |tid_str, tid| async move {
        let row = tx(&state, tid, move |conn| {
            Box::pin(async move {
                repo::append_timeline(conn, &tid_str, &id, &entry)
                    .await
                    .map_err(ApiErr::from)
            })
        })
        .await?;
        row.ok_or_else(|| HttpError::not_found("Order not found"))
    })
    .await
}

const ITEM_EDIT_BLOCKED: &[&str] = &[
    "Shipping",
    "Delivered",
    "Partial",
    "Returned",
    "Damaged",
    "Lost",
];

pub async fn trash_order(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Path(id): Path<String>,
) -> Response {
    let performed_by = actor
        .as_ref()
        .and_then(|Extension(a)| a.email.clone().or_else(|| a.user_id.clone()))
        .unwrap_or_else(|| "system".into());
    run(&ctx, "/api/orders/trash", |tid_str, tid| async move {
        tx(&state, tid, move |conn| {
            Box::pin(async move {
                let guard = repo::order_guard(conn, &tid_str, &id)
                    .await
                    .map_err(ApiErr::from)?
                    .ok_or_else(|| ApiErr(HttpError::not_found("Order not found")))?;
                let (status_name, trashed, _) = guard;
                if trashed {
                    return Err(ApiErr(HttpError::bad_request("Order is already trashed")));
                }
                let status_name = status_name.unwrap_or_default();
                let goods_left = ITEM_EDIT_BLOCKED.contains(&status_name.as_str());
                let entry = json!({
                    "type": "trash", "status": status_name,
                    "timestamp": now_iso(),
                    "note": "Order moved to trash",
                    "performedBy": performed_by,
                });
                repo::set_trashed(conn, &tid_str, &id, true, &entry)
                    .await
                    .map_err(ApiErr::from)?;
                if !goods_left {
                    repo::release_reservations(conn, &tid_str, &id)
                        .await
                        .map_err(ApiErr::from)?;
                }
                Ok(json!({ "success": true, "message": "Order moved to trash" }))
            })
        })
        .await
    })
    .await
}

pub async fn restore_order(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Path(id): Path<String>,
) -> Response {
    let performed_by = actor
        .as_ref()
        .and_then(|Extension(a)| a.email.clone().or_else(|| a.user_id.clone()));
    run(&ctx, "/api/orders/restore", |tid_str, tid| async move {
        tx(&state, tid, move |conn| {
            Box::pin(async move {
                let guard = repo::order_guard(conn, &tid_str, &id)
                    .await
                    .map_err(ApiErr::from)?
                    .ok_or_else(|| ApiErr(HttpError::not_found("Order not found")))?;
                let (_status, trashed, _) = guard;
                if !trashed {
                    return Err(ApiErr(HttpError::bad_request("Order is not trashed")));
                }
                // Re-reserve leg (verifyStockForOrder) remaining:
                // restore write only, named in coverage doc.
                let mut entry = json!({
                    "type": "restore", "timestamp": now_iso(),
                    "note": "Order restored from trash",
                });
                if let Some(by) = &performed_by {
                    entry["performedBy"] = json!(by);
                }
                repo::set_trashed(conn, &tid_str, &id, false, &entry)
                    .await
                    .map_err(ApiErr::from)?;
                Ok(json!({
                    "success": true,
                    "message": "Order restored from trash",
                }))
            })
        })
        .await
    })
    .await
}

pub async fn rotate_view_token(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    run(
        &ctx,
        "/api/orders/rotate-view-token",
        |tid_str, tid| async move {
            let token = Uuid::new_v4().to_string();
            let row = tx(&state, tid, move |conn| {
                Box::pin(async move {
                    repo::rotate_view_token(conn, &tid_str, &id, &token)
                        .await
                        .map_err(ApiErr::from)
                })
            })
            .await?;
            row.ok_or_else(|| HttpError::not_found("Order not found"))
        },
    )
    .await
}

pub async fn backfill_view_tokens(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
) -> Response {
    run(
        &ctx,
        "/api/orders/backfill-view-tokens",
        |tid_str, tid| async move {
            let mut updated = 0i64;
            let mut cursor: Option<String> = None;
            loop {
                let tid2 = tid_str.clone();
                let cursor2 = cursor.clone();
                let batch = tx(&state, tid, move |conn| {
                    Box::pin(async move {
                        repo::backfill_batch(conn, &tid2, cursor2.as_deref(), 500)
                            .await
                            .map_err(ApiErr::from)
                    })
                })
                .await?;
                if batch.is_empty() {
                    break;
                }
                let last = batch.last().cloned();
                let count = batch.len();
                let tid2 = tid_str.clone();
                let done = tx(&state, tid, move |conn| {
                    Box::pin(async move {
                        let mut n = 0i64;
                        for order_id in &batch {
                            if repo::set_view_token(
                                conn,
                                &tid2,
                                order_id,
                                &Uuid::new_v4().to_string(),
                            )
                            .await
                            .map_err(ApiErr::from)?
                            {
                                n += 1;
                            }
                        }
                        Ok::<i64, ApiErr>(n)
                    })
                })
                .await?;
                updated += done;
                if count < 500 {
                    break;
                }
                cursor = last;
            }
            Ok(json!({ "updated": updated, "total": updated }))
        },
    )
    .await
}

// ── Bulk ────────────────────────────────────────────────────────────

fn body_ids(body: &Value) -> Vec<String> {
    body["ids"]
        .as_array()
        .map(|ids| {
            ids.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

pub async fn bulk_orders(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Json(body): Json<Value>,
) -> Response {
    let ids = body_ids(&body);
    run(&ctx, "/api/orders/bulk", |tid_str, tid| async move {
        if ids.is_empty() || ids.len() > 500 {
            return Ok(json!({ "orders": [] }));
        }
        let rows = tx(&state, tid, move |conn| {
            Box::pin(async move {
                repo::bulk_orders(conn, &tid_str, &ids)
                    .await
                    .map_err(ApiErr::from)
            })
        })
        .await?;
        Ok(json!({ "orders": rows }))
    })
    .await
}

pub async fn bulk_assign(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Json(body): Json<Value>,
) -> Response {
    let ids = body_ids(&body);
    let assigned = body["assignedToId"].as_str().map(str::to_string);
    run(&ctx, "/api/orders/bulk/assign", |tid_str, tid| async move {
        if ids.len() > 500 {
            return Err(HttpError::bad_request(
                "At most 500 orders can be assigned at once.",
            ));
        }
        let total = ids.len();
        let (_found, count) = tx(&state, tid, move |conn| {
            Box::pin(async move {
                repo::bulk_assign(conn, &tid_str, &ids, assigned.as_deref())
                    .await
                    .map_err(ApiErr::from)
            })
        })
        .await?;
        Ok(json!({ "updated": count, "total": total }))
    })
    .await
}

pub async fn bulk_status(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Json(body): Json<Value>,
) -> Response {
    let ids = body_ids(&body);
    let status_id = body["statusId"].as_str().unwrap_or("").to_string();
    let user = actor_user(&actor);
    run(
        &ctx,
        "/api/orders/bulk/status",
        |tid_str, tid| async move {
            tx(&state, tid, move |conn| {
                Box::pin(async move {
                    let target = repo::status_by_id(conn, &tid_str, &status_id)
                        .await
                        .map_err(ApiErr::from)?
                        .ok_or_else(|| ApiErr(HttpError::bad_request("Status not found")))?;
                    let (_target_id, target_name) = target;
                    if target_name == "Returned"
                        && (user.is_empty() || user == "system")
                    {
                        return Err(ApiErr(HttpError::bad_request(
                            "Orders cannot be bulk-marked Returned by an automated process — return confirmation is manual.",
                        )));
                    }
                    let rows = repo::orders_status_names(conn, &tid_str, &ids)
                        .await
                        .map_err(ApiErr::from)?;
                    let found: std::collections::HashSet<&str> =
                        rows.iter().map(|(id, _)| id.as_str()).collect();
                    let mut valid: Vec<String> = Vec::new();
                    let mut failed: Vec<Value> = Vec::new();
                    for (id, from) in &rows {
                        let from_name = from.as_deref().unwrap_or("");
                        if can_transition(from_name, &target_name) {
                            valid.push(id.clone());
                        } else {
                            failed.push(json!({
                                "id": id,
                                "reason": format!(
                                    "Cannot transition from \"{from_name}\" to \"{target_name}\""
                                ),
                            }));
                        }
                    }
                    for id in &ids {
                        if !found.contains(id.as_str()) {
                            failed.push(json!({ "id": id, "reason": "Order not found" }));
                        }
                    }
                    let entry = json!({
                        "status": target_name, "timestamp": now_iso(),
                        "note": "Bulk status change",
                        "performedBy": if user.is_empty() { "system" } else { &user },
                    });
                    let updated = if valid.is_empty() {
                        0
                    } else {
                        repo::apply_status_bulk(
                            conn,
                            &tid_str,
                            &valid,
                            &status_id,
                            &entry,
                        )
                        .await
                        .map_err(ApiErr::from)?
                    };
                    Ok(json!({
                        "updated": updated,
                        "failed": failed.len(),
                        "failedDetails": failed,
                    }))
                })
            })
            .await
        },
    )
    .await
}

// ── My / public ─────────────────────────────────────────────────────

pub async fn my_orders(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let page = q
        .get("page")
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(1);
    let per_page = q
        .get("perPage")
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|n| *n > 0)
        .map(|n| n.min(1000))
        .unwrap_or(10);
    let status = q.get("status").cloned();
    let customer_id = user.and_then(|Extension(u)| u.customer_profile_id);
    run(&ctx, "/api/orders/my", |tid_str, tid| async move {
        let Some(customer_id) = customer_id else {
            return Ok(json!({
                "data": [],
                "meta": { "total": 0, "page": page, "perPage": per_page, "totalPages": 0 },
            }));
        };
        let (rows, total) = tx(&state, tid, move |conn| {
            Box::pin(async move {
                repo::my_orders(
                    conn,
                    &tid_str,
                    &customer_id,
                    status.as_deref(),
                    per_page,
                    (page - 1) * per_page,
                )
                .await
                .map_err(ApiErr::from)
            })
        })
        .await?;
        Ok(json!({
            "data": rows,
            "meta": {
                "total": total, "page": page, "perPage": per_page,
                "totalPages": (total + per_page - 1) / per_page,
            },
        }))
    })
    .await
}

pub async fn my_order_by_id(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
) -> Response {
    let customer_id = user.and_then(|Extension(u)| u.customer_profile_id);
    run(&ctx, "/api/orders/my", |tid_str, tid| async move {
        let Some(customer_id) = customer_id else {
            return Err(HttpError::not_found("Order not found"));
        };
        let row = tx(&state, tid, move |conn| {
            Box::pin(async move {
                repo::my_order_by_id(conn, &tid_str, &customer_id, &id)
                    .await
                    .map_err(ApiErr::from)
            })
        })
        .await?;
        row.ok_or_else(|| HttpError::not_found("Order not found"))
    })
    .await
}

pub async fn public_by_phone(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(phone): Path<String>,
) -> Response {
    run(
        &ctx,
        "/api/orders/public/phone",
        |tid_str, tid| async move {
            let Some(normalized) = normalize_phone(&phone) else {
                return Err(HttpError::bad_request(
                    "Invalid Bangladeshi phone number format. Use 01XXXXXXXXX or +8801XXXXXXXXX.",
                ));
            };
            if normalized.len() > 20 {
                return Err(HttpError::bad_request("Invalid phone number"));
            }
            let rows = tx(&state, tid, move |conn| {
                Box::pin(async move {
                    repo::public_by_phone(conn, &tid_str, &normalized)
                        .await
                        .map_err(ApiErr::from)
                })
            })
            .await?;
            Ok(json!(
                rows.iter().map(dto::public_display_dto).collect::<Vec<_>>()
            ))
        },
    )
    .await
}

async fn by_display(state: &Arc<OrdersState>, ctx: &TenantContext, reference: &str) -> Response {
    let mut query = reference.trim().to_string();
    run(
        ctx,
        "/api/orders/public/display",
        |tid_str, tid| async move {
            if query.len() > 100 {
                return Err(HttpError::bad_request("Invalid order reference"));
            }
            if let Some(stripped) = query.strip_prefix('#') {
                query = stripped.trim().to_string();
            }
            let row = tx(state, tid, move |conn| {
                Box::pin(async move {
                    repo::public_by_display_id(conn, &tid_str, &query)
                        .await
                        .map_err(ApiErr::from)
                })
            })
            .await?;
            row.map(|r| dto::public_display_dto(&r))
                .ok_or_else(|| HttpError::not_found("Order not found"))
        },
    )
    .await
}

pub async fn public_by_display_id(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(display_id): Path<String>,
) -> Response {
    by_display(&state, &ctx, &display_id).await
}

pub async fn public_by_reference(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(reference): Path<String>,
) -> Response {
    by_display(&state, &ctx, &reference).await
}

pub async fn public_by_view_token(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(token): Path<String>,
) -> Response {
    let query = token.trim().to_string();
    run(
        &ctx,
        "/api/orders/public/token",
        |tid_str, tid| async move {
            if query.len() > 100 {
                return Err(HttpError::bad_request("Invalid token"));
            }
            let row = tx(&state, tid, move |conn| {
                Box::pin(async move {
                    repo::public_by_view_token(conn, &tid_str, &query)
                        .await
                        .map_err(ApiErr::from)
                })
            })
            .await?;
            row.map(|r| dto::public_token_dto(&r))
                .ok_or_else(|| HttpError::not_found("Order not found"))
        },
    )
    .await
}

// ── Remaining fulfillment / others-info ─────────────────────────────

pub async fn remaining_fulfillment(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    run(
        &ctx,
        "/api/orders/remaining-fulfillment",
        |tid_str, tid| async move {
            let row = tx(&state, tid, move |conn| {
                Box::pin(async move {
                    repo::remaining_fulfillment(conn, &tid_str, &id)
                        .await
                        .map_err(ApiErr::from)
                })
            })
            .await?;
            let Some(row) = row.filter(|r| r["trashedAt"].is_null()) else {
                return Err(HttpError::not_found("Order not found"));
            };
            let mut dispatched: HashMap<String, i64> = HashMap::new();
            for d in row["dispatches"].as_array().cloned().unwrap_or_default() {
                if d["status"].as_str() == Some("CANCELLED") {
                    continue;
                }
                for m in d["productMapping"].as_array().cloned().unwrap_or_default() {
                    let key = m["productVariantId"].as_str().unwrap_or("");
                    if key.is_empty() {
                        continue;
                    }
                    *dispatched.entry(key.to_string()).or_default() +=
                        m["quantity"].as_i64().unwrap_or(0);
                }
            }
            let out: Vec<Value> = row["items"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .iter()
                .filter(|item| item["isManual"] != json!(true))
                .map(|item| {
                    let keys = [item["variantId"].as_str(), item["productId"].as_str()];
                    let total: i64 = keys
                        .iter()
                        .flatten()
                        .map(|k| dispatched.get(*k).copied().unwrap_or(0))
                        .sum();
                    let ordered = item["quantity"].as_i64().unwrap_or(0);
                    json!({
                        "orderItemId": item["id"],
                        "productId": item["productId"],
                        "variantId": item["variantId"],
                        "ordered": ordered,
                        "dispatched": total,
                        "remaining": (ordered - total).max(0),
                    })
                })
                .collect();
            Ok(json!(out))
        },
    )
    .await
}

pub async fn others_info(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    run(&ctx, "/api/orders/others-info", |tid_str, tid| async move {
        let row = tx(&state, tid, move |conn| {
            Box::pin(async move {
                repo::others_info(conn, &tid_str, &id)
                    .await
                    .map_err(ApiErr::from)
            })
        })
        .await?;
        row.ok_or_else(|| HttpError::not_found("Order not found"))
    })
    .await
}

// ── Cancel / verify / proof ─────────────────────────────────────────

pub async fn cancel_by_customer(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let token = body["token"].as_str().unwrap_or("").to_string();
    run(
        &ctx,
        "/api/orders/cancel",
        |tid_str, tid| async move {
            if token.is_empty() {
                return Err(HttpError::forbidden("View token is required"));
            }
            tx(&state, tid, move |conn| {
                Box::pin(async move {
                    let guard = repo::order_guard(conn, &tid_str, &id)
                        .await
                        .map_err(ApiErr::from)?;
                    let Some((status_name, trashed, view_token)) = guard else {
                        return Err(ApiErr(HttpError::not_found("Order not found")));
                    };
                    if trashed || view_token.as_deref() != Some(token.as_str()) {
                        return Err(ApiErr(HttpError::not_found("Order not found")));
                    }
                    let status_name = status_name.unwrap_or_default();
                    let cancelled = repo::status_by_name(conn, &tid_str, "Cancelled")
                        .await
                        .map_err(ApiErr::from)?
                        .ok_or_else(|| {
                            ApiErr(HttpError::bad_request(
                                "Cancelled status not configured",
                            ))
                        })?;
                    if !can_transition(&status_name, "Cancelled") {
                        return Err(ApiErr(HttpError::bad_request(format!(
                            "Order in \"{status_name}\" status cannot be cancelled"
                        ))));
                    }
                    let outstanding =
                        repo::outstanding_balance(conn, &tid_str, &id)
                            .await
                            .map_err(ApiErr::from)?;
                    let outstanding_d: rust_decimal::Decimal =
                        outstanding.parse().unwrap_or_default();
                    if outstanding_d > rust_decimal::Decimal::ZERO {
                        return Err(ApiErr(HttpError::bad_request(format!(
                            "This order has an outstanding paid balance of {outstanding}. Record a refund first (the refund flow can cancel atomically via its cancel option), then cancel."
                        ))));
                    }
                    let entry = json!({
                        "status": "Cancelled", "timestamp": now_iso(),
                        "note": "Cancelled by customer",
                    });
                    repo::apply_status_bulk(
                        conn,
                        &tid_str,
                        std::slice::from_ref(&id),
                        &cancelled.0,
                        &entry,
                    )
                    .await
                    .map_err(ApiErr::from)?;
                    repo::release_reservations(conn, &tid_str, &id)
                        .await
                        .map_err(ApiErr::from)?;
                    repo::order_by_id(conn, &tid_str, &id)
                        .await
                        .map_err(ApiErr::from)?
                        .ok_or_else(|| ApiErr(HttpError::not_found("Order not found")))
                })
            })
            .await
        },
    )
    .await
}

pub async fn verify_payment(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let verified = body["verified"].as_bool().unwrap_or(false);
    let note = body["note"].as_str().map(str::to_string);
    let performed_by = actor_user(&actor);
    run(
        &ctx,
        "/api/orders/verify-payment",
        |tid_str, tid| async move {
            let row = tx(&state, tid, move |conn| {
                Box::pin(async move {
                    repo::verify_payment(
                        conn,
                        &tid_str,
                        &id,
                        verified,
                        note.as_deref(),
                        &performed_by,
                    )
                    .await
                    .map_err(ApiErr::from)
                })
            })
            .await?;
            row.ok_or_else(|| HttpError::not_found("Order not found"))
        },
    )
    .await
}

pub async fn submit_payment_proof(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let token = body["token"].as_str().unwrap_or("").to_string();
    let customer_profile_id = user.and_then(|Extension(u)| u.customer_profile_id);
    run(
        &ctx,
        "/api/orders/submit-payment-proof",
        |tid_str, tid| async move {
            tx(&state, tid, move |conn| {
                Box::pin(async move {
                    let guard = repo::order_guard(conn, &tid_str, &id)
                        .await
                        .map_err(ApiErr::from)?;
                    let Some((_, trashed, view_token)) = guard else {
                        return Err(ApiErr(HttpError::not_found("Order not found")));
                    };
                    let owner = repo::order_customer_id(conn, &tid_str, &id)
                        .await
                        .map_err(ApiErr::from)?
                        .flatten();
                    let owns = customer_profile_id.is_some()
                        && owner.is_some()
                        && owner == customer_profile_id;
                    if trashed || (!owns && view_token.as_deref() != Some(token.as_str())) {
                        return Err(ApiErr(HttpError::not_found("Order not found")));
                    }
                    let mut proof = body.clone();
                    if let Some(obj) = proof.as_object_mut() {
                        obj.remove("token");
                    }
                    repo::submit_payment_proof(conn, &tid_str, &id, &proof)
                        .await
                        .map_err(ApiErr::from)?
                        .ok_or_else(|| ApiErr(HttpError::not_found("Order not found")))
                })
            })
            .await
        },
    )
    .await
}
