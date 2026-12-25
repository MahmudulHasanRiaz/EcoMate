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
                   FROM \"SalaryStructure\" ss WHERE ss.tenant_id=$1::uuid AND ss.\"employeeId\"=e.id AND ss.\"isActive\" LIMIT 1),'[]'::jsonb),\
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

fn num(v: &Value) -> f64 {
    v.as_f64()
        .or_else(|| v.as_str().and_then(|x| x.parse().ok()))
        .unwrap_or(0.0)
}
fn cnt(v: &Value) -> i64 {
    v.as_i64().unwrap_or_else(|| num(v) as i64)
}
fn pct(part: i64, total: i64) -> i64 {
    if total > 0 {
        (part as f64 / total as f64 * 100.0).round() as i64
    } else {
        0
    }
}

/// Node HrSelfService.getPerformance aggregation, verbatim
/// shape: {orders,leads,tasks,attendance,financial,leaves}.
/// The old Rust shape {employee,performance:{...}} crashed
/// the tenant-admin my-profile page (frontend 500, API 200).
fn aggregate_performance(inp: &Value, base_salary: f64, month_start: &str) -> Value {
    let (mut total_assigned, mut delivered, mut processing, mut cancelled) =
        (0i64, 0i64, 0i64, 0i64);
    let mut delivered_amount = 0.0f64;
    for g in inp["orderStatusGroups"].as_array().into_iter().flatten() {
        let c = cnt(&g["count"]);
        total_assigned += c;
        let name = g["statusName"].as_str().unwrap_or_default().to_lowercase();
        if name.contains("deliver") {
            delivered += c;
            delivered_amount += num(&g["totalSum"]);
        } else if name.contains("cancel") || name.contains("fail") || name.contains("return") {
            cancelled += c;
        } else {
            processing += c;
        }
    }
    let recent_orders: Vec<Value> = inp["recentOrders"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|o| {
            json!({"id":o["id"],"displayId":o["displayId"],
            "customerName":o["customer"]["name"].as_str().filter(|x|!x.is_empty())
                .or_else(||o["guestName"].as_str().filter(|x|!x.is_empty())).unwrap_or("Customer"),
            "customerPhone":o["customer"]["phone"].as_str().filter(|x|!x.is_empty())
                .or_else(||o["guestPhone"].as_str()).unwrap_or_default(),
            "total":num(&o["total"]),
            "status":o["status"]["name"].as_str().filter(|x|!x.is_empty()).unwrap_or("Pending"),
            "statusColor":o["status"]["color"].as_str().filter(|x|!x.is_empty()).unwrap_or("#6B7280"),
            "createdAt":o["createdAt"]})
        })
        .collect();
    let assigned_leads = cnt(&inp["assignedLeads"]);
    let converted_leads = cnt(&inp["convertedLeads"]);
    let tasks = inp["tasks"].as_array().cloned().unwrap_or_default();
    let completed = tasks.iter().filter(|t| t["status"] == "done").count() as i64;
    let total_tasks = tasks.len() as i64;
    let recent_tasks: Vec<Value> = tasks
        .iter()
        .map(|t| {
            json!({"id":t["id"],"displayId":t["displayId"],"title":t["title"],
            "status":t["status"],"priority":t["priority"],
            "dueDate":t["dueDate"],"createdAt":t["createdAt"]})
        })
        .collect();
    let (mut present, mut late, mut half, mut absent, mut worked) = (0i64, 0i64, 0i64, 0i64, 0i64);
    for d in inp["attendanceDays"].as_array().into_iter().flatten() {
        match d["status"].as_str().unwrap_or_default() {
            "PRESENT" => present += 1,
            "LATE" => late += 1,
            "HALF_DAY" => half += 1,
            "ABSENT" => absent += 1,
            _ => {}
        }
        worked += cnt(&d["workedMinutes"]);
    }
    let on_time = if present + late > 0 {
        pct(present, present + late)
    } else {
        100
    };
    let (mut total_commission, mut month_commission) = (0.0f64, 0.0f64);
    for c in inp["commissions"].as_array().into_iter().flatten() {
        let amt = num(&c["amount"]);
        total_commission += amt;
        if c["createdAt"].as_str().unwrap_or_default() >= month_start {
            month_commission += amt;
        }
    }
    let total_bonuses: f64 = inp["earnings"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|e| num(&e["amount"]))
        .sum();
    let latest = &inp["latestPayslip"];
    let latest_payslip = if latest.is_null() {
        Value::Null
    } else {
        json!({"periodKey":latest["periodKey"],"netPay":num(&latest["netPay"]),
        "status":latest["status"],"paidAt":latest["paidAt"]})
    };
    let balances = inp["leaveBalances"].as_array().cloned().unwrap_or_default();
    let total_remaining: f64 = balances
        .iter()
        .map(|b| num(&b["remainingDays"]) + num(&b["remaining"]))
        .sum();
    json!({
        "orders":{"totalAssignedOrders":total_assigned,"deliveredOrders":delivered,
            "processingOrders":processing,"cancelledOrders":cancelled,
            "totalDeliveredAmount":delivered_amount,
            "deliveryRate":pct(delivered,total_assigned),"recentOrders":recent_orders},
        "leads":{"assignedLeads":assigned_leads,"convertedLeads":converted_leads,
            "conversionRate":pct(converted_leads,assigned_leads)},
        "tasks":{"totalTasks":total_tasks,"completedTasks":completed,
            "pendingTasks":total_tasks-completed,
            "completionRate":pct(completed,total_tasks),"recentTasks":recent_tasks},
        "attendance":{"presentDays":present,"lateDays":late,"halfDays":half,
            "absentDays":absent,"totalWorkedMinutes":worked,
            "workedHours":((worked as f64/60.0)*10.0).round()/10.0,"onTimeRate":on_time},
        "financial":{"baseSalary":base_salary,"totalCommission":total_commission,
            "monthCommission":month_commission,"totalBonuses":total_bonuses,
            "latestPayslip":latest_payslip},
        "leaves":{"totalRemaining":total_remaining,
            "pendingCount":cnt(&inp["pendingLeaveCount"]),"balances":balances}
    })
}

pub async fn performance(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (id, emp) = resolve(&s, t, &user).await?;
    let central = emp["betterAuthUserId"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let base_salary = num(&emp["salary"]);
    let today = repo::dhaka_today();
    let month_start = format!("{}-01", &today[..7]);
    let year: i64 = today[..4].parse().unwrap_or(2026);
    let ms = month_start.clone();
    let inp = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            // Node performanceInputs, same selects/predicates.
            let row: (Value,) = sqlx::query_as(
                "WITH up AS (SELECT id,username FROM \"User\" \
                   WHERE tenant_id=$1::uuid AND \"betterAuthUserId\"=$3 LIMIT 1) \
                 SELECT jsonb_build_object(\
                 'orderStatusGroups',COALESCE((SELECT jsonb_agg(jsonb_build_object(\
                   'statusName',g.name,'count',g.cnt,'totalSum',g.total)) \
                   FROM (SELECT s.name AS name,count(*)::int AS cnt,\
                     COALESCE(sum(o.total),0)::text AS total \
                   FROM \"Order\" o LEFT JOIN \"OrderStatus\" s \
                     ON s.id=o.\"statusId\" AND s.tenant_id=$1::uuid \
                   WHERE o.tenant_id=$1::uuid \
                     AND o.\"assignedToId\"=(SELECT id FROM up) \
                     AND o.\"trashedAt\" IS NULL GROUP BY s.name) g),'[]'::jsonb),\
                 'recentOrders',COALESCE((SELECT jsonb_agg(x ORDER BY \"createdAt\" DESC) FROM (\
                   SELECT jsonb_build_object('id',o.id,'displayId',o.\"displayId\",\
                     'total',o.total::text,'guestName',o.\"guestName\",\
                     'guestPhone',o.\"guestPhone\",\
                     'createdAt',to_char(o.\"createdAt\" AT TIME ZONE 'UTC',\
                       'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
                     'status',CASE WHEN s.id IS NULL THEN NULL ELSE \
                       jsonb_build_object('name',s.name,'color',s.color) END,\
                     'customer',CASE WHEN c.id IS NULL THEN NULL ELSE \
                       jsonb_build_object('name',c.name,'phone',c.phone) END) AS x,\
                     o.\"createdAt\" AS \"createdAt\" \
                   FROM \"Order\" o \
                   LEFT JOIN \"OrderStatus\" s ON s.id=o.\"statusId\" AND s.tenant_id=$1::uuid \
                   LEFT JOIN \"CustomerProfile\" c ON c.id=o.\"customerId\" AND c.tenant_id=$1::uuid \
                   WHERE o.tenant_id=$1::uuid \
                     AND o.\"assignedToId\"=(SELECT id FROM up) \
                     AND o.\"trashedAt\" IS NULL \
                   ORDER BY o.\"createdAt\" DESC,o.id ASC LIMIT 10) r),'[]'::jsonb),\
                 'assignedLeads',(SELECT count(*)::int FROM \"CheckoutLead\" \
                   WHERE tenant_id=$1::uuid AND \"assignedToId\"=(SELECT id FROM up)),\
                 'convertedLeads',(SELECT count(*)::int FROM \"CheckoutLead\" \
                   WHERE tenant_id=$1::uuid AND \"convertedById\"=(SELECT id FROM up)),\
                 'tasks',COALESCE((SELECT jsonb_agg(x ORDER BY \"createdAt\" DESC) FROM (\
                   SELECT jsonb_build_object('id',id,'displayId',\"displayId\",\
                     'title',title,\
                     'status',CASE WHEN status::text='in progress' \
                       THEN 'in_progress' ELSE status::text END,\
                     'priority',priority::text,\
                     'dueDate',CASE WHEN \"dueDate\" IS NULL THEN NULL ELSE \
                       to_char(\"dueDate\" AT TIME ZONE 'UTC',\
                         'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') END,\
                     'createdAt',to_char(\"createdAt\" AT TIME ZONE 'UTC',\
                       'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) AS x,\
                     \"createdAt\" AS \"createdAt\" \
                   FROM \"Task\" WHERE tenant_id=$1::uuid AND \
                     (assignee=(SELECT username FROM up) \
                      OR assignee=(SELECT id FROM up) \
                      OR \"createdById\"=(SELECT id FROM up)) \
                   ORDER BY \"createdAt\" DESC,id ASC LIMIT 10) r),'[]'::jsonb),\
                 'attendanceDays',COALESCE((SELECT jsonb_agg(jsonb_build_object(\
                   'status',status::text,'workedMinutes',\"workedMinutes\")) \
                   FROM \"AttendanceDay\" WHERE tenant_id=$1::uuid \
                     AND \"employeeId\"=$2 AND date>=$4::date),'[]'::jsonb),\
                 'commissions',COALESCE((SELECT jsonb_agg(jsonb_build_object(\
                   'amount',amount::text,\
                   'createdAt',to_char(\"createdAt\" AT TIME ZONE 'UTC',\
                     'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))) \
                   FROM \"CommissionEarning\" WHERE tenant_id=$1::uuid \
                     AND \"employeeId\"=$2 \
                     AND status::text IN ('approved','paid')),'[]'::jsonb),\
                 'earnings',COALESCE((SELECT jsonb_agg(jsonb_build_object(\
                   'amount',amount::text)) FROM \"EmployeeEarning\" \
                   WHERE tenant_id=$1::uuid AND \"employeeId\"=$2 \
                     AND status::text IN ('approved','paid')),'[]'::jsonb),\
                 'latestPayslip',(SELECT jsonb_build_object('periodKey',\"periodKey\",\
                   'netPay',\"netPay\"::text,'status',status::text,\
                   'paidAt',CASE WHEN \"paidAt\" IS NULL THEN NULL ELSE \
                     to_char(\"paidAt\" AT TIME ZONE 'UTC',\
                       'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') END) \
                   FROM \"Payslip\" WHERE tenant_id=$1::uuid AND \"employeeId\"=$2 \
                   ORDER BY \"periodStart\" DESC,id ASC LIMIT 1),\
                 'pendingLeaveCount',(SELECT count(*)::int FROM \"LeaveRequest\" \
                   WHERE tenant_id=$1::uuid AND \"employeeId\"=$2 \
                     AND status::text='pending'),\
                 'leaveBalances',COALESCE((SELECT jsonb_agg(jsonb_build_object(\
                   'typeId',lt.id,'typeName',lt.name,'code',lt.code,\
                   'daysPerYear',lt.\"daysPerYear\",'isPaid',lt.\"isPaid\",\
                   'usedDays',COALESCE(u.used,0),'pendingDays',COALESCE(p.pending,0),\
                   'remainingDays',lt.\"daysPerYear\"-COALESCE(u.used,0)) \
                   ORDER BY lt.\"createdAt\" ASC) \
                   FROM \"LeaveType\" lt \
                   LEFT JOIN (SELECT \"typeId\",sum(days)::int AS used \
                     FROM \"LeaveRequest\" WHERE tenant_id=$1::uuid \
                       AND \"employeeId\"=$2 AND status::text='approved' \
                       AND \"startDate\">=make_timestamp($5::int,1,1,0,0,0) \
                       AND \"startDate\"<make_timestamp($5::int+1,1,1,0,0,0) \
                     GROUP BY \"typeId\") u ON u.\"typeId\"=lt.id \
                   LEFT JOIN (SELECT \"typeId\",sum(days)::int AS pending \
                     FROM \"LeaveRequest\" WHERE tenant_id=$1::uuid \
                       AND \"employeeId\"=$2 AND status::text='pending' \
                       AND \"startDate\">=make_timestamp($5::int,1,1,0,0,0) \
                       AND \"startDate\"<make_timestamp($5::int+1,1,1,0,0,0) \
                     GROUP BY \"typeId\") p ON p.\"typeId\"=lt.id \
                   WHERE lt.tenant_id=$1::uuid AND lt.\"isActive\"),'[]'::jsonb)\
                 ) AS j",
            )
            .bind(t)
            .bind(&id)
            .bind(&central)
            .bind(&ms)
            .bind(year.to_string())
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.0)
        })
    })
    .await?;
    Ok(Json(aggregate_performance(&inp, base_salary, &month_start)))
}

#[cfg(test)]
mod performance_tests {
    use super::*;
    #[test]
    fn node_shape_and_aggregation() {
        let inp = json!({
            "orderStatusGroups":[
                {"statusName":"Delivered","count":3,"totalSum":"1500.50"},
                {"statusName":"Cancelled","count":1,"totalSum":"200"},
                {"statusName":"Processing","count":2,"totalSum":"900"}],
            "recentOrders":[{"id":"o1","displayId":"1001","total":"500",
                "guestName":null,"guestPhone":null,
                "createdAt":"2026-12-25T00:00:00.000Z",
                "status":{"name":"Delivered","color":"#0f0"},
                "customer":{"name":"A","phone":"01"}}],
            "assignedLeads":4,"convertedLeads":1,
            "tasks":[{"id":"t1","displayId":"T1","title":"x","status":"done",
                "priority":"high","dueDate":null,"createdAt":"2026-12-25T00:00:00.000Z"},
                {"id":"t2","displayId":"T2","title":"y","status":"in_progress",
                "priority":"low","dueDate":null,"createdAt":"2026-12-25T00:00:00.000Z"}],
            "attendanceDays":[{"status":"PRESENT","workedMinutes":480},
                {"status":"LATE","workedMinutes":60}],
            "commissions":[{"amount":"100","createdAt":"2026-12-02T00:00:00.000Z"},
                {"amount":"50","createdAt":"2026-11-02T00:00:00.000Z"}],
            "earnings":[{"amount":"25"}],
            "latestPayslip":{"periodKey":"2026-11","netPay":"30000",
                "status":"paid","paidAt":null},
            "pendingLeaveCount":2,
            "leaveBalances":[{"remainingDays":10},{"remainingDays":5}]
        });
        let out = aggregate_performance(&inp, 40000.0, "2026-12-01");
        // Exact Node top-level keys — no employee/performance wrapper.
        let keys: Vec<_> = out
            .as_object()
            .map(|o| o.keys().cloned().collect::<Vec<_>>())
            .unwrap_or_default();
        assert_eq!(
            keys,
            [
                "attendance",
                "financial",
                "leads",
                "leaves",
                "orders",
                "tasks"
            ]
        );
        assert_eq!(out["orders"]["totalAssignedOrders"], 6);
        assert_eq!(out["orders"]["deliveredOrders"], 3);
        assert_eq!(out["orders"]["totalDeliveredAmount"], 1500.5);
        assert_eq!(out["orders"]["deliveryRate"], 50);
        assert_eq!(out["orders"]["recentOrders"][0]["customerName"], "A");
        assert_eq!(out["leads"]["conversionRate"], 25);
        assert_eq!(out["tasks"]["completedTasks"], 1);
        assert_eq!(out["tasks"]["completionRate"], 50);
        assert_eq!(out["attendance"]["onTimeRate"], 50);
        assert_eq!(out["attendance"]["workedHours"], 9.0);
        assert_eq!(out["financial"]["totalCommission"], 150.0);
        assert_eq!(out["financial"]["monthCommission"], 100.0);
        assert_eq!(out["financial"]["latestPayslip"]["netPay"], 30000.0);
        assert_eq!(out["leaves"]["totalRemaining"], 15.0);
        assert_eq!(out["leaves"]["pendingCount"], 2);
    }
    #[test]
    fn performance_sql_orders_by_subquery_column_not_jsonb_field() {
        // Live 500 root: x is the jsonb column, not a composite
        // row, so x."createdAt" is invalid in Postgres. The
        // subquery exposes "createdAt" as its own column.
        let src = include_str!("handlers_self.rs");
        let bad = ["jsonb_agg(x ORDER BY x.", "\\\"createdAt\\\""].concat();
        let good = ["jsonb_agg(x ORDER BY ", "\\\"createdAt\\\" DESC)"].concat();
        assert!(!src.contains(&bad));
        assert_eq!(src.matches(&good).count(), 2);
    }
    #[test]
    fn performance_sql_no_nested_aggregate() {
        // Live 500: aggregate function calls cannot be nested —
        // count/sum inside jsonb_agg argument. Group in a
        // subquery first, then jsonb_agg over its rows.
        let src = include_str!("handlers_self.rs");
        let bad1 = ["'count',", "count(*)"].concat();
        let bad2 = ["'totalSum',COALESCE(", "sum("].concat();
        assert!(!src.contains(&bad1));
        assert!(!src.contains(&bad2));
        assert!(src.contains("'statusName',g.name,'count',g.cnt"));
    }
    #[test]
    fn empty_inputs_zero_shape() {
        let out = aggregate_performance(&json!({}), 0.0, "2026-12-01");
        assert_eq!(out["orders"]["recentOrders"], json!([]));
        assert_eq!(out["attendance"]["onTimeRate"], 100);
        assert_eq!(out["financial"]["latestPayslip"], Value::Null);
        assert_eq!(out["leaves"]["balances"], json!([]));
    }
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
