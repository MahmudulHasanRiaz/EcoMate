use super::*;

async fn type_row(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {} AS j FROM \"LeaveType\" lt WHERE lt.tenant_id=$1::uuid AND lt.id=$2",
        repo::jrow("lt")
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(repo::db_err)?;
    Ok(row.map(|r| r.0))
}

#[derive(Debug, Default, Deserialize)]
pub struct TypeListQuery {
    #[serde(rename = "isActive")]
    pub is_active: Option<String>,
}

pub async fn leave_types_list(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<TypeListQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let active = q.is_active.as_deref().map(|v| v == "true");
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT {} AS j FROM \"LeaveType\" lt WHERE lt.tenant_id=$1::uuid \
                 AND ($2::boolean IS NULL OR lt.\"isActive\"=$2) \
                 ORDER BY lt.\"createdAt\" ASC, lt.id ASC",
                repo::jrow("lt")
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(active)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(Value::Array(rows.into_iter().map(|r| r.0).collect()))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn leave_type_create(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Json(d): Json<LeaveTypeDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let new_id = repo::new_id();
            sqlx::query(
                "INSERT INTO \"LeaveType\" (tenant_id,id,name,code,\"daysPerYear\",\"isPaid\",\
                 \"isActive\",\"createdAt\",\"updatedAt\") \
                 VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,now(),now())",
            )
            .bind(t)
            .bind(&new_id)
            .bind(&d.name)
            .bind(&d.code)
            .bind(d.days_per_year.unwrap_or(0))
            .bind(d.is_paid.unwrap_or(true))
            .bind(d.is_active.unwrap_or(true))
            .execute(&mut *conn)
            .await
            .map_err(|e| match repo::db_err(e) {
                ApiError(h) if h.status == 409 => {
                    ApiError::conflict("Leave type with this name or code already exists")
                }
                other => other,
            })?;
            type_row(conn, t, &new_id)
                .await?
                .ok_or_else(|| ApiError::not_found("Leave type not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn leave_type_update(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<LeaveTypeDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            if type_row(conn, t, &id).await?.is_none() {
                return Err(ApiError::not_found("Leave type not found"));
            }
            sqlx::query(
                "UPDATE \"LeaveType\" SET name=COALESCE($3,name),code=COALESCE($4,code),\
                 \"daysPerYear\"=COALESCE($5,\"daysPerYear\"),\"isPaid\"=COALESCE($6,\"isPaid\"),\
                 \"isActive\"=COALESCE($7,\"isActive\"),\"updatedAt\"=now() \
                 WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(&id)
            .bind(&d.name)
            .bind(&d.code)
            .bind(d.days_per_year)
            .bind(d.is_paid)
            .bind(d.is_active)
            .execute(&mut *conn)
            .await
            .map_err(|e| match repo::db_err(e) {
                ApiError(h) if h.status == 409 => {
                    ApiError::conflict("Leave type with this name or code already exists")
                }
                other => other,
            })?;
            type_row(conn, t, &id)
                .await?
                .ok_or_else(|| ApiError::not_found("Leave type not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn leave_type_delete(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let res = sqlx::query("DELETE FROM \"LeaveType\" WHERE tenant_id=$1::uuid AND id=$2")
                .bind(t)
                .bind(&id)
                .execute(&mut *conn)
                .await
                .map_err(|e| match repo::db_err(e) {
                    ApiError(h) if h.status == 409 => {
                        ApiError::conflict("Cannot delete leave type that has requests")
                    }
                    other => other,
                })?;
            if res.rows_affected() == 0 {
                return Err(ApiError::not_found("Leave type not found"));
            }
            Ok::<_, ApiError>(json!({"success":true,"id":id}))
        })
    })
    .await?;
    Ok(Json(out))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestListQuery {
    pub employee_id: Option<String>,
    pub status: Option<String>,
    pub page: Option<String>,
    pub per_page: Option<String>,
}

pub async fn leave_requests_list(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RequestListQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (pg, per) = repo::page(&q.page, &q.per_page, 20);
    let (emp, status) = (q.employee_id.clone(), q.status.clone());
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT {REQ_J} AS j, count(*) OVER() AS total \
                 FROM \"LeaveRequest\" r {REQ_JOINS} WHERE r.tenant_id=$1::uuid \
                 AND ($2::text IS NULL OR r.\"employeeId\"=$2) \
                 AND ($3::text IS NULL OR r.status::text=$3) \
                 ORDER BY r.\"createdAt\" DESC, r.id DESC LIMIT $4 OFFSET $5"
            );
            let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(emp)
                .bind(status)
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
    .await?;
    Ok(Json(out))
}

pub async fn leave_request_create(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(d): Json<LeaveRequestDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let actor = user.map(|Extension(u)| u.user_id);
    let employee_id = d
        .employee_id
        .clone()
        .ok_or_else(|| ApiError::bad("employeeId is required"))?;
    let type_id = d
        .type_id
        .clone()
        .ok_or_else(|| ApiError::bad("typeId is required"))?;
    let start = repo::valid_date(d.start_date.as_deref().unwrap_or_default())?;
    let end = repo::valid_date(d.end_date.as_deref().unwrap_or_default())?;
    if end < start {
        return Err(ApiError::bad("endDate must be on or after startDate"));
    }
    let days = d
        .days
        .unwrap_or_else(|| repo::days_between(&start, &end) + 1);
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            // Overlap gate: pending/approved block (Node G-14).
            let overlap: Option<(String,)> = sqlx::query_as(
                "SELECT id FROM \"LeaveRequest\" WHERE tenant_id=$1::uuid \
                 AND \"employeeId\"=$2 AND status::text IN ('pending','approved') \
                 AND \"startDate\"::date<=$4::date AND \"endDate\"::date>=$3::date LIMIT 1",
            )
            .bind(t)
            .bind(&employee_id)
            .bind(&start)
            .bind(&end)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if overlap.is_some() {
                return Err(ApiError::conflict(
                    "Leave request overlaps an existing pending or approved request",
                ));
            }
            let new_id = repo::new_id();
            sqlx::query(
                "INSERT INTO \"LeaveRequest\" (tenant_id,id,\"employeeId\",\"typeId\",\
                 \"startDate\",\"endDate\",days,reason,status,\"createdById\",\
                 \"createdAt\",\"updatedAt\") \
                 VALUES ($1::uuid,$2,$3,$4,$5::timestamp,$6::timestamp,$7,$8,'pending',$9,now(),now())",
            )
            .bind(t)
            .bind(&new_id)
            .bind(&employee_id)
            .bind(&type_id)
            .bind(&start)
            .bind(&end)
            .bind(days)
            .bind(&d.reason)
            .bind(&actor)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let sql = format!(
                "SELECT {REQ_J} AS j FROM \"LeaveRequest\" r {REQ_JOINS} \
                 WHERE r.tenant_id=$1::uuid AND r.id=$2"
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&new_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            row.map(|r| r.0)
                .ok_or_else(|| ApiError::not_found("Leave request not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

async fn decide(
    s: HrState,
    t: Uuid,
    id: String,
    status: &'static str,
    note: Option<String>,
    actor: Option<String>,
) -> Result<Value, ApiError> {
    with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let cur: Option<(String,)> = sqlx::query_as(
                "SELECT status::text FROM \"LeaveRequest\" \
                 WHERE tenant_id=$1::uuid AND id=$2 FOR UPDATE",
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let cur = cur.ok_or_else(|| ApiError::not_found("Leave request not found"))?;
            if status != "cancelled" && cur.0 != "pending" {
                return Err(ApiError::bad(format!(
                    "Leave request is already {}; only pending requests can be decided",
                    cur.0
                )));
            }
            sqlx::query(
                "UPDATE \"LeaveRequest\" SET status=$3,\"decisionNote\"=COALESCE($4,\"decisionNote\"),\
                 \"approvedById\"=CASE WHEN $3='approved' THEN $5 ELSE \"approvedById\" END,\
                 \"approvedAt\"=CASE WHEN $3='approved' THEN now() ELSE \"approvedAt\" END,\
                 \"updatedAt\"=now() WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(&id)
            .bind(status)
            .bind(&note)
            .bind(&actor)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let sql = format!(
                "SELECT {REQ_J} AS j FROM \"LeaveRequest\" r {REQ_JOINS} \
                 WHERE r.tenant_id=$1::uuid AND r.id=$2"
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            row.map(|r| r.0)
                .ok_or_else(|| ApiError::not_found("Leave request not found"))
        })
    })
    .await
}

pub async fn leave_approve(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(d): Json<DecideDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    Ok(Json(
        decide(
            s,
            t,
            id,
            "approved",
            d.decision_note,
            user.map(|Extension(u)| u.user_id),
        )
        .await?,
    ))
}
pub async fn leave_reject(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(d): Json<DecideDto>,
) -> HandlerResult {
    if d.decision_note
        .as_deref()
        .unwrap_or_default()
        .trim()
        .is_empty()
    {
        return Err(ApiError::bad("decisionNote is required to reject"));
    }
    let t = repo::tenant(&ctx)?;
    Ok(Json(
        decide(
            s,
            t,
            id,
            "rejected",
            d.decision_note,
            user.map(|Extension(u)| u.user_id),
        )
        .await?,
    ))
}
pub async fn leave_cancel(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    Ok(Json(
        decide(
            s,
            t,
            id,
            "cancelled",
            None,
            user.map(|Extension(u)| u.user_id),
        )
        .await?,
    ))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BalanceQuery {
    pub employee_id: Option<String>,
    pub year: Option<String>,
    pub month: Option<String>,
}

pub async fn leave_balances(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<BalanceQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let employee_id = q.employee_id.clone().unwrap_or_default();
    let year: i64 = repo::dhaka_today()[0..4].parse().unwrap_or(2026);
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let exists: Option<(String,)> =
                sqlx::query_as("SELECT id FROM \"Employee\" WHERE tenant_id=$1::uuid AND id=$2")
                    .bind(t)
                    .bind(&employee_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
            if exists.is_none() {
                return Err(ApiError::not_found("Employee not found"));
            }
            let rows: Vec<(Value,)> = sqlx::query_as(
                "SELECT jsonb_build_object('typeId',lt.id,'typeName',lt.name,'code',lt.code,\
                 'daysPerYear',lt.\"daysPerYear\",'isPaid',lt.\"isPaid\",\
                 'usedDays',COALESCE(u.used,0),'pendingDays',COALESCE(p.pending,0),\
                 'remainingDays',lt.\"daysPerYear\"-COALESCE(u.used,0)) AS j \
                 FROM \"LeaveType\" lt \
                 LEFT JOIN (SELECT \"typeId\",sum(days)::int AS used FROM \"LeaveRequest\" \
                   WHERE tenant_id=$1::uuid AND \"employeeId\"=$2 AND status::text='approved' \
                   AND \"startDate\">=make_timestamp($3::int,1,1,0,0,0) \
                   AND \"startDate\"<make_timestamp($3::int+1,1,1,0,0,0) GROUP BY \"typeId\") u \
                   ON u.\"typeId\"=lt.id \
                 LEFT JOIN (SELECT \"typeId\",sum(days)::int AS pending FROM \"LeaveRequest\" \
                   WHERE tenant_id=$1::uuid AND \"employeeId\"=$2 AND status::text='pending' \
                   AND \"startDate\">=make_timestamp($3::int,1,1,0,0,0) \
                   AND \"startDate\"<make_timestamp($3::int+1,1,1,0,0,0) GROUP BY \"typeId\") p \
                   ON p.\"typeId\"=lt.id \
                 WHERE lt.tenant_id=$1::uuid AND lt.\"isActive\" ORDER BY lt.\"createdAt\" ASC",
            )
            .bind(t)
            .bind(&employee_id)
            .bind(year.to_string())
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(Value::Array(rows.into_iter().map(|r| r.0).collect()))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn leave_calendar(
    State(s): State<HrState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<BalanceQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let (emp, year, month) = (q.employee_id.clone(), q.year.clone(), q.month.clone());
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "SELECT {REQ_J} AS j FROM \"LeaveRequest\" r {REQ_JOINS} \
                 WHERE r.tenant_id=$1::uuid AND r.status::text='approved' \
                 AND ($2::text IS NULL OR r.\"employeeId\"=$2) \
                 AND ($3::text IS NULL OR r.\"startDate\">=make_timestamp($3::int,COALESCE($4::int,1),1,0,0,0)) \
                 AND ($3::text IS NULL OR r.\"startDate\"<make_timestamp($3::int,COALESCE($4::int,1),1,0,0,0) \
                      + CASE WHEN $4::text IS NULL THEN interval '1 year' ELSE interval '1 month' END) \
                 ORDER BY r.\"startDate\" ASC"
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(emp)
                .bind(year)
                .bind(month)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(Value::Array(rows.into_iter().map(|r| r.0).collect()))
        })
    })
    .await?;
    Ok(Json(out))
}

// ---- Shifts ----
