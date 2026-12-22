//! Thin refund handlers (Node refunds.service.ts +
//! refund-permission.guard.ts). findAll/findOne/updateStatus are
//! full SQL legs; create runs DTO + permission guard + every
//! read-only create guard, then honest 501 for the money cascade
//! (refund+negative ledger+journal+timeline+cancel/stock legs).
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct RefundsState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}

/// RefundPermissionGuard: admin/superadmin always; employee iff
/// payments.staffRefundsAllowed (default ON, value 'true');
/// anyone else / no user refused. Runs before DTO validation in
/// Nest (guards before pipes), so callers invoke it first.
async fn refund_guard(
    s: &RefundsState,
    t: Uuid,
    user: &Option<Extension<AuthUser>>,
) -> Result<String, ApiError> {
    let u = user
        .as_ref()
        .map(|Extension(u)| u)
        .ok_or_else(|| ApiError::forbidden("Sign in to record a refund."))?;
    let (role, user_id) = (u.role.as_str().to_string(), u.user_id.clone());
    match role.as_str() {
        "superadmin" | "admin" => Ok(user_id),
        "employee" => {
            let allowed = with_tenant(&s.db, t, ro(), |conn| {
                Box::pin(async move {
                    let r: Option<(String,)> = sqlx::query_as(
                        r#"SELECT ss.value FROM "SystemSetting" ss
                           WHERE ss.tenant_id=$1::uuid
                             AND ss.key='payments.staffRefundsAllowed'
                           LIMIT 1"#,
                    )
                    .bind(t)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    Ok::<_, ApiError>(match r {
                        None => true,
                        Some((v,)) => v == "true",
                    })
                })
            })
            .await?;
            if allowed {
                Ok(user_id)
            } else {
                Err(ApiError::forbidden(
                    "Refunds are restricted to administrators — ask an admin to record this refund. The order can still be cancelled without a refund record.",
                ))
            }
        }
        _ => Err(ApiError::forbidden("Insufficient permissions")),
    }
}

#[derive(Debug, Default, Deserialize)]
pub struct ListQuery {
    pub page: Option<String>,
    #[serde(rename = "perPage")]
    pub per_page: Option<String>,
    pub status: Option<String>,
    #[serde(rename = "orderId")]
    pub order_id: Option<String>,
}

pub async fn find_all(
    State(s): State<RefundsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // parseInt; NaN falsy -> defaults; page=max(1,page||1),
    // perPage=max(1,min(100,perPage||10)).
    let page = parse_int_js(q.page.as_deref(), 1)
        .filter(|p| *p != 0)
        .unwrap_or(1)
        .max(1);
    let per_page = parse_int_js(q.per_page.as_deref(), 10)
        .filter(|p| *p != 0)
        .unwrap_or(10)
        .clamp(1, 100);
    let (status, order_id) = (q.status.clone(), q.order_id.clone());
    let (data, total) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::list(
                conn,
                t,
                status.as_deref(),
                order_id.as_deref(),
                per_page,
                (page - 1) * per_page,
            )
            .await
        })
    })
    .await?;
    Ok(Json(json!({
        "data": data,
        "meta": {"total": total, "page": page, "perPage": per_page,
                 "totalPages": (total as f64 / per_page as f64).ceil() as i64}
    })))
}

pub async fn find_one(
    State(s): State<RefundsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::one(conn, t, &p1).await })
    })
    .await?;
    row.map(Json)
        .ok_or_else(|| ApiError::not_found("Refund not found"))
}

pub async fn create(
    State(s): State<RefundsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let _actor = refund_guard(&s, t, &user).await?;
    let dto = validate_create(&body)?;
    // Read-only twin of resolveCreateGuards (same order/messages).
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let order: Option<(String,)> = sqlx::query_as(
                r#"SELECT o.kind::text FROM "Order" o
                   WHERE o.tenant_id=$1::uuid AND o.id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&dto.order_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let kind = order
                .map(|r| r.0)
                .ok_or_else(|| ApiError::not_found("Order not found"))?;
            if kind != "SALE" {
                return Err(ApiError::bad(format!(
                    "Refunds can only be issued against a sale order. This order is a {kind} transaction — reverse it through its own return/exchange flow."
                )));
            }
            if dto.method.trim().is_empty() {
                return Err(ApiError::bad(
                    "Refund method is required — where the money went back (e.g. bkash, cash).",
                ));
            }
            if dto.reason.trim().is_empty() {
                return Err(ApiError::bad(
                    "Refund reason is required — it is recorded on the ledger row.",
                ));
            }
            if let Some(target) = &dto.target_status_id
                && !dto.cancel_too && !target.is_empty() {
                    let st: Option<(String,)> = sqlx::query_as(
                        r#"SELECT os.name FROM "OrderStatus" os
                           WHERE os.tenant_id=$1::uuid AND os.id=$2 LIMIT 1"#,
                    )
                    .bind(t)
                    .bind(target)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    // 'Cancelled' target is Node's pinned two-tx leg;
                    // it falls into the same 501 below, not a 400.
                    if st.is_none() {
                        return Err(ApiError::bad("Invalid target status"));
                    }
                }
            let gateway_code = dto
                .gateway_code
                .clone()
                .filter(|g| !g.is_empty())
                .unwrap_or_else(|| dto.method.clone());
            if gateway_code.trim().is_empty() {
                return Err(ApiError::bad("Payment gateway is required"));
            }
            let gw: Option<(Option<String>,)> = sqlx::query_as(
                r#"SELECT pg."accountId" FROM "PaymentGateway" pg
                   WHERE pg.tenant_id=$1::uuid AND pg.code=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&gateway_code)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if gw.is_none() {
                return Err(ApiError::bad(format!(
                    "Unknown payment gateway \"{gateway_code}\". Configure it in Settings → Payment Gateways."
                )));
            }
            if let Some(account_id) = &dto.account_id
                && !account_id.is_empty() {
                    let acc: Option<(String, String, bool, bool)> = sqlx::query_as(
                        r#"SELECT a.name, a.type::text, a."isGroup", a."isActive"
                           FROM "Account" a
                           WHERE a.tenant_id=$1::uuid AND a.id=$2 LIMIT 1"#,
                    )
                    .bind(t)
                    .bind(account_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    let (name, ty, is_group, is_active) = acc.ok_or_else(|| {
                        ApiError::not_found(format!("Account {account_id} not found"))
                    })?;
                    if ty != "asset" || is_group || !is_active {
                        return Err(ApiError::bad(format!(
                            "Account \"{name}\" is not an active, non-group Asset account (Cash/Bank)"
                        )));
                    }
                }
            let paid: (String,) = sqlx::query_as(
                r#"SELECT COALESCE(SUM(p.amount),0)::text FROM "Payment" p
                   WHERE p.tenant_id=$1::uuid AND p."orderId"=$2
                     AND p.status::text='PAID'"#,
            )
            .bind(t)
            .bind(&dto.order_id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let paid_n: f64 = paid.0.parse().unwrap_or(0.0);
            if paid_n <= 0.0 {
                return Err(ApiError::bad(
                    "This order has no completed payment, so there is nothing to refund.",
                ));
            }
            let legacy: (String,) = sqlx::query_as(
                r#"SELECT COALESCE(SUM(r.amount),0)::text FROM "Refund" r
                   WHERE r.tenant_id=$1::uuid AND r."orderId"=$2
                     AND r.status IN ('approved','completed')
                     AND r.method IS NULL"#,
            )
            .bind(t)
            .bind(&dto.order_id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let outstanding = paid_n - legacy.0.parse::<f64>().unwrap_or(0.0);
            if dto.amount > outstanding {
                return Err(ApiError::bad(format!(
                    "Refund amount ({}) exceeds the amount actually paid less prior refunds (outstanding refundable: {})",
                    js_num(dto.amount),
                    js_num(outstanding)
                )));
            }
            if dto.cancel_too && dto.amount < outstanding {
                return Err(ApiError::bad(format!(
                    "Refund with cancel requires a FULL refund: {} would still be outstanding after this partial refund of {}. Refund the full outstanding balance to cancel atomically.",
                    js_num(outstanding - dto.amount),
                    js_num(dto.amount)
                )));
            }
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Err(ApiError::not_implemented(
        "not yet ported (refunds create money cascade: refund + negative payment ledger + journal + timeline + source allocations + cancel/target-status/stock/dispatch legs)",
    ))
}

pub async fn update_status(
    State(s): State<RefundsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(p1): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let processed_by = refund_guard(&s, t, &user).await?;
    let (status, notes) = validate_status(&body)?;
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            // FOR UPDATE row lock, Node transitionRefund order:
            // not-found -> completed dispatch guard -> transition.
            let cur: Option<(String, String, Option<String>)> = sqlx::query_as(
                r#"SELECT r."orderId", r.status, r.notes FROM "Refund" r
                   WHERE r.tenant_id=$1::uuid AND r.id=$2 FOR UPDATE"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (order_id, from, old_notes) =
                cur.ok_or_else(|| ApiError::not_found("Refund not found"))?;
            if status == "completed" {
                let dispatch: Option<(String,)> = sqlx::query_as(
                    r#"SELECT d.status::text FROM "Dispatch" d
                       WHERE d.tenant_id=$1::uuid AND d."orderId"=$2
                         AND d.status::text <> 'CANCELLED' LIMIT 1"#,
                )
                .bind(t)
                .bind(&order_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if let Some((ds,)) = dispatch {
                    return Err(ApiError::bad(format!(
                        "Cannot process refund while order has active dispatch ({ds}). Please cancel the dispatch first."
                    )));
                }
            }
            let allowed: &[&str] = match from.as_str() {
                "pending" => &["approved", "rejected"],
                "approved" => &["completed", "rejected"],
                _ => &[],
            };
            if !allowed.contains(&status.as_str()) {
                return Err(ApiError::bad(format!(
                    "Cannot transition from \"{from}\" to \"{status}\". Allowed: {}",
                    if allowed.is_empty() {
                        "none".to_string()
                    } else {
                        allowed.join(", ")
                    }
                )));
            }
            sqlx::query(
                r#"UPDATE "Refund" AS r SET status=$3,
                     "processedBy"=$4,
                     "processedAt"=(now() AT TIME ZONE 'UTC'),
                     notes=$5, "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE r.tenant_id=$1::uuid AND r.id=$2 AND r.status=$6"#,
            )
            .bind(t)
            .bind(&p1)
            .bind(&status)
            .bind(&processed_by)
            .bind(notes.clone().or(old_notes))
            .bind(&from)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if status == "completed" {
                let total: Option<(String,)> = sqlx::query_as(
                    r#"SELECT o.total::text FROM "Order" o
                       WHERE o.tenant_id=$1::uuid AND o.id=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(&order_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let sum: (String,) = sqlx::query_as(
                    r#"SELECT COALESCE(SUM(r.amount),0)::text FROM "Refund" r
                       WHERE r.tenant_id=$1::uuid AND r."orderId"=$2
                         AND r.status='completed'"#,
                )
                .bind(t)
                .bind(&order_id)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let refunded: f64 = sum.0.parse().unwrap_or(0.0);
                let order_total: f64 = total
                    .map(|r| r.0.parse().unwrap_or(0.0))
                    .unwrap_or(0.0);
                // Node round2 on the completed sum (Prisma leg).
                let refunded = (refunded * 100.0).round() / 100.0;
                sqlx::query(
                    r#"UPDATE "Order" AS o SET "paymentStatus"=$3,
                         "updatedAt"=(now() AT TIME ZONE 'UTC')
                       WHERE o.tenant_id=$1::uuid AND o.id=$2"#,
                )
                .bind(t)
                .bind(&order_id)
                .bind(if refunded >= order_total {
                    "REFUNDED"
                } else {
                    "PARTIAL_REFUNDED"
                })
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            }
            // Analytics invalidation + WS publish are Node side
            // legs with no state here (named gap, SWEEP5-A.md).
            repo::one_with_order_id(conn, t, &p1)
                .await?
                .ok_or_else(|| ApiError::not_found("Refund not found"))
        })
    })
    .await?;
    Ok(Json(row))
}
