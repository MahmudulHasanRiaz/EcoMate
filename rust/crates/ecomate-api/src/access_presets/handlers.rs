//! Thin access-preset handlers (Node access-presets controller +
//! service). Controller assertNoEscalation uses the resolved
//! AuthUser permissions (Node req.user.permissions); absent user
//! skips, exactly as undefined actorPermissions does in Node.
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
pub struct AccessPresetsState {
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

#[derive(Debug, Default, Deserialize)]
pub struct ListQuery {
    pub page: Option<String>,
    #[serde(rename = "perPage")]
    pub per_page: Option<String>,
    pub search: Option<String>,
}

pub async fn find_all(
    State(s): State<AccessPresetsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let page = parse_int_js(q.page.as_deref(), 1).unwrap_or(0);
    let per_page = clamp_per_page(parse_int_js(q.per_page.as_deref(), 20));
    let search = q.search.clone();
    let (data, total) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::list(conn, t, page, per_page, search.as_deref()).await })
    })
    .await?;
    let total_pages = (total as f64 / per_page as f64).ceil() as i64;
    Ok(Json(json!({
        "data": data,
        "meta": {"total": total, "page": page, "perPage": per_page,
                 "totalPages": total_pages}
    })))
}

pub async fn find_one(
    State(s): State<AccessPresetsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::one(conn, t, &p1).await })
    })
    .await?;
    row.map(Json)
        .ok_or_else(|| ApiError::not_found("Access preset not found"))
}

pub async fn create(
    State(s): State<AccessPresetsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(dto): Json<AccessPresetBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    validate(&dto, true)?;
    let actor = user.as_ref().map(|Extension(u)| u.permissions.clone());
    assert_no_escalation(
        actor.as_deref(),
        dto.permissions.as_ref().and_then(|p| p.as_deref()),
    )?;
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let name = dto.name.clone().flatten().unwrap_or_default();
            if repo::id_by_name(conn, t, &name).await?.is_some() {
                return Err(ApiError::conflict("Access preset name already exists"));
            }
            // Node validate() runs after the name pre-check, in-tx.
            assert_known_keys(dto.permissions.as_ref().and_then(|p| p.as_deref()))?;
            let sql = format!(
                r#"INSERT INTO "AccessPreset" AS ap
                   (tenant_id,id,name,description,permissions,
                    "createdAt","updatedAt")
                   VALUES ($1::uuid,$2,$3,$4,$5,
                           (now() AT TIME ZONE 'UTC'),
                           (now() AT TIME ZONE 'UTC'))
                   RETURNING {} AS j"#,
                repo::PRESET_JSON
            );
            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&name)
                .bind(dto.description.clone().flatten())
                .bind(dto.permissions.clone().flatten())
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.0)
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn update(
    State(s): State<AccessPresetsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(p1): Path<String>,
    Json(dto): Json<AccessPresetBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    validate(&dto, false)?;
    let actor = user.as_ref().map(|Extension(u)| u.permissions.clone());
    assert_no_escalation(
        actor.as_deref(),
        dto.permissions.as_ref().and_then(|p| p.as_deref()),
    )?;
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let Some((preset_name, is_system)) = repo::name_and_system(conn, t, &p1).await? else {
                return Err(ApiError::not_found("Access preset not found"));
            };
            if let Some(Some(name)) = &dto.name
                && !name.is_empty()
                && let Some(other) = repo::id_by_name(conn, t, name).await?
                && other != p1
            {
                return Err(ApiError::conflict("Access preset name already exists"));
            }
            // Node: isSystem && (data.name || data.permissions).
            let edits_identity = matches!(&dto.name, Some(Some(n)) if !n.is_empty())
                || matches!(&dto.permissions, Some(Some(_)));
            if is_system && edits_identity {
                return Err(ApiError::forbidden(format!(
                    "\"{preset_name}\" is a built-in preset and cannot be edited. \
                     Duplicate it to make changes."
                )));
            }
            assert_known_keys(dto.permissions.as_ref().and_then(|p| p.as_deref()))?;
            let sql = format!(
                r#"UPDATE "AccessPreset" AS ap SET
                  name=CASE WHEN $3 THEN $4 ELSE ap.name END,
                  description=CASE WHEN $5 THEN $6 ELSE ap.description END,
                  permissions=CASE WHEN $7 THEN $8 ELSE ap.permissions END,
                  "updatedAt"=(now() AT TIME ZONE 'UTC')
                  WHERE ap.tenant_id=$1::uuid AND ap.id=$2
                  RETURNING {} AS j"#,
                repo::PRESET_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&p1)
                .bind(dto.name.is_some())
                .bind(dto.name.clone().flatten())
                .bind(dto.description.is_some())
                .bind(dto.description.clone().flatten())
                .bind(dto.permissions.is_some())
                .bind(dto.permissions.clone().flatten())
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found("Access preset not found"))
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn remove(
    State(s): State<AccessPresetsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let Some((preset_name, is_system)) = repo::name_and_system(conn, t, &p1).await? else {
                return Err(ApiError::not_found("Access preset not found"));
            };
            if is_system {
                return Err(ApiError::forbidden(format!(
                    "\"{preset_name}\" is a built-in preset and cannot be deleted."
                )));
            }
            let counts: (i64,) = sqlx::query_as(
                r#"SELECT count(*)::bigint FROM "Employee" e
                   WHERE e.tenant_id=$1::uuid AND e."accessPresetId"=$2"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if counts.0 > 0 {
                return Err(ApiError::conflict(
                    "Cannot delete preset assigned to employees",
                ));
            }
            let r: Option<(String,)> = sqlx::query_as(
                r#"DELETE FROM "AccessPreset" AS ap
                   WHERE ap.tenant_id=$1::uuid AND ap.id=$2 RETURNING ap.id"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if r.is_none() {
                return Err(ApiError::not_found("Access preset not found"));
            }
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"message": "Deleted"})))
}
