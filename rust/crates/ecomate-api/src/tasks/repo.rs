//! Task SQL (Node tasks-drizzle.repository.ts, main 69d487c).
//! Enum trap: in_progress stored as DB label 'in progress'.
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;
pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error=%e,"tasks query failed");
    ApiError(HttpError::internal())
}
pub(super) const TASK_JSON: &str = r#"jsonb_build_object(
 'tenantId',t.tenant_id,'id',t.id,'displayId',t."displayId",'title',t.title,
 'status',CASE WHEN t.status::text='in progress' THEN 'in_progress' ELSE t.status::text END,
 'label',t.label::text,'priority',t.priority::text,'assignee',t.assignee,
 'assignedEmployeeId',t."assignedEmployeeId",'description',t.description,
 'dueDate',t."dueDate",'estimatedMinutes',t."estimatedMinutes",'actualMinutes',t."actualMinutes",
 'createdById',t."createdById",'createdAt',t."createdAt",'updatedAt',t."updatedAt",
 'createdBy',CASE WHEN cb.id IS NULL THEN NULL ELSE jsonb_build_object('id',cb.id,'firstName',cb."firstName",'lastName',cb."lastName",'email',cb.email) END,
 'assignedEmployee',CASE WHEN ae.id IS NULL THEN NULL ELSE jsonb_build_object('id',ae.id,'employeeId',ae."employeeId",'betterAuthUserId',ae."betterAuthUserId",'profilePictureUrl',ae."profilePictureUrl",'betterAuthUser',jsonb_build_object('name',COALESCE(NULLIF(TRIM(COALESCE(up."firstName",'')||' '||COALESCE(up."lastName",'')),''),''),'email',COALESCE(up.email,''),'image',NULL)) END)"#;
pub(super) const JOINS: &str = r#"LEFT JOIN "User" cb ON cb.id=t."createdById" AND cb.tenant_id=$1
 LEFT JOIN "Employee" ae ON ae.id=t."assignedEmployeeId" AND ae.tenant_id=$1
 LEFT JOIN "UserProfile" up ON up."betterAuthUserId"=ae."betterAuthUserId" AND up.tenant_id=$1"#;
pub(super) fn status_label(s: &str) -> Result<&str, ApiError> {
    Ok(match s {
        "backlog" => "backlog",
        "todo" => "todo",
        "in_progress" => "in progress",
        "done" => "done",
        "canceled" => "canceled",
        _ => return Err(ApiError::bad(format!("Invalid status: {s}"))),
    })
}
pub(super) fn label_label(s: &str) -> Result<&str, ApiError> {
    match s {
        "bug" | "feature" | "documentation" => Ok(s),
        _ => Err(ApiError::bad(format!("Invalid label: {s}"))),
    }
}
pub(super) fn priority_label(s: &str) -> Result<&str, ApiError> {
    match s {
        "low" | "medium" | "high" | "critical" => Ok(s),
        _ => Err(ApiError::bad(format!("Invalid priority: {s}"))),
    }
}
pub(super) fn escape_like(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}
pub(super) async fn one(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {TASK_JSON} AS j FROM "Task" t {JOINS} WHERE t.tenant_id=$1 AND t.id=$2"#
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}
pub(super) async fn recalc(conn: &mut PgConnection, t: Uuid, task: &str) -> Result<(), ApiError> {
    sqlx::query(r#"UPDATE "Task" SET "actualMinutes"=COALESCE((SELECT CEIL(SUM("durationSec")/60.0)::int FROM "TaskTimeEntry" WHERE tenant_id=$1 AND "taskId"=$2 AND status='completed'),0),"updatedAt"=(now() AT TIME ZONE 'UTC') WHERE tenant_id=$1 AND id=$2"#).bind(t).bind(task).execute(conn).await.map_err(db_err)?;
    Ok(())
}
pub(super) fn entry_json() -> &'static str {
    r#"jsonb_build_object('tenantId',te.tenant_id,'id',te.id,'taskId',te."taskId",'employeeId',te."employeeId",'startedAt',te."startedAt",'endedAt',te."endedAt",'durationSec',te."durationSec",'status',te.status::text,'notes',te.notes,'source',te.source,'createdAt',te."createdAt",'updatedAt',te."updatedAt")"#
}
pub(super) fn format_duration(sec: i64) -> String {
    if sec == 0 {
        return "0m".into();
    }
    let h = sec / 3600;
    let m = (sec % 3600 + 59) / 60;
    if h == 0 {
        format!("{m}m")
    } else {
        format!("{h}h {m}m")
    }
}
pub(super) fn meta(total: i64, page: i64, per: i64) -> Value {
    json!({"total":total,"page":page,"perPage":per,"totalPages":(total+per-1)/per})
}
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    #[test]
    fn labels() {
        assert_eq!(status_label("in_progress").unwrap(), "in progress");
        assert!(status_label("in progress").is_err());
        assert_eq!(format_duration(0), "0m");
        assert_eq!(format_duration(3661), "1h 2m");
    }
}
