//! Thin user handlers (Node users.service.ts).
//! Reads: profile SQL + role from central org membership via the
//! existing guard CentralAuthClient (single-member leg; org id =
//! tenant id, guard precedent); role filter uses the bulk
//! membership list (wave 28, fail-closed).
//! Writes cross central auth provisioning/membership (create
//! saga with compensation, sync, deactivate/reactivate revoke/
//! restore, central delete) or invite mail (tenant mail
//! dispatch) — absent central secret = named conditional 501
//! before any tenant write, never a half-saga.
use super::central;
use super::dto::*;
use super::repo;
use crate::guard::{AuthUser, CentralAuthClient, UserRole, map_org_role, map_user_role};
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use ecomate_domain::orders::normalize_phone;
use serde_json::{Value, json};
use std::sync::{Arc, OnceLock};
use uuid::Uuid;
#[derive(Clone)]
pub struct UsersState {
    pub db: Arc<DbPool>,
}
fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError::bad("Tenant context required"))
}
fn central() -> &'static CentralAuthClient {
    static CLIENT: OnceLock<CentralAuthClient> = OnceLock::new();
    CLIENT.get_or_init(CentralAuthClient::from_env)
}
/// Node resolveRoleForProfile: unlinked/non-member/unknown org
/// role = 'customer'; central outage surfaces (fail closed).
async fn role_for(t: Uuid, better_auth_user_id: Option<&str>) -> Result<&'static str, ApiError> {
    let Some(ba) = better_auth_user_id.filter(|x| !x.is_empty()) else {
        return Ok("customer");
    };
    let org_role = central()
        .get_organization_member(None, None, &t.to_string(), ba, None)
        .await
        .map_err(|e| ApiError(HttpError::new(e.status, e.message)))?;
    Ok(org_role
        .as_deref()
        .and_then(map_org_role)
        .map(|r| r.as_str())
        .unwrap_or("customer"))
}
fn with_role(mut profile: Value, role: &str) -> Value {
    if let Some(o) = profile.as_object_mut() {
        o.insert("role".into(), json!(role));
    }
    profile
}

/// Stamp real `lastActiveAt` + `twoFactorEnabled` from central
/// auth (best-effort; absent = null, never fake). The central id
/// stays internal — only the two activity fields are copied back.
async fn enrich_activity(rows: &mut [(Value, Option<String>)]) {
    let mut shadow: Vec<Value> = rows
        .iter()
        .map(|(profile, ba)| {
            json!({
                "betterAuthUserId": ba,
                "email": profile.get("email").cloned().unwrap_or(Value::Null),
            })
        })
        .collect();
    let (ids, emails) = ecomate_core::user_activity::activity_lookup(&shadow, "betterAuthUserId");
    let activity = central::users_activity(&ids, &emails).await;
    ecomate_core::user_activity::merge_activity(&mut shadow, &activity, "betterAuthUserId");
    for ((profile, _), merged) in rows.iter_mut().zip(shadow.iter()) {
        if let Some(o) = profile.as_object_mut() {
            o.insert(
                "lastActiveAt".into(),
                merged.get("lastActiveAt").cloned().unwrap_or(Value::Null),
            );
            o.insert(
                "twoFactorEnabled".into(),
                merged
                    .get("twoFactorEnabled")
                    .cloned()
                    .unwrap_or(Value::Null),
            );
        }
    }
}

pub async fn list(
    State(s): State<UsersState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let role_filter = q.role.clone().filter(|r| !r.is_empty() && r != "all");
    // Node: page=max(page||1,1), perPage=clamp(perPage||10,1,100).
    let page: i64 = q
        .page
        .as_deref()
        .and_then(|x| x.parse().ok())
        .filter(|v| *v != 0)
        .unwrap_or(1)
        .max(1);
    let per: i64 = q
        .per_page
        .as_deref()
        .and_then(|x| x.parse().ok())
        .filter(|v| *v != 0)
        .unwrap_or(10)
        .clamp(1, 100);
    let sort = repo::sort_column(q.sort.as_deref());
    let dir = if q.order.as_deref() == Some("asc") {
        "ASC"
    } else {
        "DESC"
    };
    let pat = q
        .search
        .as_deref()
        .filter(|x| !x.is_empty())
        .map(|x| format!("%{}%", repo::escape_like(x)));
    let status = q.status.clone().filter(|x| !x.is_empty());
    if let Some(want) = &role_filter {
        // Bulk membership roles (fail-closed), filter, paginate.
        let roles = central::member_roles(&t.to_string()).await?;
        let rows = with_tenant(
            &s.db,
            t,
            TxOptions {
                access_mode: AccessMode::ReadOnly,
                ..Default::default()
            },
            |conn| {
                Box::pin(async move {
                    let sql = format!(
                        r#"SELECT {} AS j,"betterAuthUserId" FROM "User" WHERE tenant_id=$1
                         AND ($2::text IS NULL OR "firstName" ILIKE $2 ESCAPE '\' OR "lastName" ILIKE $2 ESCAPE '\' OR username ILIKE $2 ESCAPE '\' OR email ILIKE $2 ESCAPE '\')
                         AND ($3::text IS NULL OR status::text=$3)
                         ORDER BY {sort} {dir}, id {dir}"#,
                        repo::PROFILE_JSON
                    );
                    let rows: Vec<(Value, Option<String>)> =
                        sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                            .bind(t)
                            .bind(pat)
                            .bind(status)
                            .fetch_all(&mut *conn)
                            .await
                            .map_err(repo::db_err)?;
                    Ok::<_, ApiError>(rows)
                })
            },
        )
        .await?;
        let mut filtered: Vec<(Value, Option<String>)> = Vec::new();
        for (profile, ba) in rows {
            let role = ba
                .as_deref()
                .and_then(|id| roles.get(id))
                .and_then(|org| map_org_role(org))
                .map(|r| r.as_str())
                .unwrap_or("customer");
            // Admin default filter: staff only, customers excluded
            // (profile rows alone are not staff — membership role
            // decides, non-members read as customer).
            let keep = if want == "all_except_customer" {
                role != "customer"
            } else {
                role == want
            };
            if keep {
                filtered.push((with_role(profile, role), ba));
            }
        }
        let total = filtered.len() as i64;
        let start = ((page - 1) * per) as usize;
        let mut page_rows: Vec<(Value, Option<String>)> = filtered
            .into_iter()
            .skip(start)
            .take(per as usize)
            .collect();
        enrich_activity(&mut page_rows).await;
        let data: Vec<Value> = page_rows.into_iter().map(|(p, _)| p).collect();
        return Ok(Json(
            json!({"data": data, "meta": repo::meta(total, page, per)}),
        ));
    }
    let (pat2, status2) = (pat.clone(), status.clone());
    let rows = with_tenant(
        &s.db,
        t,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..Default::default()
        },
        |conn| {
            Box::pin(async move {
                let sql = format!(
                    r#"SELECT {} AS j,"betterAuthUserId",count(*) OVER() AS total FROM "User" WHERE tenant_id=$1
                     AND ($2::text IS NULL OR "firstName" ILIKE $2 ESCAPE '\' OR "lastName" ILIKE $2 ESCAPE '\' OR username ILIKE $2 ESCAPE '\' OR email ILIKE $2 ESCAPE '\')
                     AND ($3::text IS NULL OR status::text=$3)
                     ORDER BY {sort} {dir}, id {dir} LIMIT $4 OFFSET $5"#,
                    repo::PROFILE_JSON
                );
                let rows: Vec<(Value, Option<String>, i64)> =
                    sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                        .bind(t)
                        .bind(pat)
                        .bind(status)
                        .bind(per)
                        .bind((page - 1) * per)
                        .fetch_all(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                Ok::<_, ApiError>(rows)
            })
        },
    )
    .await?;
    // Empty page past the end: count(*) OVER() yields no row, so
    // total would read 0 where Node's separate count differs.
    // Re-count only in that case.
    let total = match rows.first() {
        Some(r) => r.2,
        None if page > 1 => recount(&s, t, pat2, status2).await?,
        None => 0,
    };
    let mut page_rows: Vec<(Value, Option<String>)> = Vec::with_capacity(rows.len());
    for (profile, ba, _) in rows {
        let role = role_for(t, ba.as_deref()).await?;
        page_rows.push((with_role(profile, role), ba));
    }
    enrich_activity(&mut page_rows).await;
    let data: Vec<Value> = page_rows.into_iter().map(|(p, _)| p).collect();
    Ok(Json(
        json!({"data": data, "meta": repo::meta(total, page, per)}),
    ))
}
async fn recount(
    s: &UsersState,
    t: Uuid,
    pat: Option<String>,
    status: Option<String>,
) -> Result<i64, ApiError> {
    with_tenant(
        &s.db,
        t,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..Default::default()
        },
        |conn| {
            Box::pin(async move {
                let r: (i64,) = sqlx::query_as(
                    r#"SELECT count(*) FROM "User" WHERE tenant_id=$1
                     AND ($2::text IS NULL OR "firstName" ILIKE $2 ESCAPE '\' OR "lastName" ILIKE $2 ESCAPE '\' OR username ILIKE $2 ESCAPE '\' OR email ILIKE $2 ESCAPE '\')
                     AND ($3::text IS NULL OR status::text=$3)"#,
                )
                .bind(t)
                .bind(pat)
                .bind(status)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(r.0)
            })
        },
    )
    .await
}

async fn one(s: &UsersState, t: Uuid, column: &'static str, value: String) -> HandlerResult {
    let row = with_tenant(
        &s.db,
        t,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..Default::default()
        },
        |conn| {
            Box::pin(async move {
                repo::profile_by(conn, t, column, &value)
                    .await?
                    .ok_or_else(|| ApiError::not_found("User not found"))
            })
        },
    )
    .await?;
    let role = role_for(t, row.1.as_deref()).await?;
    let mut page_rows = vec![(with_role(row.0, role), row.1)];
    enrich_activity(&mut page_rows).await;
    Ok(Json(
        page_rows
            .into_iter()
            .next()
            .map(|(p, _)| p)
            .unwrap_or(Value::Null),
    ))
}
pub async fn get_one(
    State(s): State<UsersState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    one(&s, tenant(&ctx)?, "id", id).await
}
pub async fn by_email(
    State(s): State<UsersState>,
    ctx: Option<Extension<TenantContext>>,
    Path(email): Path<String>,
) -> HandlerResult {
    one(&s, tenant(&ctx)?, "email", email).await
}

// ---- write legs (wave 28 central-auth saga) ----

fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
fn str_field<'a>(body: &'a Value, k: &str) -> Option<&'a str> {
    body.get(k)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
}
fn is_email(s: &str) -> bool {
    let mut parts = s.split('@');
    match (parts.next(), parts.next(), parts.next()) {
        (Some(l), Some(h), None) => {
            !l.is_empty()
                && h.contains('.')
                && !h.starts_with('.')
                && !h.ends_with('.')
                && !s.contains(char::is_whitespace)
        }
        _ => false,
    }
}
fn strong_password(pw: &str) -> bool {
    pw.chars().count() >= 8
        && pw.chars().any(|c| c.is_ascii_uppercase())
        && pw.chars().any(|c| c.is_ascii_lowercase())
        && pw.chars().any(|c| c.is_ascii_digit())
        && pw
            .chars()
            .any(|c| "!@#$%^&*()_+-=[]{}|;':\",./<>?".contains(c))
}
fn module_access(body: &Value) -> Option<Vec<String>> {
    body.get("moduleAccess").and_then(Value::as_array).map(|a| {
        a.iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect()
    })
}
/// Backend role from body, validated; customer = no membership.
fn body_role(body: &Value) -> Result<Option<&'static str>, ApiError> {
    match str_field(body, "role") {
        None => Ok(None),
        Some("customer") => Ok(Some("customer")),
        Some(r) => map_user_role(r)
            .map(|_| match r {
                "superadmin" => Some("superadmin"),
                "admin" => Some("admin"),
                "cashier" => Some("cashier"),
                "packing_assistant" => Some("packing_assistant"),
                _ => Some("employee"),
            })
            .ok_or_else(|| ApiError::bad(format!("Invalid role: {r}"))),
    }
}

async fn profile_row(
    s: &UsersState,
    t: Uuid,
    id: &str,
) -> Result<Option<(Value, Option<String>)>, ApiError> {
    let id = id.to_string();
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::profile_by(conn, t, "id", &id).await })
    })
    .await
}

async fn assert_no_conflict(
    s: &UsersState,
    t: Uuid,
    email: Option<&str>,
    username: Option<&str>,
    exclude_id: Option<&str>,
) -> Result<(), ApiError> {
    let (email, username, exclude) = (
        email.map(str::to_string),
        username.map(str::to_string),
        exclude_id.map(str::to_string),
    );
    let clash = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "User" WHERE tenant_id=$1::uuid
                   AND (($2::text IS NOT NULL AND email=$2)
                     OR ($3::text IS NOT NULL AND username=$3))
                   AND ($4::text IS NULL OR id <> $4) LIMIT 1"#,
            )
            .bind(t)
            .bind(&email)
            .bind(&username)
            .bind(&exclude)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.is_some())
        })
    })
    .await?;
    if clash {
        return Err(ApiError::conflict(
            "A user with this email or username already exists",
        ));
    }
    Ok(())
}

/// Sole-owner guard for deactivate/remove/bulk legs.
async fn assert_not_sole_owner(t: Uuid, ba: Option<&str>) -> Result<(), ApiError> {
    let Some(ba) = ba.filter(|x| !x.is_empty()) else {
        return Ok(());
    };
    let roles = central::member_roles(&t.to_string()).await?;
    if roles.get(ba).map(String::as_str) == Some("owner")
        && roles.values().filter(|r| *r == "owner").count() <= 1
    {
        return Err(ApiError::bad(
            "Cannot deactivate or remove the only owner of this workspace",
        ));
    }
    Ok(())
}

async fn set_status(s: &UsersState, t: Uuid, id: &str, status: &str) -> Result<Value, ApiError> {
    let (id, status) = (id.to_string(), status.to_string());
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"UPDATE "User" SET status=$3,"updatedAt"=now()
                   WHERE tenant_id=$1::uuid AND id=$2 RETURNING {} AS j"#,
                repo::PROFILE_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .bind(&status)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.map(|x| x.0))
        })
    })
    .await?;
    row.ok_or_else(|| ApiError::not_found("User not found"))
}

/// POST /api/users — central create, then profile+settings;
/// profile failure compensates with central delete.
pub async fn create(
    State(s): State<UsersState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let email = str_field(&body, "email")
        .filter(|e| is_email(e))
        .ok_or_else(|| ApiError::bad("email must be an email"))?
        .to_string();
    let first = str_field(&body, "firstName")
        .unwrap_or_default()
        .to_string();
    let last = str_field(&body, "lastName").unwrap_or_default().to_string();
    if first.is_empty() && last.is_empty() {
        return Err(ApiError::bad("firstName should not be empty"));
    }
    let password = str_field(&body, "password").map(str::to_string);
    if let Some(pw) = &password
        && !strong_password(pw)
    {
        return Err(ApiError::bad(
            "Password must be at least 8 characters with uppercase, lowercase, number, and special character",
        ));
    }
    let role = body_role(&body)?.unwrap_or("employee");
    let username = str_field(&body, "username")
        .map(str::to_string)
        .unwrap_or_else(|| {
            email
                .split('@')
                .next()
                .unwrap_or("user")
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || "._-".contains(*c))
                .collect()
        });
    assert_no_conflict(&s, t, Some(&email), Some(&username), None).await?;
    let name = format!("{first} {last}").trim().to_string();
    let ba_id = central::create_user(
        &email,
        password.as_deref(),
        &name,
        &t.to_string(),
        map_user_role(role),
    )
    .await?;
    let profile_id = Uuid::new_v4().to_string();
    let (phone, access) = (
        str_field(&body, "phoneNumber")
            .map(|p| normalize_phone(p).unwrap_or_else(|| p.to_string())),
        module_access(&body),
    );
    let inserted = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        let (profile_id, first, last, username, email, phone, ba_id, access) = (
            profile_id.clone(),
            first.clone(),
            last.clone(),
            username.clone(),
            email.clone(),
            phone.clone(),
            ba_id.clone(),
            access.clone(),
        );
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "User" (tenant_id,id,"firstName","lastName",
                     username,email,"phoneNumber","betterAuthUserId",
                     "moduleAccess",status,"createdAt","updatedAt")
                   VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,
                     COALESCE($9::text[],'{}'::text[]),'active',now(),now())"#,
            )
            .bind(t)
            .bind(&profile_id)
            .bind(&first)
            .bind(&last)
            .bind(&username)
            .bind(&email)
            .bind(&phone)
            .bind(&ba_id)
            .bind(&access)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            sqlx::query(
                r#"INSERT INTO "UserSettings" (tenant_id,id,"userId","createdAt","updatedAt")
                   VALUES ($1::uuid,$2,$3,now(),now())"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&profile_id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            repo::profile_by(conn, t, "id", &profile_id).await
        })
    })
    .await;
    match inserted {
        Ok(Some((profile, _))) => Ok(Json(with_role(profile, role))),
        Ok(None) => Err(ApiError(HttpError::internal())),
        Err(e) => {
            // Compensation: never leave an orphan central user.
            if let Err(ce) = central::delete_user(&ba_id).await {
                tracing::error!(error = %ce.0.message, "central compensation delete failed");
            }
            Err(e)
        }
    }
}

/// PUT /api/users/:id — central sync first (name/email/password/
/// role), then profile fields.
pub async fn update(
    State(s): State<UsersState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (_, ba) = profile_row(&s, t, &id)
        .await?
        .ok_or_else(|| ApiError::not_found("User not found"))?;
    if let Some(email) = str_field(&body, "email")
        && !is_email(email)
    {
        return Err(ApiError::bad("email must be an email"));
    }
    if let Some(pw) = str_field(&body, "password")
        && !strong_password(pw)
    {
        return Err(ApiError::bad(
            "Password must be at least 8 characters with uppercase, lowercase, number, and special character",
        ));
    }
    let role = body_role(&body)?;
    assert_no_conflict(
        &s,
        t,
        str_field(&body, "email"),
        str_field(&body, "username"),
        Some(&id),
    )
    .await?;
    if let Some(ba) = ba.as_deref().filter(|x| !x.is_empty()) {
        let mut patch = json!({"organizationId": t.to_string()});
        let first = str_field(&body, "firstName");
        let last = str_field(&body, "lastName");
        if first.is_some() || last.is_some() {
            patch["name"] = json!(
                format!("{} {}", first.unwrap_or_default(), last.unwrap_or_default())
                    .trim()
                    .to_string()
            );
        }
        if let Some(email) = str_field(&body, "email") {
            patch["email"] = json!(email);
        }
        if let Some(pw) = str_field(&body, "password") {
            patch["password"] = json!(pw);
        }
        if let Some(role) = role {
            patch["orgRole"] = match map_user_role(role) {
                Some(org) => json!(org),
                None => Value::Null,
            };
        }
        central::patch_user(ba, patch).await?;
    }
    let (first, last, username, email, phone, access, status) = (
        str_field(&body, "firstName").map(str::to_string),
        str_field(&body, "lastName").map(str::to_string),
        str_field(&body, "username").map(str::to_string),
        str_field(&body, "email").map(str::to_string),
        str_field(&body, "phoneNumber")
            .map(|p| normalize_phone(p).unwrap_or_else(|| p.to_string())),
        module_access(&body),
        str_field(&body, "status").map(str::to_string),
    );
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"UPDATE "User" SET
                     "firstName"=COALESCE($3,"firstName"),
                     "lastName"=COALESCE($4,"lastName"),
                     username=COALESCE($5,username),
                     email=COALESCE($6,email),
                     "phoneNumber"=COALESCE($7,"phoneNumber"),
                     "moduleAccess"=COALESCE($8::text[],"moduleAccess"),
                     status=COALESCE($9,status),
                     "updatedAt"=now()
                   WHERE tenant_id=$1::uuid AND id=$2 RETURNING {} AS j"#,
                repo::PROFILE_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .bind(&first)
                .bind(&last)
                .bind(&username)
                .bind(&email)
                .bind(&phone)
                .bind(&access)
                .bind(&status)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.map(|x| x.0))
        })
    })
    .await?;
    let profile = row.ok_or_else(|| ApiError::not_found("User not found"))?;
    let role = match role {
        Some(r) => r,
        None => role_for(t, ba.as_deref()).await?,
    };
    Ok(Json(with_role(profile, role)))
}

async fn deactivate_one(s: &UsersState, t: Uuid, id: &str) -> Result<Value, ApiError> {
    let (_, ba) = profile_row(s, t, id)
        .await?
        .ok_or_else(|| ApiError::not_found("User not found"))?;
    assert_not_sole_owner(t, ba.as_deref()).await?;
    if let Some(ba) = ba.as_deref().filter(|x| !x.is_empty()) {
        central::patch_user(
            ba,
            json!({"organizationId": t.to_string(), "orgRole": Value::Null}),
        )
        .await?;
    }
    let profile = set_status(s, t, id, "inactive").await?;
    Ok(with_role(profile, "customer"))
}

async fn reactivate_one(s: &UsersState, t: Uuid, id: &str, role: &str) -> Result<Value, ApiError> {
    let (_, ba) = profile_row(s, t, id)
        .await?
        .ok_or_else(|| ApiError::not_found("User not found"))?;
    if let Some(ba) = ba.as_deref().filter(|x| !x.is_empty()) {
        central::patch_user(
            ba,
            json!({
                "organizationId": t.to_string(),
                "orgRole": map_user_role(role),
            }),
        )
        .await?;
    }
    let profile = set_status(s, t, id, "active").await?;
    Ok(with_role(profile, role))
}

/// POST /api/users/:id/deactivate — revoke membership, then flip.
pub async fn deactivate(
    State(s): State<UsersState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    Ok(Json(deactivate_one(&s, tenant(&ctx)?, &id).await?))
}

/// POST /api/users/:id/reactivate {role?} — restore membership
/// (default employee; the revoked role is not stored locally),
/// then flip.
pub async fn reactivate(
    State(s): State<UsersState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let body = body.map(|Json(v)| v).unwrap_or_else(|| json!({}));
    let role = body_role(&body)?.unwrap_or("employee");
    Ok(Json(reactivate_one(&s, tenant(&ctx)?, &id, role).await?))
}

async fn remove_one(s: &UsersState, t: Uuid, id: &str) -> Result<(), ApiError> {
    let (_, ba) = profile_row(s, t, id)
        .await?
        .ok_or_else(|| ApiError::not_found("User not found"))?;
    assert_not_sole_owner(t, ba.as_deref()).await?;
    if let Some(ba) = ba.as_deref().filter(|x| !x.is_empty()) {
        central::delete_user(ba).await?;
    }
    let id = id.to_string();
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            sqlx::query(r#"DELETE FROM "UserSettings" WHERE tenant_id=$1::uuid AND "userId"=$2"#)
                .bind(t)
                .bind(&id)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            sqlx::query(r#"DELETE FROM "User" WHERE tenant_id=$1::uuid AND id=$2"#)
                .bind(t)
                .bind(&id)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await
}

/// DELETE /api/users/:id — central delete, then profile delete.
pub async fn remove(
    State(s): State<UsersState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    remove_one(&s, tenant(&ctx)?, &id).await?;
    Ok(Json(json!({"message": "User deleted"})))
}

fn body_ids(body: &Value) -> Result<Vec<String>, ApiError> {
    match body.get("ids").and_then(Value::as_array) {
        Some(a) if a.iter().all(Value::is_string) => Ok(a
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect()),
        _ => Err(ApiError::bad("ids must be an array of user ids")),
    }
}

/// POST /api/users/bulk-delete {ids} — per-id saga, results
/// reported, one failure never rolls back the rest.
pub async fn bulk_delete(
    State(s): State<UsersState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let ids = body_ids(&body)?;
    let mut results = Vec::new();
    for id in &ids {
        match remove_one(&s, t, id).await {
            Ok(()) => results.push(json!({"id": id, "success": true})),
            Err(e) => results.push(json!({
                "id": id, "success": false,
                "error": e.0.message.as_str().unwrap_or("error"),
            })),
        }
    }
    let ok = results
        .iter()
        .filter(|r| r["success"] == json!(true))
        .count();
    Ok(Json(json!({
        "succeeded": ok, "failed": results.len() - ok, "results": results,
    })))
}

/// POST /api/users/bulk-update {ids, status?, role?,
/// moduleAccess?} — per-id deactivate/reactivate/role/module
/// legs with the same reporting shape as bulk-delete.
pub async fn bulk_update(
    State(s): State<UsersState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let ids = body_ids(&body)?;
    let status = str_field(&body, "status").map(str::to_string);
    let role = body_role(&body)?;
    let access = module_access(&body);
    if status.is_none() && role.is_none() && access.is_none() {
        return Err(ApiError::bad(
            "Provide status, role or moduleAccess to update",
        ));
    }
    let mut results = Vec::new();
    for id in &ids {
        let attempt: Result<Value, ApiError> = async {
            let mut out = match status.as_deref() {
                Some("inactive" | "suspended") => deactivate_one(&s, t, id).await?,
                Some("active") => reactivate_one(&s, t, id, role.unwrap_or("employee")).await?,
                Some(other) => {
                    return Err(ApiError::bad(format!("Invalid status: {other}")));
                }
                None => {
                    let (profile, ba) = profile_row(&s, t, id)
                        .await?
                        .ok_or_else(|| ApiError::not_found("User not found"))?;
                    if let (Some(role), Some(ba)) = (role, ba.as_deref().filter(|x| !x.is_empty()))
                    {
                        central::patch_user(
                            ba,
                            json!({
                                "organizationId": t.to_string(),
                                "orgRole": map_user_role(role),
                            }),
                        )
                        .await?;
                    }
                    with_role(profile, role.unwrap_or("customer"))
                }
            };
            if let Some(access) = &access {
                let access = access.clone();
                let access_out = access.clone();
                let id2 = id.clone();
                with_tenant(&s.db, t, TxOptions::default(), |conn| {
                    Box::pin(async move {
                        sqlx::query(
                            r#"UPDATE "User" SET "moduleAccess"=$3::text[],"updatedAt"=now()
                               WHERE tenant_id=$1::uuid AND id=$2"#,
                        )
                        .bind(t)
                        .bind(&id2)
                        .bind(&access)
                        .execute(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                        Ok::<_, ApiError>(())
                    })
                })
                .await?;
                out["moduleAccess"] = json!(access_out);
            }
            Ok(out)
        }
        .await;
        match attempt {
            Ok(_) => results.push(json!({"id": id, "success": true})),
            Err(e) => results.push(json!({
                "id": id, "success": false,
                "error": e.0.message.as_str().unwrap_or("error"),
            })),
        }
    }
    let ok = results
        .iter()
        .filter(|r| r["success"] == json!(true))
        .count();
    Ok(Json(json!({
        "succeeded": ok, "failed": results.len() - ok, "results": results,
    })))
}

/// POST /api/users/invite {email, role?, name?} — real invite
/// mail via tenant dispatch (Node fake-returned success without
/// sending; that is not ported). Existing profile = conflict.
pub async fn invite(
    State(s): State<UsersState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let email = str_field(&body, "email")
        .filter(|e| is_email(e))
        .ok_or_else(|| ApiError::bad("email must be an email"))?
        .to_string();
    let role = body_role(&body)?.unwrap_or("employee");
    assert_no_conflict(&s, t, Some(&email), None, None).await?;
    let (host, workspace) = match &ctx {
        Some(Extension(c)) => (
            c.canonical_host
                .clone()
                .or_else(|| c.record.main_host.clone())
                .or_else(|| c.base_domain.as_ref().map(|d| format!("{}.{d}", c.slug))),
            c.record.name.clone().unwrap_or_else(|| c.slug.clone()),
        ),
        None => (None, "EcoMate".to_string()),
    };
    let link = host
        .and_then(|h| ecomate_domain::tenancy::website_origin(Some(&h)))
        .map(|origin| format!("{origin}/"))
        .ok_or_else(|| ApiError::bad("Website domain is not configured for invitations"))?;
    let name = str_field(&body, "name").unwrap_or_default();
    let greeting = if name.is_empty() {
        "Hi,".to_string()
    } else {
        format!("Hi {name},")
    };
    let text = format!(
        "{greeting}\n\nYou have been invited to join {workspace} on EcoMate \
         as {role}. Open {link} and sign up with this email address \
         ({email}) to accept the invitation."
    );
    let html = format!(
        "<p>{greeting}</p><p>You have been invited to join <strong>{workspace}</strong> \
         on EcoMate as {role}.</p><p>Open <a href=\"{link}\">{link}</a> and sign up \
         with this email address ({email}) to accept the invitation.</p>"
    );
    let reference = format!("users-invite-{}", Uuid::new_v4());
    crate::mail::send_tenant_email(
        &s.db,
        t,
        &crate::mail::TenantMail {
            to: email.clone(),
            subject: format!("You are invited to join {workspace} on EcoMate"),
            html: Some(html),
            text: Some(text),
            reply_to: None,
        },
        &reference,
    )
    .await
    .map_err(ApiError)?;
    Ok(Json(json!({
        "message": "Invitation sent", "email": email, "role": role,
    })))
}

/// POST /api/users/{id}/reset-mfa — owner-only MFA reset for
/// admin/staff (never the owner, never self, never while
/// impersonated). Central leg deletes the enrolment, revokes
/// sessions and emails the user; an AuditLog entry lands here.
pub async fn reset_mfa(
    State(s): State<UsersState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let actor = user
        .as_ref()
        .map(|Extension(u)| u)
        .ok_or_else(|| ApiError(HttpError::unauthorized("Unauthorized")))?;
    if actor.role != UserRole::Superadmin {
        return Err(ApiError::forbidden(
            "Only the owner may reset another user's MFA",
        ));
    }
    if actor.impersonated {
        return Err(ApiError::forbidden(
            "MFA cannot be reset during an impersonated session",
        ));
    }
    if p1 == actor.user_id {
        return Err(ApiError::bad(
            "Use the MFA section on your own account page to manage your own MFA",
        ));
    }
    let target_id = p1.clone();
    let row = with_tenant(
        &s.db,
        t,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..Default::default()
        },
        |conn| Box::pin(async move { repo::profile_by(conn, t, "id", &target_id).await }),
    )
    .await?;
    let Some((profile, ba_id)) = row else {
        return Err(ApiError::not_found("User not found"));
    };
    let Some(ba_id) = ba_id.filter(|v| !v.is_empty()) else {
        return Err(ApiError::bad(
            "This user has no central auth account; MFA reset is not available",
        ));
    };
    if ba_id == actor.central_user_id {
        return Err(ApiError::bad(
            "Use the MFA section on your own account page to manage your own MFA",
        ));
    }
    // Owner target is never resettable from inside the tenant;
    // customer/unknown targets are out of scope (admin/staff only).
    let target_role = role_for(t, Some(&ba_id)).await?;
    if target_role == "superadmin" {
        return Err(ApiError::forbidden(
            "The owner's MFA cannot be reset from inside the workspace",
        ));
    }
    if !matches!(
        target_role,
        "admin" | "employee" | "cashier" | "packing_assistant"
    ) {
        return Err(ApiError::forbidden(
            "MFA reset is available for admin and staff users only",
        ));
    }
    let email = profile["email"].as_str().unwrap_or_default().to_string();
    let result = central::reset_mfa(&ba_id, &email, &actor.central_user_id).await?;
    // Audit entry (best-effort after the irreversible central
    // leg; failure logs loud, never fakes the reset result).
    let actor_id = actor.user_id.clone();
    let sessions_revoked = result["sessionsRevoked"].clone();
    let audit = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "AuditLog"
                     (tenant_id, id, action, "entityType", "entityId",
                      metadata, "createdAt")
                   VALUES ($1::uuid, gen_random_uuid()::text,
                     'users.mfa.reset', 'User', $2, $3::jsonb, now())"#,
            )
            .bind(t)
            .bind(&p1)
            .bind(
                json!({
                    "actorUserId": actor_id,
                    "targetRole": target_role,
                    "sessionsRevoked": sessions_revoked,
                })
                .to_string(),
            )
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await;
    if let Err(e) = audit {
        tracing::error!(error = %e.0.message, "users.mfa.reset audit insert failed");
    }
    Ok(Json(json!({
        "success": true,
        "sessionsRevoked": result["sessionsRevoked"],
        "emailSent": result["emailSent"],
    })))
}
