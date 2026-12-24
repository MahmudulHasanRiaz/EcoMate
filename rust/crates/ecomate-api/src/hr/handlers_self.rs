//! Self-service (/api/hr/my/*): resolve employee by central
//! user id, ownership-scoped reads, clock/leave delegation.
use super::dto::*;
use super::handlers::HrState;
use super::handlers_attendance;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::with_tenant;
use serde_json::{Value, json};
use uuid::Uuid;

async fn resolve(
    s: &HrState,
    t: Uuid,
    user: &Option<Extension<AuthUser>>,
) -> Result<(String, Value), ApiError> {
    let central = user
        .as_ref()
        .map(|Extension(u)| u.central_user_id.clone())
        .unwrap_or_default();
    if central.is_empty() {
        return Err(ApiError::not_found(
            "No employee record is linked to this account",
        ));
    }
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT ({}||jsonb_build_object(\
                 'department',CASE WHEN d.id IS NULL THEN NULL ELSE (to_jsonb(d)-'tenant_id')||jsonb_build_object('tenantId',d.tenant_id::text) END,\
                 'designation',CASE WHEN g.id IS NULL THEN NULL ELSE (to_jsonb(g)-'tenant_id')||jsonb_build_object('tenantId',g.tenant_id::text) END,\
                 'reportingTo',CASE WHEN r.id IS NULL THEN NULL ELSE jsonb_build_object('employeeId',r.\"employeeId\",'betterAuthUserId',r.\"betterAuthUserId\",'betterAuthUser',jsonb_build_object('name',COALESCE(NULLIF(TRIM(COALESCE(mup.\"firstName\",'')||' '||COALESCE(mup.\"lastName\",'')),''),''))) END,\
                 'betterAuthUser',jsonb_build_object('name',COALESCE(NULLIF(TRIM(COALESCE(up.\"firstName\",'')||' '||COALESCE(up.\"lastName\",'')),''),''),'email',COALESCE(up.email,''),'image',NULL),\
                 'salaryStructures',COALESCE((SELECT jsonb_agg({} ORDER BY ss.\"effectiveFrom\" DESC) \
                   FROM \"SalaryStructure\" ss WHERE ss.tenant_id=$1::uuid AND ss.\"employeeId\"=e.id AND ss.\"isActive\"),'[]'::jsonb),\
                 'bankAccounts',COALESCE((SELECT jsonb_agg({} ORDER BY b.\"isPrimary\" DESC) \
                   FROM \"EmployeeBankAccount\" b WHERE b.tenant_id=$1::uuid AND b.\"employeeId\"=e.id),'[]'::jsonb),\
                 'weeklyOffs',COALESCE((SELECT jsonb_agg({}) FROM \"WeeklyOff\" w \
                   WHERE w.tenant_id=$1::uuid AND w.\"employeeId\"=e.id AND w.\"effectiveTo\" IS NULL),'[]'::jsonb),\
                 'reports',COALESCE((SELECT jsonb_agg(jsonb_build_object(\
                   'id',rep.id,'employeeId',rep.\"employeeId\",'status',rep.status::text,\
                   'betterAuthUserId',rep.\"betterAuthUserId\",\
                   'designation',CASE WHEN rg.id IS NULL THEN NULL ELSE jsonb_build_object('name',rg.name) END,\
                   'betterAuthUser',jsonb_build_object('name',COALESCE(NULLIF(TRIM(COALESCE(rup.\"firstName\",'')||' '||COALESCE(rup.\"lastName\",'')),''),''),'email',COALESCE(rup.email,''))) \
                   ORDER BY rep.id) FROM \"Employee\" rep \
                   LEFT JOIN \"Designation\" rg ON rg.id=rep.\"designationId\" AND rg.tenant_id=$1::uuid \
                   LEFT JOIN \"User\" rup ON rup.\"betterAuthUserId\"=rep.\"betterAuthUserId\" AND rup.tenant_id=$1::uuid \
                   WHERE rep.tenant_id=$1::uuid AND rep.\"reportingToId\"=e.id),'[]'::jsonb))) AS j \
                 FROM \"Employee\" e \
                 LEFT JOIN \"Department\" d ON d.id=e.\"departmentId\" AND d.tenant_id=$1::uuid \
                 LEFT JOIN \"Designation\" g ON g.id=e.\"designationId\" AND g.tenant_id=$1::uuid \
                 LEFT JOIN \"Employee\" r ON r.id=e.\"reportingToId\" AND r.tenant_id=$1::uuid \
                 LEFT JOIN \"User\" mup ON mup.\"betterAuthUserId\"=r.\"betterAuthUserId\" AND mup.tenant_id=$1::uuid \
                 LEFT JOIN \"User\" up ON up.\"betterAuthUserId\"=e.\"betterAuthUserId\" AND up.tenant_id=$1::uuid \
                 WHERE e.tenant_id=$1::uuid AND e.\"betterAuthUserId\"=$2",
                repo::jrow("e"),
                repo::jrow("ss"),
                repo::jrow("b"),
                repo::jrow("w")
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&central)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            row.map(|r| r.0)
                .ok_or_else(|| ApiError::not_found("No employee record is linked to this account"))
        })
    })
    .await?;
    let id = out["id"].as_str().unwrap_or_default().to_string();
    Ok((id, out))
}

pub async fn profile(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (_, mut emp) = resolve(&s, t, &user).await?;
    let central = emp["betterAuthUserId"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    // Node userProfileForProfile select is exactly
    // { id, username, phoneNumber } — never the whole "User"
    // row (moduleAccess/status/emailVerified stay server-side).
    let profile = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let row: Option<(Value,)> = sqlx::query_as(
                "SELECT jsonb_build_object('id',id,'username',username,\
                 'phoneNumber',\"phoneNumber\") AS j FROM \"User\" \
                 WHERE tenant_id=$1::uuid AND \"betterAuthUserId\"=$2 LIMIT 1",
            )
            .bind(t)
            .bind(&central)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0).unwrap_or(Value::Null))
        })
    })
    .await?;
    if let Some(o) = emp.as_object_mut() {
        o.insert("userProfile".into(), profile);
    }
    Ok(Json(emp))
}

async fn paged_table(
    s: &HrState,
    t: Uuid,
    table: &'static str,
    employee_id: String,
    q: &PageQuery,
) -> Result<Value, ApiError> {
    let (pg, per) = repo::page(&q.page, &q.per_page, 20);
    with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT {} AS j, count(*) OVER() AS total FROM \"{table}\" x \
                 WHERE x.tenant_id=$1::uuid AND x.\"employeeId\"=$2 \
                 ORDER BY x.\"createdAt\" DESC, x.id DESC LIMIT $3 OFFSET $4",
                repo::jrow("x")
            );
            let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&employee_id)
                .bind(per)
                .bind((pg - 1) * per)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let total = rows.first().map(|r| r.1).unwrap_or(0);
            Ok::<_, ApiError>(
                json!({"data":rows.into_iter().map(|r|r.0).collect::<Vec<_>>(),
                "meta":repo::meta(total,pg,per)}),
            )
        })
    })
    .await
}

macro_rules! self_paged {
    ($name:ident, $table:literal) => {
        pub async fn $name(
            State(s): State<HrState>,
            ctx: Option<Extension<TenantContext>>,
            user: Option<Extension<AuthUser>>,
            Query(q): Query<PageQuery>,
        ) -> HandlerResult {
            let t = repo::tenant(&ctx)?;
            let (id, _) = resolve(&s, t, &user).await?;
            Ok(Json(paged_table(&s, t, $table, id, &q).await?))
        }
    };
}
self_paged!(payslips, "Payslip");
self_paged!(commissions, "CommissionEarning");
self_paged!(earnings, "EmployeeEarning");
self_paged!(deductions, "EmployeeDeduction");

pub async fn salary(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (id, _) = resolve(&s, t, &user).await?;
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT {} AS j FROM \"SalaryStructure\" ss \
                 WHERE ss.tenant_id=$1::uuid AND ss.\"employeeId\"=$2 AND ss.\"isActive\" \
                 ORDER BY ss.\"effectiveFrom\" DESC LIMIT 1",
                repo::jrow("ss")
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0).unwrap_or(Value::Null))
        })
    })
    .await?;
    Ok(Json(out))
}

async fn own_payslip(
    s: &HrState,
    t: Uuid,
    employee_id: &str,
    payslip_id: &str,
) -> Result<Value, ApiError> {
    let emp = employee_id.to_string();
    let pid = payslip_id.to_string();
    with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT {} AS j FROM \"Payslip\" p \
                 WHERE p.tenant_id=$1::uuid AND p.id=$2 AND p.\"employeeId\"=$3",
                repo::jrow("p")
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&pid)
                .bind(&emp)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            row.map(|r| r.0)
                .ok_or_else(|| ApiError::not_found("Payslip not found"))
        })
    })
    .await
}

pub async fn payslip_get(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (emp, _) = resolve(&s, t, &user).await?;
    Ok(Json(own_payslip(&s, t, &emp, &id).await?))
}

pub async fn payslip_payments(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (emp, _) = resolve(&s, t, &user).await?;
    own_payslip(&s, t, &emp, &id).await?;
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT {} AS j FROM \"PayrollPayment\" pp \
                 WHERE pp.tenant_id=$1::uuid AND pp.\"payslipId\"=$2 \
                 ORDER BY pp.\"createdAt\" ASC",
                repo::jrow("pp")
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

pub async fn schedule(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (id, _) = resolve(&s, t, &user).await?;
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                "SELECT jsonb_build_object('dayOfWeek',sa.\"dayOfWeek\",'shift',\
                 jsonb_build_object('id',sp.id,'name',sp.name,'code',sp.code,\
                 'startTime',sp.\"startTime\",'endTime',sp.\"endTime\")) AS j \
                 FROM \"ShiftAssignment\" sa JOIN \"ShiftPreset\" sp \
                   ON sp.id=sa.\"shiftPresetId\" AND sp.tenant_id=$1::uuid \
                 WHERE sa.tenant_id=$1::uuid AND sa.\"employeeId\"=$2 \
                   AND sa.\"effectiveTo\" IS NULL ORDER BY sa.\"dayOfWeek\" ASC",
            )
            .bind(t)
            .bind(&id)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let off_sql = format!(
                "SELECT {} AS j FROM \"WeeklyOff\" w \
                 WHERE w.tenant_id=$1::uuid AND w.\"employeeId\"=$2 AND w.\"effectiveTo\" IS NULL",
                repo::jrow("w")
            );
            let offs: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(off_sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({"employeeId":id,
                "rotation":rows.into_iter().map(|r|r.0).collect::<Vec<_>>(),
                "weeklyOffs":offs.into_iter().map(|r|r.0).collect::<Vec<_>>()}))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn performance(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (id, emp) = resolve(&s, t, &user).await?;
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let row: (Value,) = sqlx::query_as(
                "SELECT jsonb_build_object(\
                 'attendanceDays',(SELECT count(*) FROM \"AttendanceDay\" \
                   WHERE tenant_id=$1::uuid AND \"employeeId\"=$2 \
                   AND date>=date_trunc('month',now())::date),\
                 'presentDays',(SELECT count(*) FROM \"AttendanceDay\" \
                   WHERE tenant_id=$1::uuid AND \"employeeId\"=$2 \
                   AND status::text IN ('PRESENT','LATE') \
                   AND date>=date_trunc('month',now())::date),\
                 'lateDays',(SELECT count(*) FROM \"AttendanceDay\" \
                   WHERE tenant_id=$1::uuid AND \"employeeId\"=$2 AND status::text='LATE' \
                   AND date>=date_trunc('month',now())::date),\
                 'workedMinutes',(SELECT COALESCE(sum(\"workedMinutes\"),0) FROM \"AttendanceDay\" \
                   WHERE tenant_id=$1::uuid AND \"employeeId\"=$2 \
                   AND date>=date_trunc('month',now())::date),\
                 'tasksCompleted',(SELECT count(*) FROM \"Task\" \
                   WHERE tenant_id=$1::uuid AND \"assignedEmployeeId\"=$2 \
                   AND status::text IN ('done','completed'))) AS j",
            )
            .bind(t)
            .bind(&id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({"employee":emp,"performance":row.0}))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn my_leave_types(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    resolve(&s, t, &user).await?;
    super::handlers_leave::leave_types_list(
        State(s),
        ctx,
        Query(super::handlers_leave::TypeListQuery {
            is_active: Some("true".into()),
        }),
    )
    .await
}

pub async fn my_leave_balances(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (id, _) = resolve(&s, t, &user).await?;
    super::handlers_leave::leave_balances(
        State(s),
        ctx,
        Query(super::handlers_leave::BalanceQuery {
            employee_id: Some(id),
            year: None,
            month: None,
        }),
    )
    .await
}

pub async fn my_leave_requests(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (id, _) = resolve(&s, t, &user).await?;
    super::handlers_leave::leave_requests_list(
        State(s),
        ctx,
        Query(super::handlers_leave::RequestListQuery {
            employee_id: Some(id),
            status: None,
            page: q.page,
            per_page: q.per_page,
        }),
    )
    .await
}

pub async fn my_leave_create(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(mut d): Json<LeaveRequestDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (id, _) = resolve(&s, t, &user).await?;
    d.employee_id = Some(id);
    super::handlers_leave::leave_request_create(State(s), ctx, user, Json(d)).await
}

pub async fn my_leave_cancel(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (emp, _) = resolve(&s, t, &user).await?;
    // Ownership: 404 when not own (Node).
    let id2 = id.clone();
    let own = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let row: Option<(String,)> = sqlx::query_as(
                "SELECT id FROM \"LeaveRequest\" WHERE tenant_id=$1::uuid \
                 AND id=$2 AND \"employeeId\"=$3",
            )
            .bind(t)
            .bind(&id2)
            .bind(&emp)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.is_some())
        })
    })
    .await?;
    if !own {
        return Err(ApiError::not_found("Leave request not found"));
    }
    super::handlers_leave::leave_cancel(State(s), ctx, user, Path(id)).await
}

pub async fn my_attendance(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Query(q): Query<handlers_attendance::HistoryQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (id, _) = resolve(&s, t, &user).await?;
    handlers_attendance::history(
        State(s),
        ctx,
        Query(handlers_attendance::HistoryQuery {
            employee_id: Some(id),
            from: q.from,
            to: q.to,
            date: None,
        }),
    )
    .await
}

pub async fn my_today(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Query(q): Query<handlers_attendance::TodayQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (id, _) = resolve(&s, t, &user).await?;
    handlers_attendance::today(
        State(s),
        ctx,
        Query(handlers_attendance::TodayQuery {
            employee_id: Some(id),
            date: q.date,
        }),
    )
    .await
}

pub async fn my_report(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Query(q): Query<handlers_attendance::HistoryQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (id, _) = resolve(&s, t, &user).await?;
    handlers_attendance::report(
        State(s),
        ctx,
        Query(handlers_attendance::HistoryQuery {
            employee_id: Some(id),
            from: q.from,
            to: q.to,
            date: None,
        }),
    )
    .await
}

fn assert_today(date: &Option<String>) -> Result<(), ApiError> {
    if let Some(d) = date {
        let given = repo::valid_date(&d[..10.min(d.len())])?;
        if given != repo::dhaka_today() {
            return Err(ApiError::bad("Can only check in for today."));
        }
    }
    Ok(())
}

macro_rules! self_clock {
    ($name:ident, $action:literal) => {
        pub async fn $name(
            State(s): State<HrState>,
            ctx: Option<Extension<TenantContext>>,
            user: Option<Extension<AuthUser>>,
            Json(d): Json<ClockDto>,
        ) -> HandlerResult {
            let t = repo::tenant(&ctx)?;
            let (id, _) = resolve(&s, t, &user).await?;
            assert_today(&d.date)?;
            Ok(Json(
                handlers_attendance::clock_for_employee(s, t, id, d.note, $action).await?,
            ))
        }
    };
}
self_clock!(my_check_in, "in");
self_clock!(my_break_start, "break-start");
self_clock!(my_break_end, "break-end");
self_clock!(my_check_out, "out");
