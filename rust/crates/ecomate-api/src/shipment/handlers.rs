//! Thin shipment handlers (Node shipment.service.ts).
use super::dto::*;
use super::repo;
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
pub struct ShipmentState {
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

/// Node service adds allowedTransitions to every shipment row.
fn with_transitions(mut row: Value) -> Value {
    let status = row
        .get("status")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    if let Value::Object(ref mut o) = row {
        o.insert(
            "allowedTransitions".into(),
            json!(allowed_transitions(status.as_deref())),
        );
    }
    row
}

#[derive(Debug, Default, Deserialize)]
pub struct ListQuery {
    pub page: Option<String>,
    #[serde(rename = "perPage")]
    pub per_page: Option<String>,
    pub search: Option<String>,
    pub courier: Option<String>,
    pub status: Option<String>,
}

pub async fn find_all(
    State(s): State<ShipmentState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // Node: page = parseInt || 1 (NaN/0 -> 1, negative kept);
    // perPage = min(100, max(1, floor(perPage ?? 10) || 10)).
    let page = match parse_int_js(q.page.as_deref()) {
        Some(0) | None => 1,
        Some(p) => p,
    };
    let per_page = match parse_int_js(q.per_page.as_deref()) {
        Some(0) | None => 10,
        Some(p) => p.clamp(1, 100),
    };
    let search = q.search.filter(|v| !v.is_empty());
    let courier = q.courier.filter(|v| !v.is_empty());
    let status = q.status.filter(|v| !v.is_empty());
    let (data, total) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            // $1 tenant, $2 search, $3 courier, $4 status,
            // $5 limit, $6 offset. ILIKE escaped (Node repo).
            let where_sql = r#"s.tenant_id=$1::uuid
              AND ($2::text IS NULL OR s."trackingNo" ILIKE $2 ESCAPE '\'
                   OR s."orderId" ILIKE $2 ESCAPE '\')
              AND ($3::text IS NULL OR s.courier ILIKE $3 ESCAPE '\')
              AND ($4::text IS NULL OR s.status=$4)"#;
            let search_pat = search
                .as_deref()
                .map(|v| format!("%{}%", repo::escape_like(v)));
            let courier_pat = courier
                .as_deref()
                .map(|v| format!("%{}%", repo::escape_like(v)));
            let sql = format!(
                r#"SELECT {} AS j, count(*) OVER ()::bigint AS total
                   FROM "Shipment" s WHERE {where_sql}
                   ORDER BY s."createdAt" DESC, s.id ASC
                   LIMIT $5 OFFSET $6"#,
                repo::hydrated_json()
            );
            let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&search_pat)
                .bind(&courier_pat)
                .bind(&status)
                .bind(per_page)
                .bind((page - 1) * per_page)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            if let Some(first) = rows.first() {
                let total = first.1;
                let data: Vec<Value> = rows.into_iter().map(|r| with_transitions(r.0)).collect();
                return Ok::<_, ApiError>((data, total));
            }
            let count_sql =
                format!(r#"SELECT count(*)::bigint FROM "Shipment" s WHERE {where_sql}"#);
            let count: (i64,) = sqlx::query_as(sqlx::AssertSqlSafe(count_sql.as_str()))
                .bind(t)
                .bind(&search_pat)
                .bind(&courier_pat)
                .bind(&status)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok((Vec::new(), count.0))
        })
    })
    .await?;
    let total_pages = (total as f64 / per_page as f64).ceil() as i64;
    Ok(Json(json!({
        "data": data,
        "meta": {"total": total, "page": page, "perPage": per_page,
                 "totalPages": total_pages}
    })))
}

pub async fn find_by_order_id(
    State(s): State<ShipmentState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} AS j FROM "Shipment" s
                   WHERE s.tenant_id=$1::uuid AND s."orderId"=$2 LIMIT 1"#,
                repo::hydrated_json()
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&p1)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.map(|x| x.0))
        })
    })
    .await?;
    row.map(|r| Json(with_transitions(r)))
        .ok_or_else(|| ApiError::not_found("Shipment not found for this order"))
}

/// Node createOrUpdate: order must exist (not trashed), status
/// transition validated against existing row (FOR UPDATE),
/// upsert on ("orderId") with tenant-guarded DO UPDATE; a
/// cross-tenant conflict yields 0 rows -> Node P2002 raw (500).
pub async fn create_or_update(
    State(s): State<ShipmentState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Json(dto): Json<ShipmentBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    validate(&dto)?;
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let order: Option<(String,)> = sqlx::query_as(
                r#"SELECT o.id FROM "Order" o
                   WHERE o.tenant_id=$1::uuid AND o.id=$2
                     AND o."trashedAt" IS NULL LIMIT 1"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if order.is_none() {
                return Err(ApiError::not_found("Order not found"));
            }
            let existing: Option<(String, Option<String>)> = sqlx::query_as(
                r#"SELECT s.id, s.status FROM "Shipment" s
                   WHERE s.tenant_id=$1::uuid AND s."orderId"=$2
                   LIMIT 1 FOR UPDATE"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if let Some(Some(to)) = &dto.status
                && let Some((_, from)) = &existing
                && !is_valid_transition(from.as_deref(), to)
            {
                return Err(ApiError::bad(format!(
                    "Cannot transition shipment from '{}' to '{}'",
                    from.as_deref().unwrap_or_default(),
                    to
                )));
            }
            // Present fields only (Node strips undefined): absent =
            // DB default on insert / untouched on update.
            let fields: [(&str, &Option<Option<String>>); 3] = [
                ("\"trackingNo\"", &dto.tracking_no),
                ("courier", &dto.courier),
                ("status", &dto.status),
            ];
            let mut cols = vec!["tenant_id", "id", "\"orderId\""];
            let mut vals = vec!["$1".to_string(), "$2".into(), "$3".into()];
            let mut sets: Vec<String> = Vec::new();
            let mut binds: Vec<Option<String>> = Vec::new();
            for (col, v) in fields {
                if let Some(value) = v {
                    binds.push(value.clone());
                    cols.push(col);
                    vals.push(format!("${}", binds.len() + 3));
                    sets.push(format!("{col}=EXCLUDED.{col}"));
                }
            }
            cols.push("\"createdAt\"");
            cols.push("\"updatedAt\"");
            vals.push("(now() AT TIME ZONE 'UTC')".into());
            vals.push("(now() AT TIME ZONE 'UTC')".into());
            sets.push("\"updatedAt\"=(now() AT TIME ZONE 'UTC')".into());
            let sql = format!(
                r#"INSERT INTO "Shipment" AS s ({}) VALUES ({})
                   ON CONFLICT ("orderId") DO UPDATE
                   SET {} WHERE s.tenant_id=$1::uuid
                   RETURNING s.id"#,
                cols.join(","),
                vals.join(","),
                sets.join(",")
            );
            let mut query = sqlx::query_as::<_, (String,)>(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&p1);
            for b in &binds {
                query = query.bind(b);
            }
            let saved: Option<(String,)> = query
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let (id,) = saved.ok_or_else(|| ApiError(HttpError::internal()))?;
            let hydrated = repo::hydrate_by_id(conn, t, &id).await?;
            hydrated.ok_or_else(|| ApiError(HttpError::internal()))
        })
    })
    .await?;
    Ok(Json(with_transitions(row)))
}
