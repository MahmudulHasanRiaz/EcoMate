//! Thin HR handlers (Node hr.controller.ts / hr.service.ts
//! getOverview shaping; SQL in repo*.rs).
use super::dto::*;
use super::{repo, repo_backfill, repo_perf, repo_tasks};
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct HrExtraState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}

async fn overview_impl(s: HrExtraState, t: Uuid, include_payroll: bool) -> HandlerResult {
    let now = time::OffsetDateTime::now_utc();
    let dates = overview_dates(now);
    let value = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let legs = repo::overview_legs(conn, t, &dates).await?;
            // Order ops: walk every staff-performance page (Node).
            let range = resolve_range(Some(&dates.month_start_day), Some(&dates.today), now)?;
            let mut totals = (0i64, 0i64, 0i64, 0i64, 0i64, 0f64);
            let mut page = 1i64;
            loop {
                let p = repo_perf::staff_page(conn, t, &range, None, None, page, 200).await?;
                totals.0 += p.sums.0;
                totals.1 += p.sums.1;
                totals.2 += p.sums.2;
                totals.3 += p.sums.3;
                totals.4 += p.sums.4;
                totals.5 += p.sums.5;
                let total_pages = (p.total as f64 / 200.0).ceil() as i64;
                if page >= total_pages.max(1) {
                    break;
                }
                page += 1;
            }
            Ok::<_, ApiError>(assemble_overview(&legs, &dates, include_payroll, &totals))
        })
    })
    .await?;
    Ok(Json(value))
}

fn assemble_overview(
    legs: &Value,
    dates: &OverviewDates,
    include_payroll: bool,
    ops: &(i64, i64, i64, i64, i64, f64),
) -> Value {
    let by_status = |name: &str| repo::count_of(legs, "employeeCounts", name);
    let total: i64 = legs
        .get("employeeCounts")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .map(|r| r.get("n").and_then(Value::as_i64).unwrap_or(0))
                .sum()
        })
        .unwrap_or(0);
    let att = |name: &str| repo::count_of(legs, "attendanceToday", name);
    let att_total: i64 = legs
        .get("attendanceToday")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .map(|r| r.get("n").and_then(Value::as_i64).unwrap_or(0))
                .sum()
        })
        .unwrap_or(0);
    let active = repo::leg_i64(legs, "activeSessions");
    let on_break = repo::leg_i64(legs, "onBreak");
    let missing = repo::leg_i64(legs, "missingCheckout");
    let pending_leaves = repo::leg_i64(legs, "pendingLeaves");
    let created_today = repo::leg_i64(legs, "tasksCreatedToday");
    let completed_today = repo::leg_i64(legs, "tasksCompletedToday");

    let mut out = json!({
        "employees": {
            "total": total,
            "active": by_status("active"),
            "inactive": by_status("inactive"),
            "on_leave": by_status("on_leave"),
            "suspended": by_status("suspended"),
            "terminated": by_status("terminated"),
            "resigned": by_status("resigned"),
        },
        "queues": {"pendingLeaveRequests": pending_leaves},
        "commissionThisMonth": Value::Null,
        "attendance": {
            "date": dates.today,
            "total": att_total,
            "present": att("PRESENT") + att("LATE") + att("HALF_DAY"),
            "absent": att("ABSENT"),
            "onLeave": att("ON_LEAVE"),
            "weeklyOff": att("WEEKLY_OFF"),
            "late": att("LATE"),
            "currentlyWorking": active - on_break,
            "onBreak": on_break,
            "missingCheckout": missing,
            "workedMinutes": repo::leg_i64(legs, "workedMinutes"),
            "breakMinutes": repo::leg_i64(legs, "breakMinutes"),
            "overtimeMinutes": repo::leg_i64(legs, "overtimeMinutes"),
        },
        "tasks": {
            "createdToday": created_today,
            "completedToday": completed_today,
            "pendingTotal": repo::leg_i64(legs, "tasksPending"),
            "completionRateToday": pct(completed_today, created_today),
        },
        "orderOperations": {
            "periodLabel": "This Month",
            "handled": ops.0,
            "confirmed": ops.1,
            "confirmationRate": pct(ops.1, ops.0),
            "delivered": ops.2,
            "deliveryRateFromConfirmed": pct(ops.2, ops.1),
            "endToEndDeliveryRate": pct(ops.2, ops.0),
            "returned": ops.3,
            "returnRate": pct(ops.3, ops.2),
            "cancelled": ops.4,
            "cancellationRate": pct(ops.4, ops.0),
        },
        "exceptions": {
            "missingCheckout": missing,
            "pendingLeaveRequests": pending_leaves,
            "overdueTasksTotal": repo::leg_i64(legs, "overdueTasksTotal"),
        },
    });
    if include_payroll {
        let last_key = legs.get("lastPeriodKey").cloned().unwrap_or(Value::Null);
        let last_net = if last_key.is_null() {
            json!(0)
        } else {
            money_num(legs.get("lastPeriodNetSum").and_then(Value::as_str))
        };
        out["payroll"] = json!({
            "lastPeriodKey": last_key,
            "lastPeriodNet": last_net,
            "pendingApprovals": repo::leg_i64(legs, "pendingApprovals"),
            "paidThisMonth": money_num(legs.get("paidThisMonth").and_then(Value::as_str)),
            "payable": money_num(legs.get("payable").and_then(Value::as_str)),
        });
        let recent: Vec<Value> = legs
            .get("recentPayments")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .map(|p| {
                        json!({
                            "id": p.get("id").cloned().unwrap_or(Value::Null),
                            "employeeId": p.get("employeeCode").cloned().unwrap_or(Value::Null),
                            "employeeName": p.get("employeeName").cloned()
                                .unwrap_or_else(|| json!("Unknown")),
                            "netPay": money_num(p.get("netPay").and_then(Value::as_str)),
                            "paidAt": p.get("paidAt").cloned().unwrap_or(Value::Null),
                            "periodKey": p.get("periodKey").cloned().unwrap_or(Value::Null),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        out["recentPayments"] = Value::Array(recent);
        let earned = legs
            .get("commissionEarned")
            .and_then(Value::as_str)
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(0.0);
        let reversed = legs
            .get("commissionReversed")
            .and_then(Value::as_str)
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(0.0);
        out["commissionThisMonth"] = num(((earned - reversed) * 100.0).round() / 100.0);
    }
    out
}

pub async fn overview(
    State(s): State<HrExtraState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    overview_impl(s, tenant(&ctx)?, true).await
}
pub async fn overview_workforce(
    State(s): State<HrExtraState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    overview_impl(s, tenant(&ctx)?, false).await
}

pub async fn order_performance(
    State(s): State<HrExtraState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PerfQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let page = to_page(q.page.as_deref());
    let per_page = to_per_page(q.per_page.as_deref());
    let range = resolve_range(
        q.from.as_deref(),
        q.to.as_deref(),
        time::OffsetDateTime::now_utc(),
    )?;
    let value = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let p = repo_perf::staff_page(
                conn,
                t,
                &range,
                q.employee_id.as_deref(),
                q.department_id.as_deref(),
                page,
                per_page,
            )
            .await?;
            Ok::<_, ApiError>(json!({
                "data": p.rows,
                "summary": repo_perf::staff_summary(&p.sums),
                "meta": {
                    "page": page, "perPage": per_page, "total": p.total,
                    "totalPages": (p.total as f64 / per_page as f64).ceil() as i64,
                    "from": range.from_day, "to": range.to_day,
                },
            }))
        })
    })
    .await?;
    Ok(Json(value))
}

pub async fn order_drilldown(
    State(s): State<HrExtraState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Query(q): Query<DrillQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let page = to_page(q.page.as_deref());
    let per_page = to_per_page(q.per_page.as_deref());
    let stage = q
        .stage
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "handled".into());
    let range = resolve_range(
        q.from.as_deref(),
        q.to.as_deref(),
        time::OffsetDateTime::now_utc(),
    )?;
    let value = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let orders = repo_perf::drilldown_orders(conn, t, &p1, &range).await?;
            if orders.is_empty() {
                // Node early return: no stage key in meta.
                return Ok::<_, ApiError>(json!({
                    "data": [],
                    "meta": {"page": page, "perPage": per_page,
                             "total": 0, "totalPages": 0},
                }));
            }
            let filtered: Vec<&Value> = orders
                .iter()
                .filter(|o| repo_perf::stage_match(o, &stage))
                .collect();
            let total = filtered.len() as i64;
            let start = ((page - 1) * per_page) as usize;
            let data: Vec<Value> = filtered
                .iter()
                .skip(start)
                .take(per_page as usize)
                .map(|o| {
                    let cust_name = o.get("custName").and_then(Value::as_str);
                    let guest_name = o.get("guestName").and_then(Value::as_str);
                    let cust_phone = o.get("custPhone").and_then(Value::as_str);
                    let guest_phone = o.get("guestPhone").and_then(Value::as_str);
                    json!({
                        "id": o.get("id").cloned().unwrap_or(Value::Null),
                        "displayId": o.get("displayId").cloned().unwrap_or(Value::Null),
                        "customerName": cust_name.filter(|s| !s.is_empty())
                            .or(guest_name.filter(|s| !s.is_empty()))
                            .unwrap_or("Guest"),
                        "customerPhone": cust_phone.filter(|s| !s.is_empty())
                            .or(guest_phone.filter(|s| !s.is_empty()))
                            .unwrap_or(""),
                        "total": money_num(o.get("total").and_then(Value::as_str)),
                        "status": o.get("statusName").and_then(Value::as_str)
                            .filter(|s| !s.is_empty()).unwrap_or("Pending"),
                        "statusColor": o.get("statusColor").and_then(Value::as_str)
                            .filter(|s| !s.is_empty()).unwrap_or("#6B7280"),
                        "createdAt": o.get("createdAt").cloned().unwrap_or(Value::Null),
                        "events": o.get("staffEvents").cloned().unwrap_or_else(|| json!([])),
                    })
                })
                .collect();
            Ok::<_, ApiError>(json!({
                "data": data,
                "meta": {
                    "page": page, "perPage": per_page, "total": total,
                    "totalPages": (total as f64 / per_page as f64).ceil() as i64,
                    "stage": stage,
                },
            }))
        })
    })
    .await?;
    Ok(Json(value))
}

pub async fn backfill_orders(
    State(s): State<HrExtraState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let value = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move { repo_backfill::backfill(conn, t).await })
    })
    .await?;
    Ok(Json(value))
}

pub async fn task_performance(
    State(s): State<HrExtraState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PerfQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let page = to_page(q.page.as_deref());
    // Controller cap 200, service cap 100.
    let per_page = to_per_page(q.per_page.as_deref()).min(100);
    let range = resolve_range(
        q.from.as_deref(),
        q.to.as_deref(),
        time::OffsetDateTime::now_utc(),
    )?;
    let value = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo_tasks::task_productivity(
                conn,
                t,
                &range,
                q.department_id.as_deref(),
                q.employee_id.as_deref(),
                page,
                per_page,
            )
            .await
        })
    })
    .await?;
    Ok(Json(value))
}
