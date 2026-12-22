//! Thin shipping handlers (Node shipping.service.ts).
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::Value;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct ShippingState {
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
fn uuid(s: &str) -> Result<Uuid, ApiError> {
    s.parse()
        .map_err(|_| ApiError::bad("Validation failed (uuid is expected)"))
}

pub async fn list_options(
    State(s): State<ShippingState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} AS j FROM "ShippingOption" o
                   WHERE o.tenant_id=$1::uuid ORDER BY o."sortOrder" ASC, o.id ASC"#,
                repo::OPTION_JSON
            );
            let r: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.into_iter().map(|x| x.0).collect::<Vec<_>>())
        })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

pub async fn create_option(
    State(s): State<ShippingState>,
    ctx: Option<Extension<TenantContext>>,
    Json(dto): Json<OptionBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let name = dto
        .name
        .filter(|n| !n.is_empty())
        .ok_or_else(|| ApiError::bad("name must be a string"))?;
    let amount = amount_text(
        dto.amount
            .as_ref()
            .ok_or_else(|| ApiError::bad("amount must be a number"))?,
    )?;
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"INSERT INTO "ShippingOption" AS o
                   (tenant_id,id,name,amount,"isActive","sortOrder","createdAt","updatedAt")
                   VALUES ($1::uuid,$2,$3,$4::numeric,COALESCE($5,true),COALESCE($6,0),
                           (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))
                   RETURNING {} AS j"#,
                repo::OPTION_JSON
            );
            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(Uuid::new_v4())
                .bind(name)
                .bind(amount)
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

pub async fn update_option(
    State(s): State<ShippingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Json(dto): Json<OptionBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&p1)?;
    let amount = dto.amount.as_ref().map(amount_text).transpose()?;
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"UPDATE "ShippingOption" AS o SET
                     name=CASE WHEN $3 THEN $4 ELSE o.name END,
                     amount=CASE WHEN $5 THEN $6::numeric ELSE o.amount END,
                     "isActive"=CASE WHEN $7 THEN $8 ELSE o."isActive" END,
                     "sortOrder"=CASE WHEN $9 THEN $10 ELSE o."sortOrder" END,
                     "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE o.tenant_id=$1::uuid AND o.id=$2
                   RETURNING {} AS j"#,
                repo::OPTION_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(id)
                .bind(dto.name.is_some())
                .bind(dto.name)
                .bind(amount.is_some())
                .bind(amount)
                .bind(dto.is_active.is_some())
                .bind(dto.is_active)
                .bind(dto.sort_order.is_some())
                .bind(dto.sort_order)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found("Shipping option not found"))
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn delete_option(
    State(s): State<ShippingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&p1)?;
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            if repo::option_one(conn, t, id).await?.is_none() {
                return Err(ApiError::not_found("Shipping option not found"));
            }
            let (count,): (i64,) = sqlx::query_as(
                r#"SELECT count(*) FROM "Order" ord
                   WHERE ord.tenant_id=$1::uuid AND ord."selectedShippingOptionId"=$2"#,
            )
            .bind(t)
            .bind(id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if count > 0 {
                return Err(ApiError::conflict(
                    "Cannot delete: shipping option is in use by active orders",
                ));
            }
            let sql = format!(
                r#"DELETE FROM "ShippingOption" AS o
                   WHERE o.tenant_id=$1::uuid AND o.id=$2 RETURNING {} AS j"#,
                repo::OPTION_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found("Shipping option not found"))
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn list_zones(
    State(s): State<ShippingState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} AS j FROM "ShippingZoneGroup" z
                   WHERE z.tenant_id=$1::uuid ORDER BY z."createdAt" DESC, z.id DESC"#,
                repo::ZONE_JSON
            );
            let r: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.into_iter().map(|x| x.0).collect::<Vec<_>>())
        })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

fn zone_type(v: &Option<String>) -> Result<Option<String>, ApiError> {
    match v.as_deref() {
        None => Ok(None),
        Some("custom_amount") => Ok(Some("custom_amount".into())),
        Some("no_delivery") => Ok(Some("no_delivery".into())),
        Some(_) => Err(ApiError::bad(
            "type must be one of the following values: custom_amount, no_delivery",
        )),
    }
}

pub async fn create_zone(
    State(s): State<ShippingState>,
    ctx: Option<Extension<TenantContext>>,
    Json(dto): Json<ZoneBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let ztype = zone_type(&dto.zone_type)?.ok_or_else(|| ApiError::bad("type must be a string"))?;
    let districts = dto
        .districts
        .clone()
        .ok_or_else(|| ApiError::bad("districts must be an array"))?;
    let amount = if ztype == "custom_amount" {
        Some(amount_text(dto.amount.as_ref().ok_or_else(|| {
            ApiError::bad("Amount is required for custom_amount zones")
        })?)?)
    } else {
        None
    };
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::check_overlap(conn, t, &districts, None).await?;
            let sql = format!(
                r#"INSERT INTO "ShippingZoneGroup" AS z
                   (tenant_id,id,label,type,amount,districts,"isActive","createdAt","updatedAt")
                   VALUES ($1::uuid,$2,$3,$4,$5::numeric,$6::jsonb,COALESCE($7,true),
                           (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))
                   RETURNING {} AS j"#,
                repo::ZONE_JSON
            );
            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(Uuid::new_v4())
                .bind(dto.label)
                .bind(ztype)
                .bind(amount)
                .bind(Value::Array(
                    districts.into_iter().map(Value::String).collect(),
                ))
                .bind(dto.is_active)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.0)
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn update_zone(
    State(s): State<ShippingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Json(dto): Json<ZoneBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&p1)?;
    let new_type = zone_type(&dto.zone_type)?;
    let dto_amount = dto.amount.as_ref().map(amount_text).transpose()?;
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let cur: Option<(String, Option<String>)> = sqlx::query_as(
                r#"SELECT z.type, trim_scale(z.amount)::text FROM "ShippingZoneGroup" z
                   WHERE z.tenant_id=$1::uuid AND z.id=$2"#,
            )
            .bind(t)
            .bind(id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (cur_type, cur_amount) =
                cur.ok_or_else(|| ApiError::not_found("Zone group not found"))?;
            if let Some(d) = &dto.districts {
                repo::check_overlap(conn, t, d, Some(id)).await?;
            }
            // Node resolve(): type/amount resolution verbatim.
            let resolved_type = new_type.clone().unwrap_or(cur_type);
            let resolved_amount = if resolved_type == "no_delivery" {
                None
            } else if dto.amount.is_some() {
                dto_amount.clone()
            } else {
                cur_amount
            };
            if resolved_type == "custom_amount" && resolved_amount.is_none() {
                return Err(ApiError::bad("Amount is required for custom_amount zones"));
            }
            let sql = format!(
                r#"UPDATE "ShippingZoneGroup" AS z SET
                     label=CASE WHEN $3 THEN $4 ELSE z.label END,
                     type=$5, amount=$6::numeric,
                     districts=CASE WHEN $7 THEN $8::jsonb ELSE z.districts END,
                     "isActive"=CASE WHEN $9 THEN $10 ELSE z."isActive" END,
                     "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE z.tenant_id=$1::uuid AND z.id=$2
                   RETURNING {} AS j"#,
                repo::ZONE_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(id)
                .bind(dto.label.is_some())
                .bind(dto.label)
                .bind(resolved_type)
                .bind(resolved_amount)
                .bind(dto.districts.is_some())
                .bind(
                    dto.districts
                        .map(|d| Value::Array(d.into_iter().map(Value::String).collect())),
                )
                .bind(dto.is_active.is_some())
                .bind(dto.is_active)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found("Zone group not found"))
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn delete_zone(
    State(s): State<ShippingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&p1)?;
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"DELETE FROM "ShippingZoneGroup" AS z
                   WHERE z.tenant_id=$1::uuid AND z.id=$2 RETURNING {} AS j"#,
                repo::ZONE_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found("Zone group not found"))
        })
    })
    .await?;
    Ok(Json(row))
}
