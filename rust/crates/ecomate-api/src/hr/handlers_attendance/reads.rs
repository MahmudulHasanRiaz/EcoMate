use super::*;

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
            // Live elapsed (Node computeMinutes): stored workedMinutes is
            // only materialized at check-out, so returning it while a
            // session is open made the header clock restart from 0 on
            // every mount/poll. Compute seconds from session timestamps.
            let (live_worked_s, live_break_s) =
                live_seconds(&sessions, time::OffsetDateTime::now_utc());
            let (worked_minutes, break_minutes, worked_seconds, break_seconds) = if open.is_some() {
                (
                    json!(live_worked_s / 60),
                    json!(live_break_s / 60),
                    json!(live_worked_s),
                    json!(live_break_s),
                )
            } else {
                // Checked out: stored (possibly adjusted) minutes win.
                let wm = day["workedMinutes"].as_i64();
                let bm = day["breakMinutes"].as_i64();
                (
                    day["workedMinutes"].clone(),
                    day["breakMinutes"].clone(),
                    json!(wm.map(|m| m * 60).unwrap_or(live_worked_s)),
                    json!(bm.map(|m| m * 60).unwrap_or(live_break_s)),
                )
            };
            let mut v = json!({"state":state,"day":day,"missingCheckout":missing,
                "workedMinutes":worked_minutes,"breakMinutes":break_minutes,
                "workedSeconds":worked_seconds,"breakSeconds":break_seconds,
                "scheduledMinutes":day["scheduledMinutes"],
                "overtimeMinutes":day["overtimeMinutes"],"lateMinutes":day["lateMinutes"],
                "earlyLeaveMinutes":day["earlyLeaveMinutes"],
                "outsideShift":day["outsideShift"]});
            if let Some(o) = open {
                v["checkInAt"] = o["checkInAt"].clone();
                if let Some(b) = o["breaks"]
                    .as_array()
                    .and_then(|bs| bs.iter().find(|b| b["endedAt"].is_null()))
                {
                    v["breakStartedAt"] = b["startedAt"].clone();
                }
            } else if let Some(first) = sessions.first() {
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

fn ts(v: &Value) -> Option<time::OffsetDateTime> {
    let s = v.as_str()?;
    if let Ok(t) = time::OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339) {
        return Some(t);
    }
    // DAY_J is to_jsonb over TIMESTAMP(3) columns: PG renders
    // naive wall time with no offset ("2026-12-25T03:00:00.123").
    // Session TimeZone is pinned UTC (ecomate-db), so the stored
    // wall time IS UTC. RFC3339-only parsing returned None for
    // every real session and live elapsed collapsed to 0.
    let naive = s.trim_end_matches('Z');
    for fmt in [
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond]",
        "[year]-[month]-[day]T[hour]:[minute]:[second]",
    ] {
        let Ok(desc) = time::format_description::parse_borrowed::<2>(fmt) else {
            continue;
        };
        if let Ok(t) = time::PrimitiveDateTime::parse(naive, &desc) {
            return Some(t.assume_utc());
        }
    }
    None
}

/// Node computeMinutes at second precision: open session/break counted
/// to `at`, so elapsed survives page leave/return and poll overwrite.
fn live_seconds(sessions: &[Value], at: time::OffsetDateTime) -> (i64, i64) {
    let (mut worked, mut breaks) = (0i64, 0i64);
    for s in sessions {
        let Some(start) = ts(&s["checkInAt"]) else {
            continue;
        };
        let end = ts(&s["checkOutAt"]).unwrap_or(at);
        worked += (end - start).whole_seconds().max(0);
        for b in s["breaks"].as_array().map(|a| a.as_slice()).unwrap_or(&[]) {
            let Some(bs) = ts(&b["startedAt"]) else {
                continue;
            };
            let be = ts(&b["endedAt"]).unwrap_or(at);
            let dur = (be - bs).whole_seconds().max(0);
            breaks += dur;
            worked -= dur;
        }
    }
    (worked.max(0), breaks.max(0))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    #[test]
    fn open_session_elapsed_not_zero() {
        let at = ts(&json!("2026-12-25T03:02:00+00:00")).unwrap();
        let sessions = vec![json!({"checkInAt":"2026-12-25T03:00:00+00:00",
            "checkOutAt":null,"breaks":[]})];
        assert_eq!(live_seconds(&sessions, at), (120, 0));
    }
    #[test]
    fn naive_pg_timestamp_elapsed_persists() {
        // Real DAY_J shape: to_jsonb(TIMESTAMP(3)) has no offset.
        // Check-in 32m ago must still read 1920s on poll/return.
        let at = ts(&json!("2026-12-25T03:32:00+00:00")).unwrap();
        let sessions = vec![json!({"checkInAt":"2026-12-25T03:00:00.123",
            "checkOutAt":null,"breaks":[]})];
        assert_eq!(live_seconds(&sessions, at), (1919, 0));
        let sessions = vec![json!({"checkInAt":"2026-12-25T03:00:00",
            "checkOutAt":null,"breaks":[{"startedAt":"2026-12-25T03:30:00.000","endedAt":null}]})];
        assert_eq!(live_seconds(&sessions, at), (1800, 120));
    }
    #[test]
    fn open_break_excluded_from_worked() {
        let at = ts(&json!("2026-12-25T04:00:00+00:00")).unwrap();
        let sessions = vec![json!({"checkInAt":"2026-12-25T03:00:00+00:00",
            "checkOutAt":null,"breaks":[{"startedAt":"2026-12-25T03:30:00+00:00","endedAt":null}]})];
        assert_eq!(live_seconds(&sessions, at), (1800, 1800));
    }
}
