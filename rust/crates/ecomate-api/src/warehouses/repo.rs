//! Generic whitelisted CRUD SQL (wave 21). Node evidence:
//! warehouses-drizzle.repository.ts — explicit tenant predicate +
//! RLS, slug/code/name duplicate 409s, delete guards, parent-first
//! hierarchy. Values always bound; identifiers only from const
//! whitelists below. tenant_id binds $n::uuid.
use super::dto::ApiError;
use serde_json::{Map, Value};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

pub fn j(alias: &str) -> String {
    format!(
        "((to_jsonb({alias})-'tenant_id')||jsonb_build_object('tenantId',{alias}.tenant_id::text))"
    )
}

pub fn db_err(e: sqlx::Error) -> ApiError {
    if let sqlx::Error::Database(db) = &e {
        match db.code().as_deref() {
            Some("23505") => return ApiError::conflict("Already exists"),
            Some("23503") => {
                return ApiError::bad(
                    "Warehouse is in use — stock, bins or history reference it — and cannot be deleted",
                );
            }
            Some("22P02") | Some("42804") => return ApiError::bad("Invalid value"),
            _ => {}
        }
    }
    ApiError::bad("Database error")
}

pub async fn rows(
    conn: &mut PgConnection,
    sql: &str,
    binds: &[Option<String>],
    tenant: Uuid,
) -> Result<Vec<Value>, ApiError> {
    let mut q = sqlx::query(sqlx::AssertSqlSafe(sql)).bind(tenant);
    for b in binds {
        q = q.bind(b.clone());
    }
    let rs = q.fetch_all(conn).await.map_err(db_err)?;
    Ok(rs.iter().map(|r| r.get::<Value, _>("j")).collect())
}

pub async fn one(
    conn: &mut PgConnection,
    sql: &str,
    binds: &[Option<String>],
    tenant: Uuid,
) -> Result<Option<Value>, ApiError> {
    Ok(rows(conn, sql, binds, tenant).await?.into_iter().next())
}

pub async fn exists(
    conn: &mut PgConnection,
    sql: &str,
    binds: &[Option<String>],
    tenant: Uuid,
) -> Result<bool, ApiError> {
    let mut q = sqlx::query(sqlx::AssertSqlSafe(sql)).bind(tenant);
    for b in binds {
        q = q.bind(b.clone());
    }
    Ok(q.fetch_optional(conn).await.map_err(db_err)?.is_some())
}

pub async fn count(
    conn: &mut PgConnection,
    table: &str,
    col: &str,
    tenant: Uuid,
    id: &str,
) -> Result<i64, ApiError> {
    let sql =
        format!("SELECT count(*) AS c FROM \"{table}\" WHERE tenant_id=$1::uuid AND \"{col}\"=$2");
    let r = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant)
        .bind(id)
        .fetch_one(conn)
        .await
        .map_err(db_err)?;
    Ok(r.get::<i64, _>("c"))
}

/// Column spec: (json key, db column, cast). Cast "" = text.
pub type Col = (&'static str, &'static str, &'static str);

fn bind_val(v: &Value) -> Option<String> {
    match v {
        Value::Null => None,
        Value::Bool(b) => Some(b.to_string()),
        Value::Number(n) => Some(n.to_string()),
        Value::String(s) => Some(s.clone()),
        other => Some(other.to_string()),
    }
}

fn present(body: &Map<String, Value>, cols: &[Col]) -> Vec<(Col, Option<String>)> {
    cols.iter()
        .filter_map(|c| body.get(c.0).map(|v| (*c, bind_val(v))))
        .collect()
}

/// INSERT with app id, tenant, timestamps (naive UTC wall time,
/// Node repo parity). `extra` = (column, sql expr) e.g. parent id
/// bound separately by caller via body injection.
pub async fn insert(
    conn: &mut PgConnection,
    table: &str,
    cols: &[Col],
    body: &Map<String, Value>,
    tenant: Uuid,
    has_updated: bool,
) -> Result<Value, ApiError> {
    let fields = present(body, cols);
    let id = Uuid::new_v4().to_string();
    let mut names = vec!["tenant_id".to_string(), "id".to_string()];
    let mut vals = vec!["$1::uuid".to_string(), "$2".to_string()];
    let mut binds: Vec<Option<String>> = vec![Some(id)];
    for (i, ((_, col, cast), _)) in fields.iter().enumerate() {
        names.push(format!("\"{col}\""));
        vals.push(format!("${}{cast}", i + 3));
    }
    for (_, v) in &fields {
        binds.push(v.clone());
    }
    names.push("\"createdAt\"".into());
    vals.push("(now() AT TIME ZONE 'UTC')".into());
    if has_updated {
        names.push("\"updatedAt\"".into());
        vals.push("(now() AT TIME ZONE 'UTC')".into());
    }
    let sql = format!(
        "INSERT INTO \"{table}\" AS x ({}) VALUES ({}) RETURNING {} AS j",
        names.join(","),
        vals.join(","),
        j("x")
    );
    one(conn, &sql, &binds, tenant)
        .await?
        .ok_or_else(|| ApiError::bad("Insert failed"))
}

pub async fn update(
    conn: &mut PgConnection,
    table: &str,
    cols: &[Col],
    body: &Map<String, Value>,
    tenant: Uuid,
    id: &str,
    has_updated: bool,
) -> Result<Option<Value>, ApiError> {
    let fields = present(body, cols);
    let mut sets: Vec<String> = Vec::new();
    let mut binds: Vec<Option<String>> = vec![Some(id.to_string())];
    for (i, ((_, col, cast), v)) in fields.iter().enumerate() {
        sets.push(format!("\"{col}\"=${}{cast}", i + 3));
        binds.push(v.clone());
    }
    if has_updated {
        sets.push("\"updatedAt\"=(now() AT TIME ZONE 'UTC')".into());
    }
    if sets.is_empty() {
        sets.push("id=id".into());
    }
    let sql = format!(
        "UPDATE \"{table}\" x SET {} WHERE x.tenant_id=$1::uuid AND x.id=$2 RETURNING {} AS j",
        sets.join(","),
        j("x")
    );
    one(conn, &sql, &binds, tenant).await
}

pub async fn delete(
    conn: &mut PgConnection,
    table: &str,
    tenant: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "DELETE FROM \"{table}\" x WHERE x.tenant_id=$1::uuid AND x.id=$2 RETURNING {} AS j",
        j("x")
    );
    one(conn, &sql, &[Some(id.to_string())], tenant).await
}

pub fn slugify(name: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for c in name.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
            dash = false;
        } else if !dash && !out.is_empty() {
            out.push('-');
            dash = true;
        }
    }
    out.trim_matches('-').to_string()
}

#[cfg(test)]
mod tests {
    use super::slugify;
    #[test]
    fn slug() {
        assert_eq!(slugify("Main Warehouse!"), "main-warehouse");
        assert_eq!(slugify("--A  B--"), "a-b");
    }
}
