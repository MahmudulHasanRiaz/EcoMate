//! Stores SQL only. Tables/columns from Node stores module
//! (main 69d487c: STORE_SPEC, stores-drizzle.repository).
//! Credential secret columns NEVER selected into responses.
//! Column shapes verify against DDL at golden pass.

use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::ApiError;
use ecomate_core::error::HttpError;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "stores query failed");
    ApiError(HttpError::internal())
}

/// Node sanitizeStore: strip secrets, rename tenant_id -> tenantId.
pub(super) fn sanitize(mut v: Value) -> Value {
    if let Some(o) = v.as_object_mut() {
        o.remove("credentials");
        o.remove("credentialsEnc");
        if let Some(t) = o.remove("tenant_id") {
            o.insert("tenantId".into(), t);
        }
    }
    v
}

/// One tenant-scoped row by id (whitelisted table).
pub(super) async fn one(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    table: &str,
    id: Uuid,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        // Entity ids are TEXT in DDL: t.id = $2 with a Uuid bind
        // is text=uuid (no operator) -> 500. ::text works either way.
        r#"SELECT row_to_json(t) AS j FROM "{table}" t
           WHERE t.tenant_id = $1::uuid AND t.id::text = $2"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id.to_string())
        .fetch_optional(conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| sanitize(r.0)))
}

/// Paged tenant-scoped list; binds $2.. after tenant $1.
#[allow(clippy::too_many_arguments)]
pub(super) async fn page(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    table: &str,
    extra_where: &str,
    order: &str,
    page: i64,
    per_page: i64,
    binds: &[Option<String>],
) -> Result<(Vec<Value>, i64), ApiError> {
    let offset = (page - 1) * per_page;
    let sql = format!(
        r#"SELECT row_to_json(t) AS j, count(*) OVER () AS total
           FROM "{table}" t WHERE t.tenant_id = $1::uuid {extra_where}
           ORDER BY {order} LIMIT {per_page} OFFSET {offset}"#
    );
    let mut q =
        sqlx::query_as::<_, (Value, i64)>(sqlx::AssertSqlSafe(sql.as_str())).bind(tenant_id);
    for b in binds {
        q = q.bind(b.as_deref());
    }
    let rows = q.fetch_all(conn).await.map_err(db_err)?;
    let total = rows.first().map(|r| r.1).unwrap_or(0);
    Ok((rows.into_iter().map(|r| sanitize(r.0)).collect(), total))
}

/// Store row or Node 404.
pub(super) async fn require_store(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: Uuid,
) -> Result<Value, ApiError> {
    one(conn, tenant_id, "Store", id)
        .await?
        .ok_or_else(|| ApiError::not_found("Store not found"))
}

/// Node list/detail _count shape.
pub(super) fn with_counts(mut store: Value, cred: i64, health: i64) -> Value {
    if let Some(o) = store.as_object_mut() {
        o.insert(
            "_count".into(),
            json!({"credentials": cred, "healthChecks": health}),
        );
    }
    store
}
