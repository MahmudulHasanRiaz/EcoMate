//! Task productivity SQL (see repo.rs header).
use super::dto::*;
use super::repo::db_err;
use serde_json::{Value, json};
use sqlx::PgConnection;
use std::collections::HashMap;
use uuid::Uuid;

fn gs<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

// ── Task productivity ────────────────────────────────────────

pub(super) async fn task_productivity(
    conn: &mut PgConnection,
    t: Uuid,
    range: &Range,
    department_id: Option<&str>,
    employee_id: Option<&str>,
    page: i64,
    per_page: i64,
) -> Result<Value, ApiError> {
    let emp_rows: Vec<(Value, i64)> = sqlx::query_as(
        r#"SELECT jsonb_build_object('id',e.id,'employeeId',e."employeeId",
             'betterAuthUserId',e."betterAuthUserId",
             'profilePictureUrl',e."profilePictureUrl",
             'department',d.name,'designation',g.name) AS j,
             count(*) OVER() AS total
           FROM "Employee" e
           LEFT JOIN "Department" d ON d.id=e."departmentId" AND d.tenant_id=$1::uuid
           LEFT JOIN "Designation" g ON g.id=e."designationId" AND g.tenant_id=$1::uuid
           WHERE e.tenant_id=$1::uuid AND e.status='active'
             AND ($2::text IS NULL OR e.id=$2)
             AND ($3::text IS NULL OR e."departmentId"=$3)
           ORDER BY e."createdAt" ASC, e.id ASC
           LIMIT $4 OFFSET $5"#,
    )
    .bind(t)
    .bind(employee_id.filter(|s| !s.is_empty()))
    .bind(department_id.filter(|s| !s.is_empty()))
    .bind(per_page)
    .bind((page - 1) * per_page)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let total = match emp_rows.first() {
        Some(r) => r.1,
        None => {
            let c: (i64,) = sqlx::query_as(
                r#"SELECT count(*)::bigint FROM "Employee" e
                   WHERE e.tenant_id=$1::uuid AND e.status='active'
                     AND ($2::text IS NULL OR e.id=$2)
                     AND ($3::text IS NULL OR e."departmentId"=$3)"#,
            )
            .bind(t)
            .bind(employee_id.filter(|s| !s.is_empty()))
            .bind(department_id.filter(|s| !s.is_empty()))
            .fetch_one(&mut *conn)
            .await
            .map_err(db_err)?;
            c.0
        }
    };
    let employees: Vec<Value> = emp_rows.into_iter().map(|r| r.0).collect();
    let emp_ids: Vec<String> = employees
        .iter()
        .filter_map(|e| gs(e, "id").map(str::to_string))
        .collect();

    let mut assigned: HashMap<String, i64> = HashMap::new();
    let mut completed: HashMap<String, i64> = HashMap::new();
    let mut time_map: HashMap<String, (f64, f64)> = HashMap::new();
    if !emp_ids.is_empty() {
        for (map, sql) in [
            (
                &mut assigned,
                r#"SELECT "assignedEmployeeId" AS id,count(*)::bigint AS n
                   FROM "Task" WHERE tenant_id=$1::uuid
                     AND "assignedEmployeeId"=ANY($2::text[])
                     AND "createdAt">=$3::timestamp AND "createdAt"<$4::timestamp
                   GROUP BY "assignedEmployeeId""#,
            ),
            (
                &mut completed,
                r#"SELECT "assignedEmployeeId" AS id,count(*)::bigint AS n
                   FROM "Task" WHERE tenant_id=$1::uuid
                     AND "assignedEmployeeId"=ANY($2::text[])
                     AND status='done'::"TaskStatus"
                     AND "updatedAt">=$3::timestamp AND "updatedAt"<$4::timestamp
                   GROUP BY "assignedEmployeeId""#,
            ),
        ] {
            let rows: Vec<(String, i64)> = sqlx::query_as(sql)
                .bind(t)
                .bind(&emp_ids)
                .bind(&range.start_wall)
                .bind(&range.end_wall)
                .fetch_all(&mut *conn)
                .await
                .map_err(db_err)?;
            for (id, n) in rows {
                map.insert(id, n);
            }
        }
        let rows: Vec<(String, i64, f64)> = sqlx::query_as(
            r#"SELECT "employeeId" AS id,
                 COALESCE(SUM("durationSec"),0)::bigint AS "sumSec",
                 COALESCE(AVG("durationSec"),0)::float8 AS "avgSec"
               FROM "TaskTimeEntry" WHERE tenant_id=$1::uuid
                 AND "employeeId"=ANY($2::text[])
                 AND status IN ('completed','paused')
                 AND "startedAt">=$3::timestamp AND "startedAt"<$4::timestamp
               GROUP BY "employeeId""#,
        )
        .bind(t)
        .bind(&emp_ids)
        .bind(&range.start_wall)
        .bind(&range.end_wall)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        for (id, sum, avg) in rows {
            time_map.insert(id, (sum as f64, avg));
        }
    }

    // Display names via "User" profile (loadProfileDisplays).
    let central_ids: Vec<String> = employees
        .iter()
        .filter_map(|e| gs(e, "betterAuthUserId").map(str::to_string))
        .collect();
    let mut display: HashMap<String, (String, String)> = HashMap::new();
    if !central_ids.is_empty() {
        let rows: Vec<(Value,)> = sqlx::query_as(
            r#"SELECT jsonb_build_object('betterAuthUserId',u."betterAuthUserId",
                 'firstName',u."firstName",'lastName',u."lastName",
                 'email',u.email) AS j
               FROM "User" u WHERE u.tenant_id=$1::uuid
                 AND u."betterAuthUserId"=ANY($2::text[])"#,
        )
        .bind(t)
        .bind(&central_ids)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        for (p,) in rows {
            if let Some(c) = gs(&p, "betterAuthUserId") {
                let name = format!(
                    "{} {}",
                    gs(&p, "firstName").unwrap_or(""),
                    gs(&p, "lastName").unwrap_or("")
                )
                .trim()
                .to_string();
                display.insert(
                    c.to_string(),
                    (name, gs(&p, "email").unwrap_or("").to_string()),
                );
            }
        }
    }

    // Totals over the page's empIds (Node behaviour, preserved).
    let total_assigned: i64 = assigned.values().sum();
    let total_completed: i64 = completed.values().sum();
    let total_time: f64 = time_map.values().map(|v| v.0).sum();
    let rows: Vec<Value> = employees
        .iter()
        .map(|emp| {
            let eid = gs(emp, "id").unwrap_or("");
            let a = assigned.get(eid).copied().unwrap_or(0);
            let c = completed.get(eid).copied().unwrap_or(0);
            let (sum_sec, avg_sec) = time_map.get(eid).copied().unwrap_or((0.0, 0.0));
            let central = gs(emp, "betterAuthUserId").unwrap_or("");
            let (name, email) = display
                .get(central)
                .cloned()
                .unwrap_or_else(|| ("Unknown".into(), String::new()));
            let name = if name.is_empty() {
                "Unknown".into()
            } else {
                name
            };
            json!({
                "employeeId": eid,
                "employeeCode": emp.get("employeeId").cloned().unwrap_or(Value::Null),
                "name": name, "email": email,
                "avatar": emp.get("profilePictureUrl").cloned().unwrap_or(Value::Null),
                "department": emp.get("department").cloned().unwrap_or(Value::Null),
                "designation": emp.get("designation").cloned().unwrap_or(Value::Null),
                "assigned": a, "completed": c,
                "pending": (a - c).max(0),
                "completionRate": pct(c, a),
                "timeSpentMinutes": (sum_sec / 60.0).ceil() as i64,
                "timeSpentDisplay": format_duration(sum_sec),
                "avgTaskDurationMinutes": (avg_sec / 60.0).ceil() as i64,
                "avgTaskDurationDisplay": format_duration(avg_sec),
            })
        })
        .collect();
    Ok(json!({
        "data": rows,
        "summary": {
            "totalAssigned": total_assigned,
            "totalCompleted": total_completed,
            "totalPending": (total_assigned - total_completed).max(0),
            "totalTimeSpentMinutes": (total_time / 60.0).ceil() as i64,
            "completionRate": pct(total_completed, total_assigned),
        },
        "meta": {
            "page": page, "perPage": per_page, "total": total,
            "totalPages": (total as f64 / per_page as f64).ceil() as i64,
            "from": range.from_day, "to": range.to_day,
            "dateSemantics": {
                "assigned": "Task.createdAt within date range",
                "completed": "Task.status=done AND Task.updatedAt within date range",
                "timeSpent": "TaskTimeEntry.startedAt within date range",
            },
        },
    }))
}
