//! Admin-plugin SQL legs (wave 27 lane B). Split from repo.rs
//! (600-line module rule); re-exported as `repo::*`.
//!
//! Evidence: BA 1.7.30 dist `plugins/admin/routes.mjs` +
//! `db/internal-adapter.mjs` (listUsers/countTotalUsers/deleteUser).
//! All values parameter-bound; column names come from a fixed
//! whitelist only — never from request input verbatim.

use serde_json::Value;
use sqlx::PgPool;
use time::OffsetDateTime;

use crate::model::UserRow;
use crate::repo::USER_COLS;

/// One list-users where clause (BA adapter where shape).
#[derive(Debug, Clone)]
pub struct UserWhere {
    /// Field name (whitelisted before SQL).
    pub field: String,
    /// Operator: eq/ne/lt/lte/gt/gte/in/not_in/contains/
    /// starts_with/ends_with.
    pub operator: String,
    /// Comparison value(s).
    pub value: Value,
}

/// Whitelisted `user` columns for filter/sort (schema §2).
fn user_column(field: &str) -> Option<&'static str> {
    Some(match field {
        "id" => "id",
        "name" => "name",
        "email" => "email",
        "emailVerified" => "\"emailVerified\"",
        "image" => "image",
        "createdAt" => "\"createdAt\"",
        "updatedAt" => "\"updatedAt\"",
        "twoFactorEnabled" => "\"twoFactorEnabled\"",
        "phoneNumber" => "\"phoneNumber\"",
        "phoneNumberVerified" => "\"phoneNumberVerified\"",
        "platformRole" => "\"platformRole\"",
        "role" => "role",
        "banned" => "banned",
        "banReason" => "\"banReason\"",
        "banExpires" => "\"banExpires\"",
        _ => return None,
    })
}

fn is_bool_field(field: &str) -> bool {
    matches!(
        field,
        "emailVerified" | "twoFactorEnabled" | "phoneNumberVerified" | "banned"
    )
}

fn value_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// Build `(where_sql, binds)`; unknown field/operator = clause
/// dropped (BA adapter would throw → list-users catch returns
/// empty; the service maps that case before calling).
fn where_sql(clauses: &[UserWhere]) -> Option<(String, Vec<String>)> {
    let mut parts = Vec::new();
    let mut binds: Vec<String> = Vec::new();
    for clause in clauses {
        let col = user_column(&clause.field)?;
        let bool_field = is_bool_field(&clause.field);
        let cast = if bool_field { "::boolean" } else { "" };
        let push = |binds: &mut Vec<String>, v: &Value| -> String {
            binds.push(value_text(v));
            format!("${}{cast}", binds.len())
        };
        let part = match clause.operator.as_str() {
            "eq" => format!("{col} = {}", push(&mut binds, &clause.value)),
            "ne" => format!("{col} <> {}", push(&mut binds, &clause.value)),
            "lt" => format!("{col} < {}", push(&mut binds, &clause.value)),
            "lte" => format!("{col} <= {}", push(&mut binds, &clause.value)),
            "gt" => format!("{col} > {}", push(&mut binds, &clause.value)),
            "gte" => format!("{col} >= {}", push(&mut binds, &clause.value)),
            "in" | "not_in" => {
                let items = clause.value.as_array().cloned().unwrap_or_default();
                if items.is_empty() {
                    // Empty IN matches nothing (not_in: everything).
                    if clause.operator == "in" {
                        "false".to_string()
                    } else {
                        "true".to_string()
                    }
                } else {
                    let placeholders: Vec<String> =
                        items.iter().map(|v| push(&mut binds, v)).collect();
                    let neg = if clause.operator == "in" { "" } else { "NOT " };
                    format!("{col} {neg}IN ({})", placeholders.join(", "))
                }
            }
            "contains" | "starts_with" | "ends_with" => {
                let raw = value_text(&clause.value)
                    .replace('\\', "\\\\")
                    .replace('%', "\\%")
                    .replace('_', "\\_");
                let pattern = match clause.operator.as_str() {
                    "contains" => format!("%{raw}%"),
                    "starts_with" => format!("{raw}%"),
                    _ => format!("%{raw}"),
                };
                binds.push(pattern);
                format!("{col} LIKE ${} ESCAPE '\\'", binds.len())
            }
            _ => return None,
        };
        parts.push(part);
    }
    if parts.is_empty() {
        Some((String::new(), binds))
    } else {
        Some((format!(" WHERE {}", parts.join(" AND ")), binds))
    }
}

/// GET /admin/list-users page. `None` = BA adapter would throw
/// (unknown field/operator); caller returns `{users:[],total:0}`.
pub async fn list_users(
    pool: &PgPool,
    limit: Option<i64>,
    offset: Option<i64>,
    sort_field: Option<&str>,
    sort_desc: bool,
    clauses: &[UserWhere],
) -> sqlx::Result<Option<Vec<UserRow>>> {
    let Some((where_part, binds)) = where_sql(clauses) else {
        return Ok(None);
    };
    let order = match sort_field {
        Some(field) => match user_column(field) {
            Some(col) => format!(" ORDER BY {col} {}", if sort_desc { "DESC" } else { "ASC" }),
            None => return Ok(None),
        },
        None => String::new(),
    };
    let mut sql = format!("SELECT {USER_COLS} FROM \"user\"{where_part}{order}");
    let mut n = binds.len();
    if limit.is_some() {
        n += 1;
        sql.push_str(&format!(" LIMIT ${n}"));
    }
    if offset.is_some() {
        n += 1;
        sql.push_str(&format!(" OFFSET ${n}"));
    }
    let mut query = sqlx::query_as(sqlx::AssertSqlSafe(sql));
    for bind in &binds {
        query = query.bind(bind.clone());
    }
    if let Some(limit) = limit {
        query = query.bind(limit);
    }
    if let Some(offset) = offset {
        query = query.bind(offset);
    }
    Ok(Some(query.fetch_all(pool).await?))
}

/// countTotalUsers with the same where clauses.
pub async fn count_users(pool: &PgPool, clauses: &[UserWhere]) -> sqlx::Result<Option<i64>> {
    let Some((where_part, binds)) = where_sql(clauses) else {
        return Ok(None);
    };
    let mut query = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT COUNT(*) FROM \"user\"{where_part}"
    )));
    for bind in &binds {
        query = query.bind(bind.clone());
    }
    let row: (i64,) = query.fetch_one(pool).await?;
    Ok(Some(row.0))
}

/// Set `role` (set-role / update-user role leg); returns updated row.
pub async fn update_user_role(
    pool: &PgPool,
    user_id: &str,
    role: &str,
    now: OffsetDateTime,
) -> sqlx::Result<Option<UserRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "UPDATE \"user\" SET role = $1, \"updatedAt\" = $2 WHERE id = $3 RETURNING {USER_COLS}"
    )))
    .bind(role)
    .bind(now)
    .bind(user_id)
    .fetch_optional(pool)
    .await
}

/// Ban/unban write (ban-user / unban-user).
#[allow(clippy::too_many_arguments)]
pub async fn update_user_ban(
    pool: &PgPool,
    user_id: &str,
    banned: bool,
    ban_reason: Option<&str>,
    ban_expires: Option<OffsetDateTime>,
    now: OffsetDateTime,
) -> sqlx::Result<Option<UserRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "UPDATE \"user\" SET banned = $1, \"banReason\" = $2, \"banExpires\" = $3, \
         \"updatedAt\" = $4 WHERE id = $5 RETURNING {USER_COLS}"
    )))
    .bind(banned)
    .bind(ban_reason)
    .bind(ban_expires)
    .bind(now)
    .bind(user_id)
    .fetch_optional(pool)
    .await
}

/// Typed partial user update (admin update-user). `None` fields are
/// left untouched; `Some(None)` writes NULL where the column is
/// nullable. platformRole is never written (databaseHooks strip).
#[derive(Debug, Default)]
pub struct UserPatch {
    /// name
    pub name: Option<String>,
    /// email (already lower-cased + validated by caller)
    pub email: Option<String>,
    /// emailVerified
    pub email_verified: Option<bool>,
    /// image (nullable)
    pub image: Option<Option<String>>,
    /// twoFactorEnabled (nullable)
    pub two_factor_enabled: Option<Option<bool>>,
    /// phoneNumber (nullable)
    pub phone_number: Option<Option<String>>,
    /// phoneNumberVerified (nullable)
    pub phone_number_verified: Option<Option<bool>>,
    /// role (nullable)
    pub role: Option<Option<String>>,
    /// banned (nullable)
    pub banned: Option<Option<bool>>,
    /// banReason (nullable)
    pub ban_reason: Option<Option<String>>,
    /// banExpires (nullable)
    pub ban_expires: Option<Option<OffsetDateTime>>,
}

/// Apply a [`UserPatch`]; returns the updated row.
pub async fn patch_user(
    pool: &PgPool,
    user_id: &str,
    patch: &UserPatch,
    now: OffsetDateTime,
) -> sqlx::Result<Option<UserRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "UPDATE \"user\" SET \
         name = COALESCE($1, name), \
         email = COALESCE($2, email), \
         \"emailVerified\" = COALESCE($3, \"emailVerified\"), \
         image = CASE WHEN $4 THEN $5 ELSE image END, \
         \"twoFactorEnabled\" = CASE WHEN $6 THEN $7 ELSE \"twoFactorEnabled\" END, \
         \"phoneNumber\" = CASE WHEN $8 THEN $9 ELSE \"phoneNumber\" END, \
         \"phoneNumberVerified\" = CASE WHEN $10 THEN $11 ELSE \"phoneNumberVerified\" END, \
         role = CASE WHEN $12 THEN $13 ELSE role END, \
         banned = CASE WHEN $14 THEN $15 ELSE banned END, \
         \"banReason\" = CASE WHEN $16 THEN $17 ELSE \"banReason\" END, \
         \"banExpires\" = CASE WHEN $18 THEN $19 ELSE \"banExpires\" END, \
         \"updatedAt\" = $20 \
         WHERE id = $21 RETURNING {USER_COLS}"
    )))
    .bind(&patch.name)
    .bind(&patch.email)
    .bind(patch.email_verified)
    .bind(patch.image.is_some())
    .bind(patch.image.clone().flatten())
    .bind(patch.two_factor_enabled.is_some())
    .bind(patch.two_factor_enabled.flatten())
    .bind(patch.phone_number.is_some())
    .bind(patch.phone_number.clone().flatten())
    .bind(patch.phone_number_verified.is_some())
    .bind(patch.phone_number_verified.flatten())
    .bind(patch.role.is_some())
    .bind(patch.role.clone().flatten())
    .bind(patch.banned.is_some())
    .bind(patch.banned.flatten())
    .bind(patch.ban_reason.is_some())
    .bind(patch.ban_reason.clone().flatten())
    .bind(patch.ban_expires.is_some())
    .bind(patch.ban_expires.flatten())
    .bind(now)
    .bind(user_id)
    .fetch_optional(pool)
    .await
}

/// Insert an admin-created user (create-user): defaultRole `user`
/// unless a validated role was requested; optional ban fields from
/// `data`. Credential account is linked separately when a password
/// was supplied (BA transaction — same tx here).
#[allow(clippy::too_many_arguments)]
pub async fn insert_admin_user(
    pool: &PgPool,
    id: &str,
    name: &str,
    email: &str,
    role: &str,
    image: Option<&str>,
    email_verified: bool,
    banned: Option<bool>,
    ban_reason: Option<&str>,
    ban_expires: Option<OffsetDateTime>,
    password_hash: Option<&str>,
    now: OffsetDateTime,
) -> sqlx::Result<()> {
    let mut tx = pool.begin().await?;
    sqlx::query(
        "INSERT INTO \"user\" (id, name, email, \"emailVerified\", image, role, banned, \
         \"banReason\", \"banExpires\", \"createdAt\", \"updatedAt\") \
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)",
    )
    .bind(id)
    .bind(name)
    .bind(email)
    .bind(email_verified)
    .bind(image)
    .bind(role)
    .bind(banned)
    .bind(ban_reason)
    .bind(ban_expires)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    if let Some(hash) = password_hash {
        sqlx::query(
            "INSERT INTO account (id, \"accountId\", \"providerId\", \"userId\", password, \
             \"createdAt\", \"updatedAt\") VALUES ($1,$2,'credential',$2,$3,$4,$4)",
        )
        .bind(crate::formats::generate_id(32))
        .bind(id)
        .bind(hash)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await
}

/// deleteUser (remove-user): sessions + accounts + user in one tx
/// (BA internal-adapter order). member/twoFactor/invitation rows
/// follow their FKs (cascade / restrict per live DDL — a restrict
/// surfaces as FAILED_TO_DELETE_USER at the service layer).
pub async fn delete_user_cascade(pool: &PgPool, user_id: &str) -> sqlx::Result<bool> {
    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM session WHERE \"userId\" = $1")
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM account WHERE \"userId\" = $1")
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
    let removed = sqlx::query("DELETE FROM \"user\" WHERE id = $1")
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(removed.rows_affected() == 1)
}
