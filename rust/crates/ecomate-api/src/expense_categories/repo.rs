//! Expense-category SQL (Node expense-categories-drizzle.repository.ts).
//! "expense_categories" ec LEFT JOIN "Account" a; id/accountId text
//! assumed (Node binds randomUUID strings), "sortOrder" integer
//! assumed, "expenseKind" text assumed, TIMESTAMP(3) wall UTC.
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "expense-categories query failed");
    ApiError(HttpError::internal())
}
/// Node mapWriteError: 23505+P2002 slug -> Conflict (when slug given),
/// 23503+P2003 -> BadRequest 'Referenced record not found.'
pub(super) fn write_err(e: sqlx::Error, slug: Option<&str>) -> ApiError {
    let code = e
        .as_database_error()
        .and_then(|d| d.code())
        .map(|c| c.into_owned());
    match code.as_deref() {
        Some("23505") => match slug {
            Some(s) => ApiError::conflict(format!("Category with slug \"{s}\" already exists")),
            None => db_err(e),
        },
        Some("23503") => ApiError::bad("Referenced record not found."),
        _ => db_err(e),
    }
}

const EC_FIELDS: &str = r#"
 'tenantId',ec.tenant_id,'id',ec.id,'name',ec.name,'slug',ec.slug,
 'description',ec.description,'icon',ec.icon,'color',ec.color,
 'expenseKind',ec."expenseKind",'isActive',ec."isActive",
 'sortOrder',ec."sortOrder",
 'createdAt',to_char(ec."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'updatedAt',to_char(ec."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'accountId',ec."accountId""#;

/// Row without include (Node remove returns this shape).
pub(super) fn ec_json() -> String {
    format!("jsonb_build_object({EC_FIELDS})")
}
/// Row + _count.expenses + account{id,code,name}|null. Requires the
/// Account join aliased `a` and tenant bind $1 (expenses subquery).
pub(super) fn ec_include_json() -> String {
    format!(
        r#"jsonb_build_object({EC_FIELDS},
 '_count',jsonb_build_object('expenses',
   (SELECT count(*)::int FROM "Expense" e
    WHERE e.tenant_id=$1::uuid AND e."categoryId"=ec.id)),
 'account',CASE WHEN a.id IS NULL THEN NULL
   ELSE jsonb_build_object('id',a.id,'code',a.code,'name',a.name) END)"#
    )
}
pub(super) const ACCOUNT_JOIN: &str =
    r#"LEFT JOIN "Account" a ON a.id=ec."accountId" AND a.tenant_id=$1::uuid"#;

pub(super) async fn list(conn: &mut PgConnection, t: Uuid) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {} AS j FROM "expense_categories" ec {ACCOUNT_JOIN}
           WHERE ec.tenant_id=$1::uuid
           ORDER BY ec."sortOrder" ASC, ec.id ASC"#,
        ec_include_json()
    );
    let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

pub(super) async fn one(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {} AS j FROM "expense_categories" ec {ACCOUNT_JOIN}
           WHERE ec.tenant_id=$1::uuid AND ec.id=$2 LIMIT 1"#,
        ec_include_json()
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}

pub(super) async fn exists(conn: &mut PgConnection, t: Uuid, id: &str) -> Result<bool, ApiError> {
    let r: Option<(String,)> = sqlx::query_as(
        r#"SELECT ec.id FROM "expense_categories" ec
           WHERE ec.tenant_id=$1::uuid AND ec.id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(r.is_some())
}

/// Node assertSlugFree.
pub(super) async fn assert_slug_free(
    conn: &mut PgConnection,
    t: Uuid,
    slug: &str,
    exclude_id: Option<&str>,
) -> Result<(), ApiError> {
    let r: Option<(String,)> = sqlx::query_as(
        r#"SELECT ec.id FROM "expense_categories" ec
           WHERE ec.tenant_id=$1::uuid AND ec.slug=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(slug)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if let Some((id,)) = r
        && Some(id.as_str()) != exclude_id
    {
        return Err(ApiError::conflict(format!(
            "Category with slug \"{slug}\" already exists"
        )));
    }
    Ok(())
}

/// Node assertExpenseAccount.
pub(super) async fn assert_expense_account(
    conn: &mut PgConnection,
    t: Uuid,
    account_id: &str,
) -> Result<(), ApiError> {
    let r: Option<(String, String, String)> = sqlx::query_as(
        r#"SELECT a.id, a.code, a.type::text FROM "Account" a
           WHERE a.tenant_id=$1::uuid AND a.id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(account_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    match r {
        None => Err(ApiError::not_found(format!(
            "Account {account_id} not found"
        ))),
        Some((_, code, ty)) if ty != "expense" => Err(ApiError::bad(format!(
            "Account \"{code}\" is of type {ty}, not expense"
        ))),
        Some(_) => Ok(()),
    }
}
