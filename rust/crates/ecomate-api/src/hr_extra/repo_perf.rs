//! Staff/task performance + backfill SQL (see repo.rs header).
use super::dto::*;
use super::repo::db_err;
use serde_json::{Value, json};
use sqlx::PgConnection;
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

fn gi(v: &Value, k: &str) -> i64 {
    v.get(k).and_then(Value::as_i64).unwrap_or(0)
}
fn gs<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}
#[allow(dead_code)]
fn _gi(v: &Value) -> i64 {
    gi(v, "")
}

// ── Staff order performance ──────────────────────────────────

pub(super) struct StaffPage {
    pub rows: Vec<Value>,
    pub total: i64,
    /// handled, confirmed, delivered, returned, cancelled, revenue
    pub sums: (i64, i64, i64, i64, i64, f64),
}

const CONFIRMED_COHORT: [&str; 7] = [
    "Confirmed",
    "Packed",
    "Packing Hold",
    "Shipping",
    "Delivered",
    "Returned",
    "Damaged",
];
const DELIVERED_COHORT: [&str; 3] = ["Delivered", "Returned", "Damaged"];

#[allow(clippy::too_many_arguments)]
pub(super) async fn staff_page(
    conn: &mut PgConnection,
    t: Uuid,
    range: &Range,
    employee_id: Option<&str>,
    department_id: Option<&str>,
    page: i64,
    per_page: i64,
) -> Result<StaffPage, ApiError> {
    let emp_sql = r#"SELECT jsonb_build_object('id',e.id,
        'employeeId',e."employeeId",'betterAuthUserId',e."betterAuthUserId",
        'profilePictureUrl',e."profilePictureUrl",
        'department',dep.name,'designation',des.name) AS j,
        count(*) OVER() AS total
      FROM "Employee" e
      LEFT JOIN "Department" dep ON dep.tenant_id=$1::uuid AND dep.id=e."departmentId"
      LEFT JOIN "Designation" des ON des.tenant_id=$1::uuid AND des.id=e."designationId"
      WHERE e.tenant_id=$1::uuid AND e.status='active'::"EmployeeStatus"
        AND ($2::text IS NULL OR e.id=$2)
        AND ($3::text IS NULL OR e."departmentId"=$3)
      ORDER BY e."createdAt" ASC NULLS LAST, e.id ASC
      LIMIT $4 OFFSET $5"#;
    let emp_rows: Vec<(Value, i64)> = sqlx::query_as(emp_sql)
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
                   WHERE e.tenant_id=$1::uuid AND e.status='active'::"EmployeeStatus"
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
    let central_ids: Vec<String> = employees
        .iter()
        .filter_map(|e| gs(e, "betterAuthUserId").map(str::to_string))
        .collect();

    // Profiles ("User") by central id.
    let mut display: HashMap<String, (String, String)> = HashMap::new();
    let mut profile_to_emp: HashMap<String, String> = HashMap::new();
    if !central_ids.is_empty() {
        let rows: Vec<(Value,)> = sqlx::query_as(
            r#"SELECT jsonb_build_object('id',u.id,
                 'betterAuthUserId',u."betterAuthUserId",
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
            if let Some(central) = gs(&p, "betterAuthUserId") {
                let name = format!(
                    "{} {}",
                    gs(&p, "firstName").unwrap_or(""),
                    gs(&p, "lastName").unwrap_or("")
                )
                .trim()
                .to_string();
                display.insert(
                    central.to_string(),
                    (name, gs(&p, "email").unwrap_or("").to_string()),
                );
                if let (Some(pid), Some(emp)) = (
                    gs(&p, "id"),
                    employees
                        .iter()
                        .find(|e| gs(e, "betterAuthUserId") == Some(central)),
                ) && let Some(eid) = gs(emp, "id")
                {
                    profile_to_emp.insert(pid.to_string(), eid.to_string());
                }
            }
        }
    }
    let user_ids: Vec<String> = profile_to_emp.keys().cloned().collect();

    // Events + assignments in range.
    let mut emp_orders: HashMap<String, HashSet<String>> = emp_ids
        .iter()
        .map(|id| (id.clone(), HashSet::new()))
        .collect();
    if !emp_ids.is_empty() || !user_ids.is_empty() {
        let events: Vec<(Value,)> = sqlx::query_as(
            r#"SELECT jsonb_build_object('orderId',ev."orderId",
                 'employeeId',ev."employeeId",'userId',ev."userId") AS j
               FROM "OrderStaffEvent" ev WHERE ev.tenant_id=$1::uuid
                 AND (ev."employeeId"=ANY($2::text[])
                      OR ev."userId"=ANY($3::text[]))
                 AND ev."createdAt">=$4::timestamp
                 AND ev."createdAt"<$5::timestamp"#,
        )
        .bind(t)
        .bind(&emp_ids)
        .bind(&user_ids)
        .bind(&range.start_wall)
        .bind(&range.end_wall)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        for (ev,) in events {
            let target = gs(&ev, "employeeId")
                .map(str::to_string)
                .or_else(|| gs(&ev, "userId").and_then(|u| profile_to_emp.get(u).cloned()));
            if let (Some(emp), Some(oid)) = (target, gs(&ev, "orderId"))
                && let Some(set) = emp_orders.get_mut(&emp)
            {
                set.insert(oid.to_string());
            }
        }
    }
    if !user_ids.is_empty() {
        let assigned: Vec<(Value,)> = sqlx::query_as(
            r#"SELECT jsonb_build_object('id',o.id,
                 'assignedToId',o."assignedToId") AS j
               FROM "Order" o WHERE o.tenant_id=$1::uuid
                 AND o."assignedToId"=ANY($2::text[])
                 AND o."createdAt">=$3::timestamp
                 AND o."createdAt"<$4::timestamp
                 AND o."trashedAt" IS NULL"#,
        )
        .bind(t)
        .bind(&user_ids)
        .bind(&range.start_wall)
        .bind(&range.end_wall)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        for (o,) in assigned {
            if let (Some(a), Some(oid)) = (gs(&o, "assignedToId"), gs(&o, "id"))
                && let Some(emp) = profile_to_emp.get(a)
                && let Some(set) = emp_orders.get_mut(emp)
            {
                set.insert(oid.to_string());
            }
        }
    }

    // Handled order details.
    let all_ids: Vec<String> = emp_orders
        .values()
        .flat_map(|s| s.iter().cloned())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let mut details: HashMap<String, Value> = HashMap::new();
    if !all_ids.is_empty() {
        let rows: Vec<(Value,)> = sqlx::query_as(
            r#"SELECT jsonb_build_object('id',o.id,'total',o.total::text,
                 'status',st.name,'timeline',o.timeline) AS j
               FROM "Order" o
               LEFT JOIN "OrderStatus" st ON st.tenant_id=$1::uuid AND st.id=o."statusId"
               WHERE o.tenant_id=$1::uuid AND o.id=ANY($2::text[])"#,
        )
        .bind(t)
        .bind(&all_ids)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        for (r,) in rows {
            if let Some(id) = gs(&r, "id") {
                details.insert(id.to_string(), r);
            }
        }
    }

    let mut sums = (0i64, 0i64, 0i64, 0i64, 0i64, 0f64);
    let mut rows = Vec::new();
    for emp in &employees {
        let eid = gs(emp, "id").unwrap_or("");
        let order_ids = emp_orders.get(eid).cloned().unwrap_or_default();
        let (mut confirmed, mut delivered, mut returned, mut cancelled) = (0, 0, 0, 0);
        let mut revenue = 0f64;
        for oid in &order_ids {
            let Some(ord) = details.get(oid) else {
                continue;
            };
            let status = gs(ord, "status").unwrap_or("");
            let timeline = ord.get("timeline").cloned().unwrap_or(Value::Null);
            let reached_confirmed =
                CONFIRMED_COHORT.contains(&status) || timeline_has(&timeline, "Confirmed");
            let reached_delivered =
                DELIVERED_COHORT.contains(&status) || has_delivered_transition(&timeline);
            if reached_confirmed {
                confirmed += 1;
                if reached_delivered {
                    delivered += 1;
                    revenue += gs(ord, "total")
                        .and_then(|s| s.parse::<f64>().ok())
                        .unwrap_or(0.0);
                }
                if has_return(&timeline) {
                    returned += 1;
                }
            }
            if status == "Cancelled" || timeline_has(&timeline, "Cancelled") {
                cancelled += 1;
            }
        }
        let handled = order_ids.len() as i64;
        sums.0 += handled;
        sums.1 += confirmed;
        sums.2 += delivered;
        sums.3 += returned;
        sums.4 += cancelled;
        sums.5 += revenue;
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
        rows.push(json!({
            "employeeId": eid,
            "employeeCode": emp.get("employeeId").cloned().unwrap_or(Value::Null),
            "name": name, "email": email,
            "department": emp.get("department").cloned().unwrap_or(Value::Null),
            "designation": emp.get("designation").cloned().unwrap_or(Value::Null),
            "avatar": emp.get("profilePictureUrl").cloned().unwrap_or(Value::Null),
            "ordersHandled": handled, "confirmed": confirmed,
            "confirmationRate": pct(confirmed, handled),
            "delivered": delivered,
            "deliveryRate": pct(delivered, confirmed),
            "endToEndDeliveryRate": pct(delivered, handled),
            "returned": returned, "returnRate": pct(returned, delivered),
            "cancelled": cancelled,
            "cancellationRate": pct(cancelled, handled),
            "totalRevenue": revenue.round() as i64,
        }));
    }
    Ok(StaffPage { rows, total, sums })
}

pub(super) fn staff_summary(s: &(i64, i64, i64, i64, i64, f64)) -> Value {
    json!({
        "totalOrdersHandled": s.0, "totalConfirmed": s.1,
        "overallConfirmationRate": pct(s.1, s.0),
        "totalDelivered": s.2,
        "overallDeliveryRate": pct(s.2, s.1),
        "overallEndToEndDeliveryRate": pct(s.2, s.0),
        "totalReturned": s.3, "overallReturnRate": pct(s.3, s.2),
        "totalCancelled": s.4,
        "overallCancellationRate": pct(s.4, s.0),
        "totalRevenue": s.5.round() as i64,
    })
}

// ── Drilldown ────────────────────────────────────────────────

pub(super) async fn drilldown_orders(
    conn: &mut PgConnection,
    t: Uuid,
    employee_id: &str,
    range: &Range,
) -> Result<Vec<Value>, ApiError> {
    // Employee -> central id -> User profile id.
    let user_id: Option<String> = {
        let emp: Option<(Option<String>,)> = sqlx::query_as(
            r#"SELECT e."betterAuthUserId" FROM "Employee" e
               WHERE e.tenant_id=$1::uuid AND e.id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(employee_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        match emp.and_then(|r| r.0) {
            Some(central) => {
                let p: Option<(String,)> = sqlx::query_as(
                    r#"SELECT u.id FROM "User" u
                       WHERE u.tenant_id=$1::uuid AND u."betterAuthUserId"=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(&central)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?;
                p.map(|r| r.0)
            }
            None => None,
        }
    };
    let mut order_ids: HashSet<String> = HashSet::new();
    let ev: Vec<(String,)> = sqlx::query_as(
        r#"SELECT ev."orderId" FROM "OrderStaffEvent" ev
           WHERE ev.tenant_id=$1::uuid
             AND (ev."employeeId"=$2 OR ($3::text IS NOT NULL AND ev."userId"=$3))
             AND ev."createdAt">=$4::timestamp
             AND ev."createdAt"<$5::timestamp"#,
    )
    .bind(t)
    .bind(employee_id)
    .bind(&user_id)
    .bind(&range.start_wall)
    .bind(&range.end_wall)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    order_ids.extend(ev.into_iter().map(|r| r.0));
    if let Some(uid) = &user_id {
        let rows: Vec<(String,)> = sqlx::query_as(
            r#"SELECT o.id FROM "Order" o WHERE o.tenant_id=$1::uuid
                 AND o."assignedToId"=$2
                 AND o."createdAt">=$3::timestamp
                 AND o."createdAt"<$4::timestamp
                 AND o."trashedAt" IS NULL"#,
        )
        .bind(t)
        .bind(uid)
        .bind(&range.start_wall)
        .bind(&range.end_wall)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        order_ids.extend(rows.into_iter().map(|r| r.0));
    }
    if order_ids.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<String> = order_ids.into_iter().collect();
    let rows: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object('id',o.id,'displayId',o."displayId",
             'total',o.total::text,
             'createdAt',to_char(o."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'guestName',o."guestName",'guestPhone',o."guestPhone",
             'timeline',o.timeline,'statusName',st.name,
             'statusColor',st.color,'custName',c.name,'custPhone',c.phone) AS j
           FROM "Order" o
           LEFT JOIN "OrderStatus" st ON st.tenant_id=$1::uuid AND st.id=o."statusId"
           LEFT JOIN "CustomerProfile" c ON c.tenant_id=$1::uuid AND c.id=o."customerId"
           WHERE o.tenant_id=$1::uuid AND o.id=ANY($2::text[])
             AND o."trashedAt" IS NULL
           ORDER BY o."createdAt" DESC NULLS FIRST, o.id DESC"#,
    )
    .bind(t)
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let orders: Vec<Value> = rows.into_iter().map(|r| r.0).collect();
    if orders.is_empty() {
        return Ok(Vec::new());
    }
    let found_ids: Vec<String> = orders
        .iter()
        .filter_map(|o| gs(o, "id").map(str::to_string))
        .collect();
    // Latest staff event per order only (Node drilldownOrders).
    let events: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object('orderId',ev."orderId",
             'action',ev.action,'fromStatus',ev."fromStatus",
             'toStatus',ev."toStatus",
             'createdAt',to_char(ev."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS j
           FROM "OrderStaffEvent" ev WHERE ev.tenant_id=$1::uuid
             AND ev."orderId"=ANY($2::text[])
           ORDER BY ev."orderId" ASC, ev."createdAt" DESC, ev.id DESC"#,
    )
    .bind(t)
    .bind(&found_ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut latest: HashMap<String, Value> = HashMap::new();
    for (e,) in events {
        if let Some(oid) = gs(&e, "orderId") {
            latest.entry(oid.to_string()).or_insert(e);
        }
    }
    Ok(orders
        .into_iter()
        .map(|mut o| {
            let ev = gs(&o, "id")
                .and_then(|id| latest.get(id).cloned())
                .map(|e| {
                    json!([{
                        "action": e.get("action").cloned().unwrap_or(Value::Null),
                        "fromStatus": e.get("fromStatus").cloned().unwrap_or(Value::Null),
                        "toStatus": e.get("toStatus").cloned().unwrap_or(Value::Null),
                        "createdAt": e.get("createdAt").cloned().unwrap_or(Value::Null),
                    }])
                })
                .unwrap_or_else(|| json!([]));
            o["staffEvents"] = ev;
            o
        })
        .collect())
}

pub(super) fn stage_match(order: &Value, stage: &str) -> bool {
    if stage == "handled" {
        return true;
    }
    let status = gs(order, "statusName").unwrap_or("");
    let timeline = order.get("timeline").cloned().unwrap_or(Value::Null);
    match stage {
        "confirmed" => CONFIRMED_COHORT.contains(&status) || timeline_has(&timeline, "Confirmed"),
        "delivered" => DELIVERED_COHORT.contains(&status) || has_delivered_transition(&timeline),
        "returned" => has_return(&timeline),
        "cancelled" => status == "Cancelled" || timeline_has(&timeline, "Cancelled"),
        _ => true,
    }
}
