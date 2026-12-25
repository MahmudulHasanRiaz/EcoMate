use super::*;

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
                 'employeeId',e.\"employeeId\",'betterAuthUserId',e.\"betterAuthUserId\",\
                 'betterAuthUser',jsonb_build_object('name',\
                   COALESCE(NULLIF(TRIM(COALESCE(up.\"firstName\",'')||' '||COALESCE(up.\"lastName\",'')),'') ,''))) END)) AS j, \
                 count(*) OVER() AS total \
                 FROM \"AttendanceAdjustment\" adj \
                 LEFT JOIN \"Employee\" e ON e.id=adj.\"employeeId\" AND e.tenant_id=$1::uuid \
                 LEFT JOIN \"User\" up ON up.\"betterAuthUserId\"=e.\"betterAuthUserId\" AND up.tenant_id=$1::uuid \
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
