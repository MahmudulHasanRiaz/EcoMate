//! DELETE /api/employees/{id} + GET /api/employees/search/
//! ba-users (Node EmployeesService.remove / searchBaUsers).
//! Saga order exact: findOne -> delete-guard precheck ->
//! central membership restore/remove -> local delete tx with
//! guard recheck. Absent central secret = named conditional
//! 501 before central/local writes.

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::with_tenant;
use serde_json::{Value, json};

use super::central;
use super::dto::{ApiError, HandlerResult};
use super::employee_common as ec;
use super::handlers::HrState;
use super::repo;
use crate::guard::{map_org_role, map_user_role};
use crate::tenant_middleware::TenantContext;

const GUARD_TABLES: &[&str] = &[
    "Payslip",
    "SalaryStructure",
    "EmployeeEarning",
    "EmployeeDeduction",
    "CommissionRule",
    "CommissionEarning",
    "LeaveRequest",
    "AttendanceDay",
    "EmployeeBankAccount",
    "EmploymentHistory",
    "WeeklyOff",
];
const BLOCKED: &str = "Employee has financial/history records — archive instead of deleting.";

async fn guard_blocked(
    conn: &mut sqlx::PgConnection,
    t: uuid::Uuid,
    id: &str,
) -> Result<bool, ApiError> {
    for table in GUARD_TABLES {
        let sql = format!(
            "SELECT EXISTS(SELECT 1 FROM \"{table}\" \
             WHERE tenant_id=$1::uuid AND \"employeeId\"=$2)"
        );
        let blocked: bool = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t)
            .bind(id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
        if blocked {
            return Ok(true);
        }
    }
    Ok(false)
}

pub async fn employee_delete(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let emp_id = id.clone();
    // findOne detail (returned after delete, Node parity).
    let emp = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move { ec::employee_detail(conn, t, &emp_id, true, true).await })
    })
    .await?
    .ok_or_else(|| ApiError::not_found("Employee not found"))?;
    let ba_id = emp["betterAuthUserId"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    // Guard precheck before any central write.
    let emp_id2 = id.clone();
    let blocked = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move { guard_blocked(conn, t, &emp_id2).await })
    })
    .await?;
    if blocked {
        return Err(ApiError::conflict(BLOCKED));
    }
    // Central membership restore/remove (501 seam if absent).
    let org_id = t.to_string();
    let current_org_role = central::member_role(&org_id, &ba_id).await?;
    let current_role = current_org_role.as_deref().and_then(map_org_role);
    let restored = match current_role {
        Some(r) if r.as_str() != "employee" => Some(r.as_str().to_string()),
        _ => None,
    };
    let org_role = restored.as_deref().and_then(map_user_role);
    central::update_user_org(&ba_id, &org_id, org_role).await?;
    // Local delete tx, guard recheck inside.
    let emp_id3 = id.clone();
    with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            if guard_blocked(conn, t, &emp_id3).await? {
                return Err(ApiError::conflict(BLOCKED));
            }
            let res = sqlx::query("DELETE FROM \"Employee\" WHERE tenant_id=$1::uuid AND id=$2")
                .bind(t)
                .bind(&emp_id3)
                .execute(&mut *conn)
                .await;
            if let Err(e) = res {
                let code = match &e {
                    sqlx::Error::Database(db) => db.code().map(|c| c.to_string()),
                    _ => None,
                };
                if code.as_deref() == Some("23503") {
                    return Err(ApiError::conflict(BLOCKED));
                }
                return Err(repo::db_err(e));
            }
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    let out = ec::attach_identity(&s, t, emp, None).await?;
    Ok(Json(out))
}

pub async fn search_ba_users(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<HashMap<String, String>>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let query = q.get("q").cloned().unwrap_or_default();
    // Central search first (501 seam when secret absent).
    let found = central::search_users(&query).await?;
    let ids: Vec<String> = found.iter().map(|u| u.id.clone()).collect();
    let employed: Vec<String> = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(String,)> = sqlx::query_as(
                "SELECT \"betterAuthUserId\" FROM \"Employee\" \
                 WHERE tenant_id=$1::uuid AND \"betterAuthUserId\" = ANY($2::text[])",
            )
            .bind(t)
            .bind(&ids)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows.into_iter().map(|r| r.0).collect())
        })
    })
    .await?;
    let roles = central::member_roles_safe(&t.to_string()).await;
    let data: Vec<Value> = found
        .into_iter()
        .filter(|u| !employed.contains(&u.id))
        .map(|u| {
            let role = roles
                .get(&u.id)
                .and_then(|r| map_org_role(r))
                .map(|r| r.as_str().to_string())
                .unwrap_or_else(|| "customer".into());
            json!({"id": u.id, "name": u.name, "email": u.email, "role": role})
        })
        .collect();
    Ok(Json(json!({"data": data})))
}
