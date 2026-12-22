use super::*;

pub(crate) async fn day_row(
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
pub(crate) async fn materialize(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    day_id: &str,
) -> Result<(), ApiError> {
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
