//! Refund SQL (Node refunds-drizzle.repository.ts reads +
//! transitionRefund/rejectPendingRefund; create money cascade
//! is the honest-501 leg in handlers). amount ::text (Decimal
//! JSON string in Node).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "refunds query failed");
    ApiError(HttpError::internal())
}

/// mapRefund shape; list/findOne order has only displayId
/// (REFUND_COLUMNS), writes add order.id (rel read).
pub(super) const REFUND_JSON: &str = r#"jsonb_build_object(
 'tenantId',r.tenant_id::text,'id',r.id,'orderId',r."orderId",
 'amount',r.amount::text,'reason',r.reason,'status',r.status,
 'processedBy',r."processedBy",
 'processedAt',CASE WHEN r."processedAt" IS NULL THEN NULL ELSE
   to_char(r."processedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
 'notes',r.notes,'method',r.method,
 'exchangeOrderId',r."exchangeOrderId",
 'sourcePaymentId',r."sourcePaymentId",
 'createdAt',to_char(r."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'updatedAt',to_char(r."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'order',CASE WHEN o."displayId" IS NULL THEN NULL ELSE
   jsonb_build_object('displayId',o."displayId") END,
 'processor',CASE WHEN u.id IS NULL THEN NULL ELSE
   jsonb_build_object('id',u.id,'firstName',u."firstName",
                      'lastName',u."lastName") END)"#;

pub(super) const REFUND_FROM: &str = r#"FROM "Refund" r
  LEFT JOIN "Order" o ON o.id=r."orderId" AND o.tenant_id=$1::uuid
  LEFT JOIN "User" u ON u.id=r."processedBy" AND u.tenant_id=$1::uuid"#;

pub(super) async fn list(
    conn: &mut PgConnection,
    t: Uuid,
    status: Option<&str>,
    order_id: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<Value>, i64), ApiError> {
    let status = status.filter(|s| !s.is_empty());
    let order_id = order_id.filter(|s| !s.is_empty());
    let sql = format!(
        r#"SELECT {REFUND_JSON} AS j {REFUND_FROM}
           WHERE r.tenant_id=$1::uuid
             AND ($2::text IS NULL OR r.status=$2)
             AND ($3::text IS NULL OR r."orderId"=$3)
           ORDER BY r."createdAt" DESC, r.id ASC LIMIT $4 OFFSET $5"#
    );
    let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(status)
        .bind(order_id)
        .bind(limit)
        .bind(offset)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    let count: (i64,) = sqlx::query_as(
        r#"SELECT count(*)::bigint FROM "Refund" r
           WHERE r.tenant_id=$1::uuid
             AND ($2::text IS NULL OR r.status=$2)
             AND ($3::text IS NULL OR r."orderId"=$3)"#,
    )
    .bind(t)
    .bind(status)
    .bind(order_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok((rows.into_iter().map(|r| r.0).collect(), count.0))
}

pub(super) async fn one(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {REFUND_JSON} AS j {REFUND_FROM}
           WHERE r.tenant_id=$1::uuid AND r.id=$2 LIMIT 1"#
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}

/// Write-path shape: same as REFUND_JSON but order includes id.
pub(super) async fn one_with_order_id(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let mut v = match one(conn, t, id).await? {
        Some(v) => v,
        None => return Ok(None),
    };
    let order_id = v
        .get("orderId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if let Some(obj) = v.as_object_mut()
        && let Some(order) = obj.get_mut("order").and_then(Value::as_object_mut)
    {
        // Node rel shape order: {id, displayId}.
        let display = order.get("displayId").cloned().unwrap_or(Value::Null);
        *order = serde_json::Map::new();
        order.insert("id".into(), json!(order_id));
        order.insert("displayId".into(), display);
    }
    Ok(Some(v))
}
