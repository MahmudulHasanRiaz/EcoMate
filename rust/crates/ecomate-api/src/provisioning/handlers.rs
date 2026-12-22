//! Thin provisioning handlers (Node tenant-data.service.ts).
//! PlatformServiceTokenGuard on every route; export legs SQL-real.
//! provision/rollback/purge/owner-password-reset (bootstrap seeding,
//! storage+queue purge, OTP mail seam) honest 501 after guard.
use super::dto::*;
use super::repo;
use axum::Json;
use axum::extract::{ConnectInfo, State};
use axum::http::HeaderMap;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use ecomate_domain::tenancy::is_private_ip;
use serde_json::{Map, Value, json};
use std::net::SocketAddr;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct ProvisioningState {
    pub db: Arc<DbPool>,
}

fn secret_matches(provided: &str, expected: &str) -> bool {
    let (a, b) = (provided.as_bytes(), expected.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Node PlatformServiceTokenGuard, fail-closed.
fn assert_platform_token(headers: &HeaderMap, peer: SocketAddr) -> Result<(), ApiError> {
    let expected = std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default();
    let forwarded = headers.keys().any(|k| {
        let k = k.as_str();
        k.starts_with("x-forwarded-") || k == "forwarded"
    });
    let provided = headers
        .get("x-platform-service-token")
        .and_then(|v| v.to_str().ok());
    let ok = !expected.is_empty()
        && !forwarded
        && provided.is_some_and(|p| secret_matches(p, &expected))
        && is_private_ip(&peer.ip().to_string());
    if ok {
        Ok(())
    } else {
        Err(ApiError::unauthorized("Invalid platform service token"))
    }
}

fn validate_tenant(tenant_id: &Option<String>, slug: &Option<String>) -> Result<Uuid, ApiError> {
    let t = tenant_id
        .as_deref()
        .and_then(|v| v.parse::<Uuid>().ok())
        .ok_or_else(|| ApiError::bad("tenantId must be a UUID"))?;
    if !slug.as_deref().is_some_and(valid_slug) {
        return Err(ApiError::bad(
            "slug must match /^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])$/ regular expression",
        ));
    }
    Ok(t)
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}

pub async fn export_data(
    State(s): State<ProvisioningState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(dto): Json<TenantDataBody>,
) -> HandlerResult {
    assert_platform_token(&headers, peer)?;
    let t = validate_tenant(&dto.tenant_id, &dto.slug)?;
    let max_rows: i64 = std::env::var("TENANT_EXPORT_MAX_ROWS")
        .ok()
        .and_then(|v| v.parse().ok())
        .filter(|n| *n > 0)
        .unwrap_or(250_000);
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let order = repo::table_order(conn).await?;
            let mut tables = Map::new();
            for table in &order {
                let sql = format!(
                    "SELECT row_to_json(x) AS j FROM {} x WHERE tenant_id=$1::uuid LIMIT $2",
                    repo::quote_ident(table)
                );
                let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(max_rows + 1)
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                if rows.len() as i64 > max_rows {
                    return Err(ApiError::conflict(format!(
                        "Export aborted: {table} exceeds {max_rows} rows for this tenant"
                    )));
                }
                tables.insert(
                    table.clone(),
                    Value::Array(rows.into_iter().map(|x| x.0).collect()),
                );
            }
            Ok::<_, ApiError>(json!({
                "version": 1,
                "tenantId": t.to_string(),
                "exportedAt": time::OffsetDateTime::now_utc()
                    .format(&time::format_description::well_known::Rfc3339)
                    .unwrap_or_default(),
                "tableOrder": order,
                "tables": Value::Object(tables),
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn export_manifest(
    State(s): State<ProvisioningState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(dto): Json<TenantDataBody>,
) -> HandlerResult {
    assert_platform_token(&headers, peer)?;
    let t = validate_tenant(&dto.tenant_id, &dto.slug)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let order = repo::table_order(conn).await?;
            let mut counts = Map::new();
            let mut total: i64 = 0;
            for table in &order {
                let sql = format!(
                    "SELECT count(*)::int FROM {} WHERE tenant_id=$1::uuid",
                    repo::quote_ident(table)
                );
                let (n,): (i64,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                total += n;
                counts.insert(table.clone(), json!(n));
            }
            Ok::<_, ApiError>(json!({
                "tableOrder": order,
                "counts": Value::Object(counts),
                "totalRows": total,
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn export_chunk(
    State(s): State<ProvisioningState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(dto): Json<ExportChunkBody>,
) -> HandlerResult {
    assert_platform_token(&headers, peer)?;
    let t = validate_tenant(&dto.tenant_id, &dto.slug)?;
    let table = dto.table.clone().unwrap_or_default();
    if !valid_table(&table) {
        return Err(ApiError::bad(
            "table must match /^[A-Za-z][A-Za-z0-9_]*$/ regular expression",
        ));
    }
    let cursor = dto.cursor.clone().unwrap_or_else(|| "(0,0)".to_string());
    if !valid_cursor(&cursor) {
        return Err(ApiError::bad(
            "cursor must match /^\\(\\d+,\\d+\\)$/ regular expression",
        ));
    }
    let size = dto.limit.filter(|n| *n > 0).map_or(1000, |n| n.min(5000));
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let order = repo::table_order(conn).await?;
            if !order.iter().any(|x| x == &table) {
                return Err(ApiError::bad(format!(
                    "Table is not tenant-scoped: {table}"
                )));
            }
            let sql = format!(
                r#"SELECT row_to_json(x) AS j, x.ctid::text AS ctid FROM {} x
                   WHERE tenant_id=$1::uuid AND x.ctid > $2::tid
                   ORDER BY x.ctid LIMIT $3"#,
                repo::quote_ident(&table)
            );
            let rows: Vec<(Value, String)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&cursor)
                .bind(size)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let done = (rows.len() as i64) < size;
            let next_cursor = if done {
                Value::Null
            } else {
                json!(rows.last().map(|x| x.1.clone()).unwrap_or_default())
            };
            Ok::<_, ApiError>(json!({
                "table": table,
                "rows": rows.into_iter().map(|x| x.0).collect::<Vec<_>>(),
                "nextCursor": next_cursor,
                "done": done,
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

macro_rules! guarded_501 {
    ($name:ident, $msg:literal) => {
        pub async fn $name(
            headers: HeaderMap,
            ConnectInfo(peer): ConnectInfo<SocketAddr>,
            Json(dto): Json<TenantDataBody>,
        ) -> HandlerResult {
            assert_platform_token(&headers, peer)?;
            validate_tenant(&dto.tenant_id, &dto.slug)?;
            Err(ApiError::not_implemented($msg))
        }
    };
}
guarded_501!(
    provision,
    "not yet ported (wave 11 provisioning: provision bootstrap seeding + owner creation)"
);
guarded_501!(
    rollback,
    "not yet ported (wave 11 provisioning: rollback business-data refusal + delete)"
);
guarded_501!(
    purge,
    "not yet ported (wave 11 provisioning: purge storage media + queue removal + hard delete)"
);
guarded_501!(
    owner_password_reset,
    "not yet ported (wave 11 provisioning: owner password-reset OTP mail seam)"
);
