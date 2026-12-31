//! Provisioning handlers (Node provisioning.controller.ts).
//! PlatformServiceTokenGuard on every route. Bootstrap/rollback
//! run in one tenant write tx; CMS template pages after commit;
//! purge deletes media, then queued jobs, then rows, then store
//! resolver cache; owner reset goes through central auth.
use super::bootstrap;
use super::central;
use super::dto::*;
use super::media;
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

/// Queue-purge seam (BullMQ lives in ecomate-worker; the bin
/// adapts JobProducer::remove_tenant_jobs).
#[async_trait::async_trait]
pub trait QueuePurger: Send + Sync {
    async fn remove_tenant_jobs(&self, tenant_id: &str) -> usize;
}

#[derive(Clone)]
pub struct ProvisioningState {
    pub db: Arc<DbPool>,
    /// Redis cache for extstore resolver invalidation; None =
    /// degraded (purge counts 0 invalidated, never faked).
    pub cache: Option<ecomate_cache::Cache>,
    /// Tenant registry for the owner-reset host lookup.
    pub registry: crate::tenant_middleware::TenantRegistry,
    pub queue_purger: Option<Arc<dyn QueuePurger>>,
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

fn rw() -> TxOptions {
    TxOptions::default()
}

pub async fn provision(
    State(s): State<ProvisioningState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(body): Json<Value>,
) -> HandlerResult {
    assert_platform_token(&headers, peer)?;
    let input = validate_provision(&body)?;
    let tenant_id: Uuid = input
        .tenant_id
        .parse()
        .map_err(|_| ApiError::bad("tenantId must be a UUID"))?;
    // Central-auth lookup before the tx; failure swallowed to
    // null exactly as Node. passwordHash never leaves the DTO.
    tracing::info!(slug = %input.slug, "tenant bootstrap started");
    let central_user_id = central::central_user_id_by_email(&input.owner_email)
        .await
        .unwrap_or(None);
    tracing::info!(
        slug = %input.slug,
        central_user_found = central_user_id.is_some(),
        "tenant bootstrap central lookup done"
    );
    let seeded = with_tenant(&s.db, tenant_id, rw(), |conn| {
        let input = input.clone();
        let central_user_id = central_user_id.clone();
        Box::pin(async move {
            bootstrap::bootstrap(conn, tenant_id, &input, central_user_id.as_deref()).await
        })
    })
    .await?;
    // CMS template pages last, after commit (Node). Per-page
    // failures warn and continue; the seed above is idempotent.
    let (existing_slugs, settings) = with_tenant(&s.db, tenant_id, ro(), |conn| {
        Box::pin(async move { bootstrap::cms_snapshot(conn, tenant_id).await })
    })
    .await?;
    let mut pages_created = 0;
    for page in bootstrap::template_pages() {
        if existing_slugs.iter().any(|slug| slug == page.slug) {
            continue;
        }
        let config = bootstrap::migrate_config(&page, &settings);
        let slug = page.slug;
        let inserted = with_tenant(&s.db, tenant_id, rw(), |conn| {
            let config = config.clone();
            Box::pin(async move {
                bootstrap::insert_template_page(conn, tenant_id, &page, &config).await
            })
        })
        .await;
        match inserted {
            Ok(()) => pages_created += 1,
            Err(error) => {
                tracing::warn!(
                    slug,
                    status = error.0.status,
                    "failed to create system page"
                );
            }
        }
    }
    tracing::info!(slug = %input.slug, pages_created, "tenant bootstrap done");
    let mut out = json!({
        "tenantId": input.tenant_id,
        "slug": input.slug,
        "pagesCreated": pages_created,
    });
    if let (Some(obj), Some(seeded)) = (out.as_object_mut(), seeded.as_object()) {
        for (key, value) in seeded {
            obj.insert(key.clone(), value.clone());
        }
    }
    Ok(Json(out))
}

pub async fn rollback(
    State(s): State<ProvisioningState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(dto): Json<TenantDataBody>,
) -> HandlerResult {
    assert_platform_token(&headers, peer)?;
    let tenant_id = validate_tenant(&dto.tenant_id, &dto.slug)?;
    let deleted = with_tenant(&s.db, tenant_id, rw(), |conn| {
        Box::pin(async move { bootstrap::rollback(conn, tenant_id).await })
    })
    .await?;
    Ok(Json(json!({
        "tenantId": tenant_id.to_string(),
        "slug": dto.slug.unwrap_or_default(),
        "deleted": deleted,
    })))
}

pub async fn purge(
    State(s): State<ProvisioningState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(dto): Json<TenantDataBody>,
) -> HandlerResult {
    assert_platform_token(&headers, peer)?;
    let tenant_id = validate_tenant(&dto.tenant_id, &dto.slug)?;
    // Media FIRST (enumeration reads Media rows the row purge
    // deletes); total failure aborts, per-file failures record.
    let (media_deleted, media_failed) = media::delete_tenant_media(&s.db, tenant_id).await?;
    let jobs_removed = match &s.queue_purger {
        Some(purger) => purger.remove_tenant_jobs(&tenant_id.to_string()).await,
        None => {
            tracing::warn!(
                tenant = %tenant_id,
                "queue purger seam not wired; queued jobs not removed"
            );
            0
        }
    };
    // External stores listed before the row purge deletes them;
    // a listing failure warns and continues (Node).
    let store_rows: Vec<(String, String, Option<String>)> =
        match with_tenant(&s.db, tenant_id, ro(), |conn| {
            Box::pin(async move {
                sqlx::query_as::<_, (String, String, Option<String>)>(
                    r#"SELECT id, kind, "domainNormalised" FROM "Store"
                       WHERE tenant_id = $1"#,
                )
                .bind(tenant_id)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)
            })
        })
        .await
        {
            Ok(rows) => rows,
            Err(error) => {
                tracing::warn!(
                    tenant = %tenant_id,
                    status = error.0.status,
                    "store listing failed during purge; continuing"
                );
                Vec::new()
            }
        };
    // Row purge children-before-parents in one write tx (Node
    // deletes autocommit per table; one tx is atomic — a failure
    // rolls the whole row purge back for the retry sweep).
    let (tables, deleted_rows) = with_tenant(&s.db, tenant_id, rw(), |conn| {
        Box::pin(async move {
            let order = repo::table_order(conn).await?;
            let mut tables = Map::new();
            let mut total: i64 = 0;
            for table in order.iter().rev() {
                let sql = format!(
                    "DELETE FROM {} WHERE tenant_id = $1",
                    repo::quote_ident(table)
                );
                let result = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(tenant_id)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                let count = result.rows_affected() as i64;
                total += count;
                tables.insert(table.clone(), json!(count));
            }
            Ok::<_, ApiError>((Value::Object(tables), total))
        })
    })
    .await?;
    // Resolver cache invalidation, best-effort per store.
    let mut cache_invalidated = 0;
    match &s.cache {
        Some(cache) => {
            for (store_id, kind, domain) in &store_rows {
                let mut keys = vec![format!("extstore:{store_id}")];
                if matches!(kind.as_str(), "WOOCOMMERCE" | "SHOPIFY" | "CUSTOM")
                    && let Some(domain) = domain.as_deref().map(str::trim).filter(|d| !d.is_empty())
                {
                    keys.push(format!("extstore:domain:{kind}:{}", domain.to_lowercase()));
                }
                let mut ok = true;
                for key in keys {
                    if let Err(error) = cache.delete(&key).await {
                        tracing::warn!(
                            store = %store_id,
                            %error,
                            "resolver cache invalidation failed during purge"
                        );
                        ok = false;
                    }
                }
                if ok {
                    cache_invalidated += 1;
                }
            }
        }
        None if !store_rows.is_empty() => {
            tracing::warn!(
                tenant = %tenant_id,
                stores = store_rows.len(),
                "cache unavailable; extstore entries not invalidated"
            );
        }
        None => {}
    }
    tracing::info!(
        tenant = %tenant_id,
        deleted_rows,
        media_deleted,
        jobs_removed,
        cache_invalidated,
        "tenant purged"
    );
    Ok(Json(json!({
        "tenantId": tenant_id.to_string(),
        "deletedRows": deleted_rows,
        "tables": tables,
        "mediaDeletedFiles": media_deleted,
        "mediaFailedFiles": media_failed,
        "jobsRemoved": jobs_removed,
        "storeCacheInvalidated": cache_invalidated,
    })))
}

pub async fn owner_password_reset(
    State(s): State<ProvisioningState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(body): Json<Value>,
) -> HandlerResult {
    assert_platform_token(&headers, peer)?;
    let (tenant_id_text, _slug, email) = validate_owner_reset(&body)?;
    let tenant_id: Uuid = tenant_id_text
        .parse()
        .map_err(|_| ApiError::bad("tenantId must be a UUID"))?;
    let user = with_tenant(&s.db, tenant_id, ro(), |conn| {
        let email = email.clone();
        Box::pin(async move { bootstrap::find_owner_by_email(conn, tenant_id, &email).await })
    })
    .await?;
    // Anti-enumeration: unknown email still returns sent:true.
    if let Some((_id, stored_email)) = user {
        let snapshot = s.registry.snapshot();
        let host = snapshot.by_id.get(&tenant_id_text).and_then(|record| {
            record
                .main_host
                .clone()
                .or_else(|| record.hosts.first().cloned())
        });
        central::request_password_reset(&stored_email, host.as_deref()).await?;
    }
    Ok(Json(json!({ "sent": true })))
}
