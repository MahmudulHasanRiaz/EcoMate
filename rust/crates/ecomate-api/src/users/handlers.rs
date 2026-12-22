//! Thin user handlers (Node users.service.ts).
//! Reads: profile SQL + role from central org membership via the
//! existing guard CentralAuthClient (single-member leg; org id =
//! tenant id, guard precedent). Role FILTER needs the bulk
//! listOrganizationMembersInternal leg, which the Rust client
//! does not expose yet = honest 501 for that sub-case only.
//! Writes all cross central auth provisioning/membership
//! (create saga, password/role/email sync, deactivate/reactivate
//! membership revoke/restore, central delete) or invite mail =
//! honest 501 before any tenant write, never a half-saga.
use super::dto::*;
use super::repo;
use crate::guard::{CentralAuthClient, map_org_role};
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::{Arc, OnceLock};
use uuid::Uuid;
#[derive(Clone)]
pub struct UsersState {
    pub db: Arc<DbPool>,
}
fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError::bad("Tenant context required"))
}
fn central() -> &'static CentralAuthClient {
    static CLIENT: OnceLock<CentralAuthClient> = OnceLock::new();
    CLIENT.get_or_init(CentralAuthClient::from_env)
}
/// Node resolveRoleForProfile: unlinked/non-member/unknown org
/// role = 'customer'; central outage surfaces (fail closed).
async fn role_for(t: Uuid, better_auth_user_id: Option<&str>) -> Result<&'static str, ApiError> {
    let Some(ba) = better_auth_user_id.filter(|x| !x.is_empty()) else {
        return Ok("customer");
    };
    let org_role = central()
        .get_organization_member(None, None, &t.to_string(), ba, None)
        .await
        .map_err(|e| ApiError(HttpError::new(e.status, e.message)))?;
    Ok(org_role
        .as_deref()
        .and_then(map_org_role)
        .map(|r| r.as_str())
        .unwrap_or("customer"))
}
fn with_role(mut profile: Value, role: &str) -> Value {
    if let Some(o) = profile.as_object_mut() {
        o.insert("role".into(), json!(role));
    }
    profile
}

pub async fn list(
    State(s): State<UsersState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // 501 sub-case: role filter needs bulk membership list leg
    // (listOrganizationMembersInternal) absent from Rust client.
    if let Some(role) = q.role.as_deref().filter(|r| !r.is_empty() && *r != "all") {
        let _ = role;
        return Err(ApiError::not_implemented(
            "users findAll role filter: central bulk membership list leg",
        ));
    }
    // Node: page=max(page||1,1), perPage=clamp(perPage||10,1,100).
    let page: i64 = q
        .page
        .as_deref()
        .and_then(|x| x.parse().ok())
        .filter(|v| *v != 0)
        .unwrap_or(1)
        .max(1);
    let per: i64 = q
        .per_page
        .as_deref()
        .and_then(|x| x.parse().ok())
        .filter(|v| *v != 0)
        .unwrap_or(10)
        .clamp(1, 100);
    let sort = repo::sort_column(q.sort.as_deref());
    let dir = if q.order.as_deref() == Some("asc") {
        "ASC"
    } else {
        "DESC"
    };
    let pat = q
        .search
        .as_deref()
        .filter(|x| !x.is_empty())
        .map(|x| format!("%{}%", repo::escape_like(x)));
    let status = q.status.clone().filter(|x| !x.is_empty());
    let (pat2, status2) = (pat.clone(), status.clone());
    let rows = with_tenant(
        &s.db,
        t,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..Default::default()
        },
        |conn| {
            Box::pin(async move {
                let sql = format!(
                    r#"SELECT {} AS j,"betterAuthUserId",count(*) OVER() AS total FROM "User" WHERE tenant_id=$1
                     AND ($2::text IS NULL OR "firstName" ILIKE $2 ESCAPE '\' OR "lastName" ILIKE $2 ESCAPE '\' OR username ILIKE $2 ESCAPE '\' OR email ILIKE $2 ESCAPE '\')
                     AND ($3::text IS NULL OR status::text=$3)
                     ORDER BY {sort} {dir}, id {dir} LIMIT $4 OFFSET $5"#,
                    repo::PROFILE_JSON
                );
                let rows: Vec<(Value, Option<String>, i64)> =
                    sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                        .bind(t)
                        .bind(pat)
                        .bind(status)
                        .bind(per)
                        .bind((page - 1) * per)
                        .fetch_all(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                Ok::<_, ApiError>(rows)
            })
        },
    )
    .await?;
    // Empty page past the end: count(*) OVER() yields no row, so
    // total would read 0 where Node's separate count differs.
    // Re-count only in that case.
    let total = match rows.first() {
        Some(r) => r.2,
        None if page > 1 => recount(&s, t, pat2, status2).await?,
        None => 0,
    };
    let mut data = Vec::with_capacity(rows.len());
    for (profile, ba, _) in rows {
        let role = role_for(t, ba.as_deref()).await?;
        data.push(with_role(profile, role));
    }
    Ok(Json(
        json!({"data": data, "meta": repo::meta(total, page, per)}),
    ))
}
async fn recount(
    s: &UsersState,
    t: Uuid,
    pat: Option<String>,
    status: Option<String>,
) -> Result<i64, ApiError> {
    with_tenant(
        &s.db,
        t,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..Default::default()
        },
        |conn| {
            Box::pin(async move {
                let r: (i64,) = sqlx::query_as(
                    r#"SELECT count(*) FROM "User" WHERE tenant_id=$1
                     AND ($2::text IS NULL OR "firstName" ILIKE $2 ESCAPE '\' OR "lastName" ILIKE $2 ESCAPE '\' OR username ILIKE $2 ESCAPE '\' OR email ILIKE $2 ESCAPE '\')
                     AND ($3::text IS NULL OR status::text=$3)"#,
                )
                .bind(t)
                .bind(pat)
                .bind(status)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(r.0)
            })
        },
    )
    .await
}

async fn one(s: &UsersState, t: Uuid, column: &'static str, value: String) -> HandlerResult {
    let row = with_tenant(
        &s.db,
        t,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..Default::default()
        },
        |conn| {
            Box::pin(async move {
                repo::profile_by(conn, t, column, &value)
                    .await?
                    .ok_or_else(|| ApiError::not_found("User not found"))
            })
        },
    )
    .await?;
    let role = role_for(t, row.1.as_deref()).await?;
    Ok(Json(with_role(row.0, role)))
}
pub async fn get_one(
    State(s): State<UsersState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    one(&s, tenant(&ctx)?, "id", id).await
}
pub async fn by_email(
    State(s): State<UsersState>,
    ctx: Option<Extension<TenantContext>>,
    Path(email): Path<String>,
) -> HandlerResult {
    one(&s, tenant(&ctx)?, "email", email).await
}

/// 501 leg: central user provisioning saga (createCentralUser +
/// org membership + profile/UserSettings tx + rollback delete).
pub async fn create() -> HandlerResult {
    Err(ApiError::not_implemented(
        "users create: central auth provisioning leg",
    ))
}
/// 501 leg: central sync (name/email/password/role membership)
/// coupled to the profile update; no profile-only half-write.
pub async fn update(Path(_id): Path<String>) -> HandlerResult {
    Err(ApiError::not_implemented(
        "users update: central auth sync leg",
    ))
}
/// 501 leg: central membership revocation (+ owner protection
/// bulk member list) coupled to handover/status flip.
pub async fn deactivate(Path(_id): Path<String>) -> HandlerResult {
    Err(ApiError::not_implemented(
        "users deactivate: central membership revocation leg",
    ))
}
/// 501 leg: central membership restore before status flip.
pub async fn reactivate(Path(_id): Path<String>) -> HandlerResult {
    Err(ApiError::not_implemented(
        "users reactivate: central membership restore leg",
    ))
}
/// 501 leg: central user delete coupled to profile delete
/// (staff check also needs membership role).
pub async fn remove(Path(_id): Path<String>) -> HandlerResult {
    Err(ApiError::not_implemented(
        "users remove: central auth delete leg",
    ))
}
/// 501 leg: bulk central delete + bulk membership staff check.
pub async fn bulk_delete() -> HandlerResult {
    Err(ApiError::not_implemented(
        "users bulkDelete: central auth delete leg",
    ))
}
/// 501 leg: per-user deactivate/reactivate membership legs.
pub async fn bulk_update() -> HandlerResult {
    Err(ApiError::not_implemented(
        "users bulkUpdate: central membership legs",
    ))
}
/// 501 leg: invite mail. (Node controller currently fake-returns
/// "Invitation sent" without sending; not ported as success.)
pub async fn invite() -> HandlerResult {
    Err(ApiError::not_implemented("users invite: invite mail leg"))
}
