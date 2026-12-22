//! COD-mismatch SQL (Node cod-mismatch-drizzle.repository.ts
//! listForOrder + resolve; recompute is not a route).
//! Money ::text exact; timestamps wall-clock UTC ms-Z.
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "cod_mismatch query failed");
    ApiError(HttpError::internal())
}

pub(super) const ALERT_JSON: &str = r#"jsonb_build_object(
 'tenantId',a.tenant_id,'id',a.id,'orderId',a."orderId",
 'courier',a.courier,'consignmentId',a."consignmentId",
 'courierAmount',a."courierAmount"::text,
 'systemDue',a."systemDue"::text,'status',a.status,
 'resolvedBy',a."resolvedBy",
 'resolvedAt',CASE WHEN a."resolvedAt" IS NULL THEN NULL
   ELSE to_char(a."resolvedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
 'createdAt',to_char(a."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'updatedAt',to_char(a."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

pub(super) async fn list_for_order(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {ALERT_JSON} AS j FROM "CodMismatchAlert" a
           WHERE a.tenant_id=$1::uuid AND a."orderId"=$2
           ORDER BY a."createdAt" DESC, a.id ASC"#
    );
    let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(order_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}
