//! Thin return handlers (Node returns.service.ts).
//! create/mark-received/mark-damaged (stock+money closures) honest 501.
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct ReturnsState {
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

pub async fn list(
    State(s): State<ReturnsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let page = q
        .page
        .as_deref()
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(1)
        .max(1);
    let limit = q
        .limit
        .as_deref()
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(20)
        .clamp(1, 100);
    let search = q
        .search
        .as_deref()
        .filter(|v| !v.is_empty())
        .map(|v| format!("%{}%", escape_like(v)));
    let from = q.date_from.as_deref().and_then(wall);
    let to = q.date_to.as_deref().and_then(wall);
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let where_sql = r#"r.tenant_id=$1::uuid
                AND ($2::text IS NULL OR r."orderId"=$2)
                AND ($3::text IS NULL OR r.status::text=$3)
                AND ($4::text IS NULL OR r.type::text=$4)
                AND ($5::text IS NULL OR r.source::text=$5)
                AND ($6::text IS NULL OR r.courier=$6)
                AND ($7::text IS NULL OR r."exchangeOrderId"=$7)
                AND ($8::text IS NULL OR r."createdAt" >= $8::timestamp)
                AND ($9::text IS NULL OR r."createdAt" <= $9::timestamp)
                AND ($10::text IS NULL OR r."displayId" ILIKE $10 ESCAPE '\')"#;
            let sql = format!(
                r#"SELECT ({} || jsonb_build_object('order',
                     CASE WHEN o.id IS NULL THEN NULL ELSE
                       jsonb_build_object('id',o.id,'displayId',o."displayId") END)) AS j
                   FROM "Return" r
                   LEFT JOIN "Order" o ON o.id=r."orderId" AND o.tenant_id=$1::uuid
                   WHERE {where_sql}
                   ORDER BY r."createdAt" DESC, r.id DESC LIMIT $11 OFFSET $12"#,
                repo::RETURN_JSON
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(q.order_id.as_deref().filter(|v| !v.is_empty()))
                .bind(q.status.as_deref().filter(|v| !v.is_empty()))
                .bind(q.return_type.as_deref().filter(|v| !v.is_empty()))
                .bind(q.source.as_deref().filter(|v| !v.is_empty()))
                .bind(q.courier.as_deref().filter(|v| !v.is_empty()))
                .bind(q.exchange_order_id.as_deref().filter(|v| !v.is_empty()))
                .bind(&from)
                .bind(&to)
                .bind(&search)
                .bind(limit)
                .bind((page - 1) * limit)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let count_sql = format!(r#"SELECT count(*)::text FROM "Return" r WHERE {where_sql}"#);
            let (total,): (String,) = sqlx::query_as(sqlx::AssertSqlSafe(count_sql.as_str()))
                .bind(t)
                .bind(q.order_id.as_deref().filter(|v| !v.is_empty()))
                .bind(q.status.as_deref().filter(|v| !v.is_empty()))
                .bind(q.return_type.as_deref().filter(|v| !v.is_empty()))
                .bind(q.source.as_deref().filter(|v| !v.is_empty()))
                .bind(q.courier.as_deref().filter(|v| !v.is_empty()))
                .bind(q.exchange_order_id.as_deref().filter(|v| !v.is_empty()))
                .bind(&from)
                .bind(&to)
                .bind(&search)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let rows: Vec<Value> = rows.into_iter().map(|x| x.0).collect();
            let received_ids: Vec<String> = rows
                .iter()
                .filter_map(|r| r["receivedById"].as_str().map(str::to_string))
                .collect();
            let order_ids: Vec<String> = rows
                .iter()
                .filter_map(|r| r["orderId"].as_str().map(str::to_string))
                .collect();
            let received = repo::received_by(conn, t, &received_ids).await?;
            let items = repo::order_items(conn, t, &order_ids).await?;
            let data: Vec<Value> = rows
                .into_iter()
                .map(|r| repo::attach(r, &received, &items))
                .collect();
            Ok::<_, ApiError>(json!({
                "data": data,
                "meta": {"total": total.parse::<i64>().unwrap_or(0),
                         "page": page, "limit": limit},
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn get_one(
    State(s): State<ReturnsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = p1.clone();
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT ({} || jsonb_build_object('order',
                     CASE WHEN o.id IS NULL THEN NULL ELSE jsonb_build_object(
                       'id',o.id,'displayId',o."displayId",'kind',o.kind::text,
                       'createdAt',to_char(o."createdAt",
                         'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                       'customerFirstName',o."customerFirstName",
                       'customerLastName',o."customerLastName",
                       'guestName',o."guestName",'customerPhone',o."customerPhone",
                       'guestPhone',o."guestPhone",
                       'secondaryPhone',o."secondaryPhone",
                       'customer',CASE WHEN c.id IS NULL THEN NULL ELSE
                         jsonb_build_object('id',c.id,'name',c.name,
                           'email',c.email,'phone',c.phone) END) END)) AS j
                   FROM "Return" r
                   LEFT JOIN "Order" o ON o.id=r."orderId" AND o.tenant_id=$1::uuid
                   LEFT JOIN "CustomerProfile" c ON c.id=o."customerId"
                     AND c.tenant_id=$1::uuid
                   WHERE r.tenant_id=$1::uuid AND r.id=$2 LIMIT 1"#,
                repo::RETURN_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let Some((mut row,)) = r else {
                return Ok::<_, ApiError>(None);
            };
            let received_ids: Vec<String> = row["receivedById"]
                .as_str()
                .map(|v| vec![v.to_string()])
                .unwrap_or_default();
            let order_ids: Vec<String> = row["orderId"]
                .as_str()
                .map(|v| vec![v.to_string()])
                .unwrap_or_default();
            let received = repo::received_by(conn, t, &received_ids).await?;
            let items = repo::order_items(conn, t, &order_ids).await?;
            row = repo::attach(row, &received, &items);
            // exchangeOrder + refund includes (Node get).
            row["exchangeOrder"] = match row["exchangeOrderId"].as_str() {
                Some(ex_id) => {
                    let ex: Option<(Value,)> = sqlx::query_as(
                        r#"SELECT jsonb_build_object('id',id,'displayId',"displayId") AS j
                           FROM "Order" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
                    )
                    .bind(t)
                    .bind(ex_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    ex.map(|x| x.0).unwrap_or(Value::Null)
                }
                None => Value::Null,
            };
            row["refund"] = match row["refundId"].as_str() {
                Some(refund_id) => {
                    let rf: Option<(Value,)> = sqlx::query_as(
                        r#"SELECT jsonb_build_object(
                             'tenantId',tenant_id,'id',id,'orderId',"orderId",
                             'amount',trim_scale(amount)::text,'reason',reason,
                             'status',status,'processedBy',"processedBy",
                             'processedAt',CASE WHEN "processedAt" IS NULL THEN NULL
                               ELSE to_char("processedAt",
                                 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
                             'notes',notes,'method',method,
                             'exchangeOrderId',"exchangeOrderId",
                             'sourcePaymentId',"sourcePaymentId",
                             'createdAt',to_char("createdAt",
                               'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                             'updatedAt',to_char("updatedAt",
                               'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS j
                           FROM "Refund" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
                    )
                    .bind(t)
                    .bind(refund_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    rf.map(|x| x.0).unwrap_or(Value::Null)
                }
                None => Value::Null,
            };
            Ok::<_, ApiError>(Some(row))
        })
    })
    .await?;
    out.map(Json)
        .ok_or_else(|| ApiError::not_found(format!("Return not found: {p1}")))
}

async fn update_fields(
    s: &ReturnsState,
    t: Uuid,
    id: &str,
    status: Option<&str>,
    refund_id: Option<&str>,
) -> Result<Value, ApiError> {
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        let id = id.to_string();
        let status = status.map(str::to_string);
        let refund_id = refund_id.map(str::to_string);
        Box::pin(async move {
            let sql = format!(
                r#"UPDATE "Return" AS r SET
                     status=CASE WHEN $3::text IS NULL THEN r.status
                                 ELSE $3::"ReturnStatus" END,
                     "refundId"=CASE WHEN $4::text IS NULL THEN r."refundId"
                                     ELSE $4 END,
                     "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE r.tenant_id=$1::uuid AND r.id=$2 RETURNING {} AS j"#,
                repo::RETURN_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .bind(&status)
                .bind(&refund_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found(format!("Return not found: {id}")))
        })
    })
    .await
}

pub async fn link_refund(
    State(s): State<ReturnsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Json(dto): Json<LinkRefundBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let refund_id = dto
        .refund_id
        .filter(|v| Uuid::parse_str(v).is_ok())
        .ok_or_else(|| ApiError::bad("refundId must be a UUID"))?;
    // Node load(id) then refund existence, exact messages.
    let exists = with_tenant(&s.db, t, ro(), |conn| {
        let p1 = p1.clone();
        let refund_id = refund_id.clone();
        Box::pin(async move {
            let ret: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "Return" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if ret.is_none() {
                return Err(ApiError::not_found(format!("Return not found: {p1}")));
            }
            let refund: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "Refund" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&refund_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(refund.is_some())
        })
    })
    .await?;
    if !exists {
        return Err(ApiError::not_found(format!(
            "Refund not found: {refund_id}"
        )));
    }
    Ok(Json(
        update_fields(&s, t, &p1, None, Some(&refund_id)).await?,
    ))
}

pub async fn close(
    State(s): State<ReturnsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let status = with_tenant(&s.db, t, ro(), |conn| {
        let p1 = p1.clone();
        Box::pin(async move {
            let r: Option<(String,)> = sqlx::query_as(
                r#"SELECT status::text FROM "Return"
                   WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.map(|x| x.0))
        })
    })
    .await?;
    match status.as_deref() {
        None => Err(ApiError::not_found(format!("Return not found: {p1}"))),
        Some("CLOSED") => Err(ApiError::bad("Return is already CLOSED")),
        Some(_) => Ok(Json(update_fields(&s, t, &p1, Some("CLOSED"), None).await?)),
    }
}

pub async fn create() -> HandlerResult {
    Err(ApiError::not_implemented(
        "not yet ported (wave 11 returns: create guard/adjustments money closure)",
    ))
}
pub async fn mark_received() -> HandlerResult {
    Err(ApiError::not_implemented(
        "not yet ported (wave 11 returns: mark-received restock/dispatch closure)",
    ))
}
pub async fn mark_damaged() -> HandlerResult {
    Err(ApiError::not_implemented(
        "not yet ported (wave 11 returns: mark-damaged stock write-off closure)",
    ))
}
