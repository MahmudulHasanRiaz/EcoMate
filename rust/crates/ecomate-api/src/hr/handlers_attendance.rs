//! Attendance clock state machine + reads (Node
//! hr-attendance.service: FOR UPDATE day lock, Bangla
//! messages verbatim, APP/MACHINE mode gate).
use super::dto::*;
use super::handlers::HrState;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Query, State};
use ecomate_db::with_tenant;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

const DAY_J: &str = "((to_jsonb(d)-'tenant_id')||jsonb_build_object('tenantId',d.tenant_id::text,\
'sessions',COALESCE((SELECT jsonb_agg((to_jsonb(s)-'tenant_id')||jsonb_build_object(\
'tenantId',s.tenant_id::text,'breaks',COALESCE((SELECT jsonb_agg((to_jsonb(b)-'tenant_id')||\
jsonb_build_object('tenantId',b.tenant_id::text) ORDER BY b.\"startedAt\") \
FROM \"AttendanceBreak\" b WHERE b.tenant_id=$1::uuid AND b.\"sessionId\"=s.id),'[]'::jsonb)) \
ORDER BY s.\"checkInAt\") FROM \"AttendanceSession\" s \
WHERE s.tenant_id=$1::uuid AND s.\"dayId\"=d.id),'[]'::jsonb)))";

async fn day_row(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    day_id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {DAY_J} AS j FROM \"AttendanceDay\" d WHERE d.tenant_id=$1::uuid AND d.id=$2"
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(day_id)
        .fetch_optional(conn)
        .await
        .map_err(repo::db_err)?;
    Ok(row.map(|r| r.0))
}

/// Employee + APP-path gate (mode from AttendanceSettings).
async fn employee_gate(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    employee_id: &str,
    check_status: bool,
) -> Result<(String, Option<String>), ApiError> {
    let emp: Option<(String, Option<String>)> = sqlx::query_as(
        "SELECT status::text, \"attendanceMethod\"::text FROM \"Employee\" \
         WHERE tenant_id=$1::uuid AND id=$2",
    )
    .bind(t)
    .bind(employee_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let (status, method) = emp.ok_or_else(|| ApiError::not_found("Employee not found"))?;
    if check_status && (status == "terminated" || status == "inactive") {
        return Err(ApiError::bad(format!(
            "Cannot record attendance for an {status} employee"
        )));
    }
    let mode: Option<(String,)> = sqlx::query_as(
        "SELECT mode::text FROM \"AttendanceSettings\" \
         WHERE tenant_id=$1::uuid AND id='global' LIMIT 1",
    )
    .bind(t)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let mode = mode.map(|r| r.0).unwrap_or_else(|| "APP".into());
    if method.as_deref() == Some("NONE") {
        return Err(ApiError::bad("This employee's attendance is disabled."));
    }
    if mode == "MACHINE" {
        return Err(ApiError::bad(
            "Application attendance is disabled in MACHINE mode.",
        ));
    }
    if mode == "BOTH" && method.as_deref() == Some("MACHINE") {
        return Err(ApiError::bad(
            "This employee uses machine attendance. Application check-in is disabled.",
        ));
    }
    Ok((status, method))
}

#[derive(Clone, Copy, PartialEq)]
enum Clock {
    In,
    BreakStart,
    BreakEnd,
    Out,
}

async fn clock_action(
    s: HrState,
    t: Uuid,
    employee_id: String,
    note: Option<String>,
    date: Option<String>,
    action: Clock,
) -> Result<Value, ApiError> {
    let date = match &date {
        Some(d) => repo::valid_date(&d[..10.min(d.len())])?,
        None => repo::dhaka_today(),
    };
    with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let (_, method) = employee_gate(conn, t, &employee_id, action == Clock::In).await?;
            // Day lock (Node runDayTx FOR UPDATE).
            let locked: Option<(String,)> = sqlx::query_as(
                "SELECT id FROM \"AttendanceDay\" WHERE tenant_id=$1::uuid \
                 AND \"employeeId\"=$2 AND date=$3::date FOR UPDATE",
            )
            .bind(t)
            .bind(&employee_id)
            .bind(&date)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let day_id = match locked {
                Some((id,)) => {
                    if let Some(n) = &note {
                        sqlx::query(
                            "UPDATE \"AttendanceDay\" SET note=$3,\"updatedAt\"=now() \
                             WHERE tenant_id=$1::uuid AND id=$2",
                        )
                        .bind(t)
                        .bind(&id)
                        .bind(n)
                        .execute(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                    }
                    id
                }
                None => {
                    if action != Clock::In {
                        return Err(ApiError::bad(match action {
                            Clock::BreakStart => "Check In করার আগে Break শুরু করা যাবে না।",
                            _ => "কোনো চলমান Session নেই।",
                        }));
                    }
                    let new_id = repo::new_id();
                    sqlx::query(
                        "INSERT INTO \"AttendanceDay\" (tenant_id,id,\"employeeId\",date,status,\
                         \"attendanceMethod\",note,\"createdAt\",\"updatedAt\") \
                         VALUES ($1::uuid,$2,$3,$4::date,'PRESENT',$5::\"AttendanceMethod\",$6,now(),now())",
                    )
                    .bind(t)
                    .bind(&new_id)
                    .bind(&employee_id)
                    .bind(&date)
                    .bind(method.as_deref().unwrap_or("APP"))
                    .bind(&note)
                    .execute(&mut *conn)
                    .await
                    .map_err(|e| match repo::db_err(e) {
                        ApiError(h) if h.status == 409 => ApiError::conflict(
                            "এই Employee-এর জন্য আজকের Attendance ইতিমধ্যে শুরু হয়েছে।",
                        ),
                        other => other,
                    })?;
                    new_id
                }
            };
            let open: Option<(String,)> = sqlx::query_as(
                "SELECT id FROM \"AttendanceSession\" WHERE tenant_id=$1::uuid \
                 AND \"dayId\"=$2 AND \"checkOutAt\" IS NULL \
                 ORDER BY \"checkInAt\" ASC LIMIT 1",
            )
            .bind(t)
            .bind(&day_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            match action {
                Clock::In => {
                    if open.is_some() {
                        return Err(ApiError::conflict(
                            "এই Employee-এর জন্য আজকের Attendance ইতিমধ্যে শুরু হয়েছে।",
                        ));
                    }
                    let sid = repo::new_id();
                    sqlx::query(
                        "INSERT INTO \"AttendanceSession\" (tenant_id,id,\"dayId\",source,\
                         \"checkInAt\",\"createdAt\",\"updatedAt\") \
                         VALUES ($1::uuid,$2,$3,'APP',now(),now(),now())",
                    )
                    .bind(t)
                    .bind(&sid)
                    .bind(&day_id)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    let sql = format!(
                        "SELECT {} AS j FROM \"AttendanceSession\" s \
                         WHERE s.tenant_id=$1::uuid AND s.id=$2",
                        repo::jrow("s")
                    );
                    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                        .bind(t)
                        .bind(&sid)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                    Ok::<_, ApiError>(row.map(|r| r.0).unwrap_or(Value::Null))
                }
                Clock::BreakStart => {
                    let (sid,) =
                        open.ok_or_else(|| ApiError::bad("Check In করার আগে Break শুরু করা যাবে না।"))?;
                    let open_break: Option<(String,)> = sqlx::query_as(
                        "SELECT id FROM \"AttendanceBreak\" WHERE tenant_id=$1::uuid \
                         AND \"sessionId\"=$2 AND \"endedAt\" IS NULL LIMIT 1",
                    )
                    .bind(t)
                    .bind(&sid)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    if open_break.is_some() {
                        return Err(ApiError::conflict("ইতিমধ্যে Break চলছে।"));
                    }
                    let bid = repo::new_id();
                    sqlx::query(
                        "INSERT INTO \"AttendanceBreak\" (tenant_id,id,\"sessionId\",\
                         \"startedAt\",\"createdAt\",\"updatedAt\") \
                         VALUES ($1::uuid,$2,$3,now(),now(),now())",
                    )
                    .bind(t)
                    .bind(&bid)
                    .bind(&sid)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    let sql = format!(
                        "SELECT {} AS j FROM \"AttendanceBreak\" b \
                         WHERE b.tenant_id=$1::uuid AND b.id=$2",
                        repo::jrow("b")
                    );
                    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                        .bind(t)
                        .bind(&bid)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                    Ok(row.map(|r| r.0).unwrap_or(Value::Null))
                }
                Clock::BreakEnd => {
                    let (sid,) = open.ok_or_else(|| ApiError::bad("কোনো চলমান Session নেই।"))?;
                    let open_break: Option<(String,)> = sqlx::query_as(
                        "SELECT id FROM \"AttendanceBreak\" WHERE tenant_id=$1::uuid \
                         AND \"sessionId\"=$2 AND \"endedAt\" IS NULL LIMIT 1",
                    )
                    .bind(t)
                    .bind(&sid)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    let (bid,) = open_break.ok_or_else(|| ApiError::bad("কোনো চলমান Break নেই।"))?;
                    sqlx::query(
                        "UPDATE \"AttendanceBreak\" SET \"endedAt\"=now(),\"updatedAt\"=now() \
                         WHERE tenant_id=$1::uuid AND id=$2",
                    )
                    .bind(t)
                    .bind(&bid)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    let sql = format!(
                        "SELECT {} AS j FROM \"AttendanceBreak\" b \
                         WHERE b.tenant_id=$1::uuid AND b.id=$2",
                        repo::jrow("b")
                    );
                    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                        .bind(t)
                        .bind(&bid)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                    Ok(row.map(|r| r.0).unwrap_or(Value::Null))
                }
                Clock::Out => {
                    let (sid,) = open.ok_or_else(|| ApiError::bad("কোনো চলমান Session নেই।"))?;
                    let open_break: Option<(String,)> = sqlx::query_as(
                        "SELECT id FROM \"AttendanceBreak\" WHERE tenant_id=$1::uuid \
                         AND \"sessionId\"=$2 AND \"endedAt\" IS NULL LIMIT 1",
                    )
                    .bind(t)
                    .bind(&sid)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    if open_break.is_some() {
                        return Err(ApiError::bad("Check Out করার আগে active Break শেষ করুন।"));
                    }
                    sqlx::query(
                        "UPDATE \"AttendanceSession\" SET \"checkOutAt\"=now(),\"updatedAt\"=now() \
                         WHERE tenant_id=$1::uuid AND id=$2",
                    )
                    .bind(t)
                    .bind(&sid)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    materialize(conn, t, &day_id).await?;
                    day_row(conn, t, &day_id)
                        .await?
                        .ok_or_else(|| ApiError::not_found("Attendance day not found"))
                }
            }
        })
    })
    .await
}

/// worked/break minutes from sessions+breaks (Node computeMinutes).
async fn materialize(conn: &mut sqlx::PgConnection, t: Uuid, day_id: &str) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE \"AttendanceDay\" d SET \
         \"workedMinutes\"=GREATEST(0,COALESCE((SELECT floor(sum(extract(epoch FROM \
           (COALESCE(s.\"checkOutAt\",now())-s.\"checkInAt\")))/60)::int \
           FROM \"AttendanceSession\" s WHERE s.tenant_id=$1::uuid AND s.\"dayId\"=d.id),0) \
           - COALESCE((SELECT floor(sum(extract(epoch FROM \
           (COALESCE(b.\"endedAt\",now())-b.\"startedAt\")))/60)::int \
           FROM \"AttendanceBreak\" b JOIN \"AttendanceSession\" s2 ON s2.id=b.\"sessionId\" \
           WHERE b.tenant_id=$1::uuid AND s2.\"dayId\"=d.id),0)), \
         \"breakMinutes\"=COALESCE((SELECT floor(sum(extract(epoch FROM \
           (COALESCE(b.\"endedAt\",now())-b.\"startedAt\")))/60)::int \
           FROM \"AttendanceBreak\" b JOIN \"AttendanceSession\" s2 ON s2.id=b.\"sessionId\" \
           WHERE b.tenant_id=$1::uuid AND s2.\"dayId\"=d.id),0), \
         \"updatedAt\"=now() WHERE d.tenant_id=$1::uuid AND d.id=$2",
    )
    .bind(t)
    .bind(day_id)
    .execute(conn)
    .await
    .map_err(repo::db_err)?;
    Ok(())
}

pub async fn check_in(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Json(d): Json<ClockDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let emp = d.employee_id.clone().unwrap_or_default();
    Ok(Json(
        clock_action(s, t, emp, d.note, d.date, Clock::In).await?,
    ))
}
pub async fn break_start(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Json(d): Json<ClockDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let emp = d.employee_id.clone().unwrap_or_default();
    Ok(Json(
        clock_action(s, t, emp, None, d.date, Clock::BreakStart).await?,
    ))
}
pub async fn break_end(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Json(d): Json<ClockDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let emp = d.employee_id.clone().unwrap_or_default();
    Ok(Json(
        clock_action(s, t, emp, None, d.date, Clock::BreakEnd).await?,
    ))
}
pub async fn check_out(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Json(d): Json<ClockDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let emp = d.employee_id.clone().unwrap_or_default();
    Ok(Json(
        clock_action(s, t, emp, d.note, d.date, Clock::Out).await?,
    ))
}

/// Shared with self-service (employee resolved there).
pub async fn clock_for_employee(
    s: HrState,
    t: Uuid,
    employee_id: String,
    note: Option<String>,
    action: &str,
) -> Result<Value, ApiError> {
    let a = match action {
        "in" => Clock::In,
        "break-start" => Clock::BreakStart,
        "break-end" => Clock::BreakEnd,
        _ => Clock::Out,
    };
    clock_action(s, t, employee_id, note, None, a).await
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayQuery {
    pub employee_id: Option<String>,
    pub date: Option<String>,
}

pub async fn today(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<TodayQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let employee_id = q.employee_id.clone().unwrap_or_default();
    let date = match &q.date {
        Some(d) => repo::valid_date(&d[..10.min(d.len())])?,
        None => repo::dhaka_today(),
    };
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let emp: Option<(Option<String>,)> = sqlx::query_as(
                "SELECT \"attendanceMethod\"::text FROM \"Employee\" \
                 WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(&employee_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let method = emp
                .ok_or_else(|| ApiError::not_found("Employee not found"))?
                .0;
            let mode: Option<(String,)> = sqlx::query_as(
                "SELECT mode::text FROM \"AttendanceSettings\" \
                 WHERE tenant_id=$1::uuid AND id='global' LIMIT 1",
            )
            .bind(t)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let mode = mode.map(|r| r.0).unwrap_or_else(|| "APP".into());
            let (allowed, blocked) = if method.as_deref() == Some("NONE") {
                (false, Some("This employee's attendance is disabled."))
            } else if mode == "MACHINE" {
                (
                    false,
                    Some("Application attendance is disabled in MACHINE mode."),
                )
            } else if mode == "BOTH" && method.as_deref() == Some("MACHINE") {
                (
                    false,
                    Some(
                        "This employee uses machine attendance. Application check-in is disabled.",
                    ),
                )
            } else {
                (true, None)
            };
            let sql = format!(
                "SELECT {DAY_J} AS j FROM \"AttendanceDay\" d \
                 WHERE d.tenant_id=$1::uuid AND d.\"employeeId\"=$2 AND d.date=$3::date"
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&employee_id)
                .bind(&date)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let gate = json!({"appAttendanceAllowed":allowed,"blockedReason":blocked,
                "attendanceMethod":method,"mode":mode});
            let Some(day) = row.map(|r| r.0) else {
                let mut v = json!({"state":"not_checked_in","workedMinutes":0,
                    "breakMinutes":0,"workedSeconds":0,"breakSeconds":0,
                    "missingCheckout":false});
                if let (Some(o), Some(g)) = (v.as_object_mut(), gate.as_object()) {
                    for (k, val) in g {
                        o.insert(k.clone(), val.clone());
                    }
                }
                return Ok::<_, ApiError>(v);
            };
            let sessions = day["sessions"].as_array().cloned().unwrap_or_default();
            let open = sessions.iter().find(|s| s["checkOutAt"].is_null());
            let (state, missing) = match open {
                Some(s) => {
                    let on_break = s["breaks"]
                        .as_array()
                        .map(|bs| bs.iter().any(|b| b["endedAt"].is_null()))
                        .unwrap_or(false);
                    (if on_break { "on_break" } else { "working" }, true)
                }
                None if sessions.is_empty() => ("not_checked_in", false),
                None => ("checked_out", false),
            };
            let mut v = json!({"state":state,"day":day,"missingCheckout":missing,
                "workedMinutes":day["workedMinutes"],"breakMinutes":day["breakMinutes"],
                "scheduledMinutes":day["scheduledMinutes"],
                "overtimeMinutes":day["overtimeMinutes"],"lateMinutes":day["lateMinutes"],
                "earlyLeaveMinutes":day["earlyLeaveMinutes"],
                "outsideShift":day["outsideShift"]});
            if let Some(first) = sessions.first() {
                v["checkInAt"] = first["checkInAt"].clone();
            }
            if let Some(last) = sessions.last() {
                v["checkOutAt"] = last["checkOutAt"].clone();
            }
            if let (Some(o), Some(g)) = (v.as_object_mut(), gate.as_object()) {
                for (k, val) in g {
                    o.insert(k.clone(), val.clone());
                }
            }
            Ok(v)
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn attendance_list(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<AttendanceListQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (pg, per) = repo::page(&q.page, &q.per_page, 20);
    let (date, from, to, emp, status, dept) = (
        q.date.clone(),
        q.from.clone(),
        q.to.clone(),
        q.employee_id.clone(),
        q.status.clone(),
        q.department_id.clone(),
    );
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT ({DAY_J}||jsonb_build_object('employee',\
                 CASE WHEN e.id IS NULL THEN NULL ELSE jsonb_build_object(\
                 'employeeId',e.\"employeeId\",'status',e.status::text,\
                 'betterAuthUserId',e.\"betterAuthUserId\",\
                 'department',CASE WHEN dep.id IS NULL THEN NULL ELSE jsonb_build_object('name',dep.name) END,\
                 'designation',CASE WHEN des.id IS NULL THEN NULL ELSE jsonb_build_object('name',des.name) END) END,\
                 '_count',jsonb_build_object('sessions',jsonb_array_length({DAY_J}->'sessions')))) AS j, \
                 count(*) OVER() AS total \
                 FROM \"AttendanceDay\" d \
                 LEFT JOIN \"Employee\" e ON e.id=d.\"employeeId\" AND e.tenant_id=$1::uuid \
                 LEFT JOIN \"Department\" dep ON dep.id=e.\"departmentId\" AND dep.tenant_id=$1::uuid \
                 LEFT JOIN \"Designation\" des ON des.id=e.\"designationId\" AND des.tenant_id=$1::uuid \
                 WHERE d.tenant_id=$1::uuid \
                 AND ($2::text IS NULL OR d.date=$2::date) \
                 AND ($3::text IS NULL OR d.date>=$3::date) \
                 AND ($4::text IS NULL OR d.date<=$4::date) \
                 AND ($5::text IS NULL OR d.\"employeeId\"=$5) \
                 AND ($6::text IS NULL OR d.status::text=$6) \
                 AND ($7::text IS NULL OR e.\"departmentId\"=$7) \
                 ORDER BY d.date DESC, d.id DESC LIMIT $8 OFFSET $9"
            );
            let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(date)
                .bind(from)
                .bind(to)
                .bind(emp)
                .bind(status)
                .bind(dept)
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

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryQuery {
    pub employee_id: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub date: Option<String>,
}

pub async fn history(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<HistoryQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (emp, from, to) = (q.employee_id.clone(), q.from.clone(), q.to.clone());
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT {DAY_J} AS j FROM \"AttendanceDay\" d \
                 WHERE d.tenant_id=$1::uuid AND d.\"employeeId\"=$2 \
                 AND ($3::text IS NULL OR d.date>=$3::date) \
                 AND ($4::text IS NULL OR d.date<=$4::date) \
                 ORDER BY d.date DESC LIMIT 366"
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(emp)
                .bind(from)
                .bind(to)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(Value::Array(rows.into_iter().map(|r| r.0).collect()))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn report(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<HistoryQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (emp, from, to) = (
        q.employee_id.clone().unwrap_or_default(),
        q.from.clone(),
        q.to.clone(),
    );
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let row: (Value,) = sqlx::query_as(
                "SELECT jsonb_build_object(\
                 'employeeId',$2,'totalDays',count(*),\
                 'presentDays',count(*) FILTER (WHERE status::text IN ('PRESENT','LATE')),\
                 'lateDays',count(*) FILTER (WHERE status::text='LATE'),\
                 'absentDays',count(*) FILTER (WHERE status::text='ABSENT'),\
                 'onLeaveDays',count(*) FILTER (WHERE status::text='ON_LEAVE'),\
                 'weeklyOffDays',count(*) FILTER (WHERE status::text='WEEKLY_OFF'),\
                 'totalWorkedMinutes',COALESCE(sum(\"workedMinutes\"),0),\
                 'totalBreakMinutes',COALESCE(sum(\"breakMinutes\"),0),\
                 'totalOvertimeMinutes',COALESCE(sum(\"overtimeMinutes\"),0),\
                 'totalLateMinutes',COALESCE(sum(\"lateMinutes\"),0)) AS j \
                 FROM \"AttendanceDay\" WHERE tenant_id=$1::uuid AND \"employeeId\"=$2 \
                 AND ($3::text IS NULL OR date>=$3::date) \
                 AND ($4::text IS NULL OR date<=$4::date)",
            )
            .bind(t)
            .bind(&emp)
            .bind(from)
            .bind(to)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.0)
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn daily_overview(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<HistoryQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let date = match &q.date {
        Some(d) => repo::valid_date(&d[..10.min(d.len())])?,
        None => repo::dhaka_today(),
    };
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let row: (Value,) = sqlx::query_as(
                "SELECT jsonb_build_object('date',$2,\
                 'totalEmployees',(SELECT count(*) FROM \"Employee\" \
                   WHERE tenant_id=$1::uuid AND status::text NOT IN ('terminated','inactive')),\
                 'present',count(*) FILTER (WHERE d.status::text='PRESENT'),\
                 'late',count(*) FILTER (WHERE d.status::text='LATE'),\
                 'absent',count(*) FILTER (WHERE d.status::text='ABSENT'),\
                 'onLeave',count(*) FILTER (WHERE d.status::text='ON_LEAVE'),\
                 'weeklyOff',count(*) FILTER (WHERE d.status::text='WEEKLY_OFF'),\
                 'checkedIn',count(DISTINCT s.\"dayId\") FILTER (WHERE s.\"checkOutAt\" IS NULL)) AS j \
                 FROM \"AttendanceDay\" d \
                 LEFT JOIN \"AttendanceSession\" s ON s.\"dayId\"=d.id AND s.tenant_id=$1::uuid \
                 WHERE d.tenant_id=$1::uuid AND d.date=$2::date",
            )
            .bind(t)
            .bind(&date)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.0)
        })
    })
    .await?;
    Ok(Json(out))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdjustmentListQuery {
    pub employee_id: Option<String>,
    pub page: Option<String>,
    pub per_page: Option<String>,
}

pub async fn adjustments_list(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<AdjustmentListQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (pg, per) = repo::page(&q.page, &q.per_page, 20);
    let emp = q.employee_id.clone();
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT ({}||jsonb_build_object('employee',\
                 CASE WHEN e.id IS NULL THEN NULL ELSE jsonb_build_object(\
                 'employeeId',e.\"employeeId\",'betterAuthUserId',e.\"betterAuthUserId\") END)) AS j, \
                 count(*) OVER() AS total \
                 FROM \"AttendanceAdjustment\" adj \
                 LEFT JOIN \"Employee\" e ON e.id=adj.\"employeeId\" AND e.tenant_id=$1::uuid \
                 WHERE adj.tenant_id=$1::uuid \
                 AND ($2::text IS NULL OR adj.\"employeeId\"=$2) \
                 ORDER BY adj.\"adjustedAt\" DESC, adj.id DESC LIMIT $3 OFFSET $4",
                repo::jrow("adj")
            );
            let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(emp)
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

pub async fn adjustment_create(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(d): Json<AdjustDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let actor = user.map(|Extension(u)| u.user_id);
    let field = d.field.clone().unwrap_or_default();
    const ALL: [&str; 7] = [
        "status",
        "workedMinutes",
        "breakMinutes",
        "checkInAt",
        "checkOutAt",
        "startedAt",
        "endedAt",
    ];
    if !ALL.contains(&field.as_str()) {
        return Err(ApiError::bad(format!(
            "Unknown adjustment field '{field}'. Allowed: {}",
            ALL.join(", ")
        )));
    }
    if d.reason.as_deref().unwrap_or_default().is_empty() {
        return Err(ApiError::bad("Adjustment reason is required"));
    }
    let corrected = d.corrected_value.clone().unwrap_or_default();
    if corrected.is_empty() {
        return Err(ApiError::bad("correctedValue is required"));
    }
    let employee_id = d.employee_id.clone().unwrap_or_default();
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let exists: Option<(String,)> = sqlx::query_as(
                "SELECT id FROM \"Employee\" WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(&employee_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if exists.is_none() {
                return Err(ApiError::not_found("Employee not found"));
            }
            // Apply correction to target row when ids supplied.
            match field.as_str() {
                "status" => {
                    if let Some(day) = &d.day_id {
                        sqlx::query(
                            "UPDATE \"AttendanceDay\" SET status=$3,\"updatedAt\"=now() \
                             WHERE tenant_id=$1::uuid AND id=$2",
                        )
                        .bind(t)
                        .bind(day)
                        .bind(&corrected)
                        .execute(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                    }
                }
                "workedMinutes" | "breakMinutes" => {
                    if let Some(day) = &d.day_id {
                        let col = if field == "workedMinutes" {
                            "\"workedMinutes\""
                        } else {
                            "\"breakMinutes\""
                        };
                        let sql = format!(
                            "UPDATE \"AttendanceDay\" SET {col}=$3::int,\"updatedAt\"=now() \
                             WHERE tenant_id=$1::uuid AND id=$2"
                        );
                        sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                            .bind(t)
                            .bind(day)
                            .bind(&corrected)
                            .execute(&mut *conn)
                            .await
                            .map_err(repo::db_err)?;
                    }
                }
                "checkInAt" | "checkOutAt" => {
                    if let Some(sid) = &d.session_id {
                        let col = if field == "checkInAt" {
                            "\"checkInAt\""
                        } else {
                            "\"checkOutAt\""
                        };
                        let sql = format!(
                            "UPDATE \"AttendanceSession\" SET {col}=$3::timestamp,\"updatedAt\"=now() \
                             WHERE tenant_id=$1::uuid AND id=$2"
                        );
                        sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                            .bind(t)
                            .bind(sid)
                            .bind(&corrected)
                            .execute(&mut *conn)
                            .await
                            .map_err(repo::db_err)?;
                    }
                }
                _ => {
                    if let Some(bid) = &d.break_id {
                        let col = if field == "startedAt" {
                            "\"startedAt\""
                        } else {
                            "\"endedAt\""
                        };
                        let sql = format!(
                            "UPDATE \"AttendanceBreak\" SET {col}=$3::timestamp,\"updatedAt\"=now() \
                             WHERE tenant_id=$1::uuid AND id=$2"
                        );
                        sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                            .bind(t)
                            .bind(bid)
                            .bind(&corrected)
                            .execute(&mut *conn)
                            .await
                            .map_err(repo::db_err)?;
                    }
                }
            }
            let new_id = repo::new_id();
            sqlx::query(
                "INSERT INTO \"AttendanceAdjustment\" (tenant_id,id,\"employeeId\",\"dayId\",\
                 field,\"originalValue\",\"correctedValue\",reason,\"adjustedById\",\
                 \"adjustedAt\",\"createdAt\") \
                 VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,now(),now())",
            )
            .bind(t)
            .bind(&new_id)
            .bind(&employee_id)
            .bind(&d.day_id)
            .bind(&field)
            .bind(&d.original_value)
            .bind(&corrected)
            .bind(&d.reason)
            .bind(&actor)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let sql = format!(
                "SELECT {} AS j FROM \"AttendanceAdjustment\" adj \
                 WHERE adj.tenant_id=$1::uuid AND adj.id=$2",
                repo::jrow("adj")
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&new_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0).unwrap_or(Value::Null))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn day_create(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(d): Json<CreateDayDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let actor = user.map(|Extension(u)| u.user_id);
    let employee_id = d.employee_id.clone().unwrap_or_default();
    let date = repo::valid_date(d.date.as_deref().unwrap_or_default())?;
    let status = d.status.clone().unwrap_or_default();
    if d.reason.as_deref().unwrap_or_default().is_empty() {
        return Err(ApiError::bad("Adjustment reason is required"));
    }
    if !["ABSENT", "ON_LEAVE", "WEEKLY_OFF"].contains(&status.as_str()) {
        return Err(ApiError::bad(format!(
            "Invalid status '{status}'. Allowed: ABSENT, ON_LEAVE, WEEKLY_OFF"
        )));
    }
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let emp: Option<(String, Option<String>)> = sqlx::query_as(
                "SELECT status::text, \"attendanceMethod\"::text FROM \"Employee\" \
                 WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(&employee_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (emp_status, method) =
                emp.ok_or_else(|| ApiError::not_found("Employee not found"))?;
            if emp_status == "terminated" || emp_status == "inactive" {
                return Err(ApiError::bad(
                    "Cannot record attendance for a terminated/inactive employee",
                ));
            }
            let new_id = repo::new_id();
            sqlx::query(
                "INSERT INTO \"AttendanceDay\" (tenant_id,id,\"employeeId\",date,status,\
                 \"attendanceMethod\",note,\"createdAt\",\"updatedAt\") \
                 VALUES ($1::uuid,$2,$3,$4::date,$5,$6::\"AttendanceMethod\",$7,now(),now())",
            )
            .bind(t)
            .bind(&new_id)
            .bind(&employee_id)
            .bind(&date)
            .bind(&status)
            .bind(method.as_deref().unwrap_or("APP"))
            .bind(&d.note)
            .execute(&mut *conn)
            .await
            .map_err(|e| match repo::db_err(e) {
                ApiError(h) if h.status == 409 => {
                    ApiError::conflict("Attendance day already exists for this employee and date")
                }
                other => other,
            })?;
            sqlx::query(
                "INSERT INTO \"AttendanceAdjustment\" (tenant_id,id,\"employeeId\",\"dayId\",\
                 field,\"originalValue\",\"correctedValue\",reason,\"adjustedById\",\
                 \"adjustedAt\",\"createdAt\") \
                 VALUES ($1::uuid,$2,$3,$4,'status',NULL,$5,$6,$7,now(),now())",
            )
            .bind(t)
            .bind(repo::new_id())
            .bind(&employee_id)
            .bind(&new_id)
            .bind(&status)
            .bind(&d.reason)
            .bind(&actor)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            day_row(conn, t, &new_id)
                .await?
                .ok_or_else(|| ApiError::not_found("Attendance day not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn close_session(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(d): Json<CloseSessionDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let actor = user.map(|Extension(u)| u.user_id);
    if d.reason.as_deref().unwrap_or_default().is_empty() {
        return Err(ApiError::bad("Adjustment reason is required"));
    }
    let day_id = d.day_id.clone().unwrap_or_default();
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let day = day_row(conn, t, &day_id)
                .await?
                .ok_or_else(|| ApiError::not_found("Attendance day not found"))?;
            let employee_id = day["employeeId"].as_str().unwrap_or_default().to_string();
            sqlx::query(
                "UPDATE \"AttendanceBreak\" SET \"endedAt\"=now(),\"updatedAt\"=now() \
                 WHERE tenant_id=$1::uuid AND \"endedAt\" IS NULL AND \"sessionId\" IN \
                 (SELECT id FROM \"AttendanceSession\" WHERE tenant_id=$1::uuid AND \"dayId\"=$2)",
            )
            .bind(t)
            .bind(&day_id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            sqlx::query(
                "UPDATE \"AttendanceSession\" SET \"checkOutAt\"=now(),\"updatedAt\"=now() \
                 WHERE tenant_id=$1::uuid AND \"dayId\"=$2 AND \"checkOutAt\" IS NULL",
            )
            .bind(t)
            .bind(&day_id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            materialize(conn, t, &day_id).await?;
            sqlx::query(
                "INSERT INTO \"AttendanceAdjustment\" (tenant_id,id,\"employeeId\",\"dayId\",\
                 field,\"originalValue\",\"correctedValue\",reason,\"adjustedById\",\
                 \"adjustedAt\",\"createdAt\") \
                 VALUES ($1::uuid,$2,$3,$4,'checkOutAt',NULL,'closed',$5,$6,now(),now())",
            )
            .bind(t)
            .bind(repo::new_id())
            .bind(&employee_id)
            .bind(&day_id)
            .bind(&d.reason)
            .bind(&actor)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            day_row(conn, t, &day_id)
                .await?
                .ok_or_else(|| ApiError::not_found("Attendance day not found"))
        })
    })
    .await?;
    Ok(Json(out))
}
