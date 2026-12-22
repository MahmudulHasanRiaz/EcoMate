//! HR overview / performance SQL (Node hr-drizzle.repository.ts
//! overviewLegs, orders-drizzle.repository.ts staff* legs,
//! tasks-drizzle.repository.ts productivityInputs). Shaping in
//! Rust mirrors the Node services. tenant_id $n::uuid always.
use super::dto::*;
use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::PgConnection;

use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "hr-extra query failed");
    ApiError(HttpError::internal())
}

async fn q_json(
    conn: &mut PgConnection,
    sql: &str,
    binds: &[&str],
    t: Uuid,
) -> Result<Vec<Value>, ApiError> {
    let mut q = sqlx::query_as::<_, (Value,)>(sqlx::AssertSqlSafe(sql)).bind(t);
    for b in binds {
        q = q.bind(*b);
    }
    let rows = q.fetch_all(&mut *conn).await.map_err(db_err)?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

fn gi(v: &Value, k: &str) -> i64 {
    v.get(k).and_then(Value::as_i64).unwrap_or(0)
}
fn gs<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

// ── Overview ─────────────────────────────────────────────────

pub(super) async fn overview_legs(
    conn: &mut PgConnection,
    t: Uuid,
    d: &OverviewDates,
) -> Result<Value, ApiError> {
    // One read: every overviewLegs scalar/array + commission
    // aggregates + recent-payment display names (User profile).
    let sql = r#"SELECT jsonb_build_object(
      'employeeCounts',(SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'status',status,'n',n) ORDER BY status),'[]'::jsonb) FROM (
          SELECT e.status::text AS status,count(*)::bigint AS n
          FROM "Employee" e WHERE e.tenant_id=$1::uuid
          GROUP BY e.status) s),
      'pendingApprovals',(SELECT count(*)::bigint FROM "Payslip" p
          WHERE p.tenant_id=$1::uuid AND p.status IN ('draft','reviewed')),
      'paidThisMonth',(SELECT sum(p."netPay")::text FROM "Payslip" p
          WHERE p.tenant_id=$1::uuid AND p.status='paid'
            AND p."paidAt">=$2::timestamp),
      'payable',(SELECT sum(p."netPay")::text FROM "Payslip" p
          WHERE p.tenant_id=$1::uuid
            AND p.status IN ('approved','partially_paid')),
      'lastPeriodKey',(SELECT p."periodKey" FROM "Payslip" p
          WHERE p.tenant_id=$1::uuid AND p.status IN ('paid','approved')
            AND p."periodKey" IS NOT NULL
          ORDER BY p."periodStart" DESC,p.id DESC LIMIT 1),
      'recentPayments',(SELECT COALESCE(jsonb_agg(x ORDER BY x."paidAtRaw" DESC,x.id DESC),'[]'::jsonb)
          FROM (SELECT p.id AS id,p."netPay"::text AS "netPay",
              to_char(p."paidAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "paidAt",
              p."paidAt" AS "paidAtRaw",p."periodKey" AS "periodKey",
              e."employeeId" AS "employeeCode",
              COALESCE((SELECT trim(COALESCE(u."firstName",'')||' '||COALESCE(u."lastName",''))
                        FROM "User" u WHERE u.tenant_id=$1::uuid
                          AND u."betterAuthUserId"=e."betterAuthUserId" LIMIT 1),
                       'Unknown') AS "employeeName"
            FROM "Payslip" p
            JOIN "Employee" e ON e.id=p."employeeId" AND e.tenant_id=$1::uuid
            WHERE p.tenant_id=$1::uuid AND p."paidAt" IS NOT NULL
            ORDER BY p."paidAt" DESC,p.id DESC LIMIT 5) x),
      'attendanceToday',(SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'status',status,'n',n) ORDER BY status),'[]'::jsonb) FROM (
          SELECT d.status::text AS status,count(*)::bigint AS n
          FROM "AttendanceDay" d WHERE d.tenant_id=$1::uuid AND d.date=$3::date
          GROUP BY d.status) s),
      'workedMinutes',(SELECT sum(d."workedMinutes")::bigint FROM "AttendanceDay" d
          WHERE d.tenant_id=$1::uuid AND d.date=$3::date),
      'breakMinutes',(SELECT sum(d."breakMinutes")::bigint FROM "AttendanceDay" d
          WHERE d.tenant_id=$1::uuid AND d.date=$3::date),
      'overtimeMinutes',(SELECT sum(d."overtimeMinutes")::bigint FROM "AttendanceDay" d
          WHERE d.tenant_id=$1::uuid AND d.date=$3::date),
      'activeSessions',(SELECT count(DISTINCT s.id)::bigint
          FROM "AttendanceSession" s
          JOIN "AttendanceDay" d ON d.id=s."dayId" AND d.tenant_id=$1::uuid
            AND d.date=$3::date
          WHERE s.tenant_id=$1::uuid AND s."checkOutAt" IS NULL),
      'onBreak',(SELECT count(DISTINCT s.id)::bigint
          FROM "AttendanceSession" s
          JOIN "AttendanceDay" d ON d.id=s."dayId" AND d.tenant_id=$1::uuid
            AND d.date=$3::date
          JOIN "AttendanceBreak" b ON b."sessionId"=s.id
            AND b.tenant_id=$1::uuid AND b."endedAt" IS NULL
          WHERE s.tenant_id=$1::uuid AND s."checkOutAt" IS NULL),
      'missingCheckout',(SELECT count(*)::bigint
          FROM "AttendanceSession" s
          JOIN "AttendanceDay" d ON d.id=s."dayId" AND d.tenant_id=$1::uuid
            AND d.date=$4::date
          WHERE s.tenant_id=$1::uuid AND s."checkOutAt" IS NULL),
      'pendingLeaves',(SELECT count(*)::bigint FROM "LeaveRequest" l
          WHERE l.tenant_id=$1::uuid AND l.status='pending'),
      'tasksCreatedToday',(SELECT count(*)::bigint FROM "Task" tk
          WHERE tk.tenant_id=$1::uuid AND tk."createdAt">=$5::timestamp
            AND tk."createdAt"<$6::timestamp),
      'tasksCompletedToday',(SELECT count(*)::bigint FROM "Task" tk
          WHERE tk.tenant_id=$1::uuid AND tk.status='done'
            AND tk."updatedAt">=$5::timestamp AND tk."updatedAt"<$6::timestamp),
      'tasksPending',(SELECT count(*)::bigint FROM "Task" tk
          WHERE tk.tenant_id=$1::uuid AND tk.status NOT IN ('done','canceled')),
      'overdueTasksTotal',(SELECT count(*)::bigint FROM "Task" tk
          WHERE tk.tenant_id=$1::uuid AND tk.status NOT IN ('done','canceled')
            AND tk."dueDate"<$7::timestamp),
      'commissionEarned',(SELECT sum(c.amount)::text FROM "CommissionEarning" c
          WHERE c.tenant_id=$1::uuid AND c."createdAt">=$2::timestamp),
      'commissionReversed',(SELECT sum(r.amount)::text
          FROM "CommissionReversal" r
          JOIN "CommissionEarning" c ON c.id=r."commissionEarningId"
            AND c.tenant_id=$1::uuid
          WHERE r.tenant_id=$1::uuid AND c."createdAt">=$2::timestamp)
    ) AS j"#;
    let rows = q_json(
        conn,
        sql,
        &[
            &d.month_start_wall,
            &d.today,
            &d.yesterday,
            &d.today_wall,
            &d.tomorrow_wall,
            &d.now_wall,
        ],
        t,
    )
    .await?;
    let mut legs = rows.into_iter().next().unwrap_or_else(|| json!({}));
    // lastPeriodNetSum depends on lastPeriodKey (Node second leg).
    if let Some(key) = gs(&legs, "lastPeriodKey").map(str::to_string) {
        let r: Option<(Option<String>,)> = sqlx::query_as(
            r#"SELECT sum(p."netPay")::text FROM "Payslip" p
               WHERE p.tenant_id=$1::uuid AND p."periodKey"=$2
                 AND p.status IN ('paid','approved')"#,
        )
        .bind(t)
        .bind(&key)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        legs["lastPeriodNetSum"] = json!(r.and_then(|x| x.0));
    }
    Ok(legs)
}

pub(super) fn count_of(legs: &Value, key: &str, status: &str) -> i64 {
    legs.get(key)
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter(|r| gs(r, "status") == Some(status))
                .map(|r| gi(r, "n"))
                .sum()
        })
        .unwrap_or(0)
}
pub(super) fn leg_i64(legs: &Value, key: &str) -> i64 {
    gi(legs, key)
}
