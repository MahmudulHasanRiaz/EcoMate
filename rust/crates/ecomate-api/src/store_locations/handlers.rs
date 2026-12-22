//! Thin store-location handlers (Node store-locations.service.ts).
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct StoreLocationsState {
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

/// Node toData blankToNull for optional text fields.
fn blank(v: &Option<String>) -> Option<String> {
    v.clone().filter(|s| !s.is_empty())
}
fn socials_json(body: &LocationBody) -> Option<Value> {
    body.socials.as_ref().map(|list| {
        Value::Array(
            list.iter()
                .filter(|s| {
                    s.platform.as_deref().unwrap_or("").trim() != ""
                        && s.url.as_deref().unwrap_or("").trim() != ""
                })
                .map(|s| json!({"platform": s.platform, "url": s.url}))
                .collect(),
        )
    })
}

async fn list_impl(s: StoreLocationsState, t: Uuid, active: bool) -> HandlerResult {
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::list(conn, t, active).await })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}
async fn one_impl(s: StoreLocationsState, t: Uuid, id: String, active: bool) -> HandlerResult {
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::one(conn, t, &id, active).await })
    })
    .await?;
    row.map(Json)
        .ok_or_else(|| ApiError::not_found("Store location not found"))
}

pub async fn list_public(
    State(s): State<StoreLocationsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    list_impl(s, tenant(&ctx)?, true).await
}
pub async fn list_admin(
    State(s): State<StoreLocationsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    list_impl(s, tenant(&ctx)?, false).await
}
pub async fn one_public(
    State(s): State<StoreLocationsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    one_impl(s, tenant(&ctx)?, p1, true).await
}
pub async fn one_admin(
    State(s): State<StoreLocationsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    one_impl(s, tenant(&ctx)?, p1, false).await
}

pub async fn create(
    State(s): State<StoreLocationsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(dto): Json<LocationBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    validate(&dto, true)?;
    let socials = socials_json(&dto);
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"INSERT INTO "StoreLocation" AS s
                   (tenant_id,id,name,type,address,city,district,phone,email,hours,
                    "mapUrl",socials,photo,"comingSoon","openingDate","isActive",
                    "sortOrder","createdAt","updatedAt")
                   VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,
                           COALESCE($14,false),
                           CASE WHEN $15::text IS NULL THEN NULL
                                ELSE ($15::timestamptz AT TIME ZONE 'UTC') END,
                           COALESCE($16,true),COALESCE($17,0),
                           (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))
                   RETURNING {} AS j"#,
                repo::LOC_JSON
            );
            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(dto.name)
                .bind(dto.loc_type)
                .bind(dto.address)
                .bind(blank(&dto.city))
                .bind(blank(&dto.district))
                .bind(blank(&dto.phone))
                .bind(blank(&dto.email))
                .bind(blank(&dto.hours))
                .bind(blank(&dto.map_url))
                .bind(socials)
                .bind(blank(&dto.photo))
                .bind(dto.coming_soon)
                .bind(dto.opening_date.as_deref().filter(|d| !d.is_empty()))
                .bind(dto.is_active)
                .bind(dto.sort_order)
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
    State(s): State<StoreLocationsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Json(dto): Json<LocationBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    validate(&dto, false)?;
    let socials = socials_json(&dto);
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            // Present-flag CASE per field: explicit blank clears to NULL
            // (Node blankToNull), absent keeps existing.
            let sql = format!(
                r#"UPDATE "StoreLocation" AS s SET
                  name=CASE WHEN $3 THEN $4 ELSE s.name END,
                  type=CASE WHEN $5 THEN $6 ELSE s.type END,
                  address=CASE WHEN $7 THEN $8 ELSE s.address END,
                  city=CASE WHEN $9 THEN $10 ELSE s.city END,
                  district=CASE WHEN $11 THEN $12 ELSE s.district END,
                  phone=CASE WHEN $13 THEN $14 ELSE s.phone END,
                  email=CASE WHEN $15 THEN $16 ELSE s.email END,
                  hours=CASE WHEN $17 THEN $18 ELSE s.hours END,
                  "mapUrl"=CASE WHEN $19 THEN $20 ELSE s."mapUrl" END,
                  socials=CASE WHEN $21 THEN $22::jsonb ELSE s.socials END,
                  photo=CASE WHEN $23 THEN $24 ELSE s.photo END,
                  "comingSoon"=CASE WHEN $25 THEN $26 ELSE s."comingSoon" END,
                  "openingDate"=CASE WHEN $27 THEN
                    CASE WHEN $28::text IS NULL THEN NULL
                         ELSE ($28::timestamptz AT TIME ZONE 'UTC') END
                    ELSE s."openingDate" END,
                  "isActive"=CASE WHEN $29 THEN $30 ELSE s."isActive" END,
                  "sortOrder"=CASE WHEN $31 THEN $32 ELSE s."sortOrder" END,
                  "updatedAt"=(now() AT TIME ZONE 'UTC')
                  WHERE s.tenant_id=$1::uuid AND s.id=$2
                  RETURNING {} AS j"#,
                repo::LOC_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&p1)
                .bind(dto.name.is_some())
                .bind(blank(&dto.name))
                .bind(dto.loc_type.is_some())
                .bind(&dto.loc_type)
                .bind(dto.address.is_some())
                .bind(blank(&dto.address))
                .bind(dto.city.is_some())
                .bind(blank(&dto.city))
                .bind(dto.district.is_some())
                .bind(blank(&dto.district))
                .bind(dto.phone.is_some())
                .bind(blank(&dto.phone))
                .bind(dto.email.is_some())
                .bind(blank(&dto.email))
                .bind(dto.hours.is_some())
                .bind(blank(&dto.hours))
                .bind(dto.map_url.is_some())
                .bind(blank(&dto.map_url))
                .bind(socials.is_some())
                .bind(socials)
                .bind(dto.photo.is_some())
                .bind(blank(&dto.photo))
                .bind(dto.coming_soon.is_some())
                .bind(dto.coming_soon)
                .bind(dto.opening_date.is_some())
                .bind(dto.opening_date.as_deref().filter(|d| !d.is_empty()))
                .bind(dto.is_active.is_some())
                .bind(dto.is_active)
                .bind(dto.sort_order.is_some())
                .bind(dto.sort_order)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found("Store location not found"))
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn remove(
    State(s): State<StoreLocationsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let r: Option<(String,)> = sqlx::query_as(
                r#"DELETE FROM "StoreLocation" AS s
                   WHERE s.tenant_id=$1::uuid AND s.id=$2 RETURNING s.id"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if r.is_none() {
                return Err(ApiError::not_found("Store location not found"));
            }
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"message": "Store location deleted"})))
}
