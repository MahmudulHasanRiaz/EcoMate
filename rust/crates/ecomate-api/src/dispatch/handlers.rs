//! Dispatch read cluster + resolve-flagged (Node dispatch.service).
//! Create/assign/status/sync/cancel/remove stay 501: courier
//! external calls + stock/money cascades (named in coverage).
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;
#[derive(Clone)]
pub struct DispatchState {
    pub db: Arc<DbPool>,
}
fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError::bad("Tenant context required"))
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
macro_rules! q {
    ($conn:expr,$sql:expr,$t:expr,$b:expr) => {{
        let b = $b;
        sqlx::query_as(sqlx::AssertSqlSafe($sql))
            .bind($t)
            .bind(b.0)
            .bind(&b.1)
            .bind(&b.2)
            .bind(&b.3)
            .bind(&b.4)
            .bind(&b.5)
            .bind(&b.6)
            .fetch_all(&mut *$conn)
            .await
            .map_err(repo::db_err)?
    }};
}

fn validate_dates(q: &DispatchQuery) -> Result<(), ApiError> {
    for (name, v) in [("startDate", &q.start_date), ("endDate", &q.end_date)] {
        if let Some(v) = v
            && !repo::valid_filter_date(v)
        {
            return Err(ApiError::bad(format!("{name} must be an ISO date")));
        }
    }
    Ok(())
}

pub async fn list(
    State(s): State<DispatchState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<DispatchQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    validate_dates(&q)?;
    let pg = q
        .page
        .as_deref()
        .and_then(|x| x.parse::<i64>().ok())
        .filter(|v| *v > 0)
        .unwrap_or(1);
    let per = q
        .per_page
        .as_deref()
        .and_then(|x| x.parse::<i64>().ok())
        .unwrap_or(20)
        .clamp(1, 100);
    let out=with_tenant(&s.db,t,ro(),|conn|Box::pin(async move{
  let sql=format!(r#"SELECT {} AS j,count(*) OVER() AS total FROM "Dispatch" d {} WHERE {} ORDER BY d."createdAt" DESC,d.id DESC LIMIT $9 OFFSET $10"#,repo::COLS,repo::JOINS,repo::WHERE);
  let b=repo::binds(&q,false);
  let rows:Vec<(Value,i64)>=sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str())).bind(t).bind(b.0).bind(&b.1).bind(&b.2).bind(&b.3).bind(&b.4).bind(&b.5).bind(&b.6).bind(per).bind((pg-1)*per).fetch_all(&mut *conn).await.map_err(repo::db_err)?;
  let total=rows.first().map(|r|r.1).unwrap_or(0);
  let fs=format!(r#"SELECT d.status::text,count(*)::bigint FROM "Dispatch" d {} WHERE {} GROUP BY d.status"#,repo::JOINS,repo::WHERE);
  let status:Vec<(String,i64)>=q!(conn,fs.as_str(),t,repo::binds(&q,true));
  let fc=format!(r#"SELECT d.courier::text,count(*)::bigint FROM "Dispatch" d {} WHERE {} GROUP BY d.courier"#,repo::JOINS,repo::WHERE);
  let courier:Vec<(String,i64)>=q!(conn,fc.as_str(),t,repo::binds(&q,true));
  Ok::<_,ApiError>(json!({"data":rows.into_iter().map(|r|r.0).collect::<Vec<_>>(),"meta":{"total":total,"page":pg,"perPage":per,"totalPages":((total+per-1)/per).max(1)},"facets":{"status":repo::facet_obj(status),"courier":repo::facet_obj(courier)}}))
 })).await?;
    Ok(Json(out))
}
pub async fn get_one(
    State(s): State<DispatchState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} AS j FROM "Dispatch" d {} WHERE d.tenant_id=$1 AND d.id=$2"#,
                repo::COLS,
                repo::JOINS
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found("Dispatch not found"))
        })
    })
    .await?;
    Ok(Json(out))
}
pub async fn flagged(
    State(s): State<DispatchState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out=with_tenant(&s.db,t,ro(),|conn|Box::pin(async move{
  let sql=format!(r#"SELECT {} AS j FROM "Dispatch" d {} WHERE d.tenant_id=$1 AND d."flaggedAt" IS NOT NULL ORDER BY d."flaggedAt" DESC,d.id DESC"#,repo::COLS,repo::JOINS);
  let rows:Vec<(Value,)>=sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str())).bind(t).fetch_all(&mut *conn).await.map_err(repo::db_err)?;
  Ok::<_,ApiError>(Value::Array(rows.into_iter().map(|r|r.0).collect()))})).await?;
    Ok(Json(out))
}
pub async fn metrics(
    State(s): State<DispatchState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<DispatchQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    validate_dates(&q)?;
    let out=with_tenant(&s.db,t,ro(),|conn|Box::pin(async move{
  let fc=format!(r#"SELECT d.courier::text,count(*)::bigint FROM "Dispatch" d {} WHERE {} GROUP BY d.courier"#,repo::JOINS,repo::WHERE);
  let by_courier:Vec<(String,i64)>=q!(conn,fc.as_str(),t,repo::binds(&q,false));
  let fs=format!(r#"SELECT d.status::text,count(*)::bigint FROM "Dispatch" d {} WHERE {} GROUP BY d.status"#,repo::JOINS,repo::WHERE);
  let by_status:Vec<(String,i64)>=q!(conn,fs.as_str(),t,repo::binds(&q,false));
  let total:i64=by_status.iter().map(|r|r.1).sum();
  Ok::<_,ApiError>(json!({"total":total,"byCourier":by_courier.into_iter().map(|(courier,count)|json!({"courier":courier,"count":count})).collect::<Vec<_>>(),"byStatus":by_status.into_iter().map(|(status,count)|json!({"status":status,"count":count})).collect::<Vec<_>>()}))
 })).await?;
    Ok(Json(out))
}
pub async fn resolve_flagged(
    State(s): State<DispatchState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<ActionBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let action = d.action.unwrap_or_default();
    if !["accept", "accessories", "cancel"].contains(&action.as_str()) {
        return Err(ApiError::bad(
            "action must be one of the following values: accept, accessories, cancel",
        ));
    }
    let out=with_tenant(&s.db,t,TxOptions::default(),|conn|Box::pin(async move{
  let row:Option<(Option<String>,bool)>=sqlx::query_as(r#"SELECT notes,"flaggedAt" IS NOT NULL FROM "Dispatch" WHERE tenant_id=$1 AND id=$2"#).bind(t).bind(&id).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
  let (notes,flagged)=row.ok_or_else(||ApiError::not_found("Dispatch not found"))?;
  if !flagged{return Err(ApiError::bad("Dispatch is not flagged"));}
  if action=="cancel"{sqlx::query(r#"DELETE FROM "Dispatch" WHERE tenant_id=$1 AND id=$2"#).bind(t).bind(&id).execute(&mut *conn).await.map_err(repo::db_err)?;
   return Ok::<_,ApiError>(json!({"message":"Duplicate dispatch cancelled"}));}
  let tag=if action=="accessories"{"[Accessories]"}else{"[Accepted]"};
  let new_notes=match notes{Some(n)=>format!("{n}\n{tag}"),None=>tag.to_string()};
  let sql=format!(r#"UPDATE "Dispatch" d SET "flaggedAt"=NULL,notes=$3,"updatedAt"=(now() AT TIME ZONE 'UTC') FROM (SELECT 1) x LEFT JOIN "Order" o ON o.id=d."orderId" AND o.tenant_id=$1 LEFT JOIN "CustomerProfile" cp ON cp.id=o."customerId" AND cp.tenant_id=$1 WHERE d.tenant_id=$1 AND d.id=$2 RETURNING {} AS j"#,repo::COLS);
  // Simpler two-step fallback shape: update then re-read in same tx.
  let _=sql;
  sqlx::query(r#"UPDATE "Dispatch" SET "flaggedAt"=NULL,notes=$3,"updatedAt"=(now() AT TIME ZONE 'UTC') WHERE tenant_id=$1 AND id=$2"#).bind(t).bind(&id).bind(new_notes).execute(&mut *conn).await.map_err(repo::db_err)?;
  let sql=format!(r#"SELECT {} AS j FROM "Dispatch" d {} WHERE d.tenant_id=$1 AND d.id=$2"#,repo::COLS,repo::JOINS);
  let r:(Value,)=sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str())).bind(t).bind(&id).fetch_one(&mut *conn).await.map_err(repo::db_err)?;
  Ok::<_,ApiError>(r.0)})).await?;
    Ok(Json(out))
}
