//! Thin cod-mismatch handlers (Node cod-mismatch.service.ts).
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct CodMismatchState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}

pub async fn list(
    State(s): State<CodMismatchState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows = with_tenant(
        &s.db,
        t,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..Default::default()
        },
        |conn| Box::pin(async move { repo::list_for_order(conn, t, &id).await }),
    )
    .await?;
    Ok(Json(Value::Array(rows)))
}

/// Node resolve: alert must belong to the order (404), then
/// status=resolved + resolvedBy/At, Order.timeline append +
/// updatedAt bump, one tx. Missing order rolls back (Node P2025
/// raw -> 500 here via internal()).
pub async fn resolve(
    State(s): State<CodMismatchState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path((order_id, alert_id)): Path<(String, String)>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let user_id = user.map(|Extension(u)| u.user_id).unwrap_or_default();
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let existing: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "CodMismatchAlert"
                   WHERE tenant_id=$1::uuid AND id=$2 AND "orderId"=$3 LIMIT 1"#,
            )
            .bind(t)
            .bind(&alert_id)
            .bind(&order_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if existing.is_none() {
                return Err(ApiError::not_found(format!(
                    "COD alert {alert_id} not found for order {order_id}"
                )));
            }
            let now = time::OffsetDateTime::now_utc()
                .format(&time::format_description::well_known::Rfc3339)
                .unwrap_or_else(|_| "1970-01-01T00:00:00Z".into());
            let sql = format!(
                r#"UPDATE "CodMismatchAlert" a SET status='resolved',
                     "resolvedBy"=$3,
                     "resolvedAt"=($4::timestamptz AT TIME ZONE 'UTC'),
                     "updatedAt"=($4::timestamptz AT TIME ZONE 'UTC')
                   WHERE a.tenant_id=$1::uuid AND a.id=$2
                   RETURNING {} AS j, a."consignmentId", a."orderId""#,
                repo::ALERT_JSON
            );
            let r: Option<(Value, String, String)> =
                sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(&alert_id)
                    .bind(&user_id)
                    .bind(&now)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
            let (alert, consignment_id, alert_order_id) =
                r.ok_or_else(|| ApiError(HttpError::internal()))?;
            let ord: Option<(Value,)> = sqlx::query_as(
                r#"SELECT timeline FROM "Order"
                   WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1 FOR UPDATE"#,
            )
            .bind(t)
            .bind(&alert_order_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let mut timeline = match ord {
                Some((Value::Array(a),)) => a,
                Some(_) => Vec::new(),
                None => return Err(ApiError(HttpError::internal())),
            };
            timeline.push(json!({
                "event": format!("COD mismatch resolved by {user_id} ({consignment_id})"),
                "at": now,
            }));
            let upd: Option<(String,)> = sqlx::query_as(
                r#"UPDATE "Order" SET timeline=$3::jsonb,
                     "updatedAt"=($4::timestamptz AT TIME ZONE 'UTC')
                   WHERE tenant_id=$1::uuid AND id=$2 RETURNING id"#,
            )
            .bind(t)
            .bind(&alert_order_id)
            .bind(Value::Array(timeline).to_string())
            .bind(&now)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if upd.is_none() {
                return Err(ApiError(HttpError::internal()));
            }
            Ok::<_, ApiError>(alert)
        })
    })
    .await?;
    Ok(Json(row))
}
