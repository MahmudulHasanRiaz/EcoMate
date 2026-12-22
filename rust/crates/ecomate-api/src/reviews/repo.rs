//! Review SQL (Node reviews-drizzle.repository.ts; search leg
//! from the service Prisma where, same shape).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "reviews query failed");
    ApiError(HttpError::internal())
}

/// Public shape: mobile/tenantId never selected (Node PUBLIC select).
pub(super) const PUBLIC_JSON: &str = concat!(
    "jsonb_build_object('id',r.id,'productId',r.\"productId\",",
    "'customerName',r.\"customerName\",'rating',r.rating,'text',r.text,",
    "'approved',r.approved,'createdAt',to_char(r.created_at,",
    "'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))"
);
/// Full row (admin/write RETURNING), Prisma model order.
pub(super) const FULL_JSON: &str = concat!(
    "jsonb_build_object('tenantId',r.tenant_id,'id',r.id,",
    "'productId',r.\"productId\",'customerName',r.\"customerName\",",
    "'rating',r.rating,'text',r.text,'mobile',r.mobile,",
    "'approved',r.approved,'createdAt',to_char(r.created_at,",
    "'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))"
);
const PRODUCT_JSON: &str = concat!(
    "jsonb_build_object('id',p.id,'name',p.name,'slug',p.slug,",
    "'images',p.images)"
);
const PRODUCT_JOIN: &str =
    "JOIN \"Product\" p ON p.id = r.\"productId\" AND p.tenant_id = r.tenant_id";

pub(super) fn escape_like(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

async fn rows(
    conn: &mut PgConnection,
    sql: String,
    binds: Vec<Bind>,
) -> Result<Vec<Value>, ApiError> {
    let mut q = sqlx::query_as::<_, (Value,)>(sqlx::AssertSqlSafe(sql.as_str()));
    for b in binds {
        q = match b {
            Bind::Uuid(v) => q.bind(v),
            Bind::Text(v) => q.bind(v),
            Bind::Bool(v) => q.bind(v),
            Bind::Int(v) => q.bind(v),
        };
    }
    let r = q.fetch_all(&mut *conn).await.map_err(db_err)?;
    Ok(r.into_iter().map(|x| x.0).collect())
}

pub(super) enum Bind {
    Uuid(Uuid),
    Text(String),
    Bool(bool),
    Int(i64),
}

async fn count(conn: &mut PgConnection, sql: String, binds: Vec<Bind>) -> Result<i64, ApiError> {
    let mut q = sqlx::query_as::<_, (String,)>(sqlx::AssertSqlSafe(sql.as_str()));
    for b in binds {
        q = match b {
            Bind::Uuid(v) => q.bind(v),
            Bind::Text(v) => q.bind(v),
            Bind::Bool(v) => q.bind(v),
            Bind::Int(v) => q.bind(v),
        };
    }
    let r: Option<(String,)> = q.fetch_optional(&mut *conn).await.map_err(db_err)?;
    Ok(r.and_then(|x| x.0.parse().ok()).unwrap_or(0))
}

/// Returns None when the slug has no product (service 404s).
pub(super) async fn by_product_slug(
    conn: &mut PgConnection,
    t: Uuid,
    slug: &str,
    page: i64,
    limit: i64,
) -> Result<Option<(Vec<Value>, i64)>, ApiError> {
    let product: Option<(String,)> =
        sqlx::query_as("SELECT id FROM \"Product\" WHERE tenant_id=$1::uuid AND slug=$2 LIMIT 1")
            .bind(t)
            .bind(slug)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    let Some((product_id,)) = product else {
        return Ok(None);
    };
    let data = rows(
        conn,
        format!(
            "SELECT {PUBLIC_JSON} AS j FROM \"reviews\" r \
             WHERE r.tenant_id=$1::uuid AND r.\"productId\"=$2 AND r.approved=true \
             ORDER BY r.created_at DESC, r.id DESC LIMIT $3 OFFSET $4"
        ),
        vec![
            Bind::Uuid(t),
            Bind::Text(product_id.clone()),
            Bind::Int(limit),
            Bind::Int((page - 1) * limit),
        ],
    )
    .await?;
    let total = count(
        conn,
        "SELECT count(*)::text FROM \"reviews\" r \
         WHERE r.tenant_id=$1::uuid AND r.\"productId\"=$2 AND r.approved=true"
            .into(),
        vec![Bind::Uuid(t), Bind::Text(product_id)],
    )
    .await?;
    Ok(Some((data, total)))
}

pub(super) async fn find_all(
    conn: &mut PgConnection,
    t: Uuid,
    page: i64,
    per_page: i64,
    approved: Option<bool>,
    product_id: Option<&str>,
    search: Option<&str>,
) -> Result<(Vec<Value>, i64), ApiError> {
    // Fixed fragments, numbered binds only. Search joins Product
    // (already joined for the include) exactly as Node's OR where.
    let mut where_sql = String::from("r.tenant_id=$1::uuid");
    let mut binds: Vec<Bind> = vec![Bind::Uuid(t)];
    if let Some(a) = approved {
        binds.push(Bind::Bool(a));
        where_sql += &format!(" AND r.approved=${}", binds.len());
    }
    if let Some(p) = product_id.filter(|p| !p.is_empty()) {
        binds.push(Bind::Text(p.to_string()));
        where_sql += &format!(" AND r.\"productId\"=${}", binds.len());
    }
    if let Some(s) = search {
        let pat = format!("%{}%", escape_like(s));
        binds.push(Bind::Text(pat));
        let n = binds.len();
        where_sql += &format!(
            " AND (r.\"customerName\" ILIKE ${n} ESCAPE '\\' \
             OR r.mobile LIKE ${n} ESCAPE '\\' \
             OR r.text ILIKE ${n} ESCAPE '\\' \
             OR p.name ILIKE ${n} ESCAPE '\\')"
        );
    }
    let total = count(
        conn,
        format!("SELECT count(*)::text FROM \"reviews\" r {PRODUCT_JOIN} WHERE {where_sql}"),
        binds
            .iter()
            .map(|b| match b {
                Bind::Uuid(v) => Bind::Uuid(*v),
                Bind::Text(v) => Bind::Text(v.clone()),
                Bind::Bool(v) => Bind::Bool(*v),
                Bind::Int(v) => Bind::Int(*v),
            })
            .collect(),
    )
    .await?;
    let limit_n = binds.len() + 1;
    let offset_n = binds.len() + 2;
    binds.push(Bind::Int(per_page));
    binds.push(Bind::Int((page - 1) * per_page));
    let data = rows(
        conn,
        format!(
            "SELECT ({FULL_JSON}) || jsonb_build_object('product',{PRODUCT_JSON}) AS j \
             FROM \"reviews\" r {PRODUCT_JOIN} WHERE {where_sql} \
             ORDER BY r.created_at DESC, r.id DESC LIMIT ${limit_n} OFFSET ${offset_n}"
        ),
        binds,
    )
    .await?;
    Ok((data, total))
}

pub(super) async fn latest(
    conn: &mut PgConnection,
    t: Uuid,
    limit: i64,
) -> Result<Vec<Value>, ApiError> {
    rows(
        conn,
        format!(
            "SELECT ({PUBLIC_JSON}) || jsonb_build_object('product',{PRODUCT_JSON}) AS j \
             FROM \"reviews\" r {PRODUCT_JOIN} \
             WHERE r.tenant_id=$1::uuid AND r.approved=true \
             ORDER BY r.created_at DESC, r.id DESC LIMIT $2"
        ),
        vec![Bind::Uuid(t), Bind::Int(limit)],
    )
    .await
}

pub(super) async fn exists(conn: &mut PgConnection, t: Uuid, id: &str) -> Result<bool, ApiError> {
    let r: Option<(String,)> = sqlx::query_as(
        "SELECT r.id FROM \"reviews\" r WHERE r.tenant_id=$1::uuid AND r.id=$2 LIMIT 1",
    )
    .bind(t)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(r.is_some())
}
