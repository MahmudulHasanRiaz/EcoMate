//! Thin blocked-entry handlers (Node blocked-entries controller +
//! service). Expiry sweep / auto-block / order-count legs are
//! internal service methods with no route here, not ported.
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
pub struct BlockedEntriesState {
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

/// BLOCKED_ENTRIES_LIST_CAP.
const LIST_CAP: usize = 1000;

#[derive(Debug, Default, Deserialize)]
pub struct ListQuery {
    pub r#type: Option<String>,
    pub search: Option<String>,
}

pub async fn find_all(
    State(s): State<BlockedEntriesState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let include_ip = !matches!(q.r#type.as_deref(), Some(v) if v != "all" && v != "ip");
    let include_phone = !matches!(q.r#type.as_deref(), Some(v) if v != "all" && v != "phone");
    let needle = q.search.as_deref().map(str::trim).filter(|n| !n.is_empty());
    let pattern = needle.map(search_pattern);
    let (ips, phones) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::list_entries(conn, t, include_ip, include_phone, pattern.as_deref()).await
        })
    })
    .await?;
    let mut entries: Vec<Value> = ips
        .into_iter()
        .take(LIST_CAP)
        .chain(phones.into_iter().take(LIST_CAP))
        .collect();
    // Node re-filters on the raw (untrimmed) search string.
    if let Some(search) = &q.search {
        let needle = search.to_lowercase();
        entries.retain(|e| {
            e.get("value")
                .and_then(Value::as_str)
                .is_some_and(|v| v.to_lowercase().contains(&needle))
        });
    }
    Ok(Json(Value::Array(entries)))
}

pub async fn create(
    State(s): State<BlockedEntriesState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(dto): Json<CreateBlockedBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let kind = dto.r#type.clone().flatten();
    if kind.as_deref() != Some("ip") && kind.as_deref() != Some("phone") {
        // JS template renders a missing type as "undefined".
        return Err(ApiError::bad(format!(
            "Invalid block type: {}. Must be 'ip' or 'phone'",
            kind.as_deref().unwrap_or("undefined")
        )));
    }
    let is_ip = kind.as_deref() == Some("ip");
    // Node binds value verbatim; missing value errors in pg (500).
    let Some(Some(value)) = dto.value.clone() else {
        return Err(ApiError(HttpError::internal()));
    };
    // blockType = dto.blockType || 'order' (empty string too).
    let block_type = dto
        .block_type
        .clone()
        .flatten()
        .filter(|b| !b.is_empty())
        .unwrap_or_else(|| "order".to_string());
    let phone = normalize_phone(&value).unwrap_or_else(|| value.clone());
    let actor_id = user.as_ref().map(|Extension(u)| u.user_id.clone());
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            // blockedBy = req.user?.username || 'admin'.
            let mut blocked_by = "admin".to_string();
            if let Some(actor_id) = &actor_id {
                let r: Option<(Option<String>,)> = sqlx::query_as(
                    r#"SELECT username FROM "User"
                       WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(actor_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if let Some((Some(username),)) = r
                    && !username.is_empty()
                {
                    blocked_by = username;
                }
            }
            // Present flags: controller always sets blockedBy;
            // reason only when the key was sent (null counts).
            let reason_present = dto.reason.is_some();
            let reason = dto.reason.clone().flatten();
            if is_ip {
                let sql = format!(
                    r#"INSERT INTO "BlockedIp" AS b
                       (tenant_id,id,ip,"blockType",reason,"blockedAt",
                        "blockedBy","isActive",whitelisted,"autoBlocked",
                        "expiresAt","createdAt","updatedAt")
                       VALUES ($1::uuid,$2,$3,$4,$5,(now() AT TIME ZONE 'UTC'),
                               $6,true,false,false,NULL,
                               (now() AT TIME ZONE 'UTC'),
                               (now() AT TIME ZONE 'UTC'))
                       ON CONFLICT (tenant_id, ip) DO UPDATE SET
                       "blockType"=CASE WHEN b."isActive"
                         THEN (CASE WHEN $4='full' THEN 'full'
                               ELSE b."blockType" END)
                         ELSE $4 END,
                       reason=CASE WHEN b."isActive" THEN COALESCE($5,b.reason)
                         WHEN $7 THEN $5 ELSE b.reason END,
                       "blockedBy"=CASE WHEN b."isActive"
                         THEN COALESCE($6,b."blockedBy")
                         WHEN $8 THEN $6 ELSE b."blockedBy" END,
                       "blockedAt"=(now() AT TIME ZONE 'UTC'),
                       "expiresAt"=NULL,"isActive"=true,
                       "updatedAt"=(now() AT TIME ZONE 'UTC')
                       RETURNING {} AS j"#,
                    repo::ip_row_json()
                );
                let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(Uuid::new_v4().to_string())
                    .bind(&value)
                    .bind(&block_type)
                    .bind(&reason)
                    .bind(&blocked_by)
                    .bind(reason_present)
                    .bind(true)
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                Ok::<_, ApiError>(r.0)
            } else {
                let sql = format!(
                    r#"INSERT INTO "BlockedPhone" AS b
                       (tenant_id,id,phone,reason,"blockedAt","blockedBy",
                        "isActive",whitelisted,"autoBlocked","expiresAt",
                        "createdAt","updatedAt")
                       VALUES ($1::uuid,$2,$3,$4,(now() AT TIME ZONE 'UTC'),$5,
                               true,false,false,NULL,
                               (now() AT TIME ZONE 'UTC'),
                               (now() AT TIME ZONE 'UTC'))
                       ON CONFLICT (tenant_id, phone) DO UPDATE SET
                       reason=CASE WHEN b."isActive" THEN COALESCE($4,b.reason)
                         WHEN $6 THEN $4 ELSE b.reason END,
                       "blockedBy"=CASE WHEN b."isActive"
                         THEN COALESCE($5,b."blockedBy")
                         WHEN $7 THEN $5 ELSE b."blockedBy" END,
                       "blockedAt"=(now() AT TIME ZONE 'UTC'),
                       "expiresAt"=NULL,"isActive"=true,"autoBlocked"=false,
                       "updatedAt"=(now() AT TIME ZONE 'UTC')
                       RETURNING {} AS j"#,
                    repo::phone_row_json()
                );
                let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(Uuid::new_v4().to_string())
                    .bind(&phone)
                    .bind(&reason)
                    .bind(&blocked_by)
                    .bind(reason_present)
                    .bind(true)
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                Ok::<_, ApiError>(r.0)
            }
        })
    })
    .await?;
    Ok(Json(row))
}

async fn set_flag(
    s: BlockedEntriesState,
    t: Uuid,
    kind: String,
    id: String,
    unblock: bool,
) -> HandlerResult {
    if kind != "ip" && kind != "phone" {
        return Err(ApiError::bad(format!(
            "Invalid type: {kind}. Must be 'ip' or 'phone'"
        )));
    }
    let table = if kind == "ip" {
        "\"BlockedIp\""
    } else {
        "\"BlockedPhone\""
    };
    let set = if unblock {
        "\"isActive\"=false"
    } else {
        "whitelisted=NOT whitelisted"
    };
    let id_for_msg = id.clone();
    let found = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"UPDATE {table} SET {set},
                   "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE tenant_id=$1::uuid AND id=$2 RETURNING id"#
            );
            let r: Option<(String,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.is_some())
        })
    })
    .await?;
    if !found {
        return Err(ApiError::not_found(format!(
            "Blocked {} {id_for_msg} not found",
            if kind == "ip" { "IP" } else { "phone" }
        )));
    }
    Ok(Json(json!({"success": true})))
}

pub async fn unblock(
    State(s): State<BlockedEntriesState>,
    ctx: Option<Extension<TenantContext>>,
    Path((p1, p2)): Path<(String, String)>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    set_flag(s, t, p1, p2, true).await
}

pub async fn toggle_whitelist(
    State(s): State<BlockedEntriesState>,
    ctx: Option<Extension<TenantContext>>,
    Path((p1, p2)): Path<(String, String)>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    set_flag(s, t, p1, p2, false).await
}

/// Public check: Node findBlockedPhone returns null without a query
/// when the number does not normalize.
pub async fn check_phone(
    State(s): State<BlockedEntriesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let Some(phone) = normalize_phone(&p1) else {
        return Ok(Json(json!({"blocked": false})));
    };
    let t = tenant(&ctx)?;
    let blocked = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Option<(String,)> = sqlx::query_as(
                r#"SELECT b.id FROM "BlockedPhone" b
                   WHERE b.tenant_id=$1::uuid AND b.phone=$2
                     AND b."isActive"=true AND b.whitelisted=false
                     AND (b."expiresAt" IS NULL
                          OR b."expiresAt" > (now() AT TIME ZONE 'UTC'))
                   LIMIT 1"#,
            )
            .bind(t)
            .bind(&phone)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.is_some())
        })
    })
    .await?;
    Ok(Json(json!({"blocked": blocked})))
}
