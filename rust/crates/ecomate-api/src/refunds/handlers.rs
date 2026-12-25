//! Thin refund handlers (Node refunds.service.ts +
//! refund-permission.guard.ts). create money cascade lives in
//! create.rs (refund slices + negative ledger + timeline +
//! cancel/target-status/stock/dispatch legs).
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
    /// Courier credential cipher seam (cancelToo API push).
    pub cipher: Option<Arc<dyn crate::stores::CredentialCipher>>,
    /// Courier provider client seam; None = honest 501 on the
    /// API-cancel leg only, before any write.
    pub provider: Option<Arc<ecomate_integrations::outbound::provider::ProviderHttp>>,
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
    let recorded_by = refund_guard(&s, t, &user).await?;
    let dto = validate_create(&body)?;
    let amount_text = body
        .get("amount")
        .map(|v| v.to_string())
        .unwrap_or_else(|| dto.amount.to_string());
    let actor_email = user
        .as_ref()
        .map(|Extension(u)| u.email.clone())
        .filter(|e| !e.is_empty());
    // cancelToo: read-only prechecks + dispatch prepare BEFORE the
    // write tx (Node order), then API courier cancel pushes
    // (external, irreversible — failure = 503, nothing written),
    // then the write tx re-checks every guard under lock.
    let dto = Arc::new(dto);
    let amount_text = Arc::new(amount_text);
    let mut plan = if dto.cancel_too {
        let dto_c = dto.clone();
        let amount_c = amount_text.clone();
        Some(
            with_tenant(&s.db, t, ro(), |conn| {
                Box::pin(async move {
                    super::create::prepare_cancel_too(conn, t, &dto_c, &amount_c).await
                })
            })
            .await?,
        )
    } else {
        None
    };
    if let Some(outcomes) = plan.as_mut() {
        for outcome in outcomes.iter_mut().filter(|o| o.api) {
            let label = super::create::courier_label(&outcome.courier).to_string();
            let reference = outcome.reference.clone().unwrap_or_default();
            let courier_state = crate::courier::CourierState {
                db: Arc::clone(&s.db),
                cipher: s.cipher.clone(),
                provider: s.provider.clone(),
            };
            let reason = format!("Order cancelled by {recorded_by}");
            match crate::courier::cancel_dispatch(
                &courier_state,
                t,
                &outcome.courier,
                &reference,
                &reason,
            )
            .await
            {
                Ok(response) => outcome.response = Some(response),
                Err(e) if e.0.status == 501 => return Err(ApiError(e.0)),
                Err(e) => {
                    let msg =
                        e.0.message
                            .as_str()
                            .unwrap_or("courier cancel failed")
                            .to_string();
                    return Err(ApiError(HttpError::new(
                        503,
                        format!(
                            "{label} could not cancel the booking ({msg}). The order and its dispatch were left unchanged."
                        ),
                    )));
                }
            }
        }
    }
    let plan = plan.map(Arc::new);
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            super::create::create_refund(
                conn,
                t,
                &dto,
                &amount_text,
                &recorded_by,
                actor_email.as_deref(),
                plan.as_deref().map(|v| v.as_slice()),
            )
            .await
        })
    })
    .await?;
    Ok(Json(row))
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
