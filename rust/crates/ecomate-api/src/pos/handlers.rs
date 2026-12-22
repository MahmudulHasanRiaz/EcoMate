//! POS handlers: sessions/customers/products/stock/transfer
//! SQL legs; sale-create tx (stock+journal+commission)
//! validate-then-501 honest, never fake PAID order.
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::http::HeaderMap;
use ecomate_db::{DbPool, with_tenant};
use ecomate_domain::pos::{PosPayment, SaleLine, sale_totals, validate_payments_exact};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use std::str::FromStr;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct PosState {
    pub db: Arc<DbPool>,
}

fn session_header(headers: &HeaderMap) -> Result<String, ApiError> {
    headers
        .get("x-pos-session-id")
        .and_then(|v| v.to_str().ok())
        .filter(|v| !v.is_empty())
        .map(str::to_string)
        .ok_or_else(|| ApiError::bad("POS session required (x-pos-session-id header)"))
}

const SESSION_J: &str = "((to_jsonb(s)-'tenant_id')||jsonb_build_object('tenantId',s.tenant_id::text,\
'openingBalance',s.\"openingBalance\"::text,'closingBalance',s.\"closingBalance\"::text,\
'expectedBalance',s.\"expectedBalance\"::text,'status',s.status::text))";

pub async fn session_open(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(d): Json<OpenSessionDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let cashier = user.map(|Extension(u)| u.user_id).unwrap_or_default();
    let showroom_id = d.showroom_id.clone().unwrap_or_default();
    let opening = dec_text(&d.opening_balance).unwrap_or_else(|| "0".into());
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
                .bind(format!("pos-session-open:{t}:{cashier}:{showroom_id}"))
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let active: Option<(String,)> = sqlx::query_as(
                "SELECT id FROM \"PosSession\" WHERE tenant_id=$1::uuid \
                 AND \"cashierId\"=$2 AND \"showroomId\"=$3 AND status::text='open' LIMIT 1",
            )
            .bind(t)
            .bind(&cashier)
            .bind(&showroom_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if active.is_some() {
                return Err(ApiError::bad(
                    "Active session already exists for this showroom",
                ));
            }
            let wh_sql = format!(
                "SELECT {} AS j, w.type::text AS ty FROM \"Warehouse\" w \
                 WHERE w.tenant_id=$1::uuid AND w.id=$2",
                repo::jrow("w")
            );
            let wh: Option<(Value, String)> = sqlx::query_as(sqlx::AssertSqlSafe(wh_sql.as_str()))
                .bind(t)
                .bind(&showroom_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let (showroom, ty) = wh.ok_or_else(|| ApiError::bad("Invalid showroom"))?;
            if ty != "showroom" {
                return Err(ApiError::bad("Invalid showroom"));
            }
            let new_id = repo::new_id();
            sqlx::query(
                "INSERT INTO \"PosSession\" (tenant_id,id,\"showroomId\",\"cashierId\",\
                 \"openingBalance\",status,\"openedAt\",\"createdAt\",\"updatedAt\") \
                 VALUES ($1::uuid,$2,$3,$4,$5::numeric,'open',now(),now(),now())",
            )
            .bind(t)
            .bind(&new_id)
            .bind(&showroom_id)
            .bind(&cashier)
            .bind(&opening)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let sql = format!(
                "SELECT {SESSION_J} AS j FROM \"PosSession\" s \
                 WHERE s.tenant_id=$1::uuid AND s.id=$2"
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&new_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let mut v = row.map(|r| r.0).unwrap_or(Value::Null);
            if let Some(o) = v.as_object_mut() {
                o.insert("showroom".into(), showroom);
            }
            Ok::<_, ApiError>(v)
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn session_active(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Query(q): Query<ActiveQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let cashier = user.map(|Extension(u)| u.user_id).unwrap_or_default();
    let showroom_id = q.showroom_id.clone().unwrap_or_default();
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT ({SESSION_J}||jsonb_build_object('showroom',\
                 CASE WHEN w.id IS NULL THEN NULL ELSE {} END)) AS j \
                 FROM \"PosSession\" s LEFT JOIN \"Warehouse\" w \
                   ON w.id=s.\"showroomId\" AND w.tenant_id=$1::uuid \
                 WHERE s.tenant_id=$1::uuid AND s.\"cashierId\"=$2 \
                   AND s.\"showroomId\"=$3 AND s.status::text='open' \
                 ORDER BY s.\"openedAt\" DESC LIMIT 1",
                repo::jrow("w")
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&cashier)
                .bind(&showroom_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0).unwrap_or(Value::Null))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn session_close(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(d): Json<CloseSessionDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let cashier = user.map(|Extension(u)| u.user_id).unwrap_or_default();
    let closing = dec_text(&d.closing_balance).unwrap_or_else(|| "0".into());
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let found: Option<(String,)> = sqlx::query_as(
                "SELECT \"openingBalance\"::text FROM \"PosSession\" \
                 WHERE tenant_id=$1::uuid AND id=$2 AND \"cashierId\"=$3 \
                   AND status::text='open' FOR UPDATE",
            )
            .bind(t)
            .bind(&id)
            .bind(&cashier)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (opening,) =
                found.ok_or_else(|| ApiError::not_found("Active session not found"))?;
            let (paid,): (String,) = sqlx::query_as(
                "SELECT COALESCE(SUM(total),0)::text FROM \"Order\" \
                 WHERE tenant_id=$1::uuid AND \"posSessionId\"=$2 \
                   AND \"paymentStatus\"::text='PAID'",
            )
            .bind(t)
            .bind(&id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let expected = (Decimal::from_str(&opening).unwrap_or_default()
                + Decimal::from_str(&paid).unwrap_or_default())
            .round_dp(2)
            .to_string();
            sqlx::query(
                "UPDATE \"PosSession\" SET status='closed',\"closingBalance\"=$3::numeric,\
                 \"expectedBalance\"=$4::numeric,notes=COALESCE($5,notes),\
                 \"closedAt\"=now(),\"updatedAt\"=now() \
                 WHERE tenant_id=$1::uuid AND id=$2 AND status::text='open'",
            )
            .bind(t)
            .bind(&id)
            .bind(&closing)
            .bind(&expected)
            .bind(&d.notes)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let sql = format!(
                "SELECT {SESSION_J} AS j FROM \"PosSession\" s \
                 WHERE s.tenant_id=$1::uuid AND s.id=$2"
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            row.map(|r| r.0)
                .ok_or_else(|| ApiError::not_found("Active session not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn session_orders(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT ({}||jsonb_build_object(\
                 'items',COALESCE((SELECT jsonb_agg({} ORDER BY i.\"createdAt\") \
                   FROM \"OrderItem\" i WHERE i.tenant_id=$1::uuid AND i.\"orderId\"=o.id),'[]'::jsonb),\
                 'payments',COALESCE((SELECT jsonb_agg({} ORDER BY p.\"createdAt\") \
                   FROM \"OrderPayment\" p WHERE p.tenant_id=$1::uuid AND p.\"orderId\"=o.id),'[]'::jsonb))) AS j \
                 FROM \"Order\" o WHERE o.tenant_id=$1::uuid AND o.\"posSessionId\"=$2 \
                   AND o.\"trashedAt\" IS NULL ORDER BY o.\"createdAt\" DESC",
                repo::jrow("o"),
                repo::jrow("i"),
                repo::jrow("p")
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(Value::Array(rows.into_iter().map(|r| r.0).collect()))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn customer_find(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<CustomerQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let phone = q.phone.clone().unwrap_or_default();
    if phone.is_empty() {
        return Err(ApiError::bad("Phone required"));
    }
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            // Member exclusion leg (central auth) not wired:
            // candidates only, named in coverage doc.
            let sql = format!(
                "SELECT {} AS j FROM \"User\" u WHERE u.tenant_id=$1::uuid \
                 AND u.\"phoneNumber\"=$2 ORDER BY u.\"createdAt\" ASC LIMIT 1",
                repo::jrow("u")
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&phone)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0).unwrap_or(Value::Null))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn customer_quick(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    Json(d): Json<QuickCustomerDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let phone = d.phone_number.clone().unwrap_or_default();
    if phone.is_empty() {
        return Err(ApiError::bad("Phone required"));
    }
    let digits: String = phone.chars().filter(|c| c.is_ascii_digit()).collect();
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT {} AS j FROM \"User\" u WHERE u.tenant_id=$1::uuid \
                 AND u.\"phoneNumber\"=$2 ORDER BY u.\"createdAt\" ASC LIMIT 1",
                repo::jrow("u")
            );
            let existing: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&phone)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            if let Some((v,)) = existing {
                return Ok::<_, ApiError>(v);
            }
            let new_id = repo::new_id();
            sqlx::query(
                "INSERT INTO \"User\" (tenant_id,id,\"firstName\",\"lastName\",username,email,\
                 \"phoneNumber\",\"createdAt\",\"updatedAt\") \
                 VALUES ($1::uuid,$2,$3,'',$4,$5,$6,now(),now())",
            )
            .bind(t)
            .bind(&new_id)
            .bind(d.first_name.as_deref().unwrap_or(&phone))
            .bind(format!("cust_{digits}"))
            .bind(format!("{digits}@pos.local"))
            .bind(&phone)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&phone)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok(row.map(|r| r.0).unwrap_or(Value::Null))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn products_list(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ProductListQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let pg: i64 = q
        .page
        .as_deref()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1)
        .max(1);
    let per: i64 = q
        .per_page
        .as_deref()
        .and_then(|v| v.parse().ok())
        .unwrap_or(20)
        .clamp(1, 100);
    let pat = q
        .search
        .as_ref()
        .map(|x| format!("%{}%", repo::escape_like(x)));
    let (cat, barcode, showroom) = (
        q.category_id.clone(),
        q.barcode.clone(),
        q.showroom_id.clone(),
    );
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT ({}||jsonb_build_object('price',p.price::text,\
                 'showroomStock',COALESCE((SELECT sum(pi.quantity-pi.\"reservedQuantity\") \
                   FROM \"PhysicalInventory\" pi WHERE pi.tenant_id=$1::uuid \
                     AND pi.\"productId\"=p.id AND ($5::text IS NULL OR pi.\"warehouseId\"=$5)),0))) AS j, \
                 count(*) OVER() AS total \
                 FROM \"Product\" p WHERE p.tenant_id=$1::uuid \
                 AND ($2::text IS NULL OR p.name ILIKE $2 ESCAPE '\\' OR p.sku ILIKE $2 ESCAPE '\\') \
                 AND ($3::text IS NULL OR p.\"categoryId\"=$3) \
                 AND ($4::text IS NULL OR p.barcode=$4 OR p.sku=$4) \
                 ORDER BY p.name ASC, p.id ASC LIMIT $6 OFFSET $7",
                repo::jrow("p")
            );
            let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(pat)
                .bind(cat)
                .bind(barcode)
                .bind(showroom)
                .bind(per)
                .bind((pg - 1) * per)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let total = rows.first().map(|r| r.1).unwrap_or(0);
            Ok::<_, ApiError>(json!({"data":rows.into_iter().map(|r|r.0).collect::<Vec<_>>(),
                "meta":repo::meta(total,pg,per)}))
        })
    })
    .await?;
    Ok(Json(out))
}

async fn availability(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    product_id: &str,
    variant_id: &Option<String>,
    showroom_id: &str,
) -> Result<Value, ApiError> {
    let mode: Option<(Option<String>,)> = sqlx::query_as(
        "SELECT \"availabilityMode\"::text FROM \"Product\" \
         WHERE tenant_id=$1::uuid AND id=$2",
    )
    .bind(t)
    .bind(product_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let mode = mode
        .and_then(|r| r.0)
        .unwrap_or_else(|| "MANAGED_STOCK".into());
    let (stock, reserved): (i64, i64) = match mode.as_str() {
        "ALWAYS_IN_STOCK" => (999_999, 0),
        "ALWAYS_OUT_OF_STOCK" => (0, 0),
        "MANAGED_STOCK" => {
            let row: (i64, i64) = sqlx::query_as(
                "SELECT COALESCE(sum(quantity),0)::bigint, \
                 COALESCE(sum(\"reservedQuantity\"),0)::bigint \
                 FROM \"ManagedStock\" WHERE tenant_id=$1::uuid AND \"productId\"=$2 \
                 AND ($3::text IS NULL OR \"variantId\"=$3)",
            )
            .bind(t)
            .bind(product_id)
            .bind(variant_id)
            .fetch_one(&mut *conn)
            .await
            .unwrap_or((0, 0));
            row
        }
        _ => {
            let row: (i64, i64) = sqlx::query_as(
                "SELECT COALESCE(sum(quantity),0)::bigint, \
                 COALESCE(sum(\"reservedQuantity\"),0)::bigint \
                 FROM \"PhysicalInventory\" WHERE tenant_id=$1::uuid AND \"productId\"=$2 \
                 AND \"warehouseId\"=$3 AND ($4::text IS NULL OR \"variantId\"=$4)",
            )
            .bind(t)
            .bind(product_id)
            .bind(showroom_id)
            .bind(variant_id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            row
        }
    };
    let network: Vec<Value> = if mode == "INVENTORY_CONTROLLED" {
        let rows: Vec<(Value,)> = sqlx::query_as(
            "SELECT jsonb_build_object('warehouseId',pi.\"warehouseId\",'warehouseName',w.name,\
             'stock',sum(pi.quantity),'reserved',sum(pi.\"reservedQuantity\"),\
             'available',sum(pi.quantity-pi.\"reservedQuantity\")) AS j \
             FROM \"PhysicalInventory\" pi LEFT JOIN \"Warehouse\" w \
               ON w.id=pi.\"warehouseId\" AND w.tenant_id=$1::uuid \
             WHERE pi.tenant_id=$1::uuid AND pi.\"productId\"=$2 \
               AND pi.\"warehouseId\"<>$3 AND ($4::text IS NULL OR pi.\"variantId\"=$4) \
             GROUP BY pi.\"warehouseId\",w.name \
             HAVING sum(pi.quantity-pi.\"reservedQuantity\")>0",
        )
        .bind(t)
        .bind(product_id)
        .bind(showroom_id)
        .bind(variant_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        rows.into_iter().map(|r| r.0).collect()
    } else {
        Vec::new()
    };
    Ok(json!({"productId":product_id,"variantId":variant_id,
        "currentShowroom":{"warehouseId":showroom_id,"stock":stock,
            "reserved":reserved,"available":stock-reserved},
        "network":network}))
}

pub async fn product_availability(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Query(q): Query<AvailabilityQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let showroom = q.showroom_id.clone().unwrap_or_default();
    if showroom.is_empty() {
        return Err(ApiError::bad("showroomId required"));
    }
    let variant = q.variant_id.clone();
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move { availability(conn, t, &id, &variant, &showroom).await })
    })
    .await?;
    Ok(Json(out))
}

pub async fn validate_stock(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    headers: HeaderMap,
    Json(d): Json<ValidateStockDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let session_id = session_header(&headers)?;
    let items = d.items.unwrap_or_default();
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let showroom = repo::session_showroom(conn, t, &session_id).await?;
            let mut results = Vec::new();
            let mut all_valid = true;
            for item in &items {
                let product_id = match (&item.product_id, &item.variant_id) {
                    (Some(p), _) => Some(p.clone()),
                    (None, Some(v)) => {
                        let row: Option<(String,)> = sqlx::query_as(
                            "SELECT \"productId\" FROM \"ProductVariant\" \
                             WHERE tenant_id=$1::uuid AND id=$2",
                        )
                        .bind(t)
                        .bind(v)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                        row.map(|r| r.0)
                    }
                    _ => None,
                };
                let qty = item.quantity.unwrap_or(0);
                let avail = match &product_id {
                    Some(pid) => availability(conn, t, pid, &item.variant_id, &showroom).await?,
                    None => json!({"currentShowroom":{"stock":0,"reserved":0,"available":0}}),
                };
                let available = avail["currentShowroom"]["available"].as_i64().unwrap_or(0);
                let valid = available >= qty;
                if !valid {
                    all_valid = false;
                }
                results.push(json!({"productId":product_id,"variantId":item.variant_id,
                    "requestedQuantity":qty,"currentStock":avail["currentShowroom"]["stock"],
                    "currentAvailable":available,"valid":valid,
                    "reason":if valid {Value::Null} else {json!("Insufficient stock")}}));
            }
            Ok::<_, ApiError>(json!({"valid":all_valid,"items":results}))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn order_get(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let session_id = session_header(&headers)?;
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let showroom = repo::session_showroom(conn, t, &session_id).await?;
            let sql = format!(
                "SELECT ({}||jsonb_build_object(\
                 'items',COALESCE((SELECT jsonb_agg(({}||jsonb_build_object(\
                   'product',CASE WHEN pr.id IS NULL THEN NULL ELSE jsonb_build_object('name',pr.name,'sku',pr.sku) END)) \
                   ORDER BY i.\"createdAt\") FROM \"OrderItem\" i \
                   LEFT JOIN \"Product\" pr ON pr.id=i.\"productId\" AND pr.tenant_id=$1::uuid \
                   WHERE i.tenant_id=$1::uuid AND i.\"orderId\"=o.id),'[]'::jsonb),\
                 'payments',COALESCE((SELECT jsonb_agg({} ORDER BY p.\"createdAt\") \
                   FROM \"OrderPayment\" p WHERE p.tenant_id=$1::uuid AND p.\"orderId\"=o.id),'[]'::jsonb),\
                 'status',CASE WHEN st.id IS NULL THEN NULL ELSE jsonb_build_object('name',st.name) END)) AS j \
                 FROM \"Order\" o \
                 LEFT JOIN \"PosSession\" ps ON ps.id=o.\"posSessionId\" AND ps.tenant_id=$1::uuid \
                 LEFT JOIN \"OrderStatus\" st ON st.id=o.\"statusId\" AND st.tenant_id=$1::uuid \
                 WHERE o.tenant_id=$1::uuid AND o.id=$2 AND o.source::text='POS' \
                   AND o.\"trashedAt\" IS NULL AND ps.\"showroomId\"=$3",
                repo::jrow("o"),
                repo::jrow("i"),
                repo::jrow("p")
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .bind(&showroom)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            row.map(|r| r.0)
                .ok_or_else(|| ApiError::not_found("POS order not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn transfer_create(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    headers: HeaderMap,
    Json(d): Json<TransferDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let session_id = session_header(&headers)?;
    let cashier = user.map(|Extension(u)| u.user_id).unwrap_or_default();
    let items = d.items.unwrap_or_default();
    if items.is_empty() {
        return Err(ApiError::bad("items required"));
    }
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let showroom = repo::session_showroom(conn, t, &session_id).await?;
            for item in &items {
                let pid = item.product_id.clone().unwrap_or_default();
                let src = item.source_warehouse_id.clone().unwrap_or_default();
                let qty = item.quantity.unwrap_or(0);
                let (available,): (i64,) = sqlx::query_as(
                    "SELECT COALESCE(sum(quantity-\"reservedQuantity\"),0)::bigint \
                     FROM \"PhysicalInventory\" WHERE tenant_id=$1::uuid \
                     AND \"productId\"=$2 AND \"warehouseId\"=$3 \
                     AND ($4::text IS NULL OR \"variantId\"=$4)",
                )
                .bind(t)
                .bind(&pid)
                .bind(&src)
                .bind(&item.variant_id)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if available < qty {
                    return Err(ApiError::bad(format!(
                        "Insufficient stock at source warehouse for product {pid}"
                    )));
                }
            }
            let header_id = repo::new_id();
            sqlx::query(
                "INSERT INTO \"StockTransfer\" (tenant_id,id,\"fromWarehouseId\",\
                 \"toWarehouseId\",status,\"requestedById\",\"orderId\",\
                 \"createdAt\",\"updatedAt\") \
                 VALUES ($1::uuid,$2,$3,$4,'REQUESTED',$5,$6,now(),now())",
            )
            .bind(t)
            .bind(&header_id)
            .bind(items[0].source_warehouse_id.clone())
            .bind(&showroom)
            .bind(&cashier)
            .bind(&d.order_id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            for item in &items {
                sqlx::query(
                    "INSERT INTO \"StockTransferItem\" (tenant_id,id,\"transferId\",\
                     \"productId\",\"variantId\",quantity,\"createdAt\",\"updatedAt\") \
                     VALUES ($1::uuid,$2,$3,$4,$5,$6,now(),now())",
                )
                .bind(t)
                .bind(repo::new_id())
                .bind(&header_id)
                .bind(&item.product_id)
                .bind(&item.variant_id)
                .bind(item.quantity.unwrap_or(0))
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            }
            let sql = format!(
                "SELECT ({}||jsonb_build_object('items',COALESCE((\
                 SELECT jsonb_agg({}) FROM \"StockTransferItem\" i \
                 WHERE i.tenant_id=$1::uuid AND i.\"transferId\"=h.id),'[]'::jsonb))) AS j \
                 FROM \"StockTransfer\" h WHERE h.tenant_id=$1::uuid AND h.id=$2",
                repo::jrow("h"),
                repo::jrow("i")
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&header_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0).unwrap_or(Value::Null))
        })
    })
    .await?;
    Ok(Json(out))
}

/// Sale create: exact maths + full-discount guard real;
/// stock/order/payment/journal/commission tx leg honest 501.
pub async fn order_create(
    State(_s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    headers: HeaderMap,
    Json(d): Json<PosOrderDto>,
) -> HandlerResult {
    let _t = repo::tenant(&ctx)?;
    let _session = session_header(&headers)?;
    let discount = dec_text(&d.discount).unwrap_or_else(|| "0".into());
    if d.discount_type.as_deref() == Some("percentage") && discount == "100" {
        let allowed = user
            .as_ref()
            .map(|Extension(u)| {
                u.permissions.iter().any(|p| p == "apply_discounts")
                    || matches!(
                        u.role,
                        crate::guard::UserRole::Admin | crate::guard::UserRole::Superadmin
                    )
            })
            .unwrap_or(false);
        if !allowed {
            return Err(ApiError::forbidden(
                "A full discount needs an admin or the Apply Discounts permission",
            ));
        }
    }
    let items = d.items.unwrap_or_default();
    if items.is_empty() {
        return Err(ApiError::bad("items must contain at least 1 element"));
    }
    let mut lines = Vec::new();
    for item in &items {
        let price = dec_text(&item.price).unwrap_or_else(|| "0".into());
        let line_discount = dec_text(&item.discount).unwrap_or_else(|| "0".into());
        lines.push(SaleLine {
            item_id: item
                .product_id
                .clone()
                .or_else(|| item.variant_id.clone())
                .unwrap_or_default(),
            unit_price: Decimal::from_str(&price)
                .map_err(|_| ApiError::bad("price must be a valid decimal"))?,
            quantity: item.quantity.unwrap_or(0),
            discount: Decimal::from_str(&line_discount)
                .map_err(|_| ApiError::bad("discount must be a valid decimal"))?,
        });
    }
    let order_discount = if d.discount_type.as_deref() == Some("percentage") {
        Decimal::ZERO
    } else {
        Decimal::from_str(&discount)
            .map_err(|_| ApiError::bad("discount must be a valid decimal"))?
    };
    let totals = sale_totals(&lines, order_discount).map_err(|e| ApiError::bad(e.to_string()))?;
    let mut payments = Vec::new();
    for p in d.payments.as_deref().unwrap_or(&[]) {
        payments.push(PosPayment {
            method: p.method.clone().unwrap_or_default(),
            amount: Decimal::from_str(&dec_text(&p.amount).unwrap_or_else(|| "0".into()))
                .map_err(|_| ApiError::bad("amount must be a valid decimal"))?,
        });
    }
    validate_payments_exact(&payments, totals.total).map_err(|e| ApiError::bad(e.to_string()))?;
    Err(ApiError::not_yet(
        "pos sale-create tx leg (stock deduct + order/payment/journal/commission)",
    ))
}
