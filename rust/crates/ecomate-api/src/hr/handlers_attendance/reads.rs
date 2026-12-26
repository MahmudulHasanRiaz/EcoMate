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
            let gate = app_gate(method.as_deref(), &mode);
            // Today's assigned shift (ShiftAssignment rotation for this
            // weekday, still effective on `date`). The clock UI renders
            // shiftName/shiftStart/shiftEnd + scheduledMinutes progress;
            // absent assignment = nulls (hidden), never guessed.
            let shift_row: Option<(String, String, String, i64, bool)> = sqlx::query_as(
                "SELECT sp.name, sp.\"startTime\", sp.\"endTime\", \
                 sp.\"standardMinutes\"::bigint, sp.overnight \
                 FROM \"ShiftAssignment\" sa \
                 JOIN \"ShiftPreset\" sp ON sp.id=sa.\"shiftPresetId\" \
                   AND sp.tenant_id=$1::uuid AND sp.\"isActive\" \
                 WHERE sa.tenant_id=$1::uuid AND sa.\"employeeId\"=$2 \
                   AND sa.\"dayOfWeek\"=extract(dow from $3::date)::int \
                   AND sa.\"effectiveFrom\"::date<=$3::date \
                   AND (sa.\"effectiveTo\" IS NULL OR sa.\"effectiveTo\"::date>$3::date) \
                 ORDER BY sa.\"createdAt\" DESC LIMIT 1",
            )
            .bind(t)
            .bind(&employee_id)
            .bind(&date)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let shift = shift_fields(&date, shift_row.as_ref());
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
            let Some(day) = row.map(|r| r.0) else {
                // Node getDayState: no day row = state "none" (not
                // "not_checked_in"), metrics keys always present.
                let mut v = json!({"state":"none","workedMinutes":0,
                    "breakMinutes":0,"workedSeconds":0,"breakSeconds":0,
                    "missingCheckout":false,
                    "scheduledMinutes":shift["scheduledMinutes"].clone(),
                    "overtimeMinutes":null,"lateMinutes":null,
                    "earlyLeaveMinutes":null,"outsideShift":false});
                merge_shift(&mut v, &shift);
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
                None if sessions.is_empty() => ("before_work", false),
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
                "scheduledMinutes":if day["scheduledMinutes"].is_null() {
                    shift["scheduledMinutes"].clone()
                } else {
                    day["scheduledMinutes"].clone()
                },
                "overtimeMinutes":day["overtimeMinutes"],"lateMinutes":day["lateMinutes"],
                "earlyLeaveMinutes":day["earlyLeaveMinutes"],
                "outsideShift":day["outsideShift"]});
            merge_shift(&mut v, &shift);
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
                 'betterAuthUser',jsonb_build_object('name',\
                   COALESCE(NULLIF(TRIM(COALESCE(up.\"firstName\",'')||' '||COALESCE(up.\"lastName\",'')),'') ,'')),\
                 'department',CASE WHEN dep.id IS NULL THEN NULL ELSE jsonb_build_object('name',dep.name) END,\
                 'designation',CASE WHEN des.id IS NULL THEN NULL ELSE jsonb_build_object('name',des.name) END) END,\
                 '_count',jsonb_build_object('sessions',jsonb_array_length({DAY_J}->'sessions')),{SHIFT_COLS})) AS j, \
                 count(*) OVER() AS total \
                 FROM \"AttendanceDay\" d \
                 LEFT JOIN \"Employee\" e ON e.id=d.\"employeeId\" AND e.tenant_id=$1::uuid \
                 LEFT JOIN \"Department\" dep ON dep.id=e.\"departmentId\" AND dep.tenant_id=$1::uuid \
                 LEFT JOIN \"Designation\" des ON des.id=e.\"designationId\" AND des.tenant_id=$1::uuid \
                 LEFT JOIN \"User\" up ON up.\"betterAuthUserId\"=e.\"betterAuthUserId\" AND up.tenant_id=$1::uuid \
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
            let now = time::OffsetDateTime::now_utc();
            let data: Vec<Value> = rows
                .into_iter()
                .map(|(mut r, _)| {
                    // Node findAll maps missingCheckoutOf(sessions).
                    let sessions = r["sessions"].as_array().cloned().unwrap_or_default();
                    let missing = sessions.iter().any(|x| x["checkOutAt"].is_null());
                    r["missingCheckout"] = json!(missing);
                    // Stored workedMinutes materializes at check-out;
                    // while a session is open the HR list showed 0m
                    // beside the header clock's live elapsed. Overlay
                    // the same live computation `today` uses.
                    if missing {
                        let (worked_s, break_s) = live_seconds(&sessions, now);
                        r["workedMinutes"] = json!(worked_s / 60);
                        r["breakMinutes"] = json!(break_s / 60);
                    }
                    r
                })
                .collect();
            Ok::<_, ApiError>(json!({"data":data,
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
                "SELECT ({DAY_J}||jsonb_build_object({SHIFT_COLS})) AS j FROM \"AttendanceDay\" d \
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
            let data: Vec<Value> = rows
                .into_iter()
                .map(|(mut r,)| {
                    let missing = r["sessions"]
                        .as_array()
                        .map(|ss| ss.iter().any(|x| x["checkOutAt"].is_null()))
                        .unwrap_or(false);
                    r["missingCheckout"] = json!(missing);
                    r
                })
                .collect();
            Ok::<_, ApiError>(Value::Array(data))
        })
    })
    .await?;
    Ok(Json(out))
}

/// Shift context for one business date: preset wall-clock times become
/// Asia/Dhaka ISO instants (overnight end rolls to the next date) so the
/// clock's formatTime renders them in Dhaka time. No assignment = all
/// nulls — the UI hides the line instead of inventing a shift.
fn shift_fields(date: &str, row: Option<&(String, String, String, i64, bool)>) -> Value {
    let Some((name, start, end, standard, overnight)) = row else {
        return json!({"shiftName":null,"shiftStart":null,"shiftEnd":null,
            "scheduledMinutes":null});
    };
    let end_date = if *overnight {
        next_date(date).unwrap_or_else(|| date.to_string())
    } else {
        date.to_string()
    };
    json!({"shiftName":name,
        "shiftStart":format!("{date}T{}:00+06:00", pad_wall(start)),
        "shiftEnd":format!("{end_date}T{}:00+06:00", pad_wall(end)),
        "scheduledMinutes":standard})
}

/// "9:00" -> "09:00" (JS Date rejects single-digit ISO hours).
fn pad_wall(v: &str) -> String {
    match v.split_once(':') {
        Some((h, m)) => format!("{h:0>2}:{m:0>2}"),
        None => v.to_string(),
    }
}

fn merge_shift(v: &mut Value, shift: &Value) {
    if let (Some(o), Some(g)) = (v.as_object_mut(), shift.as_object()) {
        for k in ["shiftName", "shiftStart", "shiftEnd"] {
            if let Some(val) = g.get(k) {
                o.insert(k.to_string(), val.clone());
            }
        }
    }
}

/// YYYY-MM-DD + 1 day (civil arithmetic, no tz database needed).
fn next_date(date: &str) -> Option<String> {
    let y: i64 = date.get(0..4)?.parse().ok()?;
    let m: i64 = date.get(5..7)?.parse().ok()?;
    let d: i64 = date.get(8..10)?.parse().ok()?;
    let days = days_from_civil(y, m, d) + 1;
    let (y, m, d) = civil_from_days(days);
    Some(format!("{y:04}-{m:02}-{d:02}"))
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Correlated shift-name/window columns for day rows (list/history):
/// the rotation effective on each row's own date, null when unassigned.
const SHIFT_COLS: &str = "'shiftName',(SELECT sp.name FROM \"ShiftAssignment\" sa \
 JOIN \"ShiftPreset\" sp ON sp.id=sa.\"shiftPresetId\" AND sp.tenant_id=$1::uuid \
 WHERE sa.tenant_id=$1::uuid AND sa.\"employeeId\"=d.\"employeeId\" \
 AND sa.\"dayOfWeek\"=extract(dow from d.date)::int \
 AND sa.\"effectiveFrom\"::date<=d.date \
 AND (sa.\"effectiveTo\" IS NULL OR sa.\"effectiveTo\"::date>d.date) \
 ORDER BY sa.\"createdAt\" DESC LIMIT 1),\
 'shiftStartTime',(SELECT sp.\"startTime\" FROM \"ShiftAssignment\" sa \
 JOIN \"ShiftPreset\" sp ON sp.id=sa.\"shiftPresetId\" AND sp.tenant_id=$1::uuid \
 WHERE sa.tenant_id=$1::uuid AND sa.\"employeeId\"=d.\"employeeId\" \
 AND sa.\"dayOfWeek\"=extract(dow from d.date)::int \
 AND sa.\"effectiveFrom\"::date<=d.date \
 AND (sa.\"effectiveTo\" IS NULL OR sa.\"effectiveTo\"::date>d.date) \
 ORDER BY sa.\"createdAt\" DESC LIMIT 1),\
 'shiftEndTime',(SELECT sp.\"endTime\" FROM \"ShiftAssignment\" sa \
 JOIN \"ShiftPreset\" sp ON sp.id=sa.\"shiftPresetId\" AND sp.tenant_id=$1::uuid \
 WHERE sa.tenant_id=$1::uuid AND sa.\"employeeId\"=d.\"employeeId\" \
 AND sa.\"dayOfWeek\"=extract(dow from d.date)::int \
 AND sa.\"effectiveFrom\"::date<=d.date \
 AND (sa.\"effectiveTo\" IS NULL OR sa.\"effectiveTo\"::date>d.date) \
 ORDER BY sa.\"createdAt\" DESC LIMIT 1)";

/// Node effectiveMethod gate as spread into getDayState:
/// {appAllowed, appMethod, appBlockedReason?}. The old Rust names
/// (appAttendanceAllowed/blockedReason/attendanceMethod/mode) left
/// every frontend gate read undefined.
fn app_gate(method: Option<&str>, mode: &str) -> Value {
    let (allowed, effective, blocked): (bool, &str, Option<&str>) = match (method, mode) {
        (Some("NONE"), _) => (
            false,
            "NONE",
            Some("This employee's attendance is disabled."),
        ),
        (_, "MACHINE") => (
            false,
            method.unwrap_or("APP"),
            Some("Application attendance is disabled in MACHINE mode."),
        ),
        (Some("MACHINE"), "BOTH") => (
            false,
            "MACHINE",
            Some("This employee uses machine attendance. Application check-in is disabled."),
        ),
        _ => (
            true,
            if mode == "BOTH" {
                method.unwrap_or("APP")
            } else {
                "APP"
            },
            None,
        ),
    };
    let mut gate = json!({"appAllowed": allowed, "appMethod": effective});
    if let Some(reason) = blocked {
        gate["appBlockedReason"] = json!(reason);
    }
    gate
}

pub async fn report(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<HistoryQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let emp = q.employee_id.clone().unwrap_or_default();
    // Node report(): default range = current Dhaka month.
    let today = repo::dhaka_today();
    let from = match &q.from {
        Some(d) => repo::valid_date(&d[..10.min(d.len())])?,
        None => format!("{}-01", &today[..7]),
    };
    let to = match &q.to {
        Some(d) => repo::valid_date(&d[..10.min(d.len())])?,
        None => today.clone(),
    };
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let exists: Option<(String,)> = sqlx::query_as(
                "SELECT id FROM \"Employee\" WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(&emp)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if exists.is_none() {
                return Err(ApiError::not_found("Employee not found"));
            }
            // Node report legs (packet47-B): days+sessions, approved
            // leaves overlapping, weekly-offs effective in range.
            let days: Vec<(Value,)> = sqlx::query_as(
                "SELECT jsonb_build_object('date',d.date::text,'status',d.status::text,\
                 'workedMinutes',d.\"workedMinutes\",'breakMinutes',d.\"breakMinutes\",\
                 'scheduledMinutes',d.\"scheduledMinutes\",'overtimeMinutes',d.\"overtimeMinutes\",\
                 'lateMinutes',d.\"lateMinutes\",'earlyLeaveMinutes',d.\"earlyLeaveMinutes\",\
                 'outsideShift',d.\"outsideShift\",'hasSessions',count(s.id)>0,\
                 'hasOpenSession',COALESCE(bool_or(s.id IS NOT NULL AND s.\"checkOutAt\" IS NULL),false)) AS j \
                 FROM \"AttendanceDay\" d \
                 LEFT JOIN \"AttendanceSession\" s ON s.\"dayId\"=d.id AND s.tenant_id=$1::uuid \
                 WHERE d.tenant_id=$1::uuid AND d.\"employeeId\"=$2 \
                 AND d.date>=$3::date AND d.date<=$4::date \
                 GROUP BY d.id ORDER BY d.date ASC, d.id ASC",
            )
            .bind(t)
            .bind(&emp)
            .bind(&from)
            .bind(&to)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let leaves: Vec<(String, String)> = sqlx::query_as(
                "SELECT l.\"startDate\"::date::text, l.\"endDate\"::date::text \
                 FROM \"LeaveRequest\" l \
                 WHERE l.tenant_id=$1::uuid AND l.\"employeeId\"=$2 \
                 AND l.status='approved'::\"LeaveStatus\" \
                 AND l.\"startDate\"::date<=$4::date AND l.\"endDate\"::date>=$3::date \
                 ORDER BY l.\"startDate\" ASC, l.id ASC",
            )
            .bind(t)
            .bind(&emp)
            .bind(&from)
            .bind(&to)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let weekly: Vec<(i32, String, Option<String>)> = sqlx::query_as(
                "SELECT w.\"dayOfWeek\", w.\"effectiveFrom\"::date::text, \
                 w.\"effectiveTo\"::date::text FROM \"WeeklyOff\" w \
                 WHERE w.tenant_id=$1::uuid AND w.\"employeeId\"=$2 \
                 AND w.\"effectiveFrom\"::date<=$4::date \
                 AND (w.\"effectiveTo\" IS NULL OR w.\"effectiveTo\"::date>=$3::date) \
                 ORDER BY w.\"effectiveFrom\" ASC, w.id ASC",
            )
            .bind(t)
            .bind(&emp)
            .bind(&from)
            .bind(&to)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let days: Vec<Value> = days.into_iter().map(|r| r.0).collect();
            Ok::<_, ApiError>(build_report(&emp, &from, &to, &days, &leaves, &weekly))
        })
    })
    .await?;
    Ok(Json(out))
}

/// Node buildReport rollup, verbatim field names. The old Rust
/// shape (totalDays/presentDays/totalWorkedMinutes/...) matched no
/// consumer, so every report tile read undefined.
fn build_report(
    employee_id: &str,
    from: &str,
    to: &str,
    days: &[Value],
    leaves: &[(String, String)],
    weekly: &[(i32, String, Option<String>)],
) -> Value {
    use std::collections::{HashMap, HashSet};
    let parse = |s: &str| {
        let y: i32 = s[..4].parse().unwrap_or(2026);
        let m: u8 = s[5..7].parse().unwrap_or(1);
        let d: u8 = s[8..10].parse().unwrap_or(1);
        time::Date::from_calendar_date(
            y,
            time::Month::try_from(m).unwrap_or(time::Month::January),
            d,
        )
        .unwrap_or(time::Date::MIN)
    };
    let (from_d, to_d) = (parse(from), parse(to));
    let mut leave_set: HashSet<String> = HashSet::new();
    for (start, end) in leaves {
        let mut cur = parse(start).max(from_d);
        let last = parse(end).min(to_d);
        while cur <= last {
            leave_set.insert(format!(
                "{:04}-{:02}-{:02}",
                cur.year(),
                cur.month() as u8,
                cur.day()
            ));
            cur += time::Duration::days(1);
        }
    }
    let mut weekly_set: HashSet<String> = HashSet::new();
    for (dow, eff_from, eff_to) in weekly {
        let mut cur = from_d;
        while cur <= to_d {
            // Node getUTCDay: Sunday=0.
            let js_dow = cur.weekday().number_days_from_sunday() as i32;
            let key = format!(
                "{:04}-{:02}-{:02}",
                cur.year(),
                cur.month() as u8,
                cur.day()
            );
            if js_dow == *dow
                && key.as_str() >= eff_from.as_str()
                && eff_to.as_deref().is_none_or(|e| key.as_str() <= e)
            {
                weekly_set.insert(key);
            }
            cur += time::Duration::days(1);
        }
    }
    let by_key: HashMap<&str, &Value> = days
        .iter()
        .filter_map(|d| d["date"].as_str().map(|k| (k, d)))
        .collect();
    let days_in_range = (to_d - from_d).whole_days() + 1;
    let (mut present, mut missing, mut worked, mut breaks) = (0i64, 0i64, 0i64, 0i64);
    let (mut overtime, mut scheduled, mut days_overtime) = (0i64, 0i64, 0i64);
    let (mut days_late, mut late_total, mut early, mut days_outside) = (0i64, 0i64, 0i64, 0i64);
    let mut rows: Vec<Value> = Vec::new();
    let mut cur = from_d;
    while cur <= to_d {
        let key = format!(
            "{:04}-{:02}-{:02}",
            cur.year(),
            cur.month() as u8,
            cur.day()
        );
        let raw = by_key.get(key.as_str()).copied();
        let is_present = raw.is_some_and(|r| {
            r["hasSessions"].as_bool().unwrap_or(false) || r["status"] == "PRESENT"
        });
        let is_leave = leave_set.contains(&key);
        let is_weekly =
            weekly_set.contains(&key) || raw.is_some_and(|r| r["status"] == "WEEKLY_OFF");
        let is_missing = raw.is_some_and(|r| r["hasOpenSession"].as_bool().unwrap_or(false));
        if is_present {
            present += 1;
        }
        if is_missing {
            missing += 1;
        }
        let num = |k: &str| raw.and_then(|r| r[k].as_i64()).unwrap_or(0);
        worked += num("workedMinutes");
        breaks += num("breakMinutes");
        overtime += num("overtimeMinutes");
        scheduled += num("scheduledMinutes");
        early += num("earlyLeaveMinutes");
        if num("overtimeMinutes") > 0 {
            days_overtime += 1;
        }
        if num("lateMinutes") > 0 {
            days_late += 1;
            late_total += num("lateMinutes");
        }
        if raw.is_some_and(|r| r["outsideShift"].as_bool().unwrap_or(false)) {
            days_outside += 1;
        }
        rows.push(json!({
            "date": key,
            "status": raw.map(|r| r["status"].clone()).unwrap_or(Value::Null),
            "present": is_present, "leave": is_leave, "weeklyOff": is_weekly,
            "workedMinutes": num("workedMinutes"), "breakMinutes": num("breakMinutes"),
            "missingCheckout": is_missing,
            "scheduledMinutes": raw.map(|r| r["scheduledMinutes"].clone()).unwrap_or(Value::Null),
            "overtimeMinutes": raw.map(|r| r["overtimeMinutes"].clone()).unwrap_or(Value::Null),
            "lateMinutes": raw.map(|r| r["lateMinutes"].clone()).unwrap_or(Value::Null),
            "earlyLeaveMinutes": raw.map(|r| r["earlyLeaveMinutes"].clone()).unwrap_or(Value::Null),
            "outsideShift": raw.is_some_and(|r| r["outsideShift"].as_bool().unwrap_or(false)),
        }));
        cur += time::Duration::days(1);
    }
    let leave_days = leave_set.len() as i64;
    let weekly_days = weekly_set.len() as i64;
    json!({
        "employeeId": employee_id, "from": from, "to": to,
        "daysInRange": days_in_range, "present": present,
        "absent": (days_in_range - present - leave_days - weekly_days).max(0),
        "leaveDays": leave_days, "weeklyOffDays": weekly_days,
        "missingCheckout": missing, "workedMinutes": worked,
        "breakMinutes": breaks, "hasShiftData": scheduled > 0,
        "scheduledMinutes": scheduled, "overtimeMinutes": overtime,
        "daysWithOvertime": days_overtime, "daysLate": days_late,
        "lateMinutes": late_total, "earlyLeaveMinutes": early,
        "daysOutsideShift": days_outside, "days": rows,
    })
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
    let prev = {
        let y: i32 = date[..4].parse().unwrap_or(2026);
        let m: u8 = date[5..7].parse().unwrap_or(1);
        let d: u8 = date[8..10].parse().unwrap_or(1);
        let base = time::Date::from_calendar_date(
            y,
            time::Month::try_from(m).unwrap_or(time::Month::January),
            d,
        )
        .unwrap_or(time::Date::MIN);
        let p = base - time::Duration::days(1);
        format!("{:04}-{:02}-{:02}", p.year(), p.month() as u8, p.day())
    };
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            // Node dailyOverview (packet46-B): {date,total,counts{6
            // statuses},currentlyWorking,onBreak,missingCheckout,
            // worked/break/overtime/late minutes}. The old flat
            // present/late/absent/totalEmployees shape left every
            // overview tile undefined.
            let row: (Value,) = sqlx::query_as(
                "SELECT jsonb_build_object('date',$2::text,\
                 'counts',jsonb_build_object(\
                   'PRESENT',count(*) FILTER (WHERE d.status::text='PRESENT'),\
                   'ABSENT',count(*) FILTER (WHERE d.status::text='ABSENT'),\
                   'LATE',count(*) FILTER (WHERE d.status::text='LATE'),\
                   'HALF_DAY',count(*) FILTER (WHERE d.status::text='HALF_DAY'),\
                   'ON_LEAVE',count(*) FILTER (WHERE d.status::text='ON_LEAVE'),\
                   'WEEKLY_OFF',count(*) FILTER (WHERE d.status::text='WEEKLY_OFF')),\
                 'total',count(*),\
                 'workedMinutes',COALESCE(sum(d.\"workedMinutes\"),0),\
                 'breakMinutes',COALESCE(sum(d.\"breakMinutes\"),0),\
                 'overtimeMinutes',COALESCE(sum(d.\"overtimeMinutes\"),0),\
                 'lateMinutes',COALESCE(sum(d.\"lateMinutes\"),0),\
                 'currentlyWorking',(SELECT count(*) FROM \"AttendanceSession\" s \
                   JOIN \"AttendanceDay\" dd ON dd.id=s.\"dayId\" AND dd.tenant_id=$1::uuid \
                   WHERE s.tenant_id=$1::uuid AND dd.date=$2::date AND s.\"checkOutAt\" IS NULL \
                   AND NOT EXISTS (SELECT 1 FROM \"AttendanceBreak\" b \
                     WHERE b.tenant_id=$1::uuid AND b.\"sessionId\"=s.id AND b.\"endedAt\" IS NULL)),\
                 'onBreak',(SELECT count(*) FROM \"AttendanceSession\" s \
                   JOIN \"AttendanceDay\" dd ON dd.id=s.\"dayId\" AND dd.tenant_id=$1::uuid \
                   WHERE s.tenant_id=$1::uuid AND dd.date=$2::date AND s.\"checkOutAt\" IS NULL \
                   AND EXISTS (SELECT 1 FROM \"AttendanceBreak\" b \
                     WHERE b.tenant_id=$1::uuid AND b.\"sessionId\"=s.id AND b.\"endedAt\" IS NULL)),\
                 'missingCheckout',(SELECT count(*) FROM \"AttendanceSession\" s \
                   JOIN \"AttendanceDay\" dd ON dd.id=s.\"dayId\" AND dd.tenant_id=$1::uuid \
                   WHERE s.tenant_id=$1::uuid AND dd.date=$3::date AND s.\"checkOutAt\" IS NULL)) AS j \
                 FROM \"AttendanceDay\" d \
                 WHERE d.tenant_id=$1::uuid AND d.date=$2::date",
            )
            .bind(t)
            .bind(&date)
            .bind(&prev)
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
    fn gate_uses_node_field_names() {
        // Frontend reads appAllowed/appMethod/appBlockedReason.
        assert_eq!(
            app_gate(Some("APP"), "APP"),
            json!({"appAllowed": true, "appMethod": "APP"})
        );
        assert_eq!(
            app_gate(Some("MACHINE"), "BOTH"),
            json!({"appAllowed": false, "appMethod": "MACHINE",
                "appBlockedReason": "This employee uses machine attendance. Application check-in is disabled."})
        );
        assert_eq!(app_gate(None, "MACHINE")["appMethod"], "APP");
        assert_eq!(app_gate(Some("NONE"), "APP")["appAllowed"], false);
        assert_eq!(app_gate(Some("MACHINE"), "APP")["appMethod"], "APP");
    }
    #[test]
    fn report_uses_node_shape() {
        let days = vec![
            json!({"date":"2026-12-01","status":"PRESENT","workedMinutes":480,
                "breakMinutes":30,"scheduledMinutes":480,"overtimeMinutes":0,
                "lateMinutes":5,"earlyLeaveMinutes":0,"outsideShift":false,
                "hasSessions":true,"hasOpenSession":false}),
            json!({"date":"2026-12-02","status":"WEEKLY_OFF","workedMinutes":null,
                "breakMinutes":null,"scheduledMinutes":null,"overtimeMinutes":null,
                "lateMinutes":null,"earlyLeaveMinutes":null,"outsideShift":false,
                "hasSessions":false,"hasOpenSession":false}),
        ];
        // 2026-12-02 is a Wednesday (dayOfWeek 3).
        let r = build_report(
            "emp-1",
            "2026-12-01",
            "2026-12-03",
            &days,
            &[("2026-12-03".into(), "2026-12-03".into())],
            &[(3, "2026-01-01".into(), None)],
        );
        assert_eq!(r["daysInRange"], 3);
        assert_eq!(r["present"], 1);
        assert_eq!(r["leaveDays"], 1);
        assert_eq!(r["weeklyOffDays"], 1);
        assert_eq!(r["absent"], 0);
        assert_eq!(r["workedMinutes"], 480);
        assert_eq!(r["daysLate"], 1);
        assert_eq!(r["hasShiftData"], true);
        assert_eq!(r["days"][0]["present"], true);
        assert_eq!(r["days"][2]["leave"], true);
        assert!(r.get("totalDays").is_none());
    }
    #[test]
    fn shift_fields_absent_and_overnight() {
        let none = shift_fields("2026-12-27", None);
        assert_eq!(none["shiftName"], Value::Null);
        assert_eq!(none["scheduledMinutes"], Value::Null);
        let row = (
            "Morning".to_string(),
            "09:00".to_string(),
            "17:00".to_string(),
            420,
            false,
        );
        let v = shift_fields("2026-12-27", Some(&row));
        assert_eq!(v["shiftStart"], "2026-12-27T09:00:00+06:00");
        assert_eq!(v["shiftEnd"], "2026-12-27T17:00:00+06:00");
        assert_eq!(v["scheduledMinutes"], 420);
        let night = (
            "Night".to_string(),
            "22:00".to_string(),
            "06:00".to_string(),
            420,
            true,
        );
        let v = shift_fields("2026-12-31", Some(&night));
        assert_eq!(v["shiftEnd"], "2027-01-01T06:00:00+06:00");
        assert_eq!(next_date("2024-02-28").unwrap(), "2024-02-29");
        assert_eq!(next_date("2026-02-28").unwrap(), "2026-03-01");
        assert_eq!(pad_wall("9:05"), "09:05");
    }
    #[test]
    fn open_break_excluded_from_worked() {
        let at = ts(&json!("2026-12-25T04:00:00+00:00")).unwrap();
        let sessions = vec![json!({"checkInAt":"2026-12-25T03:00:00+00:00",
            "checkOutAt":null,"breaks":[{"startedAt":"2026-12-25T03:30:00+00:00","endedAt":null}]})];
        assert_eq!(live_seconds(&sessions, at), (1800, 1800));
    }
}
